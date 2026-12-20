// Signed login tokens.
//
// At sign-in the server issues `<payload>.<signature>` where payload is base64url JSON
// { sub, name, email, exp } and signature is HMAC-SHA256(payload, AUTH_SECRET).
// Every protected request must send `Authorization: Bearer <token>`. The user id is
// taken ONLY from a verified token — never from the request body, query or URL.
//
// Each token also carries the user's token_version. Changing the password, "log out
// everywhere" and deleting the account bump that number, which invalidates every
// token issued before. requireAuth checks it against the database (cached briefly).
import crypto from 'crypto';

const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

let secret = null;

export function initAuth(env = process.env) {
  if (env.AUTH_SECRET && env.AUTH_SECRET.length >= 32) {
    secret = env.AUTH_SECRET;
    return;
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET must be set (at least 32 characters) in production.');
  }
  secret = crypto.randomBytes(48).toString('hex');
  console.warn('[AUTH] AUTH_SECRET is not set (or shorter than 32 chars). Using a random secret: '
    + 'everyone will be logged out when the server restarts. Set AUTH_SECRET in .env.');
}

/**
 * Uses AUTH_SECRET when it is set. Otherwise keeps a random secret in the database
 * (app_settings), so logins survive restarts and redeploys with no configuration.
 */
export async function initAuthWithDatabase(pool, env = process.env) {
  if (env.AUTH_SECRET && env.AUTH_SECRET.length >= 32) {
    secret = env.AUTH_SECRET;
    return 'env';
  }
  await pool.query(
    'CREATE TABLE IF NOT EXISTS app_settings (name VARCHAR(64) PRIMARY KEY, value TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
  await pool.query("INSERT IGNORE INTO app_settings (name, value) VALUES ('auth_secret', ?)",
    [crypto.randomBytes(48).toString('hex')]);
  const [rows] = await pool.query("SELECT value FROM app_settings WHERE name = 'auth_secret'");
  if (!rows[0] || rows[0].value.length < 32) throw new Error('Could not load the login secret from the database');
  secret = rows[0].value;
  return 'database';
}

function getSecret() {
  if (!secret) initAuth();
  return secret;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function sign(payloadB64) {
  return crypto.createHmac('sha256', getSecret()).update(payloadB64).digest('base64url');
}

export function signToken(user, now = Date.now()) {
  const payload = {
    sub: user.id,
    name: user.name,
    email: user.email,
    ver: Number(user.token_version) || 0,
    exp: Math.floor(now / 1000) + TOKEN_TTL_SECONDS,
  };
  const payloadB64 = b64url(JSON.stringify(payload));
  return `${payloadB64}.${sign(payloadB64)}`;
}

// Returns { id, name, email } or null if the token is missing, forged or expired.
export function verifyToken(token, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = sign(payloadB64);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || !Number.isInteger(payload.sub) || typeof payload.exp !== 'number') return null;
  if (payload.exp * 1000 <= now) return null;
  return { id: payload.sub, name: payload.name, email: payload.email, ver: Number(payload.ver) || 0 };
}

// Session check against the database: is the user still there, and is the token's
// version current? Results are cached for a few seconds per user.
let authPool = null;
const sessionCache = new Map();
const SESSION_CACHE_MS = 10 * 1000;

export function setAuthPool(pool) {
  authPool = pool;
  sessionCache.clear();
}

export function forgetSession(userId) {
  sessionCache.delete(userId);
}

async function currentAccount(userId) {
  const hit = sessionCache.get(userId);
  if (hit && hit.expiresAt > Date.now()) return hit.account;
  const [rows] = await authPool.query(
    'SELECT id, name, email, token_version, deleted_at FROM users WHERE id = ?', [userId]);
  const account = rows[0] && !rows[0].deleted_at ? rows[0] : null;
  sessionCache.set(userId, { account, expiresAt: Date.now() + SESSION_CACHE_MS });
  if (sessionCache.size > 5000) sessionCache.clear();
  return account;
}

const signInAgain = (res) =>
  res.status(401).json({ success: false, error: 'Please sign in again', message: 'Please sign in again' });

export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const token = match ? verifyToken(match[1].trim()) : null;
    if (!token) return signInAgain(res);
    if (!authPool) {
      req.user = { id: token.id, name: token.name, email: token.email };
      return next();
    }
    const account = await currentAccount(token.id);
    if (!account || (Number(account.token_version) || 0) !== token.ver) return signInAgain(res);
    req.user = { id: account.id, name: account.name, email: account.email };
    return next();
  } catch (err) {
    return next(err);
  }
}

// Very small in-memory limiter for the sign-in endpoint (per IP + email).
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

export function tooManyLoginAttempts(key, now = Date.now()) {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= MAX_ATTEMPTS;
}

export function recordFailedLogin(key, now = Date.now()) {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count += 1;
  }
  if (attempts.size > 10000) {
    for (const [k, v] of attempts) if (v.resetAt <= now) attempts.delete(k);
  }
}

export function clearLoginAttempts(key) {
  attempts.delete(key);
}
