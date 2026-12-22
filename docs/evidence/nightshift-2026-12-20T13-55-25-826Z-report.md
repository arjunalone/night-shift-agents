# NightShift Run Report — `nightshift-2026-12-20T13-55-25-826Z`

- **Project:** `arjunalone_night-shift-agents`
- **Repository:** `/home/arjun/night-shift-agents`
- **Mode:** live-draft-pr
- **JSONL Trace:** `/home/arjun/night-shift-agents/runs/nightshift-2026-12-20T13-55-25-826Z.jsonl`

## Issue Outcomes

| Issue | Rule | Triage | Outcome | PR | Sonar | Note |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `AaKPqlXBgDY9Fuzk-jsy` | `typescript:S8786` | FIX (0.95) | LOCAL_VERIFICATION_PASSED_NOT_IN_SCOPE | [#2](https://github.com/arjunalone/night-shift-agents/pull/2) | NOT_IN_SCOPE (gate=OK) | Quality Gate OK on pull_request "2" (originalIssueState=NOT_IN_SCOPE, issueConfirmedFixed=false). |

## Telemetry Summary

- **Total events:** 12
- **Retries / Fallbacks / Rate limits / Timeouts:** 0 / 2 / 1 / 1
- **Tool calls / Errors / Denials / Success rate:** 4 / 0 / 0 / 100.0%
- **Known tokens (in / out):** 35079 / 463 (unknown-usage events: 2)
- **Known spend (USD):** $0.008316 (unknown-cost events: 3)

### Latency by Stage

- **controller:** count=1, avg=669 ms, max=669 ms
- **sync:** count=1, avg=805 ms, max=805 ms
- **triage:** count=1, avg=3812 ms, max=3812 ms
- **worktree:** count=1, avg=53 ms, max=53 ms
- **tirion:** count=3, avg=86029 ms, max=242124 ms
- **verify:** count=1, avg=7384 ms, max=7384 ms
- **pr:** count=1, avg=8333 ms, max=8333 ms
- **sonar:** count=1, avg=77490 ms, max=77490 ms
