// POST /api/generate — quota check → relay to SiliconFlow → deduct on success.
import { DB } from '../../lib/db.js';
import { json, sanitizeEmail, sanitizeDevice, VISION_COST_CNY_PER_TOKEN } from '../../lib/models.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-PM-Email, X-PM-Device, X-PM-Retry',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(ctx) {
  const { request, env } = ctx;
  const email = sanitizeEmail(request.headers.get('X-PM-Email'));
  const device = sanitizeDevice(request.headers.get('X-PM-Device'));
  if (!email && !device) return json({ error: 'no_identity' }, 400);
  // An alt-text retry is a follow-up call within the SAME user action. It is
  // marked explicitly by the extension (X-PM-Retry: 1) and is NOT charged again.
  // Every other call (including a fresh Generate click) is charged.
  const isRetry = request.headers.get('X-PM-Retry') === '1';

  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return json({ error: 'missing_messages' }, 400);
  }

  const apiKey = (env.SILICONFLOW_API_KEY || '').trim();
  if (!apiKey) return json({ error: 'server_not_configured' }, 500);

  try {
    const db = new DB(env.DB);
    const limit = Number(env.RATE_LIMIT_PER_MIN || 20);
    const cap = Number(env.MAX_DAILY_COST_CNY || 20);
    if (await db.rateLimited(email, device, limit)) return json({ error: 'rate_limited', retryAfter: 60 }, 429);
    if (await db.dailyCost(email, device, cap)) return json({ error: 'daily_cap' }, 503);

    const q = await db.quota(email, device);
    if (q.total <= 0) return json({ error: 'payment_required', credits: 0 }, 402);

    // Forward the OpenAI-compatible payload with the configured hosted model.
    const model = env.SILICONFLOW_VISION_MODEL || 'Qwen/Qwen2.5-VL-7B-Instruct';
    const payload = JSON.stringify({
      model,
      messages: body.messages,
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
      max_tokens: body.max_tokens || 900,
    });
    const endpoint = (env.SILICONFLOW_BASE || 'https://api.siliconflow.cn/v1') + '/chat/completions';
    // Primary key + optional fallback. Cloudflare's shared egress IP can hit
    // SiliconFlow's per-IP RPM on one key while the other key still has quota.
    const keys = [apiKey];
    const fallback = String(env.SILICONFLOW_API_KEY_FALLBACK || '').trim();
    if (fallback && fallback !== apiKey) keys.push(fallback);
    const callWith = (key) => fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: payload,
    });

    let upstream = await callWith(keys[0]);
    // On 429: try the fallback key immediately, then one short retry per key.
    for (let k = 1; k < keys.length && upstream.status === 429; k++) {
      upstream = await callWith(keys[k]);
    }
    for (let attempt = 0; attempt < 2 && upstream.status === 429; attempt++) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      for (let k = 0; k < keys.length && upstream.status === 429; k++) {
        upstream = await callWith(keys[k]);
      }
    }
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 300);
      if (upstream.status === 429) {
        // SiliconFlow RPM/TPM limit — tell the user to retry shortly instead
        // of a misleading "check your API key" error. No credit is deducted.
        return json({ error: 'rate_limited_upstream', status: 429, detail,
          message: 'AI service is busy — please wait a moment and try again.',
          messageZh: 'AI 服务繁忙，请稍等片刻再试。' }, 429);
      }
      return json({ error: 'upstream_error', status: upstream.status, detail }, 502);
    }
    const data = await upstream.json();

    // Deduct one credit per fresh generation. Alt-text retries (X-PM-Retry:1)
    // are part of the same action and are free.
    const ok = isRetry ? true : await db.takeOne(email, device);
    const tokens = (data && data.usage && (data.usage.total_tokens || 0)) || 0;
    const costCny = tokens * VISION_COST_CNY_PER_TOKEN;
    await db.logUsage({ email, device, model, tokens, costCny });
    const left = await db.quota(email, device);

    return json({ ...data, credits: left.total,
      creditsDetail: { credits: left.total, total: left.total, available: left.total,
        signup: 0, daily: 0, canDaily: left.canDaily } }, 200);
  } catch (e) {
    return json({ error: 'internal_error', message: e.message || String(e) }, 500);
  }
}
