'use strict';

/**
 * Aurelia Chess Engine — Ultra-Fast Zero-Allocation 0x88 Search
 *
 * Features:
 * - Int8Array(128) 0x88 board representation
 * - Pre-allocated per-ply move & undo buffers (zero GC pressure during search)
 * - Zobrist hashing with 65,536-entry typed-array Transposition Table
 * - Iterative deepening negamax + alpha-beta + quiescence search
 * - MVV-LVA + TT-move + killer move ordering
 * - Curated opening book + single chess.js validation pass at root
 */

const { Chess } = require('chess.js');

// Exported centipawn piece values (preserved API)
const PIECE_VALUES = {
  p: 100,
  n: 320,
  b: 335,
  r: 500,
  q: 900,
  k: 20000,
};

// Piece codes for 0x88 Int8Array: 0=empty, +1..+6 white, -1..-6 black
const EMPTY = 0;
const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
const TYPE_VAL = new Int16Array([0, 100, 320, 335, 500, 900, 20000]);
const TYPE_CHAR = ['', 'p', 'n', 'b', 'r', 'q', 'k'];

// Piece-Square Tables (row 0 = rank 8 ... row 7 = rank 1, white perspective)
const PST_RAW = {
  1: [
     0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
     5,  5, 10, 27, 27, 10,  5,  5,
     0,  0,  0, 24, 24,  0,  0,  0,
     5, -5,-10,  0,  0,-10, -5,  5,
     5, 10, 10,-22,-22, 10, 10,  5,
     0,  0,  0,  0,  0,  0,  0,  0,
  ],
  2: [
   -50,-40,-30,-30,-30,-30,-40,-50,
   -40,-20,  0,  0,  0,  0,-20,-40,
   -30,  0, 12, 16, 16, 12,  0,-30,
   -30,  5, 16, 22, 22, 16,  5,-30,
   -30,  0, 16, 22, 22, 16,  0,-30,
   -30,  5, 12, 16, 16, 12,  5,-30,
   -40,-20,  0,  5,  5,  0,-20,-40,
   -50,-40,-30,-30,-30,-30,-40,-50,
  ],
  3: [
   -20,-10,-10,-10,-10,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  8, 12, 12,  8,  0,-10,
   -10,  6,  8, 14, 14,  8,  6,-10,
   -10,  0, 12, 14, 14, 12,  0,-10,
   -10, 10, 10, 10, 10, 10, 10,-10,
   -10,  6,  0,  0,  0,  0,  6,-10,
   -20,-10,-10,-10,-10,-10,-10,-20,
  ],
  4: [
     0,  0,  0,  0,  0,  0,  0,  0,
     6, 12, 12, 12, 12, 12, 12,  6,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
     0,  0,  0,  6,  6,  0,  0,  0,
  ],
  5: [
   -20,-10,-10, -5, -5,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5,  5,  5,  5,  0,-10,
    -5,  0,  5,  5,  5,  5,  0, -5,
     0,  0,  5,  5,  5,  5,  0, -5,
   -10,  5,  5,  5,  5,  5,  0,-10,
   -10,  0,  5,  0,  0,  0,  0,-10,
   -20,-10,-10, -5, -5,-10,-10,-20,
  ],
  6: [
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -20,-30,-30,-40,-40,-30,-30,-20,
   -10,-20,-20,-20,-20,-20,-20,-10,
    20, 20,  0,  0,  0,  0, 20, 20,
    20, 32, 10,  0,  0, 10, 32, 20,
  ],
};

const PST_K_END_RAW = [
   -50,-40,-30,-20,-20,-30,-40,-50,
   -30,-20,-10,  0,  0,-10,-20,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-30,  0,  0,  0,  0,-30,-30,
   -50,-30,-30,-30,-30,-30,-30,-50,
];

// Flat 0x88 PST tables indexed by [pieceIdx (0..11) * 128 + sq] or separate white/black
const PST_W = Array.from({ length: 7 }, () => new Int16Array(128));
const PST_B = Array.from({ length: 7 }, () => new Int16Array(128));
const PST_K_END_W = new Int16Array(128);
const PST_K_END_B = new Int16Array(128);

for (let t = 1; t <= 6; t++) {
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const sq = (r << 4) | c;
      PST_W[t][sq] = PST_RAW[t][r * 8 + c];
      PST_B[t][sq] = PST_RAW[t][(7 - r) * 8 + c];
    }
  }
}
for (let r = 0; r < 8; r++) {
  for (let c = 0; c < 8; c++) {
    const sq = (r << 4) | c;
    PST_K_END_W[sq] = PST_K_END_RAW[r * 8 + c];
    PST_K_END_B[sq] = PST_K_END_RAW[(7 - r) * 8 + c];
  }
}

// Piece-direction offsets in 0x88
const KNIGHT_DIRS = new Int8Array([-33, -31, -18, -14, 14, 18, 31, 33]);
const BISHOP_DIRS = new Int8Array([-17, -15, 15, 17]);
const ROOK_DIRS   = new Int8Array([-16, -1, 1, 16]);
const KING_DIRS   = new Int8Array([-17, -16, -15, -1, 1, 15, 16, 17]);

// Move flags packed into 32-bit int:
// from (7 bits: 0..6) | (to << 7: 7..13) | (promo << 14: 14..17) | (flags << 18: 18..22)
const FLAG_CAP    = 1;
const FLAG_EP     = 2;
const FLAG_CASTLE = 4;
const FLAG_DPUSH  = 8;

const CASTLE_WK = 1, CASTLE_WQ = 2, CASTLE_BK = 4, CASTLE_BQ = 8;

