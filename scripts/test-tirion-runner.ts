import { runTirion } from "./tirion-runner.js";

const result = await runTirion({
  cwd: process.cwd(),
  prompt:
    "Inspect the current repository without modifying, creating, or deleting any files. Reply with exactly: TYPESCRIPT_RUNNER_OK",
  timeoutSeconds: 120,
  maxModelRequests: 2
});

console.log("===== TIRION RUNNER RESULT =====");
console.log(JSON.stringify(result, null, 2));

if (!result.success) {
  console.error("Runner test failed.");
  process.exitCode = 1;
} else if (result.finalText.trim() !== "TYPESCRIPT_RUNNER_OK") {
  console.error("Unexpected final response.");
  process.exitCode = 1;
} else {
  console.log("RUNNER TEST PASSED");
}
