// api/_lib/digest/publishedSports.js
// -----------------------------------------------------------------------------
// Which sports may appear in automated published signals (the noon Discord
// "Today's Top Signals" digest, Zapier/Facebook digest fan-out, and related
// wrap-up notes).
//
// NFL is still in private testing: it is not graded on the public record, so
// it must not mix into published NBA / other-sport posts. The NFL engine,
// /api/nfl/* endpoints, and the in-app NFL board are unchanged.
//
// Re-enable later: set NFL_PUBLISHED_SIGNALS to true (one flag). Tests can
// also pass { nflPublished: true } without flipping the default.
// -----------------------------------------------------------------------------

export const NFL_PUBLISHED_SIGNALS = false;

export function nflPublishedSignalsEnabled(opts = {}) {
  if (opts && opts.nflPublished != null) return !!opts.nflPublished;
  return NFL_PUBLISHED_SIGNALS === true;
}

export function isPublishedSport(sport, opts = {}) {
  const s = String(sport || '').trim().toUpperCase();
  if (s === 'NFL') return nflPublishedSignalsEnabled(opts);
  return true;
}

export function filterPublishedPlays(plays, opts = {}) {
  return (Array.isArray(plays) ? plays : []).filter((p) => p && isPublishedSport(p.sport, opts));
}
