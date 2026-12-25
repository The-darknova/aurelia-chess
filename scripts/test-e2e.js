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
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const WebSocket = require('ws');
const { Chess } = require('chess.js');

const { chooseBestMove, evaluateFenFast, classifyMoveQuality } = require('../server/engine');
const { buildGamePgn } = require('../server/store');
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

    // 2. Security headers, HSTS, scoped CORS, strict CSP, and baseline HTML a11y hooks (#11)
    await step('Security headers, HSTS, scoped CORS, strict CSP, hidden x-powered-by, and HTML a11y hooks', async () => {
      const root = await req('GET', '/');
      assert.strictEqual(root.status, 200);
      assert.strictEqual(root.headers['x-powered-by'], undefined);
      assert.strictEqual(root.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(root.headers['x-frame-options'], 'DENY');
      assert.strictEqual(root.headers['referrer-policy'], 'no-referrer');
      assert.strictEqual(root.headers['strict-transport-security'], undefined);
      assert.strictEqual(root.headers['access-control-allow-origin'], undefined);
      assert.ok(/<a[^>]+href="#app"[^>]+class="skip-link"[^>]*>Skip to main content<\/a>/.test(root.text), 'Missing skip-to-content link targeting #app');
      assert.ok(/<main[^>]+id="app"[^>]+tabindex="-1"/.test(root.text), '#app must accept programmatic focus for skip link');
      assert.ok(/id="toasts"[^>]+role="status"[^>]+aria-live="polite"/.test(root.text), '#toasts must have role="status" and aria-live="polite"');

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

    // 7. OpenAPI spec + MCP stdio ping/tools/list/create (#10, #14)
    await step('OpenAPI & MCP advertise bullet timeControl + fen, and MCP handles ping', async () => {
      const expectedTcs = ['unlimited', 'bullet', 'blitz', 'rapid', 'classical'];
      const spec = await req('GET', '/api/openapi.json');
      assert.strictEqual(spec.status, 200);
      const apiProps = spec.data.paths['/api/games'].post.requestBody.content['application/json'].schema.properties;
      assert.deepStrictEqual(apiProps.timeControl.enum, expectedTcs);
      assert.strictEqual(apiProps.fen.type, 'string');
      assert.ok(spec.data.paths['/api/games'].post.responses['400']);

      const mcpInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'chess_create_game', arguments: { mode: 'agent_vs_agent', timeControl: 'bullet', whiteName: 'McpBulletW', blackName: 'McpBulletB' } },
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'chess_create_game', arguments: { mode: 'agent_vs_agent', fen: '4k3/8/8/8/8/8/3Q4/4K3 w - - 0 1', whiteName: 'McpFenW', blackName: 'McpFenB' } },
        }),
      ].join('\n') + '\n';

      const mcpRaw = execFileSync(process.execPath, [path.join(ROOT, 'mcp-server.js')], {
        input: mcpInput,
        env: { ...process.env, AURELIA_API_URL: `http://127.0.0.1:${PORT}` },
        encoding: 'utf8',
      });
      const mcpLines = mcpRaw.trim().split('\n').map((l) => JSON.parse(l));
      const pingResp = mcpLines.find((m) => m.id === 1);
      const listResp = mcpLines.find((m) => m.id === 2);
      const bulletResp = mcpLines.find((m) => m.id === 3);
      const fenResp = mcpLines.find((m) => m.id === 4);

      assert.deepStrictEqual(pingResp, { jsonrpc: '2.0', id: 1, result: {} });
      const createTool = listResp.result.tools.find((t) => t.name === 'chess_create_game');
      assert.deepStrictEqual(createTool.inputSchema.properties.timeControl.enum, expectedTcs);
      assert.strictEqual(createTool.inputSchema.properties.fen.type, 'string');

      assert.ok(!bulletResp.result.isError);
      const bulletGame = JSON.parse(bulletResp.result.content[0].text);
      assert.strictEqual(bulletGame.game.timeControl.label, 'Bullet 1+1');
      assert.strictEqual(bulletGame.game.timeControl.initialMs, 60000);
      assert.strictEqual(bulletGame.unrated, false);

      assert.ok(!fenResp.result.isError);
      const fenGame = JSON.parse(fenResp.result.content[0].text);
      assert.strictEqual(fenGame.unrated, true);
      assert.strictEqual(fenGame.game.fen, '4k3/8/8/8/8/8/3Q4/4K3 w - - 0 1');

      assert.strictEqual((await req('DELETE', `/api/games/${bulletGame.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${fenGame.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
    });

    // 8. Custom starting FEN validation, state, takeback, and unrated Elo persistence (#14)
    let customFenId = null;
    let customFenTokens = null;
    let lbBeforeRestart = null;
    const customFenPos = '4k3/8/8/8/8/8/3R4/4K3 w - - 0 1';
    await step('Custom starting FEN validation, starting state, takeback, and 10+ ply unrated setup', async () => {
      const badStr = await req('POST', '/api/games', { fen: 'not-a-fen' });
      assert.strictEqual(badStr.status, 400);
      assert.ok(badStr.data?.error && /FEN/i.test(badStr.data.error));

      const badType = await req('POST', '/api/games', { fen: 12345 });
      assert.strictEqual(badType.status, 400);

      const noKing = await req('POST', '/api/games', { fen: '8/8/8/8/8/8/8/8 w - - 0 1' });
      assert.strictEqual(noKing.status, 400);

      const alreadyMate = await req('POST', '/api/games', { fen: '4k3/4Q3/4K3/8/8/8/8/8 b - - 0 1' });
      assert.strictEqual(alreadyMate.status, 400);

      const stdFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
      const stdGame = await req('POST', '/api/games', { mode: 'agent_vs_agent', fen: stdFen, whiteName: 'StdW', blackName: 'StdB' });
      assert.strictEqual(stdGame.status, 201);
      assert.strictEqual(stdGame.data.unrated, false);
      assert.strictEqual(stdGame.data.game.unrated, false);
      assert.strictEqual((await req('DELETE', `/api/games/${stdGame.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      lbBeforeRestart = (await req('GET', '/api/leaderboard')).data.leaderboard;

      const blackToMoveFen = '4k3/8/8/8/8/8/3Q4/4K3 b - - 0 1';
      const bFirst = await req('POST', '/api/games', { mode: 'agent_vs_agent', fen: blackToMoveFen, whiteName: 'BFirstW', blackName: 'BFirstB' });
      assert.strictEqual(bFirst.status, 201);
      assert.strictEqual(bFirst.data.unrated, true);
      const bState = await req('GET', `/api/games/${bFirst.data.id}/state`);
      assert.strictEqual(bState.data.fen, blackToMoveFen);
      assert.strictEqual(bState.data.startFen, blackToMoveFen);
      assert.strictEqual(bState.data.turn, 'black');
      assert.strictEqual(bState.data.unrated, true);
      assert.strictEqual((await req('DELETE', `/api/games/${bFirst.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      const cf = await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        fen: customFenPos,
        whiteName: 'FenUnratedW',
        blackName: 'FenUnratedB',
      });
      assert.strictEqual(cf.status, 201);
      assert.strictEqual(cf.data.unrated, true);
      assert.strictEqual(cf.data.game.fen, customFenPos);
      assert.strictEqual(cf.data.game.startFen, customFenPos);
      customFenId = cf.data.id;
      customFenTokens = { w: cf.data.whiteToken, b: cf.data.blackToken };

      const st = await req('GET', `/api/games/${customFenId}/state`);
      assert.strictEqual(st.status, 200);
      assert.strictEqual(st.data.fen, customFenPos);
      assert.strictEqual(st.data.startFen, customFenPos);
      assert.strictEqual(st.data.unrated, true);

      // Verify takeback replays cleanly from custom startFen
      assert.strictEqual((await req('POST', `/api/games/${customFenId}/move`, { move: 'Rd3' }, { 'x-seat-token': customFenTokens.w })).status, 200);
      const tb = await req('POST', `/api/games/${customFenId}/takeback`, {}, { 'x-seat-token': customFenTokens.w });
      assert.strictEqual(tb.status, 200);
      assert.strictEqual(tb.data.game.fen, customFenPos);
      assert.strictEqual(tb.data.game.moveCount, 0);

      // Play 10 plies so Elo anti-farming 10-ply gate is passed and only unrated guard prevents Elo change
      const seq = [
        ['w', 'Rd3'], ['b', 'Ke7'],
        ['w', 'Kd2'], ['b', 'Ke6'],
        ['w', 'Rd4'], ['b', 'Ke5'],
        ['w', 'Kd3'], ['b', 'Ke6'],
        ['w', 'Re4+'], ['b', 'Kd5'],
      ];
      for (const [side, mv] of seq) {
        const mr = await req('POST', `/api/games/${customFenId}/move`, { move: mv }, { 'x-seat-token': customFenTokens[side] });
        assert.strictEqual(mr.status, 200, `Move ${mv} failed: ${mr.text}`);
      }
    });

    // 9. Rate limiting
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

    // 10. SQLite restart persistence & custom-FEN unrated Elo guard
    await step('SQLite WAL persistence and custom-FEN unrated Elo across server restart', async () => {
      await stopServer(proc.child);
      proc = await startServer(tmpDir);
      const after = await req('GET', `/api/games/${persistId}`);
      assert.strictEqual(after.status, 200);
      assert.strictEqual(after.data.moveCount, 1);
      assert.strictEqual(after.data.lastMove.san, 'd4');
      assert.strictEqual(after.data.lastMove.thought, 'SQLite WAL test');

      const cfAfter = await req('GET', `/api/games/${customFenId}/state`);
      assert.strictEqual(cfAfter.status, 200);
      assert.strictEqual(cfAfter.data.unrated, true);
      assert.strictEqual(cfAfter.data.startFen, customFenPos);
      assert.strictEqual(cfAfter.data.ply, 10);

      const resignCf = await req('POST', `/api/games/${customFenId}/resign`, {}, { 'x-seat-token': customFenTokens.b });
      assert.strictEqual(resignCf.status, 200);
      assert.strictEqual(resignCf.data.game.winner, 'white');
      assert.ok(resignCf.data.game.pgn.includes('[SetUp "1"]'), 'Custom-FEN PGN must include [SetUp "1"]');
      assert.ok(resignCf.data.game.pgn.includes(`[FEN "${customFenPos}"]`), 'Custom-FEN PGN must include starting [FEN]');

      const lbAfter = (await req('GET', '/api/leaderboard')).data.leaderboard;
      assert.ok(!lbAfter.some((p) => p.name === 'FenUnratedW' || p.name === 'FenUnratedB'), 'Custom-FEN game must not create leaderboard entries after restart');
      assert.deepStrictEqual(lbAfter, lbBeforeRestart);
    });

    // 11. Issue #4: Threefold repetition draw + full PGN headers/movelist
    await step('Threefold repetition draw and full PGN generation (#4)', async () => {
      const g = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'RepWhite',
        blackName: 'RepBlack',
        title: 'Repetition Check',
      })).data;
      const seq = ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8'];
      let lastRes = null;
      for (let i = 0; i < seq.length; i++) {
        lastRes = await req('POST', `/api/games/${g.id}/move`, { move: seq[i] }, {
          'x-seat-token': i % 2 === 0 ? g.whiteToken : g.blackToken,
        });
        assert.strictEqual(lastRes.status, 200);
      }
      const fin = (await req('GET', `/api/games/${g.id}`)).data;
      assert.strictEqual(fin.status, 'finished');
      assert.strictEqual(fin.endReason, 'repetition');
      assert.strictEqual(fin.result, '1/2-1/2');
      assert.strictEqual(fin.isDraw, true);
      assert.strictEqual(fin.moveCount, 8);
      assert.ok(fin.pgn.includes('[Event "Repetition Check"]'));
      assert.ok(fin.pgn.includes('[Site "Aurelia Chess"]'));
      assert.ok(fin.pgn.includes('[Date "'));
      assert.ok(fin.pgn.includes('[White "RepWhite"]'));
      assert.ok(fin.pgn.includes('[Black "RepBlack"]'));
      assert.ok(fin.pgn.includes('[Result "1/2-1/2"]'));
      assert.ok(!fin.pgn.includes('[SetUp "1"]'));
      assert.ok(!fin.pgn.includes('[FEN "'));
      assert.ok(fin.pgn.includes('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 1/2-1/2'));

      // Custom FEN PGN includes SetUp and FEN headers and handles Black-to-move numbering
      const customPgn = buildGamePgn({
        title: 'Custom End',
        initialFen: '8/8/6q1/8/8/7K/5k2/8 b - - 3 84',
        createdAt: '2026-12-25T00:00:00.000Z',
        players: { white: { name: 'W' }, black: { name: 'B' } },
        result: '0-1',
        moveHistory: [{ san: 'Qh5#', color: 'b' }],
      });
      assert.ok(customPgn.includes('[SetUp "1"]'));
      assert.ok(customPgn.includes('[FEN "8/8/6q1/8/8/7K/5k2/8 b - - 3 84"]'));
      assert.ok(customPgn.includes('84... Qh5# 0-1'));
    });

    // 12. Issue #5: Engine leaderboard slug alignment, self-play skip, and idempotent migration
    await step('Engine leaderboard slug alignment, self-play skip & legacy migration (#5)', async () => {
      const g = (await req('POST', '/api/games', {
        mode: 'agent_vs_engine',
        agentSide: 'white',
        agentName: 'SlugTester',
        engineLevel: 'club',
      })).data;
      const whitePlan = ['e4', 'Nf3', 'Nc3', 'Bc4', 'd3', 'O-O'];
      for (const desired of whitePlan) {
        let st = null;
        for (let t = 0; t < 50; t++) {
          st = (await req('GET', `/api/games/${g.id}/state`)).data;
          if (st.turn === 'white' || st.status === 'finished') break;
          await new Promise((r) => setTimeout(r, 80));
        }
        if (st.status === 'finished') break;
        const mv = st.legalMoves.includes(desired) ? desired : st.legalMoves[0];
        const r = await req('POST', `/api/games/${g.id}/move`, { move: mv }, { 'x-seat-token': g.agentToken });
        assert.strictEqual(r.status, 200);
      }
      for (let t = 0; t < 50; t++) {
        const st = (await req('GET', `/api/games/${g.id}/state`)).data;
        if (st.ply >= 10 || st.status === 'finished') break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const stBeforeResign = (await req('GET', `/api/games/${g.id}/state`)).data;
      assert.ok(stBeforeResign.ply >= 10, `Expected >=10 plies, got ${stBeforeResign.ply}`);
      if (stBeforeResign.status !== 'finished') {
        assert.strictEqual((await req('POST', `/api/games/${g.id}/resign`, {}, { 'x-seat-token': g.agentToken })).status, 200);
      }

      const lb = (await req('GET', '/api/leaderboard')).data.leaderboard;
      const clubRows = lb.filter((p) => p.name === 'Aurelia Club');
      assert.strictEqual(clubRows.length, 1, `Expected 1 Aurelia Club row, found: ${JSON.stringify(clubRows)}`);
      assert.strictEqual(clubRows[0].id, 'engine-club');
      assert.strictEqual(clubRows[0].games, 19);

      // Self-play with identical name skips Elo/stats updates
      const self = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'MirrorBot',
        blackName: 'MirrorBot',
      })).data;
      const selfMoves = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'd3', 'Nf6', 'c3', 'd6'];
      for (let i = 0; i < selfMoves.length; i++) {
        assert.strictEqual((await req('POST', `/api/games/${self.id}/move`, { move: selfMoves[i] }, {
          'x-seat-token': i % 2 === 0 ? self.whiteToken : self.blackToken,
        })).status, 200);
      }
      assert.strictEqual((await req('POST', `/api/games/${self.id}/resign`, {}, { 'x-seat-token': self.blackToken })).status, 200);
      const lbAfterSelf = (await req('GET', '/api/leaderboard')).data.leaderboard;
      assert.ok(!lbAfterSelf.some((p) => p.name === 'MirrorBot'), 'Self-play must skip leaderboard/Elo mutation');

      // One-time idempotent startup migration merges legacy engine-aurelia-* into engine-*
      const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-mig-'));
      try {
        const runMigCheck = (script) => new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['-e', script], {
            env: { ...process.env, AURELIA_DATA_DIR: migDir },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (d) => { out += d; });
          child.stderr.on('data', (d) => { err += d; });
          child.once('exit', (code) => {
            if (code === 0) resolve(out.trim());
            else reject(new Error(`Migration subprocess exited ${code}: ${err}`));
          });
        });

        await runMigCheck(`
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          s.db.prepare("INSERT INTO leaderboard (id,name,type,model,elo,wins,draws,losses,total_think_ms,moves,color) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run('engine-aurelia-club','Aurelia Club','engine','AlphaBeta d2',1294,0,0,1,1400,20,'#8fa998');
          s.db.prepare("INSERT INTO leaderboard (id,name,type,model,elo,wins,draws,losses,total_think_ms,moves,color) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run('engine-aurelia-custom','Aurelia Custom','engine','AlphaBeta',1312,1,0,0,500,15,'#8fa998');
          s.close();
        `);
        const out1 = await runMigCheck(`
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          const lb = s.getLeaderboard();
          s.close();
          console.log(JSON.stringify(lb));
        `);
        assert.ok(out1.includes('Merged 2 legacy engine-aurelia-*'), `Expected migration log, got: ${out1}`);
        const lb1 = JSON.parse(out1.split('\n').pop());
        assert.ok(!lb1.some((p) => p.id.startsWith('engine-aurelia-')));
        const mergedClub = lb1.find((p) => p.id === 'engine-club');
        assert.strictEqual(mergedClub.elo, 1314);
        assert.strictEqual(mergedClub.losses, 10);
        assert.strictEqual(mergedClub.games, 19);
        assert.strictEqual(mergedClub.moves, 410);
        assert.strictEqual(mergedClub.totalThinkMs, 6600);
        assert.ok(lb1.some((p) => p.id === 'engine-custom' && p.elo === 1312));

        // Re-running startup migration is strictly idempotent
        const out2 = await runMigCheck(`
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          const lb = s.getLeaderboard();
          s.close();
          console.log(JSON.stringify(lb));
        `);
        assert.ok(!out2.includes('Merged '), 'Second startup must not merge anything');
        const mergedClub2 = JSON.parse(out2.split('\n').pop()).find((p) => p.id === 'engine-club');
        assert.deepStrictEqual(mergedClub2, mergedClub);
      } finally {
        fs.rmSync(migDir, { recursive: true, force: true });
      }
    });

    // 13. Issue #6: Takeback guards, idempotent Elo recording, engine rescheduling & PGN sync
    await step('Takeback rejected on finished/showcase, idempotent Elo, and engine reschedule (#6)', async () => {
      assert.strictEqual((await req('POST', '/api/games/opera1858/takeback', {})).status, 400);

      const g = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'TbGuardW',
        blackName: 'TbGuardB',
      })).data;
      const moves = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'd3', 'Nf6', 'c3', 'd6'];
      for (let i = 0; i < moves.length; i++) {
        assert.strictEqual((await req('POST', `/api/games/${g.id}/move`, { move: moves[i] }, {
          'x-seat-token': i % 2 === 0 ? g.whiteToken : g.blackToken,
        })).status, 200);
      }
      assert.strictEqual((await req('POST', `/api/games/${g.id}/resign`, {}, { 'x-seat-token': g.blackToken })).status, 200);
      const lbBefore = (await req('GET', '/api/leaderboard')).data.leaderboard.find((p) => p.name === 'TbGuardW');
      assert.strictEqual(lbBefore.wins, 1);
      assert.strictEqual(lbBefore.elo, 1512);

      // Finished game takeback rejected with 400
      assert.strictEqual((await req('POST', `/api/games/${g.id}/takeback`, {}, { 'x-seat-token': g.whiteToken })).status, 400);

      // Direct Store.recordResult() call is strictly idempotent even with a stale eloRecorded=false copy
      const checkEloIdem = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', `
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          const game = s.getGame(${JSON.stringify(g.id)});
          const res1 = s.recordResult(game);
          const stale = { ...game, eloRecorded: false };
          const res2 = s.recordResult(stale);
          const row = s.getLeaderboard().find((p) => p.name === 'TbGuardW');
          const persisted = s.db.prepare('SELECT elo_recorded FROM games WHERE id = ?').get(${JSON.stringify(g.id)});
          s.close();
          console.log(JSON.stringify({ res1, res2, wins: row.wins, elo: row.elo, eloRecorded: persisted.elo_recorded }));
        `], { env: { ...process.env, AURELIA_DATA_DIR: tmpDir }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.once('exit', (code) => code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err)));
      });
      assert.deepStrictEqual(checkEloIdem, { res1: false, res2: false, wins: 1, elo: 1512, eloRecorded: 1 });

      // Takeback leaving engine to move triggers maybeScheduleEngineMove and updates PGN
      const eng = (await req('POST', '/api/games', {
        mode: 'agent_vs_engine',
        agentSide: 'black',
        agentName: 'TbEngBlack',
        engineLevel: 'casual',
      })).data;
      let st1 = null;
      for (let t = 0; t < 40; t++) {
        st1 = (await req('GET', `/api/games/${eng.id}/state`)).data;
        if (st1.ply === 1) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.strictEqual(st1.ply, 1);
      const tbEng = await req('POST', `/api/games/${eng.id}/takeback`, {}, { 'x-seat-token': eng.agentToken });
      assert.strictEqual(tbEng.status, 200);
      assert.strictEqual(tbEng.data.game.moveCount, 0);
      assert.ok(tbEng.data.game.pgn.endsWith('\n\n*'), `Expected empty PGN after takeback, got: ${tbEng.data.game.pgn}`);

      let st2 = null;
      for (let t = 0; t < 40; t++) {
        st2 = (await req('GET', `/api/games/${eng.id}/state`)).data;
        if (st2.ply >= 1) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.strictEqual(st2.ply, 1, 'Engine must reschedule and replay after takeback');
    });

    // 14. Issue #7: Move-0 clock stability, pre-mutation timeout flagging, and active sweeper
    await step('Move-0 clock stability, post-flag move not committed, and timeout sweeper (#7)', async () => {
      // Move-0 clock must not tick
      const clk0 = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'ClkW0',
        blackName: 'ClkB0',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual(clk0.game.clocks.white, 60000);
      assert.strictEqual(clk0.game.clocks.black, 60000);
      await new Promise((r) => setTimeout(r, 600));
      const clk0After = (await req('GET', `/api/games/${clk0.id}`)).data;
      assert.strictEqual(clk0After.moveCount, 0);
      assert.strictEqual(clk0After.clocks.white, 60000);
      assert.strictEqual(clk0After.clocks.black, 60000);

      // Post-flag move check: create timed game, play 2 plies, expire White clock in DB, restart, submit move
      const gPost = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'FlagW',
        blackName: 'FlagB',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gPost.id}/move`, { move: 'e4' }, { 'x-seat-token': gPost.whiteToken })).status, 200);
      const afterE5 = (await req('POST', `/api/games/${gPost.id}/move`, { move: 'e5' }, { 'x-seat-token': gPost.blackToken })).data.game;
      assert.strictEqual(afterE5.moveCount, 2);

      // Also prepare games for the active timeout sweeper and expired-clock takeback guard
      const gSweep = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'SweepW',
        blackName: 'SweepB',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gSweep.id}/move`, { move: 'd4' }, { 'x-seat-token': gSweep.whiteToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${gSweep.id}/move`, { move: 'd5' }, { 'x-seat-token': gSweep.blackToken })).status, 200);

      const gTbExp = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'TbExpW',
        blackName: 'TbExpB',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gTbExp.id}/move`, { move: 'c4' }, { 'x-seat-token': gTbExp.whiteToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${gTbExp.id}/move`, { move: 'c5' }, { 'x-seat-token': gTbExp.blackToken })).status, 200);

      await stopServer(proc.child);
      const db = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      const postTick = Date.now() - 2000;
      const expiredClocks = JSON.stringify({ white: 200, black: 60000, lastTickAt: postTick });
      db.prepare('UPDATE games SET clocks_json = ?, clock_deadline_ms = ? WHERE id = ?').run(expiredClocks, postTick + 200, gPost.id);
      db.close();

      proc = await startServer(tmpDir);
      const postFlag = await req('POST', `/api/games/${gPost.id}/move`, { move: 'Nf3' }, { 'x-seat-token': gPost.whiteToken });
      assert.strictEqual(postFlag.status, 200);
      assert.strictEqual(postFlag.data.timedOut, true);
      assert.strictEqual(postFlag.data.game.status, 'finished');
      assert.strictEqual(postFlag.data.game.endReason, 'timeout');
      assert.strictEqual(postFlag.data.game.winner, 'black');
      assert.strictEqual(postFlag.data.game.result, '0-1');
      assert.strictEqual(postFlag.data.game.moveCount, 2, 'Post-flag move must not be committed');
      assert.strictEqual(postFlag.data.game.fen, afterE5.fen);
      assert.ok(!postFlag.data.game.pgn.includes('Nf3'));
      assert.ok(postFlag.data.game.pgn.includes('0-1'));

      // Expired-clock takeback must return 400 and flag the game instead of erasing timeout
      await stopServer(proc.child);
      const dbTb = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      const tbTick = Date.now() - 2000;
      const expiredTb = JSON.stringify({ white: 100, black: 60000, lastTickAt: tbTick });
      dbTb.prepare('UPDATE games SET clocks_json = ?, clock_deadline_ms = ? WHERE id = ?').run(expiredTb, tbTick + 100, gTbExp.id);
      dbTb.close();

      proc = await startServer(tmpDir);
      const tbExp = await req('POST', `/api/games/${gTbExp.id}/takeback`, {}, { 'x-seat-token': gTbExp.whiteToken });
      assert.strictEqual(tbExp.status, 400);
      assert.strictEqual(tbExp.data.endReason, 'timeout');
      assert.strictEqual(tbExp.data.game.status, 'finished');
      assert.strictEqual(tbExp.data.game.winner, 'black');
      assert.strictEqual(tbExp.data.game.result, '0-1');
      assert.strictEqual(tbExp.data.game.moveCount, 2, 'Expired-clock takeback must not rewind moves');
      assert.strictEqual(tbExp.data.game.clocks.white, 0);

      // Active timeout sweeper flags expired game even with zero incoming moves
      await stopServer(proc.child);
      const db2 = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      const sweepTick = Date.now() - 2000;
      const expiredSweep = JSON.stringify({ white: 200, black: 60000, lastTickAt: sweepTick });
      db2.prepare('UPDATE games SET clocks_json = ?, clock_deadline_ms = ? WHERE id = ?').run(expiredSweep, sweepTick + 200, gSweep.id);
      db2.close();

      proc = await startServer(tmpDir);
      const wsSwept = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${gSweep.id}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for game:update timeout broadcast'));
        }, 3500);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.event === 'game:update' && msg.payload?.game?.status === 'finished') {
            clearTimeout(timer);
            ws.close();
            resolve(msg.payload.game);
          }
        });
        ws.on('error', (err) => { clearTimeout(timer); reject(err); });
      });
      const swept = (await req('GET', `/api/games/${gSweep.id}`)).data;
      assert.strictEqual(wsSwept.endReason, 'timeout');
      assert.strictEqual(swept.status, 'finished', 'Timeout sweeper must flag expired active game');
      assert.strictEqual(swept.endReason, 'timeout');
      assert.strictEqual(swept.winner, 'black');
      assert.strictEqual(swept.result, '0-1');
      assert.strictEqual(swept.moveCount, 2);
      assert.strictEqual(swept.clocks.white, 0);
    });

    // 15. Trusted client IP extraction & spoofed X-Forwarded-For resistance under TRUST_PROXY=1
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

    // 9. robots.txt, SPA route status codes, and 404 handling (#8, #26)
    await step('robots.txt, SPA route allowlist, and 404 responses (#8, #26)', async () => {
      const origin = `http://127.0.0.1:${PORT}`;
      const robots = await req('GET', '/robots.txt');
      assert.strictEqual(robots.status, 200);
      assert.ok(robots.headers['content-type'].includes('text/plain'));
      assert.ok(robots.text.includes('User-agent: *'));
      assert.ok(robots.text.includes('Allow: /'));
      assert.ok(robots.text.includes('Disallow: /api/'));
      assert.ok(robots.text.includes(`Sitemap: ${origin}/sitemap.xml`));
      const robotsHead = await req('HEAD', '/robots.txt');
      assert.strictEqual(robotsHead.status, 200);
      assert.ok(robotsHead.headers['content-type'].includes('text/plain'));

      const home = await req('GET', '/');
      assert.strictEqual(home.status, 200);
      assert.ok(home.headers['content-type'].includes('text/html'));

      for (const route of ['/connect', '/rankings', '/history', '/game/opera1858']) {
        const res = await req('GET', route);
        assert.strictEqual(res.status, 200, `Expected 200 for ${route}`);
        assert.ok(res.headers['content-type'].includes('text/html'), `Expected text/html for ${route}`);
      }

      const missingPage = await req('GET', '/does-not-exist', null, { 'If-None-Match': home.headers.etag });
      assert.strictEqual(missingPage.status, 404);
      assert.ok(missingPage.headers['content-type'].includes('text/html'));
      assert.ok(missingPage.text.includes('<!DOCTYPE html>'));

      const missingGame = await req('GET', '/game/nonexistent-id', null, { 'If-None-Match': home.headers.etag });
      assert.strictEqual(missingGame.status, 404);
      assert.ok(missingGame.headers['content-type'].includes('text/html'));
      assert.ok(missingGame.text.includes('<!DOCTYPE html>'));
      assert.ok(missingGame.text.includes('<meta name="robots" content="noindex" />'));
      assert.ok(!missingGame.text.includes('rel="canonical"'));

      const badEncodedGame = await req('GET', '/game/bad%E0%A4%A');
      assert.strictEqual(badEncodedGame.status, 404);
      assert.ok(badEncodedGame.headers['content-type'].includes('text/html'));
      assert.ok(badEncodedGame.text.includes('<!DOCTYPE html>'));

      for (const missingAsset of ['/missing.js', '/missing.css']) {
        const res = await req('GET', missingAsset);
        assert.strictEqual(res.status, 404, `Expected 404 for ${missingAsset}`);
        assert.ok(res.headers['content-type'].includes('text/plain'), `Expected text/plain 404 for ${missingAsset}`);
      }

      const missingApi = await req('GET', '/api/does-not-exist');
      assert.strictEqual(missingApi.status, 404);
    });

    // 10. Open Graph, Twitter Card, and theme-color metadata (#12, #26)
    await step('Open Graph, Twitter Card, canonical, and theme-color meta tags (#12, #26)', async () => {
      const origin = `http://127.0.0.1:${PORT}`;
      const home = await req('GET', '/');
      assert.strictEqual(home.status, 200);
      assert.ok(home.text.includes('<meta name="theme-color" content="#181512" />'));
      assert.ok(home.text.includes('property="og:title"'));
      assert.ok(home.text.includes('property="og:description"'));
      assert.ok(home.text.includes('property="og:type" content="website"'));
      assert.ok(home.text.includes('property="og:site_name" content="Aurelia Chess"'));
      assert.ok(home.text.includes(`<meta property="og:url" content="${origin}/" />`));
      assert.ok(home.text.includes(`<link rel="canonical" href="${origin}/" />`));
      assert.ok(home.text.includes('name="twitter:card" content="summary_large_image"'));
      assert.ok(home.text.includes('name="twitter:title"'));
      assert.ok(home.text.includes('name="twitter:description"'));

      const escapedOrigin = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ogImg = home.text.match(new RegExp(`property="og:image" content="(${escapedOrigin}(\\/assets\\/hero-chess\\.[0-9a-f]{10}\\.jpg))"`));
      const twImg = home.text.match(new RegExp(`name="twitter:image" content="(${escapedOrigin}\\/assets\\/hero-chess\\.[0-9a-f]{10}\\.jpg)"`));
      assert.ok(ogImg && twImg && ogImg[1] === twImg[1], 'Expected absolute hashed hero-chess.jpg in og:image and twitter:image');
      const imgRes = await req('GET', ogImg[2]);
      assert.strictEqual(imgRes.status, 200);
      assert.strictEqual(imgRes.headers['content-type'], 'image/jpeg');

      for (const route of ['/connect', '/rankings', '/history']) {
        const res = await req('GET', route);
        assert.strictEqual(res.status, 200);
        assert.ok(res.text.includes(`<meta property="og:url" content="${origin}${route}" />`), `Missing og:url on ${route}`);
        assert.ok(res.text.includes(`<link rel="canonical" href="${origin}${route}" />`), `Missing canonical on ${route}`);
      }
    });

    // 10b. sitemap.xml, dynamic game OG metadata, XSS escaping, and unlisted privacy (#26)
    await step('sitemap.xml, dynamic game OG metadata, XSS escaping, and unlisted privacy (#26)', async () => {
      const origin = `http://127.0.0.1:${PORT}`;

      // Create a public listed game with HTML/attribute XSS and '$' replacement chars, then finish it
      const xssTitle = 'Match "A" & <script>x</script> $&';
      const xssWhite = "W's <img src=x>";
      const xssBlack = 'B & Co';
      const listed = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        title: xssTitle,
        whiteName: xssWhite,
        blackName: xssBlack,
        unlisted: false,
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${listed.id}/resign`, {}, { 'x-seat-token': listed.whiteToken })).status, 200);

      // Create an unlisted game with sentinel strings and finish it
      const unlisted = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        title: 'SecretUnlistedTitle999',
        whiteName: 'SecretWhiteAgent999',
        blackName: 'SecretBlackAgent999',
        unlisted: true,
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${unlisted.id}/resign`, {}, { 'x-seat-token': unlisted.whiteToken })).status, 200);

      // Verify /sitemap.xml (200 application/xml, valid structure, public routes + listed finished games, no unlisted)
      const sm = await req('GET', '/sitemap.xml');
      assert.strictEqual(sm.status, 200);
      assert.ok(sm.headers['content-type'].includes('application/xml'), `Unexpected content-type: ${sm.headers['content-type']}`);
      assert.ok(sm.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
      assert.ok(sm.text.trimEnd().endsWith('</urlset>'));
      const openUrls = (sm.text.match(/<url>/g) || []).length;
      const closeUrls = (sm.text.match(/<\/url>/g) || []).length;
      assert.ok(openUrls >= 5 && openUrls === closeUrls, 'Mismatched <url> elements in sitemap.xml');
      const locs = Array.from(sm.text.matchAll(/<loc>([^<]+)<\/loc>/g), (m) => m[1]);
      assert.strictEqual(locs.length, openUrls, 'Every <url> must contain a clean <loc>');
      for (const expectedPath of ['/', '/connect', '/rankings', '/history', '/game/opera1858', `/game/${listed.id}`]) {
        assert.ok(locs.includes(`${origin}${expectedPath}`), `Missing ${expectedPath} in sitemap.xml`);
      }
      assert.ok(!sm.text.includes(unlisted.id), 'Unlisted game must not appear in sitemap.xml');
      const listedBlock = sm.text.match(new RegExp(`<url>\\s*<loc>${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/game/${listed.id}</loc>[\\s\\S]*?</url>`))?.[0] || '';
      assert.ok(listedBlock.includes('<lastmod>'), 'Finished game entry should include <lastmod>');

      const smHead = await req('HEAD', '/sitemap.xml');
      assert.strictEqual(smHead.status, 200);
      assert.ok(smHead.headers['content-type'].includes('application/xml'));

      // Verify /game/opera1858 match-specific OG/Twitter/canonical tags
      const opera = await req('GET', '/game/opera1858');
      assert.strictEqual(opera.status, 200);
      assert.ok(opera.text.includes(`<meta property="og:url" content="${origin}/game/opera1858" />`));
      assert.ok(opera.text.includes(`<link rel="canonical" href="${origin}/game/opera1858" />`));
      const operaOgImg = opera.text.match(/property="og:image" content="([^"]+)"/)?.[1];
      const operaTwImg = opera.text.match(/name="twitter:image" content="([^"]+)"/)?.[1];
      assert.ok(operaOgImg && operaOgImg === operaTwImg && operaOgImg.startsWith(`${origin}/assets/hero-chess.`));
      assert.ok(opera.text.includes('<meta property="og:title" content="The Opera House Classic: Paul Morphy AI vs Brunswick Gambit - Aurelia Chess" />'));
      assert.ok(opera.text.includes('<meta name="twitter:title" content="The Opera House Classic: Paul Morphy AI vs Brunswick Gambit - Aurelia Chess" />'));
      assert.ok(opera.text.includes('<title>The Opera House Classic: Paul Morphy AI vs Brunswick Gambit - Aurelia Chess</title>'));
      assert.ok(/property="og:description" content="[^"]*1-0[^"]*checkmate[^"]*"/.test(opera.text));
      assert.ok(/name="twitter:description" content="[^"]*1-0[^"]*checkmate[^"]*"/.test(opera.text));
      assert.ok(!opera.text.includes('noindex'));

      // Verify HTML escaping and '$' replacement safety on listed game
      const listedPage = await req('GET', `/game/${listed.id}`);
      assert.strictEqual(listedPage.status, 200);
      assert.ok(!listedPage.text.includes('<script>x</script>'), 'Unescaped script tag leaked into HTML');
      assert.ok(!listedPage.text.includes('<img src=x>'), 'Unescaped img tag leaked into HTML');
      assert.ok(listedPage.text.includes('&quot;A&quot; &amp; &lt;script&gt;x&lt;/script&gt; $&amp;'), 'Expected HTML-escaped title with literal $&');
      assert.ok(listedPage.text.includes('W&#39;s &lt;img src=x&gt; vs B &amp; Co'), 'Expected HTML-escaped player names');
      assert.strictEqual((listedPage.text.match(/property="og:title"/g) || []).length, 1, 'Expected single og:title meta tag');

      // Verify unlisted game privacy: zero leak into <title> or <meta> tags
      const unlistedPage = await req('GET', `/game/${unlisted.id}`);
      assert.strictEqual(unlistedPage.status, 200);
      assert.ok(!unlistedPage.text.includes('SecretUnlistedTitle999'));
      assert.ok(!unlistedPage.text.includes('SecretWhiteAgent999'));
      assert.ok(!unlistedPage.text.includes('SecretBlackAgent999'));
      assert.ok(unlistedPage.text.includes('<meta property="og:title" content="Aurelia Chess - Chess Against a Different Mind" />'));
      assert.ok(unlistedPage.text.includes('<meta name="robots" content="noindex, nofollow" />'));
      assert.ok(!unlistedPage.text.includes('rel="canonical"'));
      assert.ok(!unlistedPage.text.includes('property="og:url"'));

      // Note: step 15 left the server running with TRUST_PROXY=1; verify sanitized X-Forwarded-* works under TRUST_PROXY=1
      const proxyHeaders = { 'X-Forwarded-Host': 'arena.example', 'X-Forwarded-Proto': 'https' };
      assert.ok((await req('GET', '/robots.txt', null, proxyHeaders)).text.includes('Sitemap: https://arena.example/sitemap.xml'));
      assert.ok((await req('GET', '/sitemap.xml', null, proxyHeaders)).text.includes('<loc>https://arena.example/game/opera1858</loc>'));
      assert.ok((await req('GET', '/game/opera1858', null, proxyHeaders)).text.includes('<link rel="canonical" href="https://arena.example/game/opera1858" />'));

      // Restart with default TRUST_PROXY=0 and verify spoofed X-Forwarded-Host is ignored
      await stopServer(proc.child);
      proc = await startServer(tmpDir);
      const spoofHeaders = { 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https' };
      const spoofRobots = await req('GET', '/robots.txt', null, spoofHeaders);
      assert.ok(!spoofRobots.text.includes('evil.example'));
      const spoofSm = await req('GET', '/sitemap.xml', null, spoofHeaders);
      assert.ok(!spoofSm.text.includes('evil.example'));
      const spoofGame = await req('GET', '/game/opera1858', null, spoofHeaders);
      assert.ok(!spoofGame.text.includes('evil.example'));
    });

    // 18. Draw offer, decline, accept, and validation (#13)
    await step('Draw offer, decline, accept, and validation (#13)', async () => {
      const g = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'DrawWhite',
        blackName: 'DrawBlack',
      })).data;
      assert.strictEqual(g.game.drawOffer, null);

      // Invalid action and accept without offer return 400
      assert.strictEqual((await req('POST', `/api/games/${g.id}/draw`, { action: 'bogus' }, { 'x-seat-token': g.whiteToken })).status, 400);
      assert.strictEqual((await req('POST', `/api/games/${g.id}/draw`, { action: 'accept' }, { 'x-seat-token': g.blackToken })).status, 400);

      // White offers draw; White cannot accept own offer
      const offered = await req('POST', `/api/games/${g.id}/draw`, { action: 'offer' }, { 'x-seat-token': g.whiteToken });
      assert.strictEqual(offered.status, 200);
      assert.strictEqual(offered.data.game.drawOffer, 'white');
      assert.strictEqual(offered.data.game.status, 'active');
      assert.strictEqual((await req('POST', `/api/games/${g.id}/draw`, { action: 'accept' }, { 'x-seat-token': g.whiteToken })).status, 400);

      // Black declines -> clears drawOffer, game remains active
      const declined = await req('POST', `/api/games/${g.id}/draw`, { action: 'decline' }, { 'x-seat-token': g.blackToken });
      assert.strictEqual(declined.status, 200);
      assert.strictEqual(declined.data.game.drawOffer, null);
      assert.strictEqual(declined.data.game.status, 'active');

      // White offers again -> Black accepts -> 1/2-1/2 draw_agreement
      assert.strictEqual((await req('POST', `/api/games/${g.id}/draw`, { action: 'offer' }, { 'x-seat-token': g.whiteToken })).status, 200);
      const accepted = await req('POST', `/api/games/${g.id}/draw`, { action: 'accept' }, { 'x-seat-token': g.blackToken });
      assert.strictEqual(accepted.status, 200);
      assert.strictEqual(accepted.data.game.status, 'finished');
      assert.strictEqual(accepted.data.game.result, '1/2-1/2');
      assert.strictEqual(accepted.data.game.endReason, 'draw_agreement');
      assert.strictEqual(accepted.data.game.drawOffer, null);
      assert.ok(accepted.data.game.pgn.includes('[Result "1/2-1/2"]'), 'Accepted draw PGN must include 1/2-1/2 result');
    });

    // 19. Override token authorization (#22) and dialog focus-trap / aria-live contracts (#28)
    await step('Override seat token scoping (#22) and modal/a11y bundle contracts (#28)', async () => {
      // human_vs_agent: human token scoped to human seat (409 on agent turn); active/creator token succeeds (200)
      const hva = (await req('POST', '/api/games', {
        mode: 'human_vs_agent',
        agentSide: 'black',
        humanName: 'OvHumanW',
        agentName: 'OvAgentB',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${hva.id}/move`, { move: 'e4' }, { 'x-seat-token': hva.humanToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${hva.id}/move`, { move: 'e5' }, { 'x-seat-token': hva.humanToken })).status, 409);
      assert.strictEqual((await req('POST', `/api/games/${hva.id}/move`, { move: 'e5' }, { 'x-seat-token': hva.blackToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${hva.id}/move`, { move: 'Nf3' }, { 'x-seat-token': hva.humanToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${hva.id}/move`, { move: 'Nc6' }, { 'x-seat-token': hva.creatorToken })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${hva.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      // human_vs_engine: human token rejected on engine turn (409); creatorToken override succeeds (200)
      const hve = (await req('POST', '/api/games', {
        mode: 'human_vs_engine',
        humanSide: 'white',
        humanName: 'OvHumanEng',
        engineLevel: 'master',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${hve.id}/move`, { move: 'e4' }, { 'x-seat-token': hve.humanToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${hve.id}/move`, { move: 'e5' }, { 'x-seat-token': hve.humanToken })).status, 409);
      assert.strictEqual((await req('POST', `/api/games/${hve.id}/move`, { move: 'e5' }, { 'x-seat-token': hve.creatorToken })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${hve.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      // Verify hashed frontend assets expose focus-trap, override, promotion Tab trap, and live announcements
      const home = await req('GET', '/');
      const appUrl = home.text.match(/src="(\/js\/app\.[0-9a-f]{10}\.js)"/)?.[1];
      const boardUrl = home.text.match(/src="(\/js\/board\.[0-9a-f]{10}\.js)"/)?.[1];
      assert.ok(appUrl && boardUrl, 'Expected hashed app.js and board.js references');

      const appJs = (await req('GET', appUrl)).text;
      assert.ok(appJs.includes('function trapFocus('), 'app.js must define trapFocus helper');
      assert.ok(appJs.includes('overrideMode && hasControlToken()'), 'app.js onMove must branch on overrideMode');
      assert.ok(appJs.includes('tokens?.[activeSide] || tokens?.creator'), 'app.js override must prefer active seat token or creator token');
      assert.ok(appJs.includes('offered a draw.'), 'app.js must announce draw offers');
      assert.ok(appJs.includes('declined the draw offer.'), 'app.js must announce draw declines');
      assert.ok(appJs.includes('Takeback:'), 'app.js must announce takebacks');
      assert.ok(appJs.includes('Premove queued:'), 'app.js must announce premove queued');
      assert.ok(appJs.includes('Premove cancelled.'), 'app.js must announce premove cancelled');

      const boardJs = (await req('GET', boardUrl)).text;
      assert.ok(boardJs.includes('askPromotion('), 'board.js must define askPromotion');
      assert.ok(boardJs.includes("e.key === 'Tab'"), 'board.js askPromotion must trap Tab');
      assert.ok(boardJs.includes('_activePromoCancel'), 'board.js must track active promo dialog cleanup');
      assert.ok(boardJs.includes('e.preventDefault();\n            this.attemptMove(this.selectedSq, sq);'), 'board.js click-to-move must prevent pointerdown focus shift from stealing promotion focus');
    });

    // 20. Issue #23: Expired-clock resign/draw guards and lobby:update broadcasts
    await step('Expired-clock resign/draw timeout guards and lobby:update broadcasts (#23)', async () => {
      // Restart with generous limits so earlier suites do not exhaust RL_CREATE/RL_MUTATE
      await stopServer(proc.child);
      proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });

      const gResignExp = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'ResignExpW',
        blackName: 'ResignExpB',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gResignExp.id}/move`, { move: 'e4' }, { 'x-seat-token': gResignExp.whiteToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${gResignExp.id}/move`, { move: 'e5' }, { 'x-seat-token': gResignExp.blackToken })).status, 200);

      const gDrawExp = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'DrawExpW',
        blackName: 'DrawExpB',
        timeControl: 'bullet',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gDrawExp.id}/move`, { move: 'd4' }, { 'x-seat-token': gDrawExp.whiteToken })).status, 200);
      assert.strictEqual((await req('POST', `/api/games/${gDrawExp.id}/move`, { move: 'd5' }, { 'x-seat-token': gDrawExp.blackToken })).status, 200);
      // Black offers a draw while clocks are still alive
      assert.strictEqual((await req('POST', `/api/games/${gDrawExp.id}/draw`, { action: 'offer' }, { 'x-seat-token': gDrawExp.blackToken })).status, 200);

      // Expire White clocks in SQLite directly (simulating the 1s pre-sweep window)
      await stopServer(proc.child);
      const dbExp = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      const pastTick = Date.now() - 2000;
      const expiredClk = JSON.stringify({ white: 100, black: 60000, lastTickAt: pastTick });
      // Set clock_deadline_ms slightly ahead so timeoutSweepInterval does not beat our immediate request
      dbExp.prepare('UPDATE games SET clocks_json = ?, clock_deadline_ms = ? WHERE id IN (?, ?)').run(expiredClk, Date.now() + 60000, gResignExp.id, gDrawExp.id);
      dbExp.close();

      proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });

      const resignExp = await req('POST', `/api/games/${gResignExp.id}/resign`, {}, { 'x-seat-token': gResignExp.whiteToken });
      assert.strictEqual(resignExp.status, 400);
      assert.strictEqual(resignExp.data.endReason, 'timeout');
      assert.strictEqual(resignExp.data.result, '0-1');
      assert.strictEqual(resignExp.data.game.status, 'finished');
      assert.strictEqual(resignExp.data.game.endReason, 'timeout');
      assert.strictEqual(resignExp.data.game.winner, 'black');
      assert.strictEqual(resignExp.data.game.clocks.white, 0);

      const drawExp = await req('POST', `/api/games/${gDrawExp.id}/draw`, { action: 'accept' }, { 'x-seat-token': gDrawExp.whiteToken });
      assert.strictEqual(drawExp.status, 400);
      assert.strictEqual(drawExp.data.endReason, 'timeout');
      assert.strictEqual(drawExp.data.result, '0-1');
      assert.strictEqual(drawExp.data.game.status, 'finished');
      assert.strictEqual(drawExp.data.game.endReason, 'timeout');
      assert.strictEqual(drawExp.data.game.winner, 'black');
      assert.strictEqual(drawExp.data.game.clocks.white, 0);

      // Verify lobby:update broadcasts for public resign and draw agreement, and silence for unlisted
      const lobbyWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      const lobbyEvents = [];
      lobbyWs.on('message', (raw) => lobbyEvents.push(JSON.parse(raw.toString())));
      await new Promise((resolve, reject) => { lobbyWs.once('open', resolve); lobbyWs.once('error', reject); });

      try {
        const pubResign = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'PubResW', blackName: 'PubResB' })).data;
        const pubDraw = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'PubDrwW', blackName: 'PubDrwB' })).data;
        const unlResign = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'UnlResW', blackName: 'UnlResB', unlisted: true })).data;
        const unlDraw = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'UnlDrwW', blackName: 'UnlDrwB', unlisted: true })).data;

        assert.strictEqual((await req('POST', `/api/games/${pubResign.id}/resign`, {}, { 'x-seat-token': pubResign.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${pubDraw.id}/draw`, { action: 'offer' }, { 'x-seat-token': pubDraw.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${pubDraw.id}/draw`, { action: 'accept' }, { 'x-seat-token': pubDraw.blackToken })).status, 200);

        assert.strictEqual((await req('POST', `/api/games/${unlResign.id}/resign`, {}, { 'x-seat-token': unlResign.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${unlDraw.id}/draw`, { action: 'offer' }, { 'x-seat-token': unlDraw.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${unlDraw.id}/draw`, { action: 'accept' }, { 'x-seat-token': unlDraw.blackToken })).status, 200);

        await new Promise((r) => setTimeout(r, 150));

        assert.ok(lobbyEvents.some((m) => m.event === 'lobby:update' && m.gameId === pubResign.id && m.payload?.summary?.endReason === 'resignation' && m.payload?.summary?.status === 'finished'), 'Missing lobby:update for public resignation');
        assert.ok(lobbyEvents.some((m) => m.event === 'lobby:update' && m.gameId === pubDraw.id && m.payload?.summary?.endReason === 'draw_agreement' && m.payload?.summary?.status === 'finished'), 'Missing lobby:update for public draw agreement');
        assert.strictEqual(lobbyEvents.filter((m) => m.gameId === unlResign.id || m.gameId === unlDraw.id).length, 0, 'Unlisted resign/draw must emit zero lobby:update events');
      } finally {
        lobbyWs.close();
      }
    });

    // 21. Issue #27: DELETE cleanup (SSE/WS/wait), /wait eviction refresh, and indexed clock_deadline_ms sweep
    await step('DELETE cleanup, /wait eviction/deletion handling, and indexed clock_deadline_ms sweep (#27)', async () => {
      const openSse = (gameId) => new Promise((resolve, reject) => {
        const events = [];
        let ended = false;
        let buffer = '';
        const rq = http.request({ host: '127.0.0.1', port: PORT, path: `/api/games/${gameId}/events`, method: 'GET' }, (resp) => {
          if (resp.statusCode !== 200) {
            return reject(new Error(`SSE expected 200, got ${resp.statusCode}`));
          }
          resp.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            let idx;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const evMatch = block.match(/^event:\s*(.+)$/m);
              const dataMatch = block.match(/^data:\s*(.+)$/m);
              if (evMatch && dataMatch) {
                try { events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) }); } catch (_) {}
              }
            }
          });
          const endPromise = new Promise((resEnd) => {
            resp.once('end', () => { ended = true; resEnd(); });
            resp.once('close', () => { ended = true; resEnd(); });
          });
          resolve({ events, isEnded: () => ended, endPromise, close: () => rq.destroy() });
        });
        rq.on('error', () => {});
        rq.end();
      });

      const lobbyWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      const lobbyEvents = [];
      lobbyWs.on('message', (raw) => lobbyEvents.push(JSON.parse(raw.toString())));
      await new Promise((resolve, reject) => { lobbyWs.once('open', resolve); lobbyWs.once('error', reject); });

      try {
        // A. Public game DELETE cleanup
        const pub = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'DelPubW', blackName: 'DelPubB' })).data;
        const pubWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${pub.id}`);
        const pubWsEvents = [];
        pubWs.on('message', (raw) => pubWsEvents.push(JSON.parse(raw.toString())));
        await new Promise((resolve, reject) => { pubWs.once('open', resolve); pubWs.once('error', reject); });
        const pubSse = await openSse(pub.id);

        const waitStart = performance.now();
        const waitPromise = req('POST', `/api/games/${pub.id}/wait`, { forSide: 'black', timeoutMs: 25000 });
        await new Promise((r) => setTimeout(r, 80));

        const delRes = await req('DELETE', `/api/games/${pub.id}`, null, { 'x-game-token': pub.creatorToken });
        assert.strictEqual(delRes.status, 200);

        const waitRes = await waitPromise;
        const waitElapsed = performance.now() - waitStart;
        assert.ok(waitElapsed < 2000, `Expected /wait to settle immediately on DELETE, took ${Math.round(waitElapsed)}ms`);
        assert.strictEqual(waitRes.status, 404);
        assert.strictEqual(waitRes.data.deleted, true);

        await Promise.race([pubSse.endPromise, new Promise((r) => setTimeout(r, 1000))]);
        assert.strictEqual(pubSse.isEnded(), true, 'SSE stream must close cleanly on DELETE');
        assert.ok(pubSse.events.some((e) => e.event === 'game:deleted' && e.data?.gameId === pub.id && e.data?.payload?.deleted === true), 'SSE must receive game:deleted');

        await new Promise((r) => setTimeout(r, 100));
        assert.ok(pubWsEvents.some((m) => m.event === 'game:deleted' && m.gameId === pub.id && m.payload?.deleted === true), 'Subscribed WS must receive game:deleted');
        assert.ok(lobbyEvents.some((m) => m.event === 'lobby:update' && m.gameId === pub.id && m.payload?.deleted === true && m.payload?.summary?.status === 'deleted'), 'Lobby WS must receive lobby:update on public game deletion');
        pubWs.close();
        pubSse.close();

        // B. Unlisted game DELETE cleanup (zero lobby:update events)
        const unl = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'DelUnlW', blackName: 'DelUnlB', unlisted: true })).data;
        const unlWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${unl.id}`);
        const unlWsEvents = [];
        unlWs.on('message', (raw) => unlWsEvents.push(JSON.parse(raw.toString())));
        await new Promise((resolve, reject) => { unlWs.once('open', resolve); unlWs.once('error', reject); });
        const unlSse = await openSse(unl.id);
        const unlWait = req('POST', `/api/games/${unl.id}/wait`, { forSide: 'black', timeoutMs: 25000 });
        await new Promise((r) => setTimeout(r, 80));

        assert.strictEqual((await req('DELETE', `/api/games/${unl.id}`, null, { 'x-game-token': unl.creatorToken })).status, 200);
        const unlWaitRes = await unlWait;
        assert.strictEqual(unlWaitRes.status, 404);
        assert.strictEqual(unlWaitRes.data.deleted, true);

        await Promise.race([unlSse.endPromise, new Promise((r) => setTimeout(r, 1000))]);
        assert.strictEqual(unlSse.isEnded(), true, 'Unlisted SSE stream must close cleanly on DELETE');
        assert.ok(unlSse.events.some((e) => e.event === 'game:deleted' && e.data?.gameId === unl.id));
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(unlWsEvents.some((m) => m.event === 'game:deleted' && m.gameId === unl.id));
        assert.strictEqual(lobbyEvents.filter((m) => m.gameId === unl.id).length, 0, 'Unlisted DELETE must emit zero lobby:update events');
        unlWs.close();
        unlSse.close();

        // C. Repeated SSE + DELETE cycles must not leak sseIpCounts (exceeds default MAX_SSE_PER_IP=10)
        for (let i = 0; i < 12; i++) {
          const gTmp = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'SseLeakW', blackName: 'SseLeakB' })).data;
          const sTmp = await openSse(gTmp.id);
          assert.strictEqual((await req('DELETE', `/api/games/${gTmp.id}`, null, { 'x-game-token': gTmp.creatorToken })).status, 200);
          await Promise.race([sTmp.endPromise, new Promise((r) => setTimeout(r, 1000))]);
          sTmp.close();
        }
      } finally {
        lobbyWs.close();
      }

      // D. /wait timeout callback re-reads fresh state after LRU cache eviction and handles direct deletion
      const evictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-evict-'));
      await stopServer(proc.child);
      try {
        proc = await startServer(evictDir, { RL_CREATE: '1000', RL_READ: '2000', RL_MUTATE: '1000' });
        const gEvict = (await req('POST', '/api/games', {
          mode: 'agent_vs_agent',
          title: 'Initial Cached Title',
          whiteName: 'EvW',
          blackName: 'EvB',
        })).data;
        const gDelDirect = (await req('POST', '/api/games', {
          mode: 'agent_vs_agent',
          title: 'Direct Delete Target',
          whiteName: 'DdW',
          blackName: 'DdB',
        })).data;

        // Start /wait timers (timeoutMs=1500) before evicting & mutating in SQLite
        const evictWait = req('POST', `/api/games/${gEvict.id}/wait`, { forSide: 'black', timeoutMs: 1500 });
        const directDelWait = req('POST', `/api/games/${gDelDirect.id}/wait`, { forSide: 'black', timeoutMs: 1500 });
        await new Promise((r) => setTimeout(r, 80));

        // Seed 265 dummy games in SQLite and fetch them via API to evict gEvict/gDelDirect from CACHE_MAX=256
        const dbEv = new DatabaseSync(path.join(evictDir, 'aurelia.db'));
        const dummyIds = [];
        const tmpl = dbEv.prepare('SELECT * FROM games WHERE id = ?').get(gEvict.id);
        const insDummy = dbEv.prepare(`
          INSERT INTO games (
            id, title, mode, status, result, end_reason, winner,
            fen, pgn, turn, engine_level, move_count, last_san,
            time_control_json, players_json, clocks_json, draw_offer,
            created_at, updated_at, updated_at_ms, creator_token, unlisted,
            initial_fen, elo_recorded, unrated, clock_deadline_ms
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        dbEv.exec('BEGIN');
        for (let i = 0; i < 265; i++) {
          const did = `evict_pad_${i}`;
          dummyIds.push(did);
          insDummy.run(
            did, did, tmpl.mode, tmpl.status, tmpl.result, tmpl.end_reason, tmpl.winner,
            tmpl.fen, tmpl.pgn, tmpl.turn, tmpl.engine_level, tmpl.move_count, tmpl.last_san,
            tmpl.time_control_json, tmpl.players_json, tmpl.clocks_json, tmpl.draw_offer,
            tmpl.created_at, tmpl.updated_at, tmpl.updated_at_ms, tmpl.creator_token, 1,
            tmpl.initial_fen, 0, 0, null
          );
        }
        // Mutate gEvict and delete gDelDirect in SQLite while waiters are sleeping
        dbEv.prepare('UPDATE games SET title = ? WHERE id = ?').run('Fresh Post-Eviction Title', gEvict.id);
        dbEv.prepare('DELETE FROM games WHERE id = ?').run(gDelDirect.id);
        dbEv.exec('COMMIT');
        dbEv.close();

        // Read all 265 dummy rows in batches so CACHE_MAX=256 fully evicts gEvict and gDelDirect
        for (let i = 0; i < dummyIds.length; i += 25) {
          await Promise.all(dummyIds.slice(i, i + 25).map((id) => req('GET', `/api/games/${id}/state`)));
        }

        const [evictRes, ddRes] = await Promise.all([evictWait, directDelWait]);
        assert.strictEqual(evictRes.status, 200);
        assert.strictEqual(evictRes.data.timedOut, true);
        assert.strictEqual(evictRes.data.title, 'Fresh Post-Eviction Title', '/wait timeout must re-read fresh state after LRU eviction');

        assert.strictEqual(ddRes.status, 404);
        assert.strictEqual(ddRes.data.deleted, true, '/wait timeout must return 404 deleted when row disappeared');
      } finally {
        await stopServer(proc.child);
        fs.rmSync(evictDir, { recursive: true, force: true });
        proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });
      }

      // E. clock_deadline_ms lifecycle, partial index EXPLAIN QUERY PLAN, and legacy backfill migration
      const gClk = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'IdxW',
        blackName: 'IdxB',
        timeControl: 'bullet',
      })).data;
      const gUnlim = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'UnlimW',
        blackName: 'UnlimB',
        timeControl: 'unlimited',
      })).data;
      assert.strictEqual((await req('POST', `/api/games/${gUnlim.id}/move`, { move: 'e4' }, { 'x-seat-token': gUnlim.whiteToken })).status, 200);

      const dbIdx = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      try {
        // Move 0 timed game and unlimited game must have NULL clock_deadline_ms
        assert.strictEqual(dbIdx.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(gClk.id).clock_deadline_ms, null);
        assert.strictEqual(dbIdx.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(gUnlim.id).clock_deadline_ms, null);

        // Move 1 on timed game sets clock_deadline_ms = lastTickAt + black remaining
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/move`, { move: 'e4' }, { 'x-seat-token': gClk.whiteToken })).status, 200);
        const row1 = dbIdx.prepare('SELECT clocks_json, clock_deadline_ms FROM games WHERE id = ?').get(gClk.id);
        const clk1 = JSON.parse(row1.clocks_json);
        assert.strictEqual(row1.clock_deadline_ms, clk1.lastTickAt + clk1.black);

        // Move 2 updates clock_deadline_ms = lastTickAt + white remaining
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/move`, { move: 'e5' }, { 'x-seat-token': gClk.blackToken })).status, 200);
        const row2 = dbIdx.prepare('SELECT clocks_json, clock_deadline_ms FROM games WHERE id = ?').get(gClk.id);
        const clk2 = JSON.parse(row2.clocks_json);
        assert.strictEqual(row2.clock_deadline_ms, clk2.lastTickAt + clk2.white);
        assert.ok(row2.clock_deadline_ms !== row1.clock_deadline_ms);

        // Takeback to move 0 clears clock_deadline_ms back to NULL
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/takeback`, {}, { 'x-seat-token': gClk.blackToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/takeback`, {}, { 'x-seat-token': gClk.whiteToken })).status, 200);
        assert.strictEqual(dbIdx.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(gClk.id).clock_deadline_ms, null);

        // Move again then resign -> clock_deadline_ms cleared to NULL
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/move`, { move: 'd4' }, { 'x-seat-token': gClk.whiteToken })).status, 200);
        assert.ok(dbIdx.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(gClk.id).clock_deadline_ms > 0);
        assert.strictEqual((await req('POST', `/api/games/${gClk.id}/resign`, {}, { 'x-seat-token': gClk.whiteToken })).status, 200);
        assert.strictEqual(dbIdx.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(gClk.id).clock_deadline_ms, null);

        // EXPLAIN QUERY PLAN must use idx_games_clock_deadline partial index (same SQL as Store.stmts.listExpiredTimedGameIds)
        const plan = dbIdx.prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM games INDEXED BY idx_games_clock_deadline WHERE status = 'active' AND clock_deadline_ms IS NOT NULL AND clock_deadline_ms <= ?"
        ).all(Date.now());
        console.log(`        EXPLAIN QUERY PLAN: ${JSON.stringify(plan)}`);
        assert.ok(
          plan.some((p) => String(p.detail || '').includes('idx_games_clock_deadline')),
          `Expected query plan to use idx_games_clock_deadline, got: ${JSON.stringify(plan)}`
        );
      } finally {
        dbIdx.close();
      }

      // Legacy DB migration backfill without clock_deadline_ms column
      const backfillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-backfill-'));
      try {
        const legacyTick = Date.now() - 500;
        const legacyDb = new DatabaseSync(path.join(backfillDir, 'aurelia.db'));
        legacyDb.exec(`
          CREATE TABLE games (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            mode TEXT NOT NULL,
            status TEXT NOT NULL,
            result TEXT,
            end_reason TEXT,
            winner TEXT,
            fen TEXT NOT NULL,
            pgn TEXT NOT NULL,
            turn TEXT NOT NULL,
            engine_level TEXT NOT NULL,
            move_count INTEGER NOT NULL DEFAULT 0,
            last_san TEXT,
            time_control_json TEXT NOT NULL,
            players_json TEXT NOT NULL,
            clocks_json TEXT NOT NULL,
            draw_offer TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            creator_token TEXT,
            unlisted INTEGER NOT NULL DEFAULT 0,
            initial_fen TEXT,
            elo_recorded INTEGER NOT NULL DEFAULT 0,
            unrated INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE moves (game_id TEXT NOT NULL, ply INTEGER NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY (game_id, ply));
          CREATE TABLE leaderboard (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, model TEXT NOT NULL, elo INTEGER NOT NULL, wins INTEGER NOT NULL, draws INTEGER NOT NULL, losses INTEGER NOT NULL, total_think_ms INTEGER NOT NULL, moves INTEGER NOT NULL, color TEXT NOT NULL);
        `);
        const ins = legacyDb.prepare(`
          INSERT INTO games VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        const players = JSON.stringify({ white: { name: 'W', type: 'agent' }, black: { name: 'B', type: 'agent' } });
        const tcTimed = JSON.stringify({ initialMs: 60000, incrementMs: 1000, label: 'Bullet 1+1' });
        const tcUnlim = JSON.stringify({ initialMs: 0, incrementMs: 0, label: 'Unlimited' });
        const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();
        // Active timed game with move_count=1 and Black to move
        ins.run('leg_active', 'Legacy Active', 'agent_vs_agent', 'active', null, null, null, fen, '', 'b', 'club', 1, 'e4', tcTimed, players, JSON.stringify({ white: 59000, black: 42000, lastTickAt: legacyTick }), null, nowIso, nowIso, nowMs, null, 0, null, 0, 0);
        // Active timed game with move_count=0 (must remain NULL)
        ins.run('leg_move0', 'Legacy Move 0', 'agent_vs_agent', 'active', null, null, null, fen, '', 'w', 'club', 0, null, tcTimed, players, JSON.stringify({ white: 60000, black: 60000, lastTickAt: null }), null, nowIso, nowIso, nowMs, null, 0, null, 0, 0);
        // Active unlimited game (must remain NULL)
        ins.run('leg_unlim', 'Legacy Unlim', 'agent_vs_agent', 'active', null, null, null, fen, '', 'b', 'club', 1, 'e4', tcUnlim, players, JSON.stringify({ white: 0, black: 0, lastTickAt: null }), null, nowIso, nowIso, nowMs, null, 0, null, 0, 0);
        // Finished timed game (must remain NULL)
        ins.run('leg_fin', 'Legacy Fin', 'agent_vs_agent', 'finished', '1-0', 'resignation', 'white', fen, '', 'b', 'club', 1, 'e4', tcTimed, players, JSON.stringify({ white: 59000, black: 42000, lastTickAt: legacyTick }), null, nowIso, nowIso, nowMs, null, 0, null, 0, 0);
        legacyDb.close();

        const migOut = execFileSync(process.execPath, ['-e', `
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          const rows = s.db.prepare('SELECT id, clock_deadline_ms FROM games ORDER BY id').all();
          const expired = s.listExpiredTimedGameIds(${legacyTick + 42000});
          const notYet = s.listExpiredTimedGameIds(${legacyTick + 41999});
          const plan = s.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM games INDEXED BY idx_games_clock_deadline WHERE status = 'active' AND clock_deadline_ms IS NOT NULL AND clock_deadline_ms <= ?").all(${legacyTick + 42000});
          s.close();
          console.log(JSON.stringify({ rows, expired, notYet, plan }));
        `], { env: { ...process.env, AURELIA_DATA_DIR: backfillDir }, encoding: 'utf8' });

        const parsed = JSON.parse(migOut.trim().split('\n').pop());
        const byId = Object.fromEntries(parsed.rows.map((r) => [r.id, r.clock_deadline_ms]));
        assert.strictEqual(byId.leg_active, legacyTick + 42000);
        assert.strictEqual(byId.leg_move0, null);
        assert.strictEqual(byId.leg_unlim, null);
        assert.strictEqual(byId.leg_fin, null);
        assert.deepStrictEqual(parsed.expired, ['leg_active']);
        assert.deepStrictEqual(parsed.notYet, []);
        assert.ok(parsed.plan.some((p) => String(p.detail || '').includes('idx_games_clock_deadline')));
      } finally {
        fs.rmSync(backfillDir, { recursive: true, force: true });
      }
    });

    // 22. Issue #24: PGN import (standard + custom FEN header), conflicts, rejections & drawn FENs
    await step('PGN import, fen+pgn conflict, finished/invalid PGN rejection, drawn FENs & MCP parity (#24)', async () => {
      // Drawn custom starting FENs rejected with clear errors
      const kvk = await req('POST', '/api/games', { fen: '8/8/8/4k3/8/8/4K3/8 w - - 0 1' });
      assert.strictEqual(kvk.status, 400);
      assert.match(kvk.data.error, /insufficient material/i);

      const fiftyFen = await req('POST', '/api/games', { fen: '4k3/8/8/8/8/8/3R4/4K3 w - - 100 60' });
      assert.strictEqual(fiftyFen.status, 400);
      assert.match(fiftyFen.data.error, /50-move/i);

      // Mutual exclusivity: fen + pgn -> 400
      const conflict = await req('POST', '/api/games', {
        fen: '4k3/8/8/8/8/8/3R4/4K3 w - - 0 1',
        pgn: '1. e4 e5',
      });
      assert.strictEqual(conflict.status, 400);
      assert.match(conflict.data.error, /both fen and pgn/i);

      // Invalid & already-finished PGNs -> 400
      const badPgns = [
        [12345, /string/i],
        ['not-a-valid-pgn', /invalid pgn/i],
        ['1. e4 e5 2. Qd8', /invalid pgn/i],
        ['1. f3 e5 2. g4 Qh4#', /checkmate|finished/i],
        ['[SetUp "1"]\n[FEN "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"]\n\n*', /stalemate|finished/i],
        ['[SetUp "1"]\n[FEN "8/8/8/4k3/8/8/4K3/8 w - - 0 1"]\n\n*', /insufficient material/i],
        ['[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/3R4/4K3 w - - 100 60"]\n\n*', /50-move/i],
        ['1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8', /threefold repetition/i],
        ['1. e4 e5 1-0', /finished.*1-0/i],
        ['[Result "1-0 "]\n\n1. e4 e5', /finished.*1-0/i],
        ['[Result " 1/2-1/2 "]\n\n1. e4 e5', /finished.*1\/2-1\/2/i],
        ['[Result "1-0"]\n\n1. e4 e5 *', /finished.*1-0/i],
        ['[Result "1/2-1/2"]\n\n1. e4 e5', /finished.*1\/2-1\/2/i],
      ];
      for (const [pgn, re] of badPgns) {
        const r = await req('POST', '/api/games', { pgn });
        assert.strictEqual(r.status, 400, `Expected 400 for PGN ${JSON.stringify(pgn)}, got ${r.status}: ${r.text}`);
        assert.match(r.data.error, re, `Error mismatch for PGN ${JSON.stringify(pgn)}: ${r.data.error}`);
      }

      // Valid standard-start PGN import + untrusted header non-reflection
      const lbSnap = (await req('GET', '/api/leaderboard')).data.leaderboard;
      const stdPgn = '[Event "<script>alert(1)</script>"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7';
      const imp = await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'PgnImpW',
        blackName: 'PgnImpB',
        pgn: stdPgn,
      });
      assert.strictEqual(imp.status, 201, imp.text);
      assert.strictEqual(imp.data.unrated, true);
      assert.strictEqual(imp.data.game.unrated, true);
      assert.strictEqual(imp.data.game.moveCount, 10);
      assert.strictEqual(imp.data.game.moveHistory.length, 10);
      assert.strictEqual(imp.data.game.startFen, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
      assert.ok(imp.data.game.pgn.includes('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 *'));
      assert.ok(!imp.data.game.title.includes('<script>'));
      assert.ok(!imp.data.game.pgn.includes('<script>'));

      // Verify persistence across server restart + unrated Elo guard even at 10 plies
      await stopServer(proc.child);
      proc = await startServer(tmpDir);
      const impReloaded = await req('GET', `/api/games/${imp.data.id}`);
      assert.strictEqual(impReloaded.status, 200);
      assert.strictEqual(impReloaded.data.moveHistory.length, 10);
      assert.strictEqual(impReloaded.data.unrated, true);
      assert.strictEqual((await req('POST', `/api/games/${imp.data.id}/resign`, {}, { 'x-seat-token': imp.data.blackToken })).status, 200);
      const lbAfterImp = (await req('GET', '/api/leaderboard')).data.leaderboard;
      assert.deepStrictEqual(lbAfterImp, lbSnap, 'PGN-imported 10-ply game must remain unrated');

      // Valid custom-FEN header PGN import + takeback back to custom startFen
      const customStart = '4k3/8/8/8/8/8/3R4/4K3 b - - 0 1';
      const customPgn = `[SetUp "1"]\n[FEN "${customStart}"]\n\n1... Ke7 2. Re2+`;
      const impCustom = await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'PgnCustW',
        blackName: 'PgnCustB',
        pgn: customPgn,
      });
      assert.strictEqual(impCustom.status, 201, impCustom.text);
      assert.strictEqual(impCustom.data.unrated, true);
      assert.strictEqual(impCustom.data.game.startFen, customStart);
      assert.strictEqual(impCustom.data.game.moveCount, 2);
      assert.strictEqual(impCustom.data.game.turn, 'b');
      assert.ok(impCustom.data.game.pgn.includes('[SetUp "1"]'));
      assert.ok(impCustom.data.game.pgn.includes(`[FEN "${customStart}"]`));
      assert.ok(impCustom.data.game.pgn.includes('1... Ke7 2. Re2+ *'));

      // Takeback twice returns to customStart
      assert.strictEqual((await req('POST', `/api/games/${impCustom.data.id}/takeback`, {}, { 'x-seat-token': impCustom.data.whiteToken })).status, 200);
      const tb2 = await req('POST', `/api/games/${impCustom.data.id}/takeback`, {}, { 'x-seat-token': impCustom.data.blackToken });
      assert.strictEqual(tb2.status, 200);
      assert.strictEqual(tb2.data.game.moveCount, 0);
      assert.strictEqual(tb2.data.game.fen, customStart);

      // MCP advertises pgn & unlisted and imports PGN cleanly
      const mcpInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'chess_create_game', arguments: { mode: 'agent_vs_agent', pgn: '1. d4 d5 2. c4', unlisted: true, whiteName: 'McpPgnW', blackName: 'McpPgnB' } },
        }),
      ].join('\n') + '\n';
      const mcpRaw = execFileSync(process.execPath, [path.join(ROOT, 'mcp-server.js')], {
        input: mcpInput,
        env: { ...process.env, AURELIA_API_URL: `http://127.0.0.1:${PORT}` },
        encoding: 'utf8',
      });
      const mcpLines = mcpRaw.trim().split('\n').map((l) => JSON.parse(l));
      const createTool = mcpLines.find((m) => m.id === 1).result.tools.find((t) => t.name === 'chess_create_game');
      assert.strictEqual(createTool.inputSchema.properties.pgn.type, 'string');
      assert.strictEqual(createTool.inputSchema.properties.unlisted.type, 'boolean');
      const mcpPgnRes = mcpLines.find((m) => m.id === 2);
      assert.ok(!mcpPgnRes.result.isError);
      const mcpGame = JSON.parse(mcpPgnRes.result.content[0].text);
      assert.strictEqual(mcpGame.unrated, true);
      assert.strictEqual(mcpGame.unlisted, true);
      assert.strictEqual(mcpGame.game.moveCount, 3);

      // /agents.md documents pgn and parity endpoints
      const docsMd = (await req('GET', '/agents.md')).text;
      assert.ok(docsMd.includes('`pgn`'));
      assert.ok(docsMd.includes('/api/games/{id}/takeback'));
      assert.ok(docsMd.includes('/api/games/{id}/hint'));
      assert.ok(docsMd.includes('/api/health'));
      assert.ok(docsMd.includes('/api/demo/duel'));

      // Timed PGN-imported game leaves clock_deadline_ms NULL until the first new move starts the clock (#24, #27)
      const impTimed = await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'PgnClkW',
        blackName: 'PgnClkB',
        timeControl: 'bullet',
        pgn: '1. e4 e5',
      });
      assert.strictEqual(impTimed.status, 201, impTimed.text);
      const dbPgnClk = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      try {
        assert.strictEqual(
          dbPgnClk.prepare('SELECT clock_deadline_ms FROM games WHERE id = ?').get(impTimed.data.id).clock_deadline_ms,
          null,
          'Timed PGN import must keep clock_deadline_ms NULL before first new move'
        );
        assert.strictEqual((await req('POST', `/api/games/${impTimed.data.id}/move`, { move: 'Nf3' }, { 'x-seat-token': impTimed.data.whiteToken })).status, 200);
        const clkRow = dbPgnClk.prepare('SELECT clocks_json, clock_deadline_ms FROM games WHERE id = ?').get(impTimed.data.id);
        const clk = JSON.parse(clkRow.clocks_json);
        assert.strictEqual(clkRow.clock_deadline_ms, Math.ceil(clk.lastTickAt + Math.max(0, clk.black)));
      } finally {
        dbPgnClk.close();
      }
      assert.strictEqual((await req('DELETE', `/api/games/${impTimed.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      assert.strictEqual((await req('DELETE', `/api/games/${imp.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${impCustom.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${mcpGame.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
    });

    // 23. Issue #25: OpenAPI route completeness + CLI harness parity
    await step('OpenAPI covers all live Express routes and play_cli.js supports draw/takeback/--fen/--unlisted (#25)', async () => {
      const serverSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
      const routeRe = /app\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
      const liveRoutes = [];
      let match;
      while ((match = routeRe.exec(serverSrc)) !== null) {
        const method = match[1];
        const openApiPath = match[2].replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
        if (!openApiPath.startsWith('/api/') && openApiPath !== '/agents.md') continue;
        liveRoutes.push({ method, path: openApiPath });
      }
      assert.ok(liveRoutes.length >= 19, `Expected >=19 Express API/agent routes, found ${liveRoutes.length}`);

      const spec = (await req('GET', '/api/openapi.json')).data;
      for (const route of liveRoutes) {
        assert.ok(spec.paths[route.path], `OpenAPI missing path ${route.path}`);
        assert.ok(spec.paths[route.path][route.method], `OpenAPI missing ${route.method.toUpperCase()} ${route.path}`);
      }
      const createProps = spec.paths['/api/games'].post.requestBody.content['application/json'].schema.properties;
      assert.strictEqual(createProps.unlisted.type, 'boolean');
      assert.strictEqual(createProps.pgn.type, 'string');
      assert.strictEqual(createProps.fen.type, 'string');
      assert.strictEqual(spec.components.securitySchemes.SeatToken.name, 'x-seat-token');
      assert.strictEqual(spec.components.securitySchemes.GameToken.name, 'x-game-token');
      assert.strictEqual(spec.components.schemas.Game.properties.startFen.type, 'string');
      assert.strictEqual(spec.components.schemas.Game.properties.unrated.type, 'boolean');
      assert.ok(spec.paths['/api/games/{id}/events'].get.responses['200'].content['text/event-stream']);
      const moveSchema = spec.paths['/api/games/{id}/move'].post.requestBody.content['application/json'].schema;
      assert.strictEqual(moveSchema.required, undefined);
      assert.ok(Array.isArray(moveSchema.anyOf) && moveSchema.anyOf.length === 2);

      // CLI harness smoke tests
      const cli = (args) => JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'harness', 'play_cli.js'), ...args], {
        env: { ...process.env, AURELIA_API_URL: `http://127.0.0.1:${PORT}` },
        encoding: 'utf8',
      }));
      const helpText = execFileSync(process.execPath, [path.join(ROOT, 'harness', 'play_cli.js'), '--help'], {
        env: { ...process.env, AURELIA_API_URL: `http://127.0.0.1:${PORT}` },
        encoding: 'utf8',
      });
      for (const token of ['human_vs_engine', '--tc', '--fen', '--unlisted', 'draw', 'takeback']) {
        assert.ok(helpText.includes(token), `CLI --help missing ${token}`);
      }

      const cliFen = '4k3/8/8/8/8/8/3Q4/4K3 w - - 0 1';
      const created = cli(['create', '--mode', 'agent_vs_agent', '--tc', 'bullet', '--fen', cliFen, '--unlisted']);
      assert.strictEqual(created.unlisted, true);
      assert.strictEqual(created.unrated, true);
      assert.strictEqual(created.game.timeControl.label, 'Bullet 1+1');
      assert.strictEqual(created.game.fen, cliFen);
      const pubList = (await req('GET', '/api/games')).data.games;
      assert.ok(!pubList.some((g) => g.id === created.id), 'CLI --unlisted game must stay hidden');

      const wJoin = cli(['join', created.id, '--side', 'white', '--name', 'CliWhite']);
      const bJoin = cli(['join', created.id, '--side', 'black', '--name', 'CliBlack']);
      assert.strictEqual(wJoin.side, 'white');
      assert.strictEqual(bJoin.side, 'black');

      const mv = cli(['move', created.id, 'Qd4', '--token', wJoin.token]);
      assert.strictEqual(mv.ok, true);
      const tb = cli(['takeback', created.id, '--token', wJoin.token]);
      assert.strictEqual(tb.ok, true);
      assert.strictEqual(tb.moveCount, 0);
      assert.strictEqual(tb.fen, cliFen);

      const offered = cli(['draw', created.id, '--action', 'offer', '--token', wJoin.token]);
      assert.strictEqual(offered.drawOffer, 'white');
      const declined = cli(['draw', created.id, '--action', 'decline', '--token', bJoin.token]);
      assert.strictEqual(declined.drawOffer, null);
      cli(['draw', created.id, '--action', 'offer', '--token', wJoin.token]);
      const accepted = cli(['draw', created.id, '--action', 'accept', '--token', bJoin.token]);
      assert.strictEqual(accepted.status, 'finished');
      assert.strictEqual(accepted.result, '1/2-1/2');
      assert.strictEqual(accepted.endReason, 'draw_agreement');

      assert.strictEqual((await req('DELETE', `/api/games/${created.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);

      // CLI human_vs_engine --side black sets humanSide='black'
      const hve = cli(['create', '--mode', 'human_vs_engine', '--side', 'black', '--unlisted']);
      assert.strictEqual(hve.humanSide, 'black');
      assert.strictEqual(hve.agentSide, null);
      assert.strictEqual(hve.unlisted, true);
      assert.strictEqual((await req('DELETE', `/api/games/${hve.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
    });

    // 24. Issue #36: OpenAPI schema and /agents.md document deletion and timeout contracts
    await step('OpenAPI schema and /agents.md align with game deletion and timeout contracts (#36)', async () => {
      const specRes = await req('GET', '/api/openapi.json');
      assert.strictEqual(specRes.status, 200);
      const spec = specRes.data;
      assert.strictEqual(spec.openapi, '3.0.3');

      const summarySchema = spec.components.schemas.GameSummary.properties;
      assert.deepStrictEqual(summarySchema.status.enum, ['waiting', 'active', 'finished', 'deleted']);
      assert.match(summarySchema.status.description, /lobby:update/i);
      assert.strictEqual(summarySchema.deleted.type, 'boolean');
      assert.ok(!spec.components.schemas.Game.properties.status.enum.includes('deleted'));
      assert.ok(!spec.components.schemas.CompactState.properties.status.enum.includes('deleted'));

      const wait404 = spec.paths['/api/games/{id}/wait'].post.responses['404'];
      assert.match(wait404.description, /deleted/i);
      const wait404Schema = wait404.content['application/json'].schema;
      assert.deepStrictEqual(wait404Schema.required, ['error']);
      assert.strictEqual(wait404Schema.properties.error.type, 'string');
      assert.strictEqual(wait404Schema.properties.id.type, 'string');
      assert.strictEqual(wait404Schema.properties.deleted.type, 'boolean');

      for (const endpoint of ['/api/games/{id}/resign', '/api/games/{id}/draw']) {
        const resp400 = spec.paths[endpoint].post.responses['400'];
        assert.match(resp400.description, /clock/i);
        assert.match(resp400.description, /timeout/i);
        const schema = resp400.content['application/json'].schema;
        assert.deepStrictEqual(schema.required, ['error']);
        assert.strictEqual(schema.properties.error.type, 'string');
        assert.deepStrictEqual(schema.properties.result.enum, ['1-0', '0-1']);
        assert.deepStrictEqual(schema.properties.endReason.enum, ['timeout']);
        assert.strictEqual(schema.properties.game.$ref, '#/components/schemas/Game');
      }
      assert.match(spec.paths['/api/games/{id}/resign'].post.responses['400'].description, /already finished/i);
      assert.match(spec.paths['/api/games/{id}/draw'].post.responses['400'].description, /invalid action/i);
      assert.match(spec.paths['/api/games/{id}/draw'].post.responses['400'].description, /no opposing offer/i);

      const eventsDesc = spec.paths['/api/games/{id}/events'].get.responses['200'].description;
      for (const ev of ['game:init', 'game:move', 'game:update', 'game:thinking', 'board:annotate', 'game:deleted']) {
        assert.ok(eventsDesc.includes(ev), `SSE description missing ${ev}`);
      }
      assert.ok(eventsDesc.includes('{ id, deleted: true }'), 'SSE description must include game:deleted payload shape');

      for (const docPath of ['/agents.md', '/api/agents/docs']) {
        const docRes = await req('GET', docPath);
        assert.strictEqual(docRes.status, 200);
        const md = docRes.text;
        for (const snippet of ['game:deleted', 'lobby:update', 'summary.status: "deleted"', '404', '"deleted": true', '/api/games/{id}/resign', '/api/games/{id}/draw', 'endReason: "timeout"']) {
          assert.ok(md.includes(snippet), `${docPath} missing ${snippet}`);
        }
      }
    });

    // 25. Issue #35: Resign clears drawOffer and DELETE emits UI deletion WS payloads
    await step('Resign clears drawOffer and DELETE emits UI deletion WS payloads (#35)', async () => {
      const g = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'ResignDrawW', blackName: 'ResignDrawB' })).data;
      const offer = await req('POST', `/api/games/${g.id}/draw`, { action: 'offer' }, { 'x-seat-token': g.whiteToken });
      assert.strictEqual(offer.status, 200);
      assert.strictEqual(offer.data.game.drawOffer, 'white');

      const resign = await req('POST', `/api/games/${g.id}/resign`, {}, { 'x-seat-token': g.whiteToken });
      assert.strictEqual(resign.status, 200);
      assert.strictEqual(resign.data.game.status, 'finished');
      assert.strictEqual(resign.data.game.endReason, 'resignation');
      assert.strictEqual(resign.data.game.drawOffer, null, 'Resignation must clear drawOffer in response');

      const reread = await req('GET', `/api/games/${g.id}`);
      assert.strictEqual(reread.status, 200);
      assert.strictEqual(reread.data.drawOffer, null, 'Cleared drawOffer must persist on GET /api/games/:id');
      const rereadState = await req('GET', `/api/games/${g.id}/state`);
      assert.strictEqual(rereadState.status, 200);
      assert.strictEqual(rereadState.data.drawOffer, null, 'Cleared drawOffer must persist on GET /api/games/:id/state');

      const gameWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${g.id}`);
      const lobbyWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      const gameEvents = [];
      const lobbyEvents = [];
      gameWs.on('message', (raw) => gameEvents.push(JSON.parse(raw.toString())));
      lobbyWs.on('message', (raw) => lobbyEvents.push(JSON.parse(raw.toString())));
      try {
        await Promise.all([
          new Promise((resolve, reject) => { gameWs.once('open', resolve); gameWs.once('error', reject); }),
          new Promise((resolve, reject) => { lobbyWs.once('open', resolve); lobbyWs.once('error', reject); }),
        ]);

        assert.strictEqual((await req('DELETE', `/api/games/${g.id}`, null, { 'x-game-token': g.creatorToken })).status, 200);
        await new Promise((r) => setTimeout(r, 120));

        assert.ok(
          gameEvents.some((m) => m.event === 'game:deleted' && m.gameId === g.id && m.payload?.id === g.id && m.payload?.deleted === true),
          'Game WS must emit game:deleted with payload.id and deleted=true'
        );
        assert.ok(
          lobbyEvents.some((m) => m.event === 'lobby:update' && m.gameId === g.id && m.payload?.id === g.id && m.payload?.deleted === true && m.payload?.summary?.status === 'deleted'),
          'Lobby WS must emit lobby:update deletion payload with payload.id, deleted=true, and summary.status=deleted'
        );
      } finally {
        gameWs.close();
        lobbyWs.close();
      }
    });

    // 26. Issue #38: SEO/HTML rate limiting, caching/freshness, unlisted index migration, timeout-before-meta, title dedup
    await step('SEO/HTML rlRead, ETag/gzip cache, mutation freshness, unlisted index migration, timeout meta, title dedup (#38)', async () => {
      // A. Rate-limiting (429 + Retry-After) on SEO/HTML routes without breaking normal flows
      await stopServer(proc.child);
      proc = await startServer(tmpDir, { RL_READ: '4', RL_CREATE: '400', RL_MUTATE: '400', RL_MOVE: '1000' });
      const okPaths = ['/robots.txt', '/sitemap.xml', '/', '/game/opera1858'];
      for (const p of okPaths) {
        const r = await req('GET', p);
        assert.strictEqual(r.status, 200, `Expected 200 for ${p} within RL_READ=4, got ${r.status}`);
      }
      for (const p of ['/robots.txt', '/sitemap.xml', '/', '/index.html', '/connect', '/game/opera1858']) {
        const r = await req('GET', p);
        assert.strictEqual(r.status, 429, `Expected 429 for ${p} past RL_READ=4, got ${r.status}`);
        const retryAfter = Number(r.headers['retry-after']);
        assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `Expected valid Retry-After on ${p}, got ${r.headers['retry-after']}`);
      }

      // Restart with generous rate limits for caching, freshness, and metadata checks
      await stopServer(proc.child);
      proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });

      // B. Cached ETag/304/gzip + CDN-Cache-Control: no-store + Vary on /sitemap.xml, /, and /game/:id
      const smGz = await req('GET', '/sitemap.xml', null, { 'Accept-Encoding': 'gzip' });
      assert.strictEqual(smGz.status, 200);
      assert.strictEqual(smGz.headers['content-encoding'], 'gzip');
      assert.ok(smGz.headers.etag, 'Expected ETag on /sitemap.xml');
      assert.strictEqual(smGz.headers['cache-control'], 'no-cache, must-revalidate');
      assert.strictEqual(smGz.headers['cdn-cache-control'], 'no-store');
      assert.strictEqual(smGz.headers['cloudflare-cdn-cache-control'], 'no-store');
      assert.ok(/accept-encoding/i.test(smGz.headers.vary || ''), 'Expected Accept-Encoding in sitemap Vary');
      assert.ok(/host/i.test(smGz.headers.vary || ''), 'Expected Host in sitemap Vary');

      const sm304 = await req('GET', '/sitemap.xml', null, { 'If-None-Match': smGz.headers.etag, 'Accept-Encoding': 'gzip' });
      assert.strictEqual(sm304.status, 304);
      assert.strictEqual(sm304.headers.etag, smGz.headers.etag);
      assert.strictEqual(sm304.headers['cdn-cache-control'], 'no-store');

      for (const htmlRoute of ['/', '/game/opera1858']) {
        const resGz = await req('GET', htmlRoute, null, { 'Accept-Encoding': 'gzip' });
        assert.strictEqual(resGz.status, 200);
        assert.strictEqual(resGz.headers['content-encoding'], 'gzip');
        assert.ok(resGz.headers.etag, `Expected ETag on ${htmlRoute}`);
        assert.strictEqual(resGz.headers['cache-control'], 'no-cache, must-revalidate');
        assert.strictEqual(resGz.headers['cdn-cache-control'], 'no-store');
        assert.strictEqual(resGz.headers['cloudflare-cdn-cache-control'], 'no-store');
        assert.ok(/accept-encoding/i.test(resGz.headers.vary || ''));
        assert.ok(/host/i.test(resGz.headers.vary || ''));

        const resId = await req('GET', htmlRoute, null, { 'Accept-Encoding': 'identity' });
        assert.strictEqual(resId.status, 200);
        assert.strictEqual(resId.headers['content-encoding'], undefined);
        assert.strictEqual(resId.headers.etag, resGz.headers.etag);

        const res304 = await req('GET', htmlRoute, null, { 'If-None-Match': resGz.headers.etag });
        assert.strictEqual(res304.status, 304);
        assert.strictEqual(res304.headers.etag, resGz.headers.etag);
        assert.strictEqual(res304.headers['cdn-cache-control'], 'no-store');
      }

      // Immediate cache freshness across move -> resign -> delete for /game/:id and /sitemap.xml
      const gFresh = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'FreshW',
        blackName: 'FreshB',
      })).data;
      const activeHtml = await req('GET', `/game/${gFresh.id}`);
      assert.strictEqual(activeHtml.status, 200);
      assert.ok(activeHtml.text.includes('Live game in progress (0 plies played)'));
      assert.strictEqual((await req('GET', `/game/${gFresh.id}`, null, { 'If-None-Match': activeHtml.headers.etag })).status, 304);

      const smBeforeFinish = await req('GET', '/sitemap.xml');
      assert.ok(!smBeforeFinish.text.includes(`/game/${gFresh.id}`));

      assert.strictEqual((await req('POST', `/api/games/${gFresh.id}/move`, { move: 'e4' }, { 'x-seat-token': gFresh.whiteToken })).status, 200);
      const afterMoveHtml = await req('GET', `/game/${gFresh.id}`, null, { 'If-None-Match': activeHtml.headers.etag });
      assert.strictEqual(afterMoveHtml.status, 200, 'Expected fresh 200 after move');
      assert.notStrictEqual(afterMoveHtml.headers.etag, activeHtml.headers.etag);
      assert.ok(afterMoveHtml.text.includes('Live game in progress (1 plies played)'));

      assert.strictEqual((await req('POST', `/api/games/${gFresh.id}/resign`, {}, { 'x-seat-token': gFresh.whiteToken })).status, 200);
      const smAfterFinish = await req('GET', '/sitemap.xml', null, { 'If-None-Match': smBeforeFinish.headers.etag });
      assert.strictEqual(smAfterFinish.status, 200, 'Expected fresh sitemap 200 after finish');
      assert.notStrictEqual(smAfterFinish.headers.etag, smBeforeFinish.headers.etag);
      assert.ok(smAfterFinish.text.includes(`/game/${gFresh.id}`), 'Finished listed game must immediately appear in sitemap.xml');

      const finHtml = await req('GET', `/game/${gFresh.id}`, null, { 'If-None-Match': afterMoveHtml.headers.etag });
      assert.strictEqual(finHtml.status, 200, 'Expected fresh 200 after resign');
      assert.ok(finHtml.text.includes('Final result 0-1 by resignation in 1 plies'));

      assert.strictEqual((await req('DELETE', `/api/games/${gFresh.id}`, null, { 'x-game-token': gFresh.creatorToken })).status, 200);
      const smAfterDel = await req('GET', '/sitemap.xml', null, { 'If-None-Match': smAfterFinish.headers.etag });
      assert.strictEqual(smAfterDel.status, 200, 'Expected fresh sitemap 200 after delete');
      assert.ok(!smAfterDel.text.includes(`/game/${gFresh.id}`), 'Deleted game must immediately vanish from sitemap.xml');
      const delHtml = await req('GET', `/game/${gFresh.id}`, null, { 'If-None-Match': finHtml.headers.etag });
      assert.strictEqual(delHtml.status, 404);
      assert.ok(delHtml.text.includes('<meta name="robots" content="noindex" />'));

      // C. buildMatchMeta title deduplication (untitled vs case-insensitive trim vs custom title)
      const gUntitled = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'Alpha Bot',
        blackName: 'Beta Bot',
      })).data;
      const gCaseDup = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        title: '  alpha bot vs beta bot  ',
        whiteName: 'Alpha Bot',
        blackName: 'Beta Bot',
      })).data;
      const gCustom = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        title: 'Grand Finale',
        whiteName: 'Alpha Bot',
        blackName: 'Beta Bot',
      })).data;
      const untitledHtml = (await req('GET', `/game/${gUntitled.id}`)).text;
      const caseDupHtml = (await req('GET', `/game/${gCaseDup.id}`)).text;
      const customHtml = (await req('GET', `/game/${gCustom.id}`)).text;
      assert.ok(untitledHtml.includes('<title>Alpha Bot vs Beta Bot - Aurelia Chess</title>'), 'Untitled match title must not repeat players');
      assert.ok(untitledHtml.includes('<meta property="og:title" content="Alpha Bot vs Beta Bot - Aurelia Chess" />'));
      assert.ok(caseDupHtml.includes('<title>Alpha Bot vs Beta Bot - Aurelia Chess</title>'), 'Case-insensitive trimmed match title must deduplicate');
      assert.ok(customHtml.includes('<title>Grand Finale: Alpha Bot vs Beta Bot - Aurelia Chess</title>'), 'Custom match title must preserve colon format');
      for (const id of [gUntitled.id, gCaseDup.id, gCustom.id]) {
        assert.strictEqual((await req('DELETE', `/api/games/${id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      }

      // D. EXPLAIN QUERY PLAN for listGamesByStatus on fresh DB and upgraded legacy DBs
      const checkQueryPlan = (dbPath, label) => {
        const db = new DatabaseSync(dbPath);
        try {
          const idxCols = db.prepare("PRAGMA index_info('idx_games_status_updated')").all()
            .sort((a, b) => a.seqno - b.seqno)
            .map((r) => r.name);
          assert.deepStrictEqual(idxCols, ['unlisted', 'status', 'updated_at_ms'], `${label}: wrong idx_games_status_updated columns`);
          const plan = db.prepare(
            'EXPLAIN QUERY PLAN SELECT * FROM games WHERE unlisted = 0 AND status = ? ORDER BY updated_at_ms DESC LIMIT ?'
          ).all('finished', 200);
          const detail = plan.map((p) => String(p.detail || '')).join(' | ');
          console.log(`        EQP (${label}): ${detail}`);
          assert.ok(detail.includes('idx_games_status_updated'), `${label}: expected idx_games_status_updated, got ${detail}`);
          assert.ok(detail.includes('unlisted=?') && detail.includes('status=?'), `${label}: expected unlisted=? AND status=?, got ${detail}`);
          assert.ok(!/TEMP B-TREE/i.test(detail), `${label}: unexpected TEMP B-TREE in ${detail}`);
          const listPlan = db.prepare(
            'EXPLAIN QUERY PLAN SELECT * FROM games WHERE unlisted = 0 ORDER BY updated_at_ms DESC LIMIT ?'
          ).all(60);
          const listDetail = listPlan.map((p) => String(p.detail || '')).join(' | ');
          console.log(`        EQP listGames (${label}): ${listDetail}`);
          assert.ok(listDetail.includes('idx_games_unlisted_updated'), `${label}: expected idx_games_unlisted_updated for listGames, got ${listDetail}`);
          assert.ok(!/TEMP B-TREE/i.test(listDetail), `${label}: unexpected TEMP B-TREE in listGames plan ${listDetail}`);
        } finally {
          db.close();
        }
      };

      checkQueryPlan(path.join(tmpDir, 'aurelia.db'), 'fresh');

      // Legacy DB #1: has unlisted column, old (status, updated_at_ms DESC) index
      const legIdxDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-idx-leg1-'));
      // Legacy DB #2: lacks unlisted column entirely, old (status, updated_at_ms DESC) index
      const legIdxDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-idx-leg2-'));
      try {
        const ldb1 = new DatabaseSync(path.join(legIdxDir1, 'aurelia.db'));
        ldb1.exec(`
          CREATE TABLE games (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
            result TEXT, end_reason TEXT, winner TEXT, fen TEXT NOT NULL, pgn TEXT NOT NULL,
            turn TEXT NOT NULL, engine_level TEXT NOT NULL, move_count INTEGER NOT NULL DEFAULT 0,
            last_san TEXT, time_control_json TEXT NOT NULL, players_json TEXT NOT NULL,
            clocks_json TEXT NOT NULL, draw_offer TEXT, created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, creator_token TEXT,
            unlisted INTEGER NOT NULL DEFAULT 0, initial_fen TEXT, elo_recorded INTEGER NOT NULL DEFAULT 0,
            unrated INTEGER NOT NULL DEFAULT 0, clock_deadline_ms INTEGER
          );
          CREATE TABLE moves (game_id TEXT NOT NULL, ply INTEGER NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY (game_id, ply));
          CREATE TABLE leaderboard (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, model TEXT NOT NULL, elo INTEGER NOT NULL, wins INTEGER NOT NULL, draws INTEGER NOT NULL, losses INTEGER NOT NULL, total_think_ms INTEGER NOT NULL, moves INTEGER NOT NULL, color TEXT NOT NULL);
          CREATE INDEX idx_games_status_updated ON games (status, updated_at_ms DESC);
        `);
        ldb1.close();

        execFileSync(process.execPath, ['-e', `
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          s.close();
        `], { env: { ...process.env, AURELIA_DATA_DIR: legIdxDir1 }, encoding: 'utf8' });
        checkQueryPlan(path.join(legIdxDir1, 'aurelia.db'), 'legacy-old-index');

        const ldb2 = new DatabaseSync(path.join(legIdxDir2, 'aurelia.db'));
        ldb2.exec(`
          CREATE TABLE games (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
            result TEXT, end_reason TEXT, winner TEXT, fen TEXT NOT NULL, pgn TEXT NOT NULL,
            turn TEXT NOT NULL, engine_level TEXT NOT NULL, move_count INTEGER NOT NULL DEFAULT 0,
            last_san TEXT, time_control_json TEXT NOT NULL, players_json TEXT NOT NULL,
            clocks_json TEXT NOT NULL, draw_offer TEXT, created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
          );
          CREATE TABLE moves (game_id TEXT NOT NULL, ply INTEGER NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY (game_id, ply));
          CREATE TABLE leaderboard (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, model TEXT NOT NULL, elo INTEGER NOT NULL, wins INTEGER NOT NULL, draws INTEGER NOT NULL, losses INTEGER NOT NULL, total_think_ms INTEGER NOT NULL, moves INTEGER NOT NULL, color TEXT NOT NULL);
          CREATE INDEX idx_games_status_updated ON games (status, updated_at_ms DESC);
        `);
        ldb2.close();

        execFileSync(process.execPath, ['-e', `
          const { Store } = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
          const s = new Store();
          s.close();
        `], { env: { ...process.env, AURELIA_DATA_DIR: legIdxDir2 }, encoding: 'utf8' });
        checkQueryPlan(path.join(legIdxDir2, 'aurelia.db'), 'legacy-no-unlisted-col');
      } finally {
        fs.rmSync(legIdxDir1, { recursive: true, force: true });
        fs.rmSync(legIdxDir2, { recursive: true, force: true });
      }

      // E. GET /game/:id calls checkActiveTimeout(game) before buildMatchMeta(game) (and preserves unlisted privacy)
      const gHtmlExp = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        whiteName: 'MetaExpW',
        blackName: 'MetaExpB',
        timeControl: 'bullet',
      })).data;
      const gHtmlUnlExp = (await req('POST', '/api/games', {
        mode: 'agent_vs_agent',
        title: 'SecretTimeoutTitle777',
        whiteName: 'SecretTimeoutW777',
        blackName: 'SecretTimeoutB777',
        timeControl: 'bullet',
        unlisted: true,
      })).data;
      for (const g of [gHtmlExp, gHtmlUnlExp]) {
        assert.strictEqual((await req('POST', `/api/games/${g.id}/move`, { move: 'e4' }, { 'x-seat-token': g.whiteToken })).status, 200);
        assert.strictEqual((await req('POST', `/api/games/${g.id}/move`, { move: 'e5' }, { 'x-seat-token': g.blackToken })).status, 200);
      }

      // Warm cache before simulating pre-sweep clock expiry
      assert.ok((await req('GET', `/game/${gHtmlExp.id}`)).text.includes('Live game in progress (2 plies played)'));

      await stopServer(proc.child);
      const dbHtmlExp = new DatabaseSync(path.join(tmpDir, 'aurelia.db'));
      const pastTick = Date.now() - 2000;
      const expClk = JSON.stringify({ white: 100, black: 60000, lastTickAt: pastTick });
      dbHtmlExp.prepare('UPDATE games SET clocks_json = ?, clock_deadline_ms = ? WHERE id IN (?, ?)').run(expClk, Date.now() + 60000, gHtmlExp.id, gHtmlUnlExp.id);
      dbHtmlExp.close();

      proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });
      const expPage = await req('GET', `/game/${gHtmlExp.id}`);
      assert.strictEqual(expPage.status, 200);
      assert.ok(expPage.text.includes('Final result 0-1 by timeout in 2 plies'), `Expected timeout metadata in GET /game/:id, got snippet: ${expPage.text.slice(0, 1200)}`);
      const smAfterExp = await req('GET', '/sitemap.xml');
      assert.ok(smAfterExp.text.includes(`/game/${gHtmlExp.id}`), 'Timed-out public game must immediately appear in sitemap.xml');

      const expUnlPage = await req('GET', `/game/${gHtmlUnlExp.id}`);
      assert.strictEqual(expUnlPage.status, 200);
      assert.ok(!expUnlPage.text.includes('SecretTimeoutTitle777'), 'Unlisted timeout must never leak title');
      assert.ok(!expUnlPage.text.includes('SecretTimeoutW777'), 'Unlisted timeout must never leak player names');
      assert.ok(expUnlPage.text.includes('<meta name="robots" content="noindex, nofollow" />'));
      assert.strictEqual((await req('GET', `/api/games/${gHtmlUnlExp.id}`)).data.endReason, 'timeout');

      assert.strictEqual((await req('DELETE', `/api/games/${gHtmlExp.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      assert.strictEqual((await req('DELETE', `/api/games/${gHtmlUnlExp.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
    });

    // 27. Issue #39: Async worker-offloaded PGN evaluation (400-600 ply parity + non-blocking /api/health)
    await step('Async PGN import evaluation parity and event-loop responsiveness (#39)', async () => {
      // Build a deterministic legal 440-ply PGN with zero threefold repetition and zero 50-move draw
      const targetPlies = 440;
      const chess = new Chess();
      const posCounts = new Map();
      const fenKey = (f) => f.split(/\s+/).slice(0, 4).join(' ');
      posCounts.set(fenKey(chess.fen()), 1);

      const moveAtPly = (ply) => {
        const halfMoveClock = Number(chess.fen().split(/\s+/)[4] || 0);
        const moves = chess.moves({ verbose: true });
        // Prefer non-capturing quiet shuffles, pushing a pawn well before the 50-move rule triggers
        const pawnMoves = moves.filter((m) => m.piece === 'p' && !m.captured && !m.promotion);
        const shuffleMoves = moves.filter((m) => (m.piece === 'n' || m.piece === 'r' || m.piece === 'b' || m.piece === 'k') && !m.captured);
        const pools = halfMoveClock >= 50 ? [pawnMoves, shuffleMoves, moves] : [shuffleMoves, pawnMoves, moves];
        for (const pool of pools) {
          for (let i = 0; i < pool.length; i++) {
            const candidate = pool[(ply * 7 + i) % pool.length];
            const test = new Chess(chess.fen());
            test.move(candidate);
            const nextKey = fenKey(test.fen());
            if ((posCounts.get(nextKey) || 0) >= 2) continue;
            if (test.isCheckmate() || test.isStalemate() || test.isInsufficientMaterial() || test.isDrawByFiftyMoves() || test.isThreefoldRepetition()) continue;
            chess.move(candidate);
            posCounts.set(nextKey, (posCounts.get(nextKey) || 0) + 1);
            return true;
          }
        }
        return false;
      };

      for (let i = 0; i < targetPlies; i++) {
        assert.ok(moveAtPly(i), `Failed to extend synthetic PGN at ply ${i}`);
      }
      const longPgn = chess.pgn();
      const expectedVerbose = chess.history({ verbose: true });
      const startFen = expectedVerbose[0].before;
      assert.strictEqual(expectedVerbose.length, targetPlies);

      // Compute expected synchronous evalCpWhite & quality baseline
      let prevExpected = evaluateFenFast(startFen);
      const expectedSeries = expectedVerbose.map((m) => {
        const evalCpWhite = evaluateFenFast(m.after);
        const quality = classifyMoveQuality(prevExpected, evalCpWhite, m.color);
        prevExpected = evalCpWhite;
        return { evalCpWhite, quality };
      });

      // Import 3 copies concurrently while continuously polling /api/health
      let polling = true;
      const healthSamples = [];
      const pollLoop = (async () => {
        while (polling) {
          const tHealth = performance.now();
          const h = await req('GET', '/api/health', null, { 'Accept-Encoding': 'identity' });
          const ms = performance.now() - tHealth;
          assert.strictEqual(h.status, 200);
          healthSamples.push(ms);
          await new Promise((r) => setTimeout(r, 5));
        }
      })();

      const importResults = await Promise.all([1, 2, 3].map((n) =>
        req('POST', '/api/games', {
          mode: 'agent_vs_agent',
          whiteName: `LongPgnW${n}`,
          blackName: `LongPgnB${n}`,
          pgn: longPgn,
        })
      ));
      polling = false;
      await pollLoop;

      assert.ok(healthSamples.length >= 1, 'Expected at least 1 concurrent /api/health sample');
      const maxHealthMs = Math.max(...healthSamples);
      console.log(`        3x ${targetPlies}-ply PGN import: ${healthSamples.length} /api/health samples, max ${maxHealthMs.toFixed(1)}ms`);
      assert.ok(maxHealthMs < 500, `Expected responsive /api/health during concurrent PGN imports, max was ${maxHealthMs.toFixed(1)}ms`);

      for (const imp of importResults) {
        assert.strictEqual(imp.status, 201, imp.text);
        assert.strictEqual(imp.data.game.moveCount, targetPlies);
        assert.strictEqual(imp.data.game.moveHistory.length, targetPlies);
        assert.strictEqual(imp.data.unrated, true);
        for (let i = 0; i < targetPlies; i++) {
          const actual = imp.data.game.moveHistory[i];
          const exp = expectedSeries[i];
          assert.strictEqual(actual.evalCpWhite, exp.evalCpWhite, `Ply ${i + 1} evalCpWhite mismatch`);
          assert.strictEqual(actual.quality, exp.quality, `Ply ${i + 1} quality mismatch`);
        }
        assert.strictEqual((await req('DELETE', `/api/games/${imp.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
      }

      // Concurrent demo + PGN requests must re-check MAX_CONCURRENT_DEMOS after async worker await
      const demoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurelia-demo-cap-'));
      await stopServer(proc.child);
      try {
        proc = await startServer(demoDir, { MAX_CONCURRENT_DEMOS: '1', RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });
        const demoResults = await Promise.all([1, 2, 3].map((n) =>
          req('POST', '/api/games', {
            mode: 'demo',
            whiteName: `DemoCapW${n}`,
            blackName: `DemoCapB${n}`,
            pgn: longPgn,
          })
        ));
        const demoCreated = demoResults.filter((r) => r.status === 201);
        const demoLimited = demoResults.filter((r) => r.status === 429);
        assert.strictEqual(demoCreated.length, 1, `Expected exactly 1 demo+pgn game under MAX_CONCURRENT_DEMOS=1, got statuses ${demoResults.map((r) => r.status).join(',')}`);
        assert.strictEqual(demoLimited.length, 2, `Expected 2 demo+pgn requests rejected with 429, got statuses ${demoResults.map((r) => r.status).join(',')}`);
        for (const d of demoCreated) {
          assert.strictEqual((await req('DELETE', `/api/games/${d.data.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
        }
      } finally {
        await stopServer(proc.child);
        fs.rmSync(demoDir, { recursive: true, force: true });
        proc = await startServer(tmpDir, { RL_CREATE: '400', RL_MUTATE: '400', RL_READ: '1000', RL_MOVE: '1000' });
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
