'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const { Chess } = require('chess.js');

const {
  Store,
  makeToken,
  STANDARD_START_FEN,
  countPositionOccurrences,
  buildGamePgn,
} = require('./store');
const { EnginePool } = require('./engine-pool');
const {
  securityHeaders,
  tokensEqual,
  sanitizeText,
  sanitizeHexColor,
  sanitizeAnnotations,
  parseTrustProxyHops,
  getTrustedClientIp,
  getSafeBaseUrl,
  createRateLimiter,
} = require('./security');
const {
  LEVELS,
  evaluateWhite,
  evaluateFenFast,
  chooseBestMove,
  classifyMoveQuality,
  getAsciiBoard,
  getCapturedPieces,
} = require('./engine');
const { buildAgentsMarkdown, buildOpenApiSpec } = require('./docs');

const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TRUST_PROXY_HOPS = parseTrustProxyHops(process.env.TRUST_PROXY);
const TRUST_PROXY = TRUST_PROXY_HOPS > 0;
const TRUST_CF_CONNECTING_IP = process.env.TRUST_CF_CONNECTING_IP === '1' || process.env.TRUST_CF_CONNECTING_IP === 'true';
const MAX_CONCURRENT_DEMOS = Number(process.env.MAX_CONCURRENT_DEMOS || 8);
const MAX_WS_PER_IP = Number(process.env.MAX_WS_PER_IP || 20);
const MAX_WS_GLOBAL = Number(process.env.MAX_WS_GLOBAL || 500);
const WS_MSG_BURST = Math.max(1, Number(process.env.WS_MSG_BURST) || 20);
const WS_MSG_RATE_PER_SEC = Math.max(1, Number(process.env.WS_MSG_RATE_PER_SEC) || 10);
const MAX_SSE_PER_IP = Number(process.env.MAX_SSE_PER_IP || 10);
const MAX_WAIT_PER_IP = Number(process.env.MAX_WAIT_PER_IP || 20);

const TEXT_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

const BINARY_MIME_TYPES = {
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Dynamic content-hashed static asset cache (Cloudflare-friendly cache busting)
// - Hashed URLs (/js/app.<hash>.js, /styles.<hash>.css, /assets/hero.<hash>.avif)
//   are served with 1-year immutable caching for maximum edge/browser speed.
// - HTML & unhashed fallback URLs send CDN-Cache-Control: no-store so Cloudflare
//   always serves the latest manifest immediately after any deploy without purging.
const staticCache = new Map();
const assetManifest = new Map(); // originalUrl -> hashedUrl

function makeHashedUrl(urlPath, buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
  const ext = path.extname(urlPath);
  const base = urlPath.slice(0, -ext.length);
  return `${base}.${hash}${ext}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteAssetRefs(text, manifest) {
  if (!manifest.size) return text;
  // Sort longest paths first so prefixes never collide
  const keys = Array.from(manifest.keys()).sort((a, b) => b.length - a.length);
  let out = text;
  for (const orig of keys) {
    const hashed = manifest.get(orig);
    // Match exact asset path delimited by quotes, whitespace, commas, or parens
    const re = new RegExp(`(?<=['"(\`\\s,])${escapeRegExp(orig)}(?=['")\`\\s,;?#])`, 'g');
    out = out.replace(re, hashed);
  }
  return out;
}

function collectPublicFiles(dir, prefix = '', out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const urlPath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) collectPublicFiles(full, urlPath, out);
    else out.push({ full, urlPath, ext: path.extname(entry.name).toLowerCase() });
  }
  return out;
}

function registerStaticAsset(urlPath, buf, contentType, { compressible, hashedUrl = null }) {
  const etag = `"${crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 16)}"`;
  const br = compressible
    ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
    : null;
  const gzip = compressible ? zlib.gzipSync(buf, { level: 9 }) : null;

  // Unhashed URL (or HTML): revalidate & never cache at CDN edge
  staticCache.set(urlPath, {
    raw: buf,
    br,
    gzip,
    etag,
    contentType,
    compressible,
    cacheControl: 'no-cache, must-revalidate',
    cdnCacheControl: 'no-store',
  });

  // Content-hashed URL: 1-year immutable browser + Cloudflare edge cache
  if (hashedUrl) {
    assetManifest.set(urlPath, hashedUrl);
    staticCache.set(hashedUrl, {
      raw: buf,
      br,
      gzip,
      etag,
      contentType,
      compressible,
      cacheControl: 'public, max-age=31536000, immutable',
      cdnCacheControl: null,
    });
  }
}

function buildStaticCache(dir) {
  const files = collectPublicFiles(dir);
  const binaries = [];
  const vendorAndCss = [];
  const appScripts = [];
  const htmlFiles = [];
  const staticTxtFiles = [];

  for (const f of files) {
    if (BINARY_MIME_TYPES[f.ext]) binaries.push(f);
    else if (f.ext === '.html') htmlFiles.push(f);
    else if (f.ext === '.txt') {
      if (f.urlPath !== '/robots.txt') staticTxtFiles.push(f);
    }
    else if (TEXT_MIME_TYPES[f.ext]) {
      if (f.urlPath.startsWith('/vendor/') || f.ext === '.css') vendorAndCss.push(f);
      else appScripts.push(f);
    }
  }

  // Pass 1: Binary assets (images, fonts) -> hashed first so JS/CSS can reference them
  for (const f of binaries) {
    const raw = fs.readFileSync(f.full);
    const hashedUrl = makeHashedUrl(f.urlPath, raw);
    registerStaticAsset(f.urlPath, raw, BINARY_MIME_TYPES[f.ext], { compressible: false, hashedUrl });
  }

  // Pass 2a: Vendor JS & CSS (rewrite any binary refs before hashing)
  for (const f of vendorAndCss) {
    const rewritten = rewriteAssetRefs(fs.readFileSync(f.full, 'utf8'), assetManifest);
    const buf = Buffer.from(rewritten, 'utf8');
    const hashedUrl = makeHashedUrl(f.urlPath, buf);
    registerStaticAsset(f.urlPath, buf, TEXT_MIME_TYPES[f.ext], { compressible: true, hashedUrl });
  }

  // Pass 2b: App JS (boot.js imports /vendor/chess.js, app.js references /assets/*)
  for (const f of appScripts) {
    const rewritten = rewriteAssetRefs(fs.readFileSync(f.full, 'utf8'), assetManifest);
    const buf = Buffer.from(rewritten, 'utf8');
    const hashedUrl = makeHashedUrl(f.urlPath, buf);
    registerStaticAsset(f.urlPath, buf, TEXT_MIME_TYPES[f.ext], { compressible: true, hashedUrl });
  }

  // Pass 3: HTML entrypoints (rewrite all CSS/JS refs to their content-hashed URLs)
  for (const f of htmlFiles) {
    const rewritten = rewriteAssetRefs(fs.readFileSync(f.full, 'utf8'), assetManifest);
    const buf = Buffer.from(rewritten, 'utf8');
    registerStaticAsset(f.urlPath, buf, TEXT_MIME_TYPES[f.ext], { compressible: true, hashedUrl: null });
  }

  // Pass 4: Plain-text root metadata files (e.g. robots.txt), served unhashed as text/plain
  for (const f of staticTxtFiles) {
    const buf = fs.readFileSync(f.full);
    registerStaticAsset(f.urlPath, buf, TEXT_MIME_TYPES[f.ext], { compressible: true, hashedUrl: null });
  }
}
buildStaticCache(PUBLIC_DIR);

function sendCachedStatic(req, res, asset) {
  if (req.headers['if-none-match'] === asset.etag) {
    res.status(304).end();
    return;
  }
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('ETag', asset.etag);
  res.setHeader('Cache-Control', asset.cacheControl);
  if (asset.cdnCacheControl) {
    res.setHeader('CDN-Cache-Control', asset.cdnCacheControl);
    res.setHeader('Cloudflare-CDN-Cache-Control', asset.cdnCacheControl);
  }

  let payload = asset.raw;
  if (asset.compressible) {
    res.setHeader('Vary', 'Accept-Encoding');
    if (acceptEnc.includes('br') && asset.br && asset.br.length < asset.raw.length) {
      res.setHeader('Content-Encoding', 'br');
      payload = asset.br;
    } else if (acceptEnc.includes('gzip') && asset.gzip && asset.gzip.length < asset.raw.length) {
      res.setHeader('Content-Encoding', 'gzip');
      payload = asset.gzip;
    }
  }
  res.setHeader('Content-Length', payload.length);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(payload);
}

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', TRUST_PROXY_HOPS);
app.use(securityHeaders);
app.use(['/api', '/agents.md'], cors());
app.use(express.json({ limit: '32kb' }));

// Per-IP rate limiters (tunable via env for stress benchmarks)
const rlCreate = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_CREATE || 25), message: 'Too many games created; slow down.' });
const rlDuel = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_DUEL || 6), message: 'Too many demo duels started; slow down.' });
const rlHint = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_HINT || 20), message: 'Too many engine hint requests; slow down.' });
const rlMove = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_MOVE || 240), message: 'Too many moves submitted; slow down.' });
const rlMutate = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_MUTATE || 40), message: 'Too many match control requests; slow down.' });
const rlRead = createRateLimiter({ windowMs: 60_000, max: Number(process.env.RL_READ || 600), message: 'Too many API requests; slow down.' });

// Lightweight response-time header + fast Brotli/Gzip API compression
const COMPRESSIBLE_RE = /^(application\/(json|javascript)|text\/(html|css|plain|markdown|javascript))/i;
const BR_FAST_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
app.use((req, res, next) => {
  const start = performance.now();
  const origWriteHead = res.writeHead;
  res.writeHead = function (...args) {
    if (!res.headersSent) {
      const ms = (performance.now() - start).toFixed(2);
      try { res.setHeader('X-Response-Time', `${ms}ms`); } catch (_) {}
    }
    return origWriteHead.apply(this, args);
  };

  if (req.path.endsWith('/events') || req.headers['accept'] === 'text/event-stream') {
    return next();
  }
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  const useBr = acceptEnc.includes('br');
  const useGzip = acceptEnc.includes('gzip');
  if (!useBr && !useGzip) return next();

  const origSend = res.send.bind(res);
  res.send = (body) => {
    if (res.headersSent || body === undefined || body === null) return origSend(body);
    if (res.getHeader('Content-Encoding')) return origSend(body);
    let buf = null;
    if (Buffer.isBuffer(body)) buf = body;
    else if (typeof body === 'string') buf = Buffer.from(body);
    else if (typeof body === 'object') {
      if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
      buf = Buffer.from(JSON.stringify(body));
    }
    const ct = String(res.getHeader('Content-Type') || '');
    if (buf && buf.length >= 1024 && COMPRESSIBLE_RE.test(ct)) {
      if (useBr) {
        zlib.brotliCompress(buf, BR_FAST_OPTS, (err, zipped) => {
          if (err || res.headersSent) return origSend(body);
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', zipped.length);
          res.end(zipped);
        });
      } else {
        zlib.gzip(buf, { level: 4 }, (err, zipped) => {
          if (err || res.headersSent) return origSend(body);
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', zipped.length);
          res.end(zipped);
        });
      }
      return res;
    }
    return origSend(body);
  };
  next();
});

