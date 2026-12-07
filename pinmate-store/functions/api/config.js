// Public client config for the purchase page (no secrets).
import { PACKS, FREE_SIGNUP, FREE_DAILY } from '../../lib/models.js';

export async function onRequestGet(ctx) {
  return Response.json({
    ok: true,
    clientId: (ctx.env.PAYPAL_CLIENT_ID || ''),
    mode: (ctx.env.PAYPAL_MODE || 'live'),
    packs: Object.entries(PACKS).map(([id, p]) => ({ id, credits: p.credits, usd: p.usd })),
    free: { signup: FREE_SIGNUP, daily: FREE_DAILY },
  }, { headers: { 'Cache-Control': 'no-store' } });
}
