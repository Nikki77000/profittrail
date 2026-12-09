// Accounts and sessions, stored in PostgreSQL.
// - The first account is created on the first visit (needs PT_SETUP_CODE if set) and is the admin.
// - The admin adds users with a temporary password; they must choose their own at first sign-in.
// - Passwords: salted scrypt hashes. Sessions: random tokens; only their SHA-256 is stored. 12 hours.
// - 5 wrong passwords from one address pause sign-in for that address for 15 minutes.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { q } from './db.js';

const SESSION_MS = 12 * 3600 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const fails = new Map(); // ip -> { n, until }
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(String(password), salt, 64).toString('hex') };
}
export function verifyPassword(password, rec) {
  if (!rec?.salt || !rec?.hash) return false;
  const a = Buffer.from(hashPassword(password, rec.salt).hash, 'hex');
  const b = Buffer.from(rec.hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const cleanName = (u) => {
  const name = String(u || '').trim();
  if (!/^[A-Za-z0-9._@-]{3,40}$/.test(name)) throw new Error('Username: 3 to 40 letters, numbers, dot, dash, underscore or @');
  return name;
};
const checkPassword = (p) => { if (String(p || '').length < 10) throw new Error('Password must be at least 10 characters'); };

export const needsSetupCode = () => Boolean(process.env.PT_SETUP_CODE);
const same = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());

export async function isSetUp() {
  const r = await q('SELECT 1 FROM pt_users LIMIT 1');
  return r.rowCount > 0;
}

export async function setUp(username, password, code) {
  if (await isSetUp()) throw new Error('The first account already exists. Sign in instead.');
  if (needsSetupCode() && !same(code || '', process.env.PT_SETUP_CODE)) throw new Error('Setup code is not correct');
  const name = cleanName(username); checkPassword(password);
  const { salt, hash } = hashPassword(password);
  const r = await q(`INSERT INTO pt_users(username, username_lc, salt, hash, role) VALUES($1, $2, $3, $4, 'admin') RETURNING id`, [name, name.toLowerCase(), salt, hash]);
  return newSession(r.rows[0].id);
}

export function lockedFor(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0;
}

export async function login(ip, username, password) {
  if (lockedFor(ip)) throw new Error(`Too many attempts. Try again in ${lockedFor(ip)} minute(s).`);
  const r = await q('SELECT id, salt, hash, active FROM pt_users WHERE username_lc = $1', [String(username || '').trim().toLowerCase()]);
  const u = r.rows[0];
  const ok = u && verifyPassword(password, u);
  if (!ok) {
    const f = fails.get(ip) || { n: 0, until: 0 };
    f.n++;
    if (f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + LOCK_MS; }
    fails.set(ip, f);
    throw new Error(f.until > Date.now() ? 'Too many attempts. Sign-in paused for 15 minutes.' : 'Wrong username or password.');
  }
  if (!u.active) throw new Error('This account is switched off. Ask the admin.');
  fails.delete(ip);
  await q('UPDATE pt_users SET last_login_at = now() WHERE id = $1', [u.id]);
  return newSession(u.id);
}

async function newSession(userId) {
  const token = randomBytes(32).toString('hex');
  await q('INSERT INTO pt_sessions(token_hash, user_id, expires_at) VALUES($1, $2, $3)', [sha(token), userId, new Date(Date.now() + SESSION_MS)]);
  return token;
}

export async function sessionFrom(req) {
  const m = /(?:^|;\s*)pt_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const r = await q(`SELECT u.id, u.username, u.role, u.must_change_password FROM pt_sessions s JOIN pt_users u ON u.id = s.user_id
                     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha(m[1])]);
  const u = r.rows[0];
  return u ? { token: m[1], user: { id: u.id, username: u.username, role: u.role, mustChange: u.must_change_password } } : null;
}

export const logout = (token) => q('DELETE FROM pt_sessions WHERE token_hash = $1', [sha(token)]);
export const purgeSessions = () => q('DELETE FROM pt_sessions WHERE expires_at < now()');

export async function changePassword(userId, oldPassword, newPassword, keepToken) {
  const r = await q('SELECT salt, hash FROM pt_users WHERE id = $1', [userId]);
  if (!verifyPassword(oldPassword, r.rows[0])) throw new Error('Current password is not correct');
  checkPassword(newPassword);
  if (oldPassword === newPassword) throw new Error('Choose a different password');
  const { salt, hash } = hashPassword(newPassword);
  await q('UPDATE pt_users SET salt = $2, hash = $3, must_change_password = false WHERE id = $1', [userId, salt, hash]);
  await q('DELETE FROM pt_sessions WHERE user_id = $1 AND token_hash <> $2', [userId, sha(keepToken)]); // sign out other devices
}

/* ------------------------------------------------------------------ admin */
export async function listUsers() {
  const r = await q(`SELECT id, username, role, active, must_change_password, created_at, last_login_at FROM pt_users ORDER BY id`);
  return r.rows;
}

export async function createUser(username, tempPassword, role = 'user') {
  const name = cleanName(username); checkPassword(tempPassword);
  if (!['admin', 'user'].includes(role)) throw new Error('Role must be admin or user');
  const { salt, hash } = hashPassword(tempPassword);
  try {
    const r = await q(`INSERT INTO pt_users(username, username_lc, salt, hash, role, must_change_password) VALUES($1, $2, $3, $4, $5, true) RETURNING id`,
      [name, name.toLowerCase(), salt, hash, role]);
    return r.rows[0].id;
  } catch (e) {
    if (e.code === '23505') throw new Error('That username is already taken');
    throw e;
  }
}

async function adminsLeft(exceptId) {
  const r = await q(`SELECT count(*)::int AS n FROM pt_users WHERE role = 'admin' AND active AND id <> $1`, [exceptId]);
  return r.rows[0].n;
}

export async function updateUser(actorId, id, { active, role, resetPassword }) {
  const r = await q('SELECT id, role, active FROM pt_users WHERE id = $1', [id]);
  const u = r.rows[0];
  if (!u) throw new Error('User not found');
  const losingAdmin = (u.role === 'admin' && u.active) && (active === false || role === 'user');
  if (losingAdmin && !(await adminsLeft(id))) throw new Error('There must always be at least one active admin');
  if (id === actorId && active === false) throw new Error('You cannot switch off your own account');
  if (typeof active === 'boolean') { await q('UPDATE pt_users SET active = $2 WHERE id = $1', [id, active]); if (!active) await q('DELETE FROM pt_sessions WHERE user_id = $1', [id]); }
  if (role && ['admin', 'user'].includes(role)) await q('UPDATE pt_users SET role = $2 WHERE id = $1', [id, role]);
  if (resetPassword) {
    checkPassword(resetPassword);
    const { salt, hash } = hashPassword(resetPassword);
    await q('UPDATE pt_users SET salt = $2, hash = $3, must_change_password = true WHERE id = $1', [id, salt, hash]);
    await q('DELETE FROM pt_sessions WHERE user_id = $1', [id]);
  }
}

export async function deleteUser(actorId, id) {
  if (id === actorId) throw new Error('You cannot delete your own account');
  const r = await q('SELECT role, active FROM pt_users WHERE id = $1', [id]);
  if (!r.rows[0]) throw new Error('User not found');
  if (r.rows[0].role === 'admin' && r.rows[0].active && !(await adminsLeft(id))) throw new Error('There must always be at least one active admin');
  await q('DELETE FROM pt_users WHERE id = $1', [id]); // their settings, spreads, alerts and sessions go with them
}

export function cookie(token, secure) {
  const base = `pt_session=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  return token ? `${base}; Max-Age=${SESSION_MS / 1000}` : `pt_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
