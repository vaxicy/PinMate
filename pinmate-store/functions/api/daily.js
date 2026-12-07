// POST /api/daily — claim today's 2 free credits (only after the 5 trial are gone).
import { DB } from '../../lib/db.js';
import { json, sanitizeEmail, sanitizeDevice } from '../../lib/models.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-PM-Email, X-PM-Device',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  } });
}

export async function onRequestPost(ctx) {
  const email = sanitizeEmail(ctx.request.headers.get('X-PM-Email'));
  const device = sanitizeDevice(ctx.request.headers.get('X-PM-Device'));
  if (!email && !device) return json({ error: 'no_identity' }, 400);
  const db = new DB(ctx.env.DB);
  const r = await db.claimDaily(email, device);
  if (!r.ok) return json({ ok: false, reason: r.reason }, 400);
  return json(r, 200);
}
