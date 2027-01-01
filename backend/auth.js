/** Passwords, signed login tokens, and route guards. */
const crypto = require('crypto');
const { promisify } = require('util');
const db = require('./db/connection');

const scrypt = promisify(crypto.scrypt);
const USER_TOKEN_DAYS = 180;
const ADMIN_TOKEN_DAYS = 7;
const MIN_ADMIN_PASSWORD = 10;

let secret = process.env.SESSION_SECRET || '';
if (secret.length < 32) {
  if (process.env.NODE_ENV === 'production' || secret) {
    console.warn('[auth] SESSION_SECRET is missing or shorter than 32 characters: everyone is logged out on each restart');
  }
  secret = crypto.randomBytes(32).toString('hex');
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(String(password), salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hex] = String(stored || '').split(':');
  if (scheme !== 'scrypt' || !salt || !hex) return false;
  const key = await scrypt(String(password), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return expected.length === key.length && crypto.timingSafeEqual(key, expected);
}

function sameText(a, b) {
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function sign(body) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

function createToken(subject, kind, days) {
  const body = Buffer.from(JSON.stringify({ sub: subject, kind, exp: Date.now() + days * 86400000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}

function readToken(token, kind) {
  const [body, signature] = String(token || '').split('.');
  if (!body || !signature || !sameText(signature, sign(body))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return data.kind === kind && data.exp > Date.now() ? data : null;
  } catch (_) {
    return null;
  }
}

function bearer(req) {
  const match = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
  return match ? match[1] : null;
}

// Changing ADMIN_EMAIL or ADMIN_PASSWORD signs out existing admin sessions.
function adminSubject() {
  return crypto
    .createHash('sha256')
    .update(`${process.env.ADMIN_EMAIL || ''}\n${process.env.ADMIN_PASSWORD || ''}`)
    .digest('hex');
}

function isAdmin(req) {
  return readToken(bearer(req), 'admin')?.sub === adminSubject();
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  res.status(401).json({ error: 'Admin login required' });
}

function adminLogin(req, res) {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < MIN_ADMIN_PASSWORD) {
    return res.status(503).json({
      error: `Admin login is not set up. Set ADMIN_EMAIL and ADMIN_PASSWORD (at least ${MIN_ADMIN_PASSWORD} characters) on the server.`,
    });
  }
  const { email, password } = req.body || {};
  const emailOk = sameText(String(email || '').trim().toLowerCase(), ADMIN_EMAIL.trim().toLowerCase());
  const passwordOk = sameText(password || '', ADMIN_PASSWORD);
  if (!emailOk || !passwordOk) return res.status(401).json({ error: 'Invalid credentials' });
  res.json({ ok: true, token: createToken(adminSubject(), 'admin', ADMIN_TOKEN_DAYS) });
}

/** Sets req.user when a login token is sent. A bad token is refused; no token means guest. */
async function loadUser(req, res, next) {
  try {
    const token = bearer(req);
    if (!token || isAdmin(req)) return next();
    const data = readToken(token, 'user');
    const user = data && (await db.get('SELECT * FROM users WHERE id = ?', [data.sub]));
    if (!user) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    req.user = user;
    next();
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
}

function requireUser(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Please log in' });
}

function requireRider(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  if (req.user.role !== 'rider') return res.status(403).json({ error: 'Not a rider account' });
  next();
}

/** What a login returns to the apps. */
function userSession(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone || undefined,
    role: user.role || 'customer',
    token: createToken(user.id, 'user', USER_TOKEN_DAYS),
  };
}

/**
 * In-memory limit per account (keyOf) and per client address. Mobile networks put many
 * customers behind one address, so maxPerIp should be far higher than max.
 */
function rateLimit({ max, maxPerIp = max, windowMs, keyOf }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.reset <= now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const keys = [[`ip:${req.ip}`, maxPerIp]];
    const account = keyOf && keyOf(req);
    if (account) keys.push([`account:${account}`, max]);
    let blocked = false;
    for (const [key, limit] of keys) {
      let entry = hits.get(key);
      if (!entry || entry.reset <= now) hits.set(key, (entry = { count: 0, reset: now + windowMs }));
      entry.count += 1;
      if (entry.count > limit) blocked = true;
    }
    if (blocked) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    next();
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  adminLogin,
  isAdmin,
  requireAdmin,
  loadUser,
  requireUser,
  requireRider,
  userSession,
  rateLimit,
};