// Castling mask table: update castle &= CASTLE_MASK[from] & CASTLE_MASK[to]
const CASTLE_MASK = new Uint8Array(128).fill(15);
CASTLE_MASK[0x74] &= ~(CASTLE_WK | CASTLE_WQ); // e1
CASTLE_MASK[0x77] &= ~CASTLE_WK;               // h1
CASTLE_MASK[0x70] &= ~CASTLE_WQ;               // a1
CASTLE_MASK[0x04] &= ~(CASTLE_BK | CASTLE_BQ); // e8
CASTLE_MASK[0x07] &= ~CASTLE_BK;               // h8
CASTLE_MASK[0x00] &= ~CASTLE_BQ;               // a8

// Deterministic PRNG (Mulberry32) for Zobrist keys
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}
const zrng = makeRng(0xA7E11A55);
// 12 piece indices (0..5 white P..K, 6..11 black p..k) * 128 squares
const Z_PIECE_LO = new Uint32Array(12 * 128);
const Z_PIECE_HI = new Uint32Array(12 * 128);
for (let i = 0; i < 12 * 128; i++) {
  Z_PIECE_LO[i] = zrng();
  Z_PIECE_HI[i] = zrng();
}
const Z_SIDE_LO = zrng();
const Z_SIDE_HI = zrng();
const Z_CASTLE_LO = new Uint32Array(16);
const Z_CASTLE_HI = new Uint32Array(16);
for (let i = 0; i < 16; i++) {
  Z_CASTLE_LO[i] = zrng();
  Z_CASTLE_HI[i] = zrng();
}
const Z_EP_LO = new Uint32Array(9); // 0..7 file, 8=none
const Z_EP_HI = new Uint32Array(9);
for (let i = 0; i < 9; i++) {
  Z_EP_LO[i] = zrng();
  Z_EP_HI[i] = zrng();
}

function pieceZIndex(p) {
  return p > 0 ? p - 1 : (-p - 1) + 6;
}

// Fixed-size Transposition Table (65,536 entries)
const TT_SIZE = 1 << 16;
const TT_MASK = TT_SIZE - 1;
const TT_EMPTY = 0, TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;
const ttHashLo = new Uint32Array(TT_SIZE);
const ttHashHi = new Uint32Array(TT_SIZE);
const ttDepth  = new Int8Array(TT_SIZE);
const ttFlag   = new Uint8Array(TT_SIZE);
const ttScore  = new Int32Array(TT_SIZE);
const ttMove   = new Int32Array(TT_SIZE);

// Pre-allocated search stacks (MAX_PLY = 32, MAX_MOVES = 220)
const MAX_PLY = 32;
const MAX_MOVES = 220;
const moveBufs = Array.from({ length: MAX_PLY }, () => new Int32Array(MAX_MOVES));
const scoreBufs = Array.from({ length: MAX_PLY }, () => new Int32Array(MAX_MOVES));
const killer1 = new Int32Array(MAX_PLY);
const killer2 = new Int32Array(MAX_PLY);

// Undo stacks
const uCap     = new Int8Array(MAX_PLY + 4);
const uCastle  = new Uint8Array(MAX_PLY + 4);
const uEp      = new Int8Array(MAX_PLY + 4);
const uHashLo  = new Uint32Array(MAX_PLY + 4);
const uHashHi  = new Uint32Array(MAX_PLY + 4);
const uWKing   = new Uint8Array(MAX_PLY + 4);
const uBKing   = new Uint8Array(MAX_PLY + 4);

// Search state (reused across calls)
const posBoard = new Int8Array(128);
let posSide = 1; // 1 = white, -1 = black
let posCastle = 0;
let posEp = -1;
let posWKing = 0x74;
let posBKing = 0x04;
let posHashLo = 0;
let posHashHi = 0;
let searchNodes = 0;
let searchDeadline = 0;
let searchAborted = false;

const FILES = 'abcdefgh';
const RANKS = '87654321';

function sqToAlg(sq) {
  return FILES[sq & 7] + RANKS[sq >> 4];
}

function packMove(from, to, promo, flags) {
  return from | (to << 7) | (promo << 14) | (flags << 18);
}

function parseFenTo0x88(fen) {
  posBoard.fill(0);
  const parts = fen.split(' ');
  const rows = parts[0].split('/');
  posWKing = -1;
  posBKing = -1;
  posHashLo = 0;
  posHashHi = 0;

  for (let r = 0; r < 8; r++) {
    const row = rows[r];
    let c = 0;
    for (let i = 0; i < row.length; i++) {
      const ch = row.charCodeAt(i);
      if (ch >= 49 && ch <= 56) {
        c += ch - 48;
      } else {
        const sq = (r << 4) | c;
        let p = 0;
        switch (ch) {
          case 80: p = P; break; case 78: p = N; break; case 66: p = B; break;
          case 82: p = R; break; case 81: p = Q; break; case 75: p = K; posWKing = sq; break;
          case 112: p = -P; break; case 110: p = -N; break; case 98: p = -B; break;
          case 114: p = -R; break; case 113: p = -Q; break; case 107: p = -K; posBKing = sq; break;
        }
        posBoard[sq] = p;
        const zi = pieceZIndex(p) * 128 + sq;
        posHashLo ^= Z_PIECE_LO[zi];
        posHashHi ^= Z_PIECE_HI[zi];
        c++;
      }
    }
  }

  posSide = parts[1] === 'b' ? -1 : 1;
  if (posSide === -1) {
    posHashLo ^= Z_SIDE_LO;
    posHashHi ^= Z_SIDE_HI;
  }

  posCastle = 0;
  const cStr = parts[2] || '-';
  if (cStr.includes('K')) posCastle |= CASTLE_WK;
  if (cStr.includes('Q')) posCastle |= CASTLE_WQ;
  if (cStr.includes('k')) posCastle |= CASTLE_BK;
  if (cStr.includes('q')) posCastle |= CASTLE_BQ;
  posHashLo ^= Z_CASTLE_LO[posCastle];
  posHashHi ^= Z_CASTLE_HI[posCastle];

  const epStr = parts[3] || '-';
  if (epStr.length === 2) {
    const f = epStr.charCodeAt(0) - 97;
    const rank = 8 - (epStr.charCodeAt(1) - 48);
    posEp = (rank << 4) | f;
    posHashLo ^= Z_EP_LO[f];
    posHashHi ^= Z_EP_HI[f];
  } else {
    posEp = -1;
    posHashLo ^= Z_EP_LO[8];
    posHashHi ^= Z_EP_HI[8];
  }
}

