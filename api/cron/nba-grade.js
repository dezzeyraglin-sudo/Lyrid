// api/cron/nba-grade.js
// Nightly: settle ungraded logged picks from ESPN box scores so calibration is fed
// automatically (no manual upload needed). Grades every ungraded date before today; a game
// that isn't final yet is simply retried next run. DNP / missing player on a final game ->
// 'void' (excluded from win/loss cohorts).
// Scheduled in vercel.json: { "path": "/api/cron/nba-grade", "schedule": "0 8 * * *" }
// 08:00 UTC is 2:00 AM America/Chicago in CST (3:00 AM in CDT). chicagoDateISO() has
// already rolled to the new Central calendar day, so date < today targets the slate
// that just finished. Only STATUS_FINAL boxes are loaded; live / OT games stay pending
// and are graded on the next daily run, which retries every ungraded past date.

import { fetchSchedule, fetchGameSummary } from '../_lib/nba/espnClient.js';
import { readUngraded, gradeSettled, actualForMarket, gradeLoggedPick, voidLoggedPick, logConfigured } from '../_lib/nba/propLog.js';
import { normNbaName } from '../nba/results.js';
import { chicagoDateISO } from '../_lib/nba/chicagoDate.js';
import { readUngradedFreeSamples, gradeFreeSamplesForDate } from '../_lib/freeSampleLog.js';

const yyyymmdd = (iso) => iso.replace(/-/g, '');
const isFinal = (status) => /final/i.test(String(status || ''));

// One PATCH per row (result + postgame role together). Eight at a time is enough
// for a 1,200-row slate to finish in a few seconds, inside the 60s cron limit,
// without opening a PostgREST request per row back-to-back.
export const GRADE_CONCURRENCY = 8;

async function mapPool(items, limit, fn) {
  const list = items || [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const item = list[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers?.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!logConfigured()) return res.status(500).json({ error: 'prop log not configured' });
  try {
    // Previously only the last NBA_GRADE_BACKFILL_DAYS (default 3) days were checked, so any
    // pick that missed that window stayed ungraded forever. Now every past ungraded date is
    // checked; NBA_GRADE_BACKFILL_DAYS still caps it when set.
    const today = chicagoDateISO(); // America/Chicago slate date
    const ungraded = (await readUngraded()).filter((p) => p.date && p.date < today);
    const backfill = Number(process.env.NBA_GRADE_BACKFILL_DAYS || 0);
    const cutoff = backfill > 0 ? chicagoDateISO(new Date(Date.now() - backfill * 86400000)) : null;
    const byDate = {};
    for (const p of ungraded) {
      if (cutoff && p.date < cutoff) continue;
      (byDate[p.date] = byDate[p.date] || []).push(p);
    }
    // Also fetch any ungraded Free-sample snapshots (best-effort; returns [] if table missing).
    const ungradedFree = await readUngradedFreeSamples({ sport: 'nba', beforeDate: today }).catch(() => []);
    const freeByDate = {};
    for (const f of ungradedFree) {
      if (!f || !f.date || f.date >= today) continue;
      if (cutoff && f.date < cutoff) continue;
      (freeByDate[f.date] = freeByDate[f.date] || []).push(f);
    }
    const dates = Array.from(new Set([...Object.keys(byDate), ...Object.keys(freeByDate)])).sort();
    let graded = 0, voided = 0, pending = 0;
    let freeGraded = 0, freeVoided = 0, freePending = 0;
    for (const date of dates) {
      const schedule = await fetchSchedule(yyyymmdd(date)).catch(() => []);
      const finals = schedule.filter((g) => isFinal(g.status));
      const allFinal = schedule.length > 0 && finals.length === schedule.length;
      const boxById = {};
      const boxByName = {};
      let boxesLoaded = 0;
      for (const g of finals) {
        try {
          const sm = await fetchGameSummary(g.eventId);
          boxesLoaded++;
          for (const bp of sm.players || []) {
            if (bp.id != null) boxById[String(bp.id)] = bp;
            if (bp.name) boxByName[normNbaName(bp.name)] = bp;
          }
        } catch { /* skip */ }
      }
      await mapPool(byDate[date] || [], GRADE_CONCURRENCY, async (p) => {
        // Match by ESPN player id, falling back to the normalized name.
        const bp = (p.player_id != null && boxById[String(p.player_id)]) || (p.player && boxByName[normNbaName(p.player)]) || null;
        if (!bp) {
          // Not in any final box yet. If every game that day is final, the player never
          // appeared -> void; otherwise retry next run.
          if (allFinal && boxesLoaded === finals.length && Object.keys(boxById).length > 0) {
            await gradeSettled(p.pick_id, voidLoggedPick(), null, p.analysis_context ?? null, null);
            voided++;
          } else pending++;
          return;
        }
        const actual = actualForMarket(p.market, bp);
        if (bp.dnp || actual == null) {
          await gradeSettled(p.pick_id, voidLoggedPick(), actual, p.analysis_context ?? null, bp);
          voided++;
          return;
        }
        // Both grades use the row's logged `side`. Opening uses the first-capture
        // line; locked uses the last pre-tip line (locked_*, else history, else
        // opening). verdict_side is AVOID copy and is not the graded side.
        // `result` is written as the locked grade so public records stay aligned
        // with the recommendation shown before tip.
        const grades = gradeLoggedPick(p, actual);
        if (!grades.locked_result) { pending++; return; }
        await gradeSettled(p.pick_id, grades, actual, p.analysis_context ?? null, bp);
        graded++;
      });
      if ((freeByDate[date] || []).length) {
        try {
          const allBoxesReady = allFinal && boxesLoaded === finals.length && Object.keys(boxById).length > 0;
          const fr = await gradeFreeSamplesForDate({
            date,
            sport: 'nba',
            rows: freeByDate[date],
            boxById,
            boxByName,
            allFinal: allBoxesReady,
          });
          freeGraded += fr.graded;
          freeVoided += fr.voided;
          freePending += fr.pending;
        } catch (fe) {
          console.warn('[nba-grade] free_sample_log grading failed:', (fe && fe.message) || fe);
        }
      }
    }
    res.status(200).json({
      ok: true, graded, voided, pending, dates,
      freeSamples: { graded: freeGraded, voided: freeVoided, pending: freePending },
    });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
}
