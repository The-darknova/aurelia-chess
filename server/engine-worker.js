'use strict';

/**
 * Aurelia Chess - Worker Thread for Non-Blocking Engine Search & Evaluation
 * Runs chooseBestMove() and batch evaluateFenFast() off the main HTTP/WebSocket event loop.
 */

const { parentPort } = require('worker_threads');
const { chooseBestMove, evaluateFenFast } = require('./engine');

parentPort.on('message', (msg) => {
  const { id, type, fen, level, fens } = msg || {};
  try {
    let result;
    if (type === 'evaluateFens') {
      if (!Array.isArray(fens)) {
        throw new TypeError('evaluateFens requires an array of FEN strings');
      }
      result = fens.map((f) => evaluateFenFast(f));
    } else {
      result = chooseBestMove(fen, level || 'club');
    }
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
