import { searchSonarIssues } from "../tools.js";

try {
  const result = await searchSonarIssues();

  console.log("===== SONARQUBE CONNECTION SUCCESS =====");
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error("===== SONARQUBE CONNECTION FAILED =====");

  if (error instanceof Error) {
    console.error(error.message);
  } else {
    console.error("Unknown error");
  }

  process.exitCode = 1;
}
