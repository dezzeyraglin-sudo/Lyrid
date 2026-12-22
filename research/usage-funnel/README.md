# Usage-funnel research

Offline analysis for the NBA usage-funnel detector. This folder does not change live verdicts.

- `FINDINGS.md` — measured results, limits, and the January 1 shadow design
- `analyze.mjs` — ESPN box-score reconstruction and prop-log join
- `results.json` — last run's aggregated numbers

`analyze.mjs` needs a local dump of `nba_prop_log` if prop hit rates should be included. It does not write to Supabase.