const server = http.createServer(app);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
const store = new Store();
const enginePool = new EnginePool();
enginePool.warmup(2); // Keep 2 lightweight workers warm for zero cold-start latency

// Prune old finished/abandoned games on startup and hourly to bound SQLite growth
try { store.pruneOldGames(); } catch (_) {}
const pruneInterval = setInterval(() => {
  try {
    if (store.pruneOldGames() > 0) invalidateSitemapCache();
  } catch (_) {}
}, 3600_000);
if (pruneInterval.unref) pruneInterval.unref();

const wsIpCounts = new Map();
const sseIpCounts = new Map();
const waitIpCounts = new Map();
function bumpIpCount(map, ip, delta) {
  const next = (map.get(ip) || 0) + delta;
  if (next <= 0) map.delete(ip);
  else map.set(ip, next);
  return next;
}

// Bounded response cache for hot read endpoints (invalidated when game.updatedAtMs / moveCount changes)
const RESP_CACHE_MAX = 128;
const responseCache = new Map();
function sendCachedJsonResponse(req, res, cacheKey, versionKey, buildFn) {
  let entry = responseCache.get(cacheKey);
  if (!entry || entry.version !== versionKey) {
    const raw = Buffer.from(JSON.stringify(buildFn()));
    const br = raw.length >= 1024 ? zlib.brotliCompressSync(raw, BR_FAST_OPTS) : null;
    const gzip = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 4 }) : null;
    entry = { version: versionKey, raw, br, gzip };
    if (responseCache.size >= RESP_CACHE_MAX) {
      responseCache.delete(responseCache.keys().next().value);
    }
    responseCache.set(cacheKey, entry);
  } else {
    responseCache.delete(cacheKey);
    responseCache.set(cacheKey, entry);
  }

  const acceptEnc = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  let payload = entry.raw;
  if (entry.br && acceptEnc.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Vary', 'Accept-Encoding');
    payload = entry.br;
  } else if (entry.gzip && acceptEnc.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    payload = entry.gzip;
  }
  res.setHeader('Content-Length', payload.length);
  res.end(payload);
}

// Bounded FEN position cache avoids repeated new Chess() + move generation on hot reads
const FEN_CACHE_MAX = 2048;
const fenCache = new Map();
function computeFenMeta(fen, chess, evalOverride, needAscii = false) {
  const legalVerbose = chess.moves({ verbose: true });
  const inCheck = chess.isCheck();
  const isCheckmate = legalVerbose.length === 0 && inCheck;
  const isStalemate = legalVerbose.length === 0 && !inCheck;
  const isInsufficient = !isCheckmate && !isStalemate && chess.isInsufficientMaterial();
  const isDraw = isStalemate || isInsufficient || chess.isDrawByFiftyMoves();
  const evalCpWhite = isCheckmate
    ? (chess.turn() === 'w' ? -99999 : 99999)
    : isDraw
      ? 0
      : (evalOverride !== undefined ? evalOverride : evaluateFenFast(fen));
  return {
    legalMoves: legalVerbose.map((m) => m.san),
    legalUci: legalVerbose.map((m) => m.from + m.to + (m.promotion || '')),
    inCheck,
    isCheckmate,
    isStalemate,
    isInsufficient,
    isDraw,
    captured: getCapturedPieces(chess),
    evalCpWhite,
    ascii: needAscii ? getAsciiBoard(chess) : null,
  };
}

function getFenMeta(fen, needAscii = false) {
  let meta = fenCache.get(fen);
  if (!meta) {
    const chess = new Chess(fen);
    meta = computeFenMeta(fen, chess, undefined, needAscii);
    if (fenCache.size >= FEN_CACHE_MAX) {
      fenCache.delete(fenCache.keys().next().value);
    }
    fenCache.set(fen, meta);
  } else {
    fenCache.delete(fen);
    fenCache.set(fen, meta);
    if (needAscii && meta.ascii === null) {
      meta.ascii = getAsciiBoard(new Chess(fen));
    }
  }
  return meta;
}

function seedFenMeta(fen, chess, evalOverride) {
  const meta = computeFenMeta(fen, chess, evalOverride, false);
  if (fenCache.size >= FEN_CACHE_MAX) {
    fenCache.delete(fenCache.keys().next().value);
  }
  fenCache.set(fen, meta);
  return meta;
}

// Track active engine timers & SSE/WS subscribers & long-poll waiters
const engineTimers = new Map();
const sseClients = new Map(); // gameId -> Set(res)
const sseCleanupFns = new WeakMap(); // res -> idempotent cleanup fn
const turnWaiters = new Map(); // gameId -> Set({ forSide, resolve, timer })

const TIME_CONTROLS = {
  unlimited: { initialMs: 0, incrementMs: 0, label: 'Unlimited' },
  bullet: { initialMs: 60_000, incrementMs: 1_000, label: 'Bullet 1+1' },
  blitz: { initialMs: 180_000, incrementMs: 2_000, label: 'Blitz 3+2' },
  rapid: { initialMs: 600_000, incrementMs: 5_000, label: 'Rapid 10+5' },
  classical: { initialMs: 1_800_000, incrementMs: 0, label: 'Classical 30+0' },
};

function getBaseUrl(req) {
  return getSafeBaseUrl(req, PORT, TRUST_PROXY);
}

function extractToken(req) {
  return (
    req.headers['x-seat-token'] ||
    req.headers['x-game-token'] ||
    (req.body && typeof req.body.token === 'string' ? req.body.token : null) ||
    null
  );
}

function isAdminRequest(req) {
  const adminKey = process.env.ADMIN_API_KEY;
  if (!adminKey) return false;
  return tokensEqual(String(req.headers['x-admin-key'] || ''), adminKey);
}

function matchGameToken(game, token) {
  if (!token || typeof token !== 'string') return null;
  if (game.players.white.token && tokensEqual(token, game.players.white.token)) return 'white';
  if (game.players.black.token && tokensEqual(token, game.players.black.token)) return 'black';
  if (game.creatorToken && tokensEqual(token, game.creatorToken)) return 'creator';
  return null;
}

function authorizeMove(game, token, isAdmin = false) {
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  const otherSide = activeSide === 'white' ? 'black' : 'white';
  const activeSeat = game.players[activeSide];
  if (isAdmin) return { ok: true };

  if (activeSeat.type === 'engine') {
    if (token && game.creatorToken && tokensEqual(token, game.creatorToken)) return { ok: true };
    return { ok: false, status: 409, error: 'Engine turn in progress', turn: activeSide };
  }

  if (activeSeat.token) {
    if (!token) {
      return { ok: false, status: 401, error: 'Seat token required (pass x-seat-token header or token field)' };
    }
    if (tokensEqual(token, activeSeat.token)) return { ok: true };
    if (game.creatorToken && tokensEqual(token, game.creatorToken)) return { ok: true };
    if (game.players[otherSide].token && tokensEqual(token, game.players[otherSide].token)) {
      return { ok: false, status: 409, error: `Not your turn. Currently ${activeSide} to move.`, turn: activeSide };
    }
    return { ok: false, status: 403, error: 'Invalid seat token' };
  }
  return { ok: true };
}

function getEffectiveClocks(game) {
  const clocks = { white: game.clocks.white, black: game.clocks.black };
  if (
    game.status === 'active' &&
    game.timeControl.initialMs > 0 &&
    game.clocks.lastTickAt &&
    game.moveHistory &&
    game.moveHistory.length > 0
  ) {
    const elapsed = Math.max(0, Date.now() - game.clocks.lastTickAt);
    const activeSide = game.turn === 'w' ? 'white' : 'black';
    clocks[activeSide] = Math.max(0, clocks[activeSide] - elapsed);
  }
  return clocks;
}

function sanitizePlayer(p, includeToken = false) {
  const out = {
    name: p.name,
    type: p.type,
    model: p.model,
    color: p.color,
    joined: p.joined,
    openHarness: p.openHarness !== false,
  };
  if (includeToken && p.token) out.token = p.token;
  return out;
}

