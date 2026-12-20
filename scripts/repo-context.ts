import fs from "node:fs";
import path from "node:path";
import type { SonarIssue } from "./issue-queue.js";

export interface RepoContext {
  language: string | null;
  framework: string | null;
  hasTests: boolean;
  testCommand: string | null;
  filePath: string | null;
  sourceSnippet: string | null;
}

const MAX_SNIPPET_LENGTH = 6000;
const CONTEXT_LINES = 30;

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519"
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx"
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template"
]);

function exists(target: string): boolean {
  return fs.existsSync(target);
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function readText(target: string): string {
  try {
    if (!exists(target) || !fs.statSync(target).isFile()) {
      return "";
    }

    return fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

function isSensitiveFile(relativePath: string): boolean {
  const base = path.basename(relativePath).toLowerCase();

  if (ALLOWED_ENV_TEMPLATES.has(base)) {
    return false;
  }

  if (SENSITIVE_BASENAMES.has(base) || base.startsWith(".env.")) {
    return true;
  }

  return SENSITIVE_EXTENSIONS.has(path.extname(base));
}

function detectLanguage(filePath: string | null): string | null {
  if (!filePath) return null;

  const base = path.basename(filePath).toLowerCase();

  if (
    base === "dockerfile" ||
    base.startsWith("dockerfile.") ||
    base.endsWith(".dockerfile") ||
    base === "containerfile"
  ) {
    return "Dockerfile";
  }

  if (base === "makefile" || base === "gnumakefile") return "Makefile";
  if (base === "jenkinsfile") return "Groovy";
  if (base === "gemfile" || base === "rakefile" || base === "podfile") {
    return "Ruby";
  }

  const extension = path.extname(base);

  const languages: Record<string, string> = {
    ".py": "Python",
    ".js": "JavaScript",
    ".jsx": "JavaScript",
    ".mjs": "JavaScript",
    ".cjs": "JavaScript",
    ".ts": "TypeScript",
    ".tsx": "TypeScript",
    ".mts": "TypeScript",
    ".cts": "TypeScript",
    ".java": "Java",
    ".kt": "Kotlin",
    ".kts": "Kotlin",
    ".scala": "Scala",
    ".go": "Go",
    ".rs": "Rust",
    ".php": "PHP",
    ".rb": "Ruby",
    ".cs": "C#",
    ".cpp": "C++",
    ".c": "C",
    ".swift": "Swift",
    ".html": "HTML",
    ".css": "CSS",
    ".sql": "SQL",
    ".sh": "Shell",
    ".yaml": "YAML",
    ".yml": "YAML",
    ".json": "JSON",
    ".toml": "TOML",
    ".xml": "XML",
    ".tf": "Terraform",
    ".hcl": "HCL"
  };

  return languages[extension] ?? null;
}

function getSearchDirs(root: string, filePath: string | null): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();

  const add = (dir: string): void => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    const rel = path.relative(root, resolved);
    if (
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      return;
    }
    seen.add(resolved);
    dirs.push(resolved);
  };

  if (filePath) {
    let current = path.dirname(path.resolve(root, filePath));
    while (current !== root) {
      add(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  add(root);
  return dirs;
}

function stripHashComments(content: string): string {
  return content.replace(/#[^\r\n]*/gm, "");
}

function detectFramework(
  root: string,
  filePath: string | null
): string | null {
  for (const dir of getSearchDirs(root, filePath)) {
    const packageJson = readText(path.join(dir, "package.json"));

    if (packageJson) {
      try {
        const data = JSON.parse(packageJson) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };

        const dependencies = {
          ...data.dependencies,
          ...data.devDependencies
        };

        if (dependencies.next) return "Next.js";
        if (dependencies.react) return "React";
        if (dependencies.vue) return "Vue";
        if (dependencies["@angular/core"]) return "Angular";
        if (dependencies.express) return "Express.js";
        if (dependencies.fastify) return "Fastify";
      } catch {
        // Invalid package.json: continue with other project files.
      }
    }

    const pythonFiles = stripHashComments(
      [
        readText(path.join(dir, "requirements.txt")),
        readText(path.join(dir, "pyproject.toml")),
        readText(path.join(dir, "Pipfile"))
      ].join("\n")
    );

    if (/\bflask\b/i.test(pythonFiles)) return "Flask";
    if (/\bfastapi\b/i.test(pythonFiles)) return "FastAPI";
    if (/\bdjango\b/i.test(pythonFiles)) return "Django";

    const jvmFiles = [
      readText(path.join(dir, "pom.xml")),
      readText(path.join(dir, "build.gradle")),
      readText(path.join(dir, "build.gradle.kts"))
    ].join("\n");

    if (/spring-boot/i.test(jvmFiles)) return "Spring Boot";
  }

  return null;
}

function detectTests(
  root: string,
  filePath: string | null
): {
  hasTests: boolean;
  testCommand: string | null;
} {
  const testLocations = ["tests", "test", "__tests__", "spec"];
  const testFiles = [
    "pytest.ini",
    "tox.ini",
    "conftest.py",
    "jest.config.js",
    "jest.config.ts",
    "vitest.config.ts",
    "vitest.config.js",
    "vitest.config.mjs"
  ];

  let hasTestDirectory = false;
  let hasTestConfig = false;
  let hasPythonProject = false;
  let hasPytestSignal = false;
  let testCommand: string | null = null;

  for (const dir of getSearchDirs(root, filePath)) {
    if (testLocations.some((name) => isDirectory(path.join(dir, name)))) {
      hasTestDirectory = true;
    }

    if (testFiles.some((name) => exists(path.join(dir, name)))) {
      hasTestConfig = true;
    }

    if (
      exists(path.join(dir, "pytest.ini")) ||
      exists(path.join(dir, "conftest.py"))
    ) {
      hasPythonProject = true;
      hasPytestSignal = true;
    }

    const reqText = readText(path.join(dir, "requirements.txt"));
    const pyprojectText = readText(path.join(dir, "pyproject.toml"));
    const pipfileText = readText(path.join(dir, "Pipfile"));

    if (reqText || pyprojectText || pipfileText) {
      hasPythonProject = true;
      const combinedPython = stripHashComments(
        `${reqText}\n${pyprojectText}\n${pipfileText}`
      );
      if (/\bpytest\b/i.test(combinedPython)) {
        hasPytestSignal = true;
      }
    }

    if (!testCommand) {
      const packageJson = readText(path.join(dir, "package.json"));

      if (packageJson) {
        try {
          const data = JSON.parse(packageJson) as {
            scripts?: Record<string, string>;
          };

          const testScript = data.scripts?.test;

          if (
            typeof testScript === "string" &&
            testScript.trim() &&
            !/error:\s*no test specified/i.test(testScript)
          ) {
            const rel = path.relative(root, dir);
            testCommand = rel ? `npm --prefix "${rel}" test` : "npm test";
          }
        } catch {
          // Do not infer a command from invalid configuration.
        }
      }
    }
  }

  if (
    !testCommand &&
    (hasPytestSignal || (hasPythonProject && hasTestDirectory))
  ) {
    testCommand = "pytest";
  }

  return {
    hasTests:
      hasTestDirectory ||
      hasTestConfig ||
      hasPytestSignal ||
      testCommand !== null,
    testCommand
  };
}

function resolveIssueFile(
  realRoot: string,
  issue: SonarIssue
): string | null {
  const component = issue.component?.trim();

  if (!component) return null;

  // Sonar components commonly use: projectKey:relative/file/path
  const separator = component.indexOf(":");
  const relativePath =
    separator >= 0 ? component.slice(separator + 1) : component;

  if (
    !relativePath ||
    relativePath.includes("\0") ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }

  const candidate = path.resolve(realRoot, relativePath);
  let realFile: string;

  try {
    realFile = fs.realpathSync(candidate);
    if (!fs.statSync(realFile).isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  const relativeToRoot = path.relative(realRoot, realFile);

  // Reject paths (including symlinks) escaping the repository root.
  if (
    !relativeToRoot ||
    relativeToRoot === ".." ||
    relativeToRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToRoot)
  ) {
    return null;
  }

  return realFile;
}

function extractSourceSnippet(
  filePath: string,
  line: number | null
): string | null {
  if (!line || !Number.isInteger(line) || line < 1) {
    return null;
  }

  const content = readText(filePath);

  if (!content || content.includes("\0")) return null;

  const lines = content.split(/\r?\n/);

  if (line > lines.length) {
    return null;
  }

  const start = Math.max(0, line - 1 - CONTEXT_LINES);
  const end = Math.min(lines.length, line + CONTEXT_LINES);

  const snippet = lines
    .slice(start, end)
    .map((value, index) => `${start + index + 1}: ${value}`)
    .join("\n");

  return snippet.slice(0, MAX_SNIPPET_LENGTH);
}

export function createRepoContext(
  repositoryPath: string,
  issue: SonarIssue
): RepoContext {
  const resolvedInput = path.resolve(repositoryPath);

  if (!isDirectory(resolvedInput)) {
    throw new Error(`Repository directory does not exist: ${resolvedInput}`);
  }

  const realRoot = fs.realpathSync(resolvedInput);
  const issueFile = resolveIssueFile(realRoot, issue);
  const filePath = issueFile ? path.relative(realRoot, issueFile) : null;
  const sensitive = filePath ? isSensitiveFile(filePath) : false;
  const tests = detectTests(realRoot, filePath);

  return {
    language: detectLanguage(filePath),
    framework: detectFramework(realRoot, filePath),
    hasTests: tests.hasTests,
    testCommand: tests.testCommand,
    filePath,
    sourceSnippet:
      issueFile && !sensitive
        ? extractSourceSnippet(issueFile, issue.line ?? null)
        : null
  };
}
