import assert from "node:assert/strict";
import { verifySonarAnalysis } from "./sonar-verifier.js";

type MockResponder = (url: URL, init?: RequestInit) => Response;

const originalFetch = globalThis.fetch;
const originalToken = process.env.SONAR_TOKEN;
const originalUrl = process.env.SONARQUBE_URL;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function withMockFetch(responder: MockResponder): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return responder(new URL(raw), init);
  }) as typeof fetch;
}

try {
  delete process.env.SONAR_TOKEN;
  delete process.env.SONARQUBE_URL;

  // 1. Validation guards
  await assert.rejects(
    () => verifySonarAnalysis({ projectKey: "demo/repo", issueKey: "K1" }),
    /exactly one of pullRequest or branch/
  );
  await assert.rejects(
    () =>
      verifySonarAnalysis({
        projectKey: "demo/repo",
        issueKey: "K1",
        pullRequest: 1,
        branch: "main"
      }),
    /exactly one of pullRequest or branch/
  );
  await assert.rejects(
    () =>
      verifySonarAnalysis({
        projectKey: "demo/repo",
        issueKey: "K1",
        pullRequest: 1
      }),
    /SONAR_TOKEN is not configured/
  );
  await assert.rejects(
    () =>
      verifySonarAnalysis({
        projectKey: "demo/repo",
        issueKey: "K1",
        pullRequest: 1,
        sonarToken: "tok",
        sonarUrl: "http://example.com"
      }),
    /must use https:\/\//
  );
  await assert.rejects(
    () =>
      verifySonarAnalysis({
        projectKey: "demo/repo",
        issueKey: "K1",
        pullRequest: 1,
        sonarToken: "tok",
        startedAfterIso: "not-a-date"
      }),
    /Invalid startedAfterIso/
  );
  console.log("PASS: validation guards");

  // 2. PR mode with polling (miss -> hit), trailing slash URL, commit match, NOT_IN_SCOPE pass
  let prCalls = 0;
  let sawAuthHeader = "";
  withMockFetch((url, init) => {
    const headers = new Headers(init?.headers);
    sawAuthHeader = headers.get("authorization") ?? "";
    if (url.pathname === "/api/project_pull_requests/list") {
      prCalls += 1;
      if (prCalls === 1) {
        return jsonResponse({ pullRequests: [] });
      }
      return jsonResponse({
        pullRequests: [
          {
            key: "2",
            analysisDate: "2026-12-20T14:00:00Z",
            commit: { sha: "ABCDEF1234" }
          }
        ]
      });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      assert.equal(url.searchParams.get("pullRequest"), "2");
      return jsonResponse({ projectStatus: { status: "OK" } });
    }
    if (url.pathname === "/api/issues/search" && url.searchParams.get("issues") === "K2") {
      return jsonResponse({ issues: [] });
    }
    if (url.pathname === "/api/issues/search" && url.searchParams.get("resolved") === "false") {
      return jsonResponse({ total: 0 });
    }
    return jsonResponse({ error: `unexpected ${url.pathname}` }, 404);
  });

  const prOk = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K2",
    pullRequest: 2,
    expectedCommitSha: "abcdef1234",
    startedAfterIso: "2026-12-20T13:55:00Z",
    pollIntervalMs: 5,
    timeoutMs: 500,
    sonarUrl: "https://sonarcloud.io///",
    sonarToken: "test-token"
  });
  assert.equal(prCalls, 2);
  assert.equal(sawAuthHeader, "Bearer test-token");
  assert.equal(prOk.passed, true);
  assert.equal(prOk.originalIssueState, "NOT_IN_SCOPE");
  assert.equal(prOk.issueConfirmedFixed, false);
  assert.equal(prOk.commitSha, "ABCDEF1234");
  assert.equal(prOk.analysisDate, "2026-12-20T14:00:00Z");
  console.log("PASS: PR polling, commit SHA check, NOT_IN_SCOPE pass");

  // 3. PR mode CLOSED_OR_FIXED + localhost HTTP allowed
  withMockFetch((url) => {
    if (url.pathname === "/api/project_pull_requests/list") {
      return jsonResponse({
        pullRequests: [{ key: "3", analysisDate: "2026-12-20T14:00:00Z" }]
      });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      return jsonResponse({ projectStatus: { status: "OK" } });
    }
    if (url.pathname === "/api/issues/search" && url.searchParams.get("issues")) {
      return jsonResponse({ issues: [{ key: "K3", resolution: "FIXED" }] });
    }
    return jsonResponse({ total: 0 });
  });

  const prFixed = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K3",
    pullRequest: "3",
    sonarUrl: "http://127.0.0.1:9000",
    sonarToken: "test-token"
  });
  assert.equal(prFixed.passed, true);
  assert.equal(prFixed.originalIssueState, "CLOSED_OR_FIXED");
  assert.equal(prFixed.issueConfirmedFixed, true);
  console.log("PASS: PR CLOSED_OR_FIXED on localhost HTTP");

  // 4. Branch mode NOT_IN_SCOPE -> issueConfirmedFixed true
  withMockFetch((url) => {
    if (url.pathname === "/api/project_branches/list") {
      return jsonResponse({
        branches: [{ name: "main", analysisDate: "2026-12-20T15:00:00Z" }]
      });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      assert.equal(url.searchParams.get("branch"), "main");
      return jsonResponse({ projectStatus: { status: "OK" } });
    }
    if (url.pathname === "/api/issues/search" && url.searchParams.get("issues")) {
      return jsonResponse({});
    }
    return jsonResponse({});
  });

  const branchOk = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K4",
    branch: "main",
    sonarToken: "test-token"
  });
  assert.equal(branchOk.passed, true);
  assert.equal(branchOk.issueConfirmedFixed, true);
  assert.equal(branchOk.unresolvedIssuesInScope, -1);
  console.log("PASS: branch mode NOT_IN_SCOPE confirmation + malformed fallback");

  // 5. Branch mode STILL_OPEN + WARN gate -> fails cleanly
  withMockFetch((url) => {
    if (url.pathname === "/api/project_branches/list") {
      return jsonResponse({
        branches: [{ name: "main", analysisDate: "2026-12-20T15:00:00Z" }]
      });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      return jsonResponse({ projectStatus: { status: "WARN" } });
    }
    if (url.pathname === "/api/issues/search" && url.searchParams.get("issues")) {
      return jsonResponse({ issues: [{ key: "K5", status: "OPEN" }] });
    }
    return jsonResponse({ total: 2 });
  });

  const branchWarn = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K5",
    branch: "main",
    sonarToken: "test-token"
  });
  assert.equal(branchWarn.passed, false);
  assert.equal(branchWarn.qualityGateStatus, "WARN");
  assert.equal(branchWarn.originalIssueState, "STILL_OPEN");
  assert.equal(branchWarn.unresolvedIssuesInScope, 2);
  console.log("PASS: branch mode STILL_OPEN + WARN failure");

  // 6. Stale / mismatched analysis times out cleanly
  withMockFetch((url) => {
    if (url.pathname === "/api/project_pull_requests/list") {
      return jsonResponse({
        pullRequests: [
          {
            key: "9",
            analysisDate: "2020-01-01T00:00:00Z",
            commit: { sha: "000000" }
          }
        ]
      });
    }
    return jsonResponse({});
  });

  const timedOut = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K9",
    pullRequest: 9,
    expectedCommitSha: "999999",
    pollIntervalMs: 5,
    timeoutMs: 15,
    sonarToken: "test-token"
  });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.analysisReady, false);
  assert.equal(timedOut.qualityGateStatus, "UNKNOWN");
  assert.equal(timedOut.passed, false);

  // Missing analysisDate & non-array branches payload also time out
  withMockFetch(() => jsonResponse({ notBranches: true }));
  const badBranches = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K10",
    branch: "main",
    pollIntervalMs: 5,
    timeoutMs: 10,
    sonarToken: "test-token"
  });
  assert.equal(badBranches.timedOut, true);

  withMockFetch(() =>
    jsonResponse({
      pullRequests: [{ key: "11" }]
    })
  );
  const missingDate = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K11",
    pullRequest: 11,
    pollIntervalMs: 5,
    timeoutMs: 10,
    sonarToken: "test-token"
  });
  assert.equal(missingDate.timedOut, true);

  // Stale analysisDate without expectedCommitSha
  withMockFetch(() =>
    jsonResponse({
      pullRequests: [{ key: "12", analysisDate: "2020-01-01T00:00:00Z" }]
    })
  );
  const staleDate = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K12",
    pullRequest: 12,
    startedAfterIso: "2026-01-01T00:00:00Z",
    pollIntervalMs: 5,
    timeoutMs: 10,
    sonarToken: "test-token"
  });
  assert.equal(staleDate.timedOut, true);
  console.log("PASS: stale, mismatched, missing-date, and malformed timeout paths");

  // 7. Unknown gate status mapped to UNKNOWN & HTTP errors propagate
  withMockFetch((url) => {
    if (url.pathname === "/api/project_pull_requests/list") {
      return jsonResponse({ notPullRequests: true });
    }
    return jsonResponse({}, 500);
  });
  const badPrPayload = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K13",
    pullRequest: 13,
    pollIntervalMs: 5,
    timeoutMs: 10,
    sonarToken: "test-token"
  });
  assert.equal(badPrPayload.timedOut, true);

  withMockFetch((url) => {
    if (url.pathname === "/api/project_pull_requests/list") {
      return jsonResponse({
        pullRequests: [{ key: "14", analysisDate: "2026-12-20T15:00:00Z" }]
      });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      return jsonResponse({ projectStatus: { status: "WEIRD" } });
    }
    return jsonResponse({});
  });
  const weirdGate = await verifySonarAnalysis({
    projectKey: "demo/repo",
    issueKey: "K14",
    pullRequest: 14,
    sonarToken: "test-token"
  });
  assert.equal(weirdGate.qualityGateStatus, "UNKNOWN");
  assert.equal(weirdGate.passed, false);

  withMockFetch(() => jsonResponse({ error: "boom" }, 500));
  await assert.rejects(
    () =>
      verifySonarAnalysis({
        projectKey: "demo/repo",
        issueKey: "K15",
        pullRequest: 15,
        sonarToken: "test-token"
      }),
    /HTTP 500/
  );
  console.log("PASS: unknown gate status and HTTP 500 handling");

  console.log("ALL SONAR VERIFIER TESTS PASSED");
} finally {
  globalThis.fetch = originalFetch;
  restoreEnv("SONAR_TOKEN", originalToken);
  restoreEnv("SONARQUBE_URL", originalUrl);
}
