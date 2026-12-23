'use strict';

/**
 * Aurelia Chess — End-to-End Performance & Resource Benchmark
 *
 * Spawns an isolated server instance on a dedicated port (default 3855) backed
 * by a temporary data directory so data/store.json is never mutated.
 *
 * Usage:
 *   node scripts/benchmark.js --save-baseline /tmp/aurelia-bench-before.json
 *   node scripts/benchmark.js --compare /tmp/aurelia-bench-before.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const PORT = Number(process.env.BENCH_PORT || 3855);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

const args = process.argv.slice(2);
const saveIdx = args.indexOf('--save-baseline');
const compareIdx = args.indexOf('--compare');
const savePath = saveIdx !== -1 ? args[saveIdx + 1] : null;
const comparePath = compareIdx !== -1 ? args[compareIdx + 1] : null;

const STATIC_ASSETS = [
  '/',
  '/styles.css',
  '/js/boot.js',
  '/js/pieces.js',
  '/js/sound.js',
  '/js/board.js',
  '/js/app.js',
  '/vendor/chess.js',
];

// Deterministic 10-ply opening line valid across all 20 concurrent games
const OPENING_MOVES = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7'];

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

function httpRequest(urlPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const method = opts.method || 'GET';
    const headers = {
      'Accept-Encoding': opts.acceptEncoding || 'br, gzip',
      ...(opts.headers || {}),
    };
    let bodyBuf = null;
    if (opts.body !== undefined) {
      bodyBuf = Buffer.from(JSON.stringify(opts.body));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = bodyBuf.length;
    }

    const t0 = performance.now();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: urlPath,
        method,
        headers,
        agent: opts.agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const ms = performance.now() - t0;
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bytes: buf.length,
            ms,
            body: buf,
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function waitForServer(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpRequest('/api/health', { acceptEncoding: 'identity' });
      if (r.status === 200) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server did not become ready in time');
}

async function runPool(total, concurrency, fn) {
  const latencies = [];
  let nextIdx = 0;
  let errors = 0;
  let totalBytes = 0;

  const t0 = performance.now();
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= total) return;
      try {
        const res = await fn(i);
        latencies.push(res.ms);
        totalBytes += res.bytes || 0;
        if (res.status >= 400) errors++;
      } catch (_) {
        errors++;
      }
    }
  });
  await Promise.all(workers);
  const totalMs = performance.now() - t0;
  return {
    total,
    errors,
    totalMs: Math.round(totalMs * 100) / 100,
    rps: Math.round((total / (totalMs / 1000)) * 10) / 10,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: Math.round(Math.max(0, ...latencies) * 100) / 100,
    avgBytes: Math.round(totalBytes / Math.max(1, total)),
  };
}

function getProcessMemoryKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    const hwmMatch = status.match(/^VmHWM:\s+(\d+)\s+kB$/m);
    return {
      rssMb: rssMatch ? Math.round((Number(rssMatch[1]) / 1024) * 100) / 100 : 0,
      peakRssMb: hwmMatch ? Math.round((Number(hwmMatch[1]) / 1024) * 100) / 100 : 0,
    };
  } catch (_) {
    return { rssMb: 0, peakRssMb: 0 };
  }
}

async function runBenchmark() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-bench-'));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      AURELIA_DATA_DIR: tmpDir,
      RL_READ: '10000',
      RL_CREATE: '1000',
      RL_MOVE: '10000',
      RL_HINT: '1000',
      RL_MUTATE: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  try {
    await waitForServer();

    // 1. Wire transfer sizes for initial page load (including best available hero asset)
    const assets = {};
    let totalInitialBytes = 0;
    for (const p of STATIC_ASSETS) {
      const r = await httpRequest(p, { agent, acceptEncoding: 'br, gzip' });
      assets[p] = {
        status: r.status,
        encoding: r.headers['content-encoding'] || 'identity',
        bytes: r.bytes,
        ms: Math.round(r.ms * 100) / 100,
      };
      totalInitialBytes += r.bytes;
    }

    // Check best hero image format actually available on disk
    const heroCandidates = [
      '/assets/hero-chess-640w.avif',
      '/assets/hero-chess-1280w.avif',
      '/assets/hero-chess-640w.webp',
      '/assets/hero-chess-1280w.webp',
      '/assets/hero-chess.jpg',
    ];
    let bestHero = null;
    for (const hp of heroCandidates) {
      const diskPath = path.join(ROOT, 'public', hp);
      if (fs.existsSync(diskPath)) {
        const r = await httpRequest(hp, { agent, acceptEncoding: 'br, gzip' });
        if (r.status === 200) {
          bestHero = { path: hp, bytes: r.bytes, encoding: r.headers['content-encoding'] || 'identity' };
          break;
        }
      }
    }
    if (bestHero) {
      assets[bestHero.path] = { status: 200, encoding: bestHero.encoding, bytes: bestHero.bytes };
      totalInitialBytes += bestHero.bytes;
    }

    // Measure desktop-width hero (1280w avif if available, else fallback)
    const heroDesktopPath = fs.existsSync(path.join(ROOT, 'public/assets/hero-chess-1280w.avif'))
      ? '/assets/hero-chess-1280w.avif'
      : '/assets/hero-chess.jpg';
    const heroDesktopRes = await httpRequest(heroDesktopPath, { agent, acceptEncoding: 'br, gzip' });
    const desktopInitialBytes = totalInitialBytes - (bestHero ? bestHero.bytes : 0) + heroDesktopRes.bytes;

    // 2. Static asset throughput (400 reqs, c=20, alternating /js/app.js & /styles.css)
    const staticBench = await runPool(400, 20, (i) =>
      httpRequest(i % 2 === 0 ? '/js/app.js' : '/styles.css', { agent, acceptEncoding: 'br, gzip' })
    );

    // 3. API read throughput (400 reqs, c=20, alternating /api/games/opera1858 & /state)
    const apiReadFull = await runPool(400, 20, () =>
      httpRequest('/api/games/opera1858', { agent, acceptEncoding: 'br, gzip' })
    );
    const apiReadState = await runPool(400, 20, () =>
      httpRequest('/api/games/opera1858/state', { agent, acceptEncoding: 'br, gzip' })
    );

    // 4. Concurrent multi-game move throughput (20 games × 10 moves = 200 moves)
    const gameIds = [];
    for (let g = 0; g < 20; g++) {
      const r = await httpRequest('/api/games', {
        agent,
        method: 'POST',
        acceptEncoding: 'identity',
        body: {
          mode: 'agent_vs_agent',
          whiteName: `BenchW-${g}`,
          blackName: `BenchB-${g}`,
          title: `Bench Game ${g}`,
        },
      });
      const data = JSON.parse(r.body.toString('utf8'));
      gameIds.push({ id: data.id, whiteToken: data.whiteToken, blackToken: data.blackToken, creatorToken: data.creatorToken });
    }

    const moveLatencies = [];
    let moveErrors = 0;
    const movesT0 = performance.now();
    await Promise.all(
      gameIds.map(async (g) => {
        for (let m = 0; m < OPENING_MOVES.length; m++) {
          const san = OPENING_MOVES[m];
          const tok = m % 2 === 0 ? g.whiteToken : g.blackToken;
          const r = await httpRequest(`/api/games/${g.id}/move`, {
            agent,
            method: 'POST',
            acceptEncoding: 'identity',
            headers: { 'x-seat-token': tok },
            body: { move: san, thought: `Bench move ${m + 1}` },
          });
          moveLatencies.push(r.ms);
          if (r.status >= 400) moveErrors++;
        }
      })
    );
    const movesTotalMs = performance.now() - movesT0;
    const movesBench = {
      games: 20,
      movesPerGame: OPENING_MOVES.length,
      totalMoves: 20 * OPENING_MOVES.length,
      errors: moveErrors,
      totalMs: Math.round(movesTotalMs * 100) / 100,
      movesPerSec: Math.round(((20 * OPENING_MOVES.length) / (movesTotalMs / 1000)) * 10) / 10,
      p50Ms: percentile(moveLatencies, 50),
      p95Ms: percentile(moveLatencies, 95),
      maxMs: Math.round(Math.max(0, ...moveLatencies) * 100) / 100,
    };

    // 5. Event-loop responsiveness under 6 simultaneous engine /hint searches
    let polling = true;
    const healthLatencies = [];
    const pollLoop = (async () => {
      while (polling) {
        try {
          const r = await httpRequest('/api/health', { agent, acceptEncoding: 'identity' });
          healthLatencies.push(r.ms);
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 10));
      }
    })();

    const hintT0 = performance.now();
    const hintResults = await Promise.all(
      gameIds.slice(0, 6).map((g) =>
        httpRequest(`/api/games/${g.id}/hint`, {
          agent,
          method: 'POST',
          acceptEncoding: 'identity',
          body: {},
        })
      )
    );
    const hintTotalMs = Math.round((performance.now() - hintT0) * 100) / 100;
    polling = false;
    await pollLoop;

    const engineBench = {
      concurrentHints: 6,
      errors: hintResults.filter((r) => r.status >= 400).length,
      totalMs: hintTotalMs,
      healthSamples: healthLatencies.length,
      healthP50Ms: percentile(healthLatencies, 50),
      healthP95Ms: percentile(healthLatencies, 95),
      healthMaxMs: Math.round(Math.max(0, ...healthLatencies) * 100) / 100,
    };

    // 6. Server memory footprint
    const mem = getProcessMemoryKb(child.pid);

    const results = {
      timestamp: new Date().toISOString(),
      payload: {
        totalInitialBytes,
        desktopInitialBytes,
        bestHeroPath: bestHero ? bestHero.path : null,
        bestHeroBytes: bestHero ? bestHero.bytes : 0,
        desktopHeroPath: heroDesktopPath,
        desktopHeroBytes: heroDesktopRes.bytes,
        assets,
      },
      staticBench,
      apiReadFull,
      apiReadState,
      movesBench,
      engineBench,
      memory: mem,
    };

    // Clean up test games we created if AURELIA_DATA_DIR wasn't honored
    for (const g of gameIds) {
      await httpRequest(`/api/games/${g.id}`, {
        agent,
        method: 'DELETE',
        acceptEncoding: 'identity',
        headers: g.creatorToken ? { 'x-game-token': g.creatorToken } : {},
      }).catch(() => {});
    }

    return results;
  } finally {
    agent.destroy();
    child.kill('SIGTERM');
    await new Promise((r) => {
      child.once('exit', r);
      setTimeout(r, 1500);
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (stderrBuf.trim()) {
      console.error('[server stderr]', stderrBuf.trim());
    }
  }
}

function fmtBytes(b) {
  return b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`;
}

function fmtRatio(before, after, lowerIsBetter = true) {
  if (!before || !after) return '-';
  const ratio = lowerIsBetter ? before / after : after / before;
  return `${ratio.toFixed(2)}x ${ratio >= 1 ? 'better' : 'worse'}`;
}

function printSummary(res) {
  console.log('\n=== Aurelia Chess Benchmark ===');
  console.log(`Initial load (best hero):    ${fmtBytes(res.payload.totalInitialBytes)} (hero ${res.payload.bestHeroPath}: ${fmtBytes(res.payload.bestHeroBytes)})`);
  console.log(`Initial load (desktop hero): ${fmtBytes(res.payload.desktopInitialBytes)} (hero ${res.payload.desktopHeroPath}: ${fmtBytes(res.payload.desktopHeroBytes)})`);
  console.log('Assets:');
  for (const [k, v] of Object.entries(res.payload.assets)) {
    console.log(`  ${k.padEnd(32)} ${String(v.encoding).padEnd(8)} ${fmtBytes(v.bytes)}`);
  }
  console.log(`Static (400 req, c=20):      ${res.staticBench.rps} req/s | p50 ${res.staticBench.p50Ms}ms | p95 ${res.staticBench.p95Ms}ms | err ${res.staticBench.errors}`);
  console.log(`API /game (400 req, c=20):   ${res.apiReadFull.rps} req/s | p50 ${res.apiReadFull.p50Ms}ms | p95 ${res.apiReadFull.p95Ms}ms | avg ${fmtBytes(res.apiReadFull.avgBytes)} | err ${res.apiReadFull.errors}`);
  console.log(`API /state (400 req, c=20):  ${res.apiReadState.rps} req/s | p50 ${res.apiReadState.p50Ms}ms | p95 ${res.apiReadState.p95Ms}ms | avg ${fmtBytes(res.apiReadState.avgBytes)} | err ${res.apiReadState.errors}`);
  console.log(`20×10 moves concurrent:      ${res.movesBench.movesPerSec} moves/s | total ${res.movesBench.totalMs}ms | p50 ${res.movesBench.p50Ms}ms | p95 ${res.movesBench.p95Ms}ms | err ${res.movesBench.errors}`);
  console.log(`6× /hint under load:         total ${res.engineBench.totalMs}ms | health p50 ${res.engineBench.healthP50Ms}ms | p95 ${res.engineBench.healthP95Ms}ms | max ${res.engineBench.healthMaxMs}ms | err ${res.engineBench.errors}`);
  console.log(`Server memory:               RSS ${res.memory.rssMb} MB | Peak ${res.memory.peakRssMb} MB`);
}

function printComparison(before, after) {
  console.log('\n=== Before vs. After ===');
  const rows = [
    ['Initial load (mobile/best)', fmtBytes(before.payload.totalInitialBytes), fmtBytes(after.payload.totalInitialBytes), fmtRatio(before.payload.totalInitialBytes, after.payload.totalInitialBytes, true)],
    ['Initial load (desktop hero)', fmtBytes(before.payload.desktopInitialBytes), fmtBytes(after.payload.desktopInitialBytes), fmtRatio(before.payload.desktopInitialBytes, after.payload.desktopInitialBytes, true)],
    ['Static req/s', `${before.staticBench.rps}`, `${after.staticBench.rps}`, fmtRatio(before.staticBench.rps, after.staticBench.rps, false)],
    ['Static p95 latency', `${before.staticBench.p95Ms}ms`, `${after.staticBench.p95Ms}ms`, fmtRatio(before.staticBench.p95Ms, after.staticBench.p95Ms, true)],
    ['API /game req/s', `${before.apiReadFull.rps}`, `${after.apiReadFull.rps}`, fmtRatio(before.apiReadFull.rps, after.apiReadFull.rps, false)],
    ['API /game p95 latency', `${before.apiReadFull.p95Ms}ms`, `${after.apiReadFull.p95Ms}ms`, fmtRatio(before.apiReadFull.p95Ms, after.apiReadFull.p95Ms, true)],
    ['API /state req/s', `${before.apiReadState.rps}`, `${after.apiReadState.rps}`, fmtRatio(before.apiReadState.rps, after.apiReadState.rps, false)],
    ['API /state p95 latency', `${before.apiReadState.p95Ms}ms`, `${after.apiReadState.p95Ms}ms`, fmtRatio(before.apiReadState.p95Ms, after.apiReadState.p95Ms, true)],
    ['20×10 moves/s', `${before.movesBench.movesPerSec}`, `${after.movesBench.movesPerSec}`, fmtRatio(before.movesBench.movesPerSec, after.movesBench.movesPerSec, false)],
    ['20×10 moves p95', `${before.movesBench.p95Ms}ms`, `${after.movesBench.p95Ms}ms`, fmtRatio(before.movesBench.p95Ms, after.movesBench.p95Ms, true)],
    ['6× /hint total time', `${before.engineBench.totalMs}ms`, `${after.engineBench.totalMs}ms`, fmtRatio(before.engineBench.totalMs, after.engineBench.totalMs, true)],
    ['Event-loop p95 (/health)', `${before.engineBench.healthP95Ms}ms`, `${after.engineBench.healthP95Ms}ms`, fmtRatio(before.engineBench.healthP95Ms, after.engineBench.healthP95Ms, true)],
    ['Event-loop max (/health)', `${before.engineBench.healthMaxMs}ms`, `${after.engineBench.healthMaxMs}ms`, fmtRatio(before.engineBench.healthMaxMs, after.engineBench.healthMaxMs, true)],
    ['Server RSS', `${before.memory.rssMb} MB`, `${after.memory.rssMb} MB`, fmtRatio(before.memory.rssMb, after.memory.rssMb, true)],
  ];
  console.log(`${'Metric'.padEnd(28)} ${'Before'.padEnd(14)} ${'After'.padEnd(14)} Delta`);
  console.log('-'.repeat(76));
  for (const [m, b, a, d] of rows) {
    console.log(`${m.padEnd(28)} ${b.padEnd(14)} ${a.padEnd(14)} ${d}`);
  }
}

(async () => {
  const res = await runBenchmark();
  printSummary(res);
  if (savePath) {
    fs.writeFileSync(savePath, JSON.stringify(res, null, 2));
    console.log(`\nSaved baseline to ${savePath}`);
  }
  if (comparePath) {
    const before = JSON.parse(fs.readFileSync(comparePath, 'utf8'));
    printComparison(before, res);
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
