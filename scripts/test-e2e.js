'use strict';

/**
 * Aurelia Chess — Fast Zero-Dependency E2E Test Suite
 *
 * Verifies:
 *  1. Engine legality & fast FEN evaluation
 *  2. Dynamic content-hashed static assets, Brotli/Gzip, ETag 304, Cloudflare CDN headers
 *  3. SQLite WAL CRUD, takeback, resign, delete, and restart persistence
 *  4. Full security suite (headers/CSP, Host spoof immunity, 32KB cap, sanitization,
 *     unlisted matches, join seat locking, capability tokens, Elo anti-farming,
 *     WS auth + annotation sanitization, and rate limiting 429)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const { chooseBestMove, evaluateFenFast } = require('../server/engine');
const { getTrustedClientIp } = require('../server/security');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT || 3864);

function req(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body !== null && body !== undefined
        ? typeof body === 'string'
          ? Buffer.from(body)
          : Buffer.from(JSON.stringify(body))
        : null;
    const reqHeaders = {
      'Accept-Encoding': 'br, gzip',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      ...headers,
    };

    const r = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers: reqHeaders }, (resp) => {
      const chunks = [];
      resp.on('data', (d) => chunks.push(d));
      resp.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          if (resp.headers['content-encoding'] === 'br') buf = zlib.brotliDecompressSync(buf);
          else if (resp.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
        } catch (_) {}
        const text = buf.toString('utf8');
        let data = null;
        try {
          data = JSON.parse(text);
        } catch (_) {}
        resolve({ status: resp.statusCode, headers: resp.headers, text, data });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

async function startServer(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      AURELIA_DATA_DIR: dataDir,
      ADMIN_API_KEY: 'ci_admin_secret_key',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  for (let i = 0; i < 50; i++) {
    try {
      const r = await req('GET', '/api/health', null, { 'Accept-Encoding': 'identity' });
      if (r.status === 200) return { child, getStderr: () => stderr };
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`Server failed to start on port ${PORT}. stderr: ${stderr}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((r) => {
    child.once('exit', r);
    setTimeout(r, 2000);
  });
}

async function runTests() {
  const t0 = performance.now();
  let passed = 0;
  const step = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  // 1. Engine unit check
  await step('Engine chooseBestMove & evaluateFenFast', async () => {
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    assert.strictEqual(typeof evaluateFenFast(startFen), 'number');
    const pick = chooseBestMove(startFen, 'club');
    assert.ok(pick && pick.san && pick.uci && pick.from && pick.to);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-ci-e2e-'));
  let proc = null;

  try {
    proc = await startServer(tmpDir);

    // 2. Security headers, HSTS, scoped CORS & strict CSP
    await step('Security headers, HSTS, scoped CORS, strict CSP, and hidden x-powered-by', async () => {
      const root = await req('GET', '/');
      assert.strictEqual(root.status, 200);
      assert.strictEqual(root.headers['x-powered-by'], undefined);
      assert.strictEqual(root.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(root.headers['x-frame-options'], 'DENY');
      assert.strictEqual(root.headers['referrer-policy'], 'no-referrer');
      assert.strictEqual(root.headers['strict-transport-security'], undefined);
      assert.strictEqual(root.headers['access-control-allow-origin'], undefined);

      const cspMap = new Map(
        root.headers['content-security-policy']
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const idx = part.indexOf(' ');
            return idx === -1 ? [part, ''] : [part.slice(0, idx), part.slice(idx + 1)];
          })
      );
      assert.strictEqual(cspMap.get('default-src'), "'self'");
      assert.strictEqual(cspMap.get('script-src'), "'self' https://static.cloudflareinsights.com");
      assert.ok(!cspMap.get('script-src').includes("'unsafe-inline'"));
      assert.ok(!cspMap.get('script-src').includes("'unsafe-eval'"));
      assert.strictEqual(cspMap.get('connect-src'), "'self' ws: wss: https://cloudflareinsights.com");
      assert.strictEqual(cspMap.get('img-src'), "'self' data:");
      assert.strictEqual(cspMap.get('frame-ancestors'), "'none'");
      assert.strictEqual(cspMap.get('base-uri'), "'self'");
      assert.strictEqual(cspMap.get('form-action'), "'self'");

      // HSTS emitted when behind HTTPS (X-Forwarded-Proto: https)
      const httpsRoot = await req('GET', '/', null, { 'X-Forwarded-Proto': 'https' });
      assert.strictEqual(httpsRoot.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
      const httpsApi = await req('GET', '/api/health', null, { 'X-Forwarded-Proto': 'https' });
      assert.strictEqual(httpsApi.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      // CORS disabled on HTML pages, enabled on /api and /agents.md (including OPTIONS preflight)
      for (const htmlRoute of ['/connect', '/rankings', '/history', '/game/opera1858']) {
        const htmlRes = await req('GET', htmlRoute);
        assert.strictEqual(htmlRes.status, 200);
        assert.strictEqual(htmlRes.headers['access-control-allow-origin'], undefined, `Unexpected CORS on ${htmlRoute}`);
      }
      for (const apiRoute of ['/api/health', '/api/games', '/api/openapi.json', '/agents.md']) {
        const apiRes = await req('GET', apiRoute);
        assert.strictEqual(apiRes.status, 200);
        assert.strictEqual(apiRes.headers['access-control-allow-origin'], '*', `Missing CORS on ${apiRoute}`);
      }
      const apiPrefixMiss = await req('GET', '/api-not-api');
      assert.strictEqual(apiPrefixMiss.headers['access-control-allow-origin'], undefined);
      const optApi = await req('OPTIONS', '/api/games', null, {
        Origin: 'https://example.org',
        'Access-Control-Request-Method': 'POST',
      });
      assert.strictEqual(optApi.headers['access-control-allow-origin'], '*');
      const optAgents = await req('OPTIONS', '/agents.md', null, {
        Origin: 'https://example.org',
        'Access-Control-Request-Method': 'GET',
      });
      assert.strictEqual(optAgents.headers['access-control-allow-origin'], '*');
    });

    // 3. Content-hashed static assets + Cloudflare CDN headers
    await step('Content-hashed static assets, Brotli, ETag 304, and CDN cache headers', async () => {
      const home = await req('GET', '/');
      assert.strictEqual(home.headers['cache-control'], 'no-cache, must-revalidate');
      assert.strictEqual(home.headers['cdn-cache-control'], 'no-store');
      assert.strictEqual(home.headers['cloudflare-cdn-cache-control'], 'no-store');

      const cssUrl = home.text.match(/href="(\/styles\.[0-9a-f]{10}\.css)"/)?.[1];
      const bootUrl = home.text.match(/src="(\/js\/boot\.[0-9a-f]{10}\.js)"/)?.[1];
      const appUrl = home.text.match(/src="(\/js\/app\.[0-9a-f]{10}\.js)"/)?.[1];
      assert.ok(cssUrl && bootUrl && appUrl, 'Hashed asset URLs missing from index.html');

      const css = await req('GET', cssUrl);
      assert.strictEqual(css.status, 200);
      assert.strictEqual(css.headers['content-encoding'], 'br');
      assert.strictEqual(css.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.strictEqual((await req('GET', cssUrl, null, { 'If-None-Match': css.headers.etag })).status, 304);

      const boot = await req('GET', bootUrl);
      const chessUrl = boot.text.match(/from '(\/vendor\/chess\.[0-9a-f]{10}\.js)'/)?.[1];
      assert.ok(chessUrl, 'boot.js must reference hashed chess.js');
      assert.strictEqual((await req('GET', chessUrl)).status, 200);

      const app = await req('GET', appUrl);
      const avifUrl = app.text.match(/(\/assets\/hero-chess-1280w\.[0-9a-f]{10}\.avif)/)?.[1];
      assert.ok(avifUrl, 'app.js must reference hashed hero AVIF');
      const avif = await req('GET', avifUrl);
      assert.strictEqual(avif.status, 200);
      assert.strictEqual(avif.headers['content-type'], 'image/avif');
      assert.strictEqual(avif.headers['cache-control'], 'public, max-age=31536000, immutable');
    });

    // 4. Host spoof immunity & 32KB payload limit
    await step('Host header spoof immunity and 32KB JSON body cap', async () => {
      const docs = await req('GET', '/agents.md', null, { 'X-Forwarded-Host': 'evil.attacker.com', 'X-Forwarded-Proto': 'https' });
      assert.strictEqual(docs.status, 200);
      assert.ok(!docs.text.includes('evil.attacker.com'));

      const huge = await req('POST', '/api/games', { title: 'A'.repeat(40000) });
      assert.strictEqual(huge.status, 413);
      assert.ok(huge.data && huge.data.error);
    });

    // 5. Sanitization, unlisted isolation, join locking & capability token auth
    let persistId = null;
    await step('Sanitization, unlisted matches, join locking, capability tokens & anti-farming Elo', async () => {
      const g = await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'W'.repeat(80),
        whiteColor: 'red;background:url(evil)',
        title: 'T'.repeat(160),
        unlisted: true,
      });
      assert.strictEqual(g.status, 201);
      assert.strictEqual(g.data.game.title.length, 80);
      assert.strictEqual(g.data.game.players.white.name.length, 40);
      assert.strictEqual(g.data.game.players.white.color, '#c9a45c');

      const list = await req('GET', '/api/games');
      assert.ok(!list.data.games.some((x) => x.id === g.data.id), 'Unlisted game must stay hidden');

      const join = await req('POST', `/api/games/${g.data.id}/join`, { side: 'auto', name: 'JoinBot', color: 'bad' });
      assert.strictEqual(join.status, 200);
      assert.strictEqual(join.data.side, 'black');
      assert.match(join.data.token, /^aur_[0-9a-f]{24}$/);
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/join`, { side: 'auto', name: 'Hijack' })).status, 409);

      const wTok = g.data.whiteToken;
      const bTok = join.data.token;
      const cTok = g.data.creatorToken;
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/move`, { move: 'e4' })).status, 401);
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/move`, { move: 'e4' }, { 'x-seat-token': 'aur_invalid' })).status, 403);
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/move`, { move: 'e4' }, { 'x-seat-token': bTok })).status, 409);
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/move`, { move: 'e4' }, { 'x-seat-token': wTok })).status, 200);

      // Takeback & resign auth
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/takeback`, {})).status, 401);
      assert.strictEqual((await req('POST', `/api/games/${g.data.id}/resign`, {})).status, 401);
      const tb = await req('POST', `/api/games/${g.data.id}/takeback`, {}, { 'x-seat-token': wTok });
      assert.strictEqual(tb.status, 200);
      assert.strictEqual(tb.data.game.moveCount, 0);

      // Black tries to spoof side='white' on resign -> still resigns Black
      const resign = await req('POST', `/api/games/${g.data.id}/resign`, { side: 'white' }, { 'x-seat-token': bTok });
      assert.strictEqual(resign.status, 200);
      assert.strictEqual(resign.data.game.winner, 'white');
      const lb = await req('GET', '/api/leaderboard');
      assert.ok(!lb.data.leaderboard.some((p) => p.name === 'JoinBot'), '0-ply resign must not update Elo');

      // Delete protection
      assert.strictEqual((await req('DELETE', '/api/games/opera1858')).status, 403);
      assert.strictEqual((await req('DELETE', `/api/games/${g.data.id}`)).status, 401);
      assert.strictEqual((await req('DELETE', `/api/games/${g.data.id}`, null, { 'x-game-token': wTok })).status, 403);
      assert.strictEqual((await req('DELETE', `/api/games/${g.data.id}`, null, { 'x-game-token': cTok })).status, 200);

      // Create persistent game for restart check
      const p = await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'PersistW', blackName: 'PersistB' });
      assert.strictEqual(p.status, 201);
      assert.strictEqual((await req('POST', `/api/games/${p.data.id}/move`, { move: 'd4', thought: 'SQLite WAL test' }, { 'x-seat-token': p.data.whiteToken })).status, 200);
      persistId = p.data.id;
    });

    // 6. WebSocket authorization, unlisted isolation, annotation auth & message rate limit
    await step('WebSocket unlisted isolation, move/annotate auth, sanitization, and message rate limit', async () => {
      const gListed = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'WsW', blackName: 'WsB' })).data;
      const gUnlisted = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'SecretW',
        blackName: 'SecretB',
        unlisted: true,
      })).data;

      const lobby = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      const victim = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${gUnlisted.id}`);
      const lobbyEvents = [];
      const victimEvents = [];
      lobby.on('message', (raw) => lobbyEvents.push(JSON.parse(raw.toString())));
      victim.on('message', (raw) => victimEvents.push(JSON.parse(raw.toString())));

      await Promise.all([
        new Promise((resolve, reject) => { lobby.once('open', resolve); lobby.once('error', reject); }),
        new Promise((resolve, reject) => { victim.once('open', resolve); victim.once('error', reject); }),
      ]);

      try {
        // Moves on unlisted and listed games
        assert.strictEqual((await req('POST', `/api/games/${gUnlisted.id}/move`, { move: 'e4', thought: 'Secret private thought' }, { 'x-seat-token': gUnlisted.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${gListed.id}/move`, { move: 'd4', thought: 'Listed thought' }, { 'x-seat-token': gListed.whiteToken })).status, 200);

        // Unauthorized move + unauthorized/invalid/missing-game annotate attempts from unsubscribed socket
        lobby.send(JSON.stringify({ type: 'move', gameId: gUnlisted.id, move: 'e5' }));
        lobby.send(JSON.stringify({ type: 'annotate', gameId: gUnlisted.id, annotations: [{ type: 'arrow', from: 'e2', to: 'e4', color: 'red' }] }));
        lobby.send(JSON.stringify({ type: 'annotate', gameId: gUnlisted.id, token: 'aur_invalid', annotations: [{ type: 'arrow', from: 'e2', to: 'e4', color: 'red' }] }));
        lobby.send(JSON.stringify({ type: 'annotate', gameId: 'missing_game_id', token: gUnlisted.whiteToken, annotations: [] }));
        await new Promise((r) => setTimeout(r, 150));

        // Unsubscribed lobby socket must receive zero events for unlisted game and zero per-game events for listed game
        assert.strictEqual(lobbyEvents.filter((m) => m.gameId === gUnlisted.id).length, 0, 'Unsubscribed WS client leaked unlisted game event');
        assert.strictEqual(lobbyEvents.filter((m) => m.event === 'game:move' || m.event === 'game:update' || m.event === 'game:thinking' || m.event === 'board:annotate').length, 0, 'Unsubscribed WS client received per-game event');
        assert.ok(lobbyEvents.some((m) => m.event === 'lobby:update' && m.gameId === gListed.id), 'Unsubscribed WS client should receive listed lobby:update');

        // Victim subscribed to unlisted game received its move, but zero spoofed annotations
        assert.ok(victimEvents.some((m) => m.event === 'game:move' && m.gameId === gUnlisted.id));
        assert.strictEqual(victimEvents.filter((m) => m.event === 'board:annotate').length, 0, 'Unauthenticated annotate must not broadcast');

        // Error codes returned for unauthorized move and annotate requests
        assert.ok(lobbyEvents.some((m) => m.event === 'error' && m.status === 401 && /seat token/i.test(m.error)));
        assert.ok(lobbyEvents.some((m) => m.event === 'error' && m.status === 401 && /annotate/i.test(m.error)));
        assert.ok(lobbyEvents.some((m) => m.event === 'error' && m.status === 403 && /annotate|invalid/i.test(m.error)));
        assert.ok(lobbyEvents.some((m) => m.event === 'error' && m.status === 404));

        // Authenticated annotate with valid token succeeds and sanitizes entries
        const waitAnn = new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Timed out waiting for authorized board:annotate')), 2000);
          victim.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.event === 'board:annotate') {
              clearTimeout(t);
              resolve(msg);
            }
          });
        });
        lobby.send(JSON.stringify({
          type: 'annotate',
          gameId: gUnlisted.id,
          token: gUnlisted.whiteToken,
          annotations: [
            { type: 'arrow', from: 'e2', to: 'e4', color: 'amber' },
            { type: 'arrow', from: 'bad', to: 'z9', color: 'evil' },
          ],
        }));
        const annMsg = await waitAnn;
        assert.deepStrictEqual(annMsg.payload.annotations, [{ type: 'arrow', from: 'e2', to: 'e4', color: 'amber' }]);
        assert.strictEqual(lobbyEvents.filter((m) => m.event === 'board:annotate').length, 0);

        // Per-socket WS message rate limiting (default burst=20)
        for (let i = 0; i < 30; i++) {
          lobby.send(JSON.stringify({ type: 'noop' }));
        }
        await new Promise((r) => setTimeout(r, 150));
        assert.ok(lobbyEvents.some((m) => m.event === 'error' && m.status === 429), 'Expected WS 429 message rate limit error');
      } finally {
        lobby.close();
        victim.close();
      }

      assert.strictEqual((await req('DELETE', `/api/games/${gListed.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${gUnlisted.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
    });

    // 7. Rate limiting
    await step('Rate limiting returns 429 with Retry-After', async () => {
      let saw429 = false;
      for (let i = 0; i < 8; i++) {
        const r = await req('POST', '/api/demo/duel', {});
        if (r.status === 429) {
          assert.ok(Number(r.headers['retry-after']) >= 1);
          saw429 = true;
          break;
        }
      }
      assert.ok(saw429, 'Expected 429 after exceeding demo duel rate limit');
    });

    // 8. SQLite restart persistence
    await step('SQLite WAL persistence across server restart', async () => {
      await stopServer(proc.child);
      proc = await startServer(tmpDir);
      const after = await req('GET', `/api/games/${persistId}`);
      assert.strictEqual(after.status, 200);
      assert.strictEqual(after.data.moveCount, 1);
      assert.strictEqual(after.data.lastMove.san, 'd4');
      assert.strictEqual(after.data.lastMove.thought, 'SQLite WAL test');
    });

    // 9. Trusted client IP extraction & spoofed X-Forwarded-For resistance under TRUST_PROXY=1
    await step('getTrustedClientIp and spoofed X-Forwarded-For WS/HTTP limits under TRUST_PROXY=1', async () => {
      // Direct helper checks
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7', 'cf-connecting-ip': '203.0.113.9' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }, 0, { trustCfConnectingIp: true }),
        '127.0.0.1'
      );
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7', 'cf-connecting-ip': '203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } }, 1, { trustCfConnectingIp: false }),
        '198.51.100.7'
      );
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, 2, { trustCfConnectingIp: false }),
        '198.51.100.7'
      );
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }, 2, { trustCfConnectingIp: false }),
        '127.0.0.1'
      );
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': 'not-an-ip' }, socket: { remoteAddress: '127.0.0.1' } }, 1, { trustCfConnectingIp: false }),
        '127.0.0.1'
      );
      assert.strictEqual(
        getTrustedClientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7', 'cf-connecting-ip': '203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } }, 1, { trustCfConnectingIp: true }),
        '203.0.113.9'
      );

      // Live server with TRUST_PROXY=1
      await stopServer(proc.child);
      proc = await startServer(tmpDir, { TRUST_PROXY: '1', MAX_WS_PER_IP: '20', RL_DUEL: '2' });

      const hstsRes = await req('GET', '/', null, { 'X-Forwarded-Proto': 'https' });
      assert.strictEqual(hstsRes.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      const sockets = [];
      let stayOpen = 0;
      let closed1013 = 0;
      try {
        await Promise.all(Array.from({ length: 24 }, (_, i) => new Promise((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, {
            headers: { 'X-Forwarded-For': `198.51.100.${i + 1}, 127.0.0.1` },
          });
          sockets.push(ws);
          let done = false;
          ws.once('open', () => {
            setTimeout(() => {
              if (ws.readyState === 1) stayOpen++;
              if (!done) { done = true; resolve(); }
            }, 150);
          });
          ws.once('close', (code) => {
            if (code === 1013) closed1013++;
            if (!done) { done = true; resolve(); }
          });
          ws.once('error', () => {
            if (!done) { done = true; resolve(); }
          });
        })));
        assert.strictEqual(stayOpen, 20, `Expected 20 open WS connections, got ${stayOpen}`);
        assert.strictEqual(closed1013, 4, `Expected 4 WS connections rejected with 1013, got ${closed1013}`);
      } finally {
        for (const ws of sockets) {
          try { ws.close(); } catch (_) {}
        }
      }

      // HTTP rate limit agrees with WS IP extraction under spoofed X-Forwarded-For
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        const r = await req('POST', '/api/demo/duel', {}, { 'X-Forwarded-For': `198.51.100.${i + 50}, 127.0.0.1` });
        statuses.push(r.status);
      }
      assert.strictEqual(statuses[2], 429, `Expected spoofed X-Forwarded-For HTTP requests to share rate-limit bucket, got ${statuses.join(',')}`);

      // Cloudflare CF-Connecting-IP support when TRUST_CF_CONNECTING_IP=1
      await stopServer(proc.child);
      proc = await startServer(tmpDir, { TRUST_PROXY: '1', TRUST_CF_CONNECTING_IP: '1', MAX_WS_PER_IP: '2' });
      const cfSockets = [];
      let cfOpen = 0;
      let cfClosed1013 = 0;
      try {
        const specs = [
          { 'CF-Connecting-IP': '203.0.113.10', 'X-Forwarded-For': '198.51.100.1, 127.0.0.1' },
          { 'CF-Connecting-IP': '203.0.113.10', 'X-Forwarded-For': '198.51.100.2, 127.0.0.1' },
          { 'CF-Connecting-IP': '203.0.113.10', 'X-Forwarded-For': '198.51.100.3, 127.0.0.1' },
          { 'CF-Connecting-IP': '203.0.113.20', 'X-Forwarded-For': '198.51.100.4, 127.0.0.1' },
        ];
        await Promise.all(specs.map((headers) => new Promise((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers });
          cfSockets.push(ws);
          let done = false;
          ws.once('open', () => {
            setTimeout(() => {
              if (ws.readyState === 1) cfOpen++;
              if (!done) { done = true; resolve(); }
            }, 150);
          });
          ws.once('close', (code) => {
            if (code === 1013) cfClosed1013++;
            if (!done) { done = true; resolve(); }
          });
          ws.once('error', () => {
            if (!done) { done = true; resolve(); }
          });
        })));
        assert.strictEqual(cfOpen, 3, `Expected 3 open CF WS connections (2 for .10 + 1 for .20), got ${cfOpen}`);
        assert.strictEqual(cfClosed1013, 1, `Expected 1 CF WS connection rejected with 1013, got ${cfClosed1013}`);
      } finally {
        for (const ws of cfSockets) {
          try { ws.close(); } catch (_) {}
        }
      }
    });

    const elapsed = Math.round(performance.now() - t0);
    console.log(`\nAll ${passed} E2E suites passed in ${elapsed}ms.`);
  } finally {
    if (proc) await stopServer(proc.child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
