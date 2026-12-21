// End-to-end for Zerodha: the real server, a THROWAWAY local PostgreSQL, and a fake Kite Connect that behaves like
// the real one (login redirect, checksum-checked token swap, positions, holdings, quotes, expired sessions).
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/profittrail_test node test/zerodha.e2e.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { totp } from '../lib/totp.js';
import { parseKiteSymbol, kitePositionRow } from '../lib/zerodha.js';
import { normalisePosition } from '../lib/angel.js';

const DB = process.env.TEST_DATABASE_URL;
if (!DB || /render\.com/.test(DB)) { console.error('Set TEST_DATABASE_URL to a local throwaway database.'); process.exit(2); }
const db = new pg.Pool({ connectionString: DB });
await db.query('DROP TABLE IF EXISTS pt_alerts, pt_spreads, pt_settings, pt_sessions, pt_users CASCADE');

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };

// ---- unit: symbols and row shapes
check('monthly option symbol', JSON.stringify(parseKiteSymbol('NIFTY25DEC24000CE')) === JSON.stringify({ base: 'NIFTY', yy: '25', mon: 'DEC' }));
check('weekly option symbol', parseKiteSymbol('NIFTY2512324000PE').base === 'NIFTY');
check('index with digits in its name', parseKiteSymbol('NIFTYNXT5025DEC70000CE').base === 'NIFTYNXT50');
check('commodity future symbol', parseKiteSymbol('CRUDEOIL25DECFUT').base === 'CRUDEOIL');
const mcx = normalisePosition(kitePositionRow({ tradingsymbol: 'CRUDEOIL25DEC5000CE', exchange: 'MCX', product: 'NRML', quantity: -100, pnl: 1200, last_price: 88, buy_price: 0, sell_price: 100, average_price: 100 }));
check('commodity option -> its same-month future, entry = sell price', mcx.underlying === 'CRUDEOIL DEC25 FUT' && mcx.entry === 100 && mcx.key === 'MCX:CRUDEOIL25DEC5000CE');

// ---- fake Kite Connect
const KEY = 'kitekey123', SECRET = 'kitesecret456', ACCESS = 'access-token-xyz';
const kite = { calls: [], expired: false, noQuotes: false, price: { 'NFO:NIFTY25DEC24000CE': 150, 'NFO:NIFTY25DEC24300CE': 80, 'NSE:RELIANCE': 1300 } };
const PORT = 4612, KPORT = 4791, BASE = `http://127.0.0.1:${PORT}`, KBASE = `http://127.0.0.1:${KPORT}`;
const fake = createServer(async (req, res) => {
  const u = new URL(req.url, KBASE); kite.calls.push(u.pathname);
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/connect/login') { // Zerodha's login page: send the user straight back, with the redirect params
    const extra = new URLSearchParams(u.searchParams.get('redirect_params') || '');
    res.writeHead(302, { Location: `${BASE}/zerodha/callback?request_token=req-tok-1&action=login&status=success&${extra}` }); return res.end();
  }
  if (u.pathname === '/session/token') {
    let body = ''; for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const good = createHash('sha256').update(KEY + 'req-tok-1' + SECRET).digest('hex');
    if (f.get('checksum') !== good) return json(403, { status: 'error', message: 'Invalid checksum', error_type: 'TokenException' });
    return json(200, { status: 'success', data: { access_token: ACCESS, user_id: 'AB1234', user_shortname: 'Kaka' } });
  }
  if (req.headers.authorization !== `token ${KEY}:${ACCESS}` || kite.expired) return json(403, { status: 'error', message: 'Incorrect `api_key` or `access_token`.', error_type: 'TokenException' });
  const tick = () => { for (const k of Object.keys(kite.price)) kite.price[k] = +(kite.price[k] * (1 + (Math.random() - 0.5) * 0.002)).toFixed(2); };
  if (u.pathname === '/user/profile') return json(200, { status: 'success', data: { user_id: 'AB1234' } });
  if (u.pathname === '/portfolio/positions') {
    tick();
    const leg = (sym, qty, avg) => ({ tradingsymbol: sym, exchange: 'NFO', product: 'NRML', quantity: qty, average_price: avg, last_price: kite.price['NFO:' + sym], pnl: (kite.price['NFO:' + sym] - avg) * qty, buy_price: qty > 0 ? avg : 0, sell_price: qty < 0 ? avg : 0 });
    return json(200, { status: 'success', data: { net: [leg('NIFTY25DEC24000CE', -75, 180), leg('NIFTY25DEC24300CE', 75, 95)], day: [] } });
  }
  if (u.pathname === '/portfolio/holdings') return json(200, { status: 'success', data: [{ tradingsymbol: 'RELIANCE', exchange: 'NSE', quantity: 10, t1_quantity: 0, average_price: 1200, last_price: kite.price['NSE:RELIANCE'], pnl: 1000 }] });
  if (u.pathname.startsWith('/quote/')) {
    if (kite.noQuotes) return json(403, { status: 'error', message: 'Insufficient permission for that call.', error_type: 'PermissionException' });
    tick();
    const out = {};
    for (const i of u.searchParams.getAll('i')) {
      const p = kite.price[i] ?? (i === 'NSE:NIFTY 50' ? 24100 : null);
      if (p != null) out[i] = u.pathname.endsWith('ohlc') ? { last_price: p, ohlc: { close: p - 50 } } : { last_price: p };
    }
    return json(200, { status: 'success', data: out });
  }
  json(404, { status: 'error', message: 'not found' });
}).listen(KPORT);

