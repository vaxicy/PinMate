// lib/paypal.js — PayPal REST helpers (adapted from MiniCalc, same HK account).
export function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(user + ':' + pass);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'Basic ' + btoa(bin);
}

export function apiBaseUrl(mode) {
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

export function webBaseUrl(mode) {
  return mode === 'live' ? 'https://www.paypal.com' : 'https://www.sandbox.paypal.com';
}

export async function getPayPalToken(env) {
  const clientId = (env.PAYPAL_CLIENT_ID || '').trim();
  const clientSecret = (env.PAYPAL_CLIENT_SECRET || '').trim();
  const configured = (env.PAYPAL_MODE || '').toString().replace(/[\uFEFF\u200B]/g, '').trim().toLowerCase();
  const modes = configured === 'live' ? ['live'] : configured === 'sandbox' ? ['sandbox'] : ['sandbox', 'live'];
  const errors = [];
  for (const mode of modes) {
    try {
      const res = await fetch(apiBaseUrl(mode) + '/v1/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: basicAuth(clientId, clientSecret),
        },
        body: 'grant_type=client_credentials',
      });
      const data = await res.json();
      if (res.ok && data.access_token) return { token: data.access_token, mode, errors };
      errors.push({ mode, status: res.status, body: data });
    } catch (e) {
      errors.push({ mode, exception: e.message || String(e) });
    }
  }
  return { token: null, mode: null, errors };
}
