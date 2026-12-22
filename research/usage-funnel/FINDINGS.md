# NBA usage-funnel detector — development research

Date: 2026-12-22  
Status: research only. Live NBA verdicts, thresholds, and logging writers were not changed.

Roadmap: NBA cohort hit rate above 65%, close to 75% if possible. Takes through Dec 21 were 65-59-2 (52.4%), below the 57.7% breakeven. This note does not retune live thresholds.

## How detection works today

NBA analysis does **not** call `detectUsageFunnel`.

`api/_lib/basketball/usageFunnel.js` is a role-concentration scorer used by the shared basketball / WNBA path (`basketballProps.js`, `unifiedPointsEngine.js`). It starts at 35 and adds points for:

- usage rate bands (32 / 28 / 24 / thin below 17)
- touch volume (NBA elite 75+, strong 60+)
- primary creator / primary big
- missing teammate usage (`missingUsage` ≥ 20 or ≥ 10)
- two or more teammate injuries
- market-specific assist / rebound / shot share

`isFunnel` is `score >= 70`. That flag mostly tags already-high-usage players. The injury part only fires if the caller supplies `missingUsage` and `injuriesToTeammates`. NBA analyze never builds those inputs.

The live NBA path instead does four separate things:

1. `teammatesOutFor` in `api/nba/analyze.js` counts every rostered teammate whose injury-index `available` flag is false. It does not require rotation minutes or usage, and it does not exclude the player himself.
2. `projectMinutes` adds `+2.0` minutes per counted teammate, capped at `+5.0`, to **every** remaining player on that team.
3. `nbaBestBets.js` writes the why-string `teammate out — usage funnel` whenever that minutes flag is set.
4. `accuracyGuards.js` AVOIDs an UNDER when 2+ teammates are OUT, or when a same-position teammate is OUT.

PR #29 logs `usage_funnel`, `usage_shift`, `teammates_out`, `usg_pct`, and related context. Production `nba_prop_log` has those columns. On 2026-12-22 the table still held 534 rows dated 2026-11-19 through 2026-12-21, and every one of those context columns was empty. `signals` was empty on all 534 rows. Those historical rows cannot be grouped by the new fields.

Current logged `usage_funnel` is also broader than a real funnel: the writer sets it true when the why-string fired **or** `teammates_out_count > 0`.

## Data used

| Source | Window | Size |
|---|---|---|
| ESPN public scoreboard + box scores | 2026-10-20 through 2026-12-21 | 435 final games |
| Walk-forward player-games with ≥5 prior games | same | 7,163 |
| Team-games with a rotation absence | same | 451 |
| Production `nba_prop_log` | 6 dates, 2026-11-19 and 2026-12-17..21 | 534 rows, 515 joined to a box |
| TAKE rows | 2026-12-19..21 | 128 logged, 65-59-2 |

Absence reconstruction is realized, not the pregame injury report: a teammate counts as out if he had ≥5 prior games, ≥18 prior minutes per game, and then sat or was missing from that night's box. Baselines use only earlier games.

Definitions used below:

- **Rotation out:** prior minutes ≥ 18
- **Star out:** rotation out and (prior minutes ≥ 28 or prior USG% ≥ 24 or prior points ≥ 18)
- **High-usage out:** rotation out and prior USG% ≥ 24
- **USG%:** `100 * ((FGA + 0.44*FTA + TOV) * (TmMP / 5)) / (MP * TmPoss)`
- **Naive over:** actual stat above the player's own prior mean or median. This is **not** a PrizePicks line.

Reproduce with:

```bash
node research/usage-funnel/analyze.mjs \
  --from 2026-10-20 --to 2026-12-21 \
  --props /tmp/nba_prop_log.json \
  --cache /tmp/nba-box-cache \
  --out research/usage-funnel/results.json
```

## What the games show

### Minutes move more reliably than props

Remaining players' minutes versus their own prior average:

| Context | Player-games | Mean minutes delta | Share with more minutes |
|---|---:|---:|---:|
| No rotation teammate out | 2,724 | -0.74 | 45.7% |
| Any rotation teammate out | 4,439 | +1.51 | 60.4% |
| Star teammate out | 3,153 | +1.86 | 61.8% |
| High-usage teammate out | 2,087 | +2.21 | 63.4% |
| Same-position star out | 1,447 | +2.93 | 67.5% |
| Star out, other position | 1,706 | +0.96 | 57.0% |

Any rotation absence is common: 4,439 of 7,163 player-games. A detector that treats every OUT name as a funnel will fire on most of the slate.

### Who absorbs minutes vs usage

On 319 team-games with a star out:

- The largest minutes gain went to a player averaging under 18 minutes in **175 / 319** games, and to a 30+ minute player in only **12 / 319**. Mean top minutes gain: **+11.81**.
- The largest USG% gain was more spread: under-18 minutes 115, 30+ minutes 72, 18-24 minutes 71, 24-30 minutes 61. Mean top USG% gain: **+12.01**.
- The top minutes gainer was the same position group as the absent star in **189 / 319** games. The top usage gainer was the same position in **137 / 319**.

Minutes and usage are different funnels. Bench players inherit minutes. Usage more often stays with players who already have the ball, or jumps to the next same-position option.

Role split when a star sat:

| Remaining player's prior minutes | n | Mean minutes delta | Mean USG% delta | Mean points delta |
|---|---:|---:|---:|---:|
| 30+ | 635 | +0.14 | +1.08 | +0.56 |
| 24-30 | 640 | +1.70 | +1.29 | +1.23 |
| 18-24 | 763 | +1.68 | +0.86 | +1.00 |
| under 18 | 1,115 | +3.07 | -0.28 | +1.39 |

Players already at 30+ minutes barely gain minutes. Bench players gain minutes without a usage-rate gain. The 24-30 minute group is the cleanest combined minutes-and-usage lift.

When a star sat, remaining players already at 28%+ USG actually **lost** usage on average (**-0.68**, n=206). High-usage creators do not automatically absorb more usage.

### Same position and next man up

Same-position remaining players when a star sat (n=1,447): minutes +2.93, USG% +0.71, points +1.72. Other-position teammates: minutes +0.96, points +0.57.

Pregame labels, using only prior minutes / USG%:

| Label | n | Minutes delta | USG% delta | Points delta | Points above own prior mean |
|---|---:|---:|---:|---:|---:|
| Next man: highest prior minutes at the absent star's position | 374 | +2.00 | +1.85 | +1.80 | 218-153 (58.8%) |
| Highest remaining prior USG% | 319 | +1.39 | +0.49 | +1.36 | 179-138 (56.5%) |
| High-usage teammate out and next man at that position | 258 | +2.53 | +2.49 | +2.36 | 156-100 (60.9%) |

No-out baseline for points above own prior mean: 1,123-1,580 (41.6%, n=2,703). The gap versus that baseline is the useful production signal. Mean-based naive overs sit below 50% even with nobody out, because a few big games pull the mean up.

### Production lift vs the posted line

Box-score lift versus a player's own average does **not** mean the PrizePicks line was beaten.

On the 515 joined logged props, the actual result went over the posted line 42.7% of the time (218 overs, 293 unders, 4 pushes). When a star sat, the over rate was 43.3% (136-178, n=314). When no rotation teammate sat, it was 45.2% (38-46, n=84).

Logged OVER picks when any rotation teammate sat: 65-104-4 (38.5%, n=169 decided). Logged UNDER picks when a star sat: 119-89 (57.2%, n=208).

TAKE-only, star teammate sat: 48-32-2 (60.0%, n=80 decided). That TAKE subset is almost all unders: UNDER 44-27 (62.0%, n=71), OVER 4-5-2. TAKE overall remains 65-59-2.

These prop samples are thin and selected. Six logged dates, 40 games, and TAKE only on Dec 19-21. They are large enough to reject a blanket "funnel means OVER" rule. They are **not** large enough to retune TAKE thresholds or to retire the teammate-out UNDER guard.

