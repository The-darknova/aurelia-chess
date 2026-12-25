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
const net = require('net');

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const SQUARE_RE = /^[a-h][1-8]$/;
const VALID_ANN_COLORS = new Set(['green', 'red', 'blue', 'amber']);
const VALID_ANN_TYPES = new Set(['arrow', 'circle']);

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss: https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (req?.secure || forwardedProto === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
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

function parseTrustProxyHops(val) {
  if (val === true || val === 'true') return 1;
  if (val === false || val === 'false' || val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function normalizeIp(ip) {
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) return ip.slice(7);
  return ip;
}

/**
 * Resolves the trusted client IP matching Express trust proxy hop depth.
 * When behind Cloudflare and TRUST_CF_CONNECTING_IP is enabled (with trustProxy > 0),
 * prefers a validated CF-Connecting-IP header; otherwise selects the rightmost
 * proxy-appended X-Forwarded-For hop to resist client-spoofed prefixes.
 */
function getTrustedClientIp(req, trustProxy = false, options = {}) {
  const hopCount = parseTrustProxyHops(trustProxy);
  const trustCf = options.trustCfConnectingIp !== undefined
    ? Boolean(options.trustCfConnectingIp)
    : (process.env.TRUST_CF_CONNECTING_IP === '1' || process.env.TRUST_CF_CONNECTING_IP === 'true');

  if (hopCount > 0 && trustCf) {
    const rawCf = req?.headers?.['cf-connecting-ip'];
    const cfIp = (Array.isArray(rawCf) ? rawCf[0] : (typeof rawCf === 'string' ? rawCf : '')).trim();
    if (cfIp && net.isIP(cfIp)) return normalizeIp(cfIp);
  }

  if (hopCount > 0) {
    const rawXff = req?.headers?.['x-forwarded-for'];
    const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : (typeof rawXff === 'string' ? rawXff : '');
    if (xffStr) {
      const parts = xffStr.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length >= hopCount) {
        const candidate = parts[parts.length - hopCount];
        if (candidate && net.isIP(candidate)) return normalizeIp(candidate);
      }
    }
  }

  const fallback = String(req?.socket?.remoteAddress || '').trim();
  if (!fallback) return 'unknown';
  return net.isIP(fallback) ? normalizeIp(fallback) : fallback;
}

function getClientIp(req, trustProxy) {
  const tp = trustProxy !== undefined ? trustProxy : req?.app?.get?.('trust proxy');
  return getTrustedClientIp(req, tp);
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
  parseTrustProxyHops,
  getTrustedClientIp,
  getClientIp,
  getSafeBaseUrl,
  createRateLimiter,
};
