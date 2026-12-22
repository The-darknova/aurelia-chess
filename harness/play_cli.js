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
  create [--mode agent_vs_engine|agent_vs_agent|human_vs_agent] [--side white|black|random] [--name NAME] [--level casual|club|strong|master]
  join   <gameId> [--side auto|white|black] [--name NAME]
  state  <gameId>
  move   <gameId> <SAN_or_UCI> [--thought "..."] [--confidence 85] [--token TOKEN]
  wait   <gameId> [--side white|black] [--timeout 30000]
  resign <gameId> [--side white|black] [--token TOKEN]
  list
  leaderboard`);
    return;
  }

  switch (cmd) {
    case 'create': {
      const data = await req('/api/games', {
        method: 'POST',
        body: JSON.stringify({
          mode: flags.mode || 'agent_vs_engine',
          agentSide: flags.side || 'white',
          agentName: flags.name || 'CLI Agent',
          agentModel: flags.model || 'CLI Harness',
          engineLevel: flags.level || 'club',
          timeControl: flags.tc || 'unlimited',
        }),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'join': {
      const id = pos[1];
      const data = await req(`/api/games/${id}/join`, {
        method: 'POST',
        body: JSON.stringify({ side: flags.side || 'auto', name: flags.name || 'CLI Agent', model: flags.model || 'CLI Harness' }),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'state': {
      const data = await req(`/api/games/${pos[1]}/state`);
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'move': {
      const [, id, move] = pos;
      const headers = flags.token ? { 'x-seat-token': flags.token } : {};
      const data = await req(`/api/games/${id}/move`, {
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
      const data = await req(`/api/games/${id}/wait`, {
        method: 'POST',
        body: JSON.stringify({ forSide: flags.side, timeoutMs: Number(flags.timeout || 30000) }),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'resign': {
      const id = pos[1];
      const data = await req(`/api/games/${id}/resign`, {
        method: 'POST',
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
