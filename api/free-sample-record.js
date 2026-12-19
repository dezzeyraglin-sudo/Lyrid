// api/free-sample-record.js
//
// Public GET endpoint returning Lyrid's verified Free-sample pick record and
// latest graded Free picks (both wins and losses).
// Fits the public 'results.public' Free tier. Always returns 200 and degrades
// gracefully ({ ok: true, available: false, totalGraded: 0, ... }) if
// public.free_sample_log has not been migrated yet.

import { readFreeSampleRecord } from './_lib/freeSampleLog.js';

const ALLOWED_SPORTS = new Set(['nba', 'nfl', 'wnba']);

export default async function handler(req, res) {
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  try {
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  } catch (_) { /* ignore */ }

  const rawSport = String((req.query && req.query.sport) || 'nba').trim().toLowerCase();
  const sport = ALLOWED_SPORTS.has(rawSport) ? rawSport : 'nba';

  const record = await readFreeSampleRecord({ sport });
  return res.status(200).json(record);
}
