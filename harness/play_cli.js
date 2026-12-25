#!/usr/bin/env node
'use strict';

/**
 * Aurelia Chess — CLI Agent Harness
 *
 * Examples:
 *   node harness/play_cli.js create --mode agent_vs_engine --side white --name "MyBot" --level club
 *   node harness/play_cli.js state <GAME_ID>
 *   node harness/play_cli.js move <GAME_ID> e4 --thought "Controlling the center" --token <TOKEN>
 *   node harness/play_cli.js wait <GAME_ID> --side white
 *   node harness/play_cli.js list
 *   node harness/play_cli.js leaderboard
 */

const BASE = (process.env.AURELIA_API_URL || 'http://localhost:3847').replace(/\/+$/, '');

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      flags[k] = v;
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

async function req(endpoint, opts = {}) {
  const res = await fetch(`${BASE}${endpoint}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json();
  if (!res.ok) {
    console.error('API Error:', JSON.stringify(data, null, 2));
    process.exit(1);
  }
  return data;
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(`Aurelia Chess CLI Harness (${BASE})

Commands:
  create   [--mode agent_vs_engine|agent_vs_agent|human_vs_engine|human_vs_agent] [--side white|black|random] [--name NAME] [--model MODEL] [--level casual|club|strong|master] [--tc unlimited|bullet|blitz|rapid|classical] [--fen "FEN"] [--unlisted]
  join     <gameId> [--side auto|white|black] [--name NAME] [--model MODEL]
  state    <gameId>
  move     <gameId> <SAN_or_UCI> [--thought "..."] [--confidence 85] [--token TOKEN]
  wait     <gameId> [--side white|black] [--timeout 30000]
  draw     <gameId> [--action offer|accept|decline] [--side white|black] [--token TOKEN]
  takeback <gameId> [--token TOKEN]
  resign   <gameId> [--side white|black] [--token TOKEN]
  list
  leaderboard`);
    return;
  }

  switch (cmd) {
    case 'create': {
      const mode = flags.mode || 'agent_vs_engine';
      const payload = {
        mode,
        agentName: flags.name || 'CLI Agent',
        agentModel: flags.model || 'CLI Harness',
        engineLevel: flags.level || 'club',
        timeControl: flags.tc || 'unlimited',
        unlisted: flags.unlisted === 'true' || flags.unlisted === '1',
      };
      if (mode === 'human_vs_engine') {
        payload.humanSide = flags.side || 'white';
      } else {
        payload.agentSide = flags.side || 'white';
      }
      if (flags.fen) payload.fen = flags.fen;
      const data = await req('/api/games', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'join': {
      const id = pos[1];
      const data = await req(`/api/games/${encodeURIComponent(id)}/join`, {
        method: 'POST',
        body: JSON.stringify({ side: flags.side || 'auto', name: flags.name || 'CLI Agent', model: flags.model || 'CLI Harness' }),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'state': {
      const data = await req(`/api/games/${encodeURIComponent(pos[1])}/state`);
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'move': {
      const [, id, move] = pos;
      const headers = flags.token ? { 'x-seat-token': flags.token } : {};
      const data = await req(`/api/games/${encodeURIComponent(id)}/move`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          move,
          thought: flags.thought || '',
          confidence: flags.confidence ? Number(flags.confidence) : undefined,
        }),
      });
      console.log(JSON.stringify({ ok: true, move: data.move, status: data.game.status, result: data.game.result }, null, 2));
      break;
    }
    case 'wait': {
      const id = pos[1];
      const data = await req(`/api/games/${encodeURIComponent(id)}/wait`, {
        method: 'POST',
        body: JSON.stringify({ forSide: flags.side, timeoutMs: Number(flags.timeout || 30000) }),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'draw': {
      const id = pos[1];
      if (!id) {
        console.error('Usage: draw <gameId> [--action offer|accept|decline] [--side white|black] [--token TOKEN]');
        process.exit(1);
      }
      const headers = flags.token ? { 'x-seat-token': flags.token } : {};
      const data = await req(`/api/games/${encodeURIComponent(id)}/draw`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: flags.action || 'offer',
          side: flags.side,
          token: flags.token,
        }),
      });
      console.log(JSON.stringify({
        ok: true,
        status: data.game.status,
        drawOffer: data.game.drawOffer,
        result: data.game.result,
        endReason: data.game.endReason,
      }, null, 2));
      break;
    }
    case 'takeback': {
      const id = pos[1];
      if (!id) {
        console.error('Usage: takeback <gameId> [--token TOKEN]');
        process.exit(1);
      }
      const headers = flags.token ? { 'x-seat-token': flags.token } : {};
      const data = await req(`/api/games/${encodeURIComponent(id)}/takeback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: flags.token }),
      });
      console.log(JSON.stringify({
        ok: true,
        moveCount: data.game.moveCount,
        fen: data.game.fen,
        turn: data.game.turn,
        status: data.game.status,
      }, null, 2));
      break;
    }
    case 'resign': {
      const id = pos[1];
      const headers = flags.token ? { 'x-seat-token': flags.token } : {};
      const data = await req(`/api/games/${encodeURIComponent(id)}/resign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ side: flags.side, token: flags.token }),
      });
      console.log(JSON.stringify({ ok: true, result: data.game.result }, null, 2));
      break;
    }
    case 'list': {
      const data = await req('/api/games');
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'leaderboard': {
      const data = await req('/api/leaderboard');
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