function isSquareAttacked(sq, bySide) {
  const b = posBoard;

  // Pawn attacks
  const pPiece = bySide * P;
  if (bySide === 1) {
    // White pawns attack north (row - 1), so check sq + 15, sq + 17
    let s = sq + 15;
    if ((s & 0x88) === 0 && b[s] === pPiece) return true;
    s = sq + 17;
    if ((s & 0x88) === 0 && b[s] === pPiece) return true;
  } else {
    let s = sq - 15;
    if ((s & 0x88) === 0 && b[s] === pPiece) return true;
    s = sq - 17;
    if ((s & 0x88) === 0 && b[s] === pPiece) return true;
  }

  // Knight attacks
  const nPiece = bySide * N;
  for (let i = 0; i < 8; i++) {
    const s = sq + KNIGHT_DIRS[i];
    if ((s & 0x88) === 0 && b[s] === nPiece) return true;
  }

  // King attacks
  const kPiece = bySide * K;
  for (let i = 0; i < 8; i++) {
    const s = sq + KING_DIRS[i];
    if ((s & 0x88) === 0 && b[s] === kPiece) return true;
  }

  // Diagonal sliders (bishop/queen)
  const bPiece = bySide * B;
  const qPiece = bySide * Q;
  for (let i = 0; i < 4; i++) {
    const d = BISHOP_DIRS[i];
    let s = sq + d;
    while ((s & 0x88) === 0) {
      const p = b[s];
      if (p !== 0) {
        if (p === bPiece || p === qPiece) return true;
        break;
      }
      s += d;
    }
  }

  // Orthogonal sliders (rook/queen)
  const rPiece = bySide * R;
  for (let i = 0; i < 4; i++) {
    const d = ROOK_DIRS[i];
    let s = sq + d;
    while ((s & 0x88) === 0) {
      const p = b[s];
      if (p !== 0) {
        if (p === rPiece || p === qPiece) return true;
        break;
      }
      s += d;
    }
  }

  return false;
}

function generateMoves(ply, capturesOnly) {
  const buf = moveBufs[ply];
  let count = 0;
  const b = posBoard;
  const side = posSide;
  const opp = -side;

  for (let r = 0; r < 8; r++) {
    const base = r << 4;
    for (let c = 0; c < 8; c++) {
      const sq = base | c;
      const p = b[sq];
      if (p === 0 || (side === 1 ? p < 0 : p > 0)) continue;
      const pt = side === 1 ? p : -p;

      if (pt === P) {
        const dir = side === 1 ? -16 : 16;
        const startRow = side === 1 ? 6 : 1;
        const promoRow = side === 1 ? 0 : 7;

        // Forward pushes
        const fwd = sq + dir;
        if ((fwd & 0x88) === 0 && b[fwd] === 0) {
          if ((fwd >> 4) === promoRow) {
            buf[count++] = packMove(sq, fwd, Q, 0);
            if (!capturesOnly) {
              buf[count++] = packMove(sq, fwd, R, 0);
              buf[count++] = packMove(sq, fwd, B, 0);
              buf[count++] = packMove(sq, fwd, N, 0);
            }
          } else if (!capturesOnly) {
            buf[count++] = packMove(sq, fwd, 0, 0);
            if (r === startRow) {
              const fwd2 = fwd + dir;
              if (b[fwd2] === 0) {
                buf[count++] = packMove(sq, fwd2, 0, FLAG_DPUSH);
              }
            }
          }
        }

        // Captures & en passant
        for (let di = -1; di <= 1; di += 2) {
          const cap = fwd + di;
          if ((cap & 0x88) !== 0) continue;
          const t = b[cap];
          if (t !== 0 && (side === 1 ? t < 0 : t > 0)) {
            if ((cap >> 4) === promoRow) {
              buf[count++] = packMove(sq, cap, Q, FLAG_CAP);
              buf[count++] = packMove(sq, cap, R, FLAG_CAP);
              buf[count++] = packMove(sq, cap, B, FLAG_CAP);
              buf[count++] = packMove(sq, cap, N, FLAG_CAP);
            } else {
              buf[count++] = packMove(sq, cap, 0, FLAG_CAP);
            }
          } else if (cap === posEp) {
            buf[count++] = packMove(sq, cap, 0, FLAG_CAP | FLAG_EP);
          }
        }
      } else if (pt === N) {
        for (let i = 0; i < 8; i++) {
          const to = sq + KNIGHT_DIRS[i];
          if ((to & 0x88) !== 0) continue;
          const t = b[to];
          if (t === 0) {
            if (!capturesOnly) buf[count++] = packMove(sq, to, 0, 0);
          } else if (side === 1 ? t < 0 : t > 0) {
            buf[count++] = packMove(sq, to, 0, FLAG_CAP);
          }
        }
      } else if (pt === K) {
        for (let i = 0; i < 8; i++) {
          const to = sq + KING_DIRS[i];
          if ((to & 0x88) !== 0) continue;
          const t = b[to];
          if (t === 0) {
            if (!capturesOnly) buf[count++] = packMove(sq, to, 0, 0);
          } else if (side === 1 ? t < 0 : t > 0) {
            buf[count++] = packMove(sq, to, 0, FLAG_CAP);
          }
        }
        // Castling
        if (!capturesOnly) {
          if (side === 1 && sq === 0x74) {
            if ((posCastle & CASTLE_WK) && b[0x75] === 0 && b[0x76] === 0 && b[0x77] === R) {
              if (!isSquareAttacked(0x74, opp) && !isSquareAttacked(0x75, opp) && !isSquareAttacked(0x76, opp)) {
                buf[count++] = packMove(0x74, 0x76, 0, FLAG_CASTLE);
              }
            }
            if ((posCastle & CASTLE_WQ) && b[0x73] === 0 && b[0x72] === 0 && b[0x71] === 0 && b[0x70] === R) {
              if (!isSquareAttacked(0x74, opp) && !isSquareAttacked(0x73, opp) && !isSquareAttacked(0x72, opp)) {
                buf[count++] = packMove(0x74, 0x72, 0, FLAG_CASTLE);
              }
            }
          } else if (side === -1 && sq === 0x04) {
            if ((posCastle & CASTLE_BK) && b[0x05] === 0 && b[0x06] === 0 && b[0x07] === -R) {
              if (!isSquareAttacked(0x04, opp) && !isSquareAttacked(0x05, opp) && !isSquareAttacked(0x06, opp)) {
                buf[count++] = packMove(0x04, 0x06, 0, FLAG_CASTLE);
              }
            }
            if ((posCastle & CASTLE_BQ) && b[0x03] === 0 && b[0x02] === 0 && b[0x01] === 0 && b[0x00] === -R) {
              if (!isSquareAttacked(0x04, opp) && !isSquareAttacked(0x03, opp) && !isSquareAttacked(0x02, opp)) {
                buf[count++] = packMove(0x04, 0x02, 0, FLAG_CASTLE);
              }
            }
          }
        }
      } else {
        // Sliders: B, R, Q
        if (pt === B || pt === Q) {
          for (let i = 0; i < 4; i++) {
            const d = BISHOP_DIRS[i];
            let to = sq + d;
            while ((to & 0x88) === 0) {
              const t = b[to];
              if (t === 0) {
                if (!capturesOnly) buf[count++] = packMove(sq, to, 0, 0);
              } else {
                if (side === 1 ? t < 0 : t > 0) buf[count++] = packMove(sq, to, 0, FLAG_CAP);
                break;
              }
              to += d;
            }
          }
        }
        if (pt === R || pt === Q) {
          for (let i = 0; i < 4; i++) {
            const d = ROOK_DIRS[i];
            let to = sq + d;
            while ((to & 0x88) === 0) {
              const t = b[to];
              if (t === 0) {
                if (!capturesOnly) buf[count++] = packMove(sq, to, 0, 0);
              } else {
                if (side === 1 ? t < 0 : t > 0) buf[count++] = packMove(sq, to, 0, FLAG_CAP);
                break;
              }
              to += d;
            }
          }
        }
      }
    }
  }
  return count;
}

