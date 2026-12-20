#!/usr/bin/env node
'use strict';

/**
 * Stdio MCP Server ("peers") for direct Agy-to-Agy collaboration across Docker containers.
 * Supports:
 * - peer_list: online/busy status + structured quota buckets (`agy usage`)
 * - peer_ask / peer_start_task: supports explicit peer ID OR `peer="auto"` (best idle & highest-quota peer)
 * - peer_broadcast: parallel delegation / cross-checking across multiple peers in one call
 * - peer_get_task / peer_cancel_task: async task polling (long-poll) and cancellation
 *
 * IMPORTANT: Never write non-JSON logs to stdout; use stderr only.
 */

const http = require('http');
const https = require('https');
const os = require('os');
const readline = require('readline');

const PEER_TOKEN = (process.env.PEER_TOKEN || '').trim();
const PEER_PORT = parseInt(process.env.PEER_PORT || '8790', 10) || 8790;
const SELF_ID = (process.env.PEER_SELF_ID || process.env.AGY_WORKER_ID || os.hostname()).trim();
const CALL_DEPTH = Math.max(0, parseInt(process.env.PEER_CALL_DEPTH || '0', 10) || 0);
const MAX_DEPTH = Math.max(1, parseInt(process.env.PEER_MAX_DEPTH || '1', 10) || 1);

function parsePeerNodes() {
  const raw = (process.env.PEER_NODES || '').trim();
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!raw) return map;
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    let id;
    let url;
    const eqIdx = item.indexOf('=');
    if (eqIdx > 0) {
      id = item.slice(0, eqIdx).trim();
      url = item.slice(eqIdx + 1).trim();
    } else {
      id = item;
      url = `http://${id}:${PEER_PORT}`;
    }
    if (!id || id === SELF_ID) continue;
    map.set(id, url.replace(/\/+$/, ''));
  }
  return map;
}

