// POST /api/order { email, packId } → PayPal order (USD).
import { getPayPalToken, apiBaseUrl, webBaseUrl } from '../../lib/paypal.js';
import { DB } from '../../lib/db.js';
import { PACKS, json, sanitizeEmail } from '../../lib/models.js';

export async function onRequestPost(ctx) {
  const { request, env } = ctx;
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }

  const email = sanitizeEmail(body.email);
  const pack = PACKS[body.packId];
  if (!email || !pack) return json({ error: 'invalid_order' }, 400);

  const auth = await getPayPalToken(env);
  if (!auth.token) return json({ error: 'paypal_auth_failed', tried: auth.tried }, 502);

  // Reuse an unpaid order created moments ago for the same email+pack. A double
  // click, a page reload or a back/forward navigation must NOT mint a second
  // PayPal order — that is exactly how one purchase turned into two charges
  // (reported 2026-12-07: two order ids four minutes apart, user clicked once).
  const db0 = new DB(env.DB);
  const REUSE_MS = 10 * 60 * 1000;
  const existing = await db0.db.prepare(
    `SELECT paypal_order_id FROM orders
     WHERE email = ? AND pack_id = ? AND status = 'pending' AND created_at > ?
     ORDER BY created_at DESC LIMIT 1`
  ).bind(email, body.packId, Date.now() - REUSE_MS).first();
  if (existing) {
    console.log('[order] reusing pending order', existing.paypal_order_id);
    return json({ ok: true, orderID: existing.paypal_order_id, reused: true,
      approveUrl: webBaseUrl(auth.mode) + '/checkoutnow?token=' + existing.paypal_order_id });
  }

  const origin = env.STORE_ORIGIN || 'https://pinmate-store.pages.dev';
  const orderRes = await fetch(apiBaseUrl(auth.mode) + '/v2/checkout/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + auth.token,
      'PayPal-Request-Id': 'pm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: body.packId,
        description: 'PinMate credits: ' + pack.credits + ' generations',
        amount: { currency_code: 'USD', value: pack.usd.toFixed(2) },
        custom_id: JSON.stringify({ email, packId: body.packId }),
      }],
      application_context: {
        brand_name: 'PinMate',
        landing_page: 'NO_PREFERENCE',
        user_action: 'PAY_NOW',
        return_url: origin + '/?captured=1',
        cancel_url: origin + '/?canceled=1',
      },
    }),
  });
  const data = await orderRes.json();
  if (!orderRes.ok) return json({ error: 'paypal_order_failed', details: data }, 502);

  // Persist email/packId NOW: PayPal's capture response does not reliably echo
  // custom_id back (notably in sandbox), so capture.js/webhook.js look it up by
  // order id instead of parsing the callback.
  const db = new DB(env.DB);
  await db.recordOrder({
    orderId: data.id, email, packId: body.packId,
    credits: pack.credits, usd: pack.usd, status: 'pending',
  });

  return json({ ok: true, orderID: data.id,
    approveUrl: webBaseUrl(auth.mode) + '/checkoutnow?token=' + data.id });
}