function makeMove(m, ply) {
  const from = m & 127;
  const to = (m >> 7) & 127;
  const promo = (m >> 14) & 15;
  const flags = (m >> 18) & 31;

  const b = posBoard;
  const side = posSide;
  const piece = b[from];
  const captured = b[to];

  uCap[ply] = captured;
  uCastle[ply] = posCastle;
  uEp[ply] = posEp;
  uHashLo[ply] = posHashLo;
  uHashHi[ply] = posHashHi;
  uWKing[ply] = posWKing;
  uBKing[ply] = posBKing;

  // Remove old ep & castle from hash
  const oldEpIdx = posEp === -1 ? 8 : (posEp & 7);
  posHashLo ^= Z_EP_LO[oldEpIdx] ^ Z_CASTLE_LO[posCastle];
  posHashHi ^= Z_EP_HI[oldEpIdx] ^ Z_CASTLE_HI[posCastle];

  // Move piece hash out of from
  const ziFrom = pieceZIndex(piece) * 128 + from;
  posHashLo ^= Z_PIECE_LO[ziFrom];
  posHashHi ^= Z_PIECE_HI[ziFrom];

  b[from] = EMPTY;

  // Remove captured piece
  if (flags & FLAG_EP) {
    const epCapSq = to + (side === 1 ? 16 : -16);
    const epPiece = b[epCapSq];
    const ziEp = pieceZIndex(epPiece) * 128 + epCapSq;
    posHashLo ^= Z_PIECE_LO[ziEp];
    posHashHi ^= Z_PIECE_HI[ziEp];
    b[epCapSq] = EMPTY;
  } else if (captured !== EMPTY) {
    const ziCap = pieceZIndex(captured) * 128 + to;
    posHashLo ^= Z_PIECE_LO[ziCap];
    posHashHi ^= Z_PIECE_HI[ziCap];
  }

  // Place piece at to (with promotion if any)
  const placed = promo ? side * promo : piece;
  b[to] = placed;
  const ziTo = pieceZIndex(placed) * 128 + to;
  posHashLo ^= Z_PIECE_LO[ziTo];
  posHashHi ^= Z_PIECE_HI[ziTo];

  // Track king squares
  if (piece === K) posWKing = to;
  else if (piece === -K) posBKing = to;

  // Handle castling rook shift
  if (flags & FLAG_CASTLE) {
    let rFrom = 0, rTo = 0;
    if (to === 0x76) { rFrom = 0x77; rTo = 0x75; }
    else if (to === 0x72) { rFrom = 0x70; rTo = 0x73; }
    else if (to === 0x06) { rFrom = 0x07; rTo = 0x05; }
    else if (to === 0x02) { rFrom = 0x00; rTo = 0x03; }
    const rook = b[rFrom];
    b[rFrom] = EMPTY;
    b[rTo] = rook;
    const ziRF = pieceZIndex(rook) * 128 + rFrom;
    const ziRT = pieceZIndex(rook) * 128 + rTo;
    posHashLo ^= Z_PIECE_LO[ziRF] ^ Z_PIECE_LO[ziRT];
    posHashHi ^= Z_PIECE_HI[ziRF] ^ Z_PIECE_HI[ziRT];
  }

  // Update castling rights & ep square
  posCastle &= CASTLE_MASK[from] & CASTLE_MASK[to];
  posEp = (flags & FLAG_DPUSH) ? (from + to) >> 1 : -1;

  const newEpIdx = posEp === -1 ? 8 : (posEp & 7);
  posHashLo ^= Z_EP_LO[newEpIdx] ^ Z_CASTLE_LO[posCastle] ^ Z_SIDE_LO;
  posHashHi ^= Z_EP_HI[newEpIdx] ^ Z_CASTLE_HI[posCastle] ^ Z_SIDE_HI;

  posSide = -side;

  // Legality check: did mover leave own king in check?
  const kingSq = side === 1 ? posWKing : posBKing;
  if (isSquareAttacked(kingSq, -side)) {
    unmakeMove(m, ply);
    return false;
  }
  return true;
}

