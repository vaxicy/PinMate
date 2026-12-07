// POST /api/capture { orderId } → capture, credit the account, set pm_email cookie.
import { getPayPalToken, apiBaseUrl } from '../../lib/paypal.js';
import { DB } from '../../lib/db.js';
import { PACKS, json } from '../../lib/models.js';

export async function onRequestPost(ctx) {
  const { request, env } = ctx;
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
  const orderId = String(body.orderId || '').trim();
  if (!/^[A-Z0-9]{10,30}$/i.test(orderId)) return json({ error: 'invalid_order' }, 400);

  const auth = await getPayPalToken(env);
  if (!auth.token) return json({ error: 'paypal_auth_failed' }, 502);

  const capRes = await fetch(apiBaseUrl(auth.mode) + '/v2/checkout/orders/' + orderId + '/capture', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + auth.token, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const cap = await capRes.json();
  const alreadyDone = cap && Array.isArray(cap.details)
    && cap.details.some((d) => /ORDER_ALREADY_CAPTURED/i.test(String((d && d.issue) || '')));
  if (!capRes.ok || cap.status !== 'COMPLETED') {
    // A reload of the return URL re-posts the same order: treat it as success
    // and show the balance instead of a scary error.
    if (!alreadyDone) {
      return json({ error: 'capture_failed', status: cap.status || capRes.status, details: cap }, 502);
    }
  }

  const db = new DB(env.DB);
  // Look up the order we persisted at checkout time. Never trust custom_id to
  // come back from PayPal (sandbox drops it) — the order id is the only key we
  // need, and it is signed by the fact that we just captured it successfully.
  const row = await db.db.prepare(
    'SELECT email, pack_id, credits, credited FROM orders WHERE paypal_order_id = ?'
  ).bind(orderId).first();
  const email = row && row.email;
  const packId = row && row.pack_id;
  const pack = PACKS[packId];
  if (!email || !pack) return json({ error: 'order_not_found' }, 500);

  // The webhook may have granted already (it can arrive first, or be processed
  // by a deploy still in propagation). If so, return the balance — never add.
  const quotaNow = await db.quota(email, '');
  if (row.credited === 1) {
    const cookie = 'pm_email=' + encodeURIComponent(email) +
      '; Path=/; Max-Age=31536000; SameSite=Lax; Secure';
    return new Response(JSON.stringify({ ok: true, packId, added: 0, ...quotaNow }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' },
    });
  }
  // Record and credit are separate steps: if the webhook already inserted the
  // order, creditOrder still adds the credits exactly once (credited flag).
  const added = await db.creditOrder(orderId, email, packId, pack.credits, pack.usd);
  const quota = await db.quota(email, '');

  const cookie = 'pm_email=' + encodeURIComponent(email) +
    '; Path=/; Max-Age=31536000; SameSite=Lax; Secure';
  return new Response(JSON.stringify({ ok: true, packId, added: added ? pack.credits : 0, ...quota }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' },
  });
}
