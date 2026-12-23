/**
 * Aurelia Chess — Shared SVG Sprite Sheet (3D-Shaded Staunton & Architect)
 * Injects ONE hidden <svg> containing all 5 shared gradients and 24 <symbol>
 * definitions so every board & mini-board renders tiny <use href="#..."/> refs
 * — slashing DOM nodes, gradient allocations, and style recalculations massively.
 */

(function (global) {
  'use strict';

  const SCULPTED_PATHS = {
    k: (fill, stroke, brass, hl) => `
      <path d="M22.5 11.6V6M20 8h5" stroke="${brass}" stroke-width="2.1" stroke-linecap="round"/>
      <path d="M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M12.5 37c5.5 3.5 14.5 3.5 20 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-2.5-7.5-12-10.5-16-4-3 6 6 10.5 6 10.5v7" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M12.5 30c5.5-3 14.5-3 20 0" fill="none" stroke="${brass}" stroke-width="1.7" stroke-linecap="round"/>
      <path d="M12.5 33.5c5.5-3 14.5-3 20 0M12.5 37c5.5-3 14.5-3 20 0" fill="none" stroke="${stroke}" stroke-width="1.2" opacity="0.65"/>
      <ellipse cx="22.5" cy="14" rx="1.6" ry="1.1" fill="${brass}"/>
      <path d="M9.5 19.5c2-3.5 6-3 8.5-.5" fill="none" stroke="${hl}" stroke-width="1.5" stroke-linecap="round"/>
      <ellipse cx="22.5" cy="39.2" rx="10.8" ry="1.6" fill="none" stroke="${brass}" stroke-width="0.9" opacity="0.5"/>
    `,
    q: (fill, stroke, brass, hl) => `
      <circle cx="6" cy="12" r="2.2" fill="${brass}" stroke="${stroke}" stroke-width="1.1"/>
      <circle cx="14" cy="9" r="2.2" fill="${brass}" stroke="${stroke}" stroke-width="1.1"/>
      <circle cx="22.5" cy="7.5" r="2.4" fill="${brass}" stroke="${stroke}" stroke-width="1.1"/>
      <circle cx="31" cy="9" r="2.2" fill="${brass}" stroke="${stroke}" stroke-width="1.1"/>
      <circle cx="39" cy="12" r="2.2" fill="${brass}" stroke="${stroke}" stroke-width="1.1"/>
      <path d="M9 26c8.5-1.5 21-1.5 27 0l2.5-12.5L31 25l-.3-14.1-5.2 13.6-3-14.5-3 14.5-5.2-13.6L14 25 6.5 13.5 9 26z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M11 30c6-1.4 17-1.4 23 0" fill="none" stroke="${brass}" stroke-width="1.7" stroke-linecap="round"/>
      <path d="M11.5 34c5.5-1.2 16.5-1.2 22 0" fill="none" stroke="${stroke}" stroke-width="1.1" opacity="0.6"/>
      <path d="M10 24.5l-1.5-7" fill="none" stroke="${hl}" stroke-width="1.4" stroke-linecap="round"/>
      <ellipse cx="22.5" cy="39.2" rx="11.2" ry="1.6" fill="none" stroke="${brass}" stroke-width="0.9" opacity="0.5"/>
    `,
    r: (fill, stroke, brass, hl) => `
      <path d="M9 39h27v-3H9v3zM12 36v-4h21v4H12zM11 14V9h4v2h5V9h5v2h5V9h4v5" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M34 14l-3 3H14l-3-3" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M31 17v12.5H14V17" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M31 29.5l1.5 2.5h-20l1.5-2.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M14 17h17M14 29.5h17" fill="none" stroke="${brass}" stroke-width="1.6"/>
      <path d="M16.5 19v8" fill="none" stroke="${hl}" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M9 39h27" stroke="${brass}" stroke-width="1.1" opacity="0.55"/>
    `,
    b: (fill, stroke, brass, hl) => `
      <path d="M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.35.49-2.32.47-3-.5 1.35-1.94 3-2 3-2z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M15 32c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <circle cx="22.5" cy="8.2" r="2.4" fill="${brass}" stroke="${stroke}" stroke-width="1.2"/>
      <path d="M17.5 26h10" fill="none" stroke="${brass}" stroke-width="1.7" stroke-linecap="round"/>
      <path d="M22.5 15v5M20 17.5h5" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round"/>
      <path d="M18.5 19c.2-2.8 1.5-5 3.2-6.2" fill="none" stroke="${hl}" stroke-width="1.5" stroke-linecap="round"/>
    `,
    n: (fill, stroke, brass, hl) => `
      <path d="M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.99-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.99 2.5-3c1 0 1 3 1 3" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <circle cx="14.8" cy="15.4" r="1.25" fill="${brass}"/>
      <path d="M9.5 25.5a.6.6 0 1 1-.8-.3" fill="none" stroke="${stroke}" stroke-width="1.2"/>
      <path d="M15.5 35h22" fill="none" stroke="${brass}" stroke-width="1.7" stroke-linecap="round"/>
      <path d="M24.5 12c4 1 7.5 3.5 9.5 8.5" fill="none" stroke="${hl}" stroke-width="1.5" stroke-linecap="round"/>
      <path d="M15 39h23" stroke="${brass}" stroke-width="1.1" opacity="0.5"/>
    `,
    p: (fill, stroke, brass, hl) => `
      <path d="M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47 1.47-1.19 2.41-3 2.41-5.03 0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M17.2 26.2c2.5 1 8.1 1 10.6 0" fill="none" stroke="${brass}" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M19.8 11.4c.5-.8 1.4-1.2 2.4-1.2" fill="none" stroke="${hl}" stroke-width="1.5" stroke-linecap="round"/>
      <path d="M11 39.2h23" stroke="${brass}" stroke-width="1" opacity="0.5"/>
    `,
  };

  const ARCHITECT_PATHS = {
    k: (fill, stroke, brass, hl) => `
      <rect x="20.5" y="5" width="4" height="9" rx="1" fill="${brass}" stroke="${stroke}" stroke-width="1"/>
      <rect x="17" y="7.5" width="11" height="3.2" rx="1" fill="${brass}" stroke="${stroke}" stroke-width="1"/>
      <polygon points="15,15 30,15 34,34 11,34" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="17" y1="18" x2="14" y2="31" stroke="${hl}" stroke-width="1.5" stroke-linecap="round"/>
      <rect x="9" y="34" width="27" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
      <line x1="14" y1="29" x2="31" y2="29" stroke="${brass}" stroke-width="1.8"/>
    `,
    q: (fill, stroke, brass, hl) => `
      <polygon points="9,12 16,20 22.5,9 29,20 36,12 33,34 12,34" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="13" y1="18" x2="15" y2="31" stroke="${hl}" stroke-width="1.3" stroke-linecap="round"/>
      <circle cx="22.5" cy="7.8" r="2.2" fill="${brass}"/>
      <rect x="9" y="34" width="27" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
      <line x1="12.5" y1="29" x2="32.5" y2="29" stroke="${brass}" stroke-width="1.8"/>
    `,
    r: (fill, stroke, brass, hl) => `
      <path d="M12 9h5v4h3V9h5v4h3V9h5v8l-3 2v15h-15V19l-3-2V9z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="17" y1="21" x2="17" y2="31" stroke="${hl}" stroke-width="1.4" stroke-linecap="round"/>
      <rect x="10" y="34" width="25" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
      <line x1="14" y1="19" x2="31" y2="19" stroke="${brass}" stroke-width="1.8"/>
    `,
    b: (fill, stroke, brass, hl) => `
      <circle cx="22.5" cy="8.5" r="2.5" fill="${brass}" stroke="${stroke}" stroke-width="1"/>
      <path d="M22.5 11.5L31 23l-3.5 11h-10L14 23z" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="21" y1="14.5" x2="17" y2="23" stroke="${hl}" stroke-width="1.4" stroke-linecap="round"/>
      <line x1="22.5" y1="14" x2="26.5" y2="21" stroke="${stroke}" stroke-width="1.5"/>
      <rect x="10" y="34" width="25" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
    `,
    n: (fill, stroke, brass, hl) => `
      <polygon points="16,34 16,22 10,19 19,8 25,8 33,18 30,34" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="20" y1="10.5" x2="27" y2="16" stroke="${hl}" stroke-width="1.4" stroke-linecap="round"/>
      <circle cx="20" cy="14" r="1.4" fill="${brass}"/>
      <rect x="10" y="34" width="25" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
    `,
    p: (fill, stroke, brass, hl) => `
      <circle cx="22.5" cy="14" r="5.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
      <path d="M19.5 12a3 3 0 0 1 3-2.2" fill="none" stroke="${hl}" stroke-width="1.4" stroke-linecap="round"/>
      <polygon points="17,22 28,22 31,34 14,34" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <line x1="16.5" y1="22" x2="28.5" y2="22" stroke="${brass}" stroke-width="1.8"/>
      <rect x="11" y="34" width="23" height="5" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>
    `,
  };

  function ensureSpriteSheet() {
    if (document.getElementById('aurelia-piece-sprites')) return;
    const parts = [
      `<defs>
        <linearGradient id="aur_w_ivory" x1="18%" y1="8%" x2="86%" y2="96%">
          <stop offset="0%" stop-color="#fffdf8"/>
          <stop offset="48%" stop-color="#efe1c6"/>
          <stop offset="100%" stop-color="#be9f74"/>
        </linearGradient>
        <linearGradient id="aur_b_obsidian" x1="18%" y1="8%" x2="86%" y2="96%">
          <stop offset="0%" stop-color="#5d564f"/>
          <stop offset="48%" stop-color="#292420"/>
          <stop offset="100%" stop-color="#0f0d0b"/>
        </linearGradient>
        <linearGradient id="aur_brass" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#f7e2a8"/>
          <stop offset="50%" stop-color="#c9a45c"/>
          <stop offset="100%" stop-color="#876324"/>
        </linearGradient>
        <linearGradient id="aur_w_rim" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="rgba(255,255,255,0.88)"/>
          <stop offset="100%" stop-color="rgba(255,255,255,0.18)"/>
        </linearGradient>
        <linearGradient id="aur_b_rim" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="rgba(255,244,218,0.42)"/>
          <stop offset="100%" stop-color="rgba(255,244,218,0.06)"/>
        </linearGradient>
      <pattern id="mini-chk" width="20" height="20" patternUnits="userSpaceOnUse">
        <rect width="10" height="10" fill="var(--sq-light)"/>
        <rect x="10" width="10" height="10" fill="var(--sq-dark)"/>
        <rect y="10" width="10" height="10" fill="var(--sq-dark)"/>
        <rect x="10" y="10" width="10" height="10" fill="var(--sq-light)"/>
      </pattern>
      </defs>`,
    ];

    const styles = { sculpted: SCULPTED_PATHS, architect: ARCHITECT_PATHS };
    const types = ['k', 'q', 'r', 'b', 'n', 'p'];
    for (const [styleName, set] of Object.entries(styles)) {
      for (const color of ['w', 'b']) {
        const fill = color === 'w' ? 'url(#aur_w_ivory)' : 'url(#aur_b_obsidian)';
        const stroke = color === 'w' ? '#3a2d1e' : '#0a0907';
        const brass = 'url(#aur_brass)';
        const hl = color === 'w' ? 'url(#aur_w_rim)' : 'url(#aur_b_rim)';
        for (const t of types) {
          parts.push(`<symbol id="sym-${styleName}-${color}${t}" viewBox="0 0 45 45">${set[t](fill, stroke, brass, hl)}</symbol>`);
        }
      }
    }

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'aurelia-piece-sprites';
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;');
    svg.innerHTML = parts.join('');
    if (document.body) document.body.prepend(svg);
    else document.addEventListener('DOMContentLoaded', () => document.body.prepend(svg));
  }

  ensureSpriteSheet();

  function renderPieceSvg(color, type, style = 'sculpted') {
    ensureSpriteSheet();
    const s = style === 'architect' ? 'architect' : 'sculpted';
    return `<svg viewBox="0 0 45 45" aria-hidden="true"><use href="#sym-${s}-${color}${type.toLowerCase()}"/></svg>`;
  }

  const UNICODE_PIECES = {
    wp: '♙', wn: '♘', wb: '♗', wr: '♖', wq: '♕', wk: '♔',
    bp: '♟', bn: '♞', bb: '♝', br: '♜', bq: '♛', bk: '♚',
  };

  global.AureliaPieces = { renderPieceSvg, UNICODE_PIECES };
})(window);