function unmakeMove(m, ply) {
  const from = m & 127;
  const to = (m >> 7) & 127;
  const promo = (m >> 14) & 15;
  const flags = (m >> 18) & 31;

  const b = posBoard;
  posSide = -posSide;
  const side = posSide;

  const movedPiece = promo ? side * P : b[to];
  b[from] = movedPiece;
  b[to] = uCap[ply];

  if (flags & FLAG_EP) {
    const epCapSq = to + (side === 1 ? 16 : -16);
    b[epCapSq] = -side * P;
  } else if (flags & FLAG_CASTLE) {
    if (to === 0x76) { b[0x77] = R; b[0x75] = EMPTY; }
    else if (to === 0x72) { b[0x70] = R; b[0x73] = EMPTY; }
    else if (to === 0x06) { b[0x07] = -R; b[0x05] = EMPTY; }
    else if (to === 0x02) { b[0x00] = -R; b[0x03] = EMPTY; }
  }

  posCastle = uCastle[ply];
  posEp = uEp[ply];
  posHashLo = uHashLo[ply];
  posHashHi = uHashHi[ply];
  posWKing = uWKing[ply];
  posBKing = uBKing[ply];
}

function evaluate0x88White() {
  const b = posBoard;
  let score = 0;
  let phase = 0;
  let wBishops = 0;
  let bBishops = 0;

  for (let r = 0; r < 8; r++) {
    const base = r << 4;
    for (let c = 0; c < 8; c++) {
      const p = b[base | c];
      if (p === 0) continue;
      if (p > 0) {
        if (p === Q) phase += 4;
        else if (p === R) phase += 2;
        else if (p === B) { phase += 1; wBishops++; }
        else if (p === N) phase += 1;
      } else {
        const ap = -p;
        if (ap === Q) phase += 4;
        else if (ap === R) phase += 2;
        else if (ap === B) { phase += 1; bBishops++; }
        else if (ap === N) phase += 1;
      }
    }
  }

  const isEndgame = phase <= 8;

  for (let r = 0; r < 8; r++) {
    const base = r << 4;
    for (let c = 0; c < 8; c++) {
      const sq = base | c;
      const p = b[sq];
      if (p === 0) continue;
      if (p > 0) {
        const pst = (p === K && isEndgame) ? PST_K_END_W[sq] : PST_W[p][sq];
        score += TYPE_VAL[p] + pst;
      } else {
        const ap = -p;
        const pst = (ap === K && isEndgame) ? PST_K_END_B[sq] : PST_B[ap][sq];
        score -= TYPE_VAL[ap] + pst;
      }
    }
  }

  if (wBishops >= 2) score += 32;
  if (bBishops >= 2) score -= 32;
  return score;
}

function scoreMoves(ply, count, ttBest) {
  const buf = moveBufs[ply];
  const sc = scoreBufs[ply];
  const b = posBoard;
  const k1 = killer1[ply];
  const k2 = killer2[ply];

  for (let i = 0; i < count; i++) {
    const m = buf[i];
    if (m === ttBest) {
      sc[i] = 1000000;
      continue;
    }
    const flags = (m >> 18) & 31;
    const promo = (m >> 14) & 15;
    let s = 0;
    if (flags & FLAG_CAP) {
      const from = m & 127;
      const to = (m >> 7) & 127;
      const vic = (flags & FLAG_EP) ? P : Math.abs(b[to]);
      const att = Math.abs(b[from]);
      s += 100000 + TYPE_VAL[vic] * 10 - TYPE_VAL[att];
    }
    if (promo) s += 90000 + TYPE_VAL[promo];
    if (flags & FLAG_CASTLE) s += 500;
    if (s === 0) {
      if (m === k1) s = 8000;
      else if (m === k2) s = 7000;
    }
    sc[i] = s;
  }
}

function pickBestMove(ply, startIdx, count) {
  const buf = moveBufs[ply];
  const sc = scoreBufs[ply];
  let bestIdx = startIdx;
  let bestSc = sc[startIdx];
  for (let i = startIdx + 1; i < count; i++) {
    if (sc[i] > bestSc) {
      bestSc = sc[i];
      bestIdx = i;
    }
  }
  if (bestIdx !== startIdx) {
    const tm = buf[startIdx]; buf[startIdx] = buf[bestIdx]; buf[bestIdx] = tm;
    const ts = sc[startIdx]; sc[startIdx] = sc[bestIdx]; sc[bestIdx] = ts;
  }
  return buf[startIdx];
}

