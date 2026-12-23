'use strict';

/**
 * Aurelia Chess — Worker Thread for Non-Blocking Engine Search
 * Runs chooseBestMove() off the main HTTP/WebSocket event loop.
 */

const { parentPort } = require('worker_threads');
const { chooseBestMove } = require('./engine');

parentPort.on('message', (msg) => {
  const { id, fen, level } = msg || {};
  try {
    const result = chooseBestMove(fen, level || 'club');
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
