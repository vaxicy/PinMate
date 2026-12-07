// GET /api/credits?email=&device= — balance + daily-free status.
import { DB } from '../../lib/db.js';
import { json, sanitizeEmail, sanitizeDevice } from '../../lib/models.js';

export async function onRequestGet(ctx) {
  const url = new URL(ctx.request.url);
  const email = sanitizeEmail(url.searchParams.get('email'));
  const device = sanitizeDevice(url.searchParams.get('device'));
  if (!email && !device) return json({ error: 'missing_param' }, 400);
  try {
    const db = new DB(ctx.env.DB);
    const q = await db.quota(email, device);
    return json({ ok: true,
      available: q.total, credits: q.total, total: q.total,
      trialDone: q.trialDone, canDaily: q.canDaily,
      signup: 0, daily: 0, // legacy fields kept at 0: everything is in `credits`
      dailyResetAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10) + 'T00:00:00+08:00' });
  } catch (e) {
    return json({ error: 'db_error', message: e.message || String(e) }, 500);
  }
}
