// End-to-end: the real server against a THROWAWAY local PostgreSQL. Never point this at Render.
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/profittrail_test node test/server.e2e.mjs
import { spawn } from 'node:child_process';
import pg from 'pg';
import { totp } from '../lib/totp.js';

const DB = process.env.TEST_DATABASE_URL;
if (!DB || /render\.com/.test(DB)) { console.error('Set TEST_DATABASE_URL to a local throwaway database.'); process.exit(2); }
const db = new pg.Pool({ connectionString: DB });
await db.query('DROP TABLE IF EXISTS pt_alerts, pt_spreads, pt_settings, pt_sessions, pt_users CASCADE');

const PORT = 4610, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, PORT: String(PORT), DATABASE_URL: DB, PT_SECRET_KEY: 'k'.repeat(40), PT_SETUP_CODE: 'open-sesame-1', PT_TRUST_PROXY: '1' };
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; }); srv.stderr.on('data', (d) => { out += d; });
for (let i = 0; i < 80 && !out.includes('Profit Trail running'); i++) await new Promise((r) => setTimeout(r, 250));

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
function client(ip) {
  let cookie = '';
  return async (method, path, body) => {
    const r = await fetch(BASE + path, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
}

try {
  const admin = client('10.0.0.1'), user = client('10.0.0.2'), other = client('10.0.0.3');
  check('nobody yet: setup needed', (await admin('GET', '/api/auth/status')).data.setUp === false);
  check('setup without the code refused', (await admin('POST', '/api/auth/setup', { username: 'kaka', password: 'kaka-password-1' })).status === 400);
  check('admin created with the code', (await admin('POST', '/api/auth/setup', { username: 'kaka', password: 'kaka-password-1', code: 'open-sesame-1' })).status === 200);
  check('second setup refused', (await other('POST', '/api/auth/setup', { username: 'x', password: 'xxxxxxxxxxxx', code: 'open-sesame-1' })).status === 400);
  const st = await admin('GET', '/api/state');
  check('admin sees their state', st.status === 200 && st.data.me.role === 'admin' && st.data.mode === 'demo');

  // Google Authenticator: required for admins before anything else works
  check('admin must set up Google Authenticator first', st.data.me.needs2fa === true && (await admin('GET', '/api/users')).status === 403);
  const s2 = await admin('POST', '/api/2fa/start', {});
  const secret = String(s2.data.secret || '').replace(/\s/g, '');
  check('QR code and key are given', String(s2.data.svg).startsWith('<svg') && secret.length === 32);
  check('a wrong code does not turn it on', (await admin('POST', '/api/2fa/confirm', { code: '000000' })).status === 400);
  const setupCode = totp(secret);
  const conf = await admin('POST', '/api/2fa/confirm', { code: setupCode });
  check('the right code turns it on, with 8 backup codes', conf.status === 200 && conf.data.backup.length === 8);
  const backup = conf.data.backup || [];
  const stored = (await db.query("SELECT totp_secret, totp_backup FROM pt_users WHERE username = 'kaka'")).rows[0];
  check('secret is encrypted and backup codes are hashed in the database', !stored.totp_secret.includes(secret) && !JSON.stringify(stored.totp_backup).includes(backup[0].replace('-', '')));
  check('admin is unlocked', (await admin('GET', '/api/state')).data.me.needs2fa === false && (await admin('GET', '/api/users')).status === 200);

  check('admin adds a user', (await admin('POST', '/api/users', { username: 'client1', password: 'temporary-pass', role: 'user' })).status === 201);
  check('duplicate username refused', (await admin('POST', '/api/users', { username: 'Client1', password: 'temporary-pass' })).status === 400);
  check('user signs in with temp password', (await user('POST', '/api/auth/login', { username: 'client1', password: 'temporary-pass' })).status === 200);
  check('user must change password first', (await user('GET', '/api/state')).data.me.mustChange === true && (await user('POST', '/api/config', { mode: 'demo' })).status === 403);
  check('user cannot open admin pages', (await user('GET', '/api/users')).status === 403);
  check('user sets own password', (await user('POST', '/api/auth/password', { current: 'temporary-pass', next: 'client-own-pass' })).status === 200);
  check('user now unlocked', (await user('GET', '/api/state')).data.me.mustChange === false);

  // each user's broker details are stored encrypted, and spreads are private
  check('user saves Telegram details', (await user('POST', '/api/config', { telegram: { token: 'TELEGRAM-SECRET-TOKEN', chatId: '12345' } })).status === 200);
  const raw = (await db.query("SELECT secrets FROM pt_settings s JOIN pt_users u ON u.id = s.user_id WHERE u.username = 'client1'")).rows[0].secrets;
  check('secret is encrypted in the database', raw && !raw.includes('TELEGRAM-SECRET-TOKEN'));
  await new Promise((r) => setTimeout(r, 3500)); // let the demo engine load positions
  const pos = (await user('GET', '/api/state')).data.positions;
  const made = await user('POST', '/api/spreads', { name: 'Client spread', legs: pos.map((p) => p.key) });
  check('user creates a spread', made.status === 201, `${pos.length} legs`);
  check('admin does not see the user\'s spread', (await admin('GET', '/api/state')).data.spreads.length === 0);
  check('admin cannot change the user\'s spread', (await admin('POST', `/api/spreads/${made.data.id}/rearm`, {})).status === 404);
  check('spread stored in the database', (await db.query('SELECT count(*)::int AS n FROM pt_spreads')).rows[0].n === 1);

  // single leg, holdings, order, close -> History (nothing deleted), journal on a closed trade
  const single = await user('POST', '/api/spreads', { legs: [pos[0].key] });
  check('one leg is tracked as a single position', single.status === 201 && single.data.kind === 'single');
  const st2 = (await user('GET', '/api/state')).data;
  check('holdings are listed', st2.holdings.length === 2, `${st2.holdings.length} holdings`);
  const hold = await user('POST', '/api/spreads', { legs: st2.holdings.map((h) => h.key) });
  check('each ticked holding is tracked on its own', hold.status === 201 && hold.data.items.length === 2 && hold.data.items.every((i) => i.kind === 'holding'));
  check('holdings and F&O cannot be mixed', (await user('POST', '/api/spreads', { legs: [pos[1].key, st2.holdings[0].key] })).status === 400);
  const ids = (await user('GET', '/api/state')).data.spreads.map((s) => s.id).reverse();
  await user('PUT', '/api/spreads/order', { ids });
  check('cards can be reordered', JSON.stringify((await user('GET', '/api/state')).data.spreads.map((s) => s.id)) === JSON.stringify(ids));
  await user('PUT', `/api/spreads/${made.data.id}`, { journal: { why: 'Range view', setup: 'Iron condor', risk: true, process: false } });
  await new Promise((r) => setTimeout(r, 2500)); // let the engine tick once
  check('closing a trade moves it to History', (await user('POST', `/api/spreads/${made.data.id}/close`, {})).status === 200);
  const st3 = (await user('GET', '/api/state')).data;
  const hist = st3.closed.find((c) => c.id === made.data.id);
  check('History keeps peak, peak time, exit P&L, dates and journal', hist && hist.peakAt && hist.createdAt && hist.closedAt && 'exitMtm' in hist && hist.journal.why === 'Range view' && !st3.spreads.some((s) => s.id === made.data.id));
  check('journal can still be written after closing', (await user('PUT', `/api/spreads/${made.data.id}`, { journal: { notes: 'Exited late' } })).status === 200
    && (await user('GET', '/api/state')).data.closed.find((c) => c.id === made.data.id).journal.notes === 'Exited late');
  check('closed trade is kept in the database', (await db.query('SELECT count(*)::int AS n FROM pt_spreads WHERE closed_at IS NOT NULL')).rows[0].n === 1);
  check('there is no delete', (await user('DELETE', `/api/spreads/${made.data.id}`, {})).status === 405);

  // admin controls
  const users = (await admin('GET', '/api/users')).data.users;
  const c1 = users.find((u) => u.username === 'client1');
  check('admin cannot switch off themselves', (await admin('PUT', `/api/users/${users.find((u) => u.username === 'kaka').id}`, { active: false })).status === 400);
  check('admin switches the user off', (await admin('PUT', `/api/users/${c1.id}`, { active: false })).status === 200);
  check('switched-off user is signed out', (await user('GET', '/api/state')).status === 401);
  check('switched-off user cannot sign in', (await user('POST', '/api/auth/login', { username: 'client1', password: 'client-own-pass' })).status === 400);
  check('admin deletes the user and their data', (await admin('DELETE', `/api/users/${c1.id}`, {})).status === 200 && (await db.query('SELECT count(*)::int AS n FROM pt_spreads')).rows[0].n === 0);

  // sessions survive a restart (stored in the database)
  check('logout works', (await admin('POST', '/api/auth/logout', {})).status === 200 && (await admin('GET', '/api/state')).status === 401);
  for (let i = 0; i < 5; i++) await other('POST', '/api/auth/login', { username: 'kaka', password: 'wrong-password' });
  check('5 wrong passwords lock that address', (await other('POST', '/api/auth/login', { username: 'kaka', password: 'kaka-password-1' })).status === 400);
  const step1 = await admin('POST', '/api/auth/login', { username: 'kaka', password: 'kaka-password-1' });
  check('another address can still sign in, and is asked for the code', step1.status === 200 && step1.data.needCode === true && (await admin('GET', '/api/state')).status === 401);
  check('a wrong code is refused', (await admin('POST', '/api/auth/code', { pending: step1.data.pending, code: '123456' })).status === 400);
  check('the code already used at setup cannot be used again', (await admin('POST', '/api/auth/code', { pending: step1.data.pending, code: setupCode })).status === 400);
  check('a backup code signs in', (await admin('POST', '/api/auth/code', { pending: step1.data.pending, code: backup[0] })).status === 200 && (await admin('GET', '/api/state')).status === 200);
  check('7 backup codes left', (await admin('GET', '/api/state')).data.backupLeft === 7);
  await admin('POST', '/api/auth/logout', {});
  const step1b = await admin('POST', '/api/auth/login', { username: 'kaka', password: 'kaka-password-1' });
  check('the same backup code cannot be used twice', (await admin('POST', '/api/auth/code', { pending: step1b.data.pending, code: backup[0] })).status === 400);
  check('a made-up pending token is refused', (await admin('POST', '/api/auth/code', { pending: 'nope', code: backup[1] })).status === 400);
  check('admins cannot switch it off', (await admin('POST', '/api/auth/code', { pending: step1b.data.pending, code: backup[1] })).status === 200
    && (await admin('POST', '/api/2fa/disable', { password: 'kaka-password-1', code: backup[2] })).status === 400);
} catch (e) {
  console.error(e); fails++;
} finally {
  srv.kill(); await db.end();
  if (fails) console.log(out.split('\n').slice(-15).join('\n'));
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
}
