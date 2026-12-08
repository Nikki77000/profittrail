// Profit Trail: alerts-only MTM trailing for option spreads (AngelOne first).
// Run:  node server.js   then open http://localhost:4600
// Nothing here places orders. It watches positions, applies the trail rules and sends Telegram alerts.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AngelOne, normalisePosition } from './lib/angel.js';
import { DemoBroker } from './lib/demo.js';
import { sendTelegram } from './lib/telegram.js';
import { load, save } from './lib/store.js';
import * as auth from './lib/auth.js';
import { DEFAULT_SETTINGS, evaluate, freshState, levels, marketOpen, spreadMtm } from './lib/engine.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4600);
const HOST = process.env.HOST || '127.0.0.1';          // only this computer can open the dashboard (set 0.0.0.0 on a server)
const TRUST_PROXY = process.env.PT_TRUST_PROXY === '1'; // behind Render / Nginx: read the visitor's IP from X-Forwarded-For
// The dashboard always needs a login (lib/auth.js). Put it behind HTTPS (e.g. Caddy or Nginx) before opening it to the internet,
// and set PT_SECURE_COOKIE=1 there so the session cookie is only ever sent over HTTPS.
const SECURE_COOKIE = process.env.PT_SECURE_COOKIE === '1';

const config = load('config.json', {
  mode: 'demo', angel: {}, telegram: {}, positionsEverySec: 15, pricesEverySec: 2, alertOutsideMarket: false,
});
const book = load('spreads.json', { spreads: [] });
let alerts = load('alerts.json', []);

const status = { error: null, lastPositionsAt: 0, lastPriceAt: 0, staleAlerted: false, lastProblemSent: '' };
let positions = new Map(); // key -> normalised position
let live = new Map();      // key -> live price
const logLines = [];
const log = (m) => { const line = `${new Date().toLocaleTimeString('en-IN', { hour12: false })}  ${m}`; console.log(line); logLines.push(line); if (logLines.length > 200) logLines.shift(); };

const angel = new AngelOne(config.angel, log);
const demo = new DemoBroker();
const broker = () => (config.mode === 'live' ? angel : demo);

function addAlert(type, spread, text) {
  const a = { t: Date.now(), type, spread, text, sent: null };
  alerts.unshift(a);
  alerts = alerts.slice(0, 500);
  save('alerts.json', alerts);
  const prefix = config.mode === 'demo' ? '[DEMO] ' : '';
  sendTelegram(config.telegram, prefix + text, log).then((ok) => { a.sent = ok; save('alerts.json', alerts); });
  log(`ALERT ${type}: ${text}`);
}

function problem(text) {
  status.error = text;
  if (status.lastProblemSent !== text && config.mode === 'live') {
    status.lastProblemSent = text;
    addAlert('PROBLEM', '', `Profit Trail problem: ${text}`);
  }
}

/* ------------------------------------------------------------------ the loop */
async function cycle() {
  const b = broker();
  const now = Date.now();
  const isLive = config.mode === 'live';
  const open = marketOpen(now);
  try {
    if (isLive && !angel.ready()) { status.error = 'Fill in the AngelOne details (Settings) to go live.'; return; }

    if (!positions.size || now - status.lastPositionsAt >= config.positionsEverySec * 1000) {
      const rows = await b.positions();
      positions = new Map(rows.map(normalisePosition).map((p) => [p.key, p]));
      status.lastPositionsAt = Date.now();
    }

    // Live prices for every open position plus every leg of an active spread, in one call (up to 50 per call).
    const want = new Map();
    for (const p of positions.values()) if (p.netqty !== 0) want.set(p.key, { exchange: p.exchange, token: p.token });
    for (const s of book.spreads) if (s.enabled) for (const l of s.legs) want.set(l.key, { exchange: l.exchange, token: l.token });
    if (want.size) {
      live = await b.ltp([...want.values()]);
      status.lastPriceAt = Date.now();
      status.staleAlerted = false;
    }

    let changed = false;
    for (const s of book.spreads) {
      const { mtm, missing } = spreadMtm(s.legs.map((l) => l.key), positions, live);
      s.live = { mtm, missing, at: Date.now() };
      if (!s.enabled || missing.length === s.legs.length) continue;
      // In live mode the rules only run in market hours, so after-hours prices never move the saved peak.
      if (isLive && !open) continue;
      const r = evaluate(s, mtm);
      if (r.state.peak !== s.state.peak || r.events.length) changed = true;
      s.state = r.state;
      for (const e of r.events) {
        if (isLive && !open && !config.alertOutsideMarket) continue;
        addAlert(e.type, s.name, e.text);
      }
    }
    if (changed) save('spreads.json', strip(book));
    status.error = null;
    status.lastProblemSent = '';
  } catch (e) {
    problem(e.message);
  } finally {
    // Prices older than 60 s during market hours: warn once, so a silent feed never looks like a quiet market.
    if (isLive && open && status.lastPriceAt && Date.now() - status.lastPriceAt > 60000 && !status.staleAlerted) {
      status.staleAlerted = true;
      addAlert('STALE', '', 'Profit Trail: no fresh prices for over 60 seconds. Alerts may be late. Check the dashboard.');
    }
    setTimeout(cycle, Math.max(1, config.pricesEverySec) * 1000);
  }
}

