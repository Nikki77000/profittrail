// Dashboard login. One account, created on the first visit. Password stored as a salted scrypt hash.
// Sessions are random tokens in an HttpOnly, SameSite=Strict cookie, valid for 12 hours.
// 5 wrong passwords from one address pause sign-in for that address for 15 minutes.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { load, save } from './store.js';

const SESSION_MS = 12 * 3600 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const sessions = new Map(); // token -> { user, exp }
const fails = new Map();    // ip -> { n, until }

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(String(password), salt, 64).toString('hex') };
}

export function verifyPassword(password, rec) {
  if (!rec?.salt || !rec?.hash) return false;
  const a = Buffer.from(hashPassword(password, rec.salt).hash, 'hex');
  const b = Buffer.from(rec.hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const account = () => load('auth.json', null);
export const isSetUp = () => Boolean(account()?.hash);

// On a public server set PT_SETUP_CODE: only someone who knows it can create the login on the first visit.
export const needsSetupCode = () => Boolean(process.env.PT_SETUP_CODE);
const same = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());

export function setUp(username, password, code) {
  if (isSetUp()) throw new Error('The login is already set up');
  if (needsSetupCode() && !same(code || '', process.env.PT_SETUP_CODE)) throw new Error('Setup code is not correct');
  const u = String(username || '').trim();
  if (u.length < 3) throw new Error('Username must be at least 3 characters');
  if (String(password || '').length < 10) throw new Error('Password must be at least 10 characters');
  save('auth.json', { user: u, ...hashPassword(password), createdAt: Date.now() });
  return newSession(u);
}

export function lockedFor(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0;
}

export function login(ip, username, password) {
  if (lockedFor(ip)) throw new Error(`Too many attempts. Try again in ${lockedFor(ip)} minute(s).`);
  const acc = account();
  const ok = acc && String(username || '').trim().toLowerCase() === acc.user.toLowerCase() && verifyPassword(password, acc);
  if (!ok) {
    const f = fails.get(ip) || { n: 0, until: 0 };
    f.n++;
    if (f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + LOCK_MS; }
    fails.set(ip, f);
    throw new Error(f.until > Date.now() ? 'Too many attempts. Sign-in paused for 15 minutes.' : 'Wrong username or password.');
  }
  fails.delete(ip);
  return newSession(acc.user);
}

function newSession(user) {
  const token = randomBytes(32).toString('hex');
  sessions.set(token, { user, exp: Date.now() + SESSION_MS });
  return token;
}

export function sessionFrom(req) {
  const m = /(?:^|;\s*)pt_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s || s.exp < Date.now()) { sessions.delete(m[1]); return null; }
  return { token: m[1], ...s };
}

export const logout = (token) => sessions.delete(token);

export function cookie(token, secure) {
  const base = `pt_session=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  return token ? `${base}; Max-Age=${SESSION_MS / 1000}` : `pt_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
