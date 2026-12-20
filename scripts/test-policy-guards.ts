import assert from "node:assert/strict";
import type { SonarIssue } from "./issue-queue.js";
import {
  applyDecisionPolicy,
  parseOmegaAssessment,
  type OmegaAssessment
} from "./omega-decision.js";

function makeIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "test-issue-1",
    rule: "typescript:S8786",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Simplify this regular expression to reduce its runtime.",
    component: "demo/repo:src/helper.ts",
    project: "demo/repo",
    status: "OPEN",
    line: 12,
    ...overrides
  };
}

function makeAssessment(overrides: Partial<OmegaAssessment> = {}): OmegaAssessment {
  return {
    decision: "FIX",
    confidence: 0.92,
    impact: 0.4,
    complexity: 1,
    regressionRisk: 0.1,
    testability: 0.95,
    evidenceQuality: 0.9,
    evidence: ["src/helper.ts:12 matches reported rule."],
    reasoning: "Localized, behavior-preserving change covered by unit tests.",
    ...overrides
  };
}

// 1. SKIP on CRITICAL VULNERABILITY (e.g., HookRelay python:S4502) must DEFER
const csrfSkip = applyDecisionPolicy(
  makeIssue({
    key: "AaKPMQeFi3wRhyAg_oLj",
    rule: "python:S4502",
    severity: "CRITICAL",
    type: "VULNERABILITY",
    message: "Make sure disabling CSRF protection is safe here."
  }),
  makeAssessment({ decision: "SKIP", confidence: 0.9, evidenceQuality: 0.9 })
);
assert.equal(csrfSkip.decision, "DEFER");
assert.ok(csrfSkip.overrides.some((m) => /cannot be skipped/i.test(m)));
console.log("PASS: SKIP on CRITICAL vulnerability overridden to DEFER");

// 2. SKIP on VULNERABILITY without sensitive keywords (e.g., javascript:S2245) must DEFER
const prngSkip = applyDecisionPolicy(
  makeIssue({
    key: "AaKPMQcqi3wRhyAg_oLi",
    rule: "javascript:S2245",
    severity: "MAJOR",
    type: "VULNERABILITY",
    message: "Make sure that using this pseudorandom number generator is safe here."
  }),
  makeAssessment({ decision: "SKIP", confidence: 0.95, evidenceQuality: 0.95 })
);
assert.equal(prngSkip.decision, "DEFER");
console.log("PASS: SKIP on MAJOR vulnerability without keyword match overridden to DEFER");

// 3. SKIP on non-security CODE_SMELL with high confidence stays SKIP
const benignSkip = applyDecisionPolicy(
  makeIssue({ rule: "typescript:S1135", severity: "INFO", type: "CODE_SMELL", message: "Track TODO comment." }),
  makeAssessment({ decision: "SKIP", confidence: 0.9, evidenceQuality: 0.85 })
);
assert.equal(benignSkip.decision, "SKIP");
assert.equal(benignSkip.overrides.length, 0);
console.log("PASS: high-confidence SKIP on benign code smell preserved");

// 4. Low-confidence SKIP on benign code smell becomes DEFER
const weakSkip = applyDecisionPolicy(
  makeIssue({ rule: "typescript:S1135", severity: "INFO", type: "CODE_SMELL", message: "Track TODO comment." }),
  makeAssessment({ decision: "SKIP", confidence: 0.6, evidenceQuality: 0.85 })
);
assert.equal(weakSkip.decision, "DEFER");
assert.ok(weakSkip.overrides.some((m) => /insufficient evidence/i.test(m)));
console.log("PASS: low-confidence SKIP deferred");

// 5. FIX on VULNERABILITY (no sensitive keyword) must DEFER
const vulnFix = applyDecisionPolicy(
  makeIssue({ rule: "custom:S9999", type: "VULNERABILITY", message: "Check runtime safety." }),
  makeAssessment({ decision: "FIX", confidence: 0.98 })
);
assert.equal(vulnFix.decision, "DEFER");
console.log("PASS: FIX on VULNERABILITY type deferred");

// 6. FIX on clean non-sensitive CODE_SMELL stays FIX
const safeFix = applyDecisionPolicy(makeIssue(), makeAssessment());
assert.equal(safeFix.decision, "FIX");
assert.equal(safeFix.autonomousEligible, true);
assert.equal(safeFix.overrides.length, 0);
console.log("PASS: safe FIX remains autonomous-eligible");

// 7. parseOmegaAssessment wraps malformed JSON and validates evidence cleanly
assert.throws(
  () => parseOmegaAssessment('{"decision": "FIX", "evidence": ["unterminated}'),
  /Omega returned invalid JSON:/
);
assert.throws(
  () =>
    parseOmegaAssessment(
      JSON.stringify({ ...makeAssessment(), evidence: [] })
    ),
  /count=0/
);
assert.throws(
  () =>
    parseOmegaAssessment(
      JSON.stringify({ ...makeAssessment(), evidence: [123] })
    ),
  /non_string_or_empty/
);
const parsedFenced = parseOmegaAssessment(
  `\`\`\`json\n${JSON.stringify(makeAssessment())}\n\`\`\``
);
assert.equal(parsedFenced.decision, "FIX");
console.log("PASS: parseOmegaAssessment strict JSON & evidence diagnostics");

console.log("ALL POLICY GUARD TESTS PASSED");