const strip = (b) => ({ spreads: b.spreads.map(({ live: _l, ...s }) => s) });

/* ------------------------------------------------------------------ web */
const page = () => readFileSync(join(HERE, 'public', 'index.html'));

function viewState() {
  const masked = (o, keys) => Object.fromEntries(keys.map((k) => [k, Boolean(o?.[k])]));
  return {
    mode: config.mode,
    marketOpen: marketOpen(),
    error: status.error,
    lastPositionsAt: status.lastPositionsAt,
    lastPriceAt: status.lastPriceAt,
    session: config.mode === 'live' ? Boolean(angel.session) : true,
    settings: {
      angel: masked(config.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']),
      telegram: masked(config.telegram, ['token', 'chatId']),
      positionsEverySec: config.positionsEverySec,
      pricesEverySec: config.pricesEverySec,
      alertOutsideMarket: config.alertOutsideMarket,
    },
    positions: [...positions.values()].map((p) => {
      const l = live.get(p.key);
      return { ...p, live: l ?? p.ltp, mtm: p.pnl + (Number.isFinite(l) && l > 0 ? p.netqty * (l - p.ltp) : 0) };
    }),
    spreads: book.spreads.map((s) => ({ ...s, levels: levels(s.settings, s.state.peak) })),
    alerts: alerts.slice(0, 100),
    log: logLines.slice(-40),
  };
}

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
function cleanSettings(x = {}, base = DEFAULT_SETTINGS) {
  const b = structuredClone(base);
  const on = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    trail: { enabled: on(x.trail?.enabled, b.trail.enabled), startAt: num(x.trail?.startAt, b.trail.startAt), dropPct: Math.min(99, Math.max(1, num(x.trail?.dropPct, b.trail.dropPct))) },
    stopLoss: { enabled: on(x.stopLoss?.enabled, b.stopLoss.enabled), amount: Math.abs(num(x.stopLoss?.amount, b.stopLoss.amount)) },
    tsl: { enabled: on(x.tsl?.enabled, b.tsl.enabled), activateAt: num(x.tsl?.activateAt, b.tsl.activateAt), lockAt: num(x.tsl?.lockAt, b.tsl.lockAt), stepProfit: Math.max(0, num(x.tsl?.stepProfit, b.tsl.stepProfit)), stepRaise: Math.max(0, num(x.tsl?.stepRaise, b.tsl.stepRaise)) },
    target: { enabled: on(x.target?.enabled, b.target.enabled), amount: num(x.target?.amount, b.target.amount) },
  };
}

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e5) throw new Error('too big'); }
  return s ? JSON.parse(s) : {};
}


