'use strict';

/**
 * Aurelia Chess — Lightweight Worker Thread Pool for Engine Search
 *
 * Lazily spawns worker threads up to maxSize so idle memory stays minimal
 * while concurrent AI searches execute off the main HTTP/WebSocket event loop.
 */

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

const WORKER_SCRIPT = path.join(__dirname, 'engine-worker.js');
const DEFAULT_MAX_WORKERS = Math.min(2, Math.max(1, (os.cpus() || [{}]).length - 1));

class EnginePool {
  constructor(maxWorkers = DEFAULT_MAX_WORKERS) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.workers = []; // { worker, busy }
    this.queue = [];   // { id, payload, resolve, reject }
    this.pending = new Map(); // id -> { entry, resolve, reject }
    this.nextId = 1;
    this.closing = false;
  }

  _spawnWorker() {
    const worker = new Worker(WORKER_SCRIPT);
    const entry = { worker, busy: false };
    // Keep workers from blocking clean process exit when idle
    worker.unref();

    worker.on('message', (msg) => {
      const task = this.pending.get(msg.id);
      if (task) {
        this.pending.delete(msg.id);
        entry.busy = false;
        if (msg.ok) task.resolve(msg.result);
        else task.reject(new Error(msg.error || 'Engine worker error'));
      } else {
        entry.busy = false;
      }
      this._drain();
    });

    worker.on('error', (err) => {
      entry.busy = false;
      for (const [id, task] of this.pending.entries()) {
        if (task.entry === entry) {
          this.pending.delete(id);
          task.reject(err);
        }
      }
      const idx = this.workers.indexOf(entry);
      if (idx !== -1) this.workers.splice(idx, 1);
      if (!this.closing) this._drain();
    });

    worker.on('exit', () => {
      const idx = this.workers.indexOf(entry);
      if (idx !== -1) this.workers.splice(idx, 1);
      for (const [id, task] of this.pending.entries()) {
        if (task.entry === entry) {
          this.pending.delete(id);
          task.reject(new Error('Engine worker exited unexpectedly'));
        }
      }
      if (!this.closing) this._drain();
    });

    this.workers.push(entry);
    return entry;
  }

  _drain() {
    while (this.queue.length > 0 && !this.closing) {
      let entry = this.workers.find((w) => !w.busy);
      if (!entry && this.workers.length < this.maxWorkers) {
        entry = this._spawnWorker();
      }
      if (!entry) return;

      const task = this.queue.shift();
      entry.busy = true;
      this.pending.set(task.id, { entry, resolve: task.resolve, reject: task.reject });
      entry.worker.postMessage({ id: task.id, ...task.payload });
    }
  }

  chooseBestMoveAsync(fen, level = 'club') {
    if (this.closing) return Promise.reject(new Error('Engine pool is shutting down'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, payload: { type: 'chooseBestMove', fen, level }, resolve, reject });
      this._drain();
    });
  }

  evaluateFensAsync(fens) {
    if (this.closing) return Promise.reject(new Error('Engine pool is shutting down'));
    if (!Array.isArray(fens)) return Promise.reject(new TypeError('evaluateFensAsync requires an array of FEN strings'));
    if (fens.length === 0) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, payload: { type: 'evaluateFens', fens }, resolve, reject });
      this._drain();
    });
  }

  warmup(count = 1) {
    const target = Math.min(this.maxWorkers, Math.max(0, count));
    while (this.workers.length < target && !this.closing) {
      this._spawnWorker();
    }
  }

  async shutdown() {
    this.closing = true;
    while (this.queue.length > 0) {
      this.queue.shift().reject(new Error('Engine pool shut down'));
    }
    const terminations = this.workers.map((e) => e.worker.terminate().catch(() => {}));
    this.workers.length = 0;
    this.pending.clear();
    await Promise.all(terminations);
  }
}

module.exports = { EnginePool };
