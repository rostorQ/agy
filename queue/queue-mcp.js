#!/usr/bin/env node
'use strict';

/**
 * Stdio MCP Server ("queue") for universal Work-Order Queue access from agy-1/2/3.
 * Connects to AI Hub's `/api/queue/*` REST API using `PEER_TOKEN` (zero external deps).
 * Tools:
 *   - queue_status    : Check backend (PostgreSQL/SQLite) and counts by status
 *   - queue_list      : List work orders (filter by status, role_tag, cost_tier)
 *   - queue_claim     : Atomically claim next pending order matching role/tier
 *   - queue_heartbeat : Extend lease on a claimed working order
 *   - queue_complete  : Submit final Markdown answer + optional output_file_path
 *   - queue_fail      : Report failure (triggers retry / cost-tier escalation / dead-letter)
 *   - queue_create    : Enqueue a new work order (supports DAG depends_on)
 *
 * IMPORTANT: Never write non-JSON logs to stdout; use stderr only.
 */

const http = require('http');
const https = require('https');
const os = require('os');
const readline = require('readline');

const AIHUB_URL = (process.env.AIHUB_URL || 'http://aihub:8000').trim().replace(/\/+$/, '');
const AUTH_TOKEN = (process.env.QUEUE_API_TOKEN || process.env.PEER_TOKEN || '').trim();
const SELF_ID = (process.env.PEER_SELF_ID || process.env.AGY_WORKER_ID || os.hostname()).trim();