const server = createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const fwd = TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const ip = fwd || req.socket.remoteAddress || '';
  try {
    // ---- sign-in routes (open without a session)
    if (req.method === 'GET' && path === '/healthz') return send(200, { ok: true });
    // Public preview with simulated prices (no broker, no login of its own beyond demo/demo).
    if (req.method === 'GET' && (path === '/demo' || path === '/demo/')) return send(200, readFileSync(join(HERE, 'public', 'demo.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && path === '/login') return send(200, readFileSync(join(HERE, 'public', 'login.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && path === '/api/auth/status') return send(200, { setUp: auth.isSetUp(), needsCode: auth.needsSetupCode() });
    if (req.method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/setup')) {
      if (req.headers['content-type'] !== 'application/json') return send(415, { error: 'JSON only' });
      const b = await body(req);
      try {
        const token = path.endsWith('setup') ? auth.setUp(b.username, b.password, b.code) : auth.login(ip, b.username, b.password);
        res.setHeader('Set-Cookie', auth.cookie(token, SECURE_COOKIE));
        log(path.endsWith('setup') ? 'Dashboard login created' : 'Signed in');
        return send(200, { ok: true });
      } catch (e) { return send(400, { error: e.message }); }
    }
    // ---- everything else needs a valid session
    const session = auth.sessionFrom(req);
    if (!session) {
      if (req.method === 'GET' && !path.startsWith('/api/')) { res.writeHead(302, { Location: '/login' }); return res.end(); }
      return send(401, { error: 'Please sign in again' });
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      auth.logout(session.token);
      res.setHeader('Set-Cookie', auth.cookie('', SECURE_COOKIE));
      return send(200, { ok: true });
    }
    if (req.method === 'GET' && path === '/') return send(200, page(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && path === '/api/state') return send(200, viewState());
    if (req.method !== 'GET' && req.headers['content-type'] !== 'application/json') return send(415, { error: 'JSON only' });

    if (req.method === 'POST' && path === '/api/config') {
      const b = await body(req);
      const keep = (obj, src, keys) => { for (const k of keys) { const v = typeof src?.[k] === 'string' ? src[k].trim() : ''; if (v) obj[k] = v; } };
      config.angel ||= {}; config.telegram ||= {};
      keep(config.angel, b.angel, ['apiKey', 'clientCode', 'pin', 'totpSecret']);
      keep(config.telegram, b.telegram, ['token', 'chatId']);
      if (['demo', 'live'].includes(b.mode) && b.mode !== config.mode) { config.mode = b.mode; positions = new Map(); live = new Map(); status.error = null; }
      config.positionsEverySec = Math.min(120, Math.max(5, num(b.positionsEverySec, config.positionsEverySec)));
      config.pricesEverySec = Math.min(30, Math.max(1, num(b.pricesEverySec, config.pricesEverySec)));
      if (typeof b.alertOutsideMarket === 'boolean') config.alertOutsideMarket = b.alertOutsideMarket;
      angel.cfg = config.angel;
      angel.resetLoginGuard();
      save('config.json', config);
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/login') {
      angel.resetLoginGuard();
      try { await angel.login(); status.error = null; return send(200, { ok: true }); } catch (e) { status.error = e.message; return send(400, { error: e.message }); }
    }
    if (req.method === 'POST' && path === '/api/telegram/test') {
      const ok = await sendTelegram(config.telegram, 'Profit Trail: test message. Alerts will arrive here.', log);
      return send(ok ? 200 : 400, ok ? { ok } : { error: 'Telegram did not accept it. Check the bot token and chat ID, and that you pressed Start in the bot.' });
    }
    if (req.method === 'POST' && path === '/api/spreads') {
      const b = await body(req);
      const legs = (b.legs || []).map((k) => positions.get(k)).filter(Boolean).map((p) => ({ key: p.key, exchange: p.exchange, token: p.token, symbol: p.symbol }));
      if (!legs.length) return send(400, { error: 'Tick at least one position' });
      const s = { id: randomUUID(), name: String(b.name || legs.map((l) => l.symbol).join(' / ')).slice(0, 80), legs, settings: cleanSettings(b.settings), state: freshState(), enabled: true, mode: config.mode, createdAt: Date.now() };
      book.spreads.push(s);
      save('spreads.json', strip(book));
      return send(201, s);
    }
    const m = path.match(/^\/api\/spreads\/([\w-]+)(?:\/(rearm|resetpeak))?$/);
    if (m) {
      const s = book.spreads.find((x) => x.id === m[1]);
      if (!s) return send(404, { error: 'Not found' });
      if (req.method === 'DELETE' && !m[2]) book.spreads = book.spreads.filter((x) => x !== s);
      else if (req.method === 'PUT' && !m[2]) {
        const b = await body(req);
        if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 80);
        if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
        if (b.settings) s.settings = cleanSettings(b.settings, s.settings);
      } else if (req.method === 'POST' && m[2] === 'rearm') s.state = { ...s.state, triggered: null };
      else if (req.method === 'POST' && m[2] === 'resetpeak') s.state = freshState();
      else return send(405, { error: 'Not allowed' });
      save('spreads.json', strip(book));
      return send(200, { ok: true });
    }
    return send(404, { error: 'Not found' });
  } catch (e) {
    return send(500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  log(`Profit Trail running: open http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}  (mode: ${config.mode})`);
  cycle();
});
