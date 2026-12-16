// Accounts and sessions, stored in PostgreSQL.
// - The first account is created on the first visit (needs PT_SETUP_CODE if set) and is the admin.
// - The admin adds users with a temporary password; they must choose their own at first sign-in.
// - Passwords: salted scrypt hashes. Sessions: random tokens; only their SHA-256 is stored. 12 hours.
// - 5 wrong passwords from one address pause sign-in for that address for 15 minutes.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import QRCode from 'qrcode';
import { q } from './db.js';
import { seal, open } from './secret.js';
import { totp, base32Encode } from './totp.js';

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

function failed(ip, message) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  f.n++;
  if (f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + LOCK_MS; }
  fails.set(ip, f);
  throw new Error(f.until > Date.now() ? 'Too many attempts. Sign-in paused for 15 minutes.' : message);
}

/**
 * Step 1: username + password. Returns { session } or, when the user has Google Authenticator on,
 * { pending } (a 5-minute token for step 2). Wrong passwords and wrong codes count towards the same lockout.
 */
export async function login(ip, username, password) {
  if (lockedFor(ip)) throw new Error(`Too many attempts. Try again in ${lockedFor(ip)} minute(s).`);
  const r = await q('SELECT id, salt, hash, active, totp_enabled FROM pt_users WHERE username_lc = $1', [String(username || '').trim().toLowerCase()]);
  const u = r.rows[0];
  if (!(u && verifyPassword(password, u))) failed(ip, 'Wrong username or password.');
  if (!u.active) throw new Error('This account is switched off. Ask the admin.');
  fails.delete(ip);
  if (u.totp_enabled) {
    const pending = randomBytes(24).toString('hex');
    pendingLogins.set(pending, { userId: u.id, exp: Date.now() + 5 * 60000 });
    return { pending };
  }
  await q('UPDATE pt_users SET last_login_at = now() WHERE id = $1', [u.id]);
  return { session: await newSession(u.id) };
}

/* ------------------------------------------------------------------ Google Authenticator (TOTP) */
const pendingLogins = new Map(); // token -> { userId, exp }
const cleanCode = (c) => String(c || '').replace(/[\s-]/g, '').toUpperCase();

/** Checks a 6-digit code (this, the previous or the next 30 s window; never the same window twice) or a one-time backup code. */
async function checkCode(userId, code) {
  const r = await q('SELECT totp_secret, totp_last_step, totp_backup FROM pt_users WHERE id = $1', [userId]);
  const u = r.rows[0];
  if (!u?.totp_secret) return false;
  const c = cleanCode(code);
  if (/^\d{6}$/.test(c)) {
    const secret = open(u.totp_secret).s;
    const now = Math.floor(Date.now() / 30000);
    for (const step of [now, now - 1, now + 1]) {
      if (step <= Number(u.totp_last_step || 0)) continue; // a code can be used only once
      if (same(totp(secret, step * 30000), c)) {
        await q('UPDATE pt_users SET totp_last_step = $2 WHERE id = $1', [userId, step]);
        return true;
      }
    }
    return false;
  }
  const list = Array.isArray(u.totp_backup) ? u.totp_backup : [];
  const h = sha(c);
  if (c.length >= 8 && list.includes(h)) {
    await q('UPDATE pt_users SET totp_backup = $2 WHERE id = $1', [userId, JSON.stringify(list.filter((x) => x !== h))]);
    return true;
  }
  return false;
}

/** Step 2: the code from the phone (or a backup code). */
export async function loginCode(ip, pending, code) {
  if (lockedFor(ip)) throw new Error(`Too many attempts. Try again in ${lockedFor(ip)} minute(s).`);
  const p = pendingLogins.get(String(pending || ''));
  if (!p || p.exp < Date.now()) { pendingLogins.delete(String(pending || '')); throw new Error('That took too long. Please sign in again.'); }
  if (!(await checkCode(p.userId, code))) failed(ip, 'That code is not right. Use the latest 6-digit code from Google Authenticator.');
  pendingLogins.delete(pending);
  fails.delete(ip);
  await q('UPDATE pt_users SET last_login_at = now() WHERE id = $1', [p.userId]);
  return { session: await newSession(p.userId) };
}

