// Zerodha Kite Connect client: read-only use (positions, holdings, live prices). No order placement.
// Kite has no automatic login: the user presses "Connect Zerodha" once a day, logs in on Zerodha's own page,
// and Zerodha sends them back to /zerodha/callback with a request token that we swap for the day's access token.
// Rows are returned in the same field names AngelOne uses, so the rest of ProfitTrail treats both brokers alike.
// Rate limits: Kite allows 1 quote call per second and 10 per second elsewhere; the lanes stay under both.
import { createHash } from 'node:crypto';
import { Lane, RateLimited } from './limiter.js';

const API = process.env.PT_KITE_API || 'https://api.kite.trade';
const LOGIN = process.env.PT_KITE_LOGIN || 'https://kite.zerodha.com/connect/login';
export const KITE_LOGIN_NEEDED = 'Zerodha needs today\'s login: open Profit Trail and press Connect Zerodha.';

// Kite ends every session around 6 am IST, so a "Kite day" runs from 6 am to 6 am.
const kiteDay = (t) => new Date(t + 5.5 * 3600e3 - 6 * 3600e3).toISOString().slice(0, 10);

/** Index spot prices, quoted by name on Kite. */
export const KITE_INDEX = {
  NIFTY: { exchange: 'NSE', token: 'NIFTY 50' },
  BANKNIFTY: { exchange: 'NSE', token: 'NIFTY BANK' },
  FINNIFTY: { exchange: 'NSE', token: 'NIFTY FIN SERVICE' },
  MIDCPNIFTY: { exchange: 'NSE', token: 'NIFTY MID SELECT' },
  SENSEX: { exchange: 'BSE', token: 'SENSEX' },
  BANKEX: { exchange: 'BSE', token: 'BANKEX' },
};

const MONTHS = 'JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC';
/** Reads a Kite trading symbol: NIFTY25DEC24000CE, NIFTY2512324000CE (weekly), CRUDEOIL25DECFUT, RELIANCE. */
export function parseKiteSymbol(sym) {
  const s = String(sym || '');
  let m = new RegExp(`^(.+?)(\\d{2})(${MONTHS})(FUT|\\d+(?:\\.\\d+)?(?:CE|PE))$`).exec(s);
  if (m) return { base: m[1], yy: m[2], mon: m[3] };
  m = /^([A-Z&-]+?)(\d{2})([1-9OND])(\d{2})(\d+(?:\.\d+)?)(CE|PE)$/.exec(s); // weekly index options
  if (m) return { base: m[1], yy: m[2], mon: null };
  return { base: null, yy: null, mon: null };
}

/** Kite position -> AngelOne field names (token = the trading symbol, which Kite quotes by). */
export function kitePositionRow(p) {
  const k = parseKiteSymbol(p.tradingsymbol);
  return {
    tradingsymbol: p.tradingsymbol, symboltoken: p.tradingsymbol, exchange: p.exchange, producttype: p.product,
    netqty: Number(p.quantity) || 0, pnl: Number(p.pnl) || 0, ltp: Number(p.last_price) || 0,
    buyavgprice: Number(p.buy_price) || 0, sellavgprice: Number(p.sell_price) || 0, avgnetprice: Number(p.average_price) || 0,
    symbolname: k.base || undefined,
    expirydate: k.mon ? `01${k.mon}${k.yy}` : '', // lets commodity options find their same-month future
  };
}

/** Kite holding -> AngelOne field names. */
export function kiteHoldingRow(h) {
  return {
    tradingsymbol: h.tradingsymbol, symboltoken: h.tradingsymbol, exchange: h.exchange,
    quantity: Number(h.quantity) || 0, t1quantity: Number(h.t1_quantity) || 0, averageprice: Number(h.average_price) || 0, ltp: Number(h.last_price) || 0,
  };
}

export class Zerodha {
  constructor(cfg, log) {
    this.name = 'Zerodha';
    this.cfg = cfg || {};      // { apiKey, apiSecret, session: { token, at, user, userName } }
    this.log = log;
    this.indexSpot = KITE_INDEX;
    this.lanes = {
      session: new Lane('session', 1000),
      positions: new Lane('positions', 400),
      holdings: new Lane('holdings', 1000),
      quote: new Lane('quote', 1100),
    };
  }

  get session() { return this.cfg.session || null; }
  configured() { return Boolean(this.cfg.apiKey && this.cfg.apiSecret); }
  connected(now = Date.now()) { const s = this.session; return Boolean(s?.token && s.at && kiteDay(s.at) === kiteDay(now)); }
  ready() { return this.configured() && this.connected(); }
  resetLoginGuard() {}

  loginUrl(state) {
    return `${LOGIN}?v=3&api_key=${encodeURIComponent(this.cfg.apiKey)}&redirect_params=${encodeURIComponent(`s=${state}`)}`;
  }

