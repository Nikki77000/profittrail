// One engine per user: their own broker connection, positions, spreads, alerts and Telegram.
// A single scheduler runs every user's cycle on their own interval; one user's error never stops another's.
import { randomUUID } from 'node:crypto';
import { q } from './db.js';
import { seal, open } from './secret.js';
import { AngelOne, normalisePosition, INDEX_SPOT, underlyingName } from './angel.js';
import { DemoBroker } from './demo.js';
import { sendTelegram } from './telegram.js';
import { DEFAULT_SETTINGS, evaluate, freshState, levels, marketOpen, spreadMtm } from './engine.js';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
export function cleanSettings(x = {}, base = DEFAULT_SETTINGS) {
  const b = structuredClone(base);
  const on = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    trail: { enabled: on(x.trail?.enabled, b.trail.enabled), startAt: num(x.trail?.startAt, b.trail.startAt), dropPct: Math.min(99, Math.max(1, num(x.trail?.dropPct, b.trail.dropPct))) },
    stopLoss: { enabled: on(x.stopLoss?.enabled, b.stopLoss.enabled), amount: Math.abs(num(x.stopLoss?.amount, b.stopLoss.amount)) },
    tsl: { enabled: on(x.tsl?.enabled, b.tsl.enabled), activateAt: num(x.tsl?.activateAt, b.tsl.activateAt), lockAt: num(x.tsl?.lockAt, b.tsl.lockAt), stepProfit: Math.max(0, num(x.tsl?.stepProfit, b.tsl.stepProfit)), stepRaise: Math.max(0, num(x.tsl?.stepRaise, b.tsl.stepRaise)) },
    target: { enabled: on(x.target?.enabled, b.target.enabled), amount: num(x.target?.amount, b.target.amount) },
  };
}

export class UserRuntime {
  constructor(userId, username) {
    this.userId = userId;
    this.username = username;
    this.cfg = { mode: 'demo', angel: {}, telegram: {}, positionsEvery: 15, pricesEvery: 2, alertOutsideMarket: false };
    this.spreads = [];
    this.alerts = [];
    this.positions = new Map();
    this.live = new Map();
    this.status = { error: null, lastPositionsAt: 0, lastPriceAt: 0, staleAlerted: false, lastProblemSent: '' };
    this.logLines = [];
    this.log = (m) => {
      const line = `${new Date().toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' })}  ${m}`;
      console.log(`[${this.username}] ${m}`);
      this.logLines.push(line); if (this.logLines.length > 200) this.logLines.shift();
    };
    this.angel = new AngelOne({}, this.log);
    this.demo = new DemoBroker();
    this.nextAt = 0;
    this.busy = false;
    this.spotRef = new Map(); // underlying name -> { exchange, token } | null (stocks looked up once)
  }

  /** Underlying price with today's change: { ltp, change, pct } or null. */
  spotFor(name) {
    if (!name) return null;
    const ref = INDEX_SPOT[name] || this.spotRef.get(name);
    const q = ref && this.spotQuote?.get(`${ref.exchange}:${ref.token}`);
    if (!q || !(q.ltp > 0)) return null;
    const change = q.close > 0 ? q.ltp - q.close : null;
    return { ltp: q.ltp, change, pct: change != null ? change / q.close * 100 : null };
  }

  async resolveSpot(b, name) {
    const fut = /^(.+) ([A-Z]{3}\d{2}) FUT$/.exec(name);
    return fut ? b.futureToken(fut[1], fut[2]) : b.equityToken(name);
  }

  legUnderlying(l) { return l.underlying || this.positions.get(l.key)?.underlying || underlyingName({ tradingsymbol: l.symbol }); }