function buildPublicGame(game, includeTokens = false) {
  const meta = getFenMeta(game.fen, false);
  const isRepetition = game.endReason === 'repetition' || countPositionOccurrences(game, game.fen) >= 3;
  const evalCpWhite = game.moveHistory.length
    ? game.moveHistory[game.moveHistory.length - 1].evalCpWhite
    : meta.evalCpWhite;
  return {
    id: game.id,
    title: game.title,
    mode: game.mode,
    status: game.status,
    result: game.result,
    endReason: game.endReason,
    winner: game.winner,
    fen: game.fen,
    startFen: game.startFen || game.initialFen || STANDARD_START_FEN,
    unrated: Boolean(game.unrated),
    pgn: game.pgn,
    turn: game.turn,
    inCheck: meta.inCheck,
    isCheckmate: meta.isCheckmate,
    isStalemate: meta.isStalemate,
    isDraw: meta.isDraw || isRepetition,
    timeControl: game.timeControl,
    clocks: getEffectiveClocks(game),
    players: {
      white: sanitizePlayer(game.players.white, includeTokens),
      black: sanitizePlayer(game.players.black, includeTokens),
    },
    engineLevel: game.engineLevel,
    moveCount: game.moveHistory.length,
    lastMove: game.moveHistory.length ? game.moveHistory[game.moveHistory.length - 1] : null,
    evalCpWhite,
    captured: meta.captured,
    drawOffer: game.drawOffer,
    moveHistory: game.moveHistory,
    legalMoves: meta.legalMoves,
    legalUci: meta.legalUci,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

function buildCompactState(game) {
  const meta = getFenMeta(game.fen, true);
  const lastMove = game.moveHistory.length ? game.moveHistory[game.moveHistory.length - 1] : null;
  return {
    id: game.id,
    title: game.title,
    status: game.status,
    turn: game.turn === 'w' ? 'white' : 'black',
    turnCode: game.turn,
    moveNumber: Math.floor(game.moveHistory.length / 2) + 1,
    ply: game.moveHistory.length,
    fen: game.fen,
    startFen: game.startFen || game.initialFen || STANDARD_START_FEN,
    unrated: Boolean(game.unrated),
    ascii: meta.ascii,
    inCheck: meta.inCheck,
    result: game.result,
    endReason: game.endReason,
    winner: game.winner,
    drawOffer: game.drawOffer,
    evalCpWhite: lastMove ? lastMove.evalCpWhite : meta.evalCpWhite,
    lastMove: lastMove
      ? {
          san: lastMove.san,
          uci: lastMove.uci,
          from: lastMove.from,
          to: lastMove.to,
          color: lastMove.color,
          thought: lastMove.thought,
        }
      : null,
    players: {
      white: { name: game.players.white.name, type: game.players.white.type, joined: game.players.white.joined },
      black: { name: game.players.black.name, type: game.players.black.type, joined: game.players.black.joined },
    },
    clocks: getEffectiveClocks(game),
    legalMoves: meta.legalMoves,
    legalUci: meta.legalUci,
  };
}

function hasSubscribers(gameId, event) {
  const sseSet = sseClients.get(gameId);
  if (sseSet && sseSet.size > 0) return true;
  if (wss.clients.size > 0) {
    const isLobbyEvent = event === 'lobby:update';
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (isLobbyEvent || (gameId && client._gameId === gameId)) return true;
    }
  }
  return false;
}

function broadcast(gameId, event, payload) {
  if (!hasSubscribers(gameId, event)) return;
  const msg = JSON.stringify({ event, gameId, payload, ts: Date.now() });
  const isLobbyEvent = event === 'lobby:update';

  // WebSocket clients: unsubscribed sockets only receive lobby:update
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (isLobbyEvent || (gameId && client._gameId === gameId)) {
      try {
        client.send(msg);
      } catch (_) {}
    }
  }

  // SSE clients
  const set = sseClients.get(gameId);
  if (set) {
    for (const res of set) {
      if (res.writableEnded || res.destroyed) continue;
      try {
        res.write(`event: ${event}\ndata: ${msg}\n\n`);
      } catch (_) {}
    }
  }
}

function notifyWaiters(game) {
  const set = turnWaiters.get(game.id);
  if (!set || set.size === 0) return;
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  for (const waiter of Array.from(set)) {
    if (game.status === 'finished' || !waiter.forSide || waiter.forSide === activeSide) {
      clearTimeout(waiter.timer);
      set.delete(waiter);
      waiter.resolve(buildCompactState(game));
    }
  }
  if (set.size === 0 && turnWaiters.get(game.id) === set) {
    turnWaiters.delete(game.id);
  }
}

function clearEngineTimer(gameId) {
  const t = engineTimers.get(gameId);
  if (t) {
    clearTimeout(t);
    engineTimers.delete(gameId);
  }
}

function flagGameTimeout(game, timedOutSide, now = Date.now()) {
  const oppSide = timedOutSide === 'white' ? 'black' : 'white';
  clearEngineTimer(game.id);
  game.clocks[timedOutSide] = 0;
  game.clocks.lastTickAt = null;
  game.status = 'finished';
  game.winner = oppSide;
  game.result = oppSide === 'white' ? '1-0' : '0-1';
  game.endReason = 'timeout';
  game.drawOffer = null;
  game.updatedAt = new Date(now).toISOString();
  game.updatedAtMs = now;
  game.pgn = buildGamePgn(game);
  store.save(game);
  store.recordResult(game);
  invalidateSitemapCache();

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  if (!game.unlisted && hasSubscribers(game.id, 'lobby:update')) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  notifyWaiters(game);
  return pub;
}

function checkActiveTimeout(game, now = Date.now()) {
  if (!game || game.status !== 'active') return null;
  if (!game.timeControl || game.timeControl.initialMs <= 0) return null;
  if (!game.moveHistory || game.moveHistory.length === 0) return null;
  if (!game.clocks || !game.clocks.lastTickAt) return null;
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  const elapsed = Math.max(0, now - game.clocks.lastTickAt);
  if (game.clocks[activeSide] - elapsed <= 0) {
    return flagGameTimeout(game, activeSide, now);
  }
  return null;
}

function applyGameMove(game, moveInput, meta = {}) {
  const now = Date.now();
  // Check timeout before validating or mutating state so post-flag moves are never committed
  const timedOutGame = checkActiveTimeout(game, now);
  if (timedOutGame) {
    return { timedOut: true, game: timedOutGame };
  }

  const prevEval = game.moveHistory.length
    ? game.moveHistory[game.moveHistory.length - 1].evalCpWhite
    : (fenCache.get(game.fen)?.evalCpWhite ?? evaluateFenFast(game.fen));
  const chess = new Chess(game.fen);
  let moveObj = null;

  try {
    if (typeof moveInput === 'string') {
      const cleaned = moveInput.trim();
      // Try SAN first
      try {
        moveObj = chess.move(cleaned);
      } catch (_) {
        moveObj = null;
      }
      // Try UCI (e.g. e2e4 or e7e8q)
      if (!moveObj && /^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(cleaned)) {
        const from = cleaned.slice(0, 2).toLowerCase();
        const to = cleaned.slice(2, 4).toLowerCase();
        const promotion = cleaned[4] ? cleaned[4].toLowerCase() : undefined;
        moveObj = chess.move({ from, to, promotion });
      }
    } else if (moveInput && typeof moveInput === 'object') {
      moveObj = chess.move({
        from: moveInput.from,
        to: moveInput.to,
        promotion: moveInput.promotion || undefined,
      });
    }
  } catch (err) {
    moveObj = null;
  }

  if (!moveObj) {
    return { error: 'Illegal move', legalMoves: chess.moves(), legalUci: chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || '')) };
  }

  // Update clock for mover (clocks start ticking after move 1 completes)
  const moverSide = moveObj.color === 'w' ? 'white' : 'black';
  if (game.timeControl.initialMs > 0) {
    if (game.clocks.lastTickAt && game.moveHistory.length > 0) {
      const elapsed = Math.max(0, now - game.clocks.lastTickAt);
      game.clocks[moverSide] = Math.max(0, game.clocks[moverSide] - elapsed) + (game.timeControl.incrementMs || 0);
    }
    game.clocks.lastTickAt = now;
  } else {
    game.clocks.lastTickAt = null;
  }

  // Eval & quality (single-pass legal move generation via seedFenMeta)
  const afterFen = chess.fen();
  const postMeta = seedFenMeta(afterFen, chess, meta.evalCpWhite);
  const evalCpWhite = postMeta.evalCpWhite;
  const quality = meta.quality || classifyMoveQuality(prevEval, evalCpWhite, moveObj.color);

  const entry = {
    ply: game.moveHistory.length + 1,
    san: moveObj.san,
    uci: moveObj.from + moveObj.to + (moveObj.promotion || ''),
    from: moveObj.from,
    to: moveObj.to,
    color: moveObj.color,
    piece: moveObj.piece,
    captured: moveObj.captured || null,
    promotion: moveObj.promotion || null,
    flags: moveObj.flags,
    fen: afterFen,
    thought: meta.thought ? String(meta.thought).slice(0, 420) : '',
    confidence: typeof meta.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(meta.confidence))) : null,
    thinkTimeMs: typeof meta.thinkTimeMs === 'number' ? Math.round(meta.thinkTimeMs * 10) / 10 : 0,
    evalCpWhite,
    quality,
    inCheck: postMeta.inCheck,
    timestamp: new Date(now).toISOString(),
  };

  game.fen = afterFen;
  game.turn = chess.turn();
  game.moveHistory.push(entry);
  game.drawOffer = null;
  game.updatedAt = entry.timestamp;
  game.updatedAtMs = now;

  // Check game termination
  if (postMeta.isCheckmate) {
    game.status = 'finished';
    game.winner = moverSide;
    game.result = moverSide === 'white' ? '1-0' : '0-1';
    game.endReason = 'checkmate';
    game.clocks.lastTickAt = null;
  } else if (postMeta.isStalemate) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'stalemate';
    game.clocks.lastTickAt = null;
  } else if (countPositionOccurrences(game, afterFen) >= 3) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'repetition';
    game.clocks.lastTickAt = null;
  } else if (postMeta.isInsufficient) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'insufficient_material';
    game.clocks.lastTickAt = null;
  } else if (postMeta.isDraw) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'fifty_move_rule';
    game.clocks.lastTickAt = null;
  } else if (game.status === 'waiting') {
    game.status = 'active';
  }

  game.pgn = buildGamePgn(game);
  store.appendMove(game, entry);
  if (game.status === 'finished') {
    store.recordResult(game);
    invalidateSitemapCache();
  }

  const pub = buildPublicGame(game, false);
  if (hasSubscribers(game.id, 'game:move')) {
    const patch = {
      id: pub.id,
      title: pub.title,
      status: pub.status,
      result: pub.result,
      endReason: pub.endReason,
      winner: pub.winner,
      fen: pub.fen,
      pgn: pub.pgn,
      turn: pub.turn,
      inCheck: pub.inCheck,
      isCheckmate: pub.isCheckmate,
      isStalemate: pub.isStalemate,
      isDraw: pub.isDraw,
      clocks: pub.clocks,
      evalCpWhite: pub.evalCpWhite,
      captured: pub.captured,
      drawOffer: pub.drawOffer,
      moveCount: pub.moveCount,
      lastMove: pub.lastMove,
      updatedAt: pub.updatedAt,
    };
    broadcast(game.id, 'game:move', { move: entry, patch });
  }
  if (!game.unlisted && hasSubscribers(game.id, 'lobby:update')) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  notifyWaiters(game);

  if (game.status === 'active') {
    maybeScheduleEngineMove(game);
  } else {
    clearEngineTimer(game.id);
  }

  return { move: entry, game: pub };
}

