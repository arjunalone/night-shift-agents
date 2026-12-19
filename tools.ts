import {
  jsonObjectSchema,
  tool,
  type JsonObject
} from "@future-agi/omega-core";

interface SonarIssue {
  key?: string;
  rule?: string;
  severity?: string;
  component?: string;
  project?: string;
  line?: number;
  message?: string;
  type?: string;
  status?: string;
}

interface SonarResponse {
  issues?: SonarIssue[];
  paging?: {
    pageIndex?: number;
    pageSize?: number;
    total?: number;
  };
}

export async function searchSonarIssues(
  projectKey?: string,
  pageSize = 50
): Promise<JsonObject> {
  const token = process.env.SONAR_TOKEN;
  const baseUrl = process.env.SONARQUBE_URL ?? "https://sonarcloud.io";
  const configuredProject = process.env.SONARQUBE_PROJECT_KEY;

  if (!token) {
    throw new Error("SONAR_TOKEN is not configured.");
  }

  const project = projectKey ?? configuredProject;

  if (!project) {
    throw new Error("No SonarQube project key was provided or configured.");
  }

  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error("pageSize must be an integer between 1 and 100.");
  }

  const url = new URL("/api/issues/search", baseUrl);
  url.searchParams.set("componentKeys", project);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("ps", String(pageSize));
  url.searchParams.set("p", "1");

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(
      `SonarQube API returned HTTP ${response.status}. Check the project key, token permissions and API availability.`
    );
  }

  const data = await response.json() as SonarResponse;

  const issues = (data.issues ?? []).map((issue) => ({
    key: issue.key ?? "",
    rule: issue.rule ?? "",
    severity: issue.severity ?? "UNKNOWN",
    type: issue.type ?? "UNKNOWN",
    message: issue.message ?? "",
    component: issue.component ?? "",
    project: issue.project ?? project,
    line: issue.line ?? null,
    status: issue.status ?? "UNKNOWN"
  }));

  return {
    success: true,
    projectKey: project,
    totalIssues: data.paging?.total ?? issues.length,
    returnedIssues: issues.length,
    issues
  };
}

export const nightShiftTools = [
  tool({
    name: "search_sonar_issues",
    description:
      "Retrieve unresolved issues from a SonarQube Cloud project. This is a read-only operation.",
    inputSchema: jsonObjectSchema(
      {
        projectKey: "string",
        pageSize: "number"
      },
      {
        required: [],
        additionalProperties: false,
        description: "Optional project key and page size. Defaults to environment configuration and 50 issues."
      }
    ),
    annotations: {
      title: "Search SonarQube Issues",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: {
        mode: "never",
        reason: "Read-only SonarQube issue retrieval."
      }
    },
    async execute(input) {
      const projectKey =
        typeof input.projectKey === "string"
          ? input.projectKey
          : undefined;

      const pageSize =
        typeof input.pageSize === "number"
          ? input.pageSize
          : 50;

      return searchSonarIssues(projectKey, pageSize);
    }
  })
];
