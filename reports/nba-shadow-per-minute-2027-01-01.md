# NBA shadow per-minute production model — chronological backtest

Date: 2027-01-01  
Model: `2027-01-01.perminute.1`  
Script: `node scripts/nba-shadow-per-minute-backtest.mjs --props /tmp/nba-per-minute/props.json`  
Live board: unchanged. Forecasts are logged only.

Signed median bias = median(prediction − actual). Positive means the forecast was too high.

## What was scored

- ESPN box scores from 2026-10-21 through 2026-12-31.
- Graded `nba_prop_log` props. Out-of-sample window: **2026-12-17 through 2026-12-31**, plus the small 2026-11-19 slate. Priors and rates use only games before each tip.
- 6,022 identical unseen props, 107 games.
- Opening and locked lines are scored separately. Locked line is `locked_line`, else `latest_line`, else opening `line`. `locked_line` exists on 1,251 rows, mostly from 2026-12-30 onward.
- Shadow minutes come from the merged minutes model. This forecast is shadow minutes × opportunity × conversion.
- Combos are convolved from the component distributions, with a residual correlation bump. Combos are not fit directly.

## Proxies

Tracking data the repo cannot access:

- Rebound chances: team + opponent missed field goals and free throws, scaled by minutes, pace, and the OREB/DREB split.
- Potential assists / touches: `(FGA + AST + TOV)` per minute, with teammates’ field goals made as the finish pool.

Points opportunity uses true-shooting attempts from FGA and FTA. Conversion is points per true-shooting attempt.

## Locked pre-tip forecasts vs the market line

| Forecast | MAE | Median bias |
| --- | --- | --- |
| Market line | **4.511** | +0.50 |
| Shadow minutes × prior rate | 4.740 | +0.32 |
| Per-minute component model | 4.815 | +0.35 |
| Last-10 stat median | 4.841 | −0.25 |
| Live Lyrid | 5.002 | +1.40 |

Per-minute MAE − line MAE = **+0.304** (game-clustered 95% CI +0.198 to +0.412). The model does **not** beat the market line. It is also slightly worse than the shadow minutes × prior-rate forecast.

Opening lines, same props: per-minute MAE 4.815 vs opening-line MAE 4.539, difference +0.276 (CI +0.168 to +0.389).

| Market | n | Per-minute MAE | Line MAE | Live Lyrid MAE | Shadow minutes MAE | Last-10 MAE | Per-minute median bias |
| --- | --- | --- | --- | --- | --- | --- | --- |
| assists | 428 | 1.846 | 1.720 | 1.896 | 1.819 | 1.827 | +0.255 |
| points | 1008 | 5.097 | 4.873 | 5.297 | 5.054 | 5.210 | +0.365 |
| pra | 1029 | 6.850 | 6.292 | 7.069 | 6.674 | 6.812 | +0.420 |
| pts_asts | 932 | 5.977 | 5.632 | 6.176 | 5.883 | 6.041 | −0.125 |
| pts_rebs | 1035 | 6.265 | 5.851 | 6.499 | 6.163 | 6.284 | +0.420 |
| rebounds | 762 | 2.062 | 1.958 | 2.218 | 2.047 | 2.046 | +0.500 |
| rebs_asts | 828 | 2.889 | 2.714 | 3.050 | 2.877 | 2.921 | +0.365 |

No market beats the line on MAE.

## Selection vs blind unders, locked lines

A pick is taken only when P(side) clears the threshold. Blind unders and overs are scored on those same props. ROI is at −110.

On all 5,930 decided locked props, blind unders hit 53.3% (ROI +1.8%).

| Threshold | Props | Games | Model hit | Model ROI | Blind under hit | Blind under ROI | Model − blind under (95% CI) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 55% | 4,216 | 107 | 52.6% | +0.4% | 54.2% | +3.5% | −1.6 pp [−4.6, +1.1] |
| 58% | 3,358 | 105 | 53.1% | +1.4% | 53.9% | +3.0% | −0.8 pp [−3.8, +2.1] |
| 60% | 2,819 | 105 | 52.9% | +1.0% | 53.6% | +2.4% | −0.7 pp [−4.1, +2.4] |

The model does **not** beat blind unders on the same eligible props. Opening-line selection is the same story: at 55%, model 52.8% vs blind under 54.6%, difference −1.8 pp [−5.0, +0.9].

## TAKE / LEAN miss attribution

319 TAKE/LEAN misses:

| Dominant driver | Count | Share | Pregame reading |
| --- | --- | --- | --- |
| Conversion | 186 | 58.3% | Mostly unavoidable shooting / finishing variance |
| Opportunity | 75 | 23.5% | Preventable only when a teammate absence or role change was known |
| Minutes | 58 | 18.2% | Preventable when a blowout spread, back-to-back, role change, or absence was known |
| Residual | 0 | 0.0% | Actual = minutes × opportunity × conversion by construction, so leftover identity error is ~0 |

- Preventable: **86 / 319 (27.0%)** — minutes or opportunity was the dominant miss, and a matching pregame flag was present. Known teammate absence is on 84 of those 86.
- Unavoidable conversion variance: **186 / 319 (58.3%)**.
- Minutes or opportunity misses without a matching pregame flag: **47 / 319 (14.7%)**. These are model errors, not labeled predictable.

The useful next step is the 86 preventable TAKE/LEAN misses, especially usage/opportunity after a known absence. Conversion variance is the majority of miss volume and is not a promotion path. Do not promote this model, and do not refit live calibration from it.

Per-prop rows: `audits/nba-per-minute-miss-attribution.csv`.

## Data still missing

- Timestamped pregame spreads for most of the window. ESPN pickcenter lines are the stand-in.
- Historical confirmed lineups.
- Injury snapshots before 2026-12-30. Earlier absences use a missed-last-two-games proxy.