Lookahead warning: if a star sat **and** the player's realized USG% rose by 3+, the posted line went over 61.2% of the time (n=121 decided). That uses the box score. It is not a pregame detector. The pregame next-man label did **not** beat the posted line: 19 overs, 32 unders (37.3%, n=51).

## Recommended detection rules

A funnel is a **redistribution event**, not a high season usage rate.

Count a teammate as a funnel source only when all of these are true:

1. Pregame status is Out or Doubtful.
2. He is a rotation player: season or recent minutes ≥ 18.
3. He is a star or high-usage source: minutes ≥ 28, or USG% ≥ 24, or points ≥ 18.

Do not count deep-bench OUT names. Do not give every remaining player the same +2 minute bump.

Assign beneficiaries separately:

- **Minutes beneficiary:** same position group, highest remaining prior minutes (next man). Secondary minutes go to other same-position rotation players. Bench absorption is real, but those players often have no posted line.
- **Usage beneficiary:** remaining players with prior USG% roughly 16-28, especially the next man at the absent player's position. Do not assume the remaining 28%+ usage player gains more usage.
- **Non-beneficiary:** other-position teammates, and remaining stars already at a minutes ceiling.

Market handling, until a larger graded sample exists:

- A minutes/usage lift versus the player's own average is a projection input, not an automatic OVER.
- On the logged sample, star-out spots still finished under the posted line more often than over. Blind OVER is not supported.
- Keep the current teammate-out UNDER guard unchanged until a larger TAKE sample says otherwise. The Dec 19-21 TAKE unders in star-out spots hit 44-27, which is too small to reverse the earlier guard.

Do **not** drop `detectUsageFunnel` into NBA analyze as it stands. It would mostly flag already-high-usage players, and NBA analyze does not supply `missingUsage`, touches, or shot share.

## January 1, 2027 implementation

Ship a **shadow** NBA detector. Do not change TAKE / LEAN / AVOID on January 1.

1. Add `api/_lib/nba/usageFunnel.js` (NBA-specific). Leave `api/_lib/basketball/usageFunnel.js` on the WNBA / shared path.
2. Inputs already available at analyze time: injury index, roster position, season minutes / USG% / points, player game logs.
3. Output per player:
   - `funnelActive`
   - `funnelSources[]` `{ name, status, pos, mpg, usgPct, ppg }`
   - `missingMinutes`, `missingUsage`
   - `role`: `minutes_beneficiary` / `usage_beneficiary` / `both` / `none`
   - `samePositionSource`
   - `nextMan`
   - `minutesBump` and `usageBump` as **logged suggestions only**
4. Write those fields into the existing PR #29 columns:
   - `usage_funnel` = true only for a real source + beneficiary pair, not for any OUT count
   - `usage_shift.detector` = the object above (`detector` is currently always null)
   - `analysis_context.usageFunnel` = same snapshot
   - `signals` tag `usage_funnel` only when `funnelActive`
5. Keep live minutes, projections, guards, and verdicts unchanged.
6. After grading, audit by:
   - minutes MAE on beneficiaries vs everyone else
   - projection bias vs actual on beneficiaries
   - OVER and UNDER hit rate vs the posted line, with n
   - TAKE hit rate with and without the shadow tag
   - false-funnel rate: tagged, but minutes and USG% did not rise

Promote the detector into live minutes or verdicts only after a larger graded sample clears breakeven with room, and only for the beneficiary class that actually beat the line. Do not retune from the current 6-date prop log.

## Evidence limits

- Box-score absences are realized sits, including rest. Live detection has to use the pregame injury report, which will miss some sits and include some players who later play.
- Naive overs versus a player's own mean/median measure role lift, not betting edge.
- Logged props cover 6 dates. TAKE covers 3 dates. Several TAKE splits are n < 20.
- 19 of 534 logged props did not join to a box score.
- Position groups are ESPN G/F/C, coarser than PG/SG/SF/PF/C.
- No historical PrizePicks lines exist in this repo outside `nba_prop_log`.
- Production context columns were empty for every row logged before this research, so the audit cannot yet group live misses by the new fields.
