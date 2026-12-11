// AngelOne SmartAPI client: read-only use (login, positions, live prices). No order placement in this version.
// Every call goes through a rate-limit lane, set well under AngelOne's published limits:
//   login 1/sec, positions 1/sec, quotes ~10/sec  ->  we use 1 per 1.5 s, 1 per 1.2 s, 1 per 0.5 s.
import { totp } from './totp.js';
import { Lane, RateLimited } from './limiter.js';

const BASE = 'https://apiconnect.angelone.in';
const TOKEN_ERRORS = new Set(['AG8001', 'AG8002', 'AG8003']); // invalid / expired / missing session token
const RATE_ERRORS = new Set(['AB1004', 'AB1019']);            // AngelOne "too many requests" style codes

export class AngelOne {
  constructor(cfg, log) {
    this.cfg = cfg; // { apiKey, clientCode, pin, totpSecret }
    this.log = log;
    this.session = null; // { jwt, refresh, feed, at }
    this.loginFailures = 0;
    this.lanes = {
      login: new Lane('login', 1500),
      positions: new Lane('positions', 1200),
      quote: new Lane('quote', 500),
      search: new Lane('search', 1500),
      holdings: new Lane('holdings', 1500),
    };
  }

  /** Long-term stock holdings (delivery). */
  async holdings() {
    const d = await this.call('holdings', 'GET', '/rest/secure/angelbroking/portfolio/v1/getHolding');
    return Array.isArray(d) ? d : Array.isArray(d?.holdings) ? d.holdings : [];
  }

  /** Finds a stock's NSE cash token by name (used once per stock, for its spot price). */
  async equityToken(name) {
    const d = await this.call('search', 'POST', '/rest/secure/angelbroking/order/v1/searchScrip', { exchange: 'NSE', searchscrip: name });
    const hit = (Array.isArray(d) ? d : []).find((r) => r.tradingsymbol === `${name}-EQ`);
    return hit ? { exchange: 'NSE', token: String(hit.symboltoken) } : null;
  }

  /** Commodity options have no cash price: use the future of the same month (e.g. CRUDEOIL ... DEC26 ... FUT). */
  async futureToken(name, monYY, exchange = 'MCX') {
    const d = await this.call('search', 'POST', '/rest/secure/angelbroking/order/v1/searchScrip', { exchange, searchscrip: name });
    const futs = (Array.isArray(d) ? d : []).filter((r) => String(r.tradingsymbol).startsWith(name) && String(r.tradingsymbol).endsWith('FUT'));
    const hit = futs.find((r) => r.tradingsymbol.includes(monYY)) || null;
    return hit ? { exchange, token: String(hit.symboltoken) } : null;
  }

  /** Price and previous close for underlyings: Map("EXCH:token" -> { ltp, close }). */
  async quoteOhlc(refs) {
    const out = new Map();
    for (let i = 0; i < refs.length; i += 50) {
      const exchangeTokens = {};
      for (const r of refs.slice(i, i + 50)) (exchangeTokens[r.exchange] ||= []).push(String(r.token));
      const d = await this.call('quote', 'POST', '/rest/secure/angelbroking/market/v1/quote/', { mode: 'OHLC', exchangeTokens });
      for (const f of d?.fetched || []) out.set(`${f.exchange}:${f.symbolToken}`, { ltp: Number(f.ltp), close: Number(f.close) });
    }
    return out;
  }

  ready() {
    const c = this.cfg || {};
    return Boolean(c.apiKey && c.clientCode && c.pin && c.totpSecret);
  }

