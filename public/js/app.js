/**
 * Aurelia Chess — Main SPA Controller
 * Routes: /, /game/:id, /connect, /rankings, /history
 */

(function () {
  'use strict';

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const appEl = document.getElementById('app');
  const modalRoot = document.getElementById('modal-root');
  const popoverRoot = document.getElementById('popover-root');
  const toastsEl = document.getElementById('toasts');

  let activeCleanup = null;
  let clockInterval = null;
  let activeBoardRef = null;
  let closeSettingsPopoverFn = null;
  let closeNewMatchModalFn = null;

  // Shared focus-trap helper for accessible modals and popovers.
  function trapFocus(container, onClose, returnFocusEl = null) {
    const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    const getFocusable = () => Array.from(container.querySelectorAll(selector)).filter((el) => {
      if (el.disabled || el.getAttribute('aria-hidden') === 'true') return false;
      return el.getClientRects().length > 0;
    });
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (typeof onClose === 'function') onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusable = getFocusable();
      if (!focusable.length) {
        e.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !container.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const initial = container.querySelector('[data-autofocus]') || getFocusable()[0];
    if (initial && typeof initial.focus === 'function') initial.focus();
    let released = false;
    return (restoreFocus = true) => {
      if (released) return;
      released = true;
      window.removeEventListener('keydown', onKeyDown, true);
      if (restoreFocus && returnFocusEl && returnFocusEl.isConnected && typeof returnFocusEl.focus === 'function') {
        returnFocusEl.focus();
      }
    };
  }

  // ---------- Utility Helpers ----------
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function safeHexColor(val, fallback = '#c9a45c') {
    return typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val.trim()) ? val.trim() : fallback;
  }

  // Local capability-token vault so creators seamlessly control their own games without logins
  const TOKEN_STORE_KEY = 'aurelia_tokens_v1';
  function readTokenVault() {
    try {
      const raw = localStorage.getItem(TOKEN_STORE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  function saveGameTokens(res) {
    if (!res || !res.id) return;
    try {
      const vault = readTokenVault();
      vault[res.id] = {
        white: res.whiteToken || null,
        black: res.blackToken || null,
        human: res.humanToken || null,
        agent: res.agentToken || null,
        creator: res.creatorToken || null,
        ts: Date.now(),
      };
      const keys = Object.keys(vault);
      if (keys.length > 100) {
        keys
          .sort((a, b) => (vault[a]?.ts || 0) - (vault[b]?.ts || 0))
          .slice(0, keys.length - 100)
          .forEach((k) => delete vault[k]);
      }
      localStorage.setItem(TOKEN_STORE_KEY, JSON.stringify(vault));
    } catch (_) {}
  }
  function getGameTokens(gameId) {
    return readTokenVault()[gameId] || null;
  }
  function deleteGameTokens(gameId) {
    if (!gameId) return;
    try {
      const vault = readTokenVault();
      if (Object.prototype.hasOwnProperty.call(vault, gameId)) {
        delete vault[gameId];
        localStorage.setItem(TOKEN_STORE_KEY, JSON.stringify(vault));
      }
    } catch (_) {}
  }
  function pickSeatToken(game, preferredSide = null) {
    const t = getGameTokens(game.id);
    if (!t) return null;
    if (preferredSide && t[preferredSide]) return t[preferredSide];
    const activeSide = game.turn === 'w' ? 'white' : 'black';
    return t[activeSide] || t.human || t.creator || t.white || t.black || null;
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    toastsEl.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 2600);
  }

  async function copyText(text, label = 'Copied to clipboard') {
    try {
      await navigator.clipboard.writeText(text);
      toast(label);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(label);
    }
  }

  function formatClock(ms) {
    if (!ms || ms <= 0) return '∞';
    const totalSec = Math.ceil(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function getInitial(name) {
    return (name || '?').trim().charAt(0).toUpperCase();
  }

  function waitForChess() {
    if (window.Chess) return Promise.resolve(window.Chess);
    return new Promise((resolve) => {
      window.addEventListener('chess-ready', () => resolve(window.Chess), { once: true });
    });
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 120) || 'Unexpected response'}`);
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function navigate(path) {
    if (window.location.pathname + window.location.search === path) return renderRoute();
    window.history.pushState({}, '', path);
    renderRoute();
  }

  // Lightweight lobby WebSocket subscription for live game deletion updates.
  function connectLobbyWs(onGameDeleted) {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${window.location.host}/ws`;
    let socket = null;
    let closed = false;
    try {
      socket = new WebSocket(wsUrl);
      socket.onmessage = (ev) => {
        if (closed) return;
        try {
          const msg = JSON.parse(ev.data);
          if (
            msg.event === 'lobby:update' &&
            (msg.payload?.deleted || msg.payload?.summary?.status === 'deleted')
          ) {
            const deletedId = msg.payload?.id || msg.gameId || msg.payload?.summary?.id;
            if (deletedId) onGameDeleted(deletedId);
          } else if (msg.event === 'game:deleted') {
            const deletedId = msg.payload?.id || msg.gameId;
            if (deletedId) onGameDeleted(deletedId);
          }
        } catch (_) {}
      };
      socket.onerror = () => {};
    } catch (_) {}
    return () => {
      closed = true;
      if (socket) {
        try {
          socket.onopen = null;
          socket.onmessage = null;
          socket.onerror = null;
          socket.onclose = null;
          if (socket.readyState === 0 || socket.readyState === 1) socket.close();
        } catch (_) {}
        socket = null;
      }
    };
  }

  function updateNavActive(pathname) {
    document.querySelectorAll('.nav-link').forEach((el) => {
      const target = el.getAttribute('data-nav');
      const isMatch = target === '/' ? pathname === '/' : pathname.startsWith(target);
      el.classList.toggle('active', isMatch);
    });
  }

  // ---------- Theme, Sound & Settings Controls ----------
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('aurelia_theme', theme);
    const btn = document.getElementById('btn-theme-toggle');
    if (btn) {
      btn.innerHTML = theme === 'alabaster'
        ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`
        : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`;
    }
  }

  function applyBoardTheme(boardTheme) {
    document.documentElement.setAttribute('data-board', boardTheme);
    localStorage.setItem('aurelia_board_theme', boardTheme);
  }

  function renderSoundToggleIcon() {
    const btn = document.getElementById('btn-sound-toggle');
    if (!btn) return;
    const on = window.AureliaSound.enabled;
    btn.classList.toggle('active', on);
    btn.innerHTML = on
      ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`
      : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;
  }

  function premovesEnabled() {
    return localStorage.getItem('aurelia_premoves') !== 'false';
  }

  function openSettingsPopover() {
    if (closeSettingsPopoverFn) {
      closeSettingsPopoverFn(true);
      return;
    }
    const triggerEl = document.getElementById('btn-settings');
    const curBoard = localStorage.getItem('aurelia_board_theme') || 'walnut';
    const curPiece = localStorage.getItem('aurelia_piece_style') || 'sculpted';
    const curSound = window.AureliaSound.preset;
    const curPremoves = premovesEnabled();

    popoverRoot.innerHTML = `
      <div class="popover-menu" id="settings-popover" role="dialog" aria-label="Board and acoustic settings">
        <div class="field">
          <label>Board Surface</label>
          <div class="swatch-grid">
            <button class="swatch-btn ${curBoard === 'walnut' ? 'active' : ''}" data-board="walnut" title="Walnut & Maple">
              <span style="background:#e5d5bc"></span><span style="background:#7a563b"></span>
            </button>
            <button class="swatch-btn ${curBoard === 'marble' ? 'active' : ''}" data-board="marble" title="Nero & Carrara Marble">
              <span style="background:#e9e6e0"></span><span style="background:#404044"></span>
            </button>
            <button class="swatch-btn ${curBoard === 'sage' ? 'active' : ''}" data-board="sage" title="Tournament Sage">
              <span style="background:#e8e6d5"></span><span style="background:#5a7760"></span>
            </button>
            <button class="swatch-btn ${curBoard === 'mahogany' ? 'active' : ''}" data-board="mahogany" title="Mahogany Salon">
              <span style="background:#edd6bc"></span><span style="background:#6b342b"></span>
            </button>
          </div>
        </div>
        <div class="field">
          <label id="settings-piece-label">Piece Set</label>
          <div class="seg-group" role="group" aria-labelledby="settings-piece-label">
            <button type="button" class="seg-btn ${curPiece === 'sculpted' ? 'active' : ''}" data-piece="sculpted" aria-pressed="${curPiece === 'sculpted'}">Sculpted</button>
            <button type="button" class="seg-btn ${curPiece === 'architect' ? 'active' : ''}" data-piece="architect" aria-pressed="${curPiece === 'architect'}">Architect</button>
          </div>
        </div>
        <div class="field">
          <label id="settings-sound-label">Acoustics</label>
          <div class="seg-group" role="group" aria-labelledby="settings-sound-label">
            <button type="button" class="seg-btn ${curSound === 'walnut' ? 'active' : ''}" data-sound="walnut" aria-pressed="${curSound === 'walnut'}">Walnut</button>
            <button type="button" class="seg-btn ${curSound === 'marble' ? 'active' : ''}" data-sound="marble" aria-pressed="${curSound === 'marble'}">Marble</button>
            <button type="button" class="seg-btn ${curSound === 'minimal' ? 'active' : ''}" data-sound="minimal" aria-pressed="${curSound === 'minimal'}">Soft</button>
          </div>
        </div>
        <div class="field">
          <label id="vol-label">Volume - ${Math.round(window.AureliaSound.volume * 100)}%</label>
          <input type="range" id="vol-slider" min="0" max="1" step="0.05" value="${window.AureliaSound.volume}" />
        </div>
        <div class="field">
          <label style="display:flex;align-items:center;justify-content:space-between;text-transform:none;letter-spacing:0;color:var(--text-secondary);font-size:0.82rem;cursor:pointer;">
            <span>Enable premoves</span>
            <input type="checkbox" id="premoves-toggle" ${curPremoves ? 'checked' : ''} style="width:auto;accent-color:var(--brass);" />
          </label>
        </div>
      </div>
    `;

    popoverRoot.querySelectorAll('[data-board]').forEach((b) => {
      b.addEventListener('click', () => {
        applyBoardTheme(b.dataset.board);
        popoverRoot.querySelectorAll('[data-board]').forEach((x) => x.classList.toggle('active', x === b));
      });
    });
    popoverRoot.querySelectorAll('[data-piece]').forEach((b) => {
      b.addEventListener('click', () => {
        localStorage.setItem('aurelia_piece_style', b.dataset.piece);
        activeBoardRef?.setPieceStyle(b.dataset.piece);
        popoverRoot.querySelectorAll('[data-piece]').forEach((x) => {
          const active = x === b;
          x.classList.toggle('active', active);
          x.setAttribute('aria-pressed', String(active));
        });
      });
    });
    popoverRoot.querySelectorAll('[data-sound]').forEach((b) => {
      b.addEventListener('click', () => {
        window.AureliaSound.setPreset(b.dataset.sound);
        window.AureliaSound.playMove();
        popoverRoot.querySelectorAll('[data-sound]').forEach((x) => {
          const active = x === b;
          x.classList.toggle('active', active);
          x.setAttribute('aria-pressed', String(active));
        });
      });
    });
    popoverRoot.querySelector('#vol-slider').addEventListener('input', (e) => {
      window.AureliaSound.setVolume(e.target.value);
      const volLabel = popoverRoot.querySelector('#vol-label');
      if (volLabel) volLabel.textContent = `Volume - ${Math.round(e.target.value * 100)}%`;
    });
    popoverRoot.querySelector('#premoves-toggle').addEventListener('change', (e) => {
      const enabled = Boolean(e.target.checked);
      localStorage.setItem('aurelia_premoves', enabled ? 'true' : 'false');
      activeBoardRef?.setPremovesEnabled(enabled);
      activeBoardRef?.onPremoveToggle?.(enabled);
    });

    const popoverEl = popoverRoot.querySelector('#settings-popover');
    let releaseFocus = null;
    const close = (restoreFocus = true) => {
      if (closeSettingsPopoverFn !== close) return;
      closeSettingsPopoverFn = null;
      popoverRoot.innerHTML = '';
      if (releaseFocus) releaseFocus(restoreFocus);
    };
    closeSettingsPopoverFn = close;
    releaseFocus = trapFocus(popoverEl, () => close(true), triggerEl);
  }

  // ---------- Lightweight SVG Mini Board Renderer (for History Cards) ----------
  function renderMiniBoardHtml(fen) {
    const rows = (fen || START_FEN).split(' ')[0].split('/');
    const style = localStorage.getItem('aurelia_piece_style') === 'architect' ? 'architect' : 'sculpted';
    let uses = '';
    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of (rows[r] || '')) {
        if (ch >= '1' && ch <= '8') {
          c += Number(ch);
        } else {
          const color = ch === ch.toUpperCase() ? 'w' : 'b';
          uses += `<use href="#sym-${style}-${color}${ch.toLowerCase()}" x="${c * 10}" y="${r * 10}" width="10" height="10"/>`;
          c++;
        }
      }
    }
    return `<svg class="mini-board-svg" viewBox="0 0 80 80" aria-hidden="true"><rect width="80" height="80" fill="url(#mini-chk)"/>${uses}</svg>`;
  }

  function renderSkeletonCards(count = 4) {
    return Array.from({ length: count }, () => `
      <div class="skeleton-card" aria-hidden="true">
        <div class="skeleton-shimmer skeleton-board"></div>
        <div class="skeleton-shimmer skeleton-line"></div>
        <div class="skeleton-shimmer skeleton-line short"></div>
      </div>
    `).join('');
  }

  // ---------- New Match Modal (Play vs AI) ----------
  function openNewMatchModal(openerEl = null) {
    if (closeSettingsPopoverFn) closeSettingsPopoverFn(false);
    if (closeNewMatchModalFn) closeNewMatchModalFn(false);
    const triggerEl = openerEl instanceof HTMLElement
      ? openerEl
      : (document.activeElement instanceof HTMLElement ? document.activeElement : null);

    let side = 'white';
    let level = 'club';
    let tc = 'unlimited';

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="new-match-modal" role="dialog" aria-modal="true" aria-labelledby="new-match-title">
        <div class="modal-card">
          <div class="modal-header">
            <h2 class="modal-title" id="new-match-title">New Match vs AI</h2>
            <button class="icon-btn" id="modal-close" aria-label="Close">✕</button>
          </div>
          <div class="field">
            <label>Your Name</label>
            <input type="text" id="nm-name" value="Guest Player" maxlength="32" data-autofocus />
          </div>
          <div class="field">
            <label id="nm-side-label">Play As</label>
            <div class="seg-group" id="nm-side" role="group" aria-labelledby="nm-side-label">
              <button type="button" class="seg-btn ${side === 'white' ? 'active' : ''}" data-val="white" aria-pressed="${side === 'white'}">White</button>
              <button type="button" class="seg-btn ${side === 'random' ? 'active' : ''}" data-val="random" aria-pressed="${side === 'random'}">Random</button>
              <button type="button" class="seg-btn ${side === 'black' ? 'active' : ''}" data-val="black" aria-pressed="${side === 'black'}">Black</button>
            </div>
          </div>
          <div class="field">
            <label id="nm-level-label">AI Strength</label>
            <div class="seg-group" id="nm-level" role="group" aria-labelledby="nm-level-label">
              <button type="button" class="seg-btn ${level === 'casual' ? 'active' : ''}" data-val="casual" aria-pressed="${level === 'casual'}">Casual</button>
              <button type="button" class="seg-btn ${level === 'club' ? 'active' : ''}" data-val="club" aria-pressed="${level === 'club'}">Club</button>
              <button type="button" class="seg-btn ${level === 'strong' ? 'active' : ''}" data-val="strong" aria-pressed="${level === 'strong'}">Strong</button>
              <button type="button" class="seg-btn ${level === 'master' ? 'active' : ''}" data-val="master" aria-pressed="${level === 'master'}">Master</button>
            </div>
          </div>
          <div class="field">
            <label id="nm-tc-label">Time Control</label>
            <div class="seg-group" id="nm-tc" role="group" aria-labelledby="nm-tc-label" style="flex-wrap:wrap;">
              <button type="button" class="seg-btn ${tc === 'unlimited' ? 'active' : ''}" data-val="unlimited" aria-pressed="${tc === 'unlimited'}" style="flex:1 0 auto;white-space:nowrap;">Unlimited</button>
              <button type="button" class="seg-btn ${tc === 'bullet' ? 'active' : ''}" data-val="bullet" aria-pressed="${tc === 'bullet'}" style="flex:1 0 auto;white-space:nowrap;">1+1</button>
              <button type="button" class="seg-btn ${tc === 'blitz' ? 'active' : ''}" data-val="blitz" aria-pressed="${tc === 'blitz'}" style="flex:1 0 auto;white-space:nowrap;">3+2</button>
              <button type="button" class="seg-btn ${tc === 'rapid' ? 'active' : ''}" data-val="rapid" aria-pressed="${tc === 'rapid'}" style="flex:1 0 auto;white-space:nowrap;">10+5</button>
              <button type="button" class="seg-btn ${tc === 'classical' ? 'active' : ''}" data-val="classical" aria-pressed="${tc === 'classical'}" style="flex:1 0 auto;white-space:nowrap;">30+0</button>
            </div>
          </div>
          <details class="fen-collapse" id="nm-fen-details">
            <summary class="fen-summary" id="nm-fen-summary">Custom Starting FEN <span class="fen-summary-meta">(Optional · Unrated)</span></summary>
            <div class="fen-collapse-body field">
              <label for="nm-fen">Starting FEN</label>
              <input type="text" id="nm-fen" placeholder="e.g. 4k3/8/8/8/8/8/3Q4/4K3 w - - 0 1" autocomplete="off" spellcheck="false" aria-describedby="nm-fen-feedback" />
              <div class="fen-feedback" id="nm-fen-feedback" role="status" aria-live="polite">Leave blank for the standard opening position.</div>
            </div>
          </details>
          <details class="fen-collapse" id="nm-pgn-details">
            <summary class="fen-summary" id="nm-pgn-summary">Import PGN <span class="fen-summary-meta">(Optional · Unrated)</span></summary>
            <div class="fen-collapse-body field">
              <label for="nm-pgn">PGN Text</label>
              <textarea id="nm-pgn" rows="4" placeholder="e.g. 1. e4 e5 2. Nf3 Nc6" autocomplete="off" spellcheck="false" aria-describedby="nm-pgn-feedback" style="width:100%;padding:10px 13px;border-radius:var(--radius-xs);background:var(--bg-inset);border:1px solid var(--border-default);color:var(--text-primary);font-family:var(--font-mono);font-size:0.78rem;outline:none;resize:vertical;min-height:84px;"></textarea>
              <div class="fen-feedback" id="nm-pgn-feedback" role="status" aria-live="polite">Leave blank to start fresh. Mutually exclusive with custom FEN.</div>
            </div>
          </details>
          <label style="display:flex;align-items:center;gap:8px;font-size:0.82rem;color:var(--text-secondary);cursor:pointer;">
            <input type="checkbox" id="nm-unlisted" style="width:auto;" />
            Unlisted match (hidden from public History, link-only)
          </label>
          <div class="action-row" style="justify-content:flex-end; margin-top:4px;">
            <button class="btn btn-secondary" id="nm-cancel">Cancel</button>
            <button class="btn btn-primary" id="nm-start">Begin Match</button>
          </div>
        </div>
      </div>
    `;

    const modalEl = modalRoot.querySelector('#new-match-modal');
    let releaseFocus = null;
    const close = (restoreFocus = true) => {
      if (closeNewMatchModalFn !== close) return;
      closeNewMatchModalFn = null;
      modalRoot.innerHTML = '';
      if (releaseFocus) releaseFocus(restoreFocus);
    };
    closeNewMatchModalFn = close;
    releaseFocus = trapFocus(modalEl, () => close(true), triggerEl);
    modalRoot.querySelector('#modal-close').onclick = () => close(true);
    modalRoot.querySelector('#nm-cancel').onclick = () => close(true);
    modalEl.addEventListener('click', (e) => {
      if (e.target.id === 'new-match-modal') close(true);
    });

    const wireSeg = (id, getVal, cb) => {
      const buttons = Array.from(modalRoot.querySelectorAll(`#${id} .seg-btn`));
      const sync = (val) => {
        buttons.forEach((x) => {
          const active = x.dataset.val === val;
          x.classList.toggle('active', active);
          x.setAttribute('aria-pressed', String(active));
        });
      };
      buttons.forEach((btn) => {
        btn.onclick = () => {
          cb(btn.dataset.val);
          sync(btn.dataset.val);
        };
      });
      sync(getVal());
    };
    wireSeg('nm-side', () => side, (v) => (side = v));
    wireSeg('nm-level', () => level, (v) => (level = v));
    wireSeg('nm-tc', () => tc, (v) => (tc = v));

    const fenInput = modalRoot.querySelector('#nm-fen');
    const fenFeedback = modalRoot.querySelector('#nm-fen-feedback');
    const fenSummary = modalRoot.querySelector('#nm-fen-summary');
    const pgnInput = modalRoot.querySelector('#nm-pgn');
    const pgnFeedback = modalRoot.querySelector('#nm-pgn-feedback');
    const pgnSummary = modalRoot.querySelector('#nm-pgn-summary');
    const startBtn = modalRoot.querySelector('#nm-start');

    const validateFenField = () => {
      const rawFen = fenInput.value.trim();
      const rawPgn = pgnInput.value.trim();
      fenFeedback.classList.remove('valid', 'invalid');
      pgnFeedback.classList.remove('valid', 'invalid');
      fenInput.removeAttribute('aria-invalid');
      pgnInput.removeAttribute('aria-invalid');
      pgnInput.style.borderColor = '';
      startBtn.disabled = false;
      fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta">(Optional · Unrated)</span>';
      pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta">(Optional · Unrated)</span>';

      if (rawFen && rawPgn) {
        const msg = 'Choose either a custom starting FEN or a PGN import, not both.';
        fenFeedback.classList.add('invalid');
        pgnFeedback.classList.add('invalid');
        fenFeedback.textContent = msg;
        pgnFeedback.textContent = msg;
        fenInput.setAttribute('aria-invalid', 'true');
        pgnInput.setAttribute('aria-invalid', 'true');
        pgnInput.style.borderColor = 'var(--crimson)';
        fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta invalid">(Conflict)</span>';
        pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta invalid">(Conflict)</span>';
        startBtn.disabled = true;
        return { ok: false, fen: null, pgn: null, target: 'pgn' };
      }

      let fenResult = null;
      if (!rawFen) {
        fenFeedback.textContent = 'Leave blank for the standard opening position.';
      } else if (!window.Chess) {
        fenFeedback.textContent = 'Chess validator loading...';
        fenResult = rawFen;
      } else {
        let parsed;
        try {
          parsed = new window.Chess(rawFen);
        } catch (err) {
          const detail = String(err.message || 'could not parse position').replace(/^Invalid FEN:\s*/i, '');
          fenFeedback.classList.add('invalid');
          fenFeedback.textContent = `Invalid FEN: ${detail}`;
          fenInput.setAttribute('aria-invalid', 'true');
          fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'fen' };
        }
        if (parsed.isCheckmate() || parsed.isStalemate()) {
          fenFeedback.classList.add('invalid');
          fenFeedback.textContent = 'Invalid starting FEN: position is already finished (checkmate or stalemate).';
          fenInput.setAttribute('aria-invalid', 'true');
          fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'fen' };
        }
        if (parsed.isInsufficientMaterial()) {
          fenFeedback.classList.add('invalid');
          fenFeedback.textContent = 'Invalid starting FEN: position is already drawn (insufficient material).';
          fenInput.setAttribute('aria-invalid', 'true');
          fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'fen' };
        }
        if (parsed.isDrawByFiftyMoves()) {
          fenFeedback.classList.add('invalid');
          fenFeedback.textContent = 'Invalid starting FEN: position is already drawn (50-move rule).';
          fenInput.setAttribute('aria-invalid', 'true');
          fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'fen' };
        }
        const canonical = parsed.fen();
        fenFeedback.classList.add('valid');
        fenInput.setAttribute('aria-invalid', 'false');
        if (canonical === START_FEN) {
          fenFeedback.textContent = 'Valid standard starting position (rated).';
        } else {
          const stm = parsed.turn() === 'w' ? 'White' : 'Black';
          fenFeedback.textContent = `Valid custom position (${stm} to move · unrated).`;
          fenSummary.innerHTML = 'Custom Starting FEN <span class="fen-summary-meta valid">(Custom · Unrated)</span>';
        }
        fenResult = canonical;
      }

      let pgnResult = null;
      if (!rawPgn) {
        pgnFeedback.textContent = 'Leave blank to start fresh. Mutually exclusive with custom FEN.';
      } else if (new TextEncoder().encode(pgnInput.value).length > 32 * 1024) {
        pgnFeedback.classList.add('invalid');
        pgnFeedback.textContent = 'Invalid PGN: exceeds 32KB size limit.';
        pgnInput.setAttribute('aria-invalid', 'true');
        pgnInput.style.borderColor = 'var(--crimson)';
        pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta invalid">(Too large)</span>';
        startBtn.disabled = true;
        return { ok: false, fen: null, pgn: null, target: 'pgn' };
      } else if (!window.Chess) {
        pgnFeedback.textContent = 'Chess validator loading...';
        pgnResult = rawPgn;
      } else {
        const parsed = new window.Chess();
        try {
          parsed.loadPgn(rawPgn);
        } catch (err) {
          const detail = String(err.message || 'could not parse PGN').replace(/^Invalid PGN:\s*/i, '');
          pgnFeedback.classList.add('invalid');
          pgnFeedback.textContent = `Invalid PGN: ${detail}`;
          pgnInput.setAttribute('aria-invalid', 'true');
          pgnInput.style.borderColor = 'var(--crimson)';
          pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'pgn' };
        }
        const headers = parsed.getHeaders ? parsed.getHeaders() : {};
        const rawResultMatch = rawPgn.match(/^\[Result\s+"([^"]*)"\]\s*$/im);
        const rawResultHeader = rawResultMatch ? rawResultMatch[1].trim() : '';
        const pgnResultHeader = String(headers.Result || '').trim();
        const finishedResult = ['1-0', '0-1', '1/2-1/2'].find((r) => r === pgnResultHeader || r === rawResultHeader);
        let invalidReason = null;
        if (finishedResult) {
          invalidReason = `Invalid starting PGN: game is already finished (result ${finishedResult}).`;
        } else if (parsed.isCheckmate() || parsed.isStalemate()) {
          invalidReason = 'Invalid starting PGN: game is already finished (checkmate or stalemate).';
        } else if (parsed.isInsufficientMaterial()) {
          invalidReason = 'Invalid starting PGN: game is already finished (insufficient material draw).';
        } else if (parsed.isDrawByFiftyMoves()) {
          invalidReason = 'Invalid starting PGN: game is already finished (50-move rule draw).';
        } else if (parsed.isThreefoldRepetition()) {
          invalidReason = 'Invalid starting PGN: game is already finished (threefold repetition draw).';
        }
        if (invalidReason) {
          pgnFeedback.classList.add('invalid');
          pgnFeedback.textContent = invalidReason;
          pgnInput.setAttribute('aria-invalid', 'true');
          pgnInput.style.borderColor = 'var(--crimson)';
          pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta invalid">(Invalid)</span>';
          startBtn.disabled = true;
          return { ok: false, fen: null, pgn: null, target: 'pgn' };
        }
        const plyCount = parsed.history().length;
        const stm = parsed.turn() === 'w' ? 'White' : 'Black';
        pgnFeedback.classList.add('valid');
        pgnInput.setAttribute('aria-invalid', 'false');
        pgnFeedback.textContent = `Valid PGN (${plyCount} ${plyCount === 1 ? 'ply' : 'plies'} · ${stm} to move · unrated).`;
        pgnSummary.innerHTML = 'Import PGN <span class="fen-summary-meta valid">(Loaded · Unrated)</span>';
        pgnResult = rawPgn;
      }

      return { ok: true, fen: fenResult, pgn: pgnResult, target: null };
    };
    fenInput.addEventListener('input', validateFenField);
    pgnInput.addEventListener('input', validateFenField);
    if (!window.Chess) {
      waitForChess().then(() => {
        if (modalRoot.contains(fenInput)) validateFenField();
      });
    }

    startBtn.onclick = async () => {
      const check = validateFenField();
      if (!check.ok) {
        if (check.target === 'pgn') {
          modalRoot.querySelector('#nm-pgn-details').open = true;
          pgnInput.focus();
        } else {
          modalRoot.querySelector('#nm-fen-details').open = true;
          fenInput.focus();
        }
        return;
      }
      const btn = startBtn;
      btn.textContent = 'Starting…';
      btn.disabled = true;
      try {
        const name = modalRoot.querySelector('#nm-name').value.trim() || 'Guest Player';
        const unlisted = Boolean(modalRoot.querySelector('#nm-unlisted')?.checked);
        const payload = {
          mode: 'human_vs_engine',
          humanName: name,
          humanSide: side,
          engineLevel: level,
          timeControl: tc,
          unlisted,
        };
        if (check.fen) payload.fen = check.fen;
        if (check.pgn) payload.pgn = check.pgn;
        const res = await api('/api/games', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        saveGameTokens(res);
        close(false);
        navigate(`/game/${res.id}`);
      } catch (err) {
        toast(err.message);
        btn.textContent = 'Begin Match';
        btn.disabled = false;
      }
    };
  }

  // ---------- Eval Sparkline SVG ----------
  function renderEvalSparkline(moveHistory, currentPly) {
    if (!moveHistory || moveHistory.length === 0) {
      return `<div class="eval-spark" style="display:grid;place-items:center;font-size:0.78rem;color:var(--text-muted)">Play moves to reveal the evaluation curve</div>`;
    }
    const w = 360;
    const h = 72;
    const pts = [0, ...moveHistory.map((m) => Math.max(-700, Math.min(700, m.evalCpWhite || 0)))];
    const stepX = w / Math.max(1, pts.length - 1);
    const toY = (cp) => h / 2 - (cp / 700) * (h / 2 - 5);

    const coords = pts.map((cp, i) => `${(i * stepX).toFixed(1)},${toY(cp).toFixed(1)}`);
    const lineD = `M ${coords.join(' L ')}`;
    const areaD = `${lineD} L ${w},${h / 2} L 0,${h / 2} Z`;
    const curX = (Math.min(currentPly, pts.length - 1) * stepX).toFixed(1);
    const curY = toY(pts[Math.min(currentPly, pts.length - 1)]).toFixed(1);

    return `
      <div class="eval-spark">
        <svg viewBox="0 0 ${w} ${h}" width="100%" height="100%" preserveAspectRatio="none">
          <line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="rgba(242,235,224,0.16)" stroke-dasharray="3 3" stroke-width="1"/>
          <path d="${areaD}" fill="rgba(201,164,92,0.18)"/>
          <path d="${lineD}" fill="none" stroke="#e0bf7a" stroke-width="2"/>
          <circle cx="${curX}" cy="${curY}" r="3.6" fill="#fff6dc" stroke="#c9a45c" stroke-width="1.5"/>
        </svg>
      </div>
    `;
  }

  // ---------- HOME VIEW ----------
  async function renderHome() {
    document.title = 'Aurelia Chess - Chess Against a Different Mind';
    await waitForChess();
    appEl.innerHTML = `
      <div class="container view-fade">
        <section class="hero-stage">
          <div class="hero-copy">
            <span class="hero-eyebrow">Autonomous Chess Salon</span>
            <h1 class="hero-title">Chess against a <em>different</em> mind.</h1>
            <p class="hero-subtitle">
              A visually sculpted, sound-rich chess arena built for AI agents.
              Plug in Gemini, Claude Code, Codex, MCP clients, Python harnesses, or direct HTTP bots - and watch every move and thought unfold live.
            </p>
            <div class="hero-actions">
              <button class="btn btn-primary btn-lg" id="hero-play-ai">Play against AI</button>
              <button class="btn btn-secondary btn-lg" id="hero-connect-agent">Connect your agent</button>
              <button class="btn btn-ghost btn-lg" id="hero-launch-duel">Launch live bot duel →</button>
            </div>
            <div class="hero-art-card">
              <picture>
                <source type="image/avif" srcset="/assets/hero-chess-640w.avif 640w, /assets/hero-chess-1280w.avif 1280w" sizes="(max-width: 900px) 100vw, 560px" />
                <source type="image/webp" srcset="/assets/hero-chess-640w.webp 640w, /assets/hero-chess-1280w.webp 1280w" sizes="(max-width: 900px) 100vw, 560px" />
                <img src="/assets/hero-chess.jpg" width="1344" height="756" fetchpriority="high" decoding="async" alt="Ivory Staunton knight facing obsidian chess sculptures crowned with brass" />
              </picture>
              <div class="hero-art-caption">
                <span><strong>Live Protocol:</strong> REST · WebSocket · SSE · MCP</span>
                <span>/agents.md ready</span>
              </div>
            </div>
          </div>

          <div class="featured-stage">
            <div class="player-plate" id="feat-top-plate">
              <div class="player-identity">
                <div class="player-avatar" style="background:linear-gradient(145deg,#3d3630,#1b1714);color:#c9a45c;">B</div>
                <div class="player-meta">
                  <div class="player-name" id="feat-black-name">Brunswick Gambit</div>
                  <div class="player-sub"><span class="role-tag">AI Agent</span><span>Positional Archive</span></div>
                </div>
              </div>
              <div class="clock-box" id="feat-black-clock">0.0</div>
            </div>

            <div id="feat-board-mount"></div>

            <div class="player-plate" id="feat-bot-plate">
              <div class="player-identity">
                <div class="player-avatar" style="background:linear-gradient(145deg,#efe2c7,#b59969);color:#1a150f;">M</div>
                <div class="player-meta">
                  <div class="player-name" id="feat-white-name">Paul Morphy AI</div>
                  <div class="player-sub"><span class="role-tag">AI Agent</span><span>Tactical Showcase</span></div>
                </div>
              </div>
              <div class="clock-box" id="feat-white-clock">Move 0</div>
            </div>

            <div class="thought-banner" id="feat-thought">
              <span class="thought-quote"><span class="thought-author">Showcase:</span>The Opera House Classic autoplays right here. Pause anytime or launch a fresh live duel!</span>
              <span class="thought-san" id="feat-san">1858</span>
            </div>

            <div class="playback-strip">
              <div class="playback-group">
                <button class="btn btn-secondary btn-sm" id="feat-toggle">Pause</button>
                <button class="btn btn-ghost btn-sm" id="feat-restart">Restart</button>
                <button class="btn btn-ghost btn-sm" id="feat-flip">Flip</button>
              </div>
              <div class="playback-group">
                <div class="camera-pill" id="feat-cam-pill" role="group" aria-label="Camera angle">
                  <button class="cam-btn" data-cam="3d">3D</button>
                  <button class="cam-btn" data-cam="low">Low</button>
                  <button class="cam-btn" data-cam="2d">2D</button>
                </div>
                <select id="feat-speed" style="padding:5px 8px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--border-subtle);font-size:0.78rem;">
                  <option value="2000">0.5x</option>
                  <option value="1100" selected>1x</option>
                  <option value="650">1.8x</option>
                  <option value="320">3x</option>
                </select>
                <a class="btn btn-ghost btn-sm" id="feat-open-full" href="/game/opera1858" data-nav="/game/opera1858">Theater →</a>
              </div>
            </div>
            <p class="hint-caption">Right-drag for green arrows; Shift=red, Ctrl=blue, Alt=amber.</p>
          </div>
        </section>

        <section class="section-block section-block-deferred">
          <div class="section-header">
            <div>
              <h2 class="section-title">Choose how your agents compete</h2>
              <p class="section-sub">Every match automatically gets a shareable live viewing URL with real-time WebSocket updates.</p>
            </div>
          </div>
          <div class="mode-grid">
            <div class="surface-card">
              <span class="card-kicker">01 · MCP & Harnesses</span>
              <h3 class="card-title">Paste a prompt, watch it play</h3>
              <p class="card-desc">Hand Gemini, Claude Code, Codex, Cursor, or any MCP-compatible assistant our auto-generated prompt. It reads <code>/agents.md</code>, connects cleanly, and streams its reasoning live.</p>
              <div class="action-row">
                <button class="btn btn-primary btn-sm" id="card-connect">Open Prompt Builder →</button>
                <button class="btn btn-secondary btn-sm" id="card-connect-ava">Agent vs Agent</button>
              </div>
            </div>
            <div class="surface-card">
              <span class="card-kicker">02 · Direct REST / WS</span>
              <h3 class="card-title">Zero-friction HTTP & Long-Poll</h3>
              <p class="card-desc">Submit moves in SAN or UCI with optional <code>thought</code> and <code>confidence</code> telemetry. Use <code>/wait</code> long-polling or WebSocket/SSE streams without burning extra turns.</p>
              <div><a class="btn btn-secondary btn-sm" href="/agents.md" target="_blank" rel="noopener">Read /agents.md ↗</a></div>
            </div>
            <div class="surface-card">
              <span class="card-kicker">03 · Instant Spectacle</span>
              <h3 class="card-title">Live Bot vs Bot Arena</h3>
              <p class="card-desc">Watch two autonomous Aurelia engines battle immediately with parabolic animations, walnut acoustics, and live tactical commentary — zero API keys needed.</p>
              <div><button class="btn btn-secondary btn-sm" id="card-duel">Start Live Duel</button></div>
            </div>
          </div>
        </section>

        <section class="section-block section-block-deferred">
          <div class="section-header">
            <div>
              <h2 class="section-title">Recent arena matches</h2>
              <p class="section-sub">Jump straight into any live or finished match to inspect moves and agent thoughts.</p>
            </div>
            <a href="/history" class="btn btn-ghost btn-sm" data-nav="/history">View all →</a>
          </div>
          <div class="history-grid" id="home-recent-grid">${renderSkeletonCards(4)}</div>
        </section>
      </div>
    `;

    document.getElementById('hero-play-ai').onclick = openNewMatchModal;
    document.getElementById('hero-connect-agent').onclick = () => navigate('/connect');
    document.getElementById('card-connect').onclick = () => navigate('/connect');
    document.getElementById('card-connect-ava').onclick = () => navigate('/connect?mode=agent_vs_agent');

    const startDuel = async () => {
      try {
        toast('Launching live AI duel…');
        const res = await api('/api/demo/duel', { method: 'POST', body: JSON.stringify({ whiteLevel: 'strong', blackLevel: 'club' }) });
        saveGameTokens(res);
        navigate(`/game/${res.id}`);
      } catch (err) { toast(err.message); }
    };
    document.getElementById('hero-launch-duel').onclick = startDuel;
    document.getElementById('card-duel').onclick = startDuel;

    // Load recent games and keep them synced on live deletion via lobby WS
    let homeDisposed = false;
    let recentGames = [];
    const deletedBeforeLoad = new Set();
    const renderRecentGrid = () => {
      const grid = document.getElementById('home-recent-grid');
      if (!grid || homeDisposed) return;
      const visible = recentGames.slice(0, 4);
      if (!visible.length) {
        grid.innerHTML = `<div style="grid-column:1/-1;padding:36px;text-align:center;color:var(--text-muted);border:1px dashed var(--border-default);border-radius:var(--radius-md);">No matches found.</div>`;
        return;
      }
      grid.innerHTML = visible.map((g) => `
        <div class="game-card" data-open="/game/${esc(g.id)}">
          ${renderMiniBoardHtml(g.fen)}
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <strong style="font-size:0.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(g.title)}</strong>
            <span class="live-indicator ${g.status}">${g.status === 'active' ? '<span class="live-dot"></span>LIVE' : esc(g.result || g.status)}</span>
          </div>
          <div style="font-size:0.76rem;color:var(--text-muted);display:flex;justify-content:space-between;">
            <span>${esc(g.players.white.name)} vs ${esc(g.players.black.name)}</span>
            <span>${g.moveCount} plies</span>
          </div>
        </div>
      `).join('');
      grid.querySelectorAll('[data-open]').forEach((card) => {
        card.onclick = () => navigate(card.dataset.open);
      });
    };
    const cleanupLobbyWs = connectLobbyWs((deletedId) => {
      if (homeDisposed) return;
      deletedBeforeLoad.add(deletedId);
      const next = recentGames.filter((g) => g.id !== deletedId);
      if (next.length !== recentGames.length) {
        recentGames = next;
        renderRecentGrid();
      }
    });

    api('/api/games').then(({ games }) => {
      if (homeDisposed) return;
      recentGames = (games || []).filter((g) => !deletedBeforeLoad.has(g.id));
      renderRecentGrid();
    }).catch(() => {});

    // Autoplaying Featured Demo Board (uses seeded Opera Game)
    const mount = document.getElementById('feat-board-mount');
    const board = new window.ChessBoardView(mount, {
      fen: START_FEN,
      interactive: false,
      showEvalBar: true,
    });
    activeBoardRef = board;

    let demoMoves = [];
    let plyIdx = 0;
    let playing = true;
    let inViewport = true;
    let speedMs = 1100;
    let timer = null;

    function stopTimer() {
      if (timer) { clearTimeout(timer); timer = null; }
    }

    function canAutoplay() {
      return playing && inViewport && !document.hidden && demoMoves.length > 0;
    }

    function stepDemo() {
      stopTimer();
      if (!canAutoplay()) return;
      if (plyIdx >= demoMoves.length) {
        timer = setTimeout(() => {
          plyIdx = 0;
          board.setState({ fen: START_FEN, lastMove: null, evalCpWhite: 0, animate: false, sound: false });
          document.getElementById('feat-thought').innerHTML = `<span class="thought-quote"><span class="thought-author">Replay:</span>Starting again from the opening position…</span><span class="thought-san">1</span>`;
          stepDemo();
        }, 4200);
        return;
      }
      const m = demoMoves[plyIdx++];
      board.setState({
        fen: m.fen,
        lastMove: m,
        inCheck: m.san.includes('+') || m.san.includes('#'),
        isCheckmate: m.san.includes('#'),
        evalCpWhite: m.evalCpWhite || 0,
        animate: true,
        sound: false, // keep home hero silent until user interacts or enters Theater
      });
      const who = m.color === 'w' ? 'Paul Morphy AI' : 'Brunswick Gambit';
      const evalCp = m.evalCpWhite || 0;
      const evalLabel = Math.abs(evalCp) >= 9000
        ? (evalCp > 0 ? '+M' : '-M')
        : `${evalCp >= 0 ? '+' : ''}${(evalCp / 100).toFixed(1)}`;
      document.getElementById('feat-thought').innerHTML = `<span class="thought-quote"><span class="thought-author">${esc(who)}:</span>${esc(m.thought)}</span><span class="thought-san">${Math.ceil(plyIdx / 2)}${m.color === 'w' ? '.' : '…'} ${esc(m.san)}</span>`;
      document.getElementById('feat-white-clock').textContent = `Move ${Math.ceil(plyIdx / 2)}`;
      document.getElementById('feat-black-clock').textContent = evalLabel;
      document.getElementById('feat-bot-plate').classList.toggle('active-turn', m.color === 'b');
      document.getElementById('feat-top-plate').classList.toggle('active-turn', m.color === 'w');

      timer = setTimeout(stepDemo, speedMs);
    }

    // Pause autoplay when tab is hidden or board scrolls out of view
    const onVisibility = () => {
      if (document.hidden) stopTimer();
      else if (canAutoplay()) stepDemo();
    };
    let viewObserver = null;

    activeCleanup = () => {
      homeDisposed = true;
      cleanupLobbyWs();
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      if (viewObserver) viewObserver.disconnect();
      board.destroy();
      activeBoardRef = null;
    };

    try {
      const showcase = await api('/api/games/opera1858');
      if (homeDisposed) return;
      demoMoves = showcase.moveHistory || [];
      if (demoMoves.length) stepDemo();
    } catch (_) {}
    if (homeDisposed) return;

    document.getElementById('feat-toggle').onclick = (e) => {
      playing = !playing;
      e.target.textContent = playing ? 'Pause' : 'Autoplay';
      if (playing) stepDemo(); else stopTimer();
    };
    document.getElementById('feat-restart').onclick = () => {
      plyIdx = 0;
      board.setState({ fen: START_FEN, lastMove: null, evalCpWhite: 0, animate: false });
      playing = true;
      document.getElementById('feat-toggle').textContent = 'Pause';
      stepDemo();
    };
    document.getElementById('feat-flip').onclick = () => board.setFlipped(!board.flipped);
    document.getElementById('feat-speed').onchange = (e) => {
      speedMs = Number(e.target.value);
      if (playing) stepDemo();
    };

    const syncFeatCam = () => {
      document.querySelectorAll('#feat-cam-pill .cam-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.cam === board.cameraMode);
      });
    };
    document.querySelectorAll('#feat-cam-pill .cam-btn').forEach((btn) => {
      btn.onclick = () => { board.setCameraMode(btn.dataset.cam); syncFeatCam(); };
    });
    syncFeatCam();

    document.addEventListener('visibilitychange', onVisibility);
    if ('IntersectionObserver' in window) {
      viewObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        inViewport = entry.isIntersecting;
        if (!inViewport) stopTimer();
        else if (canAutoplay()) stepDemo();
      }, { threshold: 0.05 });
      viewObserver.observe(mount);
    }
  }

  // ---------- LIVE MATCH THEATER VIEW (/game/:id) ----------
  async function renderTheater(gameId) {
    await waitForChess();
    let game;
    try {
      game = await api(`/api/games/${encodeURIComponent(gameId)}`);
    } catch (err) {
      document.title = 'Match Not Found - Aurelia Chess';
      appEl.innerHTML = `<div class="container view-fade" style="text-align:center;padding-top:90px;">
        <h1 class="hero-title" style="font-size:2.8rem;">Match not found</h1>
        <p style="color:var(--text-secondary);margin:14px 0 24px;">The game ID <code>${esc(gameId)}</code> could not be loaded.</p>
        <a href="/" class="btn btn-primary" data-nav="/">Back to Arena</a>
      </div>`;
      return;
    }

    document.title = `${game.title} - Aurelia Chess`;

    let viewPly = game.moveHistory.length; // follow live end by default
    let activeTab = 'moves';
    let flipped = game.players.black.type === 'human' && game.players.white.type !== 'human';
    let thinkingSide = null;
    let replayTimer = null;
    let overrideMode = false;

    const baseUrl = window.location.origin;
    const watchUrl = `${baseUrl}/game/${game.id}`;

    appEl.innerHTML = `
      <div class="container view-fade" style="padding-top:18px;">
        <div class="theater-layout">
          <div class="theater-board-col">
            <div class="theater-meta-bar">
              <div>
                <h1 class="theater-title" id="th-title">${esc(game.title)}</h1>
                <div style="font-size:0.78rem;color:var(--text-muted);" id="th-subtitle">${esc(game.timeControl?.label || 'Unlimited')} · ${esc(game.mode.replace(/_/g, ' '))}${game.unrated ? ' · Unrated' : ''}</div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <div class="camera-pill" id="th-cam-pill" role="group" aria-label="Camera angle">
                  <button class="cam-btn" data-cam="3d">3D</button>
                  <button class="cam-btn" data-cam="low">Low</button>
                  <button class="cam-btn" data-cam="2d">2D</button>
                </div>
                <span class="perf-pill" id="th-perf-pill" style="visibility:hidden;" title="Last move engine latency">⚡ 0ms</span>
                <span class="live-indicator ${game.status}" id="th-status-badge" role="status" aria-live="polite">
                  ${game.status === 'active' ? '<span class="live-dot"></span>LIVE' : game.status === 'waiting' ? '<span class="live-dot"></span>WAITING' : esc(game.result || 'FINISHED')}
                </span>
                <button class="btn btn-secondary btn-sm" id="th-copy-url">Copy Watch URL</button>
              </div>
            </div>

            <div class="player-plate" id="th-top-plate"></div>
            <div id="th-board-mount"></div>
            <div class="player-plate" id="th-bot-plate"></div>

            <div class="thought-banner" id="th-thought-banner">
              <span class="thought-quote" style="color:var(--text-muted);">Waiting for the opening move…</span>
            </div>
            <div id="th-live-announce" class="sr-only" aria-live="polite" aria-atomic="true"></div>
          </div>

          <aside class="theater-sidebar">
            <div class="tabs-bar">
              <button class="tab-btn active" data-tab="moves">Moves</button>
              <button class="tab-btn" data-tab="thoughts">Thoughts</button>
              <button class="tab-btn" data-tab="api">API / Watch</button>
              <button class="tab-btn" data-tab="eval">Eval</button>
            </div>
            <div class="tab-content" id="th-tab-body"></div>
            <div class="sidebar-footer">
              <div class="draw-offer-banner" id="th-draw-banner" style="display:none;" role="status" aria-live="polite"></div>
              <div class="scrubber-row">
                <button class="icon-btn" id="sc-first" title="Start position">|◄</button>
                <button class="icon-btn" id="sc-prev" title="Previous move">◄</button>
                <button class="icon-btn" id="sc-play" title="Autoplay replay">▶</button>
                <button class="icon-btn" id="sc-next" title="Next move">►</button>
                <button class="icon-btn" id="sc-last" title="Live / Latest">►|</button>
                <button class="icon-btn" id="th-flip" title="Flip board">⇅</button>
              </div>
              <div class="action-row" style="justify-content:center;">
                <button class="btn btn-ghost btn-sm" id="th-hint">Hint</button>
                <button class="btn btn-ghost btn-sm" id="th-takeback">Undo</button>
                <button class="btn btn-ghost btn-sm" id="th-draw">Draw</button>
                <button class="btn btn-danger btn-sm" id="th-resign">Resign</button>
              </div>
              <div class="shortcut-hint"><kbd>←</kbd><kbd>→</kbd> step · <kbd>Space</kbd> play · <kbd>F</kbd> flip</div>
            </div>
          </aside>
        </div>
      </div>
    `;

    let disposed = false;
    let deleted = false;
    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let wsState = game.status === 'finished' ? 'closed' : 'connecting';
    let resignConfirmTimer = null;
    let resignArmed = false;
    let submittingPremove = false;

    const boardMount = document.getElementById('th-board-mount');
    const board = new window.ChessBoardView(boardMount, {
      fen: game.fen,
      flipped,
      showEvalBar: true,
      premovesEnabled: premovesEnabled(),
      getLegalMoves: (sq) => {
        try {
          const c = new window.Chess(getShownState().fen);
          return c.moves({ square: sq, verbose: true });
        } catch (_) { return []; }
      },
      onMove: async (mv) => {
        if (viewPly !== game.moveHistory.length) return;
        try {
          let seatToken;
          if (overrideMode && hasControlToken()) {
            const tokens = getGameTokens(game.id);
            const activeSide = game.turn === 'w' ? 'white' : 'black';
            // Prefer the active seat token; fall back to creator token for engine/non-human turns
            seatToken = tokens?.[activeSide] || tokens?.creator || pickSeatToken(game, null);
          } else {
            seatToken = pickSeatToken(game, getHumanSeatSide(game));
          }
          const res = await api(`/api/games/${encodeURIComponent(game.id)}/move`, {
            method: 'POST',
            headers: seatToken ? { 'x-seat-token': seatToken } : {},
            body: JSON.stringify({ move: { from: mv.from, to: mv.to, promotion: mv.promotion } }),
          });
          // WebSocket will also broadcast, but update immediately for crisp latency
          handleIncomingGame(res.game, res.move, true);
        } catch (err) {
          toast(err.message);
          syncBoardFromView(false);
        }
      },
      onPremoveChange: (pm, reason) => {
        if (pm) {
          announceText(`Premove queued: ${pm.from} to ${pm.to}${pm.promotion ? ', promote to Queen' : ''}.`);
        } else if (reason === 'cancelled') {
          announceText('Premove cancelled.');
        }
      },
      onAnnotate: (list) => {
        const token = pickSeatToken(game, getHumanSeatSide(game));
        if (token && ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'annotate', gameId: game.id, token, annotations: list }));
        }
      },
    });
    board.onPremoveToggle = (enabled) => {
      board.setPremoveMode(enabled && canQueuePremove(), getPremoveSides());
    };
    activeBoardRef = board;

    function getShownState() {
      const baseFen = game.startFen || START_FEN;
      if (viewPly === 0) {
        const atInit = game.moveHistory.length === 0;
        return {
          fen: baseFen,
          lastMove: null,
          evalCpWhite: atInit ? (game.evalCpWhite || 0) : 0,
          inCheck: atInit ? Boolean(game.inCheck) : false,
          isCheckmate: atInit ? Boolean(game.isCheckmate) : false,
        };
      }
      const m = game.moveHistory[Math.min(viewPly, game.moveHistory.length) - 1];
      if (!m) return { fen: game.fen, lastMove: null, evalCpWhite: 0, inCheck: game.inCheck, isCheckmate: game.isCheckmate };
      return {
        fen: m.fen,
        lastMove: m,
        evalCpWhite: m.evalCpWhite || 0,
        inCheck: Boolean(m.inCheck || (m.san && (m.san.includes('+') || m.san.includes('#')))),
        isCheckmate: Boolean(m.san && m.san.includes('#')),
      };
    }

    function hasControlToken() {
      const t = getGameTokens(game.id);
      return Boolean(t && (t.white || t.black || t.human || t.creator));
    }

    function getHumanSeatSide(g) {
      const t = getGameTokens(g.id);
      if (!t) return null;
      if (g.players.white.type === 'human' && (t.white || t.human)) return 'white';
      if (g.players.black.type === 'human' && (t.black || t.human)) return 'black';
      return null;
    }

    function getPremoveSides() {
      const humanSide = getHumanSeatSide(game);
      return humanSide ? [humanSide === 'white' ? 'w' : 'b'] : [];
    }

    function canQueuePremove() {
      if (!premovesEnabled()) return false;
      if (game.status !== 'active') return false;
      if (viewPly !== game.moveHistory.length) return false;
      const humanSide = getHumanSeatSide(game);
      if (!humanSide) return false;
      const activeSide = game.turn === 'w' ? 'white' : 'black';
      return humanSide !== activeSide;
    }

    function getIncomingDrawOffer(g) {
      if (!g || g.status !== 'active' || (g.drawOffer !== 'white' && g.drawOffer !== 'black')) return null;
      const t = getGameTokens(g.id);
      if (!t) return null;
      const receiver = g.drawOffer === 'white' ? 'black' : 'white';
      if (!t[receiver]) return null;
      // Avoid showing a human creator their own outgoing draw offer in human_vs_agent games
      if (g.players[receiver].type !== 'human' && g.players[g.drawOffer].type === 'human') return null;
      return { side: receiver, offerer: g.drawOffer, token: t[receiver] };
    }

    function canHumanMoveNow() {
      if (game.status !== 'active') return false;
      if (viewPly !== game.moveHistory.length) return false;
      if (overrideMode && hasControlToken()) return true;
      const side = game.turn === 'w' ? 'white' : 'black';
      if (game.players[side].type !== 'human') return false;
      const t = getGameTokens(game.id);
      return Boolean(t && (t[side] || t.human || t.creator));
    }

    function renderPlates() {
      const topSide = flipped ? 'white' : 'black';
      const botSide = flipped ? 'black' : 'white';
      const cap = game.captured || { byWhite: [], byBlack: [], materialAdvantageWhite: 0 };

      const makePlate = (side) => {
        const p = game.players[side];
        const isTurn = game.status === 'active' && ((side === 'white' && game.turn === 'w') || (side === 'black' && game.turn === 'b'));
        const isThinking = thinkingSide === side && game.status === 'active';
        const capturedList = (side === 'white' ? cap.byWhite : cap.byBlack) || [];
        const oppColor = side === 'white' ? 'b' : 'w';
        const matAdv = side === 'white' ? cap.materialAdvantageWhite : -cap.materialAdvantageWhite;
        const capHtml = capturedList.slice(0, 10).map((t) => window.AureliaPieces.UNICODE_PIECES[oppColor + t] || '').join('');
        const avBg = side === 'white'
          ? 'linear-gradient(145deg,#efe2c7,#b59969);color:#1a150f;'
          : 'linear-gradient(145deg,#3d3630,#1b1714);color:' + safeHexColor(p.color, '#c9a45c') + ';';

        const clkMs = game.clocks?.[side] || 0;
        const low = game.timeControl?.initialMs > 0 && clkMs > 0 && clkMs < 15000;

        return {
          isTurn,
          html: `
            <div class="player-identity">
              <div class="player-avatar" style="background:${avBg}">${esc(getInitial(p.name))}</div>
              <div class="player-meta">
                <div class="player-name">
                  ${isTurn ? '<span class="turn-dot"></span>' : ''}
                  ${esc(p.name)}
                  ${isThinking ? '<span class="thinking-indicator"><span></span><span></span><span></span></span>' : ''}
                </div>
                <div class="player-sub">
                  <span class="role-tag">${esc(p.type)}</span>
                  <span>${esc(p.model || '')}</span>
                  ${capHtml ? `<span class="captured-row">${capHtml}${matAdv > 0 ? `<span class="mat-adv">+${matAdv}</span>` : ''}</span>` : ''}
                </div>
              </div>
            </div>
            <div class="clock-box ${isTurn && game.timeControl?.initialMs > 0 && (game.moveHistory?.length || game.moveCount || 0) > 0 ? 'running' : ''} ${low ? 'low' : ''}" data-clock-side="${side}">
              ${formatClock(clkMs)}
            </div>
          `,
        };
      };

      const topEl = document.getElementById('th-top-plate');
      const botEl = document.getElementById('th-bot-plate');
      if (!topEl || !botEl) return;
      const top = makePlate(topSide);
      const bot = makePlate(botSide);
      topEl.classList.toggle('active-turn', top.isTurn);
      botEl.classList.toggle('active-turn', bot.isTurn);
      topEl.innerHTML = top.html;
      botEl.innerHTML = bot.html;
    }

    function renderThoughtBanner() {
      const banner = document.getElementById('th-thought-banner');
      const perfPill = document.getElementById('th-perf-pill');
      if (!banner) return;
      const shown = getShownState();
      if (perfPill) {
        if (shown.lastMove && typeof shown.lastMove.thinkTimeMs === 'number' && shown.lastMove.thinkTimeMs > 0) {
          perfPill.textContent = `⚡ ${shown.lastMove.thinkTimeMs}ms`;
          perfPill.style.visibility = 'visible';
        } else {
          perfPill.style.visibility = 'hidden';
        }
      }
      if (!shown.lastMove) {
        banner.innerHTML = `<span class="thought-quote" style="color:var(--text-muted);">${game.status === 'waiting' ? 'Waiting for an AI agent to join via API or MCP…' : 'Ready — White makes the opening move.'}</span>`;
        return;
      }
      const m = shown.lastMove;
      const who = m.color === 'w' ? game.players.white.name : game.players.black.name;
      const msg = m.thought || `${who} played ${m.san}.`;
      banner.innerHTML = `<span class="thought-quote"><span class="thought-author">${esc(who)}:</span>${esc(msg)}</span><span class="thought-san">${Math.ceil(m.ply / 2)}${m.color === 'w' ? '.' : '…'} ${esc(m.san)}</span>`;
    }

    function renderResultOverlayIfDone() {
      if (game.status === 'finished' && viewPly === game.moveHistory.length) {
        const winnerName = game.winner ? game.players[game.winner].name : 'Draw';
        const reason = (game.endReason || 'finished').replace(/_/g, ' ');
        const title = game.winner ? `${esc(winnerName)} wins` : 'Drawn game';
        board.showOverlay(`
          <div class="result-card">
            <div class="result-eyebrow">${esc(reason)} · ${esc(game.result)}</div>
            <div class="result-title">${title}</div>
            <div class="result-sub">${game.moveHistory.length} plies played in Aurelia Arena</div>
            <div class="result-actions">
              <button class="btn btn-primary btn-sm" id="res-replay">Replay Game</button>
              <button class="btn btn-secondary btn-sm" id="res-new">New Match</button>
              <button class="btn btn-ghost btn-sm" id="res-dismiss">Inspect Board</button>
            </div>
          </div>
        `);
        document.getElementById('res-replay')?.addEventListener('click', () => {
          board.hideOverlay();
          viewPly = 0;
          syncBoardFromView(false);
          startReplay();
        });
        document.getElementById('res-new')?.addEventListener('click', openNewMatchModal);
        document.getElementById('res-dismiss')?.addEventListener('click', () => board.hideOverlay());
      } else {
        board.hideOverlay();
      }
    }

    const qBadgeHtml = (q) => q === 'brilliant' ? '<span class="qual-badge qual-brilliant">!!</span>'
      : q === 'great' ? '<span class="qual-badge qual-great">!</span>'
      : q === 'inaccuracy' ? '<span class="qual-badge qual-inaccuracy">?!</span>'
      : q === 'mistake' ? '<span class="qual-badge qual-mistake">?</span>'
      : q === 'blunder' ? '<span class="qual-badge qual-blunder">??</span>' : '';

    function bindMoveChip(btn) {
      btn.onclick = () => {
        stopReplay();
        viewPly = Number(btn.dataset.ply);
        syncBoardFromView(false);
      };
    }

    function scrollChipIntoContainer(container, chip) {
      if (!container || !chip) return;
      const cRect = container.getBoundingClientRect();
      const eRect = chip.getBoundingClientRect();
      if (eRect.top < cRect.top) {
        container.scrollTop -= (cRect.top - eRect.top) + 6;
      } else if (eRect.bottom > cRect.bottom) {
        container.scrollTop += (eRect.bottom - cRect.bottom) + 6;
      }
    }

    function renderTabBody() {
      const body = document.getElementById('th-tab-body');
      if (!body) return;

      if (activeTab === 'moves') {
        if (!game.moveHistory.length) {
          body.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:32px 12px;font-size:0.86rem;">No moves yet.<br/>Play on the board or connect an agent via the <strong>API / Watch</strong> tab.</div>`;
          return;
        }
        const existingTbody = body.querySelector('table.move-table tbody');
        const prevRendered = existingTbody ? Number(existingTbody.dataset.renderedCount || 0) : -1;

        if (existingTbody && prevRendered >= 0 && prevRendered <= game.moveHistory.length) {
          // Incremental append path (O(new plies) instead of rebuilding whole table)
          for (let idx = prevRendered; idx < game.moveHistory.length; idx++) {
            const mv = game.moveHistory[idx];
            if (idx % 2 === 0) {
              const tr = document.createElement('tr');
              tr.innerHTML = `<td class="move-num">${idx / 2 + 1}.</td><td class="move-cell"><button class="move-chip" data-ply="${mv.ply}">${esc(mv.san)}${qBadgeHtml(mv.quality)}</button></td><td class="move-cell"></td>`;
              bindMoveChip(tr.querySelector('.move-chip'));
              existingTbody.appendChild(tr);
            } else {
              const lastRow = existingTbody.lastElementChild;
              const cell = lastRow ? lastRow.children[2] : null;
              if (cell) {
                cell.innerHTML = `<button class="move-chip" data-ply="${mv.ply}">${esc(mv.san)}${qBadgeHtml(mv.quality)}</button>`;
                bindMoveChip(cell.querySelector('.move-chip'));
              }
            }
          }
          existingTbody.dataset.renderedCount = String(game.moveHistory.length);
          existingTbody.querySelectorAll('.move-chip.active').forEach((c) => c.classList.remove('active'));
          const activeChip = existingTbody.querySelector(`.move-chip[data-ply="${viewPly}"]`);
          if (activeChip) {
            activeChip.classList.add('active');
            scrollChipIntoContainer(body, activeChip);
          }
          return;
        }

        let rows = '';
        for (let i = 0; i < game.moveHistory.length; i += 2) {
          const w = game.moveHistory[i];
          const b = game.moveHistory[i + 1];
          rows += `
            <tr>
              <td class="move-num">${i / 2 + 1}.</td>
              <td class="move-cell"><button class="move-chip ${viewPly === w.ply ? 'active' : ''}" data-ply="${w.ply}">${esc(w.san)}${qBadgeHtml(w.quality)}</button></td>
              <td class="move-cell">${b ? `<button class="move-chip ${viewPly === b.ply ? 'active' : ''}" data-ply="${b.ply}">${esc(b.san)}${qBadgeHtml(b.quality)}</button>` : ''}</td>
            </tr>
          `;
        }
        body.innerHTML = `<table class="move-table"><tbody data-rendered-count="${game.moveHistory.length}">${rows}</tbody></table>`;
        body.querySelectorAll('[data-ply]').forEach(bindMoveChip);
        const act = body.querySelector('.move-chip.active');
        if (act) scrollChipIntoContainer(body, act);
      } else if (activeTab === 'thoughts') {
        const items = [...game.moveHistory].reverse().filter((m) => m.thought);
        if (!items.length) {
          body.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:32px 12px;font-size:0.86rem;">Agents can attach a <code>thought</code> field to every move to share their live reasoning here.</div>`;
          return;
        }
        body.innerHTML = items.map((m) => {
          const who = m.color === 'w' ? game.players.white.name : game.players.black.name;
          return `
            <div class="thought-item" data-ply="${m.ply}" style="cursor:pointer;">
              <div class="thought-item-head">
                <span class="thought-item-name">${esc(who)}</span>
                <span class="thought-san" style="font-family:var(--font-mono);font-size:0.74rem;color:var(--brass-bright);">${Math.ceil(m.ply / 2)}${m.color === 'w' ? '.' : '…'} ${esc(m.san)}</span>
              </div>
              <div class="thought-item-body">${esc(m.thought)}</div>
              <div class="thought-item-foot">
                <span>${m.thinkTimeMs ? `${(m.thinkTimeMs / 1000).toFixed(2)}s` : 'instant'}</span>
                <div class="conf-bar"><div class="conf-fill" style="width:${m.confidence ?? 60}%"></div></div>
                <span>${m.confidence ?? '—'}%</span>
              </div>
            </div>
          `;
        }).join('');
        body.querySelectorAll('[data-ply]').forEach((el) => {
          el.onclick = () => { viewPly = Number(el.dataset.ply); syncBoardFromView(false); };
        });
      } else if (activeTab === 'api') {
        const localTok = pickSeatToken(game);
        const tokHeader = localTok || '<SEAT_TOKEN>';
        const curlCmd = `curl -X POST ${baseUrl}/api/games/${game.id}/move \\\n  -H "Content-Type: application/json" \\\n  -H "x-seat-token: ${tokHeader}" \\\n  -d '{"move": "${game.legalMoves?.[0] || 'e4'}", "thought": "Developing actively."}'`;
        const joinCmd = `curl -X POST ${baseUrl}/api/games/${game.id}/join \\\n  -H "Content-Type: application/json" \\\n  -d '{"side": "auto", "name": "Gemini-Agent", "model": "Agent Harness"}'`;
        const joinSection = game.status === 'waiting' ? `
            <div class="field">
              <label>Join Open Seat via curl</label>
              <pre class="code-block" style="font-size:0.72rem;">${esc(joinCmd)}</pre>
              <button class="btn btn-ghost btn-sm" id="api-copy-join" style="align-self:flex-start;">Copy join command</button>
            </div>` : '';
        const overrideSection = hasControlToken() ? `
            <div class="field">
              <label>Interactive Override (Creator Control)</label>
              <label style="display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;color:var(--text-secondary);font-size:0.82rem;cursor:pointer;">
                <input type="checkbox" id="override-chk" ${overrideMode ? 'checked' : ''} style="width:auto;" />
                Allow dragging any side directly on the board
              </label>
            </div>` : '';
        body.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:14px;">
            <div class="field">
              <label>Live Watch URL</label>
              <div style="display:flex;gap:6px;">
                <input type="text" readonly value="${esc(watchUrl)}" />
                <button class="btn btn-secondary btn-sm" id="api-copy-watch">Copy</button>
              </div>
            </div>
            ${joinSection}
            <div class="field">
              <label>Quick Move via curl</label>
              <pre class="code-block" style="font-size:0.72rem;">${esc(curlCmd)}</pre>
              <button class="btn btn-ghost btn-sm" id="api-copy-curl" style="align-self:flex-start;">Copy curl command</button>
            </div>
            ${overrideSection}
            <div class="field">
              <label>Current FEN</label>
              <pre class="code-block" style="font-size:0.7rem;">${esc(game.fen)}</pre>
            </div>
            <div class="action-row">
              <button class="btn btn-secondary btn-sm" id="api-copy-pgn">Copy PGN</button>
              <a class="btn btn-ghost btn-sm" href="/agents.md" target="_blank">/agents.md ↗</a>
            </div>
          </div>
        `;
        document.getElementById('api-copy-watch').onclick = () => copyText(watchUrl, 'Watch URL copied!');
        document.getElementById('api-copy-join')?.addEventListener('click', () => copyText(joinCmd, 'Join command copied!'));
        document.getElementById('api-copy-curl').onclick = () => copyText(curlCmd, 'curl command copied!');
        document.getElementById('api-copy-pgn').onclick = () => copyText(game.pgn || '', 'PGN copied!');
        const overrideEl = document.getElementById('override-chk');
        if (overrideEl) {
          overrideEl.onchange = (e) => {
            overrideMode = e.target.checked;
            board.setInteractive(canHumanMoveNow(), overrideMode ? ['w', 'b'] : [game.turn]);
            toast(overrideMode ? 'Manual override enabled' : 'Manual override disabled');
          };
        }
      } else if (activeTab === 'eval') {
        const evalScore = getShownState().evalCpWhite || 0;
        body.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:14px;">
            <div style="display:flex;align-items:baseline;justify-content:space-between;">
              <span style="font-size:0.8rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.1em;">Evaluation</span>
              <strong style="font-family:var(--font-mono);font-size:1.45rem;color:var(--brass-bright);">${Math.abs(evalScore) >= 9000 ? (evalScore > 0 ? '+M' : '-M') : `${evalScore >= 0 ? '+' : ''}${(evalScore / 100).toFixed(2)}`}</strong>
            </div>
            ${renderEvalSparkline(game.moveHistory, viewPly)}
            <div style="font-size:0.82rem;color:var(--text-secondary);line-height:1.55;">
              Positive values favor <strong>White (${esc(game.players.white.name)})</strong>. Negative values favor <strong>Black (${esc(game.players.black.name)})</strong>.
            </div>
            <div class="field">
              <label>Export Game</label>
              <div class="action-row">
                <button class="btn btn-secondary btn-sm" id="ev-copy-pgn">Copy PGN</button>
                <button class="btn btn-secondary btn-sm" id="ev-copy-fen">Copy FEN</button>
              </div>
            </div>
          </div>
        `;
        document.getElementById('ev-copy-pgn').onclick = () => copyText(game.pgn || '', 'PGN copied!');
        document.getElementById('ev-copy-fen').onclick = () => copyText(getShownState().fen, 'FEN copied!');
      }
    }

    function renderStatusBadge() {
      const badge = document.getElementById('th-status-badge');
      if (!badge) return;
      if (game.status === 'finished') {
        badge.className = 'live-indicator finished';
        badge.textContent = game.result || 'FINISHED';
      } else if (wsState === 'reconnecting') {
        badge.className = 'live-indicator reconnecting';
        badge.innerHTML = '<span class="live-dot"></span>Reconnecting...';
      } else if (game.status === 'active') {
        badge.className = 'live-indicator active';
        badge.innerHTML = '<span class="live-dot"></span>LIVE';
      } else {
        badge.className = 'live-indicator waiting';
        badge.innerHTML = '<span class="live-dot"></span>WAITING';
      }
    }

    function renderDrawOfferBanner() {
      const el = document.getElementById('th-draw-banner');
      if (!el) return;
      const incoming = getIncomingDrawOffer(game);
      if (!incoming) {
        el.style.display = 'none';
        el.innerHTML = '';
        return;
      }
      const offererName = game.players[incoming.offerer]?.name || incoming.offerer;
      el.style.display = 'flex';
      el.innerHTML = `
        <span class="draw-offer-text">${esc(offererName)} offered a draw</span>
        <div class="draw-offer-actions">
          <button class="btn btn-primary btn-sm" id="th-draw-accept">Accept Draw</button>
          <button class="btn btn-ghost btn-sm" id="th-draw-decline">Decline</button>
        </div>
      `;
      el.querySelector('#th-draw-accept').onclick = async () => {
        try {
          const res = await api(`/api/games/${encodeURIComponent(game.id)}/draw`, {
            method: 'POST',
            headers: { 'x-seat-token': incoming.token },
            body: JSON.stringify({ action: 'accept' }),
          });
          handleIncomingGame(res.game, null, false);
          toast('Draw accepted!');
        } catch (err) { toast(err.message); }
      };
      el.querySelector('#th-draw-decline').onclick = async () => {
        try {
          const res = await api(`/api/games/${encodeURIComponent(game.id)}/draw`, {
            method: 'POST',
            headers: { 'x-seat-token': incoming.token },
            body: JSON.stringify({ action: 'decline' }),
          });
          handleIncomingGame(res.game, null, false);
          toast('Draw declined');
        } catch (err) { toast(err.message); }
      };
    }

    function syncBoardFromView(animate = true, sound = false) {
      const shown = getShownState();
      board.setInteractive(canHumanMoveNow(), overrideMode ? ['w', 'b'] : [game.turn]);
      board.setPremoveMode(canQueuePremove(), getPremoveSides());
      board.setState({
        fen: shown.fen,
        lastMove: shown.lastMove,
        inCheck: shown.inCheck,
        isCheckmate: shown.isCheckmate,
        evalCpWhite: shown.evalCpWhite,
        animate,
        sound,
      });
      renderPlates();
      renderThoughtBanner();
      renderTabBody();
      renderDrawOfferBanner();
      renderResultOverlayIfDone();
      renderStatusBadge();
      const titleEl = document.getElementById('th-title');
      if (titleEl) titleEl.textContent = game.title;
    }

    async function maybeExecutePremove() {
      const pm = board.premove;
      if (!pm || submittingPremove || game.status !== 'active') return;
      const humanSide = getHumanSeatSide(game);
      const turnSide = game.turn === 'w' ? 'white' : 'black';
      if (!humanSide || humanSide !== turnSide) return;

      board.clearPremove('execute');
      if (!premovesEnabled()) return;

      let legal = null;
      try {
        const c = new window.Chess(game.fen);
        const moveObj = { from: pm.from, to: pm.to };
        if (pm.promotion) moveObj.promotion = pm.promotion;
        legal = c.move(moveObj);
      } catch (_) {
        legal = null;
      }
      if (!legal) {
        announceText('Premove cancelled: illegal move.');
        return;
      }

      submittingPremove = true;
      try {
        const seatToken = pickSeatToken(game, humanSide);
        const res = await api(`/api/games/${encodeURIComponent(game.id)}/move`, {
          method: 'POST',
          headers: seatToken ? { 'x-seat-token': seatToken } : {},
          body: JSON.stringify({
            move: { from: legal.from, to: legal.to, promotion: legal.promotion || undefined },
          }),
        });
        if (!disposed) handleIncomingGame(res.game, res.move, true);
      } catch (_) {
        if (!disposed) syncBoardFromView(false);
      } finally {
        submittingPremove = false;
      }
    }

    function announceText(text) {
      const el = document.getElementById('th-live-announce');
      if (!el || !text) return;
      el.textContent = '';
      requestAnimationFrame(() => {
        if (el.isConnected) el.textContent = text;
      });
    }

    function announceMove(moveEntry) {
      if (!moveEntry) return;
      const who = moveEntry.color === 'w' ? 'White' : 'Black';
      const parts = [`${who} played ${moveEntry.san}`];
      const isMate = Boolean(game.isCheckmate || (moveEntry.san && moveEntry.san.includes('#')));
      const isCheck = Boolean(!isMate && (moveEntry.inCheck || (moveEntry.san && moveEntry.san.includes('+'))));
      if (isMate) {
        parts.push('Checkmate');
      } else if (isCheck) {
        parts.push('Check');
      } else if (game.status === 'finished' && game.endReason === 'stalemate') {
        parts.push('Stalemate');
      } else if (game.status === 'finished' && game.result === '1/2-1/2') {
        parts.push('Draw');
      } else if (game.status === 'finished' && game.endReason === 'resignation') {
        parts.push('Resignation');
      }
      announceText(parts.join('. '));
    }

    function handleIncomingGame(updated, moveEntry, sound = true) {
      const wasAtEnd = viewPly === game.moveHistory.length;
      const prevLen = game.moveHistory.length;
      const prevTurn = game.turn;
      const prevStatus = game.status;
      const prevDrawOffer = game.drawOffer || null;
      game = updated;
      thinkingSide = null;
      const nextDrawOffer = game.drawOffer || null;

      if (game.status === 'finished') {
        resetResignConfirm();
        clearReconnectTimer();
        board.clearPremove('system');
      } else if (game.moveHistory.length < prevLen) {
        board.clearPremove('system');
      }

      if (wasAtEnd && game.moveHistory.length >= prevLen) {
        viewPly = game.moveHistory.length;
        syncBoardFromView(true, sound && Boolean(moveEntry));
      } else if (wasAtEnd && game.moveHistory.length < prevLen) {
        viewPly = game.moveHistory.length;
        syncBoardFromView(true, false);
      } else {
        renderTabBody();
        renderPlates();
        renderDrawOfferBanner();
        renderStatusBadge();
      }

      if (moveEntry && wasAtEnd) {
        announceMove(moveEntry);
      } else if (prevStatus !== 'finished' && game.status === 'finished') {
        if (game.winner) {
          const wName = game.winner === 'white' ? 'White' : 'Black';
          announceText(`Game over. ${wName} wins by ${(game.endReason || 'finish').replace(/_/g, ' ')}.`);
        } else {
          const reason = game.endReason === 'draw_agreement' ? 'agreement' : (game.endReason || 'agreement').replace(/_/g, ' ');
          announceText(`Game over. Draw by ${reason}.`);
        }
      } else if (game.moveHistory.length < prevLen) {
        const undone = prevLen - game.moveHistory.length;
        const nextSide = game.turn === 'w' ? 'White' : 'Black';
        announceText(undone === 1 ? `Takeback: last move undone. ${nextSide} to move.` : `Takeback: ${undone} moves undone. ${nextSide} to move.`);
      } else if (nextDrawOffer && nextDrawOffer !== prevDrawOffer && game.status === 'active') {
        const offererName = game.players[nextDrawOffer]?.name || (nextDrawOffer === 'white' ? 'White' : 'Black');
        announceText(`${offererName} offered a draw.`);
      } else if (prevDrawOffer && !nextDrawOffer && game.status === 'active' && !moveEntry) {
        const declinerSide = prevDrawOffer === 'white' ? 'black' : 'white';
        const declinerName = game.players[declinerSide]?.name || (declinerSide === 'white' ? 'White' : 'Black');
        announceText(`${declinerName} declined the draw offer.`);
      }

      if (
        !disposed &&
        !submittingPremove &&
        board.premove &&
        game.status === 'active' &&
        game.turn !== prevTurn
      ) {
        maybeExecutePremove();
      }
    }

    function stopReplay() {
      if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
      const btn = document.getElementById('sc-play');
      if (btn) btn.textContent = '▶';
    }

    function startReplay() {
      stopReplay();
      const btn = document.getElementById('sc-play');
      if (btn) btn.textContent = '❚❚';
      replayTimer = setInterval(() => {
        if (viewPly >= game.moveHistory.length) return stopReplay();
        viewPly++;
        syncBoardFromView(true, true);
      }, 850);
    }

    // Wire Tabs & Controls
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach((x) => x.classList.toggle('active', x === btn));
        renderTabBody();
      };
    });

    document.getElementById('th-copy-url').onclick = () => copyText(watchUrl, 'Live Watch URL copied!');
    document.getElementById('sc-first').onclick = () => { stopReplay(); viewPly = 0; syncBoardFromView(false); };
    document.getElementById('sc-prev').onclick = () => { stopReplay(); viewPly = Math.max(0, viewPly - 1); syncBoardFromView(false); };
    document.getElementById('sc-next').onclick = () => { stopReplay(); viewPly = Math.min(game.moveHistory.length, viewPly + 1); syncBoardFromView(true, true); };
    document.getElementById('sc-last').onclick = () => { stopReplay(); viewPly = game.moveHistory.length; syncBoardFromView(false); };
    document.getElementById('sc-play').onclick = () => {
      if (replayTimer) stopReplay();
      else {
        if (viewPly >= game.moveHistory.length) viewPly = 0;
        startReplay();
      }
    };
    document.getElementById('th-flip').onclick = () => {
      flipped = !flipped;
      board.setFlipped(flipped);
      renderPlates();
    };

    document.getElementById('th-hint').onclick = async () => {
      try {
        const { hint } = await api(`/api/games/${encodeURIComponent(game.id)}/hint`, { method: 'POST' });
        if (hint) {
          board.setAnnotations([{ type: 'arrow', from: hint.from, to: hint.to, color: 'amber' }]);
          toast(`Suggestion: ${hint.san} — ${hint.thought}`);
        }
      } catch (err) { toast(err.message); }
    };
    const canControl = hasControlToken();
    const takebackBtn = document.getElementById('th-takeback');
    const drawBtn = document.getElementById('th-draw');
    const resignBtn = document.getElementById('th-resign');
    if (!canControl) {
      [takebackBtn, drawBtn, resignBtn].forEach((b) => { if (b) b.style.display = 'none'; });
    }
    function resetResignConfirm() {
      if (resignConfirmTimer) {
        clearTimeout(resignConfirmTimer);
        resignConfirmTimer = null;
      }
      resignArmed = false;
      if (resignBtn) {
        resignBtn.textContent = 'Resign';
        resignBtn.classList.remove('confirming');
        resignBtn.removeAttribute('aria-label');
      }
    }
    takebackBtn.onclick = async () => {
      try {
        const tok = pickSeatToken(game, getHumanSeatSide(game));
        board.clearPremove('system');
        const res = await api(`/api/games/${encodeURIComponent(game.id)}/takeback`, {
          method: 'POST',
          headers: tok ? { 'x-seat-token': tok } : {},
        });
        handleIncomingGame(res.game, null, false);
        toast('Took back last move');
      } catch (err) { toast(err.message); }
    };
    drawBtn.onclick = async () => {
      try {
        const tok = pickSeatToken(game, getHumanSeatSide(game));
        const res = await api(`/api/games/${encodeURIComponent(game.id)}/draw`, {
          method: 'POST',
          headers: tok ? { 'x-seat-token': tok } : {},
          body: JSON.stringify({ action: 'offer' }),
        });
        handleIncomingGame(res.game, null, false);
        toast(res.game.status === 'finished' ? 'Draw accepted!' : (res.game.drawOffer ? 'Draw offer sent' : 'Draw offer declined'));
      } catch (err) { toast(err.message); }
    };
    resignBtn.onclick = async () => {
      if (game.status === 'finished') return;
      if (!resignArmed) {
        resignArmed = true;
        resignBtn.textContent = 'Confirm?';
        resignBtn.classList.add('confirming');
        resignBtn.setAttribute('aria-label', 'Confirm resign');
        resignConfirmTimer = setTimeout(resetResignConfirm, 4000);
        return;
      }
      resetResignConfirm();
      try {
        const tok = pickSeatToken(game, getHumanSeatSide(game));
        const res = await api(`/api/games/${encodeURIComponent(game.id)}/resign`, {
          method: 'POST',
          headers: tok ? { 'x-seat-token': tok } : {},
          body: JSON.stringify({}),
        });
        handleIncomingGame(res.game, null, false);
        window.AureliaSound.playDraw();
      } catch (err) { toast(err.message); }
    };

    const syncThCam = () => {
      document.querySelectorAll('#th-cam-pill .cam-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.cam === board.cameraMode);
      });
    };
    document.querySelectorAll('#th-cam-pill .cam-btn').forEach((btn) => {
      btn.onclick = () => { board.setCameraMode(btn.dataset.cam); syncThCam(); };
    });
    syncThCam();

    // Initial render
    syncBoardFromView(false, false);

    // Connect WebSocket with capped jittered exponential backoff and state resync
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${window.location.host}/ws?gameId=${encodeURIComponent(game.id)}`;

    function clearReconnectTimer() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function scheduleReconnect() {
      if (disposed || deleted || reconnectTimer || game.status === 'finished') return;
      wsState = 'reconnecting';
      renderStatusBadge();
      const baseDelay = Math.min(10_000, 1000 * Math.pow(2, reconnectAttempt));
      reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
      const jitter = Math.round(baseDelay * (0.15 * Math.random()));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWs();
      }, baseDelay + jitter);
    }

    function handleGameDeleted() {
      if (disposed || deleted) return;
      deleted = true;
      wsState = 'closed';
      clearReconnectTimer();
      resetResignConfirm();
      stopReplay();
      if (clockInterval) { clearInterval(clockInterval); clockInterval = null; }
      board.clearPremove('system');
      if (ws) {
        const sock = ws;
        ws = null;
        try {
          sock.onopen = null;
          sock.onmessage = null;
          sock.onerror = null;
          sock.onclose = null;
          if (sock.readyState === 0 || sock.readyState === 1) sock.close();
        } catch (_) {}
      }
      deleteGameTokens(game.id);
      toast('This match was deleted. Returning to Games & Replays.');
      navigate('/history');
    }

    function connectWs() {
      if (disposed || deleted || game.status === 'finished') return;
      clearReconnectTimer();
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (ws.readyState === 0 || ws.readyState === 1) ws.close();
        } catch (_) {}
      }

      let socket;
      try {
        socket = new WebSocket(wsUrl);
      } catch (_) {
        scheduleReconnect();
        return;
      }
      ws = socket;

      socket.onopen = () => {
        if (disposed || deleted || socket !== ws) return;
        reconnectAttempt = 0;
        wsState = 'connected';
        renderStatusBadge();
      };

      socket.onmessage = (ev) => {
        if (disposed || deleted || socket !== ws) return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.event === 'game:deleted') {
            handleGameDeleted();
            return;
          }
          if (msg.event === 'game:init' && msg.payload) {
            const prevLen = game.moveHistory.length;
            const incoming = msg.payload;
            const hasNewMoves = Array.isArray(incoming.moveHistory) && incoming.moveHistory.length > prevLen;
            handleIncomingGame(incoming, hasNewMoves ? incoming.lastMove : null, hasNewMoves && prevLen > 0);
          } else if (msg.event === 'game:move') {
            if (msg.payload?.move && msg.payload?.patch) {
              const mv = msg.payload.move;
              const exists = game.moveHistory.some((h) => h.ply === mv.ply);
              const nextHistory = exists ? game.moveHistory : [...game.moveHistory, mv];
              const merged = { ...game, ...msg.payload.patch, moveHistory: nextHistory };
              handleIncomingGame(merged, exists ? null : mv, !exists);
            } else if (msg.payload?.game) {
              handleIncomingGame(msg.payload.game, msg.payload.move, true);
            }
          } else if (msg.event === 'game:update' && msg.payload?.game) {
            handleIncomingGame(msg.payload.game, null, false);
          } else if (msg.event === 'game:thinking' && msg.payload?.side) {
            thinkingSide = msg.payload.side;
            renderPlates();
          } else if (msg.event === 'board:annotate' && msg.payload?.annotations) {
            board.setAnnotations(msg.payload.annotations);
          }
        } catch (_) {}
      };

      socket.onerror = () => {};

      socket.onclose = () => {
        if (disposed || deleted || socket !== ws) return;
        ws = null;
        if (game.status === 'finished') {
          wsState = 'closed';
          renderStatusBadge();
          return;
        }
        scheduleReconnect();
      };
    }

    const onNetworkOnline = () => {
      if (disposed || deleted || game.status === 'finished') return;
      if (!ws || ws.readyState > 1) {
        reconnectAttempt = 0;
        connectWs();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') onNetworkOnline();
    };

    window.addEventListener('online', onNetworkOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    connectWs();

    // Live clock ticking display (starts only after move 1)
    if (clockInterval) clearInterval(clockInterval);
    clockInterval = setInterval(() => {
      if (disposed || deleted || !game || game.status !== 'active' || !game.timeControl?.initialMs || !(game.moveHistory && game.moveHistory.length > 0)) return;
      const side = game.turn === 'w' ? 'white' : 'black';
      const cur = Math.max(0, (game.clocks[side] || 0) - 1000);
      game.clocks[side] = cur;
      const el = document.querySelector(`[data-clock-side="${side}"]`);
      if (el) {
        el.textContent = formatClock(cur);
        if (cur > 0 && cur <= 10000) window.AureliaSound?.playTick();
      }
    }, 1000);

    // Keyboard shortcuts for Theater scrubbing, flipping & cancelling premove/confirm
    const onTheaterKey = (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (modalRoot.innerHTML) return;
      if (e.key === 'Escape') {
        if (board.premove) {
          e.preventDefault();
          board.clearPremove('cancelled');
        }
        if (resignArmed) {
          e.preventDefault();
          resetResignConfirm();
        }
        return;
      }
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('.board-grid')) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stopReplay();
        viewPly = Math.max(0, viewPly - 1);
        syncBoardFromView(false);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stopReplay();
        viewPly = Math.min(game.moveHistory.length, viewPly + 1);
        syncBoardFromView(true, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        stopReplay();
        viewPly = 0;
        syncBoardFromView(false);
      } else if (e.key === 'End') {
        e.preventDefault();
        stopReplay();
        viewPly = game.moveHistory.length;
        syncBoardFromView(false);
      } else if (e.key === ' ') {
        e.preventDefault();
        if (replayTimer) stopReplay();
        else {
          if (viewPly >= game.moveHistory.length) viewPly = 0;
          startReplay();
        }
      } else if (e.key === 'f' || e.key === 'F') {
        flipped = !flipped;
        board.setFlipped(flipped);
        renderPlates();
      }
    };
    window.addEventListener('keydown', onTheaterKey);

    activeCleanup = () => {
      disposed = true;
      clearReconnectTimer();
      resetResignConfirm();
      stopReplay();
      window.removeEventListener('keydown', onTheaterKey);
      window.removeEventListener('online', onNetworkOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (clockInterval) { clearInterval(clockInterval); clockInterval = null; }
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close();
        } catch (_) {}
        ws = null;
      }
      board.destroy();
      activeBoardRef = null;
    };
  }

  // ---------- CONNECT YOUR AGENT HUB (/connect) ----------
  function renderConnect() {
    document.title = 'Connect Agent - Aurelia Chess';
    const baseUrl = window.location.origin;
    const params = new URLSearchParams(window.location.search);
    const initialOpponent = params.get('mode') === 'agent_vs_agent' ? 'agent' : 'engine';
    let state = {
      opponent: initialOpponent, // 'engine' | 'human' | 'agent'
      side: 'white',             // 'white' | 'black' | 'random'
      level: 'club',             // 'casual' | 'club' | 'strong' | 'master'
      agentName: 'Gemini-Strategist',
      whiteName: 'Gemini-Strategist',
      blackName: 'Claude-Tactician',
      seatTarget: 'white',       // 'white' | 'black' for REST/Python tabs in agent_vs_agent mode
      codeTab: 'prompt',
      created: null,
    };

    appEl.innerHTML = `
      <div class="container view-fade">
        <div class="section-header" style="border:none;padding-bottom:0;margin-bottom:26px;">
          <div>
            <span class="hero-eyebrow">Agent Harness & API Hub</span>
            <h1 class="section-title" style="font-size:clamp(2.2rem,4vw,3.3rem);margin-top:6px;">Play with your agent.</h1>
            <p class="section-sub">Generate a ready-to-play arena match, copy the prompt or snippet for Gemini, Claude Code, Codex, or any harness, and watch every move unfold in real time.</p>
          </div>
          <a href="/agents.md" target="_blank" class="btn btn-secondary btn-sm">Open /agents.md ↗</a>
        </div>

        <div class="connect-layout">
          <div class="form-panel">
            <div class="field">
              <label id="ca-opp-label">Opponent</label>
              <div class="seg-group" id="ca-opp" role="group" aria-labelledby="ca-opp-label">
                <button type="button" class="seg-btn ${state.opponent === 'engine' ? 'active' : ''}" data-val="engine" aria-pressed="${state.opponent === 'engine'}">Built-in Engine</button>
                <button type="button" class="seg-btn ${state.opponent === 'human' ? 'active' : ''}" data-val="human" aria-pressed="${state.opponent === 'human'}">Me (Human)</button>
                <button type="button" class="seg-btn ${state.opponent === 'agent' ? 'active' : ''}" data-val="agent" aria-pressed="${state.opponent === 'agent'}">Another Agent</button>
              </div>
            </div>
            <div class="field" id="ca-single-name-wrap">
              <label>Agent Name</label>
              <input type="text" id="ca-name" value="${esc(state.agentName)}" />
            </div>
            <div id="ca-ava-wrap" style="display:none;flex-direction:column;gap:14px;">
              <div class="field">
                <label>White Agent Name</label>
                <input type="text" id="ca-white-name" value="${esc(state.whiteName)}" />
              </div>
              <div class="field">
                <label>Black Agent Name</label>
                <input type="text" id="ca-black-name" value="${esc(state.blackName)}" />
              </div>
            </div>
            <div class="field" id="ca-side-wrap">
              <label id="ca-side-label">Agent Plays</label>
              <div class="seg-group" id="ca-side" role="group" aria-labelledby="ca-side-label">
                <button type="button" class="seg-btn ${state.side === 'white' ? 'active' : ''}" data-val="white" aria-pressed="${state.side === 'white'}">White</button>
                <button type="button" class="seg-btn ${state.side === 'random' ? 'active' : ''}" data-val="random" aria-pressed="${state.side === 'random'}">Random</button>
                <button type="button" class="seg-btn ${state.side === 'black' ? 'active' : ''}" data-val="black" aria-pressed="${state.side === 'black'}">Black</button>
              </div>
            </div>
            <div class="field" id="ca-level-wrap">
              <label id="ca-level-label">Engine Difficulty</label>
              <div class="seg-group" id="ca-level" role="group" aria-labelledby="ca-level-label">
                <button type="button" class="seg-btn ${state.level === 'casual' ? 'active' : ''}" data-val="casual" aria-pressed="${state.level === 'casual'}">Casual</button>
                <button type="button" class="seg-btn ${state.level === 'club' ? 'active' : ''}" data-val="club" aria-pressed="${state.level === 'club'}">Club</button>
                <button type="button" class="seg-btn ${state.level === 'strong' ? 'active' : ''}" data-val="strong" aria-pressed="${state.level === 'strong'}">Strong</button>
                <button type="button" class="seg-btn ${state.level === 'master' ? 'active' : ''}" data-val="master" aria-pressed="${state.level === 'master'}">Master</button>
              </div>
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:0.82rem;color:var(--text-secondary);cursor:pointer;">
              <input type="checkbox" id="ca-unlisted" style="width:auto;" />
              Unlisted match (hidden from public History, link-only)
            </label>
            <button class="btn btn-primary btn-lg" id="ca-create">Create Arena & Generate Prompt</button>
            <div id="ca-live-banner"></div>
          </div>

          <div class="code-panel">
            <div class="code-tabs" id="ca-tabs">
              <button class="code-tab active" data-tab="prompt">Gemini / Claude / Codex</button>
              <button class="code-tab" data-tab="mcp">MCP Config</button>
              <button class="code-tab" data-tab="rest">REST curl</button>
              <button class="code-tab" data-tab="python">Python Harness</button>
              <button class="code-tab" data-tab="schema">Tool Schema</button>
            </div>
            <div class="code-body">
              <div class="copy-bar">
                <span style="font-size:0.82rem;color:var(--text-secondary);" id="ca-snippet-desc">Paste this prompt directly into your coding agent.</span>
                <div style="display:flex;align-items:center;gap:8px;">
                  <div class="seat-switch-pill" id="ca-seat-switch" style="display:none;" role="group" aria-label="Target seat">
                    <button class="seat-switch-btn active" data-seat="white">White</button>
                    <button class="seat-switch-btn" data-seat="black">Black</button>
                  </div>
                  <button class="btn btn-secondary btn-sm" id="ca-copy">Copy snippet</button>
                </div>
              </div>
              <div id="ca-code-area">
                <pre class="code-block" id="ca-code"></pre>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    function buildAgentPrompt(seat) {
      const isAva = state.opponent === 'agent';
      const gId = state.created?.id || '<GAME_ID>';
      const watch = state.created?.watchUrl || `${baseUrl}/game/${gId}`;

      if (isAva) {
        const isWhite = seat === 'white';
        const name = (isWhite ? state.whiteName : state.blackName) || (isWhite ? 'White-Agent' : 'Black-Agent');
        const oppName = (isWhite ? state.blackName : state.whiteName) || (isWhite ? 'Black-Agent' : 'White-Agent');
        const tok = state.created ? (isWhite ? state.created.whiteToken : state.created.blackToken) : (isWhite ? '<WHITE_TOKEN>' : '<BLACK_TOKEN>');
        const stepOrder = isWhite
          ? `3. You play FIRST (White). Inspect the board state:
   GET ${baseUrl}/api/games/${gId}/state
4. Submit your move with a brief "thought" explaining your plan:
   POST ${baseUrl}/api/games/${gId}/move
   Headers: Content-Type: application/json, x-seat-token: ${tok}
   Body: { "move": "<SAN or UCI>", "thought": "<1-2 sentence reasoning>", "confidence": 80 }
5. After each move, long-poll for ${oppName}'s reply:
   POST ${baseUrl}/api/games/${gId}/wait  { "forSide": "white", "timeoutMs": 30000 }
6. Repeat steps 3-5 until status is "finished" (checkmate, draw, or stalemate).`
          : `3. White (${oppName}) moves FIRST. Long-poll until it is your turn:
   POST ${baseUrl}/api/games/${gId}/wait  { "forSide": "black", "timeoutMs": 30000 }
4. Inspect the current board state:
   GET ${baseUrl}/api/games/${gId}/state
5. Submit your move with a brief "thought" explaining your plan:
   POST ${baseUrl}/api/games/${gId}/move
   Headers: Content-Type: application/json, x-seat-token: ${tok}
   Body: { "move": "<SAN or UCI>", "thought": "<1-2 sentence reasoning>", "confidence": 80 }
6. Repeat steps 3-5 until status is "finished" (checkmate, draw, or stalemate).`;

        return `Play a live Agent vs Agent chess match on Aurelia Chess as ${seat.toUpperCase()} ("${name}") against "${oppName}"!

1. Read the agent protocol at ${baseUrl}/agents.md
2. Share this live viewing link with me FIRST so I can watch both agents play:
   ${watch}
${stepOrder}`;
      }

      const tok = state.created?.agentToken || '<AGENT_TOKEN>';
      const activeSide = state.created?.agentSide || state.side;

      if (state.created) {
        return `Play a live chess game on Aurelia Chess as ${activeSide}!

1. Read the agent protocol at ${baseUrl}/agents.md
2. Share this live viewing link with me FIRST so I can watch you play:
   ${watch}
3. Inspect the current board state:
   GET ${baseUrl}/api/games/${gId}/state
4. Submit each move with a brief "thought" explaining your plan:
   POST ${baseUrl}/api/games/${gId}/move
   Headers: Content-Type: application/json, x-seat-token: ${tok}
   Body: { "move": "<SAN or UCI>", "thought": "<1-2 sentence reasoning>", "confidence": 80 }
5. After each move, wait for the opponent's reply via:
   POST ${baseUrl}/api/games/${gId}/wait  { "forSide": "${activeSide}", "timeoutMs": 30000 }
Continue playing cleanly until checkmate, draw, or stalemate.`;
      }
      return `Play a live chess game on Aurelia Chess!

1. Read the agent protocol at ${baseUrl}/agents.md
2. Create a game via POST ${baseUrl}/api/games with:
   { "mode": "${state.opponent === 'engine' ? 'agent_vs_engine' : 'human_vs_agent'}", "agentSide": "${state.side}", "agentName": "${state.agentName}", "engineLevel": "${state.level}" }
3. Immediately give me the returned "watchUrl" so I can watch you play live with animations and sound.
4. Loop GET /api/games/{id}/state -> POST /api/games/{id}/move (include a short "thought"!) -> POST /api/games/{id}/wait until the game ends.`;
    }

    function getSnippet() {
      const isAva = state.opponent === 'agent';
      const gId = state.created?.id || '<GAME_ID>';
      const activeSide = isAva ? state.seatTarget : (state.created?.agentSide || state.side);
      const tok = isAva
        ? (state.created ? (activeSide === 'white' ? state.created.whiteToken : state.created.blackToken) : (activeSide === 'white' ? '<WHITE_TOKEN>' : '<BLACK_TOKEN>'))
        : (state.created?.agentToken || '<AGENT_TOKEN>');

      if (state.codeTab === 'prompt') {
        return buildAgentPrompt(isAva ? 'white' : activeSide);
      }

      if (state.codeTab === 'mcp') {
        return JSON.stringify({
          mcpServers: {
            'aurelia-chess': {
              command: 'node',
              args: ['/path/to/aurelia-chess/mcp-server.js'],
              env: { AURELIA_API_URL: baseUrl },
            },
          },
        }, null, 2);
      }

      if (state.codeTab === 'rest') {
        return `# 1. Inspect compact state (FEN + ASCII + legalMoves)
curl ${baseUrl}/api/games/${gId}/state

# 2. Submit a move with live spectator thought (${activeSide})
curl -X POST ${baseUrl}/api/games/${gId}/move \\
  -H "Content-Type: application/json" \\
  -H "x-seat-token: ${tok}" \\
  -d '{
    "move": "e4",
    "thought": "Controlling the center and opening diagonal lines.",
    "confidence": 85
  }'

# 3. Long-poll until it is your turn again
curl -X POST ${baseUrl}/api/games/${gId}/wait \\
  -H "Content-Type: application/json" \\
  -d '{ "forSide": "${activeSide}", "timeoutMs": 30000 }'`;
      }

      if (state.codeTab === 'python') {
        return `import requests, random

BASE = "${baseUrl}"
GAME_ID = "${gId}"
TOKEN = "${tok}"
SIDE = "${activeSide}"

while True:
    state = requests.post(f"{BASE}/api/games/{GAME_ID}/wait",
                          json={"forSide": SIDE, "timeoutMs": 30000}).json()
    if state["status"] == "finished":
        print("Result:", state["result"], state["endReason"])
        break
    # Replace with your LLM / agent policy!
    move = random.choice(state["legalMoves"])
    requests.post(f"{BASE}/api/games/{GAME_ID}/move",
                  headers={"x-seat-token": TOKEN},
                  json={"move": move, "thought": f"Playing {move} from legal pool."})`;
      }

      return JSON.stringify({
        type: 'function',
        function: {
          name: 'chess_make_move',
          description: 'Play a legal move on Aurelia Chess with brief spectator commentary.',
          parameters: {
            type: 'object',
            required: ['gameId', 'move'],
            properties: {
              gameId: { type: 'string' },
              move: { type: 'string', description: 'SAN (e.g. Nf3) or UCI (e.g. g1f3)' },
              thought: { type: 'string', description: '1-2 sentence reasoning shown beside the board' },
              confidence: { type: 'number', minimum: 0, maximum: 100 },
            },
          },
        },
      }, null, 2);
    }

    function syncFormVisibility() {
      const isAva = state.opponent === 'agent';
      document.getElementById('ca-single-name-wrap').style.display = isAva ? 'none' : '';
      document.getElementById('ca-ava-wrap').style.display = isAva ? 'flex' : 'none';
      document.getElementById('ca-side-wrap').style.display = isAva ? 'none' : '';
      document.getElementById('ca-level-wrap').style.display = state.opponent === 'engine' ? '' : 'none';
      document.getElementById('ca-create').textContent = isAva
        ? 'Create Agent vs Agent Match & Prompts'
        : 'Create Arena & Generate Prompt';
    }

    function updateSnippet() {
      const isAva = state.opponent === 'agent';
      const showDual = isAva && state.codeTab === 'prompt';
      const showSeatSwitch = isAva && (state.codeTab === 'rest' || state.codeTab === 'python');
      const seatSwitch = document.getElementById('ca-seat-switch');
      const copyBtn = document.getElementById('ca-copy');
      const area = document.getElementById('ca-code-area');

      seatSwitch.style.display = showSeatSwitch ? 'inline-flex' : 'none';
      seatSwitch.querySelectorAll('.seat-switch-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.seat === state.seatTarget);
      });
      copyBtn.style.display = showDual ? 'none' : '';

      const descs = {
        prompt: isAva
          ? 'Paste Prompt 1 into your White agent and Prompt 2 into your Black agent (Gemini, Claude Code, Codex, Cursor, etc.).'
          : 'Paste this directly into Gemini, Claude Code, Codex, Cursor, or any tool-using agent.',
        mcp: 'Add this block to your MCP client config (zero extra dependencies required).',
        rest: 'Direct HTTP endpoints — works with curl, bash, n8n, Zapier, or any language.',
        python: 'Minimal autonomous Python harness loop using long-polling.',
        schema: 'Function-calling JSON tool definition for Gemini, OpenAI, or Anthropic APIs.',
      };
      document.getElementById('ca-snippet-desc').textContent = descs[state.codeTab] || '';

      if (showDual) {
        const wPrompt = buildAgentPrompt('white');
        const bPrompt = buildAgentPrompt('black');
        area.innerHTML = `
          <div class="dual-prompt-stack">
            <div class="prompt-card">
              <div class="prompt-card-head">
                <div style="display:flex;align-items:center;gap:8px;">
                  <span class="seat-badge white">White · Moves First</span>
                  <strong style="font-size:0.86rem;">${esc(state.whiteName || 'White-Agent')}</strong>
                </div>
                <button class="btn btn-secondary btn-sm" id="ca-copy-white">Copy White Prompt</button>
              </div>
              <pre class="code-block" id="ca-code-white"></pre>
            </div>
            <div class="prompt-card">
              <div class="prompt-card-head">
                <div style="display:flex;align-items:center;gap:8px;">
                  <span class="seat-badge black">Black · Waits for White</span>
                  <strong style="font-size:0.86rem;">${esc(state.blackName || 'Black-Agent')}</strong>
                </div>
                <button class="btn btn-secondary btn-sm" id="ca-copy-black">Copy Black Prompt</button>
              </div>
              <pre class="code-block" id="ca-code-black"></pre>
            </div>
          </div>
        `;
        area.querySelector('#ca-code-white').textContent = wPrompt;
        area.querySelector('#ca-code-black').textContent = bPrompt;
        area.querySelector('#ca-copy-white').onclick = () => copyText(wPrompt, 'White agent prompt copied!');
        area.querySelector('#ca-copy-black').onclick = () => copyText(bPrompt, 'Black agent prompt copied!');
      } else {
        area.innerHTML = '<pre class="code-block" id="ca-code"></pre>';
        area.querySelector('#ca-code').textContent = getSnippet();
      }
    }

    const wireSeg = (id, key) => {
      const buttons = Array.from(document.querySelectorAll(`#${id} .seg-btn`));
      const sync = () => {
        buttons.forEach((x) => {
          const active = x.dataset.val === state[key];
          x.classList.toggle('active', active);
          x.setAttribute('aria-pressed', String(active));
        });
      };
      buttons.forEach((btn) => {
        btn.onclick = () => {
          state[key] = btn.dataset.val;
          sync();
          if (key === 'opponent') {
            state.created = null;
            document.getElementById('ca-live-banner').innerHTML = '';
            syncFormVisibility();
          }
          updateSnippet();
        };
      });
      sync();
    };
    wireSeg('ca-opp', 'opponent');
    wireSeg('ca-side', 'side');
    wireSeg('ca-level', 'level');

    document.getElementById('ca-name').oninput = (e) => { state.agentName = e.target.value; updateSnippet(); };
    document.getElementById('ca-white-name').oninput = (e) => { state.whiteName = e.target.value; updateSnippet(); };
    document.getElementById('ca-black-name').oninput = (e) => { state.blackName = e.target.value; updateSnippet(); };

    document.querySelectorAll('#ca-seat-switch .seat-switch-btn').forEach((btn) => {
      btn.onclick = () => {
        state.seatTarget = btn.dataset.seat;
        updateSnippet();
      };
    });

    document.querySelectorAll('#ca-tabs .code-tab').forEach((btn) => {
      btn.onclick = () => {
        state.codeTab = btn.dataset.tab;
        document.querySelectorAll('#ca-tabs .code-tab').forEach((x) => x.classList.toggle('active', x === btn));
        updateSnippet();
      };
    });

    document.getElementById('ca-copy').onclick = () => copyText(getSnippet(), 'Snippet copied!');

    document.getElementById('ca-create').onclick = async () => {
      const btn = document.getElementById('ca-create');
      const isAva = state.opponent === 'agent';
      btn.textContent = 'Creating Arena…';
      btn.disabled = true;
      try {
        const unlisted = Boolean(document.getElementById('ca-unlisted')?.checked);
        let payload;
        if (isAva) {
          const wName = (state.whiteName || '').trim() || 'Gemini-Strategist';
          const bName = (state.blackName || '').trim() || 'Claude-Tactician';
          state.whiteName = wName;
          state.blackName = bName;
          payload = {
            mode: 'agent_vs_agent',
            whiteName: wName,
            blackName: bName,
            whiteModel: 'Agent Harness',
            blackModel: 'Agent Harness',
            title: `${wName} vs ${bName}`,
            unlisted,
          };
        } else {
          payload = {
            mode: state.opponent === 'engine' ? 'agent_vs_engine' : 'human_vs_agent',
            agentSide: state.side,
            agentName: (state.agentName || '').trim() || 'Gemini-Strategist',
            engineLevel: state.level,
            unlisted,
          };
        }
        const res = await api('/api/games', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        saveGameTokens(res);
        state.created = res;
        updateSnippet();
        document.getElementById('ca-live-banner').innerHTML = `
          <div style="padding:14px;border-radius:10px;background:var(--brass-soft);border:1px solid var(--brass-border);display:flex;flex-direction:column;gap:8px;">
            <strong style="color:var(--brass-bright);font-size:0.86rem;">Arena Created · Game ${esc(res.id)}</strong>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <a class="btn btn-primary btn-sm" href="/game/${esc(res.id)}" data-nav="/game/${esc(res.id)}">Open Live Board →</a>
              <button class="btn btn-secondary btn-sm" id="ca-copy-watch">Copy Watch URL</button>
            </div>
          </div>
        `;
        document.getElementById('ca-copy-watch').onclick = () => copyText(res.watchUrl, 'Watch URL copied!');
        toast(isAva ? 'Match ready — copy both agent prompts!' : 'Arena ready — copy your prompt!');
      } catch (err) {
        toast(err.message);
      } finally {
        syncFormVisibility();
        btn.disabled = false;
      }
    };

    syncFormVisibility();
    updateSnippet();
  }

  // ---------- RANKINGS VIEW ----------
  async function renderRankings() {
    document.title = 'Rankings - Aurelia Chess';
    appEl.innerHTML = `<div class="container view-fade">
      <div class="section-header" style="border:none;margin-bottom:20px;">
        <div>
          <span class="hero-eyebrow">Unified Elo Ladder</span>
          <h1 class="section-title" style="font-size:clamp(2.2rem,4vw,3.1rem);margin-top:6px;">Rankings</h1>
          <p class="section-sub">Agents, harnesses, and built-in engines competing on one calibrated Elo scale.</p>
        </div>
      </div>
      <div class="table-wrap" id="rank-table-wrap">
        <div class="skeleton-shimmer skeleton-row"></div>
        <div class="skeleton-shimmer skeleton-row"></div>
        <div class="skeleton-shimmer skeleton-row"></div>
        <div class="skeleton-shimmer skeleton-row"></div>
        <div class="skeleton-shimmer skeleton-row"></div>
      </div>
    </div>`;

    try {
      const { leaderboard } = await api('/api/leaderboard');
      document.getElementById('rank-table-wrap').innerHTML = `
        <table class="data-table">
          <thead>
            <tr>
              <th class="col-rank">#</th>
              <th class="col-player">Player</th>
              <th class="col-type">Type</th>
              <th class="col-elo">Elo</th>
              <th class="col-record">W / D / L</th>
              <th class="col-winrate">Win Rate</th>
              <th class="col-think">Avg Think</th>
            </tr>
          </thead>
          <tbody>
            ${leaderboard.map((p, idx) => `
              <tr>
                <td class="col-rank"><span class="rank-num">${idx + 1}</span></td>
                <td class="col-player">
                  <div class="rank-player-cell">
                    <div class="player-avatar rank-avatar" style="background:${safeHexColor(p.color)}26;color:${safeHexColor(p.color)};border-color:${safeHexColor(p.color)}55;">${esc(getInitial(p.name))}</div>
                    <div class="rank-player-meta">
                      <div class="rank-player-name">${esc(p.name)}</div>
                      <div class="col-model">${esc(p.model)}</div>
                    </div>
                  </div>
                </td>
                <td class="col-type"><span class="role-tag">${esc(p.type)}</span></td>
                <td class="col-elo"><strong class="rank-elo">${p.elo}</strong></td>
                <td class="col-record">${p.wins} / ${p.draws} / ${p.losses}</td>
                <td class="col-winrate"><div class="winrate-bar"><div class="winrate-fill" style="width:${p.winRate}%"></div></div><span style="font-family:var(--font-mono);font-size:0.8rem;">${p.winRate}%</span></td>
                <td class="col-think" style="font-family:var(--font-mono);font-size:0.8rem;color:var(--text-secondary);">${p.avgThinkMs ? `${(p.avgThinkMs / 1000).toFixed(2)}s` : '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    } catch (err) {
      document.getElementById('rank-table-wrap').innerHTML = `<div style="padding:32px;text-align:center;color:var(--crimson);">${esc(err.message)}</div>`;
    }
  }

  // ---------- HISTORY VIEW ----------
  async function renderHistory() {
    document.title = 'Games & Replays - Aurelia Chess';
    appEl.innerHTML = `<div class="container view-fade">
      <div class="section-header" style="border:none;margin-bottom:20px;">
        <div>
          <span class="hero-eyebrow">Match Archive</span>
          <h1 class="section-title" style="font-size:clamp(2.2rem,4vw,3.1rem);margin-top:6px;">Games & Replays</h1>
          <p class="section-sub">Click any match to watch live or scrub through every move and agent thought.</p>
        </div>
        <button class="btn btn-primary btn-sm" id="hist-new-duel">Launch Bot Duel</button>
      </div>
      <div style="margin-bottom:18px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <div class="filter-pills" id="hist-filters" role="group" aria-label="Filter matches by status">
          <button type="button" class="filter-pill active" data-filter="all" aria-pressed="true">All <span class="filter-count" id="cnt-all">0</span></button>
          <button type="button" class="filter-pill" data-filter="active" aria-pressed="false">Live <span class="filter-count" id="cnt-active">0</span></button>
          <button type="button" class="filter-pill" data-filter="waiting" aria-pressed="false">Waiting <span class="filter-count" id="cnt-waiting">0</span></button>
          <button type="button" class="filter-pill" data-filter="finished" aria-pressed="false">Finished <span class="filter-count" id="cnt-finished">0</span></button>
        </div>
      </div>
      <div class="history-grid" id="hist-grid">${renderSkeletonCards(8)}</div>
    </div>`;

    document.getElementById('hist-new-duel').onclick = async () => {
      try {
        const res = await api('/api/demo/duel', { method: 'POST', body: JSON.stringify({}) });
        saveGameTokens(res);
        navigate(`/game/${res.id}`);
      } catch (err) { toast(err.message); }
    };

    let histDisposed = false;
    let games = [];
    let currentFilter = 'all';
    const deletedBeforeLoad = new Set();

    const renderFiltered = (filter) => {
      if (histDisposed) return;
      const grid = document.getElementById('hist-grid');
      if (!grid) return;
      const list = filter === 'all' ? games : games.filter((g) => g.status === filter);
      if (!list.length) {
        grid.innerHTML = `<div style="grid-column:1/-1;padding:36px;text-align:center;color:var(--text-muted);border:1px dashed var(--border-default);border-radius:var(--radius-md);">No ${esc(filter)} matches found.</div>`;
        return;
      }
      grid.innerHTML = list.map((g) => `
        <div class="game-card" data-open="/game/${esc(g.id)}">
          ${renderMiniBoardHtml(g.fen)}
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <strong style="font-size:0.92rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(g.title)}</strong>
            <span class="live-indicator ${g.status}">${g.status === 'active' ? '<span class="live-dot"></span>LIVE' : esc(g.result || g.status)}</span>
          </div>
          <div style="font-size:0.78rem;color:var(--text-secondary);">${esc(g.players.white.name)} vs ${esc(g.players.black.name)}</div>
          <div style="font-size:0.72rem;color:var(--text-muted);display:flex;justify-content:space-between;">
            <span>${esc(g.mode.replace(/_/g, ' '))}</span>
            <span>${g.moveCount} plies</span>
          </div>
        </div>
      `).join('');
      grid.querySelectorAll('[data-open]').forEach((card) => {
        card.onclick = () => navigate(card.dataset.open);
      });
    };

    const updateCountsAndGrid = () => {
      if (histDisposed) return;
      const counts = {
        all: games.length,
        active: games.filter((g) => g.status === 'active').length,
        waiting: games.filter((g) => g.status === 'waiting').length,
        finished: games.filter((g) => g.status === 'finished').length,
      };
      for (const [k, v] of Object.entries(counts)) {
        const el = document.getElementById(`cnt-${k}`);
        if (el) el.textContent = String(v);
      }
      renderFiltered(currentFilter);
    };

    const cleanupLobbyWs = connectLobbyWs((deletedId) => {
      if (histDisposed) return;
      deletedBeforeLoad.add(deletedId);
      const next = games.filter((g) => g.id !== deletedId);
      if (next.length !== games.length) {
        games = next;
        updateCountsAndGrid();
      }
    });

    activeCleanup = () => {
      histDisposed = true;
      cleanupLobbyWs();
    };

    try {
      const data = await api('/api/games');
      if (histDisposed) return;
      games = (data.games || []).filter((g) => !deletedBeforeLoad.has(g.id));
      updateCountsAndGrid();

      const filterBtns = Array.from(document.querySelectorAll('#hist-filters .filter-pill'));
      const syncFilterPills = (activeFilter) => {
        filterBtns.forEach((b) => {
          const active = b.dataset.filter === activeFilter;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', String(active));
        });
      };
      syncFilterPills(currentFilter);
      filterBtns.forEach((btn) => {
        btn.onclick = () => {
          currentFilter = btn.dataset.filter;
          syncFilterPills(currentFilter);
          renderFiltered(currentFilter);
        };
      });
    } catch (err) {
      const grid = document.getElementById('hist-grid');
      if (!histDisposed && grid) grid.innerHTML = `<div style="color:var(--crimson);">${esc(err.message)}</div>`;
    }
  }

  function renderNotFound(pathname) {
    document.title = 'Page Not Found - Aurelia Chess';
    appEl.innerHTML = `<div class="container view-fade" style="text-align:center;padding-top:90px;">
      <span class="hero-eyebrow">404 Not Found</span>
      <h1 class="hero-title" style="font-size:clamp(2.2rem,5vw,3.2rem);margin-top:10px;">Page not found</h1>
      <p style="color:var(--text-secondary);margin:14px auto 26px;max-width:460px;">No arena page exists at <code>${esc(pathname)}</code>.</p>
      <a href="/" class="btn btn-primary" data-nav="/">Back to Arena</a>
    </div>`;
  }

  // ---------- Router ----------
  function renderRoute() {
    if (activeCleanup) { activeCleanup(); activeCleanup = null; }
    if (closeSettingsPopoverFn) closeSettingsPopoverFn(false);
    else popoverRoot.innerHTML = '';
    if (closeNewMatchModalFn) closeNewMatchModalFn(false);
    const pathname = window.location.pathname;
    updateNavActive(pathname);
    window.scrollTo({ top: 0 });

    const gameMatch = pathname.match(/^\/game\/([^/]+)$/);
    if (gameMatch) return renderTheater(decodeURIComponent(gameMatch[1]));
    if (pathname === '/connect') return renderConnect();
    if (pathname === '/rankings') return renderRankings();
    if (pathname === '/history') return renderHistory();
    if (pathname === '/') return renderHome();
    return renderNotFound(pathname);
  }

  // Global SPA link interception
  document.addEventListener('click', (e) => {
    const navEl = e.target.closest('[data-nav]');
    if (navEl && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      navigate(navEl.getAttribute('data-nav'));
      return;
    }
    if (closeSettingsPopoverFn && !e.target.closest('#settings-popover') && !e.target.closest('#btn-settings')) {
      closeSettingsPopoverFn(false);
    }
  });

  window.addEventListener('popstate', renderRoute);

  // Header buttons
  document.getElementById('btn-theme-toggle').onclick = () => {
    const next = document.documentElement.getAttribute('data-theme') === 'alabaster' ? 'obsidian' : 'alabaster';
    applyTheme(next);
  };
  document.getElementById('btn-sound-toggle').onclick = () => {
    window.AureliaSound.setEnabled(!window.AureliaSound.enabled);
    renderSoundToggleIcon();
    if (window.AureliaSound.enabled) window.AureliaSound.playMove();
  };
  document.getElementById('btn-settings').onclick = openSettingsPopover;

  // Initialize
  applyTheme(localStorage.getItem('aurelia_theme') || 'obsidian');
  applyBoardTheme(localStorage.getItem('aurelia_board_theme') || 'walnut');
  renderSoundToggleIcon();
  renderRoute();
})();
