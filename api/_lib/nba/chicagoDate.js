// api/_lib/nba/chicagoDate.js
// NBA slates are keyed by the US Central (America/Chicago) calendar date, the same
// date the SEO pages and Discord posts use. UTC (toISOString) rolls to tomorrow at
// 6:00 PM CT (7:00 PM CDT), so after that hour the app analyzed the wrong slate.

export function chicagoDateISO(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day;
}

export default { chicagoDateISO };
