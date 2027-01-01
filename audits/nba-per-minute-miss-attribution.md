# NBA per-minute miss attribution

Model: `2027-01-01.perminute.1`
Graded props scored: 6052. TAKE/LEAN misses: 319. All misses: 2966.

Forecast error is split into minutes, opportunity, conversion, and residual.
Rebound chances and potential assists are proxies; tracking data is not in the repo.

## TAKE / LEAN misses

| Driver | Count | Share |
| --- | --- | --- |
| minutes | 58 | 18.2% |
| opportunity | 75 | 23.5% |
| conversion | 186 | 58.3% |
| residual | 0 | 0.0% |

Preventable TAKE/LEAN misses (minutes or opportunity, with a matching pregame flag): 86 / 319 (27.0%).
Unavoidable TAKE/LEAN misses (conversion or residual variance): 186 / 319 (58.3%).
Minutes or opportunity misses without a matching pregame flag: 47 / 319 (14.7%).
A teammate absence, blowout spread, back-to-back, or role change is treated as predictable only when it matches the dominant minutes or opportunity error.

## All graded misses

Minutes 735, opportunity 879, conversion 1319, residual 33.
Predictable 1094; unavoidable 1352.

Per-prop rows: `audits/nba-per-minute-miss-attribution.csv`.