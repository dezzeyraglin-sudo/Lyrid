// api/access.js
//
// PUBLIC: what can the current visitor use? Works signed in (Bearer token) or
// anonymous. The page calls this on load to draw locks and upgrade prompts;
// the actual enforcement happens in each paid endpoint (api/_lib/paywall.js).

import { tryAuth } from './_lib/auth.js';
import { accessFor } from './_lib/paywall.js';
import { analyticsConfig } from './_lib/access-config.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Authorization');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const user = await tryAuth(req, res);
  if (res.headersSent) return;
  return res.status(200).json({ ...accessFor(user), analytics: analyticsConfig() });
}