/** Starts setup: a new secret (kept as "pending" until a code proves the phone has it) and its QR code. */
export async function start2fa(userId, username) {
  const secret = base32Encode(randomBytes(20));
  await q('UPDATE pt_users SET totp_pending = $2 WHERE id = $1', [userId, seal({ s: secret })]);
  const label = encodeURIComponent(`ProfitTrail:${username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=ProfitTrail&algorithm=SHA1&digits=6&period=30`;
  const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), svg };
}

/** Finishes setup when the code from the phone matches. Returns 8 one-time backup codes, shown once. */
export async function confirm2fa(userId, code) {
  const r = await q('SELECT totp_pending FROM pt_users WHERE id = $1', [userId]);
  const pend = r.rows[0]?.totp_pending;
  if (!pend) throw new Error('Start the setup again.');
  const secret = open(pend).s;
  const c = cleanCode(code), now = Math.floor(Date.now() / 30000);
  const step = [now, now - 1, now + 1].find((s) => same(totp(secret, s * 30000), c));
  if (step === undefined) throw new Error('That code is not right. Check the phone\'s time is set automatically, and try the newest code.');
  const backup = Array.from({ length: 8 }, () => randomBytes(5).toString('hex').toUpperCase());
  await q(`UPDATE pt_users SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled = true, totp_last_step = $2, totp_backup = $3 WHERE id = $1`,
    [userId, step, JSON.stringify(backup.map((b) => sha(b)))]);
  return backup.map((b) => `${b.slice(0, 5)}-${b.slice(5)}`);
}

/** Users (not admins: for them it is required) can switch it off with their password and a current code. */
export async function disable2fa(userId, role, password, code) {
  if (role === 'admin') throw new Error('Google Authenticator is required for admins.');
  const r = await q('SELECT salt, hash FROM pt_users WHERE id = $1', [userId]);
  if (!verifyPassword(password, r.rows[0])) throw new Error('Password is not correct');
  if (!(await checkCode(userId, code))) throw new Error('That code is not right');
  await q(`UPDATE pt_users SET totp_enabled = false, totp_secret = NULL, totp_pending = NULL, totp_backup = '[]'::jsonb WHERE id = $1`, [userId]);
}

export async function backupLeft(userId) {
  const r = await q('SELECT jsonb_array_length(totp_backup) AS n FROM pt_users WHERE id = $1', [userId]);
  return r.rows[0]?.n ?? 0;
}

async function newSession(userId) {
  const token = randomBytes(32).toString('hex');
  await q('INSERT INTO pt_sessions(token_hash, user_id, expires_at) VALUES($1, $2, $3)', [sha(token), userId, new Date(Date.now() + SESSION_MS)]);
  return token;
}

export async function sessionFrom(req) {
  const m = /(?:^|;\s*)pt_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const r = await q(`SELECT u.id, u.username, u.role, u.must_change_password, u.totp_enabled FROM pt_sessions s JOIN pt_users u ON u.id = s.user_id
                     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha(m[1])]);
  const u = r.rows[0];
  // Admins must have Google Authenticator on; until they do, only the setup screens work.
  return u ? { token: m[1], user: { id: u.id, username: u.username, role: u.role, mustChange: u.must_change_password, twoFactor: u.totp_enabled, needs2fa: u.role === 'admin' && !u.totp_enabled } } : null;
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
  const r = await q(`SELECT id, username, role, active, must_change_password, totp_enabled, created_at, last_login_at FROM pt_users ORDER BY id`);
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

export async function updateUser(actorId, id, { active, role, resetPassword, reset2fa }) {
  if (reset2fa === true) { // lost phone: they set Google Authenticator up again at their next sign-in
    await q(`UPDATE pt_users SET totp_enabled = false, totp_secret = NULL, totp_pending = NULL, totp_backup = '[]'::jsonb WHERE id = $1`, [id]);
    await q('DELETE FROM pt_sessions WHERE user_id = $1', [id]);
  }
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
