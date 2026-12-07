// POST /api/webhook — PayPal webhook (idempotent backstop for capture.js).
import { DB } from '../../lib/db.js';
import { PACKS, json } from '../../lib/models.js';

export async function onRequestPost(ctx) {
  const { request, env } = ctx;
  const raw = await request.text();
  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: 'invalid_json' }, 400); }

  if (env.PAYPAL_WEBHOOK_ID) {
    const tokenRes = await fetch('https://api-m.' + (env.PAYPAL_MODE === 'live' ? '' : 'sandbox.') +
      'paypal.com/v1/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + btoa((env.PAYPAL_CLIENT_ID || '') + ':' + (env.PAYPAL_CLIENT_SECRET || '')),
      },
      body: 'grant_type=client_credentials',
    });
    const tok = await tokenRes.json();
    if (!tok.access_token) return json({ error: 'verify_auth_failed' }, 502);
    const verify = await fetch('https://api-m.' + (env.PAYPAL_MODE === 'live' ? '' : 'sandbox.') +
      'paypal.com/v1/notifications/verify-webhook-signature', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok.access_token },
      body: JSON.stringify({
        auth_algo: request.headers.get('PAYPAL-AUTH-ALGO'),
        cert_url: request.headers.get('PAYPAL-CERT-URL'),
        transmission_id: request.headers.get('PAYPAL-TRANSMISSION-ID'),
        transmission_sig: request.headers.get('PAYPAL-TRANSMISSION-SIG'),
        transmission_time: request.headers.get('PAYPAL-TRANSMISSION-TIME'),
        webhook_id: env.PAYPAL_WEBHOOK_ID,
        webhook_event: event,
      }),
    });
    const v = await verify.json();
    if (!verify.ok || v.verification_status !== 'SUCCESS') return json({ error: 'bad_signature' }, 400);
  }

  if (event.event_type !== 'PAYMENT.CAPTURE.COMPLETED') return json({ ok: true, ignored: event.event_type });

  const res = event.resource || {};
  const orderId = (res.supplementary_data && res.supplementary_data.related_ids &&
    res.supplementary_data.related_ids.order_id) || '';
  if (!orderId) return json({ error: 'incomplete_event' }, 400);

  const db = new DB(env.DB);
  // email/packId were persisted at checkout time — do not rely on custom_id
  // being echoed back by PayPal's webhook (sandbox omits it).
  const row = await db.db.prepare(
    'SELECT email, pack_id, credits, credited FROM orders WHERE paypal_order_id = ?'
  ).bind(orderId).first();
  const email = row && row.email;
  const packId = row && row.pack_id;
  const pack = PACKS[packId];
  if (!email || !pack) return json({ error: 'order_not_found' }, 400);

  // Capture may have granted already — never double-grant.
  if (row.credited === 1) return json({ ok: true, credited: false });
  // `credited` is independent of the order row's existence, so a capture.js /
  // webhook race can never leave a paid order without its credits.
  const credited = await db.creditOrder(orderId, email, packId, pack.credits, pack.usd);
  return json({ ok: true, credited });
}
