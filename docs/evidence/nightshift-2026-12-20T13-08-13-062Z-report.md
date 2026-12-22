# NightShift Run Report — `nightshift-2026-12-20T13-08-13-062Z`

- **Project:** `arjunalone_night-shift-agents`
- **Repository:** `/home/arjun/night-shift-agents`
- **Mode:** live-draft-pr
- **JSONL Trace:** `/home/arjun/night-shift-agents/runs/nightshift-2026-12-20T13-08-13-062Z.jsonl`

## Issue Outcomes

| Issue | Rule | Triage | Outcome | PR | Sonar | Note |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `AaKPqlVYgDY9Fuzk-jsv` | `typescript:S8786` | DEFER (0.80) | DEFERRED | - | - | The finding reports a code smell about regex backtracking performance on line 176 of scripts/repo-context.ts. The regex /#.*$/gm is used to  |

## Telemetry Summary

- **Total events:** 3
- **Retries / Fallbacks / Rate limits / Timeouts:** 0 / 0 / 0 / 0
- **Tool calls / Errors / Denials / Success rate:** 0 / 0 / 0 / n/a
- **Known tokens (in / out):** 1408 / 228 (unknown-usage events: 0)
- **Known spend (USD):** $0.000000 (unknown-cost events: 1)

### Latency by Stage

- **controller:** count=1, avg=625 ms, max=625 ms
- **sync:** count=1, avg=1481 ms, max=1481 ms
- **triage:** count=1, avg=24404 ms, max=24404 ms
