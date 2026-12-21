// One engine per user: their own broker connection, positions, holdings, tracked items, alerts and Telegram.
// Tracked item kinds: 'spread' (legs ticked together), 'single' (one option/future leg), 'holding' (one stock holding).
// A single scheduler runs every user's cycle on their own interval; one user's error never stops another's.
// Closing an item never deletes it: it moves to History with its peak, exit P&L, dates, rules and journal.
import { randomUUID } from 'node:crypto';
import { q } from './db.js';
import { seal, open } from './secret.js';
import { AngelOne, normalisePosition, normaliseHolding, INDEX_SPOT, underlyingName } from './angel.js';
import { DemoBroker } from './demo.js';
import { Zerodha, KITE_LOGIN_NEEDED } from './zerodha.js';
import { sendTelegram } from './telegram.js';
import { DEFAULT_SETTINGS, evaluate, freshState, levels, marketOpen, sessionOpen, spreadMtm, downsample } from './engine.js';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
export function cleanSettings(x = {}, base = DEFAULT_SETTINGS) {
  const b = { ...structuredClone(DEFAULT_SETTINGS), ...structuredClone(base) };
  const on = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    trail: { enabled: on(x.trail?.enabled, b.trail.enabled), startAt: num(x.trail?.startAt, b.trail.startAt), dropPct: Math.min(99, Math.max(1, num(x.trail?.dropPct, b.trail.dropPct))) },
    stopLoss: { enabled: on(x.stopLoss?.enabled, b.stopLoss.enabled), amount: Math.abs(num(x.stopLoss?.amount, b.stopLoss.amount)) },
    tsl: { enabled: on(x.tsl?.enabled, b.tsl.enabled), activateAt: num(x.tsl?.activateAt, b.tsl.activateAt), lockAt: num(x.tsl?.lockAt, b.tsl.lockAt), stepProfit: Math.max(0, num(x.tsl?.stepProfit, b.tsl.stepProfit)), stepRaise: Math.max(0, num(x.tsl?.stepRaise, b.tsl.stepRaise)) },
    target: { enabled: on(x.target?.enabled, b.target.enabled), amount: num(x.target?.amount, b.target.amount) },
    peakAlert: { enabled: on(x.peakAlert?.enabled, b.peakAlert.enabled), stepPct: Math.min(100, Math.max(0.5, num(x.peakAlert?.stepPct, b.peakAlert.stepPct))) },
  };
}

function cleanJournal(j = {}, base = {}) {
  const t = (v, d, n) => (typeof v === 'string' ? v.slice(0, n) : d ?? '');
  return {
    why: t(j.why, base.why, 2000), setup: t(j.setup, base.setup, 80), notes: t(j.notes, base.notes, 4000), mistakes: t(j.mistakes, base.mistakes, 2000),
    risk: typeof j.risk === 'boolean' ? j.risk : base.risk ?? null, process: typeof j.process === 'boolean' ? j.process : base.process ?? null,
  };
}

const rowToItem = (r) => ({
  id: r.id, name: r.name, kind: r.kind || 'spread', legs: r.legs, settings: cleanSettings(r.settings, r.settings), state: { ...freshState(), ...r.state },
  enabled: r.enabled, mode: r.mode, createdAt: new Date(r.created_at).getTime(), sortOrder: r.sort_order ?? 0, journal: r.journal || {},
  closedAt: r.closed_at ? new Date(r.closed_at).getTime() : null, exitMtm: r.exit_mtm == null ? null : Number(r.exit_mtm),
});

export class UserRuntime {
  constructor(userId, username) {
    this.userId = userId;
    this.username = username;
    this.cfg = { mode: 'demo', broker: 'angel', angel: {}, zerodha: {}, telegram: {}, positionsEvery: 15, pricesEvery: 2, alertOutsideMarket: false };
    this.spreads = [];   // tracked items still open
    this.closed = [];    // History
    this.alerts = [];
    this.positions = new Map();
    this.holdings = new Map();
    this.live = new Map();
    this.status = { error: null, lastPositionsAt: 0, lastHoldingsAt: 0, lastPriceAt: 0, staleAlerted: false, lastProblemSent: '' };
    this.logLines = [];
    this.log = (m) => {
      const line = `${new Date().toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' })}  ${m}`;
      console.log(`[${this.username}] ${m}`);
      this.logLines.push(line); if (this.logLines.length > 200) this.logLines.shift();
    };
    this.angel = new AngelOne({}, this.log);
    this.angel.name = 'AngelOne';
    this.kite = new Zerodha({}, this.log);
    this.demo = new DemoBroker();
    this.nextAt = 0;
    this.busy = false;
    this.spotRef = new Map(); // underlying name -> { exchange, token } | null (stocks and futures looked up once)
  }

