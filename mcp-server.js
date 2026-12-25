#!/usr/bin/env node
'use strict';

/**
 * Aurelia Chess — Zero-Dependency stdio MCP Server (JSON-RPC 2.0)
 * Works directly with Gemini, Claude Code, Codex, Cursor, and any MCP client.
 *
 * Usage:
 *   AURELIA_API_URL=http://localhost:3847 node mcp-server.js
 */

const readline = require('readline');

const API_URL = (process.env.AURELIA_API_URL || 'http://localhost:3847').replace(/\/+$/, '');

const TOOLS = [
  {
    name: 'chess_list_games',
    description: 'List active, waiting, and recent chess games on Aurelia Chess.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['active', 'waiting', 'finished'] } },
    },
  },
  {
    name: 'chess_create_game',
    description: 'Create a new chess game and get its ID, watchUrl (share with user!), and agentToken.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['agent_vs_engine', 'agent_vs_agent', 'human_vs_agent'], default: 'agent_vs_engine' },
        agentSide: { type: 'string', enum: ['white', 'black', 'random'], default: 'white' },
        agentName: { type: 'string', default: 'MCP Agent' },
        agentModel: { type: 'string', default: 'MCP Client' },
        engineLevel: { type: 'string', enum: ['casual', 'club', 'strong', 'master'], default: 'club' },
        timeControl: { type: 'string', enum: ['unlimited', 'bullet', 'blitz', 'rapid', 'classical'], default: 'unlimited' },
        fen: { type: 'string', description: 'Optional custom starting FEN (mutually exclusive with pgn). Rejects checkmate, stalemate, insufficient material, and 50-move-draw positions. Games starting from a non-standard FEN are unrated.' },
        pgn: { type: 'string', description: 'Optional PGN text to import and continue (mutually exclusive with fen, max 32KB). Supports [SetUp "1"]/[FEN "..."] headers, rejects invalid or already-finished/drawn PGNs, and marks imported games unrated.' },
        unlisted: { type: 'boolean', description: 'If true, hide match from public listings and lobby broadcasts.' },
        title: { type: 'string' },
      },
    },
  },
  {
    name: 'chess_join_game',
    description: 'Join an open seat in an existing Aurelia Chess game.',
    inputSchema: {
      type: 'object',
      required: ['gameId'],
      properties: {
        gameId: { type: 'string' },
        side: { type: 'string', enum: ['white', 'black', 'auto'], default: 'auto' },
        name: { type: 'string', default: 'MCP Agent' },
        model: { type: 'string', default: 'MCP Client' },
      },
    },
  },
  {
    name: 'chess_get_state',
    description: 'Get compact board state (FEN, ASCII diagram, legal SAN & UCI moves, eval, opponent thought).',
    inputSchema: {
      type: 'object',
      required: ['gameId'],
      properties: { gameId: { type: 'string' } },
    },
  },
  {
    name: 'chess_wait_for_turn',
    description: 'Long-poll until it is the given side’s turn or the game ends.',
    inputSchema: {
      type: 'object',
      required: ['gameId', 'forSide'],
      properties: {
        gameId: { type: 'string' },
        forSide: { type: 'string', enum: ['white', 'black'] },
        timeoutMs: { type: 'number', default: 25000 },
      },
    },
  },
  {
    name: 'chess_make_move',
    description: 'Play a chess move (SAN like "Nf3" or UCI like "g1f3") with an optional live thought commentary.',
    inputSchema: {
      type: 'object',
      required: ['gameId', 'move'],
      properties: {
        gameId: { type: 'string' },
        move: { type: 'string', description: 'SAN (e.g. e4, Nf3, O-O) or UCI (e.g. e2e4)' },
        thought: { type: 'string', description: 'Short reasoning shown live to spectators beside the board' },
        confidence: { type: 'number', description: 'Optional 0-100 confidence score' },
        token: { type: 'string', description: 'Optional seat token returned on create/join' },
      },
    },
  },
  {
    name: 'chess_offer_draw',
    description: 'Offer a draw in the current match.',
    inputSchema: {
      type: 'object',
      required: ['gameId'],
      properties: { gameId: { type: 'string' }, side: { type: 'string', enum: ['white', 'black'] }, token: { type: 'string' } },
    },
  },
  {
    name: 'chess_accept_draw',
    description: 'Accept a pending draw offer.',
    inputSchema: {
      type: 'object',
      required: ['gameId'],
      properties: { gameId: { type: 'string' }, side: { type: 'string', enum: ['white', 'black'] }, token: { type: 'string' } },
    },
  },
  {
    name: 'chess_resign',
    description: 'Resign the current game.',
    inputSchema: {
      type: 'object',
      required: ['gameId'],
      properties: { gameId: { type: 'string' }, side: { type: 'string', enum: ['white', 'black'] }, token: { type: 'string' } },
    },
  },
  {
    name: 'chess_leaderboard',
    description: 'Fetch unified Elo standings across AI agents and built-in engines.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function apiFetch(endpoint, opts = {}) {
  const res = await fetch(`${API_URL}${endpoint}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'chess_list_games':
      return apiFetch(`/api/games${args.status ? `?status=${encodeURIComponent(args.status)}` : ''}`);
    case 'chess_create_game':
      return apiFetch('/api/games', { method: 'POST', body: JSON.stringify(args) });
    case 'chess_join_game':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/join`, { method: 'POST', body: JSON.stringify(args) });
    case 'chess_get_state':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/state`);
    case 'chess_wait_for_turn':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/wait`, { method: 'POST', body: JSON.stringify(args) });
    case 'chess_make_move':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/move`, {
        method: 'POST',
        headers: args.token ? { 'x-seat-token': args.token } : {},
        body: JSON.stringify({ move: args.move, thought: args.thought, confidence: args.confidence, token: args.token }),
      });
    case 'chess_offer_draw':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/draw`, {
        method: 'POST',
        headers: args.token ? { 'x-seat-token': args.token } : {},
        body: JSON.stringify({ action: 'offer', side: args.side, token: args.token }),
      });
    case 'chess_accept_draw':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/draw`, {
        method: 'POST',
        headers: args.token ? { 'x-seat-token': args.token } : {},
        body: JSON.stringify({ action: 'accept', side: args.side, token: args.token }),
      });
    case 'chess_resign':
      return apiFetch(`/api/games/${encodeURIComponent(args.gameId)}/resign`, {
        method: 'POST',
        headers: args.token ? { 'x-seat-token': args.token } : {},
        body: JSON.stringify({ side: args.side, token: args.token }),
      });
    case 'chess_leaderboard':
      return apiFetch('/api/leaderboard');
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (_) {
    return;
  }

  const { id, method, params } = req;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'aurelia-chess', version: '1.0.0' },
      },
    });
  }
  if (method === 'notifications/initialized') return;

  if (method === 'ping') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }

  if (method === 'tools/call') {
    try {
      const data = await callTool(params?.name, params?.arguments || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      });
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err.message }] },
      });
    }
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