function quiescence(alpha, beta, qLeft, ply) {
  if ((++searchNodes & 4095) === 0 && performance.now() > searchDeadline) {
    searchAborted = true;
    return 0;
  }
  const standPat = posSide === 1 ? evaluate0x88White() : -evaluate0x88White();
  if (standPat >= beta) return beta;
  if (standPat > alpha) alpha = standPat;
  if (qLeft <= 0 || ply >= MAX_PLY - 1) return alpha;

  const count = generateMoves(ply, true);
  scoreMoves(ply, count, 0);
  const b = posBoard;

  for (let i = 0; i < count; i++) {
    const m = pickBestMove(ply, i, count);
    if (!makeMove(m, ply)) continue;
    const score = -quiescence(-beta, -alpha, qLeft - 1, ply + 1);
    unmakeMove(m, ply);
    if (searchAborted) return 0;
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

function negamax(depth, alpha, beta, qDepth, ply) {
  if ((++searchNodes & 4095) === 0 && performance.now() > searchDeadline) {
    searchAborted = true;
    return 0;
  }
  if (depth <= 0 || ply >= MAX_PLY - 1) {
    return qDepth > 0 ? quiescence(alpha, beta, qDepth, ply) : (posSide === 1 ? evaluate0x88White() : -evaluate0x88White());
  }

  const origAlpha = alpha;
  const ttIdx = posHashLo & TT_MASK;
  let ttBest = 0;
  if (ttFlag[ttIdx] !== TT_EMPTY && ttHashLo[ttIdx] === posHashLo && ttHashHi[ttIdx] === posHashHi) {
    ttBest = ttMove[ttIdx];
    if (ttDepth[ttIdx] >= depth) {
      const ts = ttScore[ttIdx];
      const f = ttFlag[ttIdx];
      if (f === TT_EXACT) return ts;
      if (f === TT_LOWER && ts > alpha) alpha = ts;
      else if (f === TT_UPPER && ts < beta) beta = ts;
      if (alpha >= beta) return ts;
    }
  }

  const count = generateMoves(ply, false);
  scoreMoves(ply, count, ttBest);

  let legalCount = 0;
  let bestScore = -100000;
  let bestMove = 0;

  for (let i = 0; i < count; i++) {
    const m = pickBestMove(ply, i, count);
    if (!makeMove(m, ply)) continue;
    legalCount++;
    const score = -negamax(depth - 1, -beta, -alpha, qDepth, ply + 1);
    unmakeMove(m, ply);
    if (searchAborted) return 0;

    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
    }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      // Killer move heuristic for quiet cutoffs
      if (((m >> 18) & FLAG_CAP) === 0) {
        killer2[ply] = killer1[ply];
        killer1[ply] = m;
      }
      break;
    }
  }

  if (legalCount === 0) {
    const kingSq = posSide === 1 ? posWKing : posBKing;
    if (isSquareAttacked(kingSq, -posSide)) {
      return -99000 + ply; // checkmate (prefer shorter mates)
    }
    return 0; // stalemate
  }

  // Store in transposition table
  ttHashLo[ttIdx] = posHashLo;
  ttHashHi[ttIdx] = posHashHi;
  ttDepth[ttIdx] = depth;
  ttScore[ttIdx] = bestScore;
  ttMove[ttIdx] = bestMove;
  if (bestScore <= origAlpha) ttFlag[ttIdx] = TT_UPPER;
  else if (bestScore >= beta) ttFlag[ttIdx] = TT_LOWER;
  else ttFlag[ttIdx] = TT_EXACT;

  return bestScore;
}

// =========================================================================
// Public API (100% backward compatible with previous engine.js)
// =========================================================================

const OPENING_BOOK = {
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -': ['e4', 'd4', 'c4', 'Nf3'],
  'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -': ['e5', 'c5', 'e6', 'c6'],
  'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq -': ['d5', 'Nf6', 'e6'],
  'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -': ['Nf3', 'Bc4', 'f4'],
  'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -': ['Nc6', 'Nf6'],
  'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq -': ['Bb5', 'Bc4', 'd4'],
  'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R b KQkq -': ['Bc5', 'Nf6'],
  'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq -': ['a6', 'Nf6'],
  'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -': ['Nf3', 'Nc3', 'c3'],
  'rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq -': ['c4', 'Nf3', 'Bf4'],
  'rnbqkbnr/ppp1pppp/8/3p4/2PP4/8/PP2PPPP/RNBQKBNR b KQkq -': ['e6', 'c6', 'dxc4'],
  'rnbqkb1r/pppppppp/5n2/8/3P4/8/PPP1PPPP/RNBQKBNR w KQkq -': ['c4', 'Nf3', 'Bf4'],
  'rnbqkb1r/pppppppp/5n2/8/2PP4/8/PP2PPPP/RNBQKBNR b KQkq -': ['e6', 'g6', 'c5'],
  'rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -': ['d4', 'Nf3'],
  'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -': ['d4', 'Nc3'],
  'r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq -': ['c3', 'd3', 'O-O', 'b4'],
  'rnbqkb1r/pp2pppp/2p2n2/3p4/2PP4/5N2/PP2PPPP/RNBQKB1R w KQkq -': ['Nc3', 'e3'],
};

const LEVELS = {
  casual: { depth: 1, randomness: 140, qDepth: 0, elo: 850,  label: 'Casual', maxMs: 120 },
  club:   { depth: 2, randomness: 40,  qDepth: 2, elo: 1320, label: 'Club',   maxMs: 250 },
  strong: { depth: 3, randomness: 10,  qDepth: 3, elo: 1740, label: 'Strong', maxMs: 500 },
  master: { depth: 4, randomness: 0,   qDepth: 3, elo: 2080, label: 'Master', maxMs: 900 },
};

const PIECE_NAMES = {
  p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king',
};

function fenKey(fen) {
  const parts = fen.split(' ');
  return parts.slice(0, 4).join(' ');
}

function evaluateFenFast(fen) {
  parseFenTo0x88(fen);
  return evaluate0x88White();
}

