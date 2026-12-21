// ProfitTrail: alerts-only MTM trailing for option spreads, for many users (AngelOne first).
// Needs PostgreSQL (DATABASE_URL) and PT_SECRET_KEY. Run:  node server.js  then open http://localhost:4600
// Nothing here places orders. Each user's engine watches their positions, applies their rules and sends their alerts.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from './lib/db.js';
import * as auth from './lib/auth.js';
import { Runtimes } from './lib/runtime.js';
import { sendTelegram } from './lib/telegram.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4600);
const HOST = process.env.HOST || '127.0.0.1';          // only this computer can open the dashboard (set 0.0.0.0 on a server)
const TRUST_PROXY = process.env.PT_TRUST_PROXY === '1'; // behind Render / Nginx: read the visitor's IP from X-Forwarded-For
const SECURE_COOKIE = process.env.PT_SECURE_COOKIE === '1'; // set behind HTTPS so the session cookie only travels over HTTPS

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set. See README: ProfitTrail needs PostgreSQL.'); process.exit(1); }
if (!process.env.PT_SECRET_KEY) console.warn('PT_SECRET_KEY is not set: users will not be able to save broker or Telegram details.');

const runtimes = new Runtimes();
const file = (name) => readFileSync(join(HERE, 'public', name));
// "Connect Zerodha" hands out a one-time key; Zerodha sends it back to /zerodha/callback so we know whose login it is.
// (The sign-in cookie is SameSite=Strict, so it does not travel with Zerodha's redirect.)
const kiteStates = new Map(); // key -> { userId, username, exp }
const page = (title, text, ok) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>${ok ? '<meta http-equiv="refresh" content="2;url=/#settings">' : ''}
<style>body{font:16px/1.5 system-ui,sans-serif;background:#0f1115;color:#e8eaf0;display:grid;place-items:center;min-height:100vh;margin:0}
div{max-width:440px;padding:32px;border:1px solid #2a2f3a;border-radius:14px;background:#161a22}h1{font-size:20px;margin:0 0 8px}a{color:#7aa7ff}</style></head>
<body><div><h1>${title}</h1><p>${text}</p><p><a href="/#settings">Back to Profit Trail</a></p></div></body></html>`;

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e5) throw new Error('Request too big'); }
  return s ? JSON.parse(s) : {};
}

const server = createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const fwd = TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const ip = fwd || req.socket.remoteAddress || '';
  const html = (name) => send(200, file(name), 'text/html; charset=utf-8');
  try {
    // ---- open routes
    if (req.method === 'GET' && path === '/healthz') return send(200, { ok: true });
    if (req.method === 'GET' && (path === '/demo' || path === '/demo/')) return html('demo.html');
    if (req.method === 'GET' && path === '/login') return html('login.html');
    if (req.method === 'GET' && path === '/api/auth/status') return send(200, { setUp: await auth.isSetUp(), needsCode: auth.needsSetupCode() });
    if (req.method === 'GET' && path === '/zerodha/callback') {
      const key = url.searchParams.get('s') || '', st = kiteStates.get(key);
      kiteStates.delete(key);
      const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const out = (code, title, text, ok) => send(code, page(title, esc(text), ok), 'text/html; charset=utf-8');
      if (!st || st.exp < Date.now()) return out(400, 'Link expired', 'This Zerodha login link has expired or was already used. Go back to Profit Trail and press Connect Zerodha again.');
      const token = url.searchParams.get('request_token');
      if (url.searchParams.get('status') !== 'success' || !token) return out(400, 'Zerodha login not finished', 'Zerodha did not complete the login. Please press Connect Zerodha again.');
      try {
        const rt = await runtimes.get(st.userId, st.username);
        const s = await rt.connectKite(token);
        return out(200, 'Zerodha connected', `Logged in as ${s.user || 'your account'} for today. Taking you back to Profit Trail…`, true);
      } catch (e) { return out(400, 'Could not connect Zerodha', e.message); }
    }
    if (req.method !== 'GET' && req.headers['content-type'] !== 'application/json') return send(415, { error: 'JSON only' });
    if (req.method === 'POST' && ['/api/auth/login', '/api/auth/setup', '/api/auth/code'].includes(path)) {
      const b = await body(req);
      try {
        const r = path.endsWith('setup') ? { session: await auth.setUp(b.username, b.password, b.code) }
          : path.endsWith('code') ? await auth.loginCode(ip, b.pending, b.code)
            : await auth.login(ip, b.username, b.password);
        if (r.pending) return send(200, { needCode: true, pending: r.pending }); // Google Authenticator step next
        res.setHeader('Set-Cookie', auth.cookie(r.session, SECURE_COOKIE));
        return send(200, { ok: true });
      } catch (e) { return send(400, { error: e.message }); }
    }

    // ---- signed-in routes
    const session = await auth.sessionFrom(req);
    if (!session) {
      if (req.method === 'GET' && !path.startsWith('/api/')) { res.writeHead(302, { Location: '/login' }); return res.end(); }
      return send(401, { error: 'Please sign in again' });
    }
    const me = session.user;
    if (req.method === 'POST' && path === '/api/auth/logout') {
      await auth.logout(session.token);
      res.setHeader('Set-Cookie', auth.cookie('', SECURE_COOKIE));
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/auth/password') {
      const b = await body(req);
      try { await auth.changePassword(me.id, b.current, b.next, session.token); return send(200, { ok: true }); } catch (e) { return send(400, { error: e.message }); }
    }
    // Google Authenticator setup / switch off (works before it is set up, so admins can complete it)
    if (req.method === 'POST' && path === '/api/2fa/start') return send(200, await auth.start2fa(me.id, me.username));
    if (req.method === 'POST' && path === '/api/2fa/confirm') {
      const b = await body(req);
      try { return send(200, { backup: await auth.confirm2fa(me.id, b.code) }); } catch (e) { return send(400, { error: e.message }); }
    }
    if (req.method === 'POST' && path === '/api/2fa/disable') {
      const b = await body(req);
      try { await auth.disable2fa(me.id, me.role, b.password, b.code); return send(200, { ok: true }); } catch (e) { return send(400, { error: e.message }); }
    }
    if (req.method === 'GET' && path === '/') return html('index.html');
    const rt = await runtimes.get(me.id, me.username);
    if (req.method === 'GET' && path === '/api/state') return send(200, { ...rt.view(me), backupLeft: me.twoFactor ? await auth.backupLeft(me.id) : null });
    // A user with a temporary password must choose their own before anything else; an admin must set up Google Authenticator.
    if (me.mustChange) return send(403, { error: 'Choose your own password first' });
    if (me.needs2fa) return send(403, { error: 'Set up Google Authenticator first' });

    if (req.method === 'POST' && path === '/api/config') {
      try { await rt.saveConfig(await body(req)); return send(200, { ok: true }); } catch (e) { return send(400, { error: e.message }); }
    }
    if (req.method === 'POST' && path === '/api/zerodha/connect') {
      if (!rt.kite.configured()) return send(400, { error: 'Save the Zerodha API key and secret first.' });
      for (const [k, v] of kiteStates) if (v.exp < Date.now()) kiteStates.delete(k);
      const key = randomBytes(18).toString('hex');
      kiteStates.set(key, { userId: me.id, username: me.username, exp: Date.now() + 10 * 60000 });
      return send(200, { url: rt.kite.loginUrl(key) });
    }
    if (req.method === 'POST' && path === '/api/login') {
      if ((await body(req)).broker === 'zerodha') {
        try { const p = await rt.kite.profile(); return send(200, { ok: true, user: p?.user_id }); } catch (e) { return send(400, { error: e.message }); }
      }
      rt.angel.resetLoginGuard();
      try { await rt.angel.login(); rt.status.error = null; return send(200, { ok: true }); } catch (e) { rt.status.error = e.message; return send(400, { error: e.message }); }
    }
    if (req.method === 'POST' && path === '/api/telegram/test') {
      const ok = await sendTelegram(rt.cfg.telegram, 'Profit Trail: test message. Alerts will arrive here.', rt.log);
      return send(ok ? 200 : 400, ok ? { ok } : { error: 'Telegram did not accept it. Check the bot token and chat ID, and that you pressed Start in the bot.' });
    }
    if (req.method === 'POST' && path === '/api/spreads') {
      try { const items = await rt.createItems(await body(req)); return send(201, { items, ...items[0] }); } catch (e) { return send(400, { error: e.message }); }
    }
    if (req.method === 'PUT' && path === '/api/spreads/order') {
      const b = await body(req);
      await rt.reorder(Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string').slice(0, 500) : []);
      return send(200, { ok: true });
    }
    const m = path.match(/^\/api\/spreads\/([0-9a-f-]{36})(?:\/(rearm|resetpeak|close))?$/);
    if (m) {
      // Nothing is deleted: "close" moves an item to History with its peak, exit P&L, dates, rules and journal.
      const action = req.method === 'PUT' && !m[2] ? 'update' : req.method === 'POST' && m[2] ? m[2] : null;
      if (!action) return send(405, { error: 'Not allowed' });
      const ok = await rt.changeSpread(m[1], action, action === 'update' ? await body(req) : {});
      return ok ? send(200, { ok: true }) : send(404, { error: 'Not found' });
    }

    // ---- admin: manage users
    if (path.startsWith('/api/users')) {
      if (me.role !== 'admin') return send(403, { error: 'Admins only' });
      if (req.method === 'GET' && path === '/api/users') return send(200, { users: await auth.listUsers() });
      if (req.method === 'POST' && path === '/api/users') {
        const b = await body(req);
        try { const id = await auth.createUser(b.username, b.password, b.role); return send(201, { id }); } catch (e) { return send(400, { error: e.message }); }
      }
      const u = path.match(/^\/api\/users\/(\d+)$/);
      if (u) {
        const id = Number(u[1]);
        try {
          if (req.method === 'PUT') {
            const b = await body(req);
            await auth.updateUser(me.id, id, { active: b.active, role: b.role, resetPassword: b.resetPassword, reset2fa: b.reset2fa });
            if (b.active === false) runtimes.drop(id);
          } else if (req.method === 'DELETE') { await auth.deleteUser(me.id, id); runtimes.drop(id); }
          else return send(405, { error: 'Not allowed' });
          return send(200, { ok: true });
        } catch (e) { return send(400, { error: e.message }); }
      }
    }
    return send(404, { error: 'Not found' });
  } catch (e) {
    console.error('[http]', e);
    return send(500, { error: 'Something went wrong. Please try again.' });
  }
});

await migrate();
const n = await runtimes.start();
setInterval(() => auth.purgeSessions().catch(() => {}), 3600 * 1000).unref?.();
server.listen(PORT, HOST, () => console.log(`Profit Trail running: open http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}  (${n} user engine(s) started)`));
