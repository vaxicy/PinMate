// POST /api/claim { email, device } — bind the device to the purchased email and
// return the live balance. Paid credits live only on the account; free credits
// are per-account too, so a fresh device has nothing to merge.
import { DB } from '../../lib/db.js';
import { json, sanitizeEmail, sanitizeDevice } from '../../lib/models.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  } });
}

export async function onRequestPost(ctx) {
  let body;
  try { body = await ctx.request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
  const email = sanitizeEmail(body.email);
  const device = sanitizeDevice(body.device);
  if (!email) return json({ error: 'invalid_email' }, 400);

  const db = new DB(ctx.env.DB);
  await db.getOrCreateAccount(email);
  if (device) {
    await db.getOrCreateDevice(device);
    await db.db.prepare('UPDATE devices SET email = ? WHERE device = ?').bind(email, device).run();
  }
  const q = await db.quota(email, '');
  const cookie = 'pm_email=' + encodeURIComponent(email) +
    '; Path=/; Max-Age=31536000; SameSite=Lax; Secure';
  return new Response(JSON.stringify({ ok: true,
    available: q.total, credits: q.total, total: q.total,
    trialDone: q.trialDone, canDaily: q.canDaily, signup: 0, daily: 0 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': cookie,
      'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': 'true' },
  });
}
