# NBA shadow minutes model — chronological backtest

Date: 2026-12-31  
Model: `2026-12-31.minutes.1`  
Script: `node scripts/nba-shadow-minutes-backtest.mjs --props /tmp/nba-shadow-props.json`  
Live board: unchanged. Shadow minutes and minutes × per-minute-rate forecasts are logged only.

Signed error = prediction − actual. Positive means the forecast was too high.

## What was scored

- ESPN box scores from 2026-10-21 through 2026-12-30, so every scored game has prior history.
- Player-games for players who had a graded PrizePicks prop in `nba_prop_log`.
- Out-of-sample window: **2026-12-12 through 2026-12-30**. Earlier games are history for the baseline, rotation patterns, and last-10 comparison.
- Features use only games before tip. Actual minutes, final margin, and tonight’s starter flag are outcomes or diagnostic slices.
- Historical confirmed lineups and timestamped injury snapshots are missing before 2026-12-30. The backtest uses the prior-10 start rate for role, and treats a rotation teammate as out only if they missed the last two team games.
- Pregame spreads were not stored on the prop log. ESPN pickcenter lines are the historical stand-in and may be closing numbers.

A few rotation and blowout constants were tightened after the first chronological run, because that run’s absence proxy treated one missed game as an injury and inflated minutes. The numbers below are from the tightened model on the same chronological split. They are not a second untouched holdout.

## Minutes, out of sample

2,280 player-games, 141 games.

| Slice | n | Shadow MAE | Shadow bias | Last-10 MAE | Last-10 bias | Shadow − last-10 MAE (game-clustered 95% CI) |
| --- | --- | --- | --- | --- | --- | --- |
| Overall | 2280 | **4.379** | +0.097 | 4.441 | −0.335 | −0.062 [−0.120, −0.013] |
| Actual blowout 20+ | 400 | 4.706 | +2.087 | 4.731 | +1.625 | −0.025 [−0.171, +0.098] |
| Shadow projection 32+ | 523 | 3.357 | +1.075 | 3.322 | +0.725 | +0.035 [−0.068, +0.165] |
| Last-10 minutes 32+ | 512 | 3.285 | +0.818 | 3.269 | +0.809 | +0.016 [−0.083, +0.124] |
| Bench (start rate ≤ 0.30) | 924 | 4.870 | −0.360 | 4.946 | −1.176 | −0.076 [−0.160, −0.004] |
| Starter (start rate ≥ 0.70) | 1189 | 3.916 | +0.429 | 3.938 | +0.303 | −0.022 [−0.097, +0.050] |
| 2+ teammates out (pregame proxy) | 414 | 4.521 | +0.536 | 4.667 | −0.464 | −0.146 [−0.256, −0.027] |

On the logged Lyrid minutes subset inside this window (n = 828, role postgame minutes exist from 2026-12-26), live Lyrid MAE is **5.149** with bias **+3.308**. That matches the earlier finding that Lyrid over-projects minutes. Last-10 remains nearly unbiased.

The shadow model beats last-10 overall and on bench and 2+ teammate-out games. It does not beat last-10 on the 32+ minute slices. Blowout games are still over-projected, by both last-10 and the shadow model.

## Stat forecasts vs the market line

Primary KPI: forecast MAE against the market line on identical previously unseen props.

5,228 props, 98 games. One row per game / player / market. Line is `locked_line` when present, otherwise the opening `line`. Shadow stat = predicted minutes × the player’s prior-10 per-minute rate. No calibration factor is applied.

| Forecast | MAE | Bias |
| --- | --- | --- |
| Market line | **4.478** | +0.073 |
| Last-10 minutes × prior rate | 4.711 | −0.193 |
| Shadow minutes × prior rate | 4.724 | +0.016 |
| Live Lyrid projection | 4.978 | +1.353 |
| Oracle actual minutes × prior rate | 3.984 | −0.115 |

Shadow MAE − line MAE = **+0.246** (game-clustered 95% CI +0.156 to +0.356). The shadow forecast does **not** beat the market line. The oracle row is an upper bound, not an achievable pregame result.

| Market | n | Shadow MAE | Line MAE |
| --- | --- | --- | --- |
| assists | 359 | 1.853 | 1.719 |
| points | 893 | 5.093 | 4.883 |
| pra | 892 | 6.570 | 6.188 |
| pts_asts | 811 | 5.842 | 5.552 |
| pts_rebs | 900 | 6.078 | 5.767 |
| rebounds | 661 | 2.074 | 1.977 |
| rebs_asts | 712 | 2.873 | 2.685 |

Secondary check, same props only: shadow side hit rate 50.4% vs blind under 53.1%. Difference −2.7 pp, game-clustered 95% CI −6.2 to +0.4 pp. This is not a promotion bar.

## Data still missing

- Timestamped pregame spreads on `nba_prop_log`. Live logging now stores the ESPN scoreboard spread and capture time. Historical rows do not have it.
- Confirmed lineups at prediction time for past slates. Live logging stores the confirmed starter flag when ESPN has posted five starters.
- Injury snapshots before 2026-12-30. The snapshot table currently covers 2026-12-30 and 2026-12-31 only.
- Closing vs prediction-time line identity for every historical prop. `locked_line` exists on 672 rows.

## Logging

Each analyzed prop stores:

- `analysis_context.minutesShadow` — inputs, quantiles, rotation, game script, per-minute rates, shadow stat map
- `analysis_context.spread` and `spreadCapturedAt`
- `variant_reads.minutes`
- `shadow_tags` includes `minutes_shadow`

No migration. Existing jsonb columns are used. Calibration is not refit. Live market calibration stays behind the default-off flag from #48. Logged-side grading from #45 is unchanged. Open #47 is left alone.
