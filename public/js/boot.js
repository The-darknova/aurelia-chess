import { Chess } from '/vendor/chess.js';

window.Chess = Chess;
window.dispatchEvent(new Event('chess-ready'));

// Upgrade non-blocking Google Fonts stylesheet without inline onload handler (strict CSP)
const fontsLink = document.getElementById('google-fonts-css');
if (fontsLink) {
  const enable = () => { fontsLink.media = 'all'; };
  if (fontsLink.sheet) enable();
  else fontsLink.addEventListener('load', enable, { once: true });
}
