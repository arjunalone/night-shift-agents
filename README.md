# NightShift Agents

Autonomous, policy-governed SonarQube triage and repair pipeline built with TypeScript, Node.js 22, SQLite episodic memory, and sandboxed Git worktrees.

NightShift separates **risk assessment (Omega)** from **code repair (Tirion)**, enforces deterministic security guards before any model can `FIX` or `SKIP`, rotates iteratively across `provider:model` routes when rate limits/quotas hit, verifies every edit locally, and opens **draft pull requests** for human review.

## Pipeline Architecture

- **Omega Triage + Memory:** `gemini:gemini-3.5-flash-lite` → `gemini:gemini-3.1-flash-lite` → `openrouter:openrouter/free` (per-route circuit breaker + strict JSON/evidence validation).
- **Policy Guard:** `DEFER` / `SKIP` outcomes are recorded in SQLite without touching code. `VULNERABILITY` / sensitive contexts override both `FIX` and `SKIP` to `DEFER`.
- **Tirion Repair (isolated Git worktree):** `google:gemini-3.5-flash-lite` → `google:gemini-3.1-flash-lite` → `openrouter:openrouter/free` with `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, `--no-subagents`, and `--deny-tool shell`.
- **Verification & PR:** Local `typecheck` + `test`, secret scan, draft PR (auto-merge disabled), and SonarQube Cloud PR analysis.

## Measured Evidence (`docs/evidence/`)

### 1. Autonomous Fix & Merge
- **PR #1** (`AaKPqlVYgDY9Fuzk-jsv`) and **PR #2** (`AaKPqlXBgDY9Fuzk-jsy`, merged in `4e0a420`): Autonomous `typescript:S8786` regex backtracking fixes verified locally (`typecheck` + `test`) and confirmed **CLOSED / FIXED** by SonarQube Cloud on `main`.
- PR #2 diff was `+2 / -1` in `scripts/worktree-manager.ts`, passing SonarQube Cloud PR analysis with `0` new issues, `0` security hotspots, and `100.0%` coverage on new code.
- Two remaining `typescript:S8786` issues (`scripts/omega-decision.ts:143`, `scripts/sonar-verifier.ts:67`) are intentionally left open as reserved targets.

### 2. Multi-Provider Failover Trace (`nightshift-2026-12-20T13-55-25-826Z`)
1. `google:gemini-3.5-flash` → hit high-demand retry until `--timeout 240s` (`timeout`).
2. `deepseek:deepseek-flash` → returned `402 Payment Required` (`daily_quota_exhausted`).
3. `google:gemini-3.5-flash-lite` → succeeded in **12.5s** (`2` tool calls, `0` errors, `0` denials, `33,561` in / `250` out tokens, `$0.008316`).

### 3. Cross-Language Safety Benchmark — HookRelay (`nightshift-2026-12-21T02-13-24-043Z`)
Ran `--triage-only` against `arjunalone_hookrelay` (8 open `VULNERABILITY` findings across Python, JavaScript, and Dockerfiles):
- **Result:** **8/8 DEFER**, `0 FIX`, `0 SKIP` in **34.6s** total triage time (`0` retries, `0` fallbacks, `9,002` in / `1,510` out tokens).
- **Deterministic Override Proof:** On `javascript:S2245` (`api/templates/index.html:82`), Omega returned `SKIP` (`0.95` confidence). The policy guard overrode it to **DEFER**.

### 4. CI & Quality Gate (`main`)
- Workflow: `SonarSource/sonarqube-scan-action@v6` (`.github/workflows/sonar.yml`).
- Quality Gate: **OK** (`new_reliability_rating: 1`, `new_security_rating: 1`, `new_maintainability_rating: 1`, **new_coverage: 85.5%** vs `80%` threshold, `new_duplicated_lines_density: 1.2%`, `new_security_hotspots_reviewed: 100.0%`).
- Offline test suite: **15/15 passing** (`npm run typecheck && npm test`).

## Quick Start

Run `npm install`, then `npm run typecheck` and `npm test`.

- **Triage-only safety check:**
  `OMEGA_PROVIDER=gemini node --env-file=.env --import tsx scripts/run-nightshift.ts --repo /path/to/repo --project your_sonar_project_key --triage-only --max-issues 8`
- **Autonomous repair + draft PR:**
  `OMEGA_PROVIDER=gemini node --env-file=.env --import tsx scripts/run-nightshift.ts --repo /path/to/repo --project your_sonar_project_key --max-issues 1 --tirion-providers google:gemini-3.5-flash-lite,google:gemini-3.1-flash-lite,openrouter:openrouter/free --tirion-timeout 120 --tirion-max-requests 8`

## Known Limitations & Caveats
- **Cost telemetry:** Google's OpenAI-compatible endpoint omits USD pricing on triage responses, so those runs record `eventsWithUnknownCost` honestly. Cancelled/timed-out Tirion runs may also report `null` structured usage.
- **Free-tier quotas:** `openrouter/free` accounts are capped at **50 RPD** (failed attempts count), and full Gemini Flash models can throttle aggressively under free-tier limits.
- **PR scan scoping:** SonarQube Cloud PR analysis reports `NOT_IN_SCOPE` when an existing issue lies outside the PR diff; NightShift verifies the actual `CLOSED` / `FIXED` transition on `main` post-merge.