  /** Swaps the request token from Zerodha's redirect for today's access token. */
  async exchange(requestToken) {
    if (!this.configured()) throw new Error('Save the Zerodha API key and secret first');
    const checksum = createHash('sha256').update(this.cfg.apiKey + requestToken + this.cfg.apiSecret).digest('hex');
    const form = new URLSearchParams({ api_key: this.cfg.apiKey, request_token: requestToken, checksum });
    const d = await this.raw('session', 'POST', '/session/token', form, false);
    this.cfg.session = { token: d.access_token, at: Date.now(), user: d.user_id || '', userName: d.user_shortname || d.user_name || '' };
    this.log(`Zerodha login OK (${this.cfg.session.user})`);
    return this.cfg.session;
  }

  async raw(lane, method, path, form, withAuth = true) {
    return this.lanes[lane].run(async () => {
      const headers = { 'X-Kite-Version': '3' };
      if (withAuth) headers.Authorization = `token ${this.cfg.apiKey}:${this.session?.token}`;
      if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const res = await fetch(API + path, { method, headers, body: form ? form.toString() : undefined, signal: AbortSignal.timeout(15000) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (res.status === 429) throw new RateLimited(`Zerodha rate limit on ${lane}`);
      // Kite answers 403 both for "session ended" and for "your app may not call this": only the first means log in again.
      if (json?.error_type === 'PermissionException') { const e = new Error(`Zerodha ${lane}: ${json.message}`); e.permission = true; throw e; }
      if (json?.error_type === 'TokenException' || (res.status === 403 && !json?.error_type)) {
        if (withAuth) { this.cfg.session = null; const e = new Error(KITE_LOGIN_NEEDED); e.loginNeeded = true; throw e; }
        throw new Error(`Zerodha did not accept the login: ${json?.message || res.status}. Check the API secret and try Connect Zerodha again.`);
      }
      if (!res.ok || !json || json.status !== 'success') throw new Error(`Zerodha ${lane}: ${json?.message || res.status}`);
      return json.data;
    });
  }

  call(lane, path) {
    if (!this.configured()) return Promise.reject(new Error('Zerodha details are not filled in'));
    if (!this.connected()) { const e = new Error(KITE_LOGIN_NEEDED); e.loginNeeded = true; return Promise.reject(e); }
    return this.raw(lane, 'GET', path);
  }

  async login() { const e = new Error(KITE_LOGIN_NEEDED); e.loginNeeded = true; throw e; } // Kite cannot log in by itself
  profile() { return this.call('session', '/user/profile'); }

  // Last price of every position and holding, kept for apps without the live-quote permission (see ltp below).
  remember(rows) { (this.lastPrice ||= new Map()); for (const r of rows) this.lastPrice.set(`${r.exchange}:${r.symboltoken}`, Number(r.ltp)); return rows; }
  async positions() { const d = await this.call('positions', '/portfolio/positions'); return this.remember((d?.net || []).map(kitePositionRow)); }
  async holdings() { const d = await this.call('holdings', '/portfolio/holdings'); return this.remember((Array.isArray(d) ? d : []).map(kiteHoldingRow)); }

  /** Kite quotes "EXCH:SYMBOL"; our keys are "EXCH:token" where token is the symbol, so they line up. */
  async quote(kind, refs) {
    const out = new Map();
    for (let i = 0; i < refs.length; i += 200) {
      const qs = refs.slice(i, i + 200).map((r) => 'i=' + encodeURIComponent(`${r.exchange}:${r.token}`)).join('&');
      const d = await this.call('quote', `/quote/${kind}?${qs}`);
      for (const [k, v] of Object.entries(d || {})) out.set(k, v);
    }
    return out;
  }
  /** Live prices. A Kite app without live-quote access cannot call quotes: then prices come from the
   *  positions call instead (the runtime refreshes positions every cycle while noQuotes is set). */
  async ltp(legs) {
    const out = new Map();
    if (!this.noQuotes) {
      try { for (const [k, v] of await this.quote('ltp', legs)) out.set(k, Number(v.last_price)); return out; } catch (e) {
        if (!e.permission) throw e;
        this.noQuotes = true; this.log('This Kite app has no live-quote access: using prices from the positions call instead');
      }
    }
    for (const l of legs) { const k = `${l.exchange}:${l.token}`; if (this.lastPrice?.has(k)) out.set(k, this.lastPrice.get(k)); }
    return out;
  }
  async quoteOhlc(refs) {
    const out = new Map();
    if (this.noQuotes) return out;
    for (const [k, v] of await this.quote('ohlc', refs)) out.set(k, { ltp: Number(v.last_price), close: Number(v.ohlc?.close) });
    return out;
  }

  async equityToken(name) { return { exchange: 'NSE', token: name }; }
  /** "CRUDEOIL", "DEC25" -> MCX:CRUDEOIL25DECFUT */
  async futureToken(name, monYY, exchange = 'MCX') {
    const m = /^([A-Z]{3})(\d{2})$/.exec(monYY || '');
    return m ? { exchange, token: `${name}${m[2]}${m[1]}FUT` } : null;
  }
}
