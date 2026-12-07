// Packs and model configuration for the hosted PinMate provider.
export const PACKS = Object.freeze({
  pm300:   { credits: 300,   usd: 3.99 },
  pm1000:  { credits: 1000,  usd: 7.99 },
  pm2500:  { credits: 2500,  usd: 14.99 },
  pm6000:  { credits: 6000,  usd: 24.99 },
  pm20000: { credits: 20000, usd: 49.99 },
});

export const FREE_SIGNUP = 5;
export const FREE_DAILY = 2;
export const CNY_PER_USD = 7.2;      // accounting estimate only
export const CNY_PER_TOKEN = 0.05 / 1000000 / CNY_PER_USD * 7.2; // placeholder, see below
// Qwen3-Omni-30B-A3B-Captioner — measured from the user's own SiliconFlow bill:
// 36.055K - 34.717K = 1.338K tokens cost ¥0.0407 - ¥0.0392 = ¥0.0015 per Pin.
// That is ¥1.12 per 1M tokens blended, and it is the model the user already
// trusts for Pinterest copy (better image captions than the smaller VL model).
export const VISION_COST_CNY_PER_TOKEN = 1.12 / 1000000;
// Qwen2.5-7B-Instruct is free on SiliconFlow at the time of writing.
export const TEXT_COST_CNY_PER_TOKEN = 0;

export function todayCN() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
  });
}

export function sanitizeEmail(v) {
  const s = String(v || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : '';
}

export function sanitizeDevice(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9_-]{8,80}$/.test(s) ? s : '';
}
