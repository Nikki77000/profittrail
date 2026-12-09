// End-to-end: the real server against a THROWAWAY local PostgreSQL. Never point this at Render.
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/profittrail_test node test/server.e2e.mjs
import { spawn } from 'node:child_process';
import pg from 'pg';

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
  check('another address can still sign in', (await admin('POST', '/api/auth/login', { username: 'kaka', password: 'kaka-password-1' })).status === 200);
} catch (e) {
  console.error(e); fails++;
} finally {
  srv.kill(); await db.end();
  if (fails) console.log(out.split('\n').slice(-15).join('\n'));
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
}
