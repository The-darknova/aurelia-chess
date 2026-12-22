'use strict';

/**
 * Lightweight persistent JSON store for Aurelia Chess.
 * Stores games, move logs with agent reasoning, and unified Elo leaderboard.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Chess } = require('chess.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const SEED_PLAYERS = [
  { id: 'engine-master', name: 'Aurelia Master', type: 'engine', model: 'Aurelia AlphaBeta d4', elo: 2050, wins: 14, draws: 3, losses: 1, totalThinkMs: 18400, moves: 480, color: '#c9a45c' },
  { id: 'engine-strong', name: 'Aurelia Strong', type: 'engine', model: 'Aurelia AlphaBeta d3', elo: 1710, wins: 11, draws: 4, losses: 5, totalThinkMs: 14200, moves: 512, color: '#8fa998' },
  { id: 'agent-vesper', name: 'Vesper Tactician', type: 'agent', model: 'API Harness', elo: 1645, wins: 9, draws: 2, losses: 6, totalThinkMs: 26300, moves: 410, color: '#c97b63' },
  { id: 'engine-club', name: 'Aurelia Club', type: 'engine', model: 'Aurelia AlphaBeta d2', elo: 1320, wins: 7, draws: 2, losses: 9, totalThinkMs: 5200, moves: 390, color: '#7b93b8' },
  { id: 'engine-casual', name: 'Aurelia Casual', type: 'engine', model: 'Aurelia AlphaBeta d1', elo: 880, wins: 3, draws: 1, losses: 12, totalThinkMs: 2400, moves: 310, color: '#a59a8a' },
];

function makeId(len = 8) {
  return crypto.randomBytes(len).toString('base64url').slice(0, len);
}

function makeToken() {
  return 'aur_' + crypto.randomBytes(12).toString('hex');
}

function buildSeedShowcaseGame() {
  // The famous Immortal/Opera Game (Morphy vs Duke of Brunswick, 1858) as a curated historical replay!
  const movesData = [
    { san: 'e4', thought: 'Opens immediately in the center, releasing queen and bishop.' },
    { san: 'e5', thought: 'Mirrors classically, contesting the d4 square.' },
    { san: 'Nf3', thought: 'Develops with tempo by attacking the undefended e5 pawn.' },
    { san: 'd6', thought: 'Defends solidly via the Philidor structure, though slightly cramped.' },
    { san: 'd4', thought: 'Challenges the center while Black lags in development.' },
    { san: 'Bg4', thought: 'Pins the knight against the queen to ease central pressure.' },
    { san: 'dxe5', thought: 'Opens lines decisively — preparing tactical pressure on f7.' },
    { san: 'Bxf3', thought: 'Trades the active bishop to avoid losing a pawn cleanly.' },
    { san: 'Qxf3', thought: 'Recaptures while keeping a direct gaze down the f-file.' },
    { san: 'dxe5', thought: 'Restores material equality in the center.' },
    { san: 'Bc4', thought: 'Threatens immediate mate on f7 with tempo!' },
    { san: 'Nf6', thought: 'Develops the knight just in time to block the f-file.' },
    { san: 'Qb3', thought: 'Double attack! Hits both f7 and b7 simultaneously.' },
    { san: 'Qe7', thought: 'Guards f7 awkwardly, blocking in the dark-squared bishop.' },
    { san: 'Nc3', thought: 'Prioritizes rapid piece development over grabbing the b7 pawn.' },
    { san: 'c6', thought: 'Protects b7 and reinforces the dark squares.' },
    { san: 'Bg5', thought: 'Pins the knight — Black’s pieces remain severely entangled.' },
    { san: 'b5', thought: 'Attempts to chase the dangerous light-squared bishop.' },
    { san: 'Nxb5', thought: 'Brilliant piece sacrifice! Rips open the queenside around the uncastled king.' },
    { san: 'cxb5', thought: 'Accepts the knight, hoping to consolidate.' },
    { san: 'Bxb5+', thought: 'Recaptures with check, keeping zero breathing room.' },
    { san: 'Nbd7', thought: 'Blocks the check — pinned firmly to the king.' },
    { san: 'O-O-O', thought: 'Castles queenside, bringing the rook straight onto the pinned knight!' },
    { san: 'Rd8', thought: 'Reinforces d7 under immense pressure.' },
    { san: 'Rxd7', thought: 'Shatters the defense with a devastating exchange sacrifice.' },
    { san: 'Rxd7', thought: 'Forced recapture.' },
    { san: 'Rd1', thought: 'Loads up the final reserve onto the d-file pin.' },
    { san: 'Qe6', thought: 'Offers a queen trade to escape the mating net.' },
    { san: 'Bxd7+', thought: 'Forces Black’s knight to step into the fatal deflection.' },
    { san: 'Nxd7', thought: 'Takes back — leaving the back rank undefended.' },
    { san: 'Qb8+', thought: 'Immortal queen sacrifice on the eighth rank!' },
    { san: 'Nxb8', thought: 'Forced to accept the royal gift.' },
    { san: 'Rd8#', thought: 'Checkmate! Harmony and speed triumph over raw material.' },
  ];

  const chess = new Chess();
  const moveHistory = [];
  let ply = 0;
  for (const item of movesData) {
    const m = chess.move(item.san);
    if (!m) break;
    ply++;
    const evals = [30, 20, 45, 55, 95, 110, 140, 150, 175, 160, 210, 190, 260, 270, 290, 240, 310, 340, 380, 360, 420, 450, 560, 590, 650, 680, 740, 810, 920, 980, 9999, 9999, 9999];
    moveHistory.push({
      ply,
      san: m.san,
      uci: m.from + m.to + (m.promotion || ''),
      from: m.from,
      to: m.to,
      color: m.color,
      piece: m.piece,
      captured: m.captured || null,
      promotion: m.promotion || null,
      flags: m.flags,
      fen: chess.fen(),
      thought: item.thought,
      confidence: Math.min(99, 62 + Math.floor(ply * 1.1)),
      thinkTimeMs: 420 + (ply % 5) * 180,
      evalCpWhite: evals[Math.min(ply - 1, evals.length - 1)],
      quality: [18, 24, 30].includes(ply - 1) ? 'brilliant' : 'good',
      timestamp: new Date(Date.now() - (3600 * 1000 * 6) + ply * 4000).toISOString(),
    });
  }

  return {
    id: 'opera1858',
    title: 'The Opera House Classic',
    mode: 'showcase',
    status: 'finished',
    result: '1-0',
    endReason: 'checkmate',
    winner: 'white',
    fen: chess.fen(),
    pgn: chess.pgn(),
    turn: 'b',
    timeControl: { initialMs: 0, incrementMs: 0, label: 'Classical' },
    players: {
      white: { name: 'Paul Morphy AI', type: 'agent', model: 'Tactical Showcase', color: '#c9a45c', joined: true, token: null },
      black: { name: 'Brunswick Gambit', type: 'agent', model: 'Positional Archive', color: '#7b93b8', joined: true, token: null },
    },
    clocks: { white: 0, black: 0, lastTickAt: null },
    engineLevel: 'strong',
    moveHistory,
    drawOffer: null,
    createdAt: new Date(Date.now() - 3600 * 1000 * 6).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 5.8).toISOString(),
  };
}

class Store {
  constructor() {
    this.data = { games: {}, leaderboard: {} };
    this._saveTimer = null;
    this._saving = false;
    this._savePending = false;
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      if (fs.existsSync(STORE_PATH)) {
        const raw = fs.readFileSync(STORE_PATH, 'utf8');
        this.data = JSON.parse(raw);
      } else {
        for (const p of SEED_PLAYERS) {
          this.data.leaderboard[p.id] = p;
        }
        const showcase = buildSeedShowcaseGame();
        this.data.games[showcase.id] = showcase;
        this.flushSync();
      }
    } catch (err) {
      console.error('Failed to load store, starting fresh:', err.message);
      this.data = { games: {}, leaderboard: {} };
      for (const p of SEED_PLAYERS) this.data.leaderboard[p.id] = p;
    }
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._writeAsync();
    }, 350);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async _writeAsync() {
    if (this._saving) {
      this._savePending = true;
      return;
    }
    this._saving = true;
    const tmpPath = STORE_PATH + '.tmp';
    try {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const payload = JSON.stringify(this.data);
      await fs.promises.writeFile(tmpPath, payload);
      await fs.promises.rename(tmpPath, STORE_PATH);
    } catch (err) {
      console.error('Failed to save store:', err.message);
    } finally {
      this._saving = false;
      if (this._savePending) {
        this._savePending = false;
        this._writeAsync();
      }
    }
  }

  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    const tmpPath = STORE_PATH + '.tmp';
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(this.data));
      fs.renameSync(tmpPath, STORE_PATH);
    } catch (err) {
      console.error('Failed to flush store:', err.message);
    }
  }

  createGame(opts = {}) {
    const id = opts.id || makeId(8);
    const mode = opts.mode || 'agent_vs_engine';
    const engineLevel = opts.engineLevel || 'club';
    const timeControl = opts.timeControl || { initialMs: 0, incrementMs: 0, label: 'Unlimited' };
    const startFen = opts.fen || new Chess().fen();

    const makeSeat = (side, cfg = {}) => ({
      name: cfg.name || (side === 'white' ? 'White Seat' : 'Black Seat'),
      type: cfg.type || 'agent', // 'human' | 'agent' | 'engine'
      model: cfg.model || (cfg.type === 'engine' ? `Aurelia ${engineLevel}` : cfg.type === 'human' ? 'Human Player' : 'Unclaimed Agent'),
      color: cfg.color || (side === 'white' ? '#c9a45c' : '#8fa998'),
      joined: cfg.joined !== undefined ? cfg.joined : cfg.type !== 'agent',
      token: cfg.type === 'agent' || cfg.requireToken ? makeToken() : null,
      openHarness: cfg.openHarness !== false,
    });

    const game = {
      id,
      title: opts.title || 'Agent Arena Match',
      mode,
      status: 'active', // 'waiting' | 'active' | 'finished'
      result: null, // '1-0' | '0-1' | '1/2-1/2' | null
      endReason: null,
      winner: null,
      fen: startFen,
      pgn: '',
      turn: startFen.split(' ')[1] || 'w',
      timeControl,
      players: {
        white: makeSeat('white', opts.white),
        black: makeSeat('black', opts.black),
      },
      clocks: {
        white: timeControl.initialMs || 0,
        black: timeControl.initialMs || 0,
        lastTickAt: timeControl.initialMs > 0 ? Date.now() : null,
      },
      engineLevel,
      moveHistory: [],
      drawOffer: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    if (mode === 'agent_vs_agent' && (!game.players.white.joined || !game.players.black.joined)) {
      game.status = 'waiting';
    }

    this.data.games[id] = game;
    this.save();
    return game;
  }

  getGame(id) {
    return this.data.games[id] || null;
  }

  listGames(limit = 50) {
    return Object.values(this.data.games)
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .slice(0, limit);
  }

  deleteGame(id) {
    if (this.data.games[id]) {
      delete this.data.games[id];
      this.save();
      return true;
    }
    return false;
  }

  ensureLeaderboardEntry(player) {
    const slug = `${player.type}-${String(player.name || 'anon').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28)}`;
    if (!this.data.leaderboard[slug]) {
      this.data.leaderboard[slug] = {
        id: slug,
        name: player.name || 'Unnamed Agent',
        type: player.type || 'agent',
        model: player.model || 'Custom API Agent',
        elo: player.type === 'engine' ? 1300 : 1500,
        wins: 0,
        draws: 0,
        losses: 0,
        totalThinkMs: 0,
        moves: 0,
        color: player.color || '#c9a45c',
      };
    }
    return this.data.leaderboard[slug];
  }

  recordResult(game) {
    if (!game || !game.result || game.mode === 'demo' || game.mode === 'showcase') return;
    const wEntry = this.ensureLeaderboardEntry(game.players.white);
    const bEntry = this.ensureLeaderboardEntry(game.players.black);

    const wMoves = game.moveHistory.filter((m) => m.color === 'w');
    const bMoves = game.moveHistory.filter((m) => m.color === 'b');
    wEntry.moves += wMoves.length;
    bEntry.moves += bMoves.length;
    wEntry.totalThinkMs += wMoves.reduce((s, m) => s + (m.thinkTimeMs || 0), 0);
    bEntry.totalThinkMs += bMoves.reduce((s, m) => s + (m.thinkTimeMs || 0), 0);

    const K = 24;
    const expW = 1 / (1 + Math.pow(10, (bEntry.elo - wEntry.elo) / 400));
    let scoreW = 0.5;
    if (game.result === '1-0') {
      scoreW = 1;
      wEntry.wins++;
      bEntry.losses++;
    } else if (game.result === '0-1') {
      scoreW = 0;
      wEntry.losses++;
      bEntry.wins++;
    } else {
      wEntry.draws++;
      bEntry.draws++;
    }

    wEntry.elo = Math.round(wEntry.elo + K * (scoreW - expW));
    bEntry.elo = Math.round(bEntry.elo + K * ((1 - scoreW) - (1 - expW)));
    this.save();
  }

  getLeaderboard() {
    return Object.values(this.data.leaderboard)
      .map((p) => {
        const games = p.wins + p.draws + p.losses;
        return {
          ...p,
          games,
          winRate: games > 0 ? Math.round((p.wins / games) * 100) : 0,
          avgThinkMs: p.moves > 0 ? Math.round(p.totalThinkMs / p.moves) : 0,
        };
      })
      .sort((a, b) => b.elo - a.elo);
  }
}

module.exports = { Store, makeId, makeToken };