  async load() {
    const s = (await q('SELECT * FROM pt_settings WHERE user_id = $1', [this.userId])).rows[0];
    if (s) {
      let secrets = {};
      try { secrets = open(s.secrets); } catch (e) { this.status.error = `Saved broker details could not be read: ${e.message}`; }
      this.cfg = { mode: s.mode, angel: secrets.angel || {}, telegram: secrets.telegram || {}, positionsEvery: s.positions_every, pricesEvery: s.prices_every, alertOutsideMarket: s.alert_outside_market };
      this.angel.cfg = this.cfg.angel;
    }
    this.spreads = (await q('SELECT * FROM pt_spreads WHERE user_id = $1 ORDER BY created_at', [this.userId])).rows
      .map((r) => ({ id: r.id, name: r.name, legs: r.legs, settings: r.settings, state: r.state, enabled: r.enabled, mode: r.mode, createdAt: r.created_at }));
    this.alerts = (await q('SELECT created_at, type, spread, text, sent FROM pt_alerts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [this.userId])).rows
      .map((r) => ({ t: new Date(r.created_at).getTime(), type: r.type, spread: r.spread, text: r.text, sent: r.sent }));
    return this;
  }

  broker() { return this.cfg.mode === 'live' ? this.angel : this.demo; }

  async addAlert(type, spread, text) {
    const r = await q('INSERT INTO pt_alerts(user_id, type, spread, text) VALUES($1, $2, $3, $4) RETURNING id, created_at', [this.userId, type, spread, text]);
    const a = { t: new Date(r.rows[0].created_at).getTime(), type, spread, text, sent: null };
    this.alerts.unshift(a); this.alerts = this.alerts.slice(0, 100);
    this.log(`ALERT ${type}: ${text}`);
    const prefix = this.cfg.mode === 'demo' ? '[DEMO] ' : '';
    sendTelegram(this.cfg.telegram, prefix + text, this.log).then((ok) => {
      a.sent = ok;
      return q('UPDATE pt_alerts SET sent = $2 WHERE id = $1', [r.rows[0].id, ok]);
    }).catch((e) => this.log(`Alert status not saved: ${e.message}`));
  }

  async problem(text) {
    this.status.error = text;
    if (this.status.lastProblemSent !== text && this.cfg.mode === 'live') {
      this.status.lastProblemSent = text;
      await this.addAlert('PROBLEM', '', `Profit Trail problem: ${text}`);
    }
  }

  saveSpread(s) {
    return q('UPDATE pt_spreads SET name = $2, settings = $3, state = $4, enabled = $5, updated_at = now() WHERE id = $1 AND user_id = $6',
      [s.id, s.name, JSON.stringify(s.settings), JSON.stringify(s.state), s.enabled, this.userId]);
  }

  async cycle() {
    const b = this.broker();
    const now = Date.now();
    const isLive = this.cfg.mode === 'live';
    const open_ = marketOpen(now);
    try {
      if (isLive && !this.angel.ready()) { this.status.error = 'Fill in the AngelOne details (Settings) to go live.'; return; }
      if (!this.positions.size || now - this.status.lastPositionsAt >= this.cfg.positionsEvery * 1000) {
        const rows = await b.positions();
        this.positions = new Map(rows.map(normalisePosition).map((p) => [p.key, p]));
        this.status.lastPositionsAt = Date.now();
      }
      const want = new Map();
      for (const p of this.positions.values()) if (p.netqty !== 0) want.set(p.key, { exchange: p.exchange, token: p.token });
      for (const s of this.spreads) if (s.enabled) for (const l of s.legs) want.set(l.key, { exchange: l.exchange, token: l.token });
      // Spot price of each underlying (indices have fixed tokens; a stock is looked up once, at most one lookup per cycle).
      const names = new Set();
      for (const p of this.positions.values()) if (p.netqty !== 0 && p.underlying) names.add(p.underlying);
      for (const s of this.spreads) for (const l of s.legs) { const n = this.legUnderlying(l); if (n) names.add(n); }
      let lookedUp = false;
      const spotRefs = new Map();
      for (const n of names) {
        if (!INDEX_SPOT[n] && !this.spotRef.has(n) && !lookedUp) {
          lookedUp = true;
          this.spotRef.set(n, await this.resolveSpot(b, n).catch(() => null));
        }
        const ref = INDEX_SPOT[n] || this.spotRef.get(n);
        if (ref) spotRefs.set(`${ref.exchange}:${ref.token}`, ref);
      }
      if (want.size) {
        this.live = await b.ltp([...want.values()]);
        this.status.lastPriceAt = Date.now();
        this.status.staleAlerted = false;
      }
      // Underlying prices with previous close (for today's change). A failure here never blocks the trailing.
      if (spotRefs.size) this.spotQuote = await b.quoteOhlc([...spotRefs.values()]).catch(() => this.spotQuote);
      for (const s of this.spreads) {
        const { mtm, missing } = spreadMtm(s.legs.map((l) => l.key), this.positions, this.live);
        s.live = { mtm, missing, at: Date.now() };
        if (missing.length < s.legs.length) { // recent MTM for the dashboard chart (memory only, about the last hour)
          (s.hist ||= []).push([Date.now(), Math.round(mtm)]);
          if (s.hist.length > 1800) s.hist.splice(0, s.hist.length - 1800);
        }
        if (!s.enabled || missing.length === s.legs.length) continue;
        if (isLive && !open_) continue; // after-hours prices never move the saved peak
        const r = evaluate(s, mtm);
        const changed = r.state.peak !== s.state.peak || r.events.length;
        s.state = r.state;
        if (changed) await this.saveSpread(s);
        for (const e of r.events) {
          if (isLive && !open_ && !this.cfg.alertOutsideMarket) continue;
          await this.addAlert(e.type, s.name, e.text);
        }
      }
      this.status.error = null;
      this.status.lastProblemSent = '';
    } catch (e) {
      await this.problem(e.message).catch(() => {});
    } finally {
      if (isLive && open_ && this.status.lastPriceAt && Date.now() - this.status.lastPriceAt > 60000 && !this.status.staleAlerted) {
        this.status.staleAlerted = true;
        await this.addAlert('STALE', '', 'Profit Trail: no fresh prices for over 60 seconds. Alerts may be late. Check the dashboard.').catch(() => {});
      }
    }
  }

  view(user) {
    const masked = (o, keys) => Object.fromEntries(keys.map((k) => [k, Boolean(o?.[k])]));
    return {
      me: { username: user.username, role: user.role, mustChange: user.mustChange },
      mode: this.cfg.mode,
      marketOpen: marketOpen(),
      error: this.status.error,
      lastPositionsAt: this.status.lastPositionsAt,
      lastPriceAt: this.status.lastPriceAt,
      session: this.cfg.mode === 'live' ? Boolean(this.angel.session) : true,
      settings: {
        angel: masked(this.cfg.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']),
        telegram: masked(this.cfg.telegram, ['token', 'chatId']),
        positionsEverySec: this.cfg.positionsEvery,
        pricesEverySec: this.cfg.pricesEvery,
        alertOutsideMarket: this.cfg.alertOutsideMarket,
      },
      positions: [...this.positions.values()].map((p) => {
        const l = this.live.get(p.key);
        return { ...p, live: l ?? p.ltp, spot: this.spotFor(p.underlying), mtm: p.pnl + (Number.isFinite(l) && l > 0 ? p.netqty * (l - p.ltp) : 0) };
      }),
      spreads: this.spreads.map(({ hist = [], ...s }) => {
        const step = Math.max(1, Math.ceil(hist.length / 240)); // at most ~240 points to the browser
        const spots = [...new Set(s.legs.map((l) => this.legUnderlying(l)).filter(Boolean))].map((name) => ({ name, ...(this.spotFor(name) || { ltp: null }) }));
        const legs = s.legs.map((l) => { const p = this.positions.get(l.key); return { ...l, netqty: p?.netqty ?? null, entry: p?.entry ?? null, ltp: p ? (this.live.get(l.key) ?? p.ltp) : null }; });
        return { ...s, legs, spots, hist: hist.filter((_, i) => i % step === 0 || i === hist.length - 1), levels: levels(s.settings, s.state.peak) };
      }),
      alerts: this.alerts,
      log: this.logLines.slice(-40),
    };
  }

  async saveConfig(b) {
    const keep = (obj, src, keys) => { for (const k of keys) { const v = typeof src?.[k] === 'string' ? src[k].trim() : ''; if (v) obj[k] = v; } };
    const cfg = structuredClone(this.cfg);
    keep(cfg.angel, b.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']);
    keep(cfg.telegram, b.telegram, ['token', 'chatId']);
    if (['demo', 'live'].includes(b.mode)) cfg.mode = b.mode;
    cfg.positionsEvery = Math.min(120, Math.max(5, num(b.positionsEverySec, cfg.positionsEvery)));
    cfg.pricesEvery = Math.min(30, Math.max(1, num(b.pricesEverySec, cfg.pricesEvery)));
    if (typeof b.alertOutsideMarket === 'boolean') cfg.alertOutsideMarket = b.alertOutsideMarket;
    const hasSecrets = Object.keys(cfg.angel).length || Object.keys(cfg.telegram).length;
    const sealed = hasSecrets ? seal({ angel: cfg.angel, telegram: cfg.telegram }) : null; // throws if PT_SECRET_KEY is missing
    await q(`INSERT INTO pt_settings(user_id, mode, secrets, positions_every, prices_every, alert_outside_market, updated_at)
             VALUES($1, $2, $3, $4, $5, $6, now())
             ON CONFLICT (user_id) DO UPDATE SET mode = $2, secrets = $3, positions_every = $4, prices_every = $5, alert_outside_market = $6, updated_at = now()`,
      [this.userId, cfg.mode, sealed, cfg.positionsEvery, cfg.pricesEvery, cfg.alertOutsideMarket]);
    if (cfg.mode !== this.cfg.mode) { this.positions = new Map(); this.live = new Map(); this.status.error = null; }
    this.cfg = cfg;
    this.angel.cfg = cfg.angel;
    this.angel.resetLoginGuard();
  }

  async createSpread(b) {
    const legs = (b.legs || []).map((k) => this.positions.get(k)).filter(Boolean).map((p) => ({ key: p.key, exchange: p.exchange, token: p.token, symbol: p.symbol, underlying: p.underlying }));
    if (!legs.length) throw new Error('Tick at least one position');
    const s = { id: randomUUID(), name: String(b.name || legs.map((l) => l.symbol).join(' / ')).slice(0, 80), legs, settings: cleanSettings(b.settings), state: freshState(), enabled: true, mode: this.cfg.mode, createdAt: Date.now() };
    await q('INSERT INTO pt_spreads(id, user_id, name, legs, settings, state, enabled, mode) VALUES($1, $2, $3, $4, $5, $6, $7, $8)',
      [s.id, this.userId, s.name, JSON.stringify(s.legs), JSON.stringify(s.settings), JSON.stringify(s.state), s.enabled, s.mode]);
    this.spreads.push(s);
    return s;
  }

  async changeSpread(id, action, b = {}) {
    const s = this.spreads.find((x) => x.id === id);
    if (!s) return false;
    if (action === 'delete') {
      await q('DELETE FROM pt_spreads WHERE id = $1 AND user_id = $2', [id, this.userId]);
      this.spreads = this.spreads.filter((x) => x !== s);
      return true;
    }
    if (action === 'update') {
      if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 80);
      if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
      if (b.settings) s.settings = cleanSettings(b.settings, s.settings);
    } else if (action === 'rearm') s.state = { ...s.state, triggered: null };
    else if (action === 'resetpeak') s.state = freshState();
    await this.saveSpread(s);
    return true;
  }
}

/** All users' engines. Every active user is loaded at start, so alerts run even when nobody is signed in. */
export class Runtimes {
  constructor() { this.map = new Map(); }

  async get(userId, username) {
    let rt = this.map.get(userId);
    if (!rt) { rt = await new UserRuntime(userId, username).load(); this.map.set(userId, rt); }
    return rt;
  }

  drop(userId) { this.map.delete(userId); }

  async start() {
    const users = (await q('SELECT id, username FROM pt_users WHERE active')).rows;
    for (const u of users) await this.get(u.id, u.username);
    setInterval(() => {
      const now = Date.now();
      for (const rt of this.map.values()) {
        if (rt.busy || now < rt.nextAt) continue;
        rt.busy = true;
        rt.cycle().catch((e) => rt.log(`cycle failed: ${e.message}`)).finally(() => {
          rt.busy = false;
          rt.nextAt = Date.now() + Math.max(1, rt.cfg.pricesEvery) * 1000;
        });
      }
    }, 250).unref?.();
    return users.length;
  }
}