function maybeScheduleEngineMove(game) {
  clearEngineTimer(game.id);
  if (game.status !== 'active') return;
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  const player = game.players[activeSide];
  if (!player || player.type !== 'engine') return;

  const delay = game.mode === 'demo' ? 450 : 110;
  broadcast(game.id, 'game:thinking', { side: activeSide, name: player.name });

  const timer = setTimeout(async () => {
    engineTimers.delete(game.id);
    const live = store.getGame(game.id);
    if (!live || live.status !== 'active') return;
    const turnSide = live.turn === 'w' ? 'white' : 'black';
    if (live.players[turnSide].type !== 'engine') return;

    const fenSnap = live.fen;
    const level = live.players[turnSide].level || live.engineLevel || 'club';
    let best = null;
    try {
      best = await enginePool.chooseBestMoveAsync(fenSnap, level);
    } catch (_) {
      best = chooseBestMove(fenSnap, level);
    }
    if (!best) return;
    // Re-check live state after async worker search
    const current = store.getGame(game.id);
    if (!current || current.status !== 'active' || current.fen !== fenSnap) return;
    applyGameMove(current, best.san, {
      thought: best.thought,
      confidence: best.confidence,
      thinkTimeMs: best.thinkTimeMs,
      evalCpWhite: best.evalCpWhite,
      quality: best.quality,
    });
  }, delay);

  engineTimers.set(game.id, timer);
}

function summarizeGame(game) {
  const history = game.moveHistory;
  const moveCount = game.moveCount !== undefined && !history ? game.moveCount : (history ? history.length : 0);
  const lastSan = history && history.length ? history[history.length - 1].san : (game.lastSan || null);
  return {
    id: game.id,
    title: game.title,
    mode: game.mode,
    status: game.status,
    result: game.result,
    endReason: game.endReason,
    winner: game.winner,
    fen: game.fen,
    unrated: Boolean(game.unrated),
    turn: game.turn,
    moveCount,
    engineLevel: game.engineLevel,
    timeControl: game.timeControl,
    players: {
      white: { name: game.players.white.name, type: game.players.white.type, model: game.players.white.model, color: game.players.white.color },
      black: { name: game.players.black.name, type: game.players.black.type, model: game.players.black.model, color: game.players.black.color },
    },
    lastSan,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

// ---------- Documentation & Health ----------
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'Aurelia Chess', version: '1.0.0', uptimeSec: Math.round(process.uptime()) });
});

app.get('/agents.md', (req, res) => {
  res.type('text/markdown; charset=utf-8').send(buildAgentsMarkdown(getBaseUrl(req)));
});

app.get('/api/agents/docs', (req, res) => {
  res.type('text/markdown; charset=utf-8').send(buildAgentsMarkdown(getBaseUrl(req)));
});

app.get('/api/openapi.json', (req, res) => {
  res.json(buildOpenApiSpec(getBaseUrl(req)));
});

// ---------- Game CRUD ----------
app.get('/api/games', rlRead, (req, res) => {
  const statusFilter = ['active', 'waiting', 'finished'].includes(req.query.status) ? req.query.status : null;
  const games = store.listGames(60, statusFilter);
  res.json({ games: games.map(summarizeGame) });
});

app.post('/api/games', rlCreate, async (req, res) => {
  const body = req.body || {};
  const mode = ['agent_vs_engine', 'agent_vs_agent', 'human_vs_engine', 'human_vs_agent', 'demo'].includes(body.mode)
    ? body.mode
    : 'agent_vs_engine';
  if (mode === 'demo' && store.countActiveByMode('demo') >= MAX_CONCURRENT_DEMOS) {
    return res.status(429).json({ error: 'Maximum concurrent demo duels reached; try again shortly.' });
  }
  const engineLevel = LEVELS[body.engineLevel] ? body.engineLevel : 'club';
  const tc = TIME_CONTROLS[body.timeControl] || TIME_CONTROLS.unlimited;

  const hasFen = body.fen !== undefined && body.fen !== null && !(typeof body.fen === 'string' && body.fen.trim() === '');
  const hasPgn = body.pgn !== undefined && body.pgn !== null && !(typeof body.pgn === 'string' && body.pgn.trim() === '');
  if (hasFen && hasPgn) {
    return res.status(400).json({ error: 'Cannot specify both fen and pgn; provide only one starting input' });
  }

  let startFen = null;
  let currentFen = null;
  let importedHistory = null;
  let forceUnrated = false;

  if (hasFen) {
    if (typeof body.fen !== 'string') {
      return res.status(400).json({ error: 'Invalid FEN: expected a string' });
    }
    const candidate = body.fen.trim();
    if (candidate.length > 128) {
      return res.status(400).json({ error: 'Invalid FEN: string too long' });
    }
    let parsed;
    try {
      parsed = new Chess(candidate);
    } catch (err) {
      const detail = String(err.message || 'could not parse position').replace(/^Invalid FEN:\s*/i, '');
      return res.status(400).json({ error: `Invalid FEN: ${detail}` });
    }
    if (parsed.isCheckmate() || parsed.isStalemate()) {
      return res.status(400).json({ error: 'Invalid starting FEN: position is already finished (checkmate or stalemate)' });
    }
    if (parsed.isInsufficientMaterial()) {
      return res.status(400).json({ error: 'Invalid starting FEN: position is already drawn (insufficient material)' });
    }
    if (parsed.isDrawByFiftyMoves()) {
      return res.status(400).json({ error: 'Invalid starting FEN: position is already drawn (50-move rule)' });
    }
    startFen = parsed.fen();
    currentFen = startFen;
  }

  if (hasPgn) {
    if (typeof body.pgn !== 'string') {
      return res.status(400).json({ error: 'Invalid PGN: expected a string' });
    }
    if (Buffer.byteLength(body.pgn, 'utf8') > 32 * 1024) {
      return res.status(400).json({ error: 'Invalid PGN: exceeds 32KB size limit' });
    }
    const candidatePgn = body.pgn.trim();
    const parsed = new Chess();
    try {
      parsed.loadPgn(candidatePgn);
    } catch (err) {
      const detail = String(err.message || 'could not parse PGN').replace(/^Invalid PGN:\s*/i, '');
      return res.status(400).json({ error: `Invalid PGN: ${detail}` });
    }
    const headers = parsed.getHeaders ? parsed.getHeaders() : {};
    const rawResultMatch = candidatePgn.match(/^\[Result\s+"([^"]*)"\]\s*$/im);
    const rawResultHeader = rawResultMatch ? rawResultMatch[1].trim() : '';
    const pgnResultHeader = String(headers.Result || '').trim();
    const finishedResult = ['1-0', '0-1', '1/2-1/2'].find((r) => r === pgnResultHeader || r === rawResultHeader);
    if (finishedResult) {
      return res.status(400).json({ error: `Invalid starting PGN: game is already finished (result ${finishedResult})` });
    }
    if (parsed.isCheckmate() || parsed.isStalemate()) {
      return res.status(400).json({ error: 'Invalid starting PGN: game is already finished (checkmate or stalemate)' });
    }
    if (parsed.isInsufficientMaterial()) {
      return res.status(400).json({ error: 'Invalid starting PGN: game is already finished (insufficient material draw)' });
    }
    if (parsed.isDrawByFiftyMoves()) {
      return res.status(400).json({ error: 'Invalid starting PGN: game is already finished (50-move rule draw)' });
    }
    if (parsed.isThreefoldRepetition()) {
      return res.status(400).json({ error: 'Invalid starting PGN: game is already finished (threefold repetition draw)' });
    }

    const verboseMoves = parsed.history({ verbose: true });
    if (verboseMoves.length > 600) {
      return res.status(400).json({ error: 'Invalid PGN: exceeds maximum length of 600 plies' });
    }
    startFen = verboseMoves.length > 0 ? verboseMoves[0].before : parsed.fen();
    currentFen = parsed.fen();
    forceUnrated = true;

    const nowIso = new Date().toISOString();
    const fensToEval = [startFen, ...verboseMoves.map((m) => m.after)];
    const evals = await enginePool.evaluateFensAsync(fensToEval);
    let prevEval = evals[0];
    importedHistory = verboseMoves.map((m, idx) => {
      const evalCpWhite = evals[idx + 1];
      const quality = classifyMoveQuality(prevEval, evalCpWhite, m.color);
      prevEval = evalCpWhite;
      return {
        ply: idx + 1,
        san: m.san,
        uci: m.from + m.to + (m.promotion || ''),
        from: m.from,
        to: m.to,
        color: m.color,
        piece: m.piece,
        captured: m.captured || null,
        promotion: m.promotion || null,
        flags: m.flags,
        fen: m.after,
        thought: '',
        confidence: null,
        thinkTimeMs: 0,
        evalCpWhite,
        quality,
        inCheck: m.san.includes('+') || m.san.includes('#'),
        timestamp: nowIso,
      };
    });
  }

  let agentSide = ['white', 'black', 'random'].includes(body.agentSide) ? body.agentSide : 'white';
  if (agentSide === 'random') {
    agentSide = Math.random() < 0.5 ? 'white' : 'black';
  }
  const oppSide = agentSide === 'white' ? 'black' : 'white';

  const agentName = sanitizeText(body.agentName, 40, 'External Agent');
  const agentModel = sanitizeText(body.agentModel, 48, 'REST / MCP Client');
  const humanName = sanitizeText(body.humanName, 40, 'You');
  const engineLabel = `Aurelia ${LEVELS[engineLevel].label}`;
  const unlisted = Boolean(body.unlisted);

  const seatCfg = { white: {}, black: {} };
  let humanSide = null;

  if (mode === 'human_vs_engine') {
    const hSide = body.humanSide === 'black' ? 'black' : body.humanSide === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : 'white';
    const eSide = hSide === 'white' ? 'black' : 'white';
    humanSide = hSide;
    seatCfg[hSide] = { name: humanName, type: 'human', model: 'Human Player', color: '#c9a45c', joined: true };
    seatCfg[eSide] = { name: engineLabel, type: 'engine', model: `AlphaBeta d${LEVELS[engineLevel].depth} (${LEVELS[engineLevel].elo})`, color: '#8fa998', joined: true, level: engineLevel };
  } else if (mode === 'human_vs_agent') {
    humanSide = oppSide;
    seatCfg[oppSide] = { name: humanName, type: 'human', model: 'Human Player', color: '#8fa998', joined: true };
    seatCfg[agentSide] = { name: agentName, type: 'agent', model: agentModel, color: '#c9a45c', joined: false, openHarness: true };
  } else if (mode === 'agent_vs_agent') {
    const hasWhiteName = Boolean(sanitizeText(body.whiteName, 40, ''));
    const hasBlackName = Boolean(sanitizeText(body.blackName, 40, ''));
    seatCfg.white = {
      name: sanitizeText(body.whiteName, 40, 'White Agent Seat'),
      type: 'agent',
      model: sanitizeText(body.whiteModel, 48, 'Open Seat'),
      color: sanitizeHexColor(body.whiteColor, '#c9a45c'),
      joined: hasWhiteName,
      openHarness: true,
    };
    seatCfg.black = {
      name: sanitizeText(body.blackName, 40, 'Black Agent Seat'),
      type: 'agent',
      model: sanitizeText(body.blackModel, 48, 'Open Seat'),
      color: sanitizeHexColor(body.blackColor, '#c97b63'),
      joined: hasBlackName,
      openHarness: true,
    };
  } else if (mode === 'demo') {
    const wLevel = LEVELS[body.whiteLevel] ? body.whiteLevel : 'strong';
    const bLevel = LEVELS[body.blackLevel] ? body.blackLevel : 'club';
    seatCfg.white = { name: sanitizeText(body.whiteName, 40, 'Solstice-4'), type: 'engine', model: `Aurelia ${LEVELS[wLevel].label}`, color: '#c9a45c', joined: true, level: wLevel };
    seatCfg.black = { name: sanitizeText(body.blackName, 40, 'Nocturne-9'), type: 'engine', model: `Aurelia ${LEVELS[bLevel].label}`, color: '#7b93b8', joined: true, level: bLevel };
  } else {
    // agent_vs_engine (default)
    seatCfg[agentSide] = { name: agentName, type: 'agent', model: agentModel, color: '#c9a45c', joined: true, openHarness: true };
    seatCfg[oppSide] = { name: engineLabel, type: 'engine', model: `AlphaBeta d${LEVELS[engineLevel].depth} (${LEVELS[engineLevel].elo})`, color: '#8fa998', joined: true, level: engineLevel };
  }

  if (mode === 'demo' && importedHistory && store.countActiveByMode('demo') >= MAX_CONCURRENT_DEMOS) {
    return res.status(429).json({ error: 'Maximum concurrent demo duels reached; try again shortly.' });
  }

  const game = store.createGame({
    title: sanitizeText(body.title, 80, `${seatCfg.white.name} vs ${seatCfg.black.name}`),
    mode,
    engineLevel,
    timeControl: tc,
    white: seatCfg.white,
    black: seatCfg.black,
    unlisted,
    ...(startFen ? { startFen } : {}),
    ...(currentFen ? { fen: currentFen } : {}),
    ...(importedHistory ? { moveHistory: importedHistory } : {}),
    ...(forceUnrated ? { unrated: true } : {}),
  });

  // Keep engine level metadata per side if set
  if (seatCfg.white.level) game.players.white.level = seatCfg.white.level;
  if (seatCfg.black.level) game.players.black.level = seatCfg.black.level;
  store.save(game);

  const baseUrl = getBaseUrl(req);
  const watchUrl = `${baseUrl}/game/${game.id}`;
  const agentSeatToken = mode === 'human_vs_engine'
    ? null
    : (game.players[agentSide]?.token || game.players.white?.token || game.players.black?.token || null);
  const humanSeatToken = humanSide ? game.players[humanSide]?.token || null : null;

  if (!game.unlisted) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  if (game.status === 'active') {
    maybeScheduleEngineMove(game);
  }

  res.status(201).json({
    id: game.id,
    watchUrl,
    apiUrl: `${baseUrl}/api/games/${game.id}`,
    stateUrl: `${baseUrl}/api/games/${game.id}/state`,
    agentsDocUrl: `${baseUrl}/agents.md`,
    unlisted: game.unlisted,
    unrated: Boolean(game.unrated),
    agentSide: mode === 'human_vs_engine' ? null : agentSide,
    humanSide,
    agentToken: agentSeatToken,
    humanToken: humanSeatToken,
    whiteToken: game.players.white.token || null,
    blackToken: game.players.black.token || null,
    creatorToken: game.creatorToken,
    game: buildPublicGame(game, false),
  });
});