  headers(withAuth) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': this.cfg.apiKey,
    };
    if (withAuth && this.session) h.Authorization = `Bearer ${this.session.jwt}`;
    return h;
  }

  async raw(lane, method, path, body, withAuth = true) {
    return this.lanes[lane].run(async () => {
      const res = await fetch(BASE + path, {
        method,
        headers: this.headers(withAuth),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      const code = json?.errorcode || json?.errorCode || '';
      if (res.status === 429 || RATE_ERRORS.has(code)) throw new RateLimited(`AngelOne rate limit on ${lane}`);
      if (TOKEN_ERRORS.has(code) || res.status === 401 || res.status === 403) {
        const e = new Error(`Session not valid (${code || res.status})`); e.tokenExpired = true; throw e;
      }
      if (!res.ok || !json || json.status === false) {
        throw new Error(`AngelOne ${lane}: ${json?.message || res.status} ${code}`.trim());
      }
      return json.data;
    });
  }

  /** Logs in with client code + PIN + a TOTP made from the 2FA secret. Stops after 2 failures in a row
   *  so a wrong PIN or secret can never get the account locked by repeated attempts. */
  async login() {
    if (!this.ready()) throw new Error('AngelOne details are not filled in');
    if (this.loginFailures >= 2) throw new Error('Login stopped after 2 failed attempts. Check the PIN and TOTP secret, save them again, then press Log in.');
    try {
      const d = await this.raw('login', 'POST', '/rest/auth/angelbroking/user/v1/loginByPassword', {
        clientcode: this.cfg.clientCode, password: this.cfg.pin, totp: totp(this.cfg.totpSecret),
      }, false);
      this.session = { jwt: d.jwtToken, refresh: d.refreshToken, feed: d.feedToken, at: Date.now() };
      this.loginFailures = 0;
      this.log('AngelOne login OK');
      return this.session;
    } catch (e) {
      if (!(e instanceof RateLimited)) this.loginFailures++;
      this.session = null;
      throw e;
    }
  }

  resetLoginGuard() { this.loginFailures = 0; }

  async call(lane, method, path, body) {
    if (!this.session) await this.login();
    try {
      return await this.raw(lane, method, path, body);
    } catch (e) {
      if (!e.tokenExpired) throw e;
      this.log('AngelOne session expired, logging in again');
      this.session = null;
      await this.login();
      return this.raw(lane, method, path, body);
    }
  }

  /** Today's positions, including ones closed today (netqty 0, with their realised P&L). */
  async positions() {
    const d = await this.call('positions', 'GET', '/rest/secure/angelbroking/order/v1/getPosition');
    return Array.isArray(d) ? d : [];
  }

  /** Live prices for up to 50 instruments per call: legs = [{exchange, token}] -> Map("EXCH:token" -> ltp). */
  async ltp(legs) {
    const out = new Map();
    for (let i = 0; i < legs.length; i += 50) {
      const chunk = legs.slice(i, i + 50);
      const exchangeTokens = {};
      for (const l of chunk) (exchangeTokens[l.exchange] ||= []).push(String(l.token));
      const d = await this.call('quote', 'POST', '/rest/secure/angelbroking/market/v1/quote/', { mode: 'LTP', exchangeTokens });
      for (const f of d?.fetched || []) out.set(`${f.exchange}:${f.symbolToken}`, Number(f.ltp));
    }
    return out;
  }
}

/** AngelOne position row -> the shape the engine uses. MTM now = AngelOne's P&L + qty x (price now - AngelOne's price). */
export function normalisePosition(p) {
  const num = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v));
  return {
    key: `${p.exchange}:${p.symboltoken}`,
    exchange: p.exchange,
    token: String(p.symboltoken),
    symbol: p.tradingsymbol,
    product: p.producttype,
    netqty: num(p.netqty),
    pnl: num(p.pnl),
    ltp: num(p.ltp),
    buyavg: num(p.buyavgprice),
    sellavg: num(p.sellavgprice),
    // Entry price: the average of the side that is open (sold for a short leg, bought for a long leg).
    entry: (() => {
      const q = num(p.netqty), side = q < 0 ? num(p.sellavgprice) : q > 0 ? num(p.buyavgprice) : 0;
      return side || num(p.avgnetprice) || num(p.netprice) || null;
    })(),
    underlying: underlyingName(p),
  };
}

/** AngelOne holding row -> the same shape as a position. Key is prefixed HOLD: so it never clashes with an intraday position. */
export function normaliseHolding(h) {
  const num = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v));
  const qty = num(h.quantity) + num(h.t1quantity);
  const avg = num(h.averageprice), ltp = num(h.ltp);
  return {
    key: `HOLD:${h.exchange}:${h.symboltoken}`,
    px: `${h.exchange}:${h.symboltoken}`,
    exchange: h.exchange,
    token: String(h.symboltoken),
    symbol: h.tradingsymbol,
    product: 'DELIVERY',
    netqty: qty,
    pnl: (ltp - avg) * qty,
    ltp,
    entry: avg || null,
    underlying: String(h.tradingsymbol || '').replace(/-EQ$/, ''),
    holding: true,
  };
}

/** The underlying's name for a derivative: AngelOne's symbolname, else the letters before the expiry in the trading symbol. */
export function underlyingName(p) {
  const sym = String(p.tradingsymbol || '');
  const m = /^([A-Z&-]+?)\d{2}([A-Z]{3})(\d{2})/.exec(sym);
  const base = p.symbolname ? String(p.symbolname).toUpperCase() : m ? m[1] : null;
  if (!base) return null;
  // Commodity (MCX/NCDEX) options: the underlying is that month's future, shown as e.g. "CRUDEOIL DEC26 FUT".
  if (['MCX', 'NCDEX'].includes(String(p.exchange).toUpperCase()) && !sym.endsWith('FUT')) {
    const exp = /(\d{2})([A-Z]{3})(\d{2,4})/.exec(String(p.expirydate || '').toUpperCase());
    const mon = exp ? exp[2] + exp[3].slice(-2) : m ? m[2] + m[3] : '';
    return mon ? `${base} ${mon} FUT` : base;
  }
  return base;
}

/** AngelOne's tokens for index spot prices. Stocks are looked up once by name (searchScrip) and remembered. */
export const INDEX_SPOT = {
  NIFTY: { exchange: 'NSE', token: '99926000' },
  BANKNIFTY: { exchange: 'NSE', token: '99926009' },
  FINNIFTY: { exchange: 'NSE', token: '99926037' },
  MIDCPNIFTY: { exchange: 'NSE', token: '99926074' },
  SENSEX: { exchange: 'BSE', token: '99919000' },
  BANKEX: { exchange: 'BSE', token: '99919012' },
};