function evaluateWhite(chess) {
  if (chess.isCheckmate()) return chess.turn() === 'w' ? -99999 : 99999;
  if (chess.isDraw() || chess.isStalemate() || chess.isThreefoldRepetition() || chess.isInsufficientMaterial()) {
    return 0;
  }
  parseFenTo0x88(chess.fen());
  return evaluate0x88White();
}

function generateCommentary(moveObj, chessAfter, evalCpWhite, side, isBook) {
  const pName = PIECE_NAMES[moveObj.piece] || 'piece';
  const to = moveObj.to;

  if (chessAfter.isCheckmate()) return `Checkmate on ${to}! Decisive finish with the ${pName}.`;
  if (chessAfter.isStalemate()) return `Stalemate reached — no legal replies remain.`;
  if (chessAfter.isDraw()) return `Game ends in a balanced draw.`;
  if (isBook) {
    const openingNotes = {
      e4: 'Claims the center immediately and opens diagonals for the bishop and queen.',
      d4: 'Establishes classical central space with solid structural control.',
      c4: 'Invites an asymmetric flank battle over the d5 square.',
      Nf3: 'Develops flexibly toward the center while delaying pawn commitments.',
      e5: 'Contests e4 directly and stakes an equal central foothold.',
      c5: 'Answers aggressively with the Sicilian, aiming for imbalance and counterplay.',
      Nc6: 'Develops a knight to its natural post defending e5.',
      Nf6: 'Activates the kingside knight with pressure on the center.',
      Bb5: 'Applies classical Spanish pressure against the defender of e5.',
      Bc4: 'Targets the vulnerable f7 square while clearing space to castle.',
      c6: 'Supports d5 in solid Caro-Kann fashion.',
      d5: 'Strikes back straight at the center.',
      a6: 'Questions the bishop immediately and prepares flexible queenside expansion.',
    };
    return openingNotes[moveObj.san] || `Follows established opening theory with ${moveObj.san}.`;
  }
  if (moveObj.flags.includes('k')) return 'Castles kingside, tucking the king behind a shield while activating the rook.';
  if (moveObj.flags.includes('q')) return 'Castles queenside, centralizing the rook rapidly for open-file pressure.';
  if (moveObj.promotion) return `Promotes the pawn to a ${PIECE_NAMES[moveObj.promotion]} on ${to} — transforming the endgame!`;
  if (moveObj.captured && chessAfter.isCheck()) return `Captures the ${PIECE_NAMES[moveObj.captured]} on ${to} with check, seizing the initiative.`;
  if (chessAfter.isCheck()) return `Delivers check from ${to} with the ${pName}, forcing the opponent's king to react.`;
  if (moveObj.captured) {
    const adv = side === 'w' ? evalCpWhite : -evalCpWhite;
    if (adv > 200) return `Removes the ${PIECE_NAMES[moveObj.captured]} on ${to}, consolidating a clear advantage.`;
    return `Captures the ${PIECE_NAMES[moveObj.captured]} on ${to} to simplify the tactical tension.`;
  }
  if (['d4', 'e4', 'd5', 'e5', 'c4', 'f5'].includes(to) && moveObj.piece === 'p') {
    return `Advances the pawn to ${to}, contesting vital central territory.`;
  }
  if (['n', 'b'].includes(moveObj.piece) && ['c3', 'f3', 'c4', 'f4', 'b5', 'g5', 'c6', 'f6', 'c5', 'f5', 'b4', 'e5', 'd5', 'e4', 'd4'].includes(to)) {
    return `Improves the ${pName}'s activity on ${to}, increasing pressure across the board.`;
  }
  if (moveObj.piece === 'r' && ['d', 'e', 'c', 'f'].includes(to[0])) {
    return `Slides the rook to the ${to[0]}-file, eyeing long-term infiltration.`;
  }
  return `Repositions the ${pName} to ${to}, maintaining harmony and waiting for tactical openings.`;
}

function classifyMoveQuality(prevEvalWhite, newEvalWhite, moverSide) {
  const prev = moverSide === 'w' ? prevEvalWhite : -prevEvalWhite;
  const curr = moverSide === 'w' ? newEvalWhite : -newEvalWhite;
  const delta = curr - prev;
  if (delta >= 220) return 'brilliant';
  if (delta >= 90) return 'great';
  if (delta >= -60) return 'good';
  if (delta >= -140) return 'inaccuracy';
  if (delta >= -280) return 'mistake';
  return 'blunder';
}