  /** Underlying price with today's change: { ltp, change, pct } or null. */
  spotFor(name) {
    if (!name) return null;
    const ref = (this.broker().indexSpot || INDEX_SPOT)[name] || this.spotRef.get(name);
    const qq = ref && this.spotQuote?.get(`${ref.exchange}:${ref.token}`);
    if (!qq || !(qq.ltp > 0)) return null;
    const change = qq.close > 0 ? qq.ltp - qq.close : null;
    return { ltp: qq.ltp, change, pct: change != null ? change / qq.close * 100 : null };
  }

  async resolveSpot(b, name) {
    const fut = /^(.+) ([A-Z]{3}\d{2}) FUT$/.exec(name);
    return fut ? b.futureToken(fut[1], fut[2]) : b.equityToken(name);
  }

  book() { return new Map([...this.holdings, ...this.positions]); } // everything an item's legs can point at
  legUnderlying(l) { return l.underlying || this.book().get(l.key)?.underlying || underlyingName({ tradingsymbol: l.symbol }); }
  /** An item's market is open if any of its legs' exchanges is in session (NSE 09:15-15:30, MCX 09:00-23:55, ...). */
  itemOpen(s, now = Date.now()) { return s.legs.some((l) => sessionOpen(l.exchange, now)); }

  async load() {
    const s = (await q('SELECT * FROM pt_settings WHERE user_id = $1', [this.userId])).rows[0];
    if (s) {
      let secrets = {};
      try { secrets = open(s.secrets); } catch (e) { this.status.error = `Saved broker details could not be read: ${e.message}`; }
      this.cfg = { mode: s.mode, broker: s.broker || 'angel', angel: secrets.angel || {}, zerodha: secrets.zerodha || {}, telegram: secrets.telegram || {}, positionsEvery: s.positions_every, pricesEvery: s.prices_every, alertOutsideMarket: s.alert_outside_market };
      this.angel.cfg = this.cfg.angel;
      this.kite.cfg = this.cfg.zerodha;
    }
    const rows = (await q('SELECT * FROM pt_spreads WHERE user_id = $1 ORDER BY sort_order, created_at', [this.userId])).rows.map(rowToItem);
    this.spreads = rows.filter((r) => !r.closedAt);
    this.closed = rows.filter((r) => r.closedAt).sort((a, b) => b.closedAt - a.closedAt);
    this.alerts = (await q('SELECT created_at, type, spread, text, sent FROM pt_alerts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [this.userId])).rows
      .map((r) => ({ t: new Date(r.created_at).getTime(), type: r.type, spread: r.spread, text: r.text, sent: r.sent }));
    return this;
  }

  liveBroker() { return this.cfg.broker === 'zerodha' ? this.kite : this.angel; }
  brokerName() { return this.liveBroker().name; }
  broker() { return this.cfg.mode === 'live' ? this.liveBroker() : this.demo; }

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

  /**
   * Broker errors. AngelOne often answers with short-lived server errors (AB1007, AB2001, AB4026, AB4030, timeouts).
   * Those are retried quietly; only an outage lasting over a minute sends ONE alert, plus one when it recovers.
   * Problems that need the user (wrong PIN or TOTP, details missing) are alerted once straight away.
   */
  async problem(text) {
    this.status.error = text;
    if (this.cfg.mode !== 'live') return;
    const needsUser = /login stopped|pin|totp|details|not valid|invalid api|secret|connect zerodha|did not accept/i.test(text);
    if (needsUser) {
      if (this.status.lastProblemSent !== text) { this.status.lastProblemSent = text; await this.addAlert('PROBLEM', '', `Profit Trail needs attention: ${text}`); }
      return;
    }
    this.status.outageSince ||= Date.now();
    if (!this.status.outageAlerted && Date.now() - this.status.outageSince >= 60000) {
      this.status.outageAlerted = true;
      const since = new Date(this.status.outageSince).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
      await this.addAlert('PROBLEM', '', `Profit Trail: ${this.brokerName()} has not been answering since ${since} (last error: ${text}). Alerts are paused until it is back; I keep retrying and will tell you when it recovers.`);
    }
  }

  async recovered() {
    if (this.status.outageAlerted) await this.addAlert('RECOVERED', '', `Profit Trail: ${this.brokerName()} is answering again. Alerts are running normally.`);
    this.status.outageSince = null; this.status.outageAlerted = false;
    this.status.error = null; this.status.lastProblemSent = '';
  }

  saveSpread(s) {
    return q(`UPDATE pt_spreads SET name = $2, settings = $3, state = $4, enabled = $5, journal = $7, sort_order = $8, closed_at = $9, exit_mtm = $10, updated_at = now()
              WHERE id = $1 AND user_id = $6`,
      [s.id, s.name, JSON.stringify(s.settings), JSON.stringify(s.state), s.enabled, this.userId, JSON.stringify(s.journal || {}), s.sortOrder || 0,
        s.closedAt ? new Date(s.closedAt) : null, s.exitMtm]);
  }

  async cycle() {
    const b = this.broker();
    const now = Date.now();
    const isLive = this.cfg.mode === 'live';
    // Markets all closed (nights, weekends): look at AngelOne only every 10 minutes, quietly. No alerts, no rules.
    const anyMarket = ['NSE', 'MCX', 'CDS'].some((x) => sessionOpen(x, now)) || this.spreads.some((s) => s.enabled && this.itemOpen(s, now));
    if (isLive && !anyMarket) {
      this.status.closedQuiet = true;
      if (now - (this.status.lastIdleAt || 0) < 10 * 60000 && this.positions.size) return;
      this.status.lastIdleAt = now;
      try {
        if (this.liveBroker().ready()) {
          const rows = await b.positions();
          this.positions = new Map(rows.map(normalisePosition).map((p) => [p.key, p]));
          this.status.lastPositionsAt = Date.now();
        }
        this.status.error = null;
      } catch (e) { this.log(`Markets closed, ${this.brokerName()} said: ${e.message} (no alert sent)`); }
      this.status.outageSince = null; this.status.outageAlerted = false;
      return;
    }
    this.status.closedQuiet = false;
    // A fresh AngelOne login each trading day, so an old session never expires in the middle of the session.
    const istDay = (t) => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10);
    const kite = isLive && this.cfg.broker === 'zerodha';
    if (isLive && !kite && this.angel.session?.at && istDay(this.angel.session.at) !== istDay(now)) { this.angel.session = null; this.log('New trading day: logging in to AngelOne again'); }
    try {
      if (kite && !this.kite.configured()) { this.status.error = 'Fill in the Zerodha API key and secret (Settings) to go live.'; return; }
      // Zerodha cannot log in by itself: until today's login is done, send one reminder and wait.
      if (kite && !this.kite.connected()) { await this.problem(KITE_LOGIN_NEEDED); return; }
      if (isLive && !kite && !this.angel.ready()) { this.status.error = 'Fill in the AngelOne details (Settings) to go live.'; return; }
      // A Kite app without live-quote access gets its prices from the positions call, so refresh positions every cycle.
      const posEvery = kite && this.kite.noQuotes ? 0 : this.cfg.positionsEvery * 1000;
      if (!this.positions.size || now - this.status.lastPositionsAt >= posEvery) {
        const rows = await b.positions();
        this.positions = new Map(rows.map(normalisePosition).map((p) => [p.key, p]));
        this.status.lastPositionsAt = Date.now();
      }
      if (now - this.status.lastHoldingsAt >= 60000) { // holdings change rarely: once a minute
        const rows = await b.holdings().catch((e) => { this.log(`Holdings not loaded: ${e.message}`); return null; });
        if (rows) { this.holdings = new Map(rows.map(normaliseHolding).filter((h) => h.netqty > 0).map((h) => [h.key, h])); this.status.lastHoldingsAt = Date.now(); }
      }
      const book = this.book();
      const want = new Map();
      for (const p of this.positions.values()) if (p.netqty !== 0) want.set(p.key, { exchange: p.exchange, token: p.token });
      for (const h of this.holdings.values()) want.set(h.px, { exchange: h.exchange, token: h.token });
      for (const s of this.spreads) if (s.enabled) for (const l of s.legs) { const p = book.get(l.key); want.set(p?.px || l.key, { exchange: l.exchange, token: l.token }); }
      // Spot price of each underlying (indices have fixed tokens; a stock or future is looked up once, at most one lookup per cycle).
      const names = new Set();
      for (const p of this.positions.values()) if (p.netqty !== 0 && p.underlying) names.add(p.underlying);
      for (const s of this.spreads) if (s.kind !== 'holding') for (const l of s.legs) { const n = this.legUnderlying(l); if (n) names.add(n); }
      let lookedUp = false;
      const spotRefs = new Map(), IDX = b.indexSpot || INDEX_SPOT;
      for (const n of names) {
        if (!IDX[n] && !this.spotRef.has(n) && !lookedUp) {
          lookedUp = true;
          this.spotRef.set(n, await this.resolveSpot(b, n).catch(() => null));
        }
        const ref = IDX[n] || this.spotRef.get(n);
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
        const { mtm, missing } = spreadMtm(s.legs.map((l) => l.key), book, this.live);
        s.live = { mtm, missing, at: Date.now() };
        if (!s.enabled || missing.length === s.legs.length) continue;
        // Rules and the chart follow each item's own exchange hours (MCX runs till late night), so the peak is never frozen.
        const open_ = !isLive || this.itemOpen(s);
        if (!open_) continue;
        (s.hist ||= []).push([Date.now(), Math.round(mtm)]);
        if (s.hist.length > 3600) s.hist.splice(0, s.hist.length - 3600); // about the last 2 hours, memory only
        const r = evaluate(s, mtm);
        const changed = r.state.peak !== s.state.peak || r.events.length;
        s.state = r.state;
        if (changed) await this.saveSpread(s);
        for (const e of r.events) await this.addAlert(e.type, s.name, e.text);
      }
      await this.recovered();
    } catch (e) {
      this.log(`${b.name || 'Broker'} error: ${e.message}`);
      if (e.loginNeeded) await this.persist().catch(() => {}); // forget a session Zerodha has ended
      await this.problem(e.message).catch(() => {});
    }
  }

  legView(l, book) {
    const p = book.get(l.key);
    return { ...l, netqty: p?.netqty ?? null, entry: p?.entry ?? null, ltp: p ? (this.live.get(p.px || l.key) ?? p.ltp) : null };
  }

  closedView(s) {
    const fromPeak = s.state.peak > 0 && s.exitMtm != null ? Math.min(0, (s.exitMtm - s.state.peak) / s.state.peak * 100) : null;
    return { id: s.id, name: s.name, kind: s.kind, legs: s.legs, settings: s.settings, journal: s.journal, createdAt: s.createdAt, closedAt: s.closedAt,
      exitMtm: s.exitMtm, peak: s.state.peak, peakAt: s.state.peakAt, fromPeakPct: fromPeak, trigger: s.state.triggered, mode: s.mode };
  }

  view(user) {
    const masked = (o, keys) => Object.fromEntries(keys.map((k) => [k, Boolean(o?.[k])]));
    const book = this.book();
    const withLive = (p) => {
      const l = this.live.get(p.px || p.key);
      return { ...p, live: l ?? p.ltp, spot: this.spotFor(p.underlying), mtm: p.pnl + (Number.isFinite(l) && l > 0 ? p.netqty * (l - p.ltp) : 0) };
    };
    return {
      me: { username: user.username, role: user.role, mustChange: user.mustChange, twoFactor: Boolean(user.twoFactor), needs2fa: Boolean(user.needs2fa) },
      mode: this.cfg.mode,
      broker: this.cfg.broker,
      brokerName: this.brokerName(),
      marketOpen: marketOpen(),
      mcxOpen: sessionOpen('MCX'),
      error: this.status.error,
      lastPositionsAt: this.status.lastPositionsAt,
      lastPriceAt: this.status.lastPriceAt,
      session: this.cfg.mode === 'live' ? (this.cfg.broker === 'zerodha' ? this.kite.connected() : Boolean(this.angel.session)) : true,
      settings: {
        angel: masked(this.cfg.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']),
        zerodha: { ...masked(this.cfg.zerodha, ['apiKey', 'apiSecret']), connected: this.kite.connected(), connectedAt: this.kite.connected() ? this.kite.session.at : null,
          user: this.kite.connected() ? this.kite.session.user : null, noQuotes: Boolean(this.kite.noQuotes) },
        telegram: masked(this.cfg.telegram, ['token', 'chatId']),
        positionsEverySec: this.cfg.positionsEvery,
        pricesEverySec: this.cfg.pricesEvery,
        alertOutsideMarket: this.cfg.alertOutsideMarket,
      },
      positions: [...this.positions.values()].map(withLive),
      holdings: [...this.holdings.values()].map(withLive),
      spreads: this.spreads.map(({ hist = [], ...s }) => {
        const spots = s.kind === 'holding' ? [] : [...new Set(s.legs.map((l) => this.legUnderlying(l)).filter(Boolean))].map((name) => ({ name, ...(this.spotFor(name) || { ltp: null }) }));
        return { ...s, legs: s.legs.map((l) => this.legView(l, book)), spots, open: this.cfg.mode !== 'live' || this.itemOpen(s), hist: downsample(hist, 240), levels: levels(s.settings, s.state.peak) };
      }),
      closed: this.closed.map((s) => this.closedView(s)),
      alerts: this.alerts,
      log: this.logLines.slice(-40),
    };
  }

  async saveConfig(b) {
    const keep = (obj, src, keys) => { for (const k of keys) { const v = typeof src?.[k] === 'string' ? src[k].trim() : ''; if (v) obj[k] = v; } };
    const cfg = structuredClone(this.cfg);
    cfg.zerodha ||= {};
    keep(cfg.angel, b.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']);
    const oldKey = cfg.zerodha.apiKey;
    keep(cfg.zerodha, b.zerodha, ['apiKey', 'apiSecret']);
    if (cfg.zerodha.apiKey !== oldKey) delete cfg.zerodha.session; // a new app needs a new login
    keep(cfg.telegram, b.telegram, ['token', 'chatId']);
    if (['demo', 'live'].includes(b.mode)) cfg.mode = b.mode;
    if (['angel', 'zerodha'].includes(b.broker)) cfg.broker = b.broker;
    cfg.positionsEvery = Math.min(120, Math.max(5, num(b.positionsEverySec, cfg.positionsEvery)));
    cfg.pricesEvery = Math.min(30, Math.max(1, num(b.pricesEverySec, cfg.pricesEvery)));
    if (typeof b.alertOutsideMarket === 'boolean') cfg.alertOutsideMarket = b.alertOutsideMarket;
    const switched = cfg.mode !== this.cfg.mode || cfg.broker !== this.cfg.broker;
    await this.persist(cfg);
    if (switched) {
      this.positions = new Map(); this.holdings = new Map(); this.live = new Map(); this.spotQuote = null; this.spotRef = new Map();
      this.status.error = null; this.status.lastHoldingsAt = 0; this.status.lastProblemSent = '';
    }
    this.cfg = cfg;
    this.angel.cfg = cfg.angel;
    this.kite.cfg = cfg.zerodha;
    this.angel.resetLoginGuard();
  }

  /** Saves settings; broker keys, Telegram and the day's Zerodha session are stored encrypted. */
  async persist(cfg = this.cfg) {
    const hasSecrets = [cfg.angel, cfg.zerodha, cfg.telegram].some((o) => o && Object.keys(o).length);
    const sealed = hasSecrets ? seal({ angel: cfg.angel, zerodha: cfg.zerodha || {}, telegram: cfg.telegram }) : null; // throws if PT_SECRET_KEY is missing
    await q(`INSERT INTO pt_settings(user_id, mode, broker, secrets, positions_every, prices_every, alert_outside_market, updated_at)
             VALUES($1, $2, $3, $4, $5, $6, $7, now())
             ON CONFLICT (user_id) DO UPDATE SET mode = $2, broker = $3, secrets = $4, positions_every = $5, prices_every = $6, alert_outside_market = $7, updated_at = now()`,
      [this.userId, cfg.mode, cfg.broker || 'angel', sealed, cfg.positionsEvery, cfg.pricesEvery, cfg.alertOutsideMarket]);
  }

  /** After Zerodha sends the user back: swap the request token for today's session and keep it. */
  async connectKite(requestToken) {
    this.kite.cfg = this.cfg.zerodha ||= {};
    await this.kite.exchange(requestToken);
    await this.persist();
    this.status.error = null; this.status.lastProblemSent = ''; this.positions = new Map(); this.status.lastHoldingsAt = 0;
    return this.kite.session;
  }

  /** Track one spread (several legs), one single leg, or each ticked holding on its own. */
  async createItems(b) {
    const book = this.book();
    const picked = (b.legs || []).map((k) => book.get(k)).filter(Boolean);
    if (!picked.length) throw new Error('Tick at least one position');
    const holdings = picked.filter((p) => p.holding), legsPicked = picked.filter((p) => !p.holding);
    if (holdings.length && legsPicked.length) throw new Error('Track holdings separately from F&O positions');
    const toLeg = (p) => ({ key: p.key, exchange: p.exchange, token: p.token, symbol: p.symbol, underlying: p.underlying });
    const groups = holdings.length ? holdings.map((h) => ({ kind: 'holding', legs: [toLeg(h)], name: h.underlying }))
      : [{ kind: legsPicked.length === 1 ? 'single' : 'spread', legs: legsPicked.map(toLeg), name: b.name || legsPicked.map((l) => l.symbol).join(' / ') }];
    const order = Math.max(0, ...this.spreads.map((s) => s.sortOrder || 0)) + 1;
    const made = [];
    for (const [i, g] of groups.entries()) {
      const s = { id: randomUUID(), name: String(g.name).slice(0, 80), kind: g.kind, legs: g.legs, settings: cleanSettings(b.settings), state: freshState(),
        enabled: true, mode: this.cfg.mode, createdAt: Date.now(), sortOrder: order + i, journal: cleanJournal(b.journal), closedAt: null, exitMtm: null };
      await q('INSERT INTO pt_spreads(id, user_id, name, kind, legs, settings, state, enabled, mode, journal, sort_order) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [s.id, this.userId, s.name, s.kind, JSON.stringify(s.legs), JSON.stringify(s.settings), JSON.stringify(s.state), s.enabled, s.mode, JSON.stringify(s.journal), s.sortOrder]);
      this.spreads.push(s); made.push(s);
    }
    return made;
  }

  async reorder(ids) {
    const pos = new Map((ids || []).map((id, i) => [id, i + 1]));
    for (const s of this.spreads) if (pos.has(s.id) && s.sortOrder !== pos.get(s.id)) { s.sortOrder = pos.get(s.id); await this.saveSpread(s); }
    this.spreads.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  }

  async changeSpread(id, action, b = {}) {
    const s = this.spreads.find((x) => x.id === id) || this.closed.find((x) => x.id === id);
    if (!s) return false;
    if (s.closedAt) { // closed trades: only the journal (and name) can change; nothing is ever deleted
      if (action !== 'update') return false;
      if (b.journal) s.journal = cleanJournal(b.journal, s.journal);
      if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 80);
      await this.saveSpread(s);
      return true;
    }
    if (action === 'close') {
      s.exitMtm = s.live?.mtm ?? s.state.lastMtm ?? null;
      if (s.exitMtm != null) s.exitMtm = Math.round(s.exitMtm);
      s.closedAt = Date.now();
      s.enabled = false;
      await this.saveSpread(s);
      this.spreads = this.spreads.filter((x) => x !== s);
      this.closed.unshift(s);
      return true;
    }
    if (action === 'update') {
      if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 80);
      if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
      if (b.settings) s.settings = cleanSettings(b.settings, s.settings);
      if (b.journal) s.journal = cleanJournal(b.journal, s.journal);
    } else if (action === 'rearm') s.state = { ...s.state, triggered: null };
    else if (action === 'resetpeak') s.state = freshState();
    else return false;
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