app.get('/api/games/:id', rlRead, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const hasLiveClock = game.status === 'active' && game.timeControl.initialMs > 0;
  if (hasLiveClock) return res.json(buildPublicGame(game, false));
  const ver = `${game.updatedAtMs || game.updatedAt}:${game.moveHistory.length}:${game.status}`;
  sendCachedJsonResponse(req, res, `pub:${game.id}`, ver, () => buildPublicGame(game, false));
});

app.get('/api/games/:id/state', rlRead, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const hasLiveClock = game.status === 'active' && game.timeControl.initialMs > 0;
  if (hasLiveClock) return res.json(buildCompactState(game));
  const ver = `${game.updatedAtMs || game.updatedAt}:${game.moveHistory.length}:${game.status}`;
  sendCachedJsonResponse(req, res, `state:${game.id}`, ver, () => buildCompactState(game));
});

app.delete('/api/games/:id', rlMutate, (req, res) => {
  const gameId = req.params.id;
  if (gameId === 'opera1858') {
    return res.status(403).json({ error: 'Showcase game cannot be deleted' });
  }
  const game = store.getGame(gameId);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const token = extractToken(req);
  if (!isAdminRequest(req)) {
    if (!token) return res.status(401).json({ error: 'Creator token required to delete game (x-game-token)' });
    if (!game.creatorToken || !tokensEqual(token, game.creatorToken)) {
      return res.status(403).json({ error: 'Invalid creator token' });
    }
  }

  const wasUnlisted = Boolean(game.unlisted);
  const deletedSummary = { ...summarizeGame(game), status: 'deleted', deleted: true };

  clearEngineTimer(gameId);
  responseCache.delete(`pub:${gameId}`);
  responseCache.delete(`state:${gameId}`);
  invalidateGameHtmlCache(gameId);
  store.deleteGame(gameId);
  if (!wasUnlisted) invalidateSitemapCache();

  // Notify subscribed WS and SSE clients before closing SSE streams
  broadcast(gameId, 'game:deleted', { id: gameId, deleted: true });

  // Cleanly end active SSE streams and remove the map entry
  const sseSet = sseClients.get(gameId);
  if (sseSet) {
    sseClients.delete(gameId);
    for (const sseRes of Array.from(sseSet)) {
      try { sseRes.end(); } catch (_) {}
      const cleanup = sseCleanupFns.get(sseRes);
      if (cleanup) cleanup();
    }
  }

  // Detach subscribed WS clients from the deleted game
  for (const client of wss.clients) {
    if (client._gameId === gameId) {
      client._gameId = null;
    }
  }

  // Settle and clear pending /wait waiters immediately
  const waiterSet = turnWaiters.get(gameId);
  if (waiterSet) {
    turnWaiters.delete(gameId);
    for (const waiter of Array.from(waiterSet)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ error: 'Game not found', id: gameId, deleted: true }, 404);
    }
  }

  if (!wasUnlisted && hasSubscribers(gameId, 'lobby:update')) {
    broadcast(gameId, 'lobby:update', { id: gameId, deleted: true, summary: deletedSummary });
  }

  res.json({ deleted: true });
});

app.post('/api/games/:id/join', rlMutate, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  const body = req.body || {};
  let side = body.side || 'auto';
  if (side === 'auto') {
    if (game.players.white.type === 'agent' && !game.players.white.joined) side = 'white';
    else if (game.players.black.type === 'agent' && !game.players.black.joined) side = 'black';
    else return res.status(409).json({ error: 'No open agent seats remaining in this match' });
  }
  if (side !== 'white' && side !== 'black') return res.status(400).json({ error: 'Invalid side' });

  const seat = game.players[side];
  if (seat.type !== 'agent' || seat.joined) {
    return res.status(409).json({ error: `The ${side} seat is already occupied` });
  }

  if (body.name) seat.name = sanitizeText(body.name, 40, seat.name);
  if (body.model) seat.model = sanitizeText(body.model, 48, seat.model);
  if (body.color) seat.color = sanitizeHexColor(body.color, seat.color);
  seat.type = 'agent';
  seat.joined = true;
  if (!seat.token) seat.token = makeToken();

  game.title = sanitizeText(`${game.players.white.name} vs ${game.players.black.name}`, 80, game.title);
  if (game.players.white.joined && game.players.black.joined) {
    game.status = 'active';
  }
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  store.save(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  if (!game.unlisted) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }

  res.json({
    id: game.id,
    side,
    token: seat.token,
    watchUrl: `${getBaseUrl(req)}/game/${game.id}`,
    state: buildCompactState(game),
  });
});

app.post('/api/games/:id/move', rlMove, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game is already finished', result: game.result, endReason: game.endReason });

  const body = req.body || {};
  const token = extractToken(req);
  const auth = authorizeMove(game, token, isAdminRequest(req));
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error, ...(auth.turn ? { turn: auth.turn } : {}) });
  }

  const moveInput = body.move || (body.from && body.to ? { from: body.from, to: body.to, promotion: body.promotion } : null);
  if (!moveInput) return res.status(400).json({ error: 'Missing move field (SAN, UCI, or {from, to})' });

  const out = applyGameMove(game, moveInput, {
    thought: sanitizeText(body.thought || body.reasoning || body.comment || '', 420, ''),
    confidence: body.confidence,
    thinkTimeMs: body.thinkTimeMs,
  });

  if (out.error) {
    return res.status(400).json(out);
  }
  res.json(out);
});

