# Usage-funnel TAKE promotion backtest — Dec 22-29, 2026

Read-only `nba_prop_log` on lyrid-prod. Graded win/loss rows only.

Historical rows do not have variant (b) injury-snapshot projections. This backtest uses the logged projection and edge as the available proxy for "projection under the line" and "positive edge". Live promotions will use variant (b). Questionable teammate returns were not stored on these rows, so that skip could not be applied historically.

Centers were not promoted. Flagged guard unders, including guard rebound unders, stayed AVOID.

## Guardrails applied

- usage-funnel flag
- forward under, or rebound under and not a center or guard
- logged projection under the opening line
- positive edge
- player Available
- latest line not 1+ point below the opening line
- one promoted leg per player
- at most 4 promoted TAKEs per slate, ranked by edge

## Raw segments vs eligible

| Segment | Raw graded | Notes |
| --- | --- | --- |
| Flagged forward unders | 133 (94-39, 70.7%) | Includes forward rebound unders |
| Flagged rebound unders | 56 (38-18, 67.9%) | 25 F, 27 G, 4 C |
| Guard rebound unders held at AVOID | 27 (19-8) | Guard-under suppression wins |
| Center rebound unders held back | 4 (3-1) | Only four centers overall |

Dec 25 had flagged forward/rebound unders, but none had projection under the line, so that slate promoted 0.

## Capped promotions by slate

| Date | Forward | Rebound | Slate | W-L |
| --- | --- | --- | --- | --- |
| 2026-12-22 | 2 | 2 | 4 | 4-0 |
| 2026-12-23 | 3 | 1 | 4 | 2-2 |
| 2026-12-25 | 0 | 0 | 0 | — |
| 2026-12-26 | 3 | 1 | 4 | 3-1 |
| 2026-12-27 | 3 | 1 | 4 | 2-2 |
| 2026-12-28 | 3 | 1 | 4 | 2-2 |
| 2026-12-29 | 2 | 2 | 4 | 3-1 |
| Total | 16 | 8 | 24 | 16-8 (66.7%) |

Forward promotions under the guardrails: 9-7 (56.3%). Rebound promotions: 7-1 (87.5%). 16 unique players.

The raw forward-under record was 94-39. After requiring projection under the line, positive edge, Available, one leg per player, and the slate cap, the promoted forward subset in this week was 9-7. That is below 58%, but the automatic demotion waits for 40 graded promoted picks or two losing slates with 6+ picks. The cap kept every slate under 6 promotions, so neither demotion would have fired in this window.

Live tracking should watch the forward-under promotion separately from the raw shadow record.
