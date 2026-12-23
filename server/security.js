'use strict';

/**
 * Aurelia Chess — Zero-Dependency Security Utilities
 *
 * Provides:
 *  - Strict HTTP security headers & CSP (no unsafe-inline scripts)
 *  - Constant-time token comparison
 *  - Input sanitization (strings, hex colors, board annotations)
 *  - Bounded sliding-window per-IP rate limiting
 *  - Safe base URL resolution (prevents X-Forwarded-Host spoofing)
 */

const crypto = require('crypto');

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const SQUARE_RE = /^[a-h][1-8]$/;
const VALID_ANN_COLORS = new Set(['green', 'red', 'blue', 'amber']);
const VALID_ANN_TYPES = new Set(['arrow', 'circle']);

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function securityHeaders(_req, res, next) {
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeText(val, maxLen = 40, fallback = '') {
  if (val === undefined || val === null) return fallback;
  const str = String(val)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return str || fallback;
}

function sanitizeHexColor(val, fallback = '#c9a45c') {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function sanitizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length && out.length < 20; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const type = VALID_ANN_TYPES.has(item.type) ? item.type : null;
    if (!type) continue;
    const color = VALID_ANN_COLORS.has(item.color) ? item.color : 'green';
    if (type === 'circle') {
      const sq = typeof item.square === 'string' ? item.square : (typeof item.from === 'string' ? item.from : '');
      if (!SQUARE_RE.test(sq)) continue;
      out.push({ type: 'circle', square: sq, color });
    } else {
      if (typeof item.from !== 'string' || typeof item.to !== 'string') continue;
      if (!SQUARE_RE.test(item.from) || !SQUARE_RE.test(item.to)) continue;
      out.push({ type: 'arrow', from: item.from, to: item.to, color });
    }
  }
  return out;
}

function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function getSafeBaseUrl(req, port, trustProxy = false) {
  const configured = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;

  const proto = trustProxy
    ? String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    : (req.protocol || 'http');
  const safeProto = proto === 'https' ? 'https' : 'http';
  const rawHost = trustProxy
    ? String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${port}`).split(',')[0].trim()
    : String(req.get('host') || `localhost:${port}`).trim();

  // Strip any invalid host characters to prevent header injection
  const safeHost = /^[a-z0-9.\-:\[\]]+$/i.test(rawHost) ? rawHost : `localhost:${port}`;
  return `${safeProto}://${safeHost}`;
}

/**
 * Bounded fixed-window per-IP rate limiter (zero external dependencies).
 * Caps total tracked IPs to prevent memory exhaustion under spoofed IP floods.
 */
function createRateLimiter({ windowMs = 60_000, max = 60, maxBuckets = 10_000, message = 'Too many requests' } = {}) {
  const buckets = new Map(); // ip -> { count, resetAt }

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }, Math.min(windowMs, 60_000));
  if (cleanup.unref) cleanup.unref();

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const ip = getClientIp(req);
    let entry = buckets.get(ip);

    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= maxBuckets) {
        buckets.delete(buckets.keys().next().value);
      }
      entry = { count: 1, resetAt: now + windowMs };
      buckets.set(ip, entry);
      return next();
    }

    entry.count++;
    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({ error: message, retryAfterSec: retrySec });
    }
    next();
  };
}

module.exports = {
  CSP_POLICY,
  securityHeaders,
  tokensEqual,
  sanitizeText,
  sanitizeHexColor,
  sanitizeAnnotations,
  getClientIp,
  getSafeBaseUrl,
  createRateLimiter,
};