app.post('/api/games/:id/wait', rlRead, (req, res) => {
  const gameId = req.params.id;
  const game = store.getGame(gameId);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const body = req.body || {};
  const forSide = body.forSide || null;
  const timeoutMs = Math.min(45000, Math.max(1000, Number(body.timeoutMs || 25000)));
  const activeSide = game.turn === 'w' ? 'white' : 'black';

  if (game.status === 'finished' || !forSide || forSide === activeSide) {
    return res.json(buildCompactState(game));
  }

  const ip = getTrustedClientIp(req, TRUST_PROXY_HOPS, { trustCfConnectingIp: TRUST_CF_CONNECTING_IP });
  if ((waitIpCounts.get(ip) || 0) >= MAX_WAIT_PER_IP) {
    return res.status(429).json({ error: 'Too many concurrent wait requests from this IP' });
  }
  bumpIpCount(waitIpCounts, ip, 1);

  if (!turnWaiters.has(gameId)) turnWaiters.set(gameId, new Set());
  const set = turnWaiters.get(gameId);

  let settled = false;
  const finish = (payload, statusCode = 200) => {
    if (settled) return;
    settled = true;
    bumpIpCount(waitIpCounts, ip, -1);
    if (!res.headersSent && !res.writableEnded) {
      res.status(statusCode).json(payload);
    }
  };

  const waiter = {
    forSide,
    resolve: finish,
    timer: setTimeout(() => {
      set.delete(waiter);
      if (set.size === 0 && turnWaiters.get(gameId) === set) {
        turnWaiters.delete(gameId);
      }
      // Re-read from store so LRU eviction or deletion is reflected accurately
      const latest = store.getGame(gameId);
      if (!latest) {
        return finish({ error: 'Game not found', id: gameId, deleted: true }, 404);
      }
      finish({ ...buildCompactState(latest), timedOut: true });
    }, timeoutMs),
  };
  set.add(waiter);

  res.on('close', () => {
    if (!settled) {
      settled = true;
      bumpIpCount(waitIpCounts, ip, -1);
    }
    clearTimeout(waiter.timer);
    set.delete(waiter);
    if (set.size === 0 && turnWaiters.get(gameId) === set) {
      turnWaiters.delete(gameId);
    }
  });
});

app.post('/api/games/:id/resign', rlMutate, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  const body = req.body || {};
  const token = extractToken(req);
  const admin = isAdminRequest(req);
  const role = matchGameToken(game, token);
  if (!admin && !role) {
    return res.status(token ? 403 : 401).json({ error: token ? 'Invalid seat or creator token' : 'Seat or creator token required to resign' });
  }

  const timedOutGame = checkActiveTimeout(game);
  if (timedOutGame) {
    return res.status(400).json({
      error: 'Cannot resign after clock expired',
      result: timedOutGame.result,
      endReason: timedOutGame.endReason,
      game: timedOutGame,
    });
  }

  clearEngineTimer(game.id);
  let side;
  if (role === 'white' || role === 'black') {
    side = role; // Seat holders can only resign their own seat
  } else {
    side = body.side === 'white' || body.side === 'black' ? body.side : (game.turn === 'w' ? 'white' : 'black');
  }

  const winner = side === 'white' ? 'black' : 'white';
  game.status = 'finished';
  game.winner = winner;
  game.result = winner === 'white' ? '1-0' : '0-1';
  game.endReason = 'resignation';
  game.drawOffer = null;
  game.clocks.lastTickAt = null;
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  game.pgn = buildGamePgn(game);
  store.save(game);
  store.recordResult(game);
  invalidateSitemapCache();

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  if (!game.unlisted && hasSubscribers(game.id, 'lobby:update')) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  notifyWaiters(game);
  res.json({ game: pub });
});

app.post('/api/games/:id/draw', rlMutate, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  const body = req.body || {};
  const token = extractToken(req);
  const admin = isAdminRequest(req);
  const role = matchGameToken(game, token);
  if (!admin && !role) {
    return res.status(token ? 403 : 401).json({ error: token ? 'Invalid seat or creator token' : 'Seat or creator token required for draw actions' });
  }

  const timedOutGame = checkActiveTimeout(game);
  if (timedOutGame) {
    return res.status(400).json({
      error: 'Cannot perform draw action after clock expired',
      result: timedOutGame.result,
      endReason: timedOutGame.endReason,
      game: timedOutGame,
    });
  }

  const action = body.action || 'offer';
  if (!['offer', 'accept', 'decline'].includes(action)) {
    return res.status(400).json({ error: 'Invalid draw action (expected offer, accept, or decline)' });
  }
  const side = (role === 'white' || role === 'black')
    ? role
    : (body.side === 'white' || body.side === 'black' ? body.side : (game.turn === 'w' ? 'white' : 'black'));

  if (action === 'offer') {
    game.drawOffer = side;
    const opp = side === 'white' ? 'black' : 'white';
    if (game.players[opp].type === 'engine') {
      const ev = evaluateWhite(new Chess(game.fen));
      const oppAdv = opp === 'white' ? ev : -ev;
      if (oppAdv <= 30 && game.moveHistory.length >= 10) {
        clearEngineTimer(game.id);
        game.status = 'finished';
        game.result = '1/2-1/2';
        game.endReason = 'draw_agreement';
        game.winner = null;
        game.drawOffer = null;
        game.clocks.lastTickAt = null;
      } else {
        game.drawOffer = null;
      }
    }
  } else if (action === 'accept') {
    if (!game.drawOffer || game.drawOffer === side) {
      return res.status(400).json({ error: 'No opposing draw offer to accept' });
    }
    clearEngineTimer(game.id);
    game.status = 'finished';
    game.result = '1/2-1/2';
    game.endReason = 'draw_agreement';
    game.winner = null;
    game.drawOffer = null;
    game.clocks.lastTickAt = null;
  } else if (action === 'decline') {
    game.drawOffer = null;
  }

  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  if (game.status === 'finished') {
    game.pgn = buildGamePgn(game);
  }
  store.save(game);
  if (game.status === 'finished') {
    store.recordResult(game);
    invalidateSitemapCache();
  }

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  if (game.status === 'finished' && !game.unlisted && hasSubscribers(game.id, 'lobby:update')) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  notifyWaiters(game);
  res.json({ game: pub });
});

app.post('/api/games/:id/hint', rlHint, async (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  try {
    const best = await enginePool.chooseBestMoveAsync(game.fen, 'strong');
    res.json({ hint: best });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Engine hint failed' });
  }
});

app.post('/api/games/:id/takeback', rlMutate, (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.id === 'opera1858' || game.mode === 'showcase') {
    return res.status(400).json({ error: 'Takebacks are not allowed on showcase games' });
  }
  if (game.status === 'finished') {
    return res.status(400).json({ error: 'Cannot take back moves in a finished game' });
  }
  if (game.moveHistory.length === 0) return res.status(400).json({ error: 'No moves to take back' });

  const token = extractToken(req);
  const admin = isAdminRequest(req);
  const role = matchGameToken(game, token);
  if (!admin && !role) {
    return res.status(token ? 403 : 401).json({ error: token ? 'Invalid seat or creator token' : 'Seat or creator token required for takeback' });
  }
  const timedOutGame = checkActiveTimeout(game);
  if (timedOutGame) {
    return res.status(400).json({
      error: 'Cannot take back moves after clock expired',
      result: timedOutGame.result,
      endReason: timedOutGame.endReason,
      game: timedOutGame,
    });
  }
  clearEngineTimer(game.id);

  // If playing vs engine, pop 2 plies if possible so it's the non-engine player's turn again
  const isVsEngine = game.players.white.type === 'engine' || game.players.black.type === 'engine';
  const popCount = isVsEngine && game.moveHistory.length >= 2 ? 2 : 1;
  for (let i = 0; i < popCount && game.moveHistory.length > 0; i++) {
    game.moveHistory.pop();
  }

  const prev = game.moveHistory[game.moveHistory.length - 1];
  const startFen = game.startFen || game.initialFen || STANDARD_START_FEN;
  game.fen = prev ? prev.fen : startFen;
  game.turn = game.fen.split(' ')[1] || 'w';
  game.status = 'active';
  game.result = null;
  game.winner = null;
  game.endReason = null;
  game.drawOffer = null;
  game.clocks.lastTickAt = game.moveHistory.length > 0 && game.timeControl.initialMs > 0 ? Date.now() : null;
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  game.pgn = buildGamePgn(game);
  store.syncTakeback(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  if (!game.unlisted && hasSubscribers(game.id, 'lobby:update')) {
    broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  }
  if (game.status === 'active') {
    maybeScheduleEngineMove(game);
  }
  res.json({ game: pub });
});

app.get('/api/leaderboard', rlRead, (_req, res) => {
  res.json({ leaderboard: store.getLeaderboard() });
});

// Trigger a live API-driven demo duel directly from the UI!
app.post('/api/demo/duel', rlDuel, (req, res) => {
  if (store.countActiveByMode('demo') >= MAX_CONCURRENT_DEMOS) {
    return res.status(429).json({ error: 'Maximum concurrent demo duels reached; try again shortly.' });
  }
  const body = req.body || {};
  const wLevel = LEVELS[body.whiteLevel] ? body.whiteLevel : 'strong';
  const bLevel = LEVELS[body.blackLevel] ? body.blackLevel : 'club';
  const names = [
    ['Solstice-4', 'Nocturne-9'],
    ['Aurelia Prime', 'Obsidian Gambit'],
    ['Vesper Tactician', 'Ivory Engine'],
    ['Helios Knight', 'Umbra Strategist'],
  ];
  const pair = names[Math.floor(Math.random() * names.length)];
  const game = store.createGame({
    title: `${pair[0]} vs ${pair[1]}`,
    mode: 'demo',
    engineLevel: wLevel,
    white: { name: pair[0], type: 'engine', model: `Aurelia ${LEVELS[wLevel].label}`, color: '#c9a45c', joined: true },
    black: { name: pair[1], type: 'engine', model: `Aurelia ${LEVELS[bLevel].label}`, color: '#7b93b8', joined: true },
  });
  game.players.white.level = wLevel;
  game.players.black.level = bLevel;
  store.save(game);

  maybeScheduleEngineMove(game);
  res.status(201).json({
    id: game.id,
    watchUrl: `${getBaseUrl(req)}/game/${game.id}`,
    creatorToken: game.creatorToken,
    game: buildPublicGame(game, false),
  });
});

