import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTirion } from "./tirion-runner.js";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const tempDir = await mkdtemp(path.join(tmpdir(), "nightshift-tirion-test-"));
const modeFile = path.join(tempDir, "mode.txt");
const fakeScript = path.join(tempDir, "fake-tirion.mjs");
const fakeBin = path.join(tempDir, "fake-tirion.sh");

const originalTirionBin = process.env.TIRION_BIN;
const originalHome = process.env.HOME;
const originalSonarToken = process.env.SONAR_TOKEN;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

try {
  await writeFile(
    fakeScript,
    `import { readFileSync } from "node:fs";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "ok") {
  process.stdout.write("tirion: session sess_test_ok\\n");
  process.stdout.write(JSON.stringify({
    outcome: { status: "completed" },
    exit_classification: "success",
    final_text: JSON.stringify({
      argv: process.argv.slice(2),
      leakedSonarToken: process.env.SONAR_TOKEN ?? null
    }),
    provider: "google",
    configured_model: "gemini-3.5-flash-lite",
    effective_model: "gemini-3.5-flash-lite",
    usage: { turn: { input_tokens: 120, output_tokens: 34, estimated_usd_micros: 56 } },
    tools: { calls: 2, errors: 0, denials: 0 },
    permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
    sandbox_degraded: false,
    approval_bypass: false
  }) + "\\n");
  process.exit(0);
}
if (mode === "ok_no_usage") {
  process.stdout.write(JSON.stringify({
    outcome: {},
    exit_classification: "success",
    tools: { calls: 1, errors: 0, denials: 0 },
    permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
    sandbox_degraded: false,
    approval_bypass: false
  }) + "\\n");
  process.exit(0);
}
if (mode === "unsafe") {
  process.stderr.write("simulated permission failure\\n");
  process.stdout.write(JSON.stringify({
    outcome: { status: "completed" },
    exit_classification: "success",
    tools: { calls: 1, errors: 2, denials: 1 },
    permissions: { mode: "auto-approve-ask", auto_approved: 1, denied: 1 },
    sandbox_degraded: true,
    approval_bypass: true
  }) + "\\n");
  process.exit(0);
}
if (mode === "bad_json") {
  process.stderr.write("raw stderr boom\\n");
  process.stdout.write("not valid json\\n");
  process.exit(1);
}
if (mode === "empty_fail") {
  process.exit(1);
}
`,
    "utf8"
  );

  await writeFile(
    fakeBin,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fakeScript)} "$@"\n`,
    "utf8"
  );
  await chmod(fakeBin, 0o755);

  process.env.TIRION_BIN = fakeBin;
  process.env.SONAR_TOKEN = "secret-sentinel-should-be-stripped";

  // 1. Input validation errors
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", providerProfile: "  " }),
    /cannot be empty/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", baseModel: "  " }),
    /cannot be empty/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "   " }),
    /prompt cannot be empty/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", timeoutSeconds: 0 }),
    /timeoutSeconds/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", maxModelRequests: 0 }),
    /maxModelRequests/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", denyTools: ["--bad"] }),
    /Invalid denyTools pattern/
  );
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi", denyTools: [""] }),
    /Invalid denyTools pattern/
  );

  // 2. Missing HOME guard
  delete process.env.HOME;
  await assert.rejects(
    () => runTirion({ cwd: tempDir, prompt: "hi" }),
    /PATH and HOME/
  );
  restoreEnv("HOME", originalHome ?? tempDir);
  console.log("PASS: input and environment validation");

  // 3. Success path with prefix line, --deny-tool, and stripped secrets
  await writeFile(modeFile, "ok", "utf8");
  const ok = await runTirion({
    cwd: tempDir,
    prompt: "fix issue",
    timeoutSeconds: 30,
    maxModelRequests: 4,
    providerProfile: "google",
    baseModel: "gemini-3.5-flash-lite",
    denyTools: ["shell"]
  });
  assert.equal(ok.success, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.usage?.inputTokens, 120);
  assert.equal(ok.usage?.outputTokens, 34);
  assert.equal(ok.usage?.estimatedUsdMicros, 56);
  const echoed = JSON.parse(ok.finalText) as {
    argv: string[];
    leakedSonarToken: string | null;
  };
  assert.equal(echoed.leakedSonarToken, null);
  assert.ok(echoed.argv.includes("--deny-tool"));
  assert.ok(echoed.argv.includes("shell"));
  assert.ok(echoed.argv.includes("fail-on-ask"));
  assert.ok(echoed.argv.includes("required"));
  console.log("PASS: success parsing, --deny-tool forwarding, secret stripping");

  // 4. Success path with missing usage and outcome status
  await writeFile(modeFile, "ok_no_usage", "utf8");
  const noUsage = await runTirion({ cwd: tempDir, prompt: "fix issue" });
  // tirion-runner fails closed when outcome.status !== "completed".
  assert.equal(noUsage.success, false);
  assert.equal(noUsage.usage, undefined);
  assert.equal(noUsage.status, "unknown");
  console.log("PASS: missing outcome.status fails closed with unknown status and undefined usage");

  // 5. Fail-closed safety checks
  await writeFile(modeFile, "unsafe", "utf8");
  const unsafe = await runTirion({ cwd: tempDir, prompt: "fix issue" });
  assert.equal(unsafe.success, false);
  assert.match(unsafe.error ?? "", /Sandbox degraded/);
  assert.match(unsafe.error ?? "", /Approval bypass/);
  assert.match(unsafe.error ?? "", /Expected permission mode/);
  assert.match(unsafe.error ?? "", /Permission denials/);
  assert.match(unsafe.error ?? "", /Tool errors/);
  assert.match(unsafe.error ?? "", /Tool denials/);
  assert.match(unsafe.error ?? "", /simulated permission failure/);
  console.log("PASS: all 6 fail-closed safety checks");

  // 6. Invalid JSON and empty failure paths
  await writeFile(modeFile, "bad_json", "utf8");
  const badJson = await runTirion({ cwd: tempDir, prompt: "fix issue" });
  assert.equal(badJson.success, false);
  assert.equal(badJson.exitClassification, "invalid_json");
  assert.match(badJson.error ?? "", /raw stderr boom/);

  await writeFile(modeFile, "empty_fail", "utf8");
  const emptyFail = await runTirion({ cwd: tempDir, prompt: "fix issue" });
  assert.equal(emptyFail.success, false);
  assert.equal(emptyFail.exitClassification, "invalid_json");
  assert.match(emptyFail.error ?? "", /Could not find a valid Tirion result JSON object/);
  console.log("PASS: invalid_json and empty stderr handling");

  // 7. Spawn error path
  process.env.TIRION_BIN = path.join(tempDir, "missing-tirion-binary");
  const spawnErr = await runTirion({ cwd: tempDir, prompt: "fix issue" });
  assert.equal(spawnErr.success, false);
  assert.equal(spawnErr.exitCode, null);
  assert.equal(spawnErr.exitClassification, "spawn_error");
  console.log("PASS: spawn_error handling");

  console.log("ALL TIRION RUNNER TESTS PASSED");
} finally {
  restoreEnv("TIRION_BIN", originalTirionBin);
  restoreEnv("HOME", originalHome);
  restoreEnv("SONAR_TOKEN", originalSonarToken);
  await rm(tempDir, { recursive: true, force: true });
}
