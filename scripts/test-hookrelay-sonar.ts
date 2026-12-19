import { searchSonarIssues } from "../tools.js";

try {
  const result = await searchSonarIssues(
    "arjunalone_hookrelay",
    100
  );

  console.log("===== HOOKRELAY LIVE SONARQUBE ISSUES =====");
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(
    "SonarQube request failed:",
    error instanceof Error ? error.message : "Unknown error"
  );
  process.exitCode = 1;
}