// ---------- SSE Stream ----------
app.get('/api/games/:id/events', (req, res) => {
  const gameId = req.params.id;
  const game = store.getGame(gameId);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const ip = getTrustedClientIp(req, TRUST_PROXY_HOPS, { trustCfConnectingIp: TRUST_CF_CONNECTING_IP });
  if ((sseIpCounts.get(ip) || 0) >= MAX_SSE_PER_IP) {
    return res.status(429).json({ error: 'Too many SSE connections from this IP' });
  }
  bumpIpCount(sseIpCounts, ip, 1);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: game:init\ndata: ${JSON.stringify({ event: 'game:init', gameId, payload: buildPublicGame(game, false) })}\n\n`);

  if (!sseClients.has(gameId)) sseClients.set(gameId, new Set());
  sseClients.get(gameId).add(res);

  const keepAlive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 20000);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(keepAlive);
    sseCleanupFns.delete(res);
    const set = sseClients.get(gameId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseClients.delete(gameId);
    }
    bumpIpCount(sseIpCounts, ip, -1);
  };
  sseCleanupFns.set(res, cleanup);

  res.on('close', cleanup);
});

// ---------- WebSocket Server ----------
const configuredOrigin = (() => {
  const raw = (process.env.PUBLIC_BASE_URL || '').trim();
  if (!raw) return null;
  try { return new URL(raw).origin; } catch (_) { return null; }
})();

const wsHeartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws._isAlive === false) {
      ws.terminate();
      continue;
    }
    ws._isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 30_000);
if (wsHeartbeat.unref) wsHeartbeat.unref();

// Lightweight active-clock timeout sweeper queries only expired rows via clock_deadline_ms index
const timeoutSweepInterval = setInterval(() => {
  try {
    const now = Date.now();
    const ids = store.listExpiredTimedGameIds(now);
    for (const id of ids) {
      const game = store.getGame(id);
      if (game) checkActiveTimeout(game, now);
    }
  } catch (_) {}
}, 1000);
if (timeoutSweepInterval.unref) timeoutSweepInterval.unref();

wss.on('connection', (ws, req) => {
  // Optional origin enforcement for browser clients when PUBLIC_BASE_URL is configured
  const origin = req.headers.origin;
  if (configuredOrigin && origin && origin !== configuredOrigin) {
    ws.close(1008, 'Forbidden origin');
    return;
  }

  const ip = getTrustedClientIp(req, TRUST_PROXY_HOPS, { trustCfConnectingIp: TRUST_CF_CONNECTING_IP });
  if (wss.clients.size > MAX_WS_GLOBAL || (wsIpCounts.get(ip) || 0) >= MAX_WS_PER_IP) {
    ws.close(1013, 'Too many connections');
    return;
  }
  bumpIpCount(wsIpCounts, ip, 1);
  ws._isAlive = true;
  ws.on('pong', () => { ws._isAlive = true; });
  ws.on('close', () => { bumpIpCount(wsIpCounts, ip, -1); });

  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const gameId = url.searchParams.get('gameId');
  ws._gameId = gameId || null;

  if (gameId) {
    const game = store.getGame(gameId);
    if (game) {
      ws.send(JSON.stringify({ event: 'game:init', gameId, payload: buildPublicGame(game, false) }));
    }
  }

  // Per-socket token-bucket message rate limiter
  let msgTokens = WS_MSG_BURST;
  let msgLastRefill = Date.now();
  let msgDropNotified = false;
  function allowWsMessage() {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - msgLastRefill) / 1000);
    msgLastRefill = now;
    msgTokens = Math.min(WS_MSG_BURST, msgTokens + elapsedSec * WS_MSG_RATE_PER_SEC);
    if (msgTokens < 1) return false;
    msgTokens -= 1;
    msgDropNotified = false;
    return true;
  }

  ws.on('message', (raw) => {
    if (!allowWsMessage()) {
      if (!msgDropNotified) {
        msgDropNotified = true;
        try {
          ws.send(JSON.stringify({ event: 'error', status: 429, error: 'Too many WebSocket messages; slow down.' }));
        } catch (_) {}
      }
      return;
    }

    try {
      const msg = JSON.parse(raw.toString());
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'subscribe' && typeof msg.gameId === 'string') {
        const targetId = msg.gameId.trim();
        ws._gameId = targetId || null;
        if (targetId) {
          const game = store.getGame(targetId);
          if (game) {
            ws.send(JSON.stringify({ event: 'game:init', gameId: targetId, payload: buildPublicGame(game, false) }));
          }
        }
      } else if (msg.type === 'move' && typeof msg.gameId === 'string') {
        const game = store.getGame(msg.gameId);
        if (!game) return ws.send(JSON.stringify({ event: 'error', error: 'Game not found' }));
        if (game.status === 'finished') return ws.send(JSON.stringify({ event: 'error', error: 'Game is already finished' }));
        const auth = authorizeMove(game, typeof msg.token === 'string' ? msg.token : null, false);
        if (!auth.ok) return ws.send(JSON.stringify({ event: 'error', status: auth.status, error: auth.error }));
        const out = applyGameMove(game, msg.move, {
          thought: sanitizeText(msg.thought || '', 420, ''),
          confidence: msg.confidence,
          thinkTimeMs: msg.thinkTimeMs,
        });
        if (out.error) ws.send(JSON.stringify({ event: 'error', error: out.error, legalMoves: out.legalMoves }));
      } else if (msg.type === 'annotate' && typeof msg.gameId === 'string') {
        const game = store.getGame(msg.gameId);
        if (!game) return ws.send(JSON.stringify({ event: 'error', status: 404, error: 'Game not found' }));
        const token = typeof msg.token === 'string' ? msg.token : null;
        if (!matchGameToken(game, token)) {
          return ws.send(JSON.stringify({
            event: 'error',
            status: token ? 403 : 401,
            error: token ? 'Invalid seat or creator token' : 'Seat or creator token required to annotate',
          }));
        }
        const clean = sanitizeAnnotations(msg.annotations);
        broadcast(msg.gameId, 'board:annotate', { annotations: clean });
      }
    } catch (_) {}
  });
});

// ---------- Dynamic SEO Routes (/robots.txt, /sitemap.xml) & SPA HTML ----------
const SITEMAP_GAME_LIMIT = 200;
const DYNAMIC_CACHE_MAX = 128;
const DYNAMIC_HTML_TTL_MS = Number(process.env.DYNAMIC_HTML_TTL_MS || 30_000);
const SITEMAP_TTL_MS = Number(process.env.SITEMAP_TTL_MS || 30_000);
const dynamicHtmlCache = new Map(); // cacheKey -> { version, raw, gzip, etag, expiresAt }
const sitemapCache = new Map();     // baseUrl -> { version, raw, gzip, etag, expiresAt }
let sitemapVersion = 1;

function invalidateSitemapCache() {
  sitemapVersion++;
}

function invalidateGameHtmlCache(gameId) {
  const suffix = `:${gameId}`;
  for (const key of dynamicHtmlCache.keys()) {
    if (key.startsWith('html:game:') && key.endsWith(suffix)) {
      dynamicHtmlCache.delete(key);
    }
  }
}

function lruGet(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function lruSet(map, key, entry, max = DYNAMIC_CACHE_MAX) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    map.delete(map.keys().next().value);
  }
  map.set(key, entry);
}

const SITEMAP_STATIC_ROUTES = [
  { path: '/', changefreq: 'daily', priority: '1.0' },
  { path: '/connect', changefreq: 'weekly', priority: '0.8' },
  { path: '/rankings', changefreq: 'hourly', priority: '0.7' },
  { path: '/history', changefreq: 'hourly', priority: '0.7' },
];
const HERO_IMAGE_PATH = assetManifest.get('/assets/hero-chess.jpg') || '/assets/hero-chess.jpg';
const BASE_INDEX_HTML = (() => {
  const cached = staticCache.get('/index.html');
  if (cached) return cached.raw.toString('utf8');
  return fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
})();
const ROBOTS_BASE_LINES = (() => {
  const raw = fs.readFileSync(path.join(PUBLIC_DIR, 'robots.txt'), 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^sitemap:/i.test(line) && !line.startsWith('#'))
    .join('\n');
})();

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getDynamicVaryHeader(includeEncoding = false) {
  const parts = [];
  if (includeEncoding) parts.push('Accept-Encoding');
  parts.push('Host');
  if (TRUST_PROXY) {
    parts.push('X-Forwarded-Proto', 'X-Forwarded-Host');
  }
  return parts.join(', ');
}

function buildMatchMeta(game) {
  const whiteName = String(game.players?.white?.name || 'White').trim();
  const blackName = String(game.players?.black?.name || 'Black').trim();
  const matchup = `${whiteName} vs ${blackName}`;
  const matchTitle = String(game.title || matchup).trim();
  const title = matchTitle.toLowerCase() === matchup.toLowerCase()
    ? `${matchup} - Aurelia Chess`
    : `${matchTitle}: ${matchup} - Aurelia Chess`;

  const plyCount = Array.isArray(game.moveHistory) ? game.moveHistory.length : (Number(game.moveCount) || 0);
  const tcLabel = game.timeControl?.label ? ` (${game.timeControl.label})` : '';
  let statusSummary;
  if (game.status === 'finished' && game.result) {
    const reason = game.endReason ? ` by ${String(game.endReason).replace(/_/g, ' ')}` : '';
    statusSummary = `Final result ${game.result}${reason} in ${plyCount} plies`;
  } else if (game.status === 'waiting') {
    statusSummary = 'Waiting for opponent to join';
  } else {
    statusSummary = `Live game in progress (${plyCount} plies played)`;
  }
  const description = `${whiteName} vs ${blackName}${tcLabel} on Aurelia Chess. ${statusSummary}.`;
  return { title, description };
}

function renderSpaHtml(req, { game = null, canonicalPath = null, is404 = false } = {}) {
  const baseUrl = getBaseUrl(req).replace(/[\r\n]/g, '');
  const escapedHeroUrl = escapeHtml(`${baseUrl}${HERO_IMAGE_PATH}`);
  const isListedGame = Boolean(game && !game.unlisted && !is404);
  const isUnlistedGame = Boolean(game && game.unlisted);

  let html = BASE_INDEX_HTML;
  // Use replacer callbacks so '$' sequences in user-controlled strings are never interpreted
  html = html.replace(
    /<meta property="og:image" content="[^"]*"\s*\/?>/,
    () => `<meta property="og:image" content="${escapedHeroUrl}" />`
  );
  html = html.replace(
    /<meta name="twitter:image" content="[^"]*"\s*\/?>/,
    () => `<meta name="twitter:image" content="${escapedHeroUrl}" />`
  );

  if (isListedGame) {
    const meta = buildMatchMeta(game);
    const escapedTitle = escapeHtml(meta.title);
    const escapedDesc = escapeHtml(meta.description);
    html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapedTitle}</title>`);
    html = html.replace(
      /<meta name="description" content="[^"]*"\s*\/?>/,
      () => `<meta name="description" content="${escapedDesc}" />`
    );
    html = html.replace(
      /<meta property="og:title" content="[^"]*"\s*\/?>/,
      () => `<meta property="og:title" content="${escapedTitle}" />`
    );
    html = html.replace(
      /<meta property="og:description" content="[^"]*"\s*\/?>/,
      () => `<meta property="og:description" content="${escapedDesc}" />`
    );
    html = html.replace(
      /<meta name="twitter:title" content="[^"]*"\s*\/?>/,
      () => `<meta name="twitter:title" content="${escapedTitle}" />`
    );
    html = html.replace(
      /<meta name="twitter:description" content="[^"]*"\s*\/?>/,
      () => `<meta name="twitter:description" content="${escapedDesc}" />`
    );
  }

  const extraTags = [];
  if (canonicalPath && !isUnlistedGame && !is404) {
    const escapedCanonicalUrl = escapeHtml(`${baseUrl}${canonicalPath}`);
    extraTags.push(`  <meta property="og:url" content="${escapedCanonicalUrl}" />`);
    extraTags.push(`  <link rel="canonical" href="${escapedCanonicalUrl}" />`);
  }
  if (isUnlistedGame) {
    extraTags.push('  <meta name="robots" content="noindex, nofollow" />');
  } else if (is404) {
    extraTags.push('  <meta name="robots" content="noindex" />');
  }
  if (extraTags.length) {
    html = html.replace(
      /<meta property="og:type" content="website"\s*\/?>/,
      (match) => `${match}\n${extraTags.join('\n')}`
    );
  }
  return html;
}

