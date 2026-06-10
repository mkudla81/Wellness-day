// Single-tenant authentication: one APP_PASSWORD gates the whole app, since a
// session controls access to the user's stored booking credentials. Sessions
// are stateless, signed cookies (HMAC-SHA256) so they survive restarts when
// SESSION_SECRET is stable. When APP_PASSWORD is unset in non-production, the
// gate is disabled for local development (config.assertValid warns loudly).
import crypto from 'node:crypto';
import { config } from './config.js';
import { logger } from './logger.js';

const COOKIE = 'wd_session';
// A stable secret signs cookies across restarts; fall back to an ephemeral one
// in dev so login still works within a single run.
const SECRET = config.sessionSecret || crypto.randomBytes(32).toString('hex');

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sign(data) {
  return crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
}

function timingSafeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function issueToken(ttlMs = config.sessionTtlHours * 3600_000) {
  const payload = b64url(JSON.stringify({ exp: Date.now() + ttlMs, v: 1 }));
  return `${payload}.${sign(payload)}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return false;
  if (!timingSafeEqual(mac, sign(payload))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof exp === 'number' && exp > Date.now();
  } catch {
    return false;
  }
}

// Constant-time password check (compares SHA-256 digests so differing lengths
// don't leak via timing).
export function checkPassword(provided) {
  if (!config.appPassword) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(config.appPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

export const authEnabled = () => Boolean(config.appPassword);

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setSessionCookie(res, token) {
  const attrs = [
    `${COOKIE}=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${config.sessionTtlHours * 3600}`
  ];
  if (config.cookieSecure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(res) {
  const attrs = [`${COOKIE}=`, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
  if (config.cookieSecure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

export function isAuthed(req) {
  if (!authEnabled()) return true;
  const token = parseCookies(req.headers.cookie || '')[COOKIE];
  return verifyToken(token);
}

// Express middleware: allow unauthenticated access only to the login page,
// the login/health endpoints, and the static assets the login page needs.
const OPEN_PATHS = new Set(['/login', '/login.html', '/login.js', '/api/login', '/api/auth', '/healthz', '/readyz', '/styles.css']);

export function requireAuth(req, res, next) {
  if (!authEnabled()) return next();
  if (OPEN_PATHS.has(req.path)) return next();
  if (isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  return res.redirect('/login');
}

export function mountAuth(app) {
  app.get('/api/auth', (req, res) => {
    res.json({ authEnabled: authEnabled(), authenticated: isAuthed(req) });
  });

  app.post('/api/login', (req, res) => {
    if (!authEnabled()) return res.json({ ok: true, authEnabled: false });
    if (!checkPassword(req.body?.password)) {
      logger.warn('login.failed', { ip: req.ip });
      return res.status(401).json({ error: 'Incorrect password.' });
    }
    setSessionCookie(res, issueToken());
    logger.info('login.success', { ip: req.ip });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });
}
