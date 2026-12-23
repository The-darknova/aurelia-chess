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

const { Store } = require('./store');
const { EnginePool } = require('./engine-pool');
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

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

// Pre-compress static text assets into memory once at startup (br + gzip + raw)
const staticCache = new Map();
function buildStaticCache(dir, prefix = '') {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const urlPath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      buildStaticCache(full, urlPath);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    const contentType = MIME_TYPES[ext];
    if (!contentType) continue;
    const raw = fs.readFileSync(full);
    const br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
    });
    const gzip = zlib.gzipSync(raw, { level: 9 });
    const etag = `"${crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
    const isHtml = ext === '.html';
    staticCache.set(urlPath, {
      raw,
      br,
      gzip,
      etag,
      contentType,
      cacheControl: isHtml ? 'no-cache' : 'public, max-age=86400',
    });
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
  res.setHeader('Vary', 'Accept-Encoding');

  let payload = asset.raw;
  if (acceptEnc.includes('br') && asset.br.length < asset.raw.length) {
    res.setHeader('Content-Encoding', 'br');
    payload = asset.br;
  } else if (acceptEnc.includes('gzip') && asset.gzip.length < asset.raw.length) {
    res.setHeader('Content-Encoding', 'gzip');
    payload = asset.gzip;
  }
  res.setHeader('Content-Length', payload.length);
  res.end(payload);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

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
const wss = new WebSocketServer({ server, path: '/ws' });
const store = new Store();
const enginePool = new EnginePool();
enginePool.warmup(2); // Keep 2 lightweight workers warm for zero cold-start latency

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
const turnWaiters = new Map(); // gameId -> Set({ forSide, resolve, timer })

const TIME_CONTROLS = {
  unlimited: { initialMs: 0, incrementMs: 0, label: 'Unlimited' },
  bullet: { initialMs: 60_000, incrementMs: 1_000, label: 'Bullet 1+1' },
  blitz: { initialMs: 180_000, incrementMs: 2_000, label: 'Blitz 3+2' },
  rapid: { initialMs: 600_000, incrementMs: 5_000, label: 'Rapid 10+5' },
  classical: { initialMs: 1_800_000, incrementMs: 0, label: 'Classical 30+0' },
};

function getBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function getEffectiveClocks(game) {
  const clocks = { white: game.clocks.white, black: game.clocks.black };
  if (game.status === 'active' && game.timeControl.initialMs > 0 && game.clocks.lastTickAt) {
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
    pgn: game.pgn,
    turn: game.turn,
    inCheck: meta.inCheck,
    isCheckmate: meta.isCheckmate,
    isStalemate: meta.isStalemate,
    isDraw: meta.isDraw,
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
    if (event === 'lobby:update') return true;
    for (const client of wss.clients) {
      if (client.readyState === 1 && (!client._gameId || client._gameId === gameId)) return true;
    }
  }
  return false;
}

function broadcast(gameId, event, payload) {
  if (!hasSubscribers(gameId, event)) return;
  const msg = JSON.stringify({ event, gameId, payload, ts: Date.now() });

  // WebSocket clients
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (!client._gameId || client._gameId === gameId || event === 'lobby:update') {
      try {
        client.send(msg);
      } catch (_) {}
    }
  }

  // SSE clients
  const set = sseClients.get(gameId);
  if (set) {
    for (const res of set) {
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
}

function clearEngineTimer(gameId) {
  const t = engineTimers.get(gameId);
  if (t) {
    clearTimeout(t);
    engineTimers.delete(gameId);
  }
}

function applyGameMove(game, moveInput, meta = {}) {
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

  // Update clock for mover (detect timeout flag before applying increment)
  const now = Date.now();
  const moverSide = moveObj.color === 'w' ? 'white' : 'black';
  const oppSide = moverSide === 'white' ? 'black' : 'white';
  let flagged = false;
  if (game.timeControl.initialMs > 0 && game.clocks.lastTickAt && game.moveHistory.length > 0) {
    const elapsed = Math.max(0, now - game.clocks.lastTickAt);
    const remaining = game.clocks[moverSide] - elapsed;
    if (remaining <= 0) {
      game.clocks[moverSide] = 0;
      flagged = true;
    } else {
      game.clocks[moverSide] = remaining + (game.timeControl.incrementMs || 0);
    }
  }
  game.clocks.lastTickAt = now;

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
  game.pgn = chess.pgn();
  game.drawOffer = null;
  game.updatedAt = entry.timestamp;
  game.updatedAtMs = now;

  // Check game termination
  if (flagged) {
    game.status = 'finished';
    game.winner = oppSide;
    game.result = oppSide === 'white' ? '1-0' : '0-1';
    game.endReason = 'timeout';
    store.recordResult(game);
  } else if (postMeta.isCheckmate) {
    game.status = 'finished';
    game.winner = moverSide;
    game.result = moverSide === 'white' ? '1-0' : '0-1';
    game.endReason = 'checkmate';
    store.recordResult(game);
  } else if (postMeta.isStalemate) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'stalemate';
    store.recordResult(game);
  } else if (chess.isThreefoldRepetition()) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'repetition';
    store.recordResult(game);
  } else if (postMeta.isInsufficient) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'insufficient_material';
    store.recordResult(game);
  } else if (postMeta.isDraw) {
    game.status = 'finished';
    game.winner = null;
    game.result = '1/2-1/2';
    game.endReason = 'fifty_move_rule';
    store.recordResult(game);
  } else if (game.status === 'waiting') {
    game.status = 'active';
  }

  store.appendMove(game, entry);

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
  if (hasSubscribers(game.id, 'lobby:update')) {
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
app.get('/api/games', (req, res) => {
  const statusFilter = req.query.status || null;
  const games = store.listGames(60, statusFilter);
  res.json({ games: games.map(summarizeGame) });
});

app.post('/api/games', (req, res) => {
  const body = req.body || {};
  const mode = body.mode || 'agent_vs_engine';
  const engineLevel = LEVELS[body.engineLevel] ? body.engineLevel : 'club';
  const tc = TIME_CONTROLS[body.timeControl] || TIME_CONTROLS.unlimited;

  let agentSide = body.agentSide || 'white';
  if (agentSide === 'random') {
    agentSide = Math.random() < 0.5 ? 'white' : 'black';
  }
  const oppSide = agentSide === 'white' ? 'black' : 'white';

  const agentName = body.agentName || 'External Agent';
  const agentModel = body.agentModel || 'REST / MCP Client';
  const humanName = body.humanName || 'You';
  const engineLabel = `Aurelia ${LEVELS[engineLevel].label}`;

  const seatCfg = { white: {}, black: {} };

  if (mode === 'human_vs_engine') {
    const hSide = body.humanSide === 'black' ? 'black' : body.humanSide === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : 'white';
    const eSide = hSide === 'white' ? 'black' : 'white';
    seatCfg[hSide] = { name: humanName, type: 'human', model: 'Human Player', color: '#c9a45c', joined: true };
    seatCfg[eSide] = { name: engineLabel, type: 'engine', model: `AlphaBeta d${LEVELS[engineLevel].depth} (${LEVELS[engineLevel].elo})`, color: '#8fa998', joined: true, level: engineLevel };
  } else if (mode === 'human_vs_agent') {
    seatCfg[oppSide] = { name: humanName, type: 'human', model: 'Human Player', color: '#8fa998', joined: true };
    seatCfg[agentSide] = { name: agentName, type: 'agent', model: agentModel, color: '#c9a45c', joined: false, openHarness: true };
  } else if (mode === 'agent_vs_agent') {
    seatCfg.white = {
      name: body.whiteName || 'White Agent Seat',
      type: 'agent',
      model: body.whiteModel || 'Open Seat',
      color: '#c9a45c',
      joined: Boolean(body.whiteName),
      openHarness: true,
    };
    seatCfg.black = {
      name: body.blackName || 'Black Agent Seat',
      type: 'agent',
      model: body.blackModel || 'Open Seat',
      color: '#c97b63',
      joined: Boolean(body.blackName),
      openHarness: true,
    };
  } else if (mode === 'demo') {
    const wLevel = body.whiteLevel || 'strong';
    const bLevel = body.blackLevel || 'club';
    seatCfg.white = { name: body.whiteName || 'Solstice-4', type: 'engine', model: `Aurelia ${LEVELS[wLevel].label}`, color: '#c9a45c', joined: true, level: wLevel };
    seatCfg.black = { name: body.blackName || 'Nocturne-9', type: 'engine', model: `Aurelia ${LEVELS[bLevel].label}`, color: '#7b93b8', joined: true, level: bLevel };
  } else {
    // agent_vs_engine (default)
    seatCfg[agentSide] = { name: agentName, type: 'agent', model: agentModel, color: '#c9a45c', joined: true, openHarness: true };
    seatCfg[oppSide] = { name: engineLabel, type: 'engine', model: `AlphaBeta d${LEVELS[engineLevel].depth} (${LEVELS[engineLevel].elo})`, color: '#8fa998', joined: true, level: engineLevel };
  }

  const game = store.createGame({
    title: body.title || `${seatCfg.white.name} vs ${seatCfg.black.name}`,
    mode,
    engineLevel,
    timeControl: tc,
    white: seatCfg.white,
    black: seatCfg.black,
  });

  // Keep engine level metadata per side if set
  if (seatCfg.white.level) game.players.white.level = seatCfg.white.level;
  if (seatCfg.black.level) game.players.black.level = seatCfg.black.level;
  store.save(game);

  const baseUrl = getBaseUrl(req);
  const watchUrl = `${baseUrl}/game/${game.id}`;
  const agentSeatToken = game.players[agentSide]?.token || game.players.white?.token || game.players.black?.token || null;

  broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });
  if (game.status === 'active') {
    maybeScheduleEngineMove(game);
  }

  res.status(201).json({
    id: game.id,
    watchUrl,
    apiUrl: `${baseUrl}/api/games/${game.id}`,
    stateUrl: `${baseUrl}/api/games/${game.id}/state`,
    agentsDocUrl: `${baseUrl}/agents.md`,
    agentSide: mode === 'human_vs_engine' ? null : agentSide,
    agentToken: agentSeatToken,
    whiteToken: game.players.white.token || null,
    blackToken: game.players.black.token || null,
    game: buildPublicGame(game, false),
  });
});

app.get('/api/games/:id', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const hasLiveClock = game.status === 'active' && game.timeControl.initialMs > 0;
  if (hasLiveClock) return res.json(buildPublicGame(game, false));
  const ver = `${game.updatedAtMs || game.updatedAt}:${game.moveHistory.length}:${game.status}`;
  sendCachedJsonResponse(req, res, `pub:${game.id}`, ver, () => buildPublicGame(game, false));
});

app.get('/api/games/:id/state', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const hasLiveClock = game.status === 'active' && game.timeControl.initialMs > 0;
  if (hasLiveClock) return res.json(buildCompactState(game));
  const ver = `${game.updatedAtMs || game.updatedAt}:${game.moveHistory.length}:${game.status}`;
  sendCachedJsonResponse(req, res, `state:${game.id}`, ver, () => buildCompactState(game));
});

app.delete('/api/games/:id', (req, res) => {
  clearEngineTimer(req.params.id);
  responseCache.delete(`pub:${req.params.id}`);
  responseCache.delete(`state:${req.params.id}`);
  const ok = store.deleteGame(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Game not found' });
  res.json({ deleted: true });
});

app.post('/api/games/:id/join', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  const body = req.body || {};
  let side = body.side || 'auto';
  if (side === 'auto') {
    if (game.players.white.type === 'agent' && !game.players.white.joined) side = 'white';
    else if (game.players.black.type === 'agent' && !game.players.black.joined) side = 'black';
    else side = game.turn === 'w' ? 'white' : 'black';
  }
  if (side !== 'white' && side !== 'black') return res.status(400).json({ error: 'Invalid side' });

  const seat = game.players[side];
  if (body.name) seat.name = String(body.name).slice(0, 40);
  if (body.model) seat.model = String(body.model).slice(0, 48);
  if (body.color) seat.color = String(body.color).slice(0, 16);
  seat.type = 'agent';
  seat.joined = true;
  if (!seat.token) seat.token = 'aur_' + Math.random().toString(36).slice(2) + Date.now().toString(36);

  game.title = `${game.players.white.name} vs ${game.players.black.name}`;
  if (game.players.white.joined && game.players.black.joined) {
    game.status = 'active';
  }
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  store.save(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  broadcast(game.id, 'lobby:update', { summary: summarizeGame(game) });

  res.json({
    id: game.id,
    side,
    token: seat.token,
    watchUrl: `${getBaseUrl(req)}/game/${game.id}`,
    state: buildCompactState(game),
  });
});

app.post('/api/games/:id/move', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game is already finished', result: game.result, endReason: game.endReason });

  const body = req.body || {};
  const token = req.headers['x-seat-token'] || body.token || null;
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  const activeSeat = game.players[activeSide];

  // Flexible harness auth: if a token is provided, validate it against the active seat.
  // If seat is openHarness or no token enforced from browser override, allow seamless play.
  if (token && activeSeat.token && token !== activeSeat.token) {
    // Allow matching the *other* seat only with clear message that it's not their turn
    const otherSide = activeSide === 'white' ? 'black' : 'white';
    if (game.players[otherSide].token === token) {
      return res.status(409).json({ error: `Not your turn. Currently ${activeSide} to move.`, turn: activeSide });
    }
    return res.status(403).json({ error: 'Invalid seat token' });
  }

  const moveInput = body.move || (body.from && body.to ? { from: body.from, to: body.to, promotion: body.promotion } : null);
  if (!moveInput) return res.status(400).json({ error: 'Missing move field (SAN, UCI, or {from, to})' });

  const out = applyGameMove(game, moveInput, {
    thought: body.thought || body.reasoning || body.comment || '',
    confidence: body.confidence,
    thinkTimeMs: body.thinkTimeMs,
  });

  if (out.error) {
    return res.status(400).json(out);
  }
  res.json(out);
});

app.post('/api/games/:id/wait', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const body = req.body || {};
  const forSide = body.forSide || null;
  const timeoutMs = Math.min(45000, Math.max(1000, Number(body.timeoutMs || 25000)));
  const activeSide = game.turn === 'w' ? 'white' : 'black';

  if (game.status === 'finished' || !forSide || forSide === activeSide) {
    return res.json(buildCompactState(game));
  }

  if (!turnWaiters.has(game.id)) turnWaiters.set(game.id, new Set());
  const set = turnWaiters.get(game.id);

  let settled = false;
  const finish = (payload) => {
    if (settled) return;
    settled = true;
    res.json(payload);
  };

  const waiter = {
    forSide,
    resolve: finish,
    timer: setTimeout(() => {
      set.delete(waiter);
      finish({ ...buildCompactState(game), timedOut: true });
    }, timeoutMs),
  };
  set.add(waiter);

  req.on('close', () => {
    clearTimeout(waiter.timer);
    set.delete(waiter);
  });
});

app.post('/api/games/:id/resign', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  clearEngineTimer(game.id);
  const body = req.body || {};
  const token = req.headers['x-seat-token'] || body.token || null;
  let side = body.side;
  if (!side && token) {
    if (game.players.white.token === token) side = 'white';
    else if (game.players.black.token === token) side = 'black';
  }
  if (!side) side = game.turn === 'w' ? 'white' : 'black';

  const winner = side === 'white' ? 'black' : 'white';
  game.status = 'finished';
  game.winner = winner;
  game.result = winner === 'white' ? '1-0' : '0-1';
  game.endReason = 'resignation';
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  store.recordResult(game);
  store.save(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  notifyWaiters(game);
  res.json({ game: pub });
});

app.post('/api/games/:id/draw', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'finished') return res.status(400).json({ error: 'Game already finished' });

  const body = req.body || {};
  const action = body.action || 'offer';
  const side = body.side || (game.turn === 'w' ? 'white' : 'black');

  if (action === 'offer') {
    game.drawOffer = side;
    // Engine accepts draws when position is dead equal or worse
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
        store.recordResult(game);
      } else {
        game.drawOffer = null;
      }
    }
  } else if (action === 'accept' && game.drawOffer && game.drawOffer !== side) {
    clearEngineTimer(game.id);
    game.status = 'finished';
    game.result = '1/2-1/2';
    game.endReason = 'draw_agreement';
    game.winner = null;
    game.drawOffer = null;
    store.recordResult(game);
  } else if (action === 'decline') {
    game.drawOffer = null;
  }

  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  store.save(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  notifyWaiters(game);
  res.json({ game: pub });
});

app.post('/api/games/:id/hint', async (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  try {
    const best = await enginePool.chooseBestMoveAsync(game.fen, 'strong');
    res.json({ hint: best });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Engine hint failed' });
  }
});

app.post('/api/games/:id/takeback', (req, res) => {
  const game = store.getGame(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.moveHistory.length === 0) return res.status(400).json({ error: 'No moves to take back' });
  clearEngineTimer(game.id);

  // If playing vs engine, pop 2 plies if possible so it's human's turn again
  const isVsEngine = game.players.white.type === 'engine' || game.players.black.type === 'engine';
  const popCount = isVsEngine && game.moveHistory.length >= 2 && game.status !== 'finished' ? 2 : 1;
  for (let i = 0; i < popCount && game.moveHistory.length > 0; i++) {
    game.moveHistory.pop();
  }

  const prev = game.moveHistory[game.moveHistory.length - 1];
  const chess = new Chess();
  for (const m of game.moveHistory) chess.move(m.san);
  game.fen = prev ? prev.fen : chess.fen();
  game.pgn = chess.pgn();
  game.turn = chess.turn();
  game.status = 'active';
  game.result = null;
  game.winner = null;
  game.endReason = null;
  game.updatedAt = new Date().toISOString();
  game.updatedAtMs = Date.now();
  store.syncTakeback(game);

  const pub = buildPublicGame(game, false);
  broadcast(game.id, 'game:update', { game: pub });
  res.json({ game: pub });
});

app.get('/api/leaderboard', (_req, res) => {
  res.json({ leaderboard: store.getLeaderboard() });
});

// Trigger a live API-driven demo duel directly from the UI!
app.post('/api/demo/duel', (req, res) => {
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
    game: buildPublicGame(game, false),
  });
});

// ---------- SSE Stream ----------
app.get('/api/games/:id/events', (req, res) => {
  const gameId = req.params.id;
  const game = store.getGame(gameId);
  if (!game) return res.status(404).json({ error: 'Game not found' });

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

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.get(gameId)?.delete(res);
  });
});

// ---------- WebSocket Server ----------
wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const gameId = url.searchParams.get('gameId');
  ws._gameId = gameId || null;

  if (gameId) {
    const game = store.getGame(gameId);
    if (game) {
      ws.send(JSON.stringify({ event: 'game:init', gameId, payload: buildPublicGame(game, false) }));
    }
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'subscribe' && msg.gameId) {
        ws._gameId = msg.gameId;
        const game = store.getGame(msg.gameId);
        if (game) {
          ws.send(JSON.stringify({ event: 'game:init', gameId: msg.gameId, payload: buildPublicGame(game, false) }));
        }
      } else if (msg.type === 'move' && msg.gameId) {
        const game = store.getGame(msg.gameId);
        if (!game) return ws.send(JSON.stringify({ event: 'error', error: 'Game not found' }));
        const out = applyGameMove(game, msg.move, {
          thought: msg.thought || '',
          confidence: msg.confidence,
          thinkTimeMs: msg.thinkTimeMs,
        });
        if (out.error) ws.send(JSON.stringify({ event: 'error', error: out.error, legalMoves: out.legalMoves }));
      } else if (msg.type === 'annotate' && msg.gameId) {
        // Broadcast spectator arrows/circles in real time
        broadcast(msg.gameId, 'board:annotate', { annotations: msg.annotations || [] });
      }
    } catch (_) {}
  });
});

// ---------- Static Frontend & SPA Routing (Pre-compressed in-memory cache) ----------
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const reqPath = req.path === '/' ? '/index.html' : req.path;
  const cached = staticCache.get(reqPath);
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

app.use((req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) return next();
  const indexAsset = staticCache.get('/index.html');
  if (indexAsset) {
    sendCachedStatic(req, res, indexAsset);
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

function gracefulShutdown(sig) {
  console.log(`\n  ✦  Received ${sig}, flushing store…`);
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