const env = { ...process.env, PORT: String(PORT), DATABASE_URL: DB, PT_SECRET_KEY: 'k'.repeat(40), PT_SETUP_CODE: 'open-sesame-1',
  PT_KITE_API: KBASE, PT_KITE_LOGIN: `${KBASE}/connect/login`, PT_TEST_MARKET: 'open' };
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; }); srv.stderr.on('data', (d) => { out += d; });
for (let i = 0; i < 80 && !out.includes('Profit Trail running'); i++) await new Promise((r) => setTimeout(r, 250));

let cookie = '';
const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => api('GET', '/api/state').then((r) => r.data);

try {
  await api('POST', '/api/auth/setup', { username: 'kaka', password: 'kaka-password-1', code: 'open-sesame-1' });
  const s2 = await api('POST', '/api/2fa/start', {});
  await api('POST', '/api/2fa/confirm', { code: totp(String(s2.data.secret).replace(/\s/g, '')) });

  check('connect refused before the keys are saved', (await api('POST', '/api/zerodha/connect', {})).status === 400);
  check('keys saved and live Zerodha mode chosen', (await api('POST', '/api/config', { zerodha: { apiKey: KEY, apiSecret: SECRET }, mode: 'live', broker: 'zerodha' })).status === 200);
  const raw = (await db.query('SELECT broker, secrets FROM pt_settings')).rows[0];
  check('broker stored, key and secret encrypted', raw.broker === 'zerodha' && !JSON.stringify(raw.secrets).includes(SECRET) && !JSON.stringify(raw.secrets).includes(KEY));
  let st = await state();
  check('dashboard shows Zerodha, keys saved, not connected', st.brokerName === 'Zerodha' && st.settings.zerodha.apiKey === true && st.settings.zerodha.connected === false && !JSON.stringify(st).includes(SECRET));
  await wait(2500); st = await state();
  check('without today\'s login: a clear problem, one reminder alert', /Connect Zerodha/.test(st.error || '') && st.alerts.filter((a) => /Connect Zerodha/.test(a.text)).length === 1);
  await wait(3000); st = await state();
  check('reminder is not repeated every cycle', st.alerts.filter((a) => /Connect Zerodha/.test(a.text)).length === 1);

  // the Connect button -> Zerodha login -> callback
  const c = await api('POST', '/api/zerodha/connect', {});
  check('connect gives a Zerodha login link with our api key and a one-time key', c.status === 200 && c.data.url.includes(`api_key=${KEY}`) && /redirect_params=s%3D[0-9a-f]{36}/.test(c.data.url));
  const step1 = await fetch(c.data.url, { redirect: 'manual' });
  const back = step1.headers.get('location');
  const cb = await fetch(back, { redirect: 'manual' }); // no cookie: Zerodha's redirect does not carry it
  const cbText = await cb.text();
  check('callback swaps the token (checksum ok) and says connected', cb.status === 200 && cbText.includes('Zerodha connected') && cbText.includes('AB1234'));
  check('the same login link cannot be used twice', (await fetch(back, { redirect: 'manual' })).status === 400);
  check('a made-up link is refused', (await fetch(`${BASE}/zerodha/callback?request_token=x&status=success&s=deadbeef`)).status === 400);
  const raw2 = (await db.query('SELECT secrets FROM pt_settings')).rows[0];
  check('access token is stored encrypted', !JSON.stringify(raw2.secrets).includes(ACCESS));

  await wait(6000); st = await state();
  check('connected: positions loaded with entry prices', st.session === true && st.settings.zerodha.connected && st.positions.length === 2 && st.positions[0].entry === 180, `positions=${st.positions.length} err=${st.error}`);
  check('holdings loaded', st.holdings.length === 1 && st.holdings[0].symbol === 'RELIANCE');
  check('live prices and NIFTY spot with today\'s change', st.lastPriceAt > 0 && st.positions[0].spot?.ltp === 24100 && st.positions[0].spot.change === 50, JSON.stringify(st.positions[0].spot));
  check('problem cleared after connecting', !st.error);

  // track the spread and let the engine run on Zerodha prices
  const keys = st.positions.map((p) => p.key);
  const made = await api('POST', '/api/spreads', { name: 'NIFTY call spread', legs: keys, settings: { trail: { enabled: true, startAt: -1e9, dropPct: 30 } } });
  check('spread tracked from Zerodha legs', made.status === 201 && made.data.legs.length === 2);
  await wait(5000); st = await state();
  const sp = st.spreads[0];
  check('spread MTM follows Zerodha prices', Number.isFinite(sp.live?.mtm) && sp.live.missing.length === 0 && sp.hist.length > 0, `mtm=${sp.live?.mtm}`);

  // app without the live-quote add-on: falls back to prices from positions
  kite.noQuotes = true;
  await wait(6000); st = await state();
  check('no quote access: keeps working from positions, and says so', !st.error && st.settings.zerodha.noQuotes === true && Date.now() - st.lastPriceAt < 5000, `err=${st.error}`);

  // next morning: Zerodha ends the session
  kite.expired = true;
  await wait(5000); st = await state();
  check('session ended by Zerodha: back to "Connect Zerodha", one alert', st.settings.zerodha.connected === false && /Connect Zerodha/.test(st.error || '') && st.alerts.filter((a) => /Connect Zerodha/.test(a.text)).length === 2, `err=${st.error}`);

  // switching back to AngelOne / demo still works
  check('switch to demo', (await api('POST', '/api/config', { mode: 'demo' })).status === 200 && (await state()).mode === 'demo');
  check('switch to AngelOne live keeps broker choice', (await api('POST', '/api/config', { mode: 'live', broker: 'angel' })).status === 200 && (await state()).brokerName === 'AngelOne');
} catch (e) { check('test ran without crashing', false, e.stack); }

srv.kill(); fake.close(); await db.end();
if (fails) console.log('\n--- server output ---\n' + out.split('\n').slice(-40).join('\n'));
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
