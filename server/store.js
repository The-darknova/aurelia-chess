'use strict';

/**
 * Aurelia Chess — Zero-Dependency SQLite Store (node:sqlite, WAL mode)
 *
 * Stores normalized games, moves, and leaderboard tables with prepared
 * statements, bounded in-memory LRU cache for hot games, and automatic
 * one-time migration from legacy data/store.json.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { Chess } = require('chess.js');

const DATA_DIR = process.env.AURELIA_DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'aurelia.db');
const LEGACY_JSON_PATH = path.join(DATA_DIR, 'store.json');
const CACHE_MAX = 256;
const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEFAULT_START_FEN = STANDARD_START_FEN;

function positionKey(fen) {
  return String(fen || '').trim().split(/\s+/).slice(0, 4).join(' ');
}

function getEffectiveStartFen(game) {
  if (game && (game.startFen || game.initialFen)) return game.startFen || game.initialFen;
  const history = game && Array.isArray(game.moveHistory) ? game.moveHistory : [];
  if (history.length === 0) return (game && game.fen) || STANDARD_START_FEN;
  // Legacy rows created before initial_fen existed: verify move 1 fits standard start
  try {
    const probe = new Chess(STANDARD_START_FEN);
    const m = probe.move(history[0].san);
    if (m && positionKey(probe.fen()) === positionKey(history[0].fen)) {
      return STANDARD_START_FEN;
    }
  } catch (_) {}
  return null;
}

function countPositionOccurrences(game, targetFen) {
  const targetKey = positionKey(targetFen);
  if (!targetKey) return 0;
  const startFen = getEffectiveStartFen(game);
  let count = startFen && positionKey(startFen) === targetKey ? 1 : 0;
  const history = (game && game.moveHistory) || [];
  for (const m of history) {
    if (m && m.fen && positionKey(m.fen) === targetKey) count++;
  }
  return count;
}

function escapePgnHeader(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatPgnDate(isoString) {
  const d = isoString ? new Date(isoString) : new Date();
  if (Number.isNaN(d.getTime())) return '????.??.??';
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}.${m}.${day}`;
}

function buildGamePgn(game) {
  const startFen = getEffectiveStartFen(game) || STANDARD_START_FEN;
  const isCustomFen = startFen.trim() !== STANDARD_START_FEN;
  const result = game.result || '*';
  const headers = [
    `[Event "${escapePgnHeader(game.title || 'Aurelia Chess Arena')}"]`,
    `[Site "Aurelia Chess"]`,
    `[Date "${formatPgnDate(game.createdAt)}"]`,
    `[Round "-"]`,
    `[White "${escapePgnHeader(game.players?.white?.name || 'White')}"]`,
    `[Black "${escapePgnHeader(game.players?.black?.name || 'Black')}"]`,
    `[Result "${escapePgnHeader(result)}"]`,
  ];
  if (isCustomFen) {
    headers.push(`[SetUp "1"]`);
    headers.push(`[FEN "${escapePgnHeader(startFen)}"]`);
  }

  const history = (game && game.moveHistory) || [];
  const tokens = [];
  let startMoveNum = 1;
  let startsWithBlack = false;
  if (isCustomFen) {
    const parts = startFen.trim().split(/\s+/);
    startsWithBlack = parts[1] === 'b';
    const parsed = Number.parseInt(parts[5], 10);
    if (Number.isFinite(parsed) && parsed >= 1) startMoveNum = parsed;
  }

  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (i === 0 && startsWithBlack) {
      tokens.push(`${startMoveNum}... ${m.san}`);
    } else {
      const offset = startsWithBlack ? i + 1 : i;
      const moveNum = startMoveNum + Math.floor(offset / 2);
      if (m.color === 'w' || (startsWithBlack && offset % 2 === 0)) {
        tokens.push(`${moveNum}. ${m.san}`);
      } else {
        tokens.push(m.san);
      }
    }
  }
  tokens.push(result);
  return `${headers.join('\n')}\n\n${tokens.join(' ')}`;
}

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

function computeClockDeadlineMs(game) {
  if (!game || game.status !== 'active') return null;
  const tc = game.timeControl;
  if (!tc || !(tc.initialMs > 0)) return null;
  const historyLen = Array.isArray(game.moveHistory)
    ? game.moveHistory.length
    : (Number(game.moveCount) || 0);
  if (historyLen <= 0) return null;
  const clocks = game.clocks;
  if (!clocks || typeof clocks.lastTickAt !== 'number' || !Number.isFinite(clocks.lastTickAt)) return null;
  const activeSide = game.turn === 'w' ? 'white' : 'black';
  const remaining = Number(clocks[activeSide]);
  if (!Number.isFinite(remaining)) return null;
  return Math.ceil(clocks.lastTickAt + Math.max(0, remaining));
}

function buildSeedShowcaseGame() {
  const movesData = [
    { san: 'e4', thought: 'Opens immediately in the center, releasing queen and bishop.' },
    { san: 'e5', thought: 'Mirrors classically, contesting the d4 square.' },
    { san: 'Nf3', thought: 'Develops with tempo by attacking the undefended e5 pawn.' },
    { san: 'd6', thought: 'Defends solidly via the Philidor structure, though slightly cramped.' },
    { san: 'd4', thought: 'Challenges the center while Black lags in development.' },
    { san: 'Bg4', thought: 'Pins the knight against the queen to ease central pressure.' },
    { san: 'dxe5', thought: 'Opens lines decisively - preparing tactical pressure on f7.' },
    { san: 'Bxf3', thought: 'Trades the active bishop to avoid losing a pawn cleanly.' },
    { san: 'Qxf3', thought: 'Recaptures while keeping a direct gaze down the f-file.' },
    { san: 'dxe5', thought: 'Restores material equality in the center.' },
    { san: 'Bc4', thought: 'Threatens immediate mate on f7 with tempo!' },
    { san: 'Nf6', thought: 'Develops the knight just in time to block the f-file.' },
    { san: 'Qb3', thought: 'Double attack! Hits both f7 and b7 simultaneously.' },
    { san: 'Qe7', thought: 'Guards f7 awkwardly, blocking in the dark-squared bishop.' },
    { san: 'Nc3', thought: 'Prioritizes rapid piece development over grabbing the b7 pawn.' },
    { san: 'c6', thought: 'Protects b7 and reinforces the dark squares.' },
    { san: 'Bg5', thought: 'Pins the knight - Black’s pieces remain severely entangled.' },
    { san: 'b5', thought: 'Attempts to chase the dangerous light-squared bishop.' },
    { san: 'Nxb5', thought: 'Brilliant piece sacrifice! Rips open the queenside around the uncastled king.' },
    { san: 'cxb5', thought: 'Accepts the knight, hoping to consolidate.' },
    { san: 'Bxb5+', thought: 'Recaptures with check, keeping zero breathing room.' },
    { san: 'Nbd7', thought: 'Blocks the check - pinned firmly to the king.' },
    { san: 'O-O-O', thought: 'Castles queenside, bringing the rook straight onto the pinned knight!' },
    { san: 'Rd8', thought: 'Reinforces d7 under immense pressure.' },
    { san: 'Rxd7', thought: 'Shatters the defense with a devastating exchange sacrifice.' },
    { san: 'Rxd7', thought: 'Forced recapture.' },
    { san: 'Rd1', thought: 'Loads up the final reserve onto the d-file pin.' },
    { san: 'Qe6', thought: 'Offers a queen trade to escape the mating net.' },
    { san: 'Bxd7+', thought: 'Forces Black’s knight to step into the fatal deflection.' },
    { san: 'Nxd7', thought: 'Takes back - leaving the back rank undefended.' },
    { san: 'Qb8+', thought: 'Immortal queen sacrifice on the eighth rank!' },
    { san: 'Nxb8', thought: 'Forced to accept the royal gift.' },
    { san: 'Rd8#', thought: 'Checkmate! Harmony and speed triumph over raw material.' },
  ];

  const chess = new Chess();
  const moveHistory = [];
  const evals = [30, 20, 45, 55, 95, 110, 140, 150, 175, 160, 210, 190, 260, 270, 290, 240, 310, 340, 380, 360, 420, 450, 560, 590, 650, 680, 740, 810, 920, 980, 9999, 9999, 9999];
  let ply = 0;
  const baseTs = Date.now() - (3600 * 1000 * 6);
  for (const item of movesData) {
    const m = chess.move(item.san);
    if (!m) break;
    ply++;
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
      timestamp: new Date(baseTs + ply * 4000).toISOString(),
    });
  }

  const updatedAtMs = Math.round(baseTs + 720 * 1000);
  return {
    id: 'opera1858',
    title: 'The Opera House Classic',
    mode: 'showcase',
    status: 'finished',
    result: '1-0',
    endReason: 'checkmate',
    winner: 'white',
    fen: chess.fen(),
    startFen: STANDARD_START_FEN,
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
    createdAt: new Date(baseTs).toISOString(),
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    eloRecorded: false,
  };
}

class Store {
  constructor() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    this.db = new DatabaseSync(DB_PATH);
    this.cache = new Map(); // id -> full game object (bounded LRU)
    this._closed = false;

    this._configurePragmas();
    this._initSchema();
    this._prepareStatements();
    this._bootstrap();
    this._migrateLegacyEngineLeaderboard();
  }

  _configurePragmas() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS games (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        end_reason TEXT,
        winner TEXT,
        fen TEXT NOT NULL,
        pgn TEXT NOT NULL,
        turn TEXT NOT NULL,
        engine_level TEXT NOT NULL,
        move_count INTEGER NOT NULL DEFAULT 0,
        last_san TEXT,
        time_control_json TEXT NOT NULL,
        players_json TEXT NOT NULL,
        clocks_json TEXT NOT NULL,
        draw_offer TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        creator_token TEXT,
        unlisted INTEGER NOT NULL DEFAULT 0,
        initial_fen TEXT,
        elo_recorded INTEGER NOT NULL DEFAULT 0,
        unrated INTEGER NOT NULL DEFAULT 0,
        clock_deadline_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS moves (
        game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        ply INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (game_id, ply)
      );

      CREATE TABLE IF NOT EXISTS leaderboard (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        model TEXT NOT NULL,
        elo INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        draws INTEGER NOT NULL,
        losses INTEGER NOT NULL,
        total_think_ms INTEGER NOT NULL,
        moves INTEGER NOT NULL,
        color TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_games_updated ON games (updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_leaderboard_elo ON leaderboard (elo DESC);
    `);

    // Idempotent column migrations for existing aurelia.db databases
    const cols = new Set(this.db.prepare('PRAGMA table_info(games)').all().map((c) => c.name));
    if (!cols.has('creator_token')) {
      this.db.exec('ALTER TABLE games ADD COLUMN creator_token TEXT');
    }
    if (!cols.has('unlisted')) {
      this.db.exec('ALTER TABLE games ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0');
    }

    // Ensure idx_games_status_updated covers (unlisted, status, updated_at_ms DESC) after unlisted column exists
    const statusIdxCols = this.db.prepare("PRAGMA index_info('idx_games_status_updated')").all()
      .sort((a, b) => a.seqno - b.seqno)
      .map((row) => row.name);
    const expectedStatusIdxCols = ['unlisted', 'status', 'updated_at_ms'];
    if (
      statusIdxCols.length !== expectedStatusIdxCols.length ||
      !expectedStatusIdxCols.every((name, idx) => statusIdxCols[idx] === name)
    ) {
      this.db.exec('DROP INDEX IF EXISTS idx_games_status_updated');
      this.db.exec('CREATE INDEX idx_games_status_updated ON games (unlisted, status, updated_at_ms DESC)');
    }
    // Keep unfiltered listGames (WHERE unlisted = 0 ORDER BY updated_at_ms DESC) free of TEMP B-TREE sorting
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_games_unlisted_updated ON games (unlisted, updated_at_ms DESC)');
    if (!cols.has('initial_fen')) {
      this.db.exec('ALTER TABLE games ADD COLUMN initial_fen TEXT');
    }
    if (!cols.has('elo_recorded')) {
      this.db.exec('ALTER TABLE games ADD COLUMN elo_recorded INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('unrated')) {
      this.db.exec('ALTER TABLE games ADD COLUMN unrated INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('clock_deadline_ms')) {
      this.db.exec('ALTER TABLE games ADD COLUMN clock_deadline_ms INTEGER');
      // Backfill deadline for existing active timed games using the shared helper
      const rows = this.db.prepare(`
        SELECT id, status, turn, move_count, time_control_json, clocks_json
        FROM games
        WHERE status = 'active'
          AND move_count > 0
          AND json_extract(time_control_json, '$.initialMs') > 0
          AND json_extract(clocks_json, '$.lastTickAt') IS NOT NULL
      `).all();
      const updateDeadline = this.db.prepare('UPDATE games SET clock_deadline_ms = ? WHERE id = ?');
      this.db.exec('BEGIN');
      try {
        for (const row of rows) {
          let timeControl = null;
          let clocks = null;
          try { timeControl = JSON.parse(row.time_control_json); } catch (_) {}
          try { clocks = JSON.parse(row.clocks_json); } catch (_) {}
          const deadline = computeClockDeadlineMs({
            status: row.status,
            turn: row.turn,
            moveCount: row.move_count,
            timeControl,
            clocks,
          });
          if (deadline !== null) {
            updateDeadline.run(deadline, row.id);
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Create partial deadline index only after ensuring clock_deadline_ms exists
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_games_clock_deadline ON games (clock_deadline_ms) WHERE status = 'active' AND clock_deadline_ms IS NOT NULL;"
    );
  }

  _prepareStatements() {
    this.stmts = {
      countGames: this.db.prepare('SELECT COUNT(*) AS cnt FROM games'),
      upsertGame: this.db.prepare(`
        INSERT INTO games (
          id, title, mode, status, result, end_reason, winner,
          fen, pgn, turn, engine_level, move_count, last_san,
          time_control_json, players_json, clocks_json, draw_offer,
          created_at, updated_at, updated_at_ms, creator_token, unlisted,
          initial_fen, elo_recorded, unrated, clock_deadline_ms
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          mode = excluded.mode,
          status = excluded.status,
          result = excluded.result,
          end_reason = excluded.end_reason,
          winner = excluded.winner,
          fen = excluded.fen,
          pgn = excluded.pgn,
          turn = excluded.turn,
          engine_level = excluded.engine_level,
          move_count = excluded.move_count,
          last_san = excluded.last_san,
          time_control_json = excluded.time_control_json,
          players_json = excluded.players_json,
          clocks_json = excluded.clocks_json,
          draw_offer = excluded.draw_offer,
          updated_at = excluded.updated_at,
          updated_at_ms = excluded.updated_at_ms,
          creator_token = COALESCE(excluded.creator_token, games.creator_token),
          unlisted = excluded.unlisted,
          initial_fen = COALESCE(excluded.initial_fen, games.initial_fen),
          elo_recorded = MAX(games.elo_recorded, excluded.elo_recorded),
          unrated = MAX(games.unrated, excluded.unrated),
          clock_deadline_ms = excluded.clock_deadline_ms
      `),
      markEloRecorded: this.db.prepare('UPDATE games SET elo_recorded = 1 WHERE id = ? AND elo_recorded = 0'),
      listExpiredTimedGameIds: this.db.prepare(
        "SELECT id FROM games INDEXED BY idx_games_clock_deadline WHERE status = 'active' AND clock_deadline_ms IS NOT NULL AND clock_deadline_ms <= ?"
      ),
      getGame: this.db.prepare('SELECT * FROM games WHERE id = ?'),
      listGames: this.db.prepare('SELECT * FROM games WHERE unlisted = 0 ORDER BY updated_at_ms DESC LIMIT ?'),
      listGamesByStatus: this.db.prepare('SELECT * FROM games WHERE unlisted = 0 AND status = ? ORDER BY updated_at_ms DESC LIMIT ?'),
      countActiveByMode: this.db.prepare("SELECT COUNT(*) AS cnt FROM games WHERE mode = ? AND status = 'active'"),
      pruneByAge: this.db.prepare("DELETE FROM games WHERE id != 'opera1858' AND status != 'active' AND updated_at_ms < ?"),
      pruneByCap: this.db.prepare(`
        DELETE FROM games
        WHERE id != 'opera1858'
          AND id NOT IN (SELECT id FROM games ORDER BY updated_at_ms DESC LIMIT ?)
      `),
      deleteGame: this.db.prepare('DELETE FROM games WHERE id = ?'),
      insertMove: this.db.prepare(`
        INSERT INTO moves (game_id, ply, data_json)
        VALUES (?, ?, ?)
        ON CONFLICT(game_id, ply) DO UPDATE SET data_json = excluded.data_json
      `),
      getMovesByGame: this.db.prepare('SELECT data_json FROM moves WHERE game_id = ? ORDER BY ply ASC'),
      deleteMovesFromPly: this.db.prepare('DELETE FROM moves WHERE game_id = ? AND ply > ?'),
      upsertLeaderboard: this.db.prepare(`
        INSERT INTO leaderboard (
          id, name, type, model, elo, wins, draws, losses, total_think_ms, moves, color
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          type = excluded.type,
          model = excluded.model,
          elo = excluded.elo,
          wins = excluded.wins,
          draws = excluded.draws,
          losses = excluded.losses,
          total_think_ms = excluded.total_think_ms,
          moves = excluded.moves,
          color = excluded.color
      `),
      getLeaderboardRow: this.db.prepare('SELECT * FROM leaderboard WHERE id = ?'),
      listLeaderboard: this.db.prepare('SELECT * FROM leaderboard ORDER BY elo DESC'),
      listLegacyEngineRows: this.db.prepare("SELECT * FROM leaderboard WHERE id LIKE 'engine-aurelia-%'"),
      deleteLeaderboardRow: this.db.prepare('DELETE FROM leaderboard WHERE id = ?'),
    };
  }

  _bootstrap() {
    const { cnt } = this.stmts.countGames.get();
    if (cnt > 0) return;

    if (fs.existsSync(LEGACY_JSON_PATH)) {
      try {
        const raw = fs.readFileSync(LEGACY_JSON_PATH, 'utf8');
        const legacy = JSON.parse(raw);
        const games = Object.values(legacy.games || {});
        const players = Object.values(legacy.leaderboard || {});
        let migratedMoves = 0;

        this.db.exec('BEGIN');
        try {
          for (const p of players) {
            this._writeLeaderboardRow(p);
          }
          for (const g of games) {
            const history = Array.isArray(g.moveHistory) ? g.moveHistory : [];
            const normalized = {
              ...g,
              moveHistory: history,
              updatedAtMs: g.updatedAtMs || Date.parse(g.updatedAt) || Date.now(),
            };
            this._writeGameRow(normalized);
            for (const m of history) {
              this.stmts.insertMove.run(normalized.id, m.ply, JSON.stringify(m));
              migratedMoves++;
            }
          }
          this.db.exec('COMMIT');
          console.log(`  ✦  Migrated legacy store.json -> aurelia.db (${games.length} games, ${migratedMoves} moves, ${players.length} players)`);
          return;
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
      } catch (err) {
        console.error('Failed to migrate legacy store.json, seeding fresh:', err.message);
      }
    }

    // Seed fresh database
    this.db.exec('BEGIN');
    try {
      for (const p of SEED_PLAYERS) {
        this._writeLeaderboardRow(p);
      }
      const showcase = buildSeedShowcaseGame();
      this._writeGameRow(showcase);
      for (const m of showcase.moveHistory) {
        this.stmts.insertMove.run(showcase.id, m.ply, JSON.stringify(m));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      console.error('Failed to seed SQLite store:', err.message);
    }
  }

  _cacheSet(game) {
    if (this.cache.has(game.id)) {
      this.cache.delete(game.id);
    } else if (this.cache.size >= CACHE_MAX) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(game.id, game);
  }

  _cacheGet(id) {
    const game = this.cache.get(id);
    if (!game) return null;
    this.cache.delete(id);
    this.cache.set(id, game);
    return game;
  }

  _writeGameRow(game) {
    const history = game.moveHistory || [];
    const lastMove = history.length ? history[history.length - 1] : null;
    const moveCount = game.moveCount !== undefined && !history.length ? game.moveCount : history.length;
    const lastSan = lastMove ? lastMove.san : (game.lastSan || null);
    const updatedAtMs = game.updatedAtMs || Date.parse(game.updatedAt) || Date.now();
    game.updatedAtMs = updatedAtMs;
    const clockDeadlineMs = computeClockDeadlineMs({
      ...game,
      moveCount,
    });
    game.clockDeadlineMs = clockDeadlineMs;

    this.stmts.upsertGame.run(
      game.id,
      game.title,
      game.mode,
      game.status,
      game.result || null,
      game.endReason || null,
      game.winner || null,
      game.fen,
      game.pgn || '',
      game.turn,
      game.engineLevel || 'club',
      moveCount,
      lastSan,
      JSON.stringify(game.timeControl || { initialMs: 0, incrementMs: 0, label: 'Unlimited' }),
      JSON.stringify(game.players),
      JSON.stringify(game.clocks || { white: 0, black: 0, lastTickAt: null }),
      game.drawOffer || null,
      game.createdAt,
      game.updatedAt,
      updatedAtMs,
      game.creatorToken || null,
      game.unlisted ? 1 : 0,
      game.startFen || game.initialFen || null,
      game.eloRecorded ? 1 : 0,
      game.unrated ? 1 : 0,
      clockDeadlineMs
    );
  }

  _rowToGame(row, moveHistory = null) {
    const game = {
      id: row.id,
      title: row.title,
      mode: row.mode,
      status: row.status,
      result: row.result,
      endReason: row.end_reason,
      winner: row.winner,
      fen: row.fen,
      pgn: row.pgn,
      turn: row.turn,
      engineLevel: row.engine_level,
      moveCount: row.move_count,
      lastSan: row.last_san,
      timeControl: JSON.parse(row.time_control_json),
      players: JSON.parse(row.players_json),
      clocks: JSON.parse(row.clocks_json),
      drawOffer: row.draw_offer,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedAtMs: row.updated_at_ms,
      creatorToken: row.creator_token || null,
      unlisted: Boolean(row.unlisted),
      startFen: row.initial_fen || null,
      eloRecorded: Boolean(row.elo_recorded),
      unrated: Boolean(row.unrated || (row.initial_fen && row.initial_fen !== STANDARD_START_FEN)),
      clockDeadlineMs: row.clock_deadline_ms ?? null,
    };
    if (moveHistory !== null) {
      game.moveHistory = moveHistory;
    }
    return game;
  }

  _writeLeaderboardRow(p) {
    this.stmts.upsertLeaderboard.run(
      p.id,
      p.name,
      p.type,
      p.model,
      p.elo,
      p.wins,
      p.draws,
      p.losses,
      p.totalThinkMs || 0,
      p.moves || 0,
      p.color || '#c9a45c'
    );
  }

  _rowToLeaderboard(row) {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      model: row.model,
      elo: row.elo,
      wins: row.wins,
      draws: row.draws,
      losses: row.losses,
      totalThinkMs: row.total_think_ms,
      moves: row.moves,
      color: row.color,
    };
  }

  createGame(opts = {}) {
    const id = opts.id || makeId(8);
    const mode = opts.mode || 'agent_vs_engine';
    const engineLevel = opts.engineLevel || 'club';
    const timeControl = opts.timeControl || { initialMs: 0, incrementMs: 0, label: 'Unlimited' };
    const rawStartFen = typeof opts.startFen === 'string' && opts.startFen.trim() ? opts.startFen.trim() : null;
    const rawFen = typeof opts.fen === 'string' && opts.fen.trim() ? opts.fen.trim() : null;
    const importedMoves = Array.isArray(opts.moveHistory) ? opts.moveHistory : [];
    const startFen = rawStartFen
      ? new Chess(rawStartFen).fen()
      : (!importedMoves.length && rawFen ? new Chess(rawFen).fen() : STANDARD_START_FEN);
    const currentFen = rawFen ? new Chess(rawFen).fen() : startFen;
    const isCustomFen = startFen !== STANDARD_START_FEN;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const makeSeat = (side, cfg = {}) => ({
      name: cfg.name || (side === 'white' ? 'White Seat' : 'Black Seat'),
      type: cfg.type || 'agent',
      model: cfg.model || (cfg.type === 'engine' ? `Aurelia ${engineLevel}` : cfg.type === 'human' ? 'Human Player' : 'Unclaimed Agent'),
      color: cfg.color || (side === 'white' ? '#c9a45c' : '#8fa998'),
      joined: cfg.joined !== undefined ? cfg.joined : cfg.type !== 'agent',
      token: cfg.type === 'agent' || cfg.type === 'human' || cfg.requireToken ? makeToken() : null,
      openHarness: cfg.openHarness !== false,
    });

    const game = {
      id,
      title: opts.title || 'Agent Arena Match',
      mode,
      status: 'active',
      result: null,
      endReason: null,
      winner: null,
      fen: currentFen,
      startFen,
      pgn: '',
      turn: currentFen.split(' ')[1] || 'w',
      timeControl,
      players: {
        white: makeSeat('white', opts.white),
        black: makeSeat('black', opts.black),
      },
      clocks: {
        white: timeControl.initialMs || 0,
        black: timeControl.initialMs || 0,
        lastTickAt: null,
      },
      engineLevel,
      moveHistory: importedMoves,
      drawOffer: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      updatedAtMs: nowMs,
      creatorToken: makeToken(),
      unlisted: Boolean(opts.unlisted),
      unrated: Boolean(opts.unrated || isCustomFen || importedMoves.length > 0),
      eloRecorded: false,
    };

    if (importedMoves.length > 0 || isCustomFen) {
      game.pgn = buildGamePgn(game);
    }

    if (mode === 'agent_vs_agent' && (!game.players.white.joined || !game.players.black.joined)) {
      game.status = 'waiting';
    }

    if (importedMoves.length > 0) {
      this.db.exec('BEGIN');
      try {
        this._writeGameRow(game);
        for (const m of importedMoves) {
          this.stmts.insertMove.run(game.id, m.ply, JSON.stringify(m));
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } else {
      this._writeGameRow(game);
    }
    this._cacheSet(game);
    return game;
  }

  getGame(id) {
    const cached = this._cacheGet(id);
    if (cached) return cached;

    const row = this.stmts.getGame.get(id);
    if (!row) return null;

    const moveRows = this.stmts.getMovesByGame.all(id);
    const moveHistory = moveRows.map((r) => JSON.parse(r.data_json));
    const game = this._rowToGame(row, moveHistory);
    this._cacheSet(game);
    return game;
  }

  listGames(limit = 50, statusFilter = null) {
    const rows = statusFilter
      ? this.stmts.listGamesByStatus.all(statusFilter, limit)
      : this.stmts.listGames.all(limit);
    return rows.map((row) => this._rowToGame(row, null));
  }

  appendMove(game, entry) {
    this.db.exec('BEGIN');
    try {
      this.stmts.insertMove.run(game.id, entry.ply, JSON.stringify(entry));
      this._writeGameRow(game);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this._cacheSet(game);
  }

  syncTakeback(game) {
    this.db.exec('BEGIN');
    try {
      this.stmts.deleteMovesFromPly.run(game.id, game.moveHistory.length);
      this._writeGameRow(game);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this._cacheSet(game);
  }

  save(game = null) {
    if (!game) return;
    this._writeGameRow(game);
    this._cacheSet(game);
  }

  deleteGame(id) {
    this.cache.delete(id);
    const info = this.stmts.deleteGame.run(id);
    return info.changes > 0;
  }

  countActiveByMode(mode) {
    const row = this.stmts.countActiveByMode.get(mode);
    return row ? Number(row.cnt) : 0;
  }

  listExpiredTimedGameIds(now = Date.now()) {
    return this.stmts.listExpiredTimedGameIds.all(now).map((row) => row.id);
  }

  _migrateLegacyEngineLeaderboard() {
    const legacyRows = this.stmts.listLegacyEngineRows.all();
    if (!legacyRows.length) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let merged = 0;
      for (const row of legacyRows) {
        if (row.type !== 'engine') continue;
        const suffix = row.id.slice('engine-aurelia-'.length).replace(/^-+|-+$/g, '');
        if (!suffix) continue;
        const targetId = `engine-${suffix}`;
        if (targetId === row.id) continue;

        const targetRow = this.stmts.getLeaderboardRow.get(targetId);
        if (targetRow) {
          const target = this._rowToLeaderboard(targetRow);
          const legacy = this._rowToLeaderboard(row);
          target.wins += legacy.wins;
          target.draws += legacy.draws;
          target.losses += legacy.losses;
          target.totalThinkMs += legacy.totalThinkMs;
          target.moves += legacy.moves;
          // Legacy duplicate engine rows started at 1300 Elo; preserve net Elo delta on merge
          target.elo += (legacy.elo - 1300);
          this._writeLeaderboardRow(target);
        } else {
          const moved = this._rowToLeaderboard(row);
          moved.id = targetId;
          this._writeLeaderboardRow(moved);
        }
        this.stmts.deleteLeaderboardRow.run(row.id);
        merged++;
      }
      this.db.exec('COMMIT');
      if (merged > 0) {
        console.log(`  ✦  Merged ${merged} legacy engine-aurelia-* leaderboard row(s) into engine-*`);
      }
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  pruneOldGames({ maxGames = 2000, maxAgeDays = 14 } = {}) {
    const cutoffMs = Date.now() - maxAgeDays * 86_400_000;
    const aged = this.stmts.pruneByAge.run(cutoffMs).changes || 0;
    const capped = this.stmts.pruneByCap.run(maxGames).changes || 0;
    if (aged + capped > 0) {
      // Drop evicted games from LRU cache
      for (const id of Array.from(this.cache.keys())) {
        if (!this.stmts.getGame.get(id)) this.cache.delete(id);
      }
    }
    return aged + capped;
  }

  _leaderboardSlug(player) {
    if (player && player.type === 'engine') {
      if (player.level) {
        return `engine-${String(player.level).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28)}`;
      }
      const match = /^aurelia\s+(master|strong|club|casual)$/i.exec(String(player.name || '').trim());
      if (match) {
        return `engine-${match[1].toLowerCase()}`;
      }
    }
    const type = (player && player.type) || 'agent';
    return `${type}-${String((player && player.name) || 'anon').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28)}`;
  }

  ensureLeaderboardEntry(player) {
    const slug = this._leaderboardSlug(player);
    const existing = this.stmts.getLeaderboardRow.get(slug);
    if (existing) return this._rowToLeaderboard(existing);

    const entry = {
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
    this._writeLeaderboardRow(entry);
    return entry;
  }

  recordResult(game) {
    if (
      !game ||
      !game.result ||
      game.mode === 'demo' ||
      game.mode === 'showcase' ||
      game.unrated ||
      (game.startFen && game.startFen !== STANDARD_START_FEN) ||
      (game.initialFen && game.initialFen !== STANDARD_START_FEN)
    ) return false;
    if (game.eloRecorded) return false;
    // Require at least 10 plies (5 full moves) to prevent 0-move resign Elo farming
    if (!game.moveHistory || game.moveHistory.length < 10) return false;

    const wSlug = this._leaderboardSlug(game.players.white);
    const bSlug = this._leaderboardSlug(game.players.black);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim = this.stmts.markEloRecorded.run(game.id);
      if (!claim || claim.changes === 0) {
        this.db.exec('ROLLBACK');
        game.eloRecorded = true;
        return false;
      }

      if (wSlug !== bSlug) {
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

        this._writeLeaderboardRow(wEntry);
        this._writeLeaderboardRow(bEntry);
      }

      this.db.exec('COMMIT');
      game.eloRecorded = true;
      this._cacheSet(game);
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getLeaderboard() {
    return this.stmts.listLeaderboard.all().map((row) => {
      const p = this._rowToLeaderboard(row);
      const games = p.wins + p.draws + p.losses;
      return {
        ...p,
        games,
        winRate: games > 0 ? Math.round((p.wins / games) * 100) : 0,
        avgThinkMs: p.moves > 0 ? Math.round(p.totalThinkMs / p.moves) : 0,
      };
    });
  }

  flushSync() {
    if (this._closed) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch (_) {}
  }

  close() {
    if (this._closed) return;
    this.flushSync();
    this._closed = true;
    try {
      this.db.close();
    } catch (_) {}
  }
}

module.exports = {
  Store,
  makeId,
  makeToken,
  computeClockDeadlineMs,
  DB_PATH,
  STANDARD_START_FEN,
  DEFAULT_START_FEN,
  positionKey,
  countPositionOccurrences,
  buildGamePgn,
};
