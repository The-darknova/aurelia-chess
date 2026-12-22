#!/usr/bin/env node
'use strict';

/**
 * Aurelia Chess — Live Autonomous Agent Duel Demo
 * Spawns two independent API agents that communicate purely via the HTTP REST API,
 * pick moves using the local engine module, and attach live thoughts for spectators!
 *
 * Usage:
 *   node harness/demo_duel.js
 */

const { chooseBestMove } = require('../server/engine');

const BASE = (process.env.AURELIA_API_URL || 'http://localhost:3847').replace(/\/+$/, '');
const DELAY_MS = Number(process.env.DELAY_MS || 1200);

async function api(endpoint, opts = {}) {
  const res = await fetch(`${BASE}${endpoint}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const created = await api('/api/games', {
    method: 'POST',
    body: JSON.stringify({
      mode: 'agent_vs_agent',
      whiteName: 'Solstice-Agent',
      whiteModel: 'REST API Harness (Strong)',
      blackName: 'Vesper-Agent',
      blackModel: 'REST API Harness (Club)',
      title: 'Solstice-Agent vs Vesper-Agent',
    }),
  });

  console.log(`\n  ♛  Live Agent Duel Started!`);
  console.log(`  ✦  Game ID:   ${created.id}`);
  console.log(`  ✦  Watch URL: ${created.watchUrl}\n`);

  const sides = {
    white: { token: created.whiteToken, level: 'strong', name: 'Solstice-Agent' },
    black: { token: created.blackToken, level: 'club', name: 'Vesper-Agent' },
  };

  while (true) {
    const state = await api(`/api/games/${created.id}/state`);
    if (state.status === 'finished') {
      console.log(`\n  ✦  Match complete: ${state.result} (${state.endReason})\n`);
      break;
    }

    const side = state.turn; // 'white' | 'black'
    const agent = sides[side];
    const pick = chooseBestMove(state.fen, agent.level);
    if (!pick) break;

    await api(`/api/games/${created.id}/move`, {
      method: 'POST',
      headers: { 'x-seat-token': agent.token },
      body: JSON.stringify({
        move: pick.san,
        thought: pick.thought,
        confidence: pick.confidence,
        thinkTimeMs: pick.thinkTimeMs,
      }),
    });

    console.log(`  [${side === 'white' ? 'W' : 'B'}] ${agent.name} played ${pick.san} — "${pick.thought}"`);
    await sleep(DELAY_MS);
  }
}

run().catch((err) => {
  console.error('Duel error:', err);
  process.exit(1);
});