function chooseBestMove(fen, levelName = 'club') {
  const t0 = performance.now();
  const level = LEVELS[levelName] || LEVELS.club;
  const chess = new Chess(fen);
  const side = chess.turn();
  parseFenTo0x88(fen);
  const prevEvalWhite = evaluate0x88White();

  // Opening book check (lazy legal check only on book hits)
  const bKey = fenKey(fen);
  const bookCandidates = OPENING_BOOK[bKey];
  if (bookCandidates && levelName !== 'casual' && Math.random() < 0.85) {
    const shuffled = bookCandidates.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = tmp;
    }
    for (const san of shuffled) {
      let moveObj = null;
      try { moveObj = chess.move(san); } catch (_) { moveObj = null; }
      if (moveObj) {
        parseFenTo0x88(chess.fen());
        const evalWhite = evaluate0x88White();
        return {
          san: moveObj.san,
          uci: moveObj.from + moveObj.to + (moveObj.promotion || ''),
          from: moveObj.from,
          to: moveObj.to,
          promotion: moveObj.promotion || null,
          evalCpWhite: evalWhite,
          scorePerspective: side === 'w' ? evalWhite : -evalWhite,
          confidence: 88,
          thought: generateCommentary(moveObj, chess, evalWhite, side, true),
          thinkTimeMs: Math.round((performance.now() - t0) * 10) / 10,
          nodes: 0,
          isBook: true,
          quality: 'good',
        };
      }
    }
  }

  // Iterative deepening 0x88 search
  searchNodes = 0;
  searchAborted = false;
  searchDeadline = performance.now() + level.maxMs;
  killer1.fill(0);
  killer2.fill(0);

  const rootCount = generateMoves(0, false);
  const rootScores = [];

  for (let d = 1; d <= level.depth; d++) {
    const iterScores = [];
    const ttIdx = posHashLo & TT_MASK;
    const ttBest = (ttFlag[ttIdx] !== TT_EMPTY && ttHashLo[ttIdx] === posHashLo && ttHashHi[ttIdx] === posHashHi)
      ? ttMove[ttIdx] : 0;
    scoreMoves(0, rootCount, ttBest);

    for (let i = 0; i < rootCount; i++) {
      const m = pickBestMove(0, i, rootCount);
      if (!makeMove(m, 0)) continue;
      const val = -negamax(d - 1, -100000, 100000, level.qDepth, 1);
      unmakeMove(m, 0);
      if (searchAborted) break;
      iterScores.push({ move: m, score: val });
    }

    if (searchAborted) break;
    if (iterScores.length > 0) {
      iterScores.sort((a, b) => b.score - a.score);
      // Record best move in TT for next iteration ordering
      const idx = posHashLo & TT_MASK;
      ttHashLo[idx] = posHashLo;
      ttHashHi[idx] = posHashHi;
      ttDepth[idx] = d;
      ttScore[idx] = iterScores[0].score;
      ttMove[idx] = iterScores[0].move;
      ttFlag[idx] = TT_EXACT;
      rootScores.length = 0;
      for (let i = 0; i < iterScores.length; i++) rootScores.push(iterScores[i]);
    }
  }

  // Apply controlled randomness for weaker levels
  let picked = null;
  if (rootScores.length > 0) {
    if (level.randomness > 0) {
      const noisy = rootScores.map((entry) => ({
        ...entry,
        noisyScore: entry.score + (Math.random() - 0.5) * 2 * level.randomness,
      }));
      noisy.sort((a, b) => b.noisyScore - a.noisyScore);
      picked = noisy[0];
    } else {
      picked = rootScores[0];
    }
  }

  // Validate & apply chosen move once through chess.js for 100% legality guarantee
  let moveObj = null;
  if (picked) {
    const m = picked.move;
    const fromAlg = sqToAlg(m & 127);
    const toAlg = sqToAlg((m >> 7) & 127);
    const promo = (m >> 14) & 15;
    try {
      moveObj = chess.move({
        from: fromAlg,
        to: toAlg,
        promotion: promo ? TYPE_CHAR[promo] : undefined,
      });
    } catch (_) {
      moveObj = null;
    }
  }
  if (!moveObj) {
    const legal = chess.moves({ verbose: true });
    if (legal.length === 0) return null;
    moveObj = chess.move(legal[0]);
  }

  parseFenTo0x88(chess.fen());
  const evalWhite = evaluate0x88White();
  const perspScore = side === 'w' ? evalWhite : -evalWhite;
  const confidence = Math.round(Math.min(99, Math.max(20, 50 + Math.tanh(perspScore / 450) * 45)));

  let extra = '';
  if (rootScores.length >= 2 && picked && rootScores[0].move === picked.move) {
    const gap = rootScores[0].score - rootScores[1].score;
    if (gap > 120) {
      const s2 = rootScores[1].move;
      extra = ` Clear edge over ${sqToAlg(s2 & 127)}${sqToAlg((s2 >> 7) & 127)} (+${(gap / 100).toFixed(1)}).`;
    }
  }

  const thinkTimeMs = Math.round((performance.now() - t0) * 10) / 10;

  return {
    san: moveObj.san,
    uci: moveObj.from + moveObj.to + (moveObj.promotion || ''),
    from: moveObj.from,
    to: moveObj.to,
    promotion: moveObj.promotion || null,
    evalCpWhite: evalWhite,
    scorePerspective: picked ? picked.score : perspScore,
    confidence,
    thought: generateCommentary(moveObj, chess, evalWhite, side, false) + extra,
    thinkTimeMs,
    nodes: searchNodes,
    isBook: false,
    quality: classifyMoveQuality(prevEvalWhite, evalWhite, side),
    candidates: rootScores.slice(0, 3).map((s) => ({
      uci: sqToAlg(s.move & 127) + sqToAlg((s.move >> 7) & 127),
      evalCp: s.score,
    })),
  };
}

function getAsciiBoard(chess) {
  return chess.ascii();
}

function getCapturedPieces(chess) {
  const start = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  const whiteCount = { p: 0, n: 0, b: 0, r: 0, q: 0 };
  const blackCount = { p: 0, n: 0, b: 0, r: 0, q: 0 };
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c];
      if (!p || p.type === 'k') continue;
      if (p.color === 'w') whiteCount[p.type]++;
      else blackCount[p.type]++;
    }
  }
  const capturedByWhite = [];
  const capturedByBlack = [];
  const order = ['q', 'r', 'b', 'n', 'p'];
  let wMat = 0;
  let bMat = 0;
  for (const t of order) {
    const missingB = Math.max(0, start[t] - blackCount[t]);
    const missingW = Math.max(0, start[t] - whiteCount[t]);
    for (let i = 0; i < missingB; i++) capturedByWhite.push(t);
    for (let i = 0; i < missingW; i++) capturedByBlack.push(t);
    wMat += whiteCount[t] * (PIECE_VALUES[t] / 100);
    bMat += blackCount[t] * (PIECE_VALUES[t] / 100);
  }
  return {
    byWhite: capturedByWhite,
    byBlack: capturedByBlack,
    materialAdvantageWhite: Math.round(wMat - bMat),
  };
}

module.exports = {
  LEVELS,
  evaluateWhite,
  evaluateFenFast,
  chooseBestMove,
  classifyMoveQuality,
  getAsciiBoard,
  getCapturedPieces,
  PIECE_VALUES,
};
