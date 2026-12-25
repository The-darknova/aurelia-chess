/**
 * Aurelia Chess — GPU-Composited 3D Interactive Chessboard
 *
 * Features:
 *  - Camera modes: '3d' (24° tilt), 'low' (36° cinematic), '2d' (0° top-down)
 *  - Extruded front slab edge + grounded ambient table shadow
 *  - Upright counter-tilted pieces with flat elliptical contact shadows
 *  - Subtle interactive mouse parallax (rAF-throttled, zero idle loop)
 *  - Differential DOM piece reconciliation (zero full-layer teardowns)
 *  - Exact 3D perspective hit-testing via document.elementsFromPoint()
 *  - 3D capture shockwave ring + on-demand canvas particle bursts
 *  - ResizeObserver caching + dirty-square highlight updates + destroy()
 */

(function (global) {
  'use strict';

  const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  const PIECE_NAMES = {
    k: 'King',
    q: 'Queen',
    r: 'Rook',
    b: 'Bishop',
    n: 'Knight',
    p: 'Pawn',
  };

  const CAMERA_TILTS = {
    '3d': 24,
    'low': 36,
    '2d': 0,
  };

  const ARROW_COLORS = {
    green: 'rgba(114, 178, 128, 0.88)',
    red: 'rgba(218, 92, 82, 0.88)',
    blue: 'rgba(104, 148, 204, 0.88)',
    amber: 'rgba(224, 174, 78, 0.92)',
  };

  function parseFenPieces(fen) {
    const map = {};
    const rows = (fen || '').split(' ')[0].split('/');
    for (let r = 0; r < 8; r++) {
      let f = 0;
      const row = rows[r] || '';
      for (let i = 0; i < row.length; i++) {
        const ch = row[i];
        if (ch >= '1' && ch <= '8') {
          f += Number(ch);
        } else {
          const sq = FILES[f] + (8 - r);
          const color = ch === ch.toUpperCase() ? 'w' : 'b';
          map[sq] = { color, type: ch.toLowerCase(), sq };
          f++;
        }
      }
    }
    return map;
  }

  function sqToCoords(sq, flipped) {
    const fi = FILES.indexOf(sq[0]);
    const ri = Number(sq[1]) - 1;
    return {
      col: flipped ? 7 - fi : fi,
      row: flipped ? ri : 7 - ri,
    };
  }

  function coordsToSq(col, row, flipped) {
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    const fi = flipped ? 7 - col : col;
    const ri = flipped ? row : 7 - row;
    return FILES[fi] + (ri + 1);
  }

  class ChessBoardView {
    constructor(container, opts = {}) {
      this.container = container;
      this.flipped = Boolean(opts.flipped);
      this.interactive = opts.interactive !== false;
      this.allowedSides = opts.allowedSides || ['w', 'b'];
      this.pieceStyle = opts.pieceStyle || localStorage.getItem('aurelia_piece_style') || 'sculpted';
      this.cameraMode = opts.cameraMode || localStorage.getItem('aurelia_camera') || '3d';
      if (!(this.cameraMode in CAMERA_TILTS)) this.cameraMode = '3d';

      this.onMove = opts.onMove || null;
      this.onAnnotate = opts.onAnnotate || null;
      this.onPremoveChange = opts.onPremoveChange || null;
      this.getLegalMoves = opts.getLegalMoves || (() => []);
      this.showEvalBar = opts.showEvalBar !== false;
      this.premovesEnabled = opts.premovesEnabled !== undefined
        ? Boolean(opts.premovesEnabled)
        : localStorage.getItem('aurelia_premoves') !== 'false';
      this.premoveMode = false;
      this.premoveSides = [];
      this.premove = null;
      this._cancelledPremoveOnRightDown = false;
      this._activePromoCancel = null;

      this.fen = opts.fen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
      this.lastMove = null;
      this.inCheck = false;
      this.isCheckmate = false;
      this.evalCpWhite = 0;

      this.selectedSq = null;
      this.focusedSq = this.flipped ? 'e7' : 'e2';
      this.legalFromSelected = [];
      this.annotations = [];
      this.rightDragStart = null;
      this.dragState = null;

      this.particles = [];
      this.rafId = null;
      this.parallaxRaf = null;
      this.pendingParallax = null;
      this.destroyed = false;

      this.pieceEls = new Map(); // sq -> dom node
      this.currentMap = {};      // sq -> { color, type }
      this.dirtySquares = new Set();
      this.canvasW = 0;
      this.canvasH = 0;
      this.squareEls = {};

      this.buildDom();
      this.bindEvents();
      this.applyCameraMode(this.cameraMode, false);
      this.renderSquares();
      this.syncPieces(this.fen, null, false);
      this.updateEvalBar(this.evalCpWhite);
    }

    buildDom() {
      this.container.innerHTML = '';
      const wrap = document.createElement('div');
      wrap.className = 'board-with-eval';

      if (this.showEvalBar) {
        this.evalBar = document.createElement('div');
        this.evalBar.className = 'eval-bar';
        this.evalFill = document.createElement('div');
        this.evalFill.className = 'eval-fill';
        this.evalFill.style.height = '50%';
        this.evalLabelTop = document.createElement('span');
        this.evalLabelTop.className = 'eval-label top';
        this.evalLabelBottom = document.createElement('span');
        this.evalLabelBottom.className = 'eval-label bottom';
        this.evalBar.append(this.evalFill, this.evalLabelTop, this.evalLabelBottom);
        wrap.appendChild(this.evalBar);
      }

      this.stage = document.createElement('div');
      this.stage.className = 'board-3d-stage';

      this.tableShadow = document.createElement('div');
      this.tableShadow.className = 'board-table-shadow';
      this.tableShadow.setAttribute('aria-hidden', 'true');

      this.shell = document.createElement('div');
      this.shell.className = 'board-shell';

      this.slabEdge = document.createElement('div');
      this.slabEdge.className = 'board-slab-edge';
      this.slabEdge.setAttribute('aria-hidden', 'true');

      this.grid = document.createElement('div');
      this.grid.className = 'board-grid';
      this.grid.setAttribute('role', 'grid');
      this.grid.setAttribute('aria-label', 'Chessboard');

      this.piecesLayer = document.createElement('div');
      this.piecesLayer.className = 'pieces-layer';
      this.piecesLayer.setAttribute('aria-hidden', 'true');

      this.annotationsSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      this.annotationsSvg.setAttribute('class', 'annotations-layer');
      this.annotationsSvg.setAttribute('viewBox', '0 0 800 800');
      this.annotationsSvg.setAttribute('aria-hidden', 'true');

      this.fxCanvas = document.createElement('canvas');
      this.fxCanvas.className = 'fx-canvas';
      this.fxCanvas.setAttribute('aria-hidden', 'true');

      this.shell.append(this.grid, this.piecesLayer, this.annotationsSvg, this.fxCanvas, this.slabEdge);
      this.stage.append(this.tableShadow, this.shell);
      wrap.appendChild(this.stage);
      this.container.appendChild(wrap);

      // Observe shell dimensions without polling getBoundingClientRect() during moves
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = entry.contentRect.width;
          const h = entry.contentRect.height;
          if (w > 0 && h > 0) this.resizeCanvas(w, h);
        }
      });
      this.resizeObserver.observe(this.shell);
    }

    resizeCanvas(w, h) {
      if (!w || !h) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (this.fxCanvas.width === targetW && this.fxCanvas.height === targetH) return;
      this.fxCanvas.width = targetW;
      this.fxCanvas.height = targetH;
      this.fxCtx = this.fxCanvas.getContext('2d');
      this.fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.canvasW = w;
      this.canvasH = h;
    }

    setCameraMode(mode) {
      const valid = mode in CAMERA_TILTS ? mode : '3d';
      localStorage.setItem('aurelia_camera', valid);
      this.applyCameraMode(valid, true);
    }

    applyCameraMode(mode, smooth = true) {
      this.cameraMode = mode;
      const tilt = CAMERA_TILTS[mode] ?? 24;
      this.stage.dataset.camera = mode;
      this.stage.classList.toggle('parallax-active', false);
      if (!smooth) this.shell.style.transition = 'none';
      this.stage.style.setProperty('--board-tilt', `${tilt}deg`);
      this.stage.style.setProperty('--parallax-x', '0deg');
      this.stage.style.setProperty('--parallax-y', '0deg');
      if (!smooth) {
        void this.shell.offsetWidth;
        this.shell.style.transition = '';
      }
    }

    setPieceStyle(style) {
      if (this.pieceStyle === style) return;
      this.pieceStyle = style;
      for (const [sq, node] of this.pieceEls.entries()) {
        const info = this.currentMap[sq];
        if (!info) continue;
        const useEl = node.querySelector('use');
        if (useEl) {
          useEl.setAttribute('href', `#sym-${style === 'architect' ? 'architect' : 'sculpted'}-${info.color}${info.type}`);
        }
      }
    }

    setFlipped(val) {
      const hadFocus = this.grid.contains(document.activeElement);
      this.flipped = Boolean(val);
      this.renderSquares();
      for (const [sq, node] of this.pieceEls.entries()) {
        this.positionEl(node, sq);
      }
      this.renderAnnotations();
      this.updateEvalBar(this.evalCpWhite);
      if (hadFocus && this.squareEls[this.focusedSq]) {
        this.squareEls[this.focusedSq].focus();
      }
    }

    setInteractive(val, allowedSides = null) {
      this.interactive = Boolean(val);
      if (allowedSides) this.allowedSides = allowedSides;
      if (!this.interactive && !this.premoveMode) {
        this.selectedSq = null;
        this.legalFromSelected = [];
        this.updateSquareHighlights();
      } else {
        this.updateSquareAriaLabels();
      }
    }

    setPremovesEnabled(val) {
      this.premovesEnabled = Boolean(val);
      if (!this.premovesEnabled) {
        this.clearPremove('cancelled');
        if (!this.interactive) {
          this.selectedSq = null;
          this.legalFromSelected = [];
          this.updateSquareHighlights();
          return;
        }
      }
      this.updateSquareAriaLabels();
    }

    setPremoveMode(val, sides = null) {
      this.premoveMode = Boolean(val);
      if (sides) this.premoveSides = sides;
      if (!this.premoveMode && !this.interactive) {
        this.selectedSq = null;
        this.legalFromSelected = [];
        this.updateSquareHighlights();
      } else {
        this.updateSquareAriaLabels();
      }
    }

    setPremove(pm) {
      this.premove = pm && pm.from && pm.to ? { from: pm.from, to: pm.to, promotion: pm.promotion || undefined } : null;
      this.selectedSq = null;
      this.legalFromSelected = [];
      this.updateSquareHighlights();
      this.onPremoveChange?.(this.premove, 'queued');
    }

    clearPremove(reason = 'cancelled') {
      const had = Boolean(this.premove || (this.premoveMode && this.selectedSq));
      this.premove = null;
      if (!this.interactive) {
        this.selectedSq = null;
        this.legalFromSelected = [];
      }
      if (had) {
        this.updateSquareHighlights();
        this.onPremoveChange?.(null, reason);
      }
    }

    getPremoveTargets(fromSq, piece) {
      if (!fromSq || !piece) return [];
      const fi = FILES.indexOf(fromSq[0]);
      const ri = Number(fromSq[1]) - 1;
      if (fi < 0 || ri < 0 || ri > 7) return [];
      const targets = [];
      const pushIfValid = (nf, nr) => {
        if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
          targets.push({ from: fromSq, to: FILES[nf] + (nr + 1) });
        }
      };

      if (piece.type === 'p') {
        const dir = piece.color === 'w' ? 1 : -1;
        const startRank = piece.color === 'w' ? 1 : 6;
        pushIfValid(fi, ri + dir);
        if (ri === startRank) pushIfValid(fi, ri + 2 * dir);
        // Allow diagonal targets for premoving recaptures or en passant
        pushIfValid(fi - 1, ri + dir);
        pushIfValid(fi + 1, ri + dir);
      } else if (piece.type === 'n') {
        const jumps = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
        for (const [df, dr] of jumps) pushIfValid(fi + df, ri + dr);
      } else if (piece.type === 'k') {
        for (let df = -1; df <= 1; df++) {
          for (let dr = -1; dr <= 1; dr++) {
            if (df !== 0 || dr !== 0) pushIfValid(fi + df, ri + dr);
          }
        }
        const homeRank = piece.color === 'w' ? 0 : 7;
        if (fi === 4 && ri === homeRank) {
          pushIfValid(6, homeRank);
          pushIfValid(2, homeRank);
        }
      } else {
        const dirs = [];
        if (piece.type === 'b' || piece.type === 'q') dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
        if (piece.type === 'r' || piece.type === 'q') dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);
        for (const [df, dr] of dirs) {
          for (let step = 1; step < 8; step++) {
            const nf = fi + df * step;
            const nr = ri + dr * step;
            if (nf < 0 || nf > 7 || nr < 0 || nr > 7) break;
            targets.push({ from: fromSq, to: FILES[nf] + (nr + 1) });
          }
        }
      }
      return targets;
    }

    updateEvalBar(cpWhite) {
      this.evalCpWhite = cpWhite || 0;
      if (!this.showEvalBar || !this.evalFill) return;
      const isMate = Math.abs(cpWhite) >= 9000;
      const clamped = Math.max(-900, Math.min(900, cpWhite));
      const whitePct = isMate
        ? (cpWhite > 0 ? 97 : 3)
        : Math.max(4, Math.min(96, 50 + 46 * Math.tanh(clamped / 420)));
      const displayPct = this.flipped ? 100 - whitePct : whitePct;
      this.evalFill.style.height = `${displayPct}%`;
      this.evalFill.style.background = this.flipped
        ? 'linear-gradient(to top, #1f1b17, #3d3731)'
        : 'linear-gradient(to top, #e8dfd0, #ffffff)';

      const text = isMate ? 'M' : `${cpWhite >= 0 ? '+' : ''}${(cpWhite / 100).toFixed(1)}`;
      if (cpWhite >= 0) {
        this.evalLabelBottom.textContent = this.flipped ? '' : text;
        this.evalLabelTop.textContent = this.flipped ? text : '';
      } else {
        this.evalLabelTop.textContent = this.flipped ? '' : text;
        this.evalLabelBottom.textContent = this.flipped ? text : '';
      }
      this.evalBar.setAttribute('role', 'img');
      this.evalBar.setAttribute('aria-label', isMate ? `Evaluation mate advantage for ${cpWhite >= 0 ? 'White' : 'Black'}` : `Evaluation ${text} pawns`);
    }

    squareAriaLabel(sq, legalTargets = null, turnColor = null) {
      const piece = this.currentMap[sq];
      const pieceDesc = piece
        ? `${piece.color === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[piece.type] || 'Piece'}`
        : 'empty';
      const parts = [`${sq}, ${pieceDesc}`];
      const inPremove = !this.interactive && this.premoveMode && this.premovesEnabled;
      if (this.premove) {
        if (this.premove.from === sq) parts.push('premove source');
        else if (this.premove.to === sq) parts.push('premove target');
      }
      if (this.selectedSq === sq) {
        parts.push('selected');
      } else if (legalTargets ? legalTargets.has(sq) : (this.selectedSq && this.legalFromSelected.some((m) => m.to === sq))) {
        parts.push(inPremove ? 'candidate premove' : 'legal move');
      }
      const activeTurn = turnColor || (this.fen.split(' ')[1] || 'w');
      if ((this.inCheck || this.isCheckmate) && piece && piece.type === 'k' && piece.color === activeTurn) {
        parts.push(this.isCheckmate ? 'checkmate' : 'in check');
      }
      return parts.join(', ');
    }

    updateSquareAriaLabels() {
      const legalTargets = this.selectedSq ? new Set(this.legalFromSelected.map((m) => m.to)) : null;
      const turnColor = this.fen.split(' ')[1] || 'w';
      const canSelect = this.interactive || (this.premoveMode && this.premovesEnabled);
      for (const [sq, el] of Object.entries(this.squareEls)) {
        el.setAttribute('aria-label', this.squareAriaLabel(sq, legalTargets, turnColor));
        if (canSelect) {
          el.setAttribute('aria-selected', this.selectedSq === sq ? 'true' : 'false');
        } else {
          el.removeAttribute('aria-selected');
        }
      }
    }

    setFocusedSquare(sq, moveFocus = false) {
      if (!sq || !this.squareEls[sq]) return;
      if (this.focusedSq && this.squareEls[this.focusedSq]) {
        this.squareEls[this.focusedSq].setAttribute('tabindex', '-1');
      }
      this.focusedSq = sq;
      const el = this.squareEls[sq];
      el.setAttribute('tabindex', '0');
      if (moveFocus) el.focus();
    }

    renderSquares() {
      this.grid.innerHTML = '';
      this.squareEls = {};
      this.dirtySquares.clear();
      if (!this.focusedSq) this.focusedSq = this.flipped ? 'e7' : 'e2';
      const frag = document.createDocumentFragment();
      for (let r = 0; r < 8; r++) {
        const rowEl = document.createElement('div');
        rowEl.className = 'board-row';
        rowEl.setAttribute('role', 'row');
        for (let c = 0; c < 8; c++) {
          const sq = coordsToSq(c, r, this.flipped);
          const isLight = (r + c) % 2 === 0;
          const el = document.createElement('div');
          el.className = `square ${isLight ? 'light' : 'dark'}`;
          el.dataset.sq = sq;
          el.setAttribute('role', 'gridcell');
          el.setAttribute('tabindex', sq === this.focusedSq ? '0' : '-1');
          el.setAttribute('aria-label', this.squareAriaLabel(sq));

          if (c === 0) {
            const rankLbl = document.createElement('span');
            rankLbl.className = 'coord-rank';
            rankLbl.setAttribute('aria-hidden', 'true');
            rankLbl.textContent = sq[1];
            el.appendChild(rankLbl);
          }
          if (r === 7) {
            const fileLbl = document.createElement('span');
            fileLbl.className = 'coord-file';
            fileLbl.setAttribute('aria-hidden', 'true');
            fileLbl.textContent = sq[0];
            el.appendChild(fileLbl);
          }

          rowEl.appendChild(el);
          this.squareEls[sq] = el;
        }
        frag.appendChild(rowEl);
      }
      this.grid.appendChild(frag);
      this.updateSquareHighlights();
    }

    updateSquareHighlights() {
      // Clear only previously highlighted squares (O(k) instead of O(64))
      for (const sq of this.dirtySquares) {
        const el = this.squareEls[sq];
        if (!el) continue;
        el.classList.remove('last-move', 'selected', 'in-check', 'drop-hover', 'premove');
        const hints = el.querySelectorAll('.legal-dot, .legal-ring');
        for (let i = 0; i < hints.length; i++) hints[i].remove();
      }
      this.dirtySquares.clear();

      if (this.lastMove) {
        if (this.lastMove.from && this.squareEls[this.lastMove.from]) {
          this.squareEls[this.lastMove.from].classList.add('last-move');
          this.dirtySquares.add(this.lastMove.from);
        }
        if (this.lastMove.to && this.squareEls[this.lastMove.to]) {
          this.squareEls[this.lastMove.to].classList.add('last-move');
          this.dirtySquares.add(this.lastMove.to);
        }
      }

      if (this.premove) {
        if (this.premove.from && this.squareEls[this.premove.from]) {
          this.squareEls[this.premove.from].classList.add('premove');
          this.dirtySquares.add(this.premove.from);
        }
        if (this.premove.to && this.squareEls[this.premove.to]) {
          this.squareEls[this.premove.to].classList.add('premove');
          this.dirtySquares.add(this.premove.to);
        }
      }

      if (this.selectedSq && this.squareEls[this.selectedSq]) {
        this.squareEls[this.selectedSq].classList.add('selected');
        this.dirtySquares.add(this.selectedSq);
      }

      if (this.inCheck || this.isCheckmate) {
        const turnColor = this.fen.split(' ')[1] || 'w';
        for (const [sq, p] of Object.entries(this.currentMap)) {
          if (p.type === 'k' && p.color === turnColor && this.squareEls[sq]) {
            this.squareEls[sq].classList.add('in-check');
            this.dirtySquares.add(sq);
            break;
          }
        }
      }

      if (this.selectedSq && this.legalFromSelected.length) {
        for (const m of this.legalFromSelected) {
          const el = this.squareEls[m.to];
          if (!el) continue;
          const isCapture = Boolean(this.currentMap[m.to] || (m.flags && m.flags.includes('e')));
          const marker = document.createElement('div');
          marker.className = isCapture ? 'legal-ring' : 'legal-dot';
          el.appendChild(marker);
          this.dirtySquares.add(m.to);
        }
      }
      this.updateSquareAriaLabels();
    }

    positionEl(el, sq) {
      const { col, row } = sqToCoords(sq, this.flipped);
      el.style.transform = `translate3d(${col * 100}%, ${row * 100}%, 0)`;
    }

    createPieceNode(sq, color, type) {
      const node = document.createElement('div');
      node.className = 'piece-node';
      node.dataset.sq = sq;
      node.dataset.color = color;
      node.dataset.type = type;

      const shadow = document.createElement('div');
      shadow.className = 'piece-shadow';

      const body = document.createElement('div');
      body.className = 'piece-body';
      body.innerHTML = global.AureliaPieces.renderPieceSvg(color, type, this.pieceStyle);

      node.append(shadow, body);
      this.positionEl(node, sq);
      return node;
    }

    updatePieceNodeVisual(node, sq, color, type) {
      node.dataset.sq = sq;
      node.dataset.color = color;
      node.dataset.type = type;
      const useEl = node.querySelector('use');
      const s = this.pieceStyle === 'architect' ? 'architect' : 'sculpted';
      const targetHref = `#sym-${s}-${color}${type}`;
      if (useEl && useEl.getAttribute('href') !== targetHref) {
        useEl.setAttribute('href', targetHref);
      }
    }

    setState({ fen, lastMove = null, inCheck = false, isCheckmate = false, evalCpWhite = 0, animate = true, sound = false }) {
      const prevFen = this.fen;
      this.fen = fen;
      this.lastMove = lastMove;
      this.inCheck = inCheck;
      this.isCheckmate = isCheckmate;
      this.selectedSq = null;
      this.legalFromSelected = [];
      this.updateEvalBar(evalCpWhite);

      const changed = prevFen !== fen;
      if (changed && this.dragState) {
        this.dragState.el.classList.remove('dragging');
        if (this.dragState.hoverSq && this.squareEls[this.dragState.hoverSq]) {
          this.squareEls[this.dragState.hoverSq].classList.remove('drop-hover');
        }
        this.dragState = null;
      }
      this.syncPieces(fen, changed && animate ? lastMove : null, changed && animate);
      this.updateSquareHighlights();

      if (changed && sound && lastMove && global.AureliaSound) {
        global.AureliaSound.playForMove(lastMove);
      }

      if (changed && animate && lastMove) {
        if (lastMove.captured) {
          this.spawnCaptureRing(lastMove.to);
          this.burstCaptureParticles(lastMove.to, lastMove.color === 'w' ? 'b' : 'w');
        }
        if (lastMove.promotion) {
          this.burstGoldParticles(lastMove.to, 18);
        }
        if (inCheck || isCheckmate) {
          this.stage.classList.remove('shake');
          void this.stage.offsetWidth;
          this.stage.classList.add('shake');
        }
        if (isCheckmate) {
          this.celebrateCheckmate();
        }
      }
    }

    /**
     * Differential piece reconciliation — keeps existing DOM nodes alive
     * and smoothly glides moved pieces without wiping the entire layer.
     */
    syncPieces(fen, animMove, animate) {
      const nextMap = parseFenPieces(fen);
      const turnColor = fen.split(' ')[1] || 'w';
      const animatedTargets = new Set();

      // Clear any old topple class first
      for (const node of this.pieceEls.values()) {
        node.classList.remove('king-toppled');
      }

      // Fast path: move node from animMove.from -> animMove.to
      if (animate && animMove && animMove.from && animMove.to && this.pieceEls.has(animMove.from) && nextMap[animMove.to]) {
        const moverNode = this.pieceEls.get(animMove.from);
        this.pieceEls.delete(animMove.from);

        // Remove captured piece at destination (or en passant square)
        if (this.pieceEls.has(animMove.to)) {
          this.pieceEls.get(animMove.to).remove();
          this.pieceEls.delete(animMove.to);
        }
        if (animMove.flags && animMove.flags.includes('e')) {
          const epSq = animMove.to[0] + animMove.from[1];
          if (this.pieceEls.has(epSq)) {
            this.pieceEls.get(epSq).remove();
            this.pieceEls.delete(epSq);
          }
        }

        const dstInfo = nextMap[animMove.to];
        this.updatePieceNodeVisual(moverNode, animMove.to, dstInfo.color, dstInfo.type);
        this.pieceEls.set(animMove.to, moverNode);
        this.animateMoveNode(animMove.from, animMove.to, animMove.piece === 'n');
        animatedTargets.add(animMove.to);

        // Synchronized castling rook slide
        if (animMove.flags && (animMove.flags.includes('k') || animMove.flags.includes('q'))) {
          const rank = animMove.color === 'w' ? '1' : '8';
          const rFrom = (animMove.flags.includes('k') ? 'h' : 'a') + rank;
          const rTo = (animMove.flags.includes('k') ? 'f' : 'd') + rank;
          if (this.pieceEls.has(rFrom) && nextMap[rTo]) {
            const rookNode = this.pieceEls.get(rFrom);
            this.pieceEls.delete(rFrom);
            this.updatePieceNodeVisual(rookNode, rTo, nextMap[rTo].color, nextMap[rTo].type);
            this.pieceEls.set(rTo, rookNode);
            this.animateMoveNode(rFrom, rTo, false);
            animatedTargets.add(rTo);
          }
        }
      }

      // Reconcile any remaining differences
      for (const [sq, node] of Array.from(this.pieceEls.entries())) {
        if (!nextMap[sq]) {
          node.remove();
          this.pieceEls.delete(sq);
        }
      }
      for (const [sq, info] of Object.entries(nextMap)) {
        const existing = this.pieceEls.get(sq);
        if (existing) {
          this.updatePieceNodeVisual(existing, sq, info.color, info.type);
          if (!animatedTargets.has(sq)) this.positionEl(existing, sq);
        } else {
          const node = this.createPieceNode(sq, info.color, info.type);
          this.piecesLayer.appendChild(node);
          this.pieceEls.set(sq, node);
        }
      }

      this.currentMap = nextMap;
      this.updateSquareAriaLabels();

      // Dramatic king topple on checkmate
      if (this.isCheckmate) {
        for (const [sq, info] of Object.entries(nextMap)) {
          if (info.type === 'k' && info.color === turnColor) {
            this.pieceEls.get(sq)?.classList.add('king-toppled');
            break;
          }
        }
      }
    }

    animateMoveNode(fromSq, toSq, isKnight) {
      const node = this.pieceEls.get(toSq);
      if (!node) return;
      const body = node.querySelector('.piece-body');
      const shadow = node.querySelector('.piece-shadow');
      const fromC = sqToCoords(fromSq, this.flipped);
      const toC = sqToCoords(toSq, this.flipped);
      const duration = isKnight ? 330 : 255;
      const arcHeight = isKnight ? 30 : 12;

      node.classList.add('moving');
      const start = performance.now();

      const step = (now) => {
        if (this.destroyed) return;
        const rawT = Math.min(1, (now - start) / duration);
        const t = 1 - Math.pow(1 - rawT, 3);
        const col = fromC.col + (toC.col - fromC.col) * t;
        const row = fromC.row + (toC.row - fromC.row) * t;
        const lift = Math.sin(rawT * Math.PI) * arcHeight;
        const scale = 1 + Math.sin(rawT * Math.PI) * (isKnight ? 0.16 : 0.08);

        node.style.transform = `translate3d(${col * 100}%, ${row * 100}%, 0)`;
        if (body) {
          body.style.transform = `rotateX(calc(var(--board-tilt) * -0.92)) translateY(calc(var(--board-tilt) * -0.22px - ${lift}px)) scale(${scale})`;
        }
        if (shadow) {
          const sScale = Math.max(0.55, 1 - (lift / 65));
          const sAlpha = Math.max(0.18, 0.42 - (lift / 90));
          shadow.style.transform = `scale(${sScale})`;
          shadow.style.opacity = String(sAlpha);
        }

        if (rawT < 1) {
          requestAnimationFrame(step);
        } else {
          node.classList.remove('moving');
          if (body) body.style.transform = '';
          if (shadow) { shadow.style.transform = ''; shadow.style.opacity = ''; }
          node.classList.add('impact-pop');
          setTimeout(() => node.classList.remove('impact-pop'), 240);
        }
      };
      requestAnimationFrame(step);
    }

    // ---------- 3D Capture Shockwave Ring ----------
    spawnCaptureRing(sq) {
      const sqEl = this.squareEls[sq];
      if (!sqEl) return;
      const ring = document.createElement('div');
      ring.className = 'capture-ring';
      ring.addEventListener('animationend', () => ring.remove(), { once: true });
      sqEl.appendChild(ring);
    }

    // ---------- On-Demand Canvas Particle FX ----------
    startParticleLoop() {
      if (this.rafId || this.destroyed) return;
      const loop = () => {
        if (this.destroyed || !this.fxCtx || this.particles.length === 0) {
          if (this.fxCtx) this.fxCtx.clearRect(0, 0, this.canvasW || 600, this.canvasH || 600);
          this.rafId = null;
          return;
        }
        const ctx = this.fxCtx;
        ctx.clearRect(0, 0, this.canvasW, this.canvasH);
        const alive = [];
        for (let i = 0; i < this.particles.length; i++) {
          const p = this.particles[i];
          p.x += p.vx;
          p.y += p.vy;
          p.vy += p.gravity;
          p.life -= p.decay;
          p.rot += p.vrot;
          if (p.life > 0) {
            alive.push(p);
            ctx.save();
            ctx.globalAlpha = Math.max(0, p.life);
            ctx.translate(p.x, p.y);
            ctx.rotate(p.rot);
            ctx.fillStyle = p.color;
            if (p.shape === 'rect') {
              ctx.fillRect(-p.size, -p.size * 0.45, p.size * 2, p.size * 0.9);
            } else {
              ctx.beginPath();
              ctx.arc(0, 0, p.size, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.restore();
          }
        }
        this.particles = alive;
        this.rafId = requestAnimationFrame(loop);
      };
      this.rafId = requestAnimationFrame(loop);
    }

    squareCenterPx(sq) {
      const { col, row } = sqToCoords(sq, this.flipped);
      const w = this.canvasW || this.shell.clientWidth || 500;
      const cell = (w - 20) / 8;
      return { x: 10 + (col + 0.5) * cell, y: 10 + (row + 0.5) * cell };
    }

    burstCaptureParticles(sq, capturedColor) {
      const { x, y } = this.squareCenterPx(sq);
      const palette = capturedColor === 'w'
        ? ['#f5ebd8', '#dccab0', '#c9a45c']
        : ['#3a3530', '#5a524a', '#c9a45c'];
      for (let i = 0; i < 18; i++) {
        const angle = (Math.PI * 2 * i) / 18 + (Math.random() - 0.5) * 0.4;
        const speed = 1.6 + Math.random() * 4.0;
        this.particles.push({
          x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 1.2,
          gravity: 0.16,
          size: 2.2 + Math.random() * 3.2,
          color: palette[Math.floor(Math.random() * palette.length)],
          life: 1,
          decay: 0.025 + Math.random() * 0.02,
          rot: Math.random() * Math.PI,
          vrot: (Math.random() - 0.5) * 0.2,
          shape: i % 3 === 0 ? 'rect' : 'circle',
        });
      }
      this.startParticleLoop();
    }

    burstGoldParticles(sq, count = 18) {
      const { x, y } = this.squareCenterPx(sq);
      const palette = ['#f7dfa0', '#e0bf7a', '#c9a45c', '#fff6dc'];
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 1.2 + Math.random() * 3.6;
        this.particles.push({
          x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 2.0,
          gravity: 0.09,
          size: 2.5 + Math.random() * 2.8,
          color: palette[i % palette.length],
          life: 1,
          decay: 0.017 + Math.random() * 0.015,
          rot: Math.random() * Math.PI,
          vrot: (Math.random() - 0.5) * 0.15,
          shape: 'rect',
        });
      }
      this.startParticleLoop();
    }

    celebrateCheckmate() {
      const w = this.canvasW || this.shell.clientWidth || 540;
      const palette = ['#e0bf7a', '#c9a45c', '#f5ebd8', '#d49448', '#fff4d4'];
      for (let i = 0; i < 60; i++) {
        this.particles.push({
          x: Math.random() * w,
          y: -10 - Math.random() * 80,
          vx: (Math.random() - 0.5) * 2.4,
          vy: 1.8 + Math.random() * 3.1,
          gravity: 0.04,
          size: 3 + Math.random() * 3.4,
          color: palette[i % palette.length],
          life: 1,
          decay: 0.0055 + Math.random() * 0.006,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.18,
          shape: 'rect',
        });
      }
      this.startParticleLoop();
    }

    // ---------- Tactical Arrows & Circles ----------
    getModColor(e) {
      if (e.shiftKey) return 'red';
      if (e.ctrlKey || e.metaKey) return 'blue';
      if (e.altKey) return 'amber';
      return 'green';
    }

    setAnnotations(list) {
      this.annotations = list || [];
      this.renderAnnotations();
    }

    clearAnnotations() {
      if (this.annotations.length === 0) return;
      this.annotations = [];
      this.renderAnnotations();
      this.onAnnotate?.(this.annotations);
    }

    renderAnnotations() {
      const svg = this.annotationsSvg;
      svg.innerHTML = '';
      if (!this.annotations.length) return;

      const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
      for (const [name, col] of Object.entries(ARROW_COLORS)) {
        const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
        marker.setAttribute('id', `arrow-${name}`);
        marker.setAttribute('markerWidth', '4.2');
        marker.setAttribute('markerHeight', '4.2');
        marker.setAttribute('refX', '2.4');
        marker.setAttribute('refY', '2.1');
        marker.setAttribute('orient', 'auto');
        const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        poly.setAttribute('points', '0 0, 4.2 2.1, 0 4.2');
        poly.setAttribute('fill', col);
        marker.appendChild(poly);
        defs.appendChild(marker);
      }
      svg.appendChild(defs);

      for (const a of this.annotations) {
        const col = ARROW_COLORS[a.color] || ARROW_COLORS.green;
        if (a.type === 'circle') {
          const { col: c, row: r } = sqToCoords(a.from, this.flipped);
          const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          circle.setAttribute('cx', c * 100 + 50);
          circle.setAttribute('cy', r * 100 + 50);
          circle.setAttribute('r', '42');
          circle.setAttribute('fill', 'none');
          circle.setAttribute('stroke', col);
          circle.setAttribute('stroke-width', '7');
          svg.appendChild(circle);
        } else if (a.type === 'arrow' && a.from !== a.to) {
          const p1 = sqToCoords(a.from, this.flipped);
          const p2 = sqToCoords(a.to, this.flipped);
          const x1 = p1.col * 100 + 50;
          const y1 = p1.row * 100 + 50;
          const x2 = p2.col * 100 + 50;
          const y2 = p2.row * 100 + 50;
          const dx = x2 - x1;
          const dy = y2 - y1;
          const len = Math.hypot(dx, dy) || 1;

          const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          line.setAttribute('x1', x1 + (dx / len) * 16);
          line.setAttribute('y1', y1 + (dy / len) * 16);
          line.setAttribute('x2', x2 - (dx / len) * 24);
          line.setAttribute('y2', y2 - (dy / len) * 24);
          line.setAttribute('stroke', col);
          line.setAttribute('stroke-width', '12');
          line.setAttribute('stroke-linecap', 'round');
          line.setAttribute('marker-end', `url(#arrow-${a.color || 'green'})`);
          svg.appendChild(line);
        }
      }
    }

    showOverlay(html) {
      this.hideOverlay();
      const div = document.createElement('div');
      div.className = 'board-result-overlay';
      div.innerHTML = html;
      this.stage.appendChild(div);
    }

    hideOverlay() {
      if (this._activePromoCancel) this._activePromoCancel();
      this.stage.querySelectorAll('.board-result-overlay, .promo-overlay').forEach((n) => n.remove());
    }

    askPromotion(color, returnSq = null) {
      if (this._activePromoCancel) this._activePromoCancel();
      return new Promise((resolve) => {
        const promoLabels = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };
        const div = document.createElement('div');
        div.className = 'promo-overlay';
        const picker = document.createElement('div');
        picker.className = 'promo-picker';
        picker.setAttribute('role', 'dialog');
        picker.setAttribute('aria-modal', 'true');
        picker.setAttribute('aria-label', 'Choose promotion piece');
        const buttons = [];
        let finished = false;
        const finish = (choice) => {
          if (finished) return;
          finished = true;
          this._activePromoCancel = null;
          window.removeEventListener('keydown', onPromoKey, true);
          div.remove();
          if (!this.destroyed && returnSq && this.squareEls[returnSq]) {
            this.setFocusedSquare(returnSq, true);
          }
          resolve(choice);
        };
        const onPromoKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(null);
            return;
          }
          if (e.key === 'Tab' && buttons.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            const idx = buttons.indexOf(document.activeElement);
            if (e.shiftKey) {
              const prev = idx <= 0 ? buttons.length - 1 : idx - 1;
              buttons[prev].focus();
            } else {
              const next = idx === -1 || idx >= buttons.length - 1 ? 0 : idx + 1;
              buttons[next].focus();
            }
          }
        };
        this._activePromoCancel = () => finish(null);
        window.addEventListener('keydown', onPromoKey, true);
        ['q', 'r', 'b', 'n'].forEach((t) => {
          const btn = document.createElement('button');
          btn.className = 'promo-choice';
          btn.setAttribute('type', 'button');
          btn.setAttribute('aria-label', `Promote to ${promoLabels[t]}`);
          btn.innerHTML = global.AureliaPieces.renderPieceSvg(color, t, this.pieceStyle);
          btn.addEventListener('click', () => finish(t));
          buttons.push(btn);
          picker.appendChild(btn);
        });
        div.appendChild(picker);
        div.addEventListener('click', (e) => {
          if (e.target === div) finish(null);
        });
        this.stage.appendChild(div);
        if (buttons[0]) buttons[0].focus();
      });
    }

    // ---------- Exact 3D Hit-Testing ----------
    sqFromPointer(e) {
      const stack = document.elementsFromPoint(e.clientX, e.clientY);
      for (let i = 0; i < stack.length; i++) {
        const el = stack[i];
        if (el.classList && el.classList.contains('square') && el.dataset.sq) {
          return el.dataset.sq;
        }
      }
      return null;
    }

    async attemptMove(from, to) {
      const candidates = this.getLegalMoves(from).filter((m) => m.to === to);
      if (!candidates.length) {
        if (global.AureliaSound) global.AureliaSound.playIllegal();
        return false;
      }
      let chosen = candidates[0];
      if (candidates.some((m) => m.promotion)) {
        const turnColor = this.fen.split(' ')[1] || 'w';
        const promo = await this.askPromotion(turnColor, to);
        if (!promo) return false;
        chosen = candidates.find((m) => m.promotion === promo) || candidates[0];
      }
      this.selectedSq = null;
      this.legalFromSelected = [];
      this.updateSquareHighlights();
      this.onMove?.({ from: chosen.from, to: chosen.to, promotion: chosen.promotion, san: chosen.san });
      return true;
    }

    bindEvents() {
      this._onContextMenu = (e) => e.preventDefault();

      this._onStagePointerMove = (e) => {
        if (this.dragState || this.cameraMode === '2d') return;
        this.pendingParallax = { x: e.clientX, y: e.clientY };
        if (this.parallaxRaf) return;
        this.parallaxRaf = requestAnimationFrame(() => {
          this.parallaxRaf = null;
          if (!this.pendingParallax || this.destroyed || this.dragState) return;
          const rect = this.stage.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const nx = ((this.pendingParallax.x - rect.left) / rect.width - 0.5) * 2; // -1..1
          const ny = ((this.pendingParallax.y - rect.top) / rect.height - 0.5) * 2;
          this.stage.classList.add('parallax-active');
          this.stage.style.setProperty('--parallax-y', `${(nx * 2.8).toFixed(2)}deg`);
          this.stage.style.setProperty('--parallax-x', `${(-ny * 1.8).toFixed(2)}deg`);
        });
      };

      this._onStagePointerLeave = () => {
        this.pendingParallax = null;
        this.stage.classList.remove('parallax-active');
        this.stage.style.setProperty('--parallax-x', '0deg');
        this.stage.style.setProperty('--parallax-y', '0deg');
      };

      this._onPointerDown = (e) => {
        const sq = this.sqFromPointer(e);
        if (!sq) return;

        if (e.button === 2) {
          if (this.premove) {
            this.clearPremove();
            this._cancelledPremoveOnRightDown = true;
            this.rightDragStart = null;
            return;
          }
          this._cancelledPremoveOnRightDown = false;
          this.rightDragStart = { sq, color: this.getModColor(e) };
          return;
        }

        this.setFocusedSquare(sq, false);
        this.clearAnnotations();
        const inPremove = !this.interactive && this.premoveMode && this.premovesEnabled;
        if (!this.interactive && !inPremove) return;

        const turnColor = this.fen.split(' ')[1] || 'w';
        const piece = this.currentMap[sq];

        if (this.selectedSq && this.legalFromSelected.some((m) => m.to === sq)) {
          if (inPremove) {
            const mover = this.currentMap[this.selectedSq];
            const isPromo = mover && mover.type === 'p' && (sq[1] === '8' || sq[1] === '1');
            this.setPremove({ from: this.selectedSq, to: sq, promotion: isPromo ? 'q' : undefined });
            global.AureliaSound?.playSelect();
          } else {
            // Prevent default pointerdown focus shift onto the target square from stealing focus from askPromotion()
            e.preventDefault();
            this.attemptMove(this.selectedSq, sq);
          }
          return;
        }

        const selectable = inPremove
          ? (piece && this.premoveSides.includes(piece.color))
          : (piece && piece.color === turnColor && this.allowedSides.includes(turnColor));

        if (selectable) {
          this.selectedSq = sq;
          this.legalFromSelected = inPremove
            ? this.getPremoveTargets(sq, piece)
            : this.getLegalMoves(sq);
          this.updateSquareHighlights();
          global.AureliaSound?.playSelect();

          const el = this.pieceEls.get(sq);
          if (el) {
            this.dragState = {
              sq,
              el,
              startX: e.clientX,
              startY: e.clientY,
              moved: false,
              hoverSq: null,
              isPremove: inPremove,
            };
            el.classList.add('dragging');
            this.stage.classList.remove('parallax-active');
            this.shell.setPointerCapture?.(e.pointerId);
          }
        } else {
          if (inPremove && this.premove) {
            this.clearPremove();
          }
          this.selectedSq = null;
          this.legalFromSelected = [];
          this.updateSquareHighlights();
        }
      };

      this._onPointerMove = (e) => {
        if (!this.dragState) return;
        const { el, startX, startY } = this.dragState;
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 4) {
          this.dragState.moved = true;
        }
        const overSq = this.sqFromPointer(e);
        if (overSq !== this.dragState.hoverSq) {
          if (this.dragState.hoverSq && this.squareEls[this.dragState.hoverSq]) {
            this.squareEls[this.dragState.hoverSq].classList.remove('drop-hover');
          }
          if (overSq && this.legalFromSelected.some((m) => m.to === overSq)) {
            this.squareEls[overSq]?.classList.add('drop-hover');
            this.dirtySquares.add(overSq);
          }
          this.dragState.hoverSq = overSq;
        }
        // Snap dragged piece smoothly to hovered square center under 3D perspective
        if (overSq) {
          this.positionEl(el, overSq);
        }
      };

      this._onPointerUp = (e) => {
        const sq = this.sqFromPointer(e);

        if (e.button === 2) {
          if (this._cancelledPremoveOnRightDown) {
            this._cancelledPremoveOnRightDown = false;
            return;
          }
          if (this.rightDragStart) {
            const { sq: startSq, color } = this.rightDragStart;
            this.rightDragStart = null;
            if (sq) {
              const item = sq === startSq
                ? { type: 'circle', from: sq, color }
                : { type: 'arrow', from: startSq, to: sq, color };
              const idx = this.annotations.findIndex(
                (a) => a.type === item.type && a.from === item.from && a.to === item.to
              );
              if (idx >= 0) this.annotations.splice(idx, 1);
              else this.annotations.push(item);
              this.renderAnnotations();
              this.onAnnotate?.(this.annotations);
            }
          }
          return;
        }

        if (!this.dragState) return;
        const { sq: fromSq, el, moved, hoverSq, isPremove } = this.dragState;
        this.dragState = null;
        el.classList.remove('dragging');
        if (hoverSq && this.squareEls[hoverSq]) {
          this.squareEls[hoverSq].classList.remove('drop-hover');
        }

        if (moved && sq && sq !== fromSq) {
          const ok = this.legalFromSelected.some((m) => m.to === sq);
          if (ok) {
            if (isPremove) {
              const mover = this.currentMap[fromSq];
              const isPromo = mover && mover.type === 'p' && (sq[1] === '8' || sq[1] === '1');
              this.positionEl(el, fromSq);
              this.setPremove({ from: fromSq, to: sq, promotion: isPromo ? 'q' : undefined });
              global.AureliaSound?.playSelect();
            } else {
              this.attemptMove(fromSq, sq);
            }
            return;
          }
        }
        this.positionEl(el, fromSq);
      };

      this._onGridKeyDown = (e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const sq = (e.target && e.target.dataset && e.target.dataset.sq) || this.focusedSq;
        if (!sq || !this.squareEls[sq]) return;

        const { col, row } = sqToCoords(sq, this.flipped);
        let nextCol = col;
        let nextRow = row;
        let moved = false;

        if (e.key === 'ArrowUp') {
          nextRow = Math.max(0, row - 1);
          moved = true;
        } else if (e.key === 'ArrowDown') {
          nextRow = Math.min(7, row + 1);
          moved = true;
        } else if (e.key === 'ArrowLeft') {
          nextCol = Math.max(0, col - 1);
          moved = true;
        } else if (e.key === 'ArrowRight') {
          nextCol = Math.min(7, col + 1);
          moved = true;
        } else if (e.key === 'Home') {
          nextCol = 0;
          moved = true;
        } else if (e.key === 'End') {
          nextCol = 7;
          moved = true;
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          this.clearAnnotations();
          const inPremove = !this.interactive && this.premoveMode && this.premovesEnabled;
          if (!this.interactive && !inPremove) return;

          if (this.selectedSq && this.legalFromSelected.some((m) => m.to === sq)) {
            if (inPremove) {
              const mover = this.currentMap[this.selectedSq];
              const isPromo = mover && mover.type === 'p' && (sq[1] === '8' || sq[1] === '1');
              this.setPremove({ from: this.selectedSq, to: sq, promotion: isPromo ? 'q' : undefined });
              global.AureliaSound?.playSelect();
            } else {
              this.attemptMove(this.selectedSq, sq);
            }
            return;
          }
          if (this.selectedSq === sq) {
            this.selectedSq = null;
            this.legalFromSelected = [];
            this.updateSquareHighlights();
            return;
          }
          const turnColor = this.fen.split(' ')[1] || 'w';
          const piece = this.currentMap[sq];
          const selectable = inPremove
            ? (piece && this.premoveSides.includes(piece.color))
            : (piece && piece.color === turnColor && this.allowedSides.includes(turnColor));
          if (selectable) {
            this.selectedSq = sq;
            this.legalFromSelected = inPremove
              ? this.getPremoveTargets(sq, piece)
              : this.getLegalMoves(sq);
            this.updateSquareHighlights();
            global.AureliaSound?.playSelect();
          } else {
            if (inPremove && this.premove) {
              this.clearPremove();
            }
            if (this.selectedSq) {
              this.selectedSq = null;
              this.legalFromSelected = [];
              this.updateSquareHighlights();
            }
          }
          return;
        } else if (e.key === 'Escape') {
          if (this.selectedSq || this.premove) {
            e.preventDefault();
            e.stopPropagation();
            this.selectedSq = null;
            this.legalFromSelected = [];
            if (this.premove) this.clearPremove();
            else this.updateSquareHighlights();
          }
          return;
        }

        if (moved) {
          e.preventDefault();
          e.stopPropagation();
          const nextSq = coordsToSq(nextCol, nextRow, this.flipped);
          if (nextSq) this.setFocusedSquare(nextSq, true);
        }
      };

      this.stage.addEventListener('pointermove', this._onStagePointerMove);
      this.stage.addEventListener('pointerleave', this._onStagePointerLeave);
      this.shell.addEventListener('contextmenu', this._onContextMenu);
      this.shell.addEventListener('pointerdown', this._onPointerDown);
      this.shell.addEventListener('pointermove', this._onPointerMove);
      this.shell.addEventListener('pointerup', this._onPointerUp);
      this.grid.addEventListener('keydown', this._onGridKeyDown);
    }

    destroy() {
      this.destroyed = true;
      if (this._activePromoCancel) this._activePromoCancel();
      if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
      if (this.parallaxRaf) { cancelAnimationFrame(this.parallaxRaf); this.parallaxRaf = null; }
      this.resizeObserver?.disconnect();
      this.stage.removeEventListener('pointermove', this._onStagePointerMove);
      this.stage.removeEventListener('pointerleave', this._onStagePointerLeave);
      this.shell.removeEventListener('contextmenu', this._onContextMenu);
      this.shell.removeEventListener('pointerdown', this._onPointerDown);
      this.shell.removeEventListener('pointermove', this._onPointerMove);
      this.shell.removeEventListener('pointerup', this._onPointerUp);
      this.grid.removeEventListener('keydown', this._onGridKeyDown);
      this.pieceEls.clear();
      this.particles.length = 0;
    }
  }

  global.ChessBoardView = ChessBoardView;
})(window);
