import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { JobStore } from "./job-store.js";

const tempRoot = await mkdtemp(
  path.join(tmpdir(), "nightshift-job-store-")
);

const dbPath = path.join(tempRoot, "test.sqlite");
let store = new JobStore({ dbPath });

try {
  console.log("1. Testing insertion and duplicate prevention...");

  const firstId = store.enqueue({
    projectKey: "test-project",
    issueKey: "ISSUE-001",
    issue: { message: "Critical test issue" },
    priorityScore: 500
  });

  const duplicateId = store.enqueue({
    projectKey: "test-project",
    issueKey: "ISSUE-001",
    issue: { message: "Updated issue" },
    priorityScore: 550
  });

  assert.equal(firstId, duplicateId);
  assert.equal(store.listJobs().length, 1);

  store.enqueue({
    projectKey: "test-project",
    issueKey: "ISSUE-002",
    issue: { message: "Major test issue" },
    priorityScore: 300
  });

  console.log("Duplicate prevention passed.");

  console.log("\n2. Testing priority-based atomic claiming...");

  const first = store.claimNext("worker-1", 5000);
  const second = store.claimNext("worker-2", 5000);

  assert.ok(first);
  assert.ok(second);
  assert.equal(first.issueKey, "ISSUE-001");
  assert.equal(second.issueKey, "ISSUE-002");
  assert.notEqual(first.id, second.id);

  console.log("Priority selection and distinct claims passed.");

  console.log("\n3. Testing lease ownership and state transitions...");

  assert.throws(
    () => store.transition(first.id, "invalid-token", "fixing"),
    /lease is invalid/
  );

  store.transition(first.id, first.leaseToken, "fixing", {
    worktreePath: "/tmp/test-worktree",
    branch: "nightshift/test-001"
  });

  store.transition(first.id, first.leaseToken, "verifying", {
    tirionResult: { success: true }
  });

  store.transition(first.id, first.leaseToken, "succeeded", {
    verificationResult: { success: true }
  });

  assert.equal(store.getJob(first.id)?.state, "succeeded");
  assert.equal(store.renewLease(second.id, second.leaseToken), true);

  store.transition(second.id, second.leaseToken, "fixing");
  store.transition(second.id, second.leaseToken, "verifying");
  store.transition(second.id, second.leaseToken, "succeeded");

  console.log("Ownership, transitions and lease renewal passed.");

  console.log("\n4. Testing expired lease recovery...");

  const expiringId = store.enqueue({
    projectKey: "test-project",
    issueKey: "ISSUE-003",
    issue: { message: "Interrupted job" },
    priorityScore: 200
  });

  const expiring = store.claimNext("worker-3", 1000);

  assert.ok(expiring);
  assert.equal(expiring.id, expiringId);

  await new Promise((resolve) => setTimeout(resolve, 1150));

  const noClaim = store.claimNext("worker-4", 5000);

  assert.equal(noClaim, null);
  assert.equal(store.getJob(expiringId)?.state, "needs_review");

  console.log("Expired lease correctly moved to needs_review.");

  console.log("\n5. Testing explicit recovery and attempt limits...");

  store.requeue(expiringId);

  const recovered = store.claimNext("worker-5", 5000);

  assert.ok(recovered);
  assert.equal(recovered.issueKey, "ISSUE-003");
  assert.equal(recovered.attempts, 2);

  store.transition(recovered.id, recovered.leaseToken, "fixing");
  store.transition(recovered.id, recovered.leaseToken, "failed", {
    error: "Simulated failure"
  });

  store.requeue(recovered.id);

  const thirdAttempt = store.claimNext("worker-6", 5000);

  assert.ok(thirdAttempt);
  assert.equal(thirdAttempt.attempts, 3);

  store.transition(thirdAttempt.id, thirdAttempt.leaseToken, "fixing");
  store.transition(thirdAttempt.id, thirdAttempt.leaseToken, "failed");

  assert.throws(
    () => store.requeue(thirdAttempt.id),
    /maximum attempt count/
  );

  console.log("Explicit recovery and bounded retries passed.");

  console.log("\n6. Testing event history and persistence...");

  const events = store.listEvents(first.id);

  assert.ok(events.length >= 4);

  store.close();

  store = new JobStore({ dbPath });

  assert.equal(store.getJob(first.id)?.state, "succeeded");
  assert.equal(store.getJob(second.id)?.state, "succeeded");
  assert.equal(store.getJob(expiringId)?.state, "failed");
  assert.equal(store.getJob(expiringId)?.attempts, 3);

  assert.ok(store.listEvents(expiringId).length >= 6);

  console.log("Database persistence and event history passed.");

  console.log("\nALL JOB STORE TESTS PASSED");
} finally {
  store.close();
  await rm(tempRoot, { recursive: true, force: true });
}