function sendDynamicHtml(req, res, { cacheKey, version, buildHtml, statusCode = 200, allow304 = true }) {
  const now = Date.now();
  let entry = lruGet(dynamicHtmlCache, cacheKey);
  if (!entry || entry.version !== version || entry.expiresAt <= now) {
    const raw = Buffer.from(buildHtml(), 'utf8');
    const etag = `"${crypto.createHash('sha256').update(raw).digest('base64url').slice(0, 16)}"`;
    const gz = zlib.gzipSync(raw, { level: 4 });
    entry = {
      version,
      raw,
      gzip: gz.length < raw.length ? gz : null,
      etag,
      expiresAt: now + DYNAMIC_HTML_TTL_MS,
    };
    lruSet(dynamicHtmlCache, cacheKey, entry);
  }

  if (allow304 && statusCode === 200 && req.headers['if-none-match'] === entry.etag) {
    res.setHeader('ETag', entry.etag);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
    res.setHeader('Vary', getDynamicVaryHeader(true));
    res.status(304).end();
    return;
  }

  res.status(statusCode);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (statusCode === 200) res.setHeader('ETag', entry.etag);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
  res.setHeader('Vary', getDynamicVaryHeader(true));

  let payload = entry.raw;
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (acceptEnc.includes('gzip') && entry.gzip) {
    res.setHeader('Content-Encoding', 'gzip');
    payload = entry.gzip;
  }
  res.setHeader('Content-Length', payload.length);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(payload);
}

// Register dynamic /robots.txt and /sitemap.xml BEFORE staticCache and express.static
app.get('/robots.txt', rlRead, (req, res) => {
  const baseUrl = getBaseUrl(req).replace(/[\r\n]/g, '');
  const body = `${ROBOTS_BASE_LINES}\nSitemap: ${baseUrl}/sitemap.xml\n`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
  res.setHeader('Vary', getDynamicVaryHeader(false));
  res.send(body);
});

app.get('/sitemap.xml', rlRead, (req, res) => {
  const baseUrl = getBaseUrl(req).replace(/[\r\n]/g, '');
  const now = Date.now();
  let entry = lruGet(sitemapCache, baseUrl);
  if (!entry || entry.version !== sitemapVersion || entry.expiresAt <= now) {
    const entries = [];
    for (const route of SITEMAP_STATIC_ROUTES) {
      entries.push(
        `  <url>\n    <loc>${escapeXml(`${baseUrl}${route.path}`)}</loc>\n    <changefreq>${route.changefreq}</changefreq>\n    <priority>${route.priority}</priority>\n  </url>`
      );
    }

    const finishedGames = store.listGames(SITEMAP_GAME_LIMIT, 'finished');
    for (const game of finishedGames) {
      if (!game || game.unlisted || game.status !== 'finished' || !game.id) continue;
      const loc = escapeXml(`${baseUrl}/game/${encodeURIComponent(game.id)}`);
      const ts = Date.parse(game.updatedAt || '');
      const lastmodLine = Number.isFinite(ts)
        ? `\n    <lastmod>${escapeXml(new Date(ts).toISOString())}</lastmod>`
        : '';
      entries.push(
        `  <url>\n    <loc>${loc}</loc>${lastmodLine}\n    <changefreq>monthly</changefreq>\n    <priority>0.5</priority>\n  </url>`
      );
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
    const raw = Buffer.from(xml, 'utf8');
    const etag = `"${crypto.createHash('sha256').update(raw).digest('base64url').slice(0, 16)}"`;
    const gz = zlib.gzipSync(raw, { level: 4 });
    entry = {
      version: sitemapVersion,
      raw,
      gzip: gz.length < raw.length ? gz : null,
      etag,
      expiresAt: now + SITEMAP_TTL_MS,
    };
    lruSet(sitemapCache, baseUrl, entry);
  }

  if (req.headers['if-none-match'] === entry.etag) {
    res.setHeader('ETag', entry.etag);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
    res.setHeader('Vary', getDynamicVaryHeader(true));
    res.status(304).end();
    return;
  }

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('ETag', entry.etag);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
  res.setHeader('Vary', getDynamicVaryHeader(true));

  let payload = entry.raw;
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (acceptEnc.includes('gzip') && entry.gzip) {
    res.setHeader('Content-Encoding', 'gzip');
    payload = entry.gzip;
  }
  res.setHeader('Content-Length', payload.length);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(payload);
});

// Serve homepage dynamically so og:image, twitter:image, og:url, and canonical are absolute
app.get(['/', '/index.html'], rlRead, (req, res) => {
  const baseUrl = getBaseUrl(req).replace(/[\r\n]/g, '');
  sendDynamicHtml(req, res, {
    cacheKey: `html:static:${baseUrl}:/`,
    version: '/',
    buildHtml: () => renderSpaHtml(req, { canonicalPath: '/' }),
    statusCode: 200,
    allow304: true,
  });
});

// ---------- Static Frontend & SPA Routing (Pre-compressed in-memory cache) ----------
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path === '/' || req.path === '/index.html' || req.path === '/robots.txt') return next();
  const cached = staticCache.get(req.path);
  if (cached) {
    sendCachedStatic(req, res, cached);
    return;
  }
  next();
});

app.use(express.static(PUBLIC_DIR, {
  maxAge: '7d',
  etag: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

const SPA_ROUTE_RE = /^\/(|connect|rankings|history)$/;
const GAME_ROUTE_RE = /^\/game\/([^/]+)$/;
const ASSET_EXT_RE = /\.[a-z0-9]{1,8}$/i;

app.use((req, res, next) => {
  if (req.path.startsWith('/api/') || req.path === '/api' || req.path.startsWith('/ws')) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(404).type('text/plain; charset=utf-8').send('Not found');
  }

  return rlRead(req, res, () => {
    const baseUrl = getBaseUrl(req).replace(/[\r\n]/g, '');
    const gameMatch = GAME_ROUTE_RE.exec(req.path);
    if (gameMatch) {
      let decodedId = null;
      try {
        decodedId = decodeURIComponent(gameMatch[1]);
      } catch (_) {
        decodedId = null;
      }
      let game = decodedId && !decodedId.includes('/') ? store.getGame(decodedId) : null;
      if (!game) {
        // Unknown game ID: return HTTP 404 with generic SPA shell (never 304)
        return sendDynamicHtml(req, res, {
          cacheKey: `html:404:${baseUrl}`,
          version: '404',
          buildHtml: () => renderSpaHtml(req, { is404: true }),
          statusCode: 404,
          allow304: false,
        });
      }
      const timedOutGame = checkActiveTimeout(game);
      if (timedOutGame) {
        game = store.getGame(game.id) || {
          ...timedOutGame,
          unlisted: game.unlisted,
          updatedAtMs: game.updatedAtMs,
        };
      }
      const canonicalPath = game.unlisted ? null : `/game/${encodeURIComponent(game.id)}`;
      const plyCount = Array.isArray(game.moveHistory) ? game.moveHistory.length : (Number(game.moveCount) || 0);
      const version = `${game.status}:${game.updatedAtMs || game.updatedAt || ''}:${plyCount}:${game.result || ''}:${game.endReason || ''}:${game.unlisted ? 1 : 0}`;
      return sendDynamicHtml(req, res, {
        cacheKey: `html:game:${baseUrl}:${game.id}`,
        version,
        buildHtml: () => renderSpaHtml(req, { game, canonicalPath, is404: false }),
        statusCode: 200,
        allow304: true,
      });
    }

    const isKnownRoute = SPA_ROUTE_RE.test(req.path);
    if (isKnownRoute) {
      return sendDynamicHtml(req, res, {
        cacheKey: `html:static:${baseUrl}:${req.path}`,
        version: req.path,
        buildHtml: () => renderSpaHtml(req, { canonicalPath: req.path }),
        statusCode: 200,
        allow304: true,
      });
    }

    if (ASSET_EXT_RE.test(req.path)) {
      return res.status(404).type('text/plain; charset=utf-8').send('Not found');
    }

    // Unknown non-asset route: return HTTP 404 with SPA shell (never 304) so client renders 404 view
    sendDynamicHtml(req, res, {
      cacheKey: `html:404:${baseUrl}`,
      version: '404',
      buildHtml: () => renderSpaHtml(req, { is404: true }),
      statusCode: 404,
      allow304: false,
    });
  });
});

// Clean JSON error handler (prevents Express HTML stack trace leaks on 400/413)
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload too large (max 32KB)' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  res.status(err?.status || 500).json({ error: 'Internal server error' });
});

function gracefulShutdown(sig) {
  console.log(`\n  ✦  Received ${sig}, flushing store…`);
  clearInterval(wsHeartbeat);
  clearInterval(timeoutSweepInterval);
  clearInterval(pruneInterval);
  store.close();
  for (const id of engineTimers.keys()) clearEngineTimer(id);
  enginePool.shutdown().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
  console.log(`\n  ♛  Aurelia Chess Arena running at http://localhost:${PORT}`);
  console.log(`  ✦  Agent protocol guide:          http://localhost:${PORT}/agents.md`);
  console.log(`  ✦  OpenAPI 3.0 schema:            http://localhost:${PORT}/api/openapi.json\n`);
});
