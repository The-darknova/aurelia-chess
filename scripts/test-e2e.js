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
const WebSocket = require('ws');

const { chooseBestMove, evaluateFenFast } = require('../server/engine');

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

    // 2. Security headers & strict CSP
    await step('Security headers, strict CSP, and hidden x-powered-by', async () => {
      const root = await req('GET', '/');
      assert.strictEqual(root.status, 200);
      assert.strictEqual(root.headers['x-powered-by'], undefined);
      assert.strictEqual(root.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(root.headers['x-frame-options'], 'DENY');
      assert.strictEqual(root.headers['referrer-policy'], 'no-referrer');
      assert.ok(root.headers['content-security-policy'].includes("script-src 'self'"));
      assert.ok(!root.headers['content-security-policy'].includes("script-src 'self' 'unsafe-inline'"));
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

    // 6. WebSocket move auth + annotation sanitization
    await step('WebSocket move token enforcement and annotation sanitization', async () => {
      const gWs = (await req('POST', '/api/games', { mode: 'agent_vs_agent', whiteName: 'WsW', blackName: 'WsB' })).data;
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?gameId=${gWs.id}`);
        const seen = [];
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'move', gameId: gWs.id, move: 'e4' }));
          ws.send(JSON.stringify({
            type: 'annotate',
            gameId: gWs.id,
            annotations: [
              { type: 'arrow', from: 'e2', to: 'e4', color: 'amber' },
              { type: 'arrow', from: 'bad', to: 'z9', color: 'evil' },
            ],
          }));
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          seen.push(msg);
          if (msg.event === 'board:annotate') {
            try {
              assert.ok(seen.some((m) => m.event === 'error' && m.status === 401));
              assert.deepStrictEqual(msg.payload.annotations, [{ type: 'arrow', from: 'e2', to: 'e4', color: 'amber' }]);
              ws.close();
              resolve();
            } catch (e) {
              ws.close();
              reject(e);
            }
          }
        });
        ws.on('error', reject);
      });
      assert.strictEqual((await req('DELETE', `/api/games/${gWs.id}`, null, { 'x-admin-key': 'ci_admin_secret_key' })).status, 200);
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

      const lbAfter = (await req('GET', '/api/leaderboard')).data.leaderboard;
      assert.ok(!lbAfter.some((p) => p.name === 'FenUnratedW' || p.name === 'FenUnratedB'), 'Custom-FEN game must not create leaderboard entries after restart');
      assert.deepStrictEqual(lbAfter, lbBeforeRestart);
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