function requestJson(method, reqPath, body, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!AUTH_TOKEN) {
      return reject(new Error('PEER_TOKEN or QUEUE_API_TOKEN is not configured.'));
    }
    const target = new URL(reqPath, `${AIHUB_URL}/`);
    const lib = target.protocol === 'https:' ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Authorization: `Bearer ${AUTH_TOKEN}`,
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
            const msg = data.detail || data.error || data.raw || `HTTP ${res.statusCode}`;
            reject(new Error(`Queue API error (${res.statusCode}): ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Queue API timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', (err) => reject(new Error(`Failed to reach ${AIHUB_URL}: ${err.message}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'queue_status',
    description: '전용 작업큐(queue-db) 연결 백엔드(PostgreSQL/SQLite)와 상태별 작업 건수를 조회합니다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'queue_list',
    description: '공용 작업큐의 작업지시서 목록을 조회합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'pending | blocked | working | review_pending | completed | dead | all' },
        role_tag: { type: 'string', description: '역할 태그 필터 (예: general, research, writer, code, ops, pickle)' },
        limit: { type: 'integer', default: 20 },
      },
    },
  },
  {
    name: 'queue_claim',
    description: '대기 중인(pending) 작업지시서 1건을 원자적으로 선점(Lease)합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        role_tags: { type: 'array', items: { type: 'string' }, description: '수행 가능한 역할 태그 목록 (비우면 전체)' },
        max_cost_tier: { type: 'string', enum: ['oauth_free', 'standard', 'premium'], default: 'oauth_free' },
        lease_seconds: { type: 'integer', default: 600 },
      },
    },
  },
  {
    name: 'queue_heartbeat',
    description: '작업 중인 작업지시서의 리스(Lease) 만료 시간을 연장합니다.',
    inputSchema: {
      type: 'object',
      required: ['order_id'],
      properties: {
        order_id: { type: 'string' },
        lease_token: { type: 'string' },
        extend_seconds: { type: 'integer', default: 600 },
      },
    },
  },
  {
    name: 'queue_complete',
    description: '선점한 작업지시서의 최종 결과(Markdown)와 산출물 파일 경로를 제출해 완료 처리합니다.',
    inputSchema: {
      type: 'object',
      required: ['order_id', 'result_markdown'],
      properties: {
        order_id: { type: 'string' },
        result_markdown: { type: 'string', description: '작업 결과 본문 (Markdown)' },
        output_file_path: { type: 'string', description: '/workspace 내 생성된 산출물 경로 (선택)' },
        lease_token: { type: 'string' },
      },
    },
  },
  {
    name: 'queue_fail',
    description: '작업 처리 실패를 보고합니다 (재시도·비용 티어 승격 또는 Dead-Letter 전환).',
    inputSchema: {
      type: 'object',
      required: ['order_id', 'error'],
      properties: {
        order_id: { type: 'string' },
        error: { type: 'string' },
        lease_token: { type: 'string' },
      },
    },
  },
  {
    name: 'queue_create',
    description: '새 표준 작업지시서를 공용 큐에 등록합니다 (DAG depends_on 지원).',
    inputSchema: {
      type: 'object',
      required: ['title', 'prompt'],
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        role_tag: { type: 'string', default: 'general' },
        cost_tier: { type: 'string', enum: ['oauth_free', 'standard', 'premium'], default: 'oauth_free' },
        priority: { type: 'integer', default: 5 },
        depends_on: { type: 'array', items: { type: 'string' } },
        acceptance_criteria: { type: 'string' },
        require_approval: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'automation_list',
    description: 'AI Hub 자동화 대시보드에 등록된 예약/반복 자동화 작업 목록을 조회합니다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'automation_create',
    description: '새 자동화(반복·예약) 작업을 생성해 AI Hub 자동화 대시보드에 등록합니다.',
    inputSchema: {
      type: 'object',
      required: ['name', 'prompt'],
      properties: {
        name: { type: 'string', description: '자동화 작업 이름' },
        description: { type: 'string', description: '자동화 설명' },
        prompt: { type: 'string', description: '실행할 작업 지시 내용' },
        target_agent: { type: 'string', default: 'any', description: '실행 대상 (any, agy-1~3, 또는 오피스 에이전트 ID)' },
        schedule_type: { type: 'string', enum: ['interval', 'daily', 'weekly', 'once'], default: 'daily' },
        schedule_expr: { type: 'string', default: '09:00', description: 'interval: 30m/2h, daily: 09:00, weekly: mon,wed,fri:09:00, once: ISO시각' },
        enabled: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'automation_toggle',
    description: 'AI Hub 자동화 작업을 켜거나(enabled=true) 끕니다(enabled=false).',
    inputSchema: {
      type: 'object',
      required: ['automation_id', 'enabled'],
      properties: {
        automation_id: { type: 'string' },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    name: 'automation_run',
    description: 'AI Hub 자동화 작업을 즉시 1회 수동 실행합니다.',
    inputSchema: {
      type: 'object',
      required: ['automation_id'],
      properties: {
        automation_id: { type: 'string' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'queue_status':
      return await requestJson('GET', '/api/queue/status');
    case 'queue_list': {
      const qs = new URLSearchParams();
      if (args.status) qs.set('status', String(args.status));
      if (args.role_tag) qs.set('role_tag', String(args.role_tag));
      if (args.limit) qs.set('limit', String(args.limit));
      const q = qs.toString();
      return await requestJson('GET', `/api/queue/orders${q ? `?${q}` : ''}`);
    }
    case 'queue_claim':
      return await requestJson('POST', '/api/queue/claim', {
        agent_id: SELF_ID,
        role_tags: Array.isArray(args.role_tags) ? args.role_tags : [],
        max_cost_tier: args.max_cost_tier || 'oauth_free',
        lease_seconds: args.lease_seconds || 600,
      });
    case 'queue_heartbeat':
      return await requestJson('POST', `/api/queue/orders/${encodeURIComponent(args.order_id)}/heartbeat`, {
        agent_id: SELF_ID,
        lease_token: args.lease_token || undefined,
        extend_seconds: args.extend_seconds || 600,
      });
    case 'queue_complete':
      return await requestJson('POST', `/api/queue/orders/${encodeURIComponent(args.order_id)}/complete`, {
        agent_id: SELF_ID,
        lease_token: args.lease_token || undefined,
        result_markdown: String(args.result_markdown || ''),
        output_file_path: String(args.output_file_path || ''),
      });
    case 'queue_fail':
      return await requestJson('POST', `/api/queue/orders/${encodeURIComponent(args.order_id)}/fail`, {
        agent_id: SELF_ID,
        lease_token: args.lease_token || undefined,
        error: String(args.error || 'agent_error'),
      });
    case 'queue_create':
      return await requestJson('POST', '/api/queue/orders', {
        title: String(args.title || ''),
        prompt: String(args.prompt || ''),
        role_tag: String(args.role_tag || 'general'),
        cost_tier: args.cost_tier || 'oauth_free',
        priority: Number(args.priority) || 5,
        depends_on: Array.isArray(args.depends_on) ? args.depends_on : [],
        acceptance_criteria: String(args.acceptance_criteria || ''),
        require_approval: Boolean(args.require_approval),
      });
    case 'automation_list':
      return await requestJson('GET', '/api/automations');
    case 'automation_create':
      return await requestJson('POST', '/api/automations', {
        name: String(args.name || ''),
        description: String(args.description || ''),
        prompt: String(args.prompt || ''),
        target_agent: String(args.target_agent || 'any'),
        schedule_type: String(args.schedule_type || 'daily'),
        schedule_expr: String(args.schedule_expr || '09:00'),
        enabled: args.enabled !== false,
        created_by: SELF_ID,
      });
    case 'automation_toggle':
      return await requestJson('PATCH', `/api/automations/${encodeURIComponent(String(args.automation_id || ''))}`, {
        enabled: Boolean(args.enabled),
      });
    case 'automation_run':
      return await requestJson('POST', `/api/automations/${encodeURIComponent(String(args.automation_id || ''))}/run`, {});
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendMsg(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  const method = req.method;

  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agy-queue-mcp', version: '1.0.0' },
        },
      });
    } else if (method === 'tools/list') {
      sendMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const toolName = req.params && req.params.name;
      const toolArgs = (req.params && req.params.arguments) || {};
      const data = await handleToolCall(toolName, toolArgs);
      sendMsg({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        },
      });
    } else {
      sendMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    sendMsg({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      },
    });
  }
});
