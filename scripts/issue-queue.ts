export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  component: string;
  project: string;
  line: number | null;
  status: string;
}

export interface PrioritizedIssue extends SonarIssue {
  priorityScore: number;
}

const SEVERITY_SCORE: Record<string, number> = {
  BLOCKER: 500,
  CRITICAL: 400,
  MAJOR: 300,
  MINOR: 200,
  INFO: 100
};

const TYPE_BONUS: Record<string, number> = {
  VULNERABILITY: 40,
  BUG: 30,
  SECURITY_HOTSPOT: 25,
  CODE_SMELL: 20
};

function scoreIssue(issue: SonarIssue): number {
  const severity = issue.severity.toUpperCase();
  const type = issue.type.toUpperCase();

  return (
    (SEVERITY_SCORE[severity] ?? 0) +
    (TYPE_BONUS[type] ?? 0)
  );
}

export function prioritizeIssues(
  issues: readonly SonarIssue[],
  processedKeys: ReadonlySet<string> = new Set()
): PrioritizedIssue[] {
  const uniqueIssues = new Map<string, PrioritizedIssue>();

  for (const issue of issues) {
    const key = issue.key?.trim();

    if (!key || processedKeys.has(key)) {
      continue;
    }

    const normalizedIssue: SonarIssue = {
      ...issue,
      key
    };

    const candidate: PrioritizedIssue = {
      ...normalizedIssue,
      priorityScore: scoreIssue(normalizedIssue)
    };

    const existing = uniqueIssues.get(key);

    // If the API returns a duplicate, retain its higher-priority version.
    if (!existing || candidate.priorityScore > existing.priorityScore) {
      uniqueIssues.set(key, candidate);
    }
  }

  return [...uniqueIssues.values()].sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) {
      return b.priorityScore - a.priorityScore;
    }

    const componentOrder = a.component.localeCompare(b.component);

    if (componentOrder !== 0) {
      return componentOrder;
    }

    const lineOrder = (a.line ?? 0) - (b.line ?? 0);

    if (lineOrder !== 0) {
      return lineOrder;
    }

    return a.key.localeCompare(b.key);
  });
}

export function selectNextIssue(
  issues: readonly SonarIssue[],
  processedKeys: ReadonlySet<string> = new Set()
): PrioritizedIssue | null {
  return prioritizeIssues(issues, processedKeys)[0] ?? null;
}
