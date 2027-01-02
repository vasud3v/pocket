'use strict';

// Account lifecycle: registration, login, session cookies, password reset.
//
// All DB calls are awaited so this module works with both the synchronous
// SQLite adapter and the asynchronous Supabase/PostgREST adapter.

const { config } = require('./config');
const db = require('./dbAdapter');
const { hashPassword, verifyPassword, randomUserhash, isValidEmail, parseCookies } = require('./util');

const SESSION_COOKIE = 'catsess';
const USERHASH_COOKIE = 'userhash';

// Mark the session cookies Secure only when the request actually arrived over
// HTTPS (directly or through a proxy that sets X-Forwarded-Proto). Local HTTP
// development keeps working, while production cookies are never sent over a
// plain-HTTP connection (OWASP Session Management cheat sheet).
function cookieSecurity(req) {
  if (!req) return '';
  if (req.secure) return '; Secure';
  const proto = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0].trim().toLowerCase();
  return proto === 'https' ? '; Secure' : '';
}

async function startSession(req, res, user) {
  const { token, expiresAt } = await db.createSession(user.id, config.sessionTtlMs);
  invalidateSession(cookies[SESSION_COOKIE]);
  const secure = cookieSecurity(req);
  res.append('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}; Expires=${new Date(expiresAt).toUTCString()}`);
  // The userhash cookie is deliberately readable from JS: the upload form
  // reads it to tag uploads with the account, same as the reference client.
  res.append('Set-Cookie', `${USERHASH_COOKIE}=${encodeURIComponent(user.userhash)}; Path=/; SameSite=Lax${secure}; Expires=${new Date(expiresAt).toUTCString()}`);
}

async function endSession(req, res) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) {
    try { await db.destroySession(cookies[SESSION_COOKIE]); } catch { /* ignore stale token */ }
  }
  invalidateSession(cookies[SESSION_COOKIE]);
  const secure = cookieSecurity(req);
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`);
  res.append('Set-Cookie', `${USERHASH_COOKIE}=; Path=/; SameSite=Lax${secure}; Max-Age=0`);
}

// Discards the pre-login session and starts a fresh one. Prevents session
// fixation: a token planted in a victim's browser before sign-in is invalid
// once the password is accepted.
// In-memory session cache (60s fresh, 5m stale grace on transient DB errors).
// Eliminates the 550ms-2s Supabase lookup on every authenticated request.
const SESSION_CACHE_TTL_MS = 60 * 1000;
const SESSION_STALE_GRACE_MS = 5 * 60 * 1000;
const SESSION_CACHE_MAX = 2000;
const sessionCache = new Map();

function invalidateSession(token) {
  if (token) sessionCache.delete(String(token));
}

function cacheSession(token, user) {
  if (!token) return;
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    if (oldest) sessionCache.delete(oldest);
  }
  const now = Date.now();
  sessionCache.set(String(token), {
    user: user || null,
    expiresAt: now + SESSION_CACHE_TTL_MS,
    staleUntil: now + SESSION_STALE_GRACE_MS,
  });
}

async function rotateSession(req, res, user) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) {
    invalidateSession(cookies[SESSION_COOKIE]);
    try { await db.destroySession(cookies[SESSION_COOKIE]); } catch { /* don't block login */ }
  }
  return startSession(req, res, user);
}

// Attaches req.user for the current request, if any. Uses the 60s session
// cache first and falls back to stale entries for up to 5m during transient
// database blips (e.g. Cloudflare 530) instead of failing every logged-in load.
async function sessionMiddleware(req, res, next) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) {
    req.user = null;
    req.userhash = cookies[USERHASH_COOKIE] || '';
    return next();
  }
  const now = Date.now();
  const cached = sessionCache.get(String(token));
  if (cached && cached.expiresAt > now) {
    req.user = cached.user;
    req.userhash = (cached.user && cached.user.userhash) || cookies[USERHASH_COOKIE] || '';
    return next();
  }
  try {
    const session = await db.getSession(token);
    const user = session ? await db.findUserById(session.user_id) : null;
    cacheSession(token, user);
    req.user = user;
    req.userhash = (user && user.userhash) || cookies[USERHASH_COOKIE] || '';
    next();
  } catch (err) {
    if (cached && cached.staleUntil > now && cached.user) {
      req.user = cached.user;
      req.userhash = (cached.user && cached.user.userhash) || cookies[USERHASH_COOKIE] || '';
      return next();
    }
    next(err);
  }
}

async function registerUser({ username, email, password } = {}) {
  const errors = [];
  const name = String(username || '').trim();
  const addr = String(email || '').trim().toLowerCase();
  const pw = password === undefined || password === null ? '' : String(password);
  if (!/^[A-Za-z0-9_]{3,25}$/.test(name)) errors.push('Username must be 3-25 letters, numbers or underscores.');
  if (!isValidEmail(addr)) errors.push('That email address does not look valid.');
  if (pw.length < 8) errors.push('Password must be at least 8 characters.');
  if (name && name.toLowerCase() === addr) {
    errors.push('Username cannot be the same as your email.');
  }
  if (errors.length) return { errors };

  if (await db.findUserByName(name)) return { errors: ['That username is taken.'] };
  if (await db.findUserByEmail(addr)) return { errors: ['An account with that email already exists.'] };

  const userhash = randomUserhash();
  let id;
  try {
    id = await db.createUser(name, addr, hashPassword(pw), userhash);
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/unique|duplicate|23505/i.test(msg)) {
      if (/email/i.test(msg)) return { errors: ['An account with that email already exists.'] };
      return { errors: ['That username is taken.'] };
    }
    throw err;
  }
  return { user: await db.findUserById(id) };
}

async function authenticate(username, password) {
  const raw = String(username || '').trim();
  const pw = password === undefined || password === null ? '' : String(password);
  if (!raw || !pw) return null;
  let user = null;
  if (raw.includes('@')) {
    user = await db.findUserByEmail(raw);
    if (!user) user = await db.findUserByName(raw);
  } else {
    user = await db.findUserByName(raw);
  }
  if (!user) return null;
  if (!verifyPassword(pw, user.password_hash)) return null;
  return user;
}

async function deleteAccount(req, res, user, password) {
  if (!user) {
    const err = new Error('Not signed in.');
    err.code = 'not_authenticated';
    throw err;
  }
  if (user.role === 'admin') {
    const err = new Error('Administrator accounts cannot be deleted here.');
    err.code = 'forbidden';
    throw err;
  }
  const pw = password === undefined || password === null ? '' : String(password);
  if (!pw) {
    const err = new Error('Password is required.');
    err.code = 'invalid_password';
    throw err;
  }
  if (!verifyPassword(pw, user.password_hash)) {
    const err = new Error('Wrong password.');
    err.code = 'invalid_password';
    throw err;
  }
  const { deleteUserCompletely } = require('./adminApi');
  await deleteUserCompletely(req, user);
  await endSession(req, res);
  return { ok: true };
}

module.exports = {
  SESSION_COOKIE, USERHASH_COOKIE,
  startSession, endSession, rotateSession, sessionMiddleware,
  registerUser, authenticate, deleteAccount,
};
