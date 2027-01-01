# NBA shadow absence redistribution — chronological backtest

Date: 2027-01-01  
Model: `2027-01-01.absence.1`  
Script: `node scripts/nba-absence-redistribution-backtest.mjs --props /tmp/nba-absence/props.json`  
Live board: unchanged. Forecasts are logged only.

Signed median bias = median(prediction − actual). Positive means the forecast was too high.

## What was scored

- ESPN box scores from 2026-10-21 through 2026-12-31.
- Graded `nba_prop_log` props. Out-of-sample window: **2026-12-17 through 2026-12-31**, plus the small 2026-11-19 slate.
- Absence games only: a teammate was listed Out on a timestamped injury snapshot (2026-12-30 onward), named on the logged `teammates_out` list, or, before those records existed, missed the team's last two games (the PR #54 proxy).
- 4,297 identical unseen props, 93 games. Features use only games and availability known before tip.
- Locked line is `locked_line`, else `latest_line`, else opening `line`.
- Redistribution starts from with-teammate minutes and opportunity when that sample exists, then adds a shrunk share of the vacated pool. Team extra minutes cannot exceed the vacated total, and tracked minutes cannot exceed 240.

## Locked pre-tip forecasts vs the market line, absence games

| Forecast | MAE | Median bias |
| --- | --- | --- |
| Market line | **4.528** | +0.50 |
| Shadow per-minute (PR #54) | 4.779 | +0.48 |
| Absence redistribution | 4.959 | +0.04 |
| Live Lyrid | 4.996 | +1.30 |

Redistribution MAE − line MAE = **+0.431** (game-clustered 95% CI +0.246 to +0.663). The model does **not** beat the market line.

Redistribution MAE − per-minute MAE = **+0.180** (CI −0.012 to +0.436). It does **not** beat the PR #54 shadow.

Redistribution MAE − live Lyrid MAE = **−0.037** (CI −0.285 to +0.235). The small MAE edge versus live Lyrid is not distinguishable from zero.

| Market | n | Redistribution MAE | Per-minute MAE | Live Lyrid MAE | Line MAE | Redistribution median bias |
| --- | --- | --- | --- | --- | --- | --- |
| assists | 298 | 1.850 | 1.823 | 1.895 | 1.720 | +0.18 |
| points | 728 | 5.260 | 5.163 | 5.410 | 5.010 | +0.18 |
| pra | 731 | 7.111 | 6.780 | 7.071 | 6.328 | −0.06 |
| pts_asts | 666 | 6.140 | 5.912 | 6.139 | 5.635 | −0.19 |
| pts_rebs | 737 | 6.414 | 6.190 | 6.473 | 5.852 | −0.04 |
| rebounds | 545 | 2.144 | 2.044 | 2.170 | 1.927 | 0.00 |
| rebs_asts | 592 | 2.950 | 2.807 | 2.962 | 2.628 | +0.02 |

No market beats the line on MAE. Redistribution is close to live Lyrid on points and combos, and still behind the per-minute shadow on every market.

## Selection vs blind unders, locked lines

A pick is taken only when P(side) clears the threshold. Blind unders are scored on those same props.

| Threshold | Props | Model hit | Blind under hit | Model − blind under (95% CI) |
| --- | --- | --- | --- | --- |
| 55% | 3,346 | 53.3% | 51.6% | +1.7 pp [−0.6, +3.6] |
| 58% | 2,821 | 53.5% | 52.1% | +1.4 pp [−0.9, +3.6] |
| 60% | 2,500 | 54.4% | 52.0% | +2.4 pp [+0.2, +4.6] |

At 55% and 58% the model does **not** reliably beat blind unders. At 60% the interval clears zero on this window; that is one threshold on one absence sample, not a promotion result.

## Preventable TAKE/LEAN misses

PR #54 counted 86 preventable TAKE/LEAN misses, 84 of them after a known teammate absence. Re-reading `audits/nba-per-minute-miss-attribution.csv` with the same miss rule finds **83** TAKE/LEAN misses that are predictable and flagged `known_teammate_absence`. All 83 matched a redistribution forecast.

- **34 / 83** moved to the correct side of the locked line.
- **54 / 83** would have left TAKE/LEAN: the redistribution side disagreed with the logged side, or P(logged side) fell below 55%.
- **29 / 83** stayed a miss on the logged side and still cleared the 55% shadow threshold.

Those counts are shadow counterfactuals. Live TAKE / LEAN / AVOID did not change.

## What the two-week forward observation should watch

Keep this in shadow through the Jan 15 audit. The read-only script is `node scripts/nba-absence-redistribution-forward-report.mjs --from 2027-01-01 --to 2027-01-15`.

Watch:

1. Absence-game MAE versus live Lyrid, the PR #54 per-minute shadow, and the locked line.
2. Whether TAKE/LEAN misses with a known Out teammate move to the correct side or lose TAKE/LEAN confidence.
3. Selection at 55/58/60 versus blind unders on the same props, with game-clustered intervals.
4. Absence-list timestamps: every logged list should be captured before tip.

Do not promote this model, and do not refit live calibration from it. The backtest does not beat the market, and it does not beat the per-minute shadow.

## Data still missing

- Timestamped pregame spreads for most of the window. ESPN pickcenter lines are the stand-in.
- Historical confirmed lineups.
- Injury snapshots before 2026-12-30. Earlier absences use logged teammate names when they match a prior box, otherwise the missed-last-two-games proxy.
