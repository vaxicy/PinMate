// lib/db.js — one single "available credits" balance per account/device.
//
// Model (user-approved 2026-12-08):
//   - a fresh account has 5 trial credits, stored directly in `credits`
//   - a purchase ADDS N credits to that same balance (5 + 300 = 305)
//   - only ONE pool is ever deducted — no more split pools / double deductions
//   - the daily free credit is NOT automatic: after the trial is used up,
//     the user presses "claim today's free credit" once per day (UTC+8).
//
// The old signup_bonus_left / daily_free_left columns are kept in the D1 table
// for backward compatibility but are no longer read or deducted anywhere.
import { FREE_SIGNUP, FREE_DAILY, todayCN } from './models.js';

export class DB {
  constructor(db) { this.db = db; }

  async getOrCreateAccount(email) {
    email = String(email || '').toLowerCase();
    await this.db.prepare(
      `INSERT OR IGNORE INTO accounts (email, credits, signup_bonus_left, daily_free_left, daily_free_date, created_at)
       VALUES (?, ?, 0, 0, ?, ?)`
    ).bind(email, FREE_SIGNUP, todayCN(), Date.now()).run();
    return await this.db.prepare('SELECT * FROM accounts WHERE email = ?').bind(email).first();
  }

  async getOrCreateDevice(device) {
    await this.db.prepare(
      `INSERT OR IGNORE INTO devices (device, credits, signup_bonus_left, daily_free_left, daily_free_date, created_at)
       VALUES (?, ?, 0, 0, ?, ?)`
    ).bind(device, FREE_SIGNUP, todayCN(), Date.now()).run();
    return await this.db.prepare('SELECT * FROM devices WHERE device = ?').bind(device).first();
  }

  /** Unified balance. `devices.credits` exists too (added by migration). */
  async quota(email, device) {
    if (email) {
      const r = await this.getOrCreateAccount(email);
      if (device) {
        await this.getOrCreateDevice(device);
        await this.db.prepare('UPDATE devices SET email = ? WHERE device = ? AND email IS NULL')
          .bind(email, device).run();
      }
      return this._shape(r, true);
    }
    if (device) return this._shape(await this.getOrCreateDevice(device), false);
    return { credits: 0, total: 0, trialDone: false, canDaily: false, dailyDate: todayCN() };
  }

  _shape(r, isAccount) {
    const credits = Math.max(0, Number((r && r.credits) || 0));
    // Trial is considered "done" once the starting 5 have been consumed. We
    // track it with the `trial_done` flag (migration adds it); fall back to the
    // legacy signup counter when the flag is absent.
    const trialDone = !!(r && (r.trial_done === 1 ||
      (r.trial_done == null && Number(r.signup_bonus_left || 0) === 0)));
    const dailyDate = (r && r.daily_free_date) || '';
    const canDaily = trialDone && dailyDate !== todayCN();
    return { credits, total: credits, trialDone, canDaily, dailyDate, isAccount: !!isAccount };
  }

  /** Consume exactly ONE credit from the single balance. */
  async takeOne(email, device) {
    const table = email ? 'accounts' : device ? 'devices' : '';
    const field = email ? 'email' : 'device';
    const id = email || device;
    if (!table) return false;
    const r = await this.db.prepare(
      `UPDATE ${table} SET credits = credits - 1 WHERE ${field} = ? AND credits > 0`
    ).bind(id).run();
    return Number(r.changes || 0) > 0;
  }

  /** Add purchased credits to the SAME balance (never a separate pool). */
  async addCredits(email, n) {
    await this.getOrCreateAccount(email);
    await this.db.prepare('UPDATE accounts SET credits = credits + ? WHERE email = ?')
      .bind(n, email).run();
    return this.quota(email, '');
  }

  /** Daily check-in: +2 credits once per UTC+8 day, only after the trial is gone. */
  async claimDaily(email, device) {
    const table = email ? 'accounts' : device ? 'devices' : '';
    const field = email ? 'email' : 'device';
    const id = email || device;
    if (!table) return { ok: false, reason: 'no_identity' };
    await (email ? this.getOrCreateAccount(email) : this.getOrCreateDevice(device));
    const today = todayCN();
    const row = await this.db.prepare(`SELECT * FROM ${table} WHERE ${field} = ?`).bind(id).first();
    if (!row) return { ok: false, reason: 'no_account' };
    const trialDone = !!(row.trial_done === 1 ||
      (row.trial_done == null && Number(row.signup_bonus_left || 0) === 0));
    if (!trialDone) return { ok: false, reason: 'trial_active' };
    if (row.daily_free_date === today) return { ok: false, reason: 'already_claimed' };
    const r = await this.db.prepare(
      `UPDATE ${table} SET credits = credits + ?, daily_free_date = ?, trial_done = 1
       WHERE ${field} = ? AND (daily_free_date IS NULL OR daily_free_date != ?)`
    ).bind(FREE_DAILY, today, id, today).run();
    if (Number(r.changes || 0) <= 0) return { ok: false, reason: 'already_claimed' };
    return { ok: true, added: FREE_DAILY, ...(await this.quota(email, device)) };
  }

  async recordOrder({ orderId, email, packId, credits, usd, status }) {
    const r = await this.db.prepare(
      `INSERT OR IGNORE INTO orders (paypal_order_id, email, pack_id, credits, amount_usd, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(orderId, email, packId, credits, usd, status, Date.now()).run();
    return Number(r.changes || 0) > 0;
  }

  /** Idempotent grant: one order adds credits to the unified balance once. */
  async creditOrder(orderId, email, packId, credits, usd) {
    await this.getOrCreateAccount(email);
    const results = await this.db.batch([
      this.db.prepare(
        `UPDATE orders SET credited = 1, status = 'completed'
         WHERE paypal_order_id = ? AND (credited IS NULL OR credited = 0)`
      ).bind(orderId),
      this.db.prepare(
        `INSERT OR IGNORE INTO credits_granted (paypal_order_id, email, credits, created_at)
         VALUES (?, ?, ?, ?)`
      ).bind(orderId, email, credits, Date.now()),
    ]);
    const claimed = Number(results[0].meta.changes || 0) > 0 ||
                    Number(results[1].meta.changes || 0) > 0;
    if (!claimed) return false;
    await this.db.prepare('UPDATE accounts SET credits = credits + ? WHERE email = ?')
      .bind(credits, email).run();
    return true;
  }

  async logUsage({ email, device, model, tokens, costCny }) {
    await this.db.prepare(
      `INSERT INTO usage_logs (email, device, model, tokens, ai_cost_cny, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(email || '', device || '', model || '', tokens || 0, costCny || 0, Date.now()).run();
  }

  async rateLimited(email, device, limit) {
    const since = Date.now() - 60000;
    const key = email || device;
    if (!key) return false;
    const field = email ? 'email' : 'device';
    const r = await this.db.prepare(
      `SELECT COUNT(*) AS n FROM usage_logs WHERE ${field} = ? AND created_at > ?`
    ).bind(key, since).first();
    return Number(r && r.n || 0) >= limit;
  }

  async dailyCost(email, device, cap) {
    const dayStart = Date.now() - 86400000;
    const key = email || device;
    if (!key) return false;
    const field = email ? 'email' : 'device';
    const r = await this.db.prepare(
      `SELECT COALESCE(SUM(ai_cost_cny), 0) AS total FROM usage_logs WHERE ${field} = ? AND created_at > ?`
    ).bind(key, dayStart).first();
    return Number(r && r.total || 0) >= cap;
  }
}
