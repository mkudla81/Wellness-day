// Cross-cutting HTTP middleware: security headers, request IDs + access logs,
// and a lightweight in-memory rate limiter. Kept dependency-free; the rate
// limiter is per-process (fine for a single-instance deployment — front it
// with a shared store if you scale horizontally).
import crypto from 'node:crypto';
import { config } from './config.js';
import { logger } from './logger.js';

export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // Screenshots are same-origin <img>; allow them while keeping a tight policy.
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
  if (config.cookieSecure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export function requestLogger(req, res, next) {
  const id = req.headers['x-request-id'] || crypto.randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]('http', {
      id,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Math.round(ms)
    });
  });
  next();
}

// Sliding-window-ish fixed-window rate limiter keyed by client IP.
export function rateLimiter({ windowMs, max, name = 'rate' } = {}) {
  const hits = new Map();
  // Periodically evict stale buckets so memory stays bounded.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, b] of hits) if (b.reset <= now) hits.delete(key);
  }, windowMs).unref?.();

  const mw = (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let b = hits.get(key);
    if (!b || b.reset <= now) {
      b = { count: 0, reset: now + windowMs };
      hits.set(key, b);
    }
    b.count++;
    const remaining = Math.max(0, max - b.count);
    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', remaining);
    res.setHeader('RateLimit-Reset', Math.ceil((b.reset - now) / 1000));
    if (b.count > max) {
      res.setHeader('Retry-After', Math.ceil((b.reset - now) / 1000));
      logger.warn('rate_limited', { name, ip: key, path: req.path });
      return res.status(429).json({ error: 'Too many requests — slow down and try again shortly.' });
    }
    next();
  };
  mw._sweep = sweep;
  return mw;
}