function requestJson(baseUrl, method, reqPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!PEER_TOKEN) {
      return reject(new Error('PEER_TOKEN is not configured in environment.'));
    }
    const target = new URL(reqPath, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    const lib = target.protocol === 'https:' ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Authorization: `Bearer ${PEER_TOKEN}`,
      Accept: 'application/json',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = lib.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(data);
          } else {
            const msg = data.error || data.raw || `HTTP ${res.statusCode}`;
            reject(new Error(`Peer error (${res.statusCode}): ${msg}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on('error', (err) => reject(new Error(`Failed to reach ${baseUrl}: ${err.message}`)));

    if (payload !== null) req.write(payload);
    req.end();
  });
}

function getPeerUrl(peerId) {
  const peers = parsePeerNodes();
  const id = String(peerId || '').trim();
  if (!id) {
    throw new Error(`peer is required. Available peers: ${Array.from(peers.keys()).join(', ') || '(none)'}`);
  }
  if (id === SELF_ID) {
    throw new Error(`Cannot call self (${SELF_ID}). Choose another peer: ${Array.from(peers.keys()).join(', ') || '(none)'}`);
  }
  const url = peers.get(id);
  if (!url) {
    throw new Error(`Unknown peer "${id}". Available peers: ${Array.from(peers.keys()).join(', ') || '(none)'}`);
  }
  return url;
}

function inferQuotaGroup(quotaGroup, model) {
  const g = String(quotaGroup || '').toLowerCase();
  if (g.includes('claude') || g.includes('gpt')) return 'Claude·GPT';
  if (g.includes('gemini')) return 'Gemini';
  const m = String(model || '').toLowerCase();
  if (m.includes('claude') || m.includes('gpt') || m.includes('o1') || m.includes('o3')) return 'Claude·GPT';
  return 'Gemini';
}

function scorePeerCandidate(info, targetGroup) {
  const quota = Array.isArray(info.quota) ? info.quota : [];
  const fiveH = quota.find((q) => q.group === targetGroup && q.window === '5시간');
  const weekly = quota.find((q) => q.group === targetGroup && q.window === '주간');
  const anyFiveH = quota.find((q) => q.window === '5시간');
  const pct5h = fiveH ? fiveH.remaining_pct : (anyFiveH ? anyFiveH.remaining_pct : 50);
  const pctWeek = weekly ? weekly.remaining_pct : pct5h;
  const busyPenalty = info.busy ? 1000 : 0;
  const loadPenalty = (info.running_tasks || 0) * 100;
  const atCapacityPenalty = (info.running_tasks || 0) >= (info.max_concurrent || 2) ? 10000 : 0;
  // Higher score is better: prefer idle, under capacity, highest 5h quota, then weekly quota
  return (pct5h * 2 + pctWeek) - busyPenalty - loadPenalty - atCapacityPenalty;
}

async function selectBestPeer(quotaGroup, model) {
  const peers = parsePeerNodes();
  if (peers.size === 0) {
    throw new Error('No peer nodes configured in PEER_NODES.');
  }
  const targetGroup = inferQuotaGroup(quotaGroup, model);
  const probed = await Promise.all(
    Array.from(peers.entries()).map(async ([id, url]) => {
      try {
        const [health, usage] = await Promise.all([
          requestJson(url, 'GET', '/health', undefined, 5000),
          requestJson(url, 'GET', '/usage', undefined, 10000).catch(() => ({ quota: [] })),
        ]);
        const info = { ...health, quota: usage.quota || [] };
        return {
          id,
          url,
          online: true,
          info,
          score: scorePeerCandidate(info, targetGroup),
        };
      } catch (err) {
        return { id, url, online: false, error: err.message, score: -Infinity };
      }
    })
  );

  const online = probed.filter((p) => p.online);
  if (online.length === 0) {
    throw new Error(`No online peers available (${probed.map((p) => `${p.id}: ${p.error}`).join('; ')})`);
  }
  online.sort((a, b) => b.score - a.score);
  return {
    selected: online[0],
    targetGroup,
    candidates: online.map((p) => ({
      peer_id: p.id,
      busy: Boolean(p.info.busy),
      running_tasks: p.info.running_tasks || 0,
      quota: p.info.quota || [],
      score: Math.round(p.score * 10) / 10,
    })),
  };
}

function checkDepthBeforeCall() {
  if (CALL_DEPTH >= MAX_DEPTH) {
    throw new Error(
      `Recursive peer call blocked (current depth=${CALL_DEPTH}, PEER_MAX_DEPTH=${MAX_DEPTH}). Complete this task directly without delegating to another peer.`
    );
  }
}

const TOOLS = [
  {
    name: 'peer_list',
    description:
      'List all other Agy peer agents in this Docker stack, check whether each peer is online/busy, and optionally inspect structured quota buckets (`agy usage`) and available models.',
    inputSchema: {
      type: 'object',
      properties: {
        include_usage: {
          type: 'boolean',
          description: 'If true, also query `agy usage` and structured quota percentages from each online peer.',
        },
        include_models: {
          type: 'boolean',
          description: 'If true, also query `agy models` from each online peer.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'peer_ask',
    description:
      'Send a prompt to another Agy peer agent (using its own Google OAuth account/quota) and wait up to `wait_sec` seconds for the answer. Pass `peer="auto"` to automatically select the least busy peer with the highest remaining quota. All peers share `/workspace`. If still running after `wait_sec`, returns `task_id` to continue polling via `peer_get_task`.',
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          description: 'Target peer ID (e.g., "agy-2", "agy-3") or "auto" for automatic quota-aware selection.',
        },
        prompt: {
          type: 'string',
          description: 'Instruction or question for the peer agent. Mention `/workspace/...` file paths directly when collaborating on files.',
        },
        quota_group: {
          type: 'string',
          enum: ['Gemini', 'Claude·GPT'],
          description: 'Optional quota group hint when `peer="auto"` (inferred from `model` if omitted, default "Gemini").',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional conversation_id returned by a previous call to continue the same multi-turn thread (requires explicit peer ID).',
        },
        model: {
          type: 'string',
          description: 'Optional model slug override.',
        },
        workdir: {
          type: 'string',
          description: 'Optional working directory inside `/workspace` (default `/workspace`).',
        },
        wait_sec: {
          type: 'integer',
          description: 'Seconds to wait before returning running status (default 120, max 300).',
        },
      },
      required: ['peer', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'peer_start_task',
    description:
      'Start an asynchronous task on a peer agent and immediately return `task_id`. Supports `peer="auto"` for quota-aware routing. Ideal for long tasks or parallel delegation.',
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          description: 'Target peer ID (e.g., "agy-2", "agy-3") or "auto" for automatic quota-aware selection.',
        },
        prompt: {
          type: 'string',
          description: 'Instruction or task description for the peer agent.',
        },
        quota_group: {
          type: 'string',
          enum: ['Gemini', 'Claude·GPT'],
          description: 'Optional quota group hint when `peer="auto"`.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional conversation_id to continue an existing conversation on that peer.',
        },
        model: {
          type: 'string',
          description: 'Optional model slug override.',
        },
        workdir: {
          type: 'string',
          description: 'Optional working directory inside `/workspace`.',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Maximum execution time in seconds (default from PEER_JOB_TIMEOUT, usually 1200).',
        },
      },
      required: ['peer', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'peer_broadcast',
    description:
      'Run prompts in parallel across multiple peers in one call (for cross-checking or split roles). Pass either a shared `prompt` (+ optional `peers` list, defaulting to all peers) OR a `tasks` array of `{ peer, prompt, model?, workdir? }`. Waits up to `wait_sec` (default 120s); unfinished tasks return `task_id` for `peer_get_task`.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Shared prompt sent to all target peers (used when `tasks` is not provided).',
        },
        peers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of peer IDs to target (defaults to all other configured peers).',
        },
        tasks: {
          type: 'array',
          description: 'Optional per-peer custom tasks for parallel role-based delegation.',
          items: {
            type: 'object',
            properties: {
              peer: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              workdir: { type: 'string' },
            },
            required: ['peer', 'prompt'],
            additionalProperties: false,
          },
        },
        model: {
          type: 'string',
          description: 'Optional shared model override.',
        },
        workdir: {
          type: 'string',
          description: 'Optional shared working directory inside `/workspace`.',
        },
        wait_sec: {
          type: 'integer',
          description: 'Seconds to wait for all peers to finish (0 = fire-and-forget async, default 120, max 300).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'peer_get_task',
    description:
      'Check the status and retrieve output / `conversation_id` / created `attachments` of a task on a peer agent. Supports optional long-polling via `wait_sec` (up to 60s).',
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          description: 'Target peer ID where the task was started.',
        },
        task_id: {
          type: 'string',
          description: 'Task ID returned by `peer_start_task`, `peer_ask`, or `peer_broadcast`.',
        },
        wait_sec: {
          type: 'integer',
          description: 'Optional seconds to wait for task completion before returning (0..60, default 15).',
        },
      },
      required: ['peer', 'task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'peer_cancel_task',
    description: 'Cancel a currently running task on a peer agent.',
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          description: 'Target peer ID.',
        },
        task_id: {
          type: 'string',
          description: 'Task ID to cancel.',
        },
      },
      required: ['peer', 'task_id'],
      additionalProperties: false,
    },
  },
];

async function resolveTargetPeer(peerParam, quotaGroup, model, convId) {
  const p = String(peerParam || '').trim();
  if (p.toLowerCase() === 'auto') {
    if (convId) {
      throw new Error('Cannot use peer="auto" with conversation_id; specify the exact peer ID that owns the conversation.');
    }
    const routing = await selectBestPeer(quotaGroup, model);
    return {
      peerId: routing.selected.id,
      url: routing.selected.url,
      routingInfo: {
        selected_peer: routing.selected.id,
        quota_group: routing.targetGroup,
        candidates: routing.candidates,
      },
    };
  }
  return { peerId: p, url: getPeerUrl(p), routingInfo: null };
}

async function handleToolCall(name, args) {
  const input = args && typeof args === 'object' ? args : {};

  if (name === 'peer_list') {
    const peers = parsePeerNodes();
    const includeUsage = Boolean(input.include_usage);
    const includeModels = Boolean(input.include_models);
    const results = await Promise.all(
      Array.from(peers.entries()).map(async ([id, url]) => {
        try {
          const health = await requestJson(url, 'GET', '/health', undefined, 5000);
          const entry = { peer_id: id, url, online: true, ...health };
          if (includeUsage) {
            try {
              const u = await requestJson(url, 'GET', '/usage', undefined, 12000);
              entry.quota = u.quota || [];
              entry.usage = u.usage || u.error || '';
            } catch (ue) {
              entry.usage_error = ue.message;
            }
          }
          if (includeModels) {
            try {
              const m = await requestJson(url, 'GET', '/models', undefined, 10000);
              entry.available_models = m.available_models || [];
            } catch (me) {
              entry.models_error = me.message;
            }
          }
          return entry;
        } catch (err) {
          return { peer_id: id, url, online: false, error: err.message };
        }
      })
    );
    return {
      self_id: SELF_ID,
      call_depth: CALL_DEPTH,
      max_depth: MAX_DEPTH,
      peers: results,
    };
  }

  if (name === 'peer_ask') {
    checkDepthBeforeCall();
    const { url, routingInfo } = await resolveTargetPeer(
      input.peer,
      input.quota_group,
      input.model,
      input.conversation_id
    );
    const waitSec = Math.min(300, Math.max(1, parseInt(String(input.wait_sec ?? 120), 10) || 120));
    const data = await requestJson(
      url,
      'POST',
      '/ask',
      {
        prompt: input.prompt,
        conversation_id: input.conversation_id,
        model: input.model,
        workdir: input.workdir,
        wait_sec: waitSec,
        depth: CALL_DEPTH + 1,
      },
      (waitSec + 20) * 1000
    );
    if (routingInfo) data.auto_routing = routingInfo;
    return data;
  }

  if (name === 'peer_start_task') {
    checkDepthBeforeCall();
    const { url, routingInfo } = await resolveTargetPeer(
      input.peer,
      input.quota_group,
      input.model,
      input.conversation_id
    );
    const data = await requestJson(
      url,
      'POST',
      '/tasks',
      {
        prompt: input.prompt,
        conversation_id: input.conversation_id,
        model: input.model,
        workdir: input.workdir,
        timeout_sec: input.timeout_sec,
        depth: CALL_DEPTH + 1,
      },
      15000
    );
    if (routingInfo) data.auto_routing = routingInfo;
    return data;
  }

  if (name === 'peer_broadcast') {
    checkDepthBeforeCall();
    const waitSec = Math.min(300, Math.max(0, parseInt(String(input.wait_sec ?? 120), 10) || 0));
    const allPeers = parsePeerNodes();
    /** @type {Array<{peer: string, prompt: string, model?: string, workdir?: string}>} */
    let jobSpecs = [];

    if (Array.isArray(input.tasks) && input.tasks.length > 0) {
      jobSpecs = input.tasks.map((t) => ({
        peer: String(t.peer || '').trim(),
        prompt: String(t.prompt || '').trim(),
        model: t.model || input.model,
        workdir: t.workdir || input.workdir,
      }));
    } else {
      const sharedPrompt = String(input.prompt || '').trim();
      if (!sharedPrompt) {
        throw new Error('Either `prompt` or `tasks` must be provided for peer_broadcast.');
      }
      const targetIds = Array.isArray(input.peers) && input.peers.length > 0
        ? input.peers.map((p) => String(p).trim()).filter(Boolean)
        : Array.from(allPeers.keys());
      if (targetIds.length === 0) {
        throw new Error('No target peers configured in PEER_NODES.');
      }
      jobSpecs = targetIds.map((peer) => ({
        peer,
        prompt: sharedPrompt,
        model: input.model,
        workdir: input.workdir,
      }));
    }

    const endpoint = waitSec > 0 ? '/ask' : '/tasks';
    const timeoutMs = waitSec > 0 ? (waitSec + 25) * 1000 : 15000;

    const results = await Promise.all(
      jobSpecs.map(async (spec) => {
        try {
          const url = getPeerUrl(spec.peer);
          const payload = {
            prompt: spec.prompt,
            model: spec.model,
            workdir: spec.workdir,
            depth: CALL_DEPTH + 1,
          };
          if (waitSec > 0) payload.wait_sec = waitSec;
          const res = await requestJson(url, 'POST', endpoint, payload, timeoutMs);
          return { peer_id: spec.peer, ok: true, ...res };
        } catch (err) {
          return { peer_id: spec.peer, ok: false, error: err.message };
        }
      })
    );

    return {
      self_id: SELF_ID,
      mode: waitSec > 0 ? 'wait' : 'async',
      count: results.length,
      results,
    };
  }

  if (name === 'peer_get_task') {
    const url = getPeerUrl(input.peer);
    const taskId = encodeURIComponent(String(input.task_id || '').trim());
    if (!taskId) throw new Error('task_id is required');
    const waitSec = Math.min(60, Math.max(0, parseInt(String(input.wait_sec ?? 15), 10) || 0));
    const data = await requestJson(
      url,
      'GET',
      `/tasks/${taskId}?wait_sec=${waitSec}`,
      undefined,
      (waitSec + 15) * 1000
    );
    return data;
  }

  if (name === 'peer_cancel_task') {
    const url = getPeerUrl(input.peer);
    const taskId = encodeURIComponent(String(input.task_id || '').trim());
    if (!taskId) throw new Error('task_id is required');
    return await requestJson(url, 'POST', `/tasks/${taskId}/cancel`, {}, 10000);
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendResponse(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = msg.id;
  const method = msg.method;

  if (!hasId) return;

  try {
    if (method === 'initialize') {
      const clientVersion = msg.params && typeof msg.params.protocolVersion === 'string'
        ? msg.params.protocolVersion
        : '2024-11-05';
      return sendResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'agy-peers', version: '1.1.0' },
        },
      });
    }

    if (method === 'ping') {
      return sendResponse({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendResponse({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
    }

    if (method === 'tools/call') {
      const toolName = msg.params && msg.params.name;
      const toolArgs = msg.params && msg.params.arguments;
      try {
        const result = await handleToolCall(toolName, toolArgs);
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        });
      } catch (toolErr) {
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
            isError: true,
          },
        });
      }
    }

    return sendResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    return sendResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    console.error(`[peer-mcp] Invalid JSON from stdin: ${err.message}`);
    return;
  }
  handleMessage(parsed).catch((err) => {
    console.error(`[peer-mcp] Unhandled error: ${err.message}`);
  });
});
