#!/usr/bin/env node
'use strict';

/**
 * Internal Peer & Direct Hub RPC Daemon for Agy Multi-Container Stack.
 * - Listens on Docker internal network only (:8790, never exposed publicly).
 * - Serves both Peer MCP (`peer-mcp.js`) and Direct Agy Hub integration (no polling worker required).
 * - Zero external dependencies (Node.js 22 built-ins only).
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const LISTEN_HOST = process.env.PEER_HOST || '0.0.0.0';
const LISTEN_PORT = parseInt(process.env.PEER_PORT || '8790', 10);
const PEER_TOKEN = (process.env.PEER_TOKEN || '').trim();
const PEER_ID = (process.env.PEER_SELF_ID || process.env.AGY_WORKER_ID || os.hostname()).trim();
const PEER_NAME = (process.env.AGY_WORKER_NAME || PEER_ID).trim();
const PEER_DESC = (process.env.AGY_WORKER_DESC || '').trim();
const DEFAULT_MODEL = (process.env.AGY_MODEL || '').trim();
const AGY_BIN = (process.env.AGY_CLI_BIN || 'agy').trim() || 'agy';
const AGY_WORKDIR = path.resolve(process.env.AGY_WORKDIR || '/workspace');
const WORK_DIR = path.resolve(
  process.env.WORKSPACE_WORK_DIR || process.env.WORKSPACE_ARTIFACTS_DIR || path.join(AGY_WORKDIR, '_work')
);
const AUTO_APPROVE = /^(1|true|yes)$/i.test((process.env.PEER_AUTO_APPROVE || 'false').trim());
const SCAN_WORKDIR_ARTIFACTS = !/^(0|false|no)$/i.test((process.env.AGY_SCAN_WORKDIR_ARTIFACTS || 'true').trim());
const MAX_DEPTH = Math.max(1, parseInt(process.env.PEER_MAX_DEPTH || '1', 10) || 1);
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.PEER_MAX_CONCURRENT || '2', 10) || 2);
const DEFAULT_JOB_TIMEOUT_SEC = Math.max(30, parseInt(process.env.PEER_JOB_TIMEOUT || '1200', 10) || 1200);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_TASKS_HISTORY = 100;
const HUB_BUSY_FILE = '/tmp/agy-hub-busy.json';
const PEER_BUSY_FILE = '/tmp/agy-peer-busy.json';

if (!PEER_TOKEN) {
  console.error('[peer-daemon] PEER_TOKEN is required to start internal peer daemon.');
  process.exit(1);
}

const TOKEN_BUF = Buffer.from(PEER_TOKEN, 'utf8');

const SKIP_WORKDIR_NAMES = new Set([
  '.git', '.venv', 'venv', 'node_modules', '__pycache__',
  '_work', '_uploads', '_artifacts', 'dist', 'build', 'data', 'tmux',
]);

const WORKDIR_ARTIFACT_EXTS = new Set([
  '.html', '.htm', '.md', '.markdown', '.pdf', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.svg', '.csv', '.tsv', '.json', '.txt', '.xml',
  '.zip', '.xlsx', '.docx', '.pptx',
]);

const MIME_BY_EXT = {
  '.html': 'text/html', '.htm': 'text/html', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values', '.json': 'application/json', '.txt': 'text/plain',
  '.xml': 'application/xml', '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** @type {Map<string, any>} */
const tasks = new Map();
let detectedCliFlags = null;
const USAGE_CACHE_TTL_MS = Math.max(30_000, Number(process.env.PEER_USAGE_TTL_MS || 300_000));
const MODELS_CACHE_TTL_MS = Math.max(60_000, Number(process.env.PEER_MODELS_TTL_MS || 3_600_000));
const ERROR_BACKOFF_MS = Math.max(15_000, Number(process.env.PEER_ERROR_BACKOFF_MS || 90_000));
const LITE_CLI_ENABLED = process.env.PEER_LITE_CLI !== '0';
const LITE_CLI_HOME = '/tmp/agy-cli-lite-home';
let usageCache = { ts: 0, text: '', quota: [], error: '' };
let modelsCache = { ts: 0, models: [], error: '' };
let usageInFlight = null;
let modelsInFlight = null;
let liteHomeReady = false;

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [peer-daemon:${PEER_ID}] ${msg}`);
}

function timingSafeTokenMatch(provided) {
  if (typeof provided !== 'string') return false;
  const buf = Buffer.from(provided, 'utf8');
  if (buf.length !== TOKEN_BUF.length) return false;
  return crypto.timingSafeEqual(buf, TOKEN_BUF);
}

function isAuthorized(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  return timingSafeTokenMatch(auth.slice(7).trim());
}

function isHubBridgeBusy() {
  try {
    if (!fs.existsSync(HUB_BUSY_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(HUB_BUSY_FILE, 'utf8'));
    if (!raw || !raw.busy) return false;
    // Ignore stale lockfile (>30 min old) or dead PID
    if (raw.updated_at && Date.now() - raw.updated_at > 30 * 60 * 1000) return false;
    if (typeof raw.pid === 'number') {
      try {
        process.kill(raw.pid, 0);
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function syncPeerBusyFile() {
  const running = runningTaskCount();
  try {
    if (running > 0) {
      fs.writeFileSync(
        PEER_BUSY_FILE,
        JSON.stringify({ busy: true, running_tasks: running, pid: process.pid, updated_at: Date.now() }),
        'utf8'
      );
    } else if (fs.existsSync(PEER_BUSY_FILE)) {
      fs.unlinkSync(PEER_BUSY_FILE);
    }
  } catch {
    // ignore
  }
}

function detectCliFlags() {
  if (detectedCliFlags) return Promise.resolve(detectedCliFlags);
  return new Promise((resolve) => {
    execFile(AGY_BIN, ['--help'], { timeout: 5000 }, (_err, stdout, stderr) => {
      const help = `${stdout || ''}\n${stderr || ''}`;
      let resumeFlag = '--conversation';
      for (const candidate of ['--conversation', '--resume', '--session-id']) {
        if (help.includes(candidate)) {
          resumeFlag = candidate;
          break;
        }
      }
      let approveFlag = '--dangerously-skip-permissions';
      for (const candidate of ['--dangerously-skip-permissions', '--yolo']) {
        if (help.includes(candidate)) {
          approveFlag = candidate;
          break;
        }
      }
      detectedCliFlags = { resumeFlag, approveFlag };
      resolve(detectedCliFlags);
    });
  });
}

function resolveWorkdir(requested) {
  if (!requested || typeof requested !== 'string' || !requested.trim()) {
    return AGY_WORKDIR;
  }
  const resolved = path.resolve(AGY_WORKDIR, requested.trim());
  const rel = path.relative(AGY_WORKDIR, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`workdir must stay inside ${AGY_WORKDIR}`);
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`workdir does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
}

function parseResetTimestamp(text) {
  if (!text) return null;
  const clean = String(text).trim();
  if (['-', '—', 'N/A', 'n/a', 'none', 'None', '미사용'].includes(clean)) return null;

  // 1. ISO8601
  let m = clean.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (m) return m[1];

  // 2. YYYY-MM-DD HH:MM with optional timezone
  m = clean.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?\s*(KST|UTC|GMT|[+-]\d{2}:?\d{2})?/i);
  if (m) {
    const dateS = m[1];
    const hmS = m[2];
    const secS = m[3] || '00';
    const tzS = (m[4] || '').toUpperCase();
    let offset = '+09:00';
    if (tzS === 'KST') offset = '+09:00';
    else if (tzS === 'UTC' || tzS === 'GMT') offset = '+00:00';
    else if (tzS.startsWith('+') || tzS.startsWith('-')) {
      offset = tzS.includes(':') ? tzS : `${tzS.slice(0, 3)}:${tzS.slice(3)}`;
    }
    return `${dateS}T${hmS}:${secS}${offset}`;
  }

  // 3. Relative duration (e.g. '2d 9h', '2h 11m', '2시간 11분')
  let days = 0;
  let hours = 0;
  let mins = 0;
  let matched = false;
  const dm = clean.match(/(\d+)\s*(?:d|days?|일)\b/i);
  if (dm) { days = parseInt(dm[1], 10); matched = true; }
  const hm = clean.match(/(\d+)\s*(?:h|hrs?|hours?|시간)/i);
  if (hm) { hours = parseInt(hm[1], 10); matched = true; }
  const mm = clean.match(/(\d+)\s*(?:m|mins?|minutes?|분)/i);
  if (mm) { mins = parseInt(mm[1], 10); matched = true; }
  if (matched && (days || hours || mins)) {
    const target = new Date(Date.now() + ((days * 24 + hours) * 60 + mins) * 60 * 1000);
    return target.toISOString();
  }
  return null;
}

function parseUsageOutput(raw) {
  const cleaned = stripAnsi(raw);
  if (!cleaned) return [];

  const normGroup = (s) => {
    const low = String(s || '').toLowerCase();
    if (low.includes('gemini')) return 'Gemini';
    if (['claude', 'gpt', 'third-party', 'third party', 'external'].some((k) => low.includes(k))) {
      return 'Claude·GPT';
    }
    return null;
  };
  const normWindow = (s) => {
    const low = String(s || '').toLowerCase();
    if (['five hour', '5 hour', '5-hour', '5h', '5시간'].some((k) => low.includes(k))) return '5시간';
    if (['weekly', 'week', '7d', '7 day', '주간'].some((k) => low.includes(k))) return '주간';
    return null;
  };

  /** @type {Map<string, any>} */
  const found = new Map();

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const data = JSON.parse(cleaned);
      const rows = Array.isArray(data)
        ? data
        : (data.buckets || data.usage || data.limits || []);
      if (Array.isArray(rows)) {
        for (const item of rows) {
          if (!item || typeof item !== 'object') continue;
          const grp = normGroup(item.group || item.model_group || item.name);
          const win = normWindow(item.window || item.period || item.limit_type);
          const pctVal = item.remaining_pct ?? item.remaining_percent ?? item.remaining;
          if (grp && win && pctVal !== undefined && pctVal !== null) {
            const pct = Math.max(0, Math.min(100, parseFloat(String(pctVal).replace('%', '').trim())));
            if (!Number.isNaN(pct)) {
              const resetRaw = item.reset_at || item.resets_at || item.reset || '';
              found.set(`${grp}|${win}`, {
                group: grp,
                window: win,
                remaining_pct: Math.round(pct * 100) / 100,
                used_count: 0,
                reset_at: parseResetTimestamp(resetRaw),
              });
            }
          }
        }
      }
    } catch {
      // fall through to text parsing
    }
  }

  if (found.size === 0) {
    const lines = cleaned.split(/\r?\n/);
    let currentGroup = null;
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = lines[i].trim();
      if (!stripped || /^[-=|+:\s]+$/.test(stripped)) continue;
      const lineGroup = normGroup(stripped);
      if (lineGroup) currentGroup = lineGroup;
      const win = normWindow(stripped);
      const pctMatch = stripped.match(/(\d+(?:\.\d+)?)\s*%/);
      if (win && pctMatch && currentGroup) {
        const pct = Math.max(0, Math.min(100, parseFloat(pctMatch[1])));
        const afterPct = stripped.slice(pctMatch.index + pctMatch[0].length);
        let resetAt = parseResetTimestamp(afterPct);
        if (!resetAt && i + 1 < lines.length) {
          const nxt = lines[i + 1].trim();
          if (!nxt.includes('%') && !normWindow(nxt) && !normGroup(nxt)) {
            resetAt = parseResetTimestamp(nxt);
          }
        }
        found.set(`${currentGroup}|${win}`, {
          group: currentGroup,
          window: win,
          remaining_pct: Math.round(pct * 100) / 100,
          used_count: 0,
          reset_at: resetAt,
        });
      }
    }
  }

  const order = ['Gemini|5시간', 'Gemini|주간', 'Claude·GPT|5시간', 'Claude·GPT|주간'];
  const ordered = [];
  for (const key of order) {
    if (found.has(key)) ordered.push(found.get(key));
  }
  for (const [k, v] of found.entries()) {
    if (!order.includes(k)) ordered.push(v);
  }
  return ordered;
}

function prepareLiteCliHome() {
  if (!LITE_CLI_ENABLED || process.platform === 'win32') return null;
  const realHome = process.env.HOME || '/root';
  try {
    if (liteHomeReady && fs.existsSync(path.join(LITE_CLI_HOME, '.gemini', 'antigravity-cli', 'mcp_config.json'))) {
      return LITE_CLI_HOME;
    }
    fs.mkdirSync(LITE_CLI_HOME, { recursive: true });
    // Symlink all top-level HOME entries except .gemini so keyring/XDG/config remain intact
    for (const entry of fs.readdirSync(realHome)) {
      if (entry === '.gemini') continue;
      const dst = path.join(LITE_CLI_HOME, entry);
      if (!fs.existsSync(dst)) {
        try {
          fs.symlinkSync(path.join(realHome, entry), dst);
        } catch {
          // ignore race/permission errors
        }
      }
    }
    // Mirror .gemini subdirs, symlinking all auth/settings files EXCEPT mcp_config.json (empty -> 0 MCP spawns!)
    const realGemini = path.join(realHome, '.gemini');
    const liteGemini = path.join(LITE_CLI_HOME, '.gemini');
    fs.mkdirSync(liteGemini, { recursive: true });
    if (fs.existsSync(realGemini)) {
      for (const entry of fs.readdirSync(realGemini, { withFileTypes: true })) {
        const srcPath = path.join(realGemini, entry.name);
        const dstPath = path.join(liteGemini, entry.name);
        if (entry.name === 'mcp_config.json') continue;
        if (entry.isDirectory() && (entry.name === 'antigravity-cli' || entry.name === 'config')) {
          fs.mkdirSync(dstPath, { recursive: true });
          for (const sub of fs.readdirSync(srcPath)) {
            if (sub === 'mcp_config.json') continue;
            const subDst = path.join(dstPath, sub);
            if (!fs.existsSync(subDst)) {
              try {
                fs.symlinkSync(path.join(srcPath, sub), subDst);
              } catch {
                // ignore
              }
            }
          }
          fs.writeFileSync(path.join(dstPath, 'mcp_config.json'), '{"mcpServers":{}}\n', 'utf8');
        } else if (!fs.existsSync(dstPath)) {
          try {
            fs.symlinkSync(srcPath, dstPath);
          } catch {
            // ignore
          }
        }
      }
    }
    // Ensure empty mcp_config.json in standard locations
    for (const rel of ['mcp_config.json', path.join('antigravity-cli', 'mcp_config.json'), path.join('config', 'mcp_config.json')]) {
      const p = path.join(liteGemini, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '{"mcpServers":{}}\n', 'utf8');
    }
    liteHomeReady = true;
    return LITE_CLI_HOME;
  } catch (err) {
    log(`Lite CLI home setup failed, falling back to default HOME: ${err.message}`);
    return null;
  }
}

function execAgyQuery(args, timeoutMs, useLiteHome = true) {
  return new Promise((resolve) => {
    const liteHome = useLiteHome ? prepareLiteCliHome() : null;
    const env = liteHome ? { ...process.env, HOME: liteHome } : { ...process.env };
    const cwd = liteHome ? '/tmp' : AGY_WORKDIR;

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(AGY_BIN, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ err, stdout, stderr, timedOut, usedLiteHome: Boolean(liteHome) });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      finish(new Error(`Command timed out after ${timeoutMs}ms: ${AGY_BIN} ${args.join(' ')}`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(stripAnsi(stderr) || `agy exited with code ${code}`));
    });
  });
}

function isAuthFallbackError(text) {
  return /(not logged in|please sign in|login required|unauthenticated|no credentials)/i.test(text || '');
}

function getUsage(fresh) {
  const now = Date.now();
  if (!fresh && usageCache.ts > 0) {
    const ttl = usageCache.error && !usageCache.quota.length ? ERROR_BACKOFF_MS : USAGE_CACHE_TTL_MS;
    if (now - usageCache.ts < ttl) {
      return Promise.resolve({ cached: true, ...usageCache });
    }
  }
  if (usageInFlight) {
    return usageInFlight;
  }

  usageInFlight = (async () => {
    try {
      let res = await execAgyQuery(['usage'], 15000, true);
      if (res.usedLiteHome && res.err && isAuthFallbackError(`${res.stdout}\n${res.stderr}\n${res.err.message}`)) {
        log('Lite HOME auth check failed for usage; retrying once with default HOME');
        res = await execAgyQuery(['usage'], 15000, false);
      }
      const raw = `${res.stdout || ''}\n${res.stderr || ''}`;
      const text = stripAnsi(res.stdout || '');
      const quota = parseUsageOutput(raw);
      const errText = res.err && !text ? (stripAnsi(res.stderr) || res.err.message) : '';
      if (errText && usageCache.quota.length > 0) {
        // Preserve last-known-good quota while applying negative-cache cooldown
        usageCache = { ts: Date.now(), text: usageCache.text, quota: usageCache.quota, error: errText };
      } else {
        usageCache = { ts: Date.now(), text, quota, error: errText };
      }
      return { cached: false, ...usageCache };
    } finally {
      usageInFlight = null;
    }
  })();

  return usageInFlight;
}

function getModels(fresh) {
  const now = Date.now();
  if (!fresh && modelsCache.ts > 0) {
    const ttl = modelsCache.models.length > 0 ? MODELS_CACHE_TTL_MS : ERROR_BACKOFF_MS;
    if (now - modelsCache.ts < ttl) {
      return Promise.resolve({ cached: true, ...modelsCache });
    }
  }
  if (modelsInFlight) {
    return modelsInFlight;
  }

  modelsInFlight = (async () => {
    try {
      let res = await execAgyQuery(['models'], 15000, true);
      if (res.usedLiteHome && res.err && isAuthFallbackError(`${res.stdout}\n${res.stderr}\n${res.err.message}`)) {
        log('Lite HOME auth check failed for models; retrying once with default HOME');
        res = await execAgyQuery(['models'], 15000, false);
      }
      if (res.err) {
        const errText = stripAnsi(res.stderr) || res.err.message;
        // Preserve last-known-good models and set timestamp for ERROR_BACKOFF_MS cooldown
        modelsCache = { ts: Date.now(), models: modelsCache.models, error: errText };
        return { cached: false, ...modelsCache };
      }
      const raw = stripAnsi(res.stdout);
      const out = [];
      if (raw.startsWith('[') || raw.startsWith('{')) {
        try {
          const data = JSON.parse(raw);
          const items = Array.isArray(data) ? data : (data.models || []);
          for (const it of items) {
            if (typeof it === 'string' && it.trim()) out.push(it.trim());
            else if (it && typeof it === 'object') {
              const slug = it.id || it.name || it.slug || it.model;
              if (typeof slug === 'string' && slug.trim()) out.push(slug.trim());
            }
          }
        } catch {
          // fallback below
        }
      }
      if (out.length === 0) {
        for (const line of raw.split(/\r?\n/)) {
          const s = line.trim().replace(/^[\s*\-•]+/, '');
          if (!s || s.startsWith('#') || /^(model|available|---|===)/i.test(s)) continue;
          const token = s.split(/\s+/)[0].replace(/^[,:|()\[\]]+|[,:|()\[\]]+$/g, '');
          if (token && /[a-zA-Z]/.test(token) && token.length <= 80) out.push(token);
        }
      }
      const deduped = Array.from(new Set(out)).slice(0, 50);
      modelsCache = {
        ts: Date.now(),
        models: deduped.length > 0 ? deduped : modelsCache.models,
        error: deduped.length > 0 ? '' : 'empty models output',
      };
      return { cached: false, ...modelsCache };
    } finally {
      modelsInFlight = null;
    }
  })();

  return modelsInFlight;
}

function collectNewArtifacts(sinceMs) {
  const found = [];
  const seen = new Set();

  const walk = (dir, maxDepth, depth, fromWorkDir) => {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name.toLowerCase().startsWith('.env')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!fromWorkDir && SKIP_WORKDIR_NAMES.has(ent.name)) continue;
        if (depth < maxDepth) walk(full, maxDepth, depth + 1, fromWorkDir);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!fromWorkDir && !WORKDIR_ARTIFACT_EXTS.has(ext)) continue;
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.mtimeMs >= sinceMs - 1000 && st.size <= MAX_ARTIFACT_BYTES) {
          let rp;
          try {
            rp = fs.realpathSync(full);
          } catch {
            continue;
          }
          if (seen.has(rp)) continue;
          seen.add(rp);
          const relWorkspace = path.relative(AGY_WORKDIR, full).split(path.sep).join('/');
          found.push({
            mtimeMs: st.mtimeMs,
            name: ent.name,
            path: full,
            rel_path: relWorkspace,
            mime_type: MIME_BY_EXT[ext] || 'application/octet-stream',
            size: st.size,
          });
        }
      }
    }
  };

  walk(WORK_DIR, 4, 0, true);
  if (SCAN_WORKDIR_ARTIFACTS && path.resolve(WORK_DIR) !== path.resolve(AGY_WORKDIR)) {
    walk(AGY_WORKDIR, 2, 0, false);
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, 10).map(({ name, path: filePath, rel_path, mime_type, size }) => ({
    name,
    path: filePath,
    rel_path,
    mime_type,
    size,
  }));
}

function buildPromptWithAttachments(prompt, attachments) {
  let full = String(prompt || '').trim();
  if (!Array.isArray(attachments) || attachments.length === 0) return full;
  const lines = ['\n\n[첨부 파일 경로]'];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const saved = String(att.saved_path || att.path || '').trim();
    const name = String(att.name || (saved ? path.basename(saved) : 'file'));
    if (saved) lines.push(`- ${name}: ${saved}`);
  }
  if (lines.length > 1) full += lines.join('\n');
  return full;
}

function extractTextFromValue(val) {
  if (typeof val === 'string') return val.trim() ? val : null;
  if (Array.isArray(val)) {
    const parts = [];
    for (const item of val) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object') {
        const txt = item.text || item.content || item.response || item.output;
        if (typeof txt === 'string') parts.push(txt);
      }
    }
    const joined = parts.join('');
    return joined.trim() ? joined : null;
  }
  if (val && typeof val === 'object') {
    for (const key of ['response', 'text', 'output', 'content', 'result', 'markdown', 'final_response', 'message']) {
      if (Object.prototype.hasOwnProperty.call(val, key)) {
        const extracted = extractTextFromValue(val[key]);
        if (extracted) return extracted;
      }
    }
    if (val.structured_output !== undefined && val.structured_output !== null) {
      try {
        return '```json\n' + JSON.stringify(val.structured_output, null, 2) + '\n```';
      } catch {
        return String(val.structured_output);
      }
    }
  }
  return null;
}

function extractConvId(obj) {
  const keys = ['conversation_id', 'conversationId', 'session_id', 'sessionId'];
  for (const key of keys) {
    if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
  }
  for (const nestedKey of ['init', 'result', 'step_update', 'message', 'data', 'payload']) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === 'object') {
      for (const key of keys) {
        if (typeof nested[key] === 'string' && nested[key].trim()) return nested[key].trim();
      }
    }
  }
  return null;
}

function extractErrorFromEvent(obj) {
  const evType = String(obj.type || obj.event || '').toLowerCase();
  if (evType === 'error') {
    const err = obj.error || obj.message || obj.detail;
    if (err && typeof err === 'object') return String(err.message || err.error || JSON.stringify(err));
    if (err) return String(err);
  }
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
  if (obj.error && typeof obj.error === 'object') {
    const msg = obj.error.message || obj.error.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  if (obj.result && typeof obj.result === 'object') {
    const st = String(obj.result.status || '').toUpperCase();
    let err = obj.result.error || obj.result.error_message;
    if (err && typeof err === 'object') err = err.message || err.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (st === 'ERROR' || st === 'FAILED' || st === 'FAILURE') {
      return String(obj.result.message || `agy status=${st}`);
    }
  }
  return null;
}

function extractStreamEvent(obj) {
  const convId = extractConvId(obj);
  const evType = String(obj.type || obj.event || '').toLowerCase();
  const role = String(obj.role || '').toLowerCase();
  if (role === 'user' || role === 'system') return { convId, delta: null, finalText: null };

  if (typeof obj.text_delta === 'string' && obj.text_delta) return { convId, delta: obj.text_delta, finalText: null };
  if (typeof obj.delta === 'string' && obj.delta) return { convId, delta: obj.delta, finalText: null };
  if (obj.delta && typeof obj.delta === 'object') {
    const d = obj.delta.text || obj.delta.content;
    if (typeof d === 'string' && d) return { convId, delta: d, finalText: null };
  }
  if (obj.delta === true) {
    const chunk = obj.content || obj.text || obj.response;
    if (typeof chunk === 'string' && chunk) return { convId, delta: chunk, finalText: null };
  }
  if (['text', 'content', 'token', 'assistant_delta', 'message_delta', 'text_delta'].includes(evType)) {
    const txt = obj.text || obj.content;
    if (typeof txt === 'string' && txt) return { convId, delta: txt, finalText: null };
  }
  if (['result', 'final', 'done', 'complete', 'assistant', 'message'].includes(evType)) {
    for (const key of ['result', 'response', 'text', 'content', 'output', 'data', 'payload']) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const extracted = extractTextFromValue(obj[key]);
        if (extracted) return { convId, delta: null, finalText: extracted };
      }
    }
  }
  if (evType === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update;
    if (typeof su.text_delta === 'string' && su.text_delta) return { convId, delta: su.text_delta, finalText: null };
    if (typeof su.delta === 'string' && su.delta) return { convId, delta: su.delta, finalText: null };
    for (const key of ['response', 'text', 'markdown', 'final_response']) {
      if (Object.prototype.hasOwnProperty.call(su, key)) {
        const partial = extractTextFromValue(su[key]);
        if (partial) return { convId, delta: null, finalText: partial };
      }
    }
  }
  if (obj.message && typeof obj.message === 'object') {
    const msgRole = String(obj.message.role || '').toLowerCase();
    if (msgRole !== 'user' && msgRole !== 'system') {
      const extracted = extractTextFromValue(obj.message);
      if (extracted) return { convId, delta: null, finalText: extracted };
    }
  }
  if (obj.result && typeof obj.result === 'object') {
    const extracted = extractTextFromValue(obj.result);
    if (extracted) return { convId, delta: null, finalText: extracted };
  }
  return { convId, delta: null, finalText: null };
}

function runningTaskCount() {
  let count = 0;
  for (const t of tasks.values()) {
    if (t.status === 'running') count += 1;
  }
  return count;
}

function pruneOldTasks() {
  if (tasks.size <= MAX_TASKS_HISTORY) return;
  const finished = Array.from(tasks.values())
    .filter((t) => t.status !== 'running')
    .sort((a, b) => a.startedAtMs - b.startedAtMs);
  while (tasks.size > MAX_TASKS_HISTORY && finished.length > 0) {
    const oldest = finished.shift();
    tasks.delete(oldest.id);
  }
}

function getCurrentOutput(t) {
  return t.finalOverride && t.finalOverride.trim()
    ? t.finalOverride.trim()
    : t.chunks.join('').trim();
}

function serializeTask(t) {
  const now = Date.now();
  const elapsedSec = Math.round(((t.finishedAtMs || now) - t.startedAtMs) / 1000);
  const currentOutput = getCurrentOutput(t);
  return {
    task_id: t.id,
    peer_id: PEER_ID,
    peer_name: PEER_NAME,
    status: t.status,
    conversation_id: t.conversationId || null,
    output: t.status === 'running' ? '' : currentOutput,
    output_markdown: t.status === 'running' ? currentOutput : currentOutput,
    partial_output: t.status === 'running' ? currentOutput.slice(-4000) : undefined,
    error: t.error || null,
    error_text: t.error || '',
    attachments: t.attachments || [],
    exit_code: t.exitCode,
    started_at: new Date(t.startedAtMs).toISOString(),
    finished_at: t.finishedAtMs ? new Date(t.finishedAtMs).toISOString() : null,
    elapsed_sec: elapsedSec,
  };
}

function broadcastSse(t, eventName, payload) {
  if (!t.sseClients || t.sseClients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of Array.from(t.sseClients)) {
    try {
      res.write(frame);
      if (eventName === 'done') {
        res.end();
        t.sseClients.delete(res);
      }
    } catch {
      t.sseClients.delete(res);
    }
  }
}

function notifyWaiters(t) {
  while (t.waiters.length > 0) {
    const fn = t.waiters.shift();
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

function waitForTask(t, waitSec) {
  if (t.status !== 'running' || waitSec <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const idx = t.waiters.indexOf(done);
      if (idx >= 0) t.waiters.splice(idx, 1);
      done();
    }, waitSec * 1000);
    t.waiters.push(done);
  });
}

async function startTask(params) {
  const prompt = buildPromptWithAttachments(params.prompt, params.attachments);
  if (!prompt) {
    const err = new Error('prompt is required');
    err.statusCode = 400;
    throw err;
  }

  // depth=0 is allowed for top-level direct Hub calls; peer-to-peer calls pass depth >= 1
  const rawDepth = params.depth === undefined ? 0 : parseInt(String(params.depth), 10);
  const depth = Number.isNaN(rawDepth) ? 0 : Math.max(0, rawDepth);
  if (depth > MAX_DEPTH) {
    const err = new Error(
      `Peer call depth (${depth}) exceeded PEER_MAX_DEPTH (${MAX_DEPTH}). Recursive peer calls are blocked.`
    );
    err.statusCode = 400;
    throw err;
  }

  if (runningTaskCount() >= MAX_CONCURRENT) {
    const err = new Error(`Peer ${PEER_ID} is busy (${MAX_CONCURRENT}/${MAX_CONCURRENT} concurrent tasks running).`);
    err.statusCode = 429;
    throw err;
  }

  let workdir;
  try {
    workdir = resolveWorkdir(params.workdir);
  } catch (e) {
    e.statusCode = 400;
    throw e;
  }

  const convId = typeof params.conversation_id === 'string' ? params.conversation_id.trim() : '';
  const model = (typeof params.model === 'string' ? params.model.trim() : '') || DEFAULT_MODEL;
  const timeoutSec = Math.min(
    DEFAULT_JOB_TIMEOUT_SEC,
    Math.max(15, parseInt(String(params.timeout_sec ?? DEFAULT_JOB_TIMEOUT_SEC), 10) || DEFAULT_JOB_TIMEOUT_SEC)
  );
  const { resumeFlag, approveFlag } = await detectCliFlags();

  const args = [];
  if (convId && resumeFlag) args.push(resumeFlag, convId);
  if (model) args.push('--model', model);
  if (AUTO_APPROVE && approveFlag) args.push(approveFlag);
  args.push('--output-format', 'stream-json', '-p', prompt);

  const taskId = `pt_${crypto.randomBytes(6).toString('hex')}`;
  const task = {
    id: taskId,
    status: 'running',
    conversationId: convId,
    chunks: [],
    finalOverride: null,
    streamError: null,
    stderr: [],
    error: '',
    attachments: [],
    exitCode: null,
    startedAtMs: Date.now(),
    finishedAtMs: null,
    lastSsePushMs: 0,
    proc: null,
    timeoutTimer: null,
    cancelled: false,
    timedOut: false,
    waiters: [],
    sseClients: new Set(),
  };
  tasks.set(taskId, task);
  pruneOldTasks();
  syncPeerBusyFile();

  log(`Starting task ${taskId} (depth=${depth}, model=${model || 'default'}, conv=${convId || 'new'}, auto_approve=${AUTO_APPROVE})`);

  const childEnv = {
    ...process.env,
    PEER_CALL_DEPTH: String(depth),
  };

  let proc;
  try {
    proc = spawn(AGY_BIN, args, {
      cwd: workdir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    task.status = 'failed';
    task.error = `Failed to spawn ${AGY_BIN}: ${e.message}`;
    task.finishedAtMs = Date.now();
    syncPeerBusyFile();
    return task;
  }

  task.proc = proc;
  let stdoutBuf = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    let changed = false;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let parsed = null;
      if (line.startsWith('{')) {
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
      }
      if (parsed && typeof parsed === 'object') {
        const evErr = extractErrorFromEvent(parsed);
        if (evErr) task.streamError = evErr;
        const { convId: evConv, delta, finalText } = extractStreamEvent(parsed);
        if (evConv) task.conversationId = evConv;
        if (delta) {
          task.chunks.push(delta);
          if (task.chunks.length > 600) {
            task.chunks = [task.chunks.join('')];
          }
          changed = true;
        }
        if (finalText) { task.finalOverride = finalText; changed = true; }
      } else {
        task.chunks.push(line + '\n');
        if (task.chunks.length > 600) {
          task.chunks = [task.chunks.join('')];
        }
        changed = true;
      }
    }
    const now = Date.now();
    if (changed && task.sseClients.size > 0 && now - task.lastSsePushMs >= 400) {
      task.lastSsePushMs = now;
      broadcastSse(task, 'progress', {
        task_id: task.id,
        status: task.status,
        conversation_id: task.conversationId || null,
        output_markdown: getCurrentOutput(task),
      });
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    if (task.stderr.length < 200) task.stderr.push(chunk);
  });

  task.timeoutTimer = setTimeout(() => {
    if (task.status === 'running' && task.proc) {
      task.timedOut = true;
      log(`Task ${taskId} timed out after ${timeoutSec}s -> terminating`);
      try {
        task.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (task.status === 'running' && task.proc) {
          try {
            task.proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 5000);
    }
  }, timeoutSec * 1000);

  proc.on('error', (err) => {
    clearTimeout(task.timeoutTimer);
    task.status = 'failed';
    task.error = `Process error: ${err.message}`;
    task.finishedAtMs = Date.now();
    task.proc = null;
    syncPeerBusyFile();
    log(`Task ${taskId} spawn error: ${err.message}`);
    broadcastSse(task, 'done', serializeTask(task));
    notifyWaiters(task);
  });

  proc.on('close', (code) => {
    clearTimeout(task.timeoutTimer);
    const tail = stdoutBuf.trim();
    stdoutBuf = '';
    if (tail) {
      let parsedTail = null;
      if (tail.startsWith('{')) {
        try {
          parsedTail = JSON.parse(tail);
        } catch {
          parsedTail = null;
        }
      }
      if (parsedTail && typeof parsedTail === 'object') {
        const evErr = extractErrorFromEvent(parsedTail);
        if (evErr) task.streamError = evErr;
        const { convId: evConv, delta, finalText } = extractStreamEvent(parsedTail);
        if (evConv) task.conversationId = evConv;
        if (delta) task.chunks.push(delta);
        if (finalText) task.finalOverride = finalText;
      } else {
        task.chunks.push(tail);
      }
    }
    task.exitCode = code;
    task.finishedAtMs = Date.now();
    task.proc = null;

    const output = getCurrentOutput(task);
    const stderrText = task.stderr.join('').trim();

    if (task.cancelled) {
      task.status = 'cancelled';
      task.error = 'Task was cancelled by caller.';
    } else if (task.timedOut) {
      task.status = 'failed';
      task.error = `Task exceeded timeout (${timeoutSec}s).`;
    } else if (task.streamError && !output) {
      task.status = 'failed';
      task.error = task.streamError;
    } else if (code === 0) {
      task.status = 'done';
      task.error = '';
    } else {
      task.status = 'failed';
      task.error = task.streamError || stderrText || `agy exited with code ${code}`;
    }

    try {
      task.attachments = collectNewArtifacts(task.startedAtMs);
    } catch (artErr) {
      log(`Artifact scan failed for ${taskId}: ${artErr.message}`);
      task.attachments = [];
    }
    syncPeerBusyFile();
    // Refresh cached usage asynchronously after job completion
    getUsage(true).catch(() => {});

    log(`Finished task ${taskId} -> status=${task.status} (code=${code}, conv=${task.conversationId || '-'}, artifacts=${task.attachments.length})`);
    broadcastSse(task, 'done', serializeTask(task));
    notifyWaiters(task);
  });

  return task;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      const running = runningTaskCount();
      const hubBusy = isHubBridgeBusy();
      return sendJson(res, 200, {
        ok: true,
        peer_id: PEER_ID,
        peer_name: PEER_NAME,
        busy: running > 0 || hubBusy,
        hub_busy: hubBusy,
        running_tasks: running,
        max_concurrent: MAX_CONCURRENT,
        auto_approve: AUTO_APPROVE,
        max_depth: MAX_DEPTH,
        workdir: AGY_WORKDIR,
      });
    }

    if (req.method === 'GET' && pathname === '/info') {
      const freshUsage = urlObj.searchParams.get('fresh') === '1';
      const freshModels = urlObj.searchParams.get('models') === '1';
      const [usage, models] = await Promise.all([getUsage(freshUsage), getModels(freshModels)]);
      const running = runningTaskCount();
      const hubBusy = isHubBridgeBusy();
      return sendJson(res, 200, {
        worker_id: PEER_ID,
        peer_id: PEER_ID,
        display_name: PEER_NAME,
        description: PEER_DESC,
        workdir: AGY_WORKDIR,
        work_dir: WORK_DIR,
        model: DEFAULT_MODEL,
        available_models: models.models,
        quota: usage.quota,
        usage_raw: usage.text,
        busy: running > 0 || hubBusy,
        hub_busy: hubBusy,
        running_tasks: running,
        max_concurrent: MAX_CONCURRENT,
        auto_approve: AUTO_APPROVE,
      });
    }

    if (req.method === 'GET' && pathname === '/usage') {
      const fresh = urlObj.searchParams.get('fresh') === '1';
      const usage = await getUsage(fresh);
      return sendJson(res, 200, {
        peer_id: PEER_ID,
        peer_name: PEER_NAME,
        usage: usage.text,
        quota: usage.quota,
        error: usage.error || null,
        cached: usage.cached,
      });
    }

    if (req.method === 'GET' && pathname === '/models') {
      const fresh = urlObj.searchParams.get('fresh') === '1';
      const models = await getModels(fresh);
      return sendJson(res, 200, {
        peer_id: PEER_ID,
        available_models: models.models,
        error: models.error || null,
        cached: models.cached,
      });
    }

    if (req.method === 'GET' && pathname === '/tasks') {
      const list = Array.from(tasks.values())
        .sort((a, b) => b.startedAtMs - a.startedAtMs)
        .slice(0, 20)
        .map(serializeTask);
      return sendJson(res, 200, { peer_id: PEER_ID, tasks: list });
    }

    if (req.method === 'POST' && pathname === '/tasks') {
      const body = await readJsonBody(req);
      const task = await startTask(body);
      return sendJson(res, 202, serializeTask(task));
    }

    if (req.method === 'POST' && pathname === '/ask') {
      const body = await readJsonBody(req);
      const waitSec = Math.min(300, Math.max(1, parseInt(String(body.wait_sec ?? 120), 10) || 120));
      const task = await startTask(body);
      await waitForTask(task, waitSec);
      return sendJson(res, 200, serializeTask(task));
    }

    const streamMatch = pathname.match(/^\/tasks\/([^/]+)\/stream$/);
    if (req.method === 'GET' && streamMatch) {
      const task = tasks.get(streamMatch[1]);
      if (!task) return sendJson(res, 404, { error: `Task not found: ${streamMatch[1]}` });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      if (task.status !== 'running') {
        res.write(`event: done\ndata: ${JSON.stringify(serializeTask(task))}\n\n`);
        return res.end();
      }
      res.write(
        `event: progress\ndata: ${JSON.stringify({
          task_id: task.id,
          status: task.status,
          conversation_id: task.conversationId || null,
          output_markdown: getCurrentOutput(task),
        })}\n\n`
      );
      task.sseClients.add(res);
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(hb); }
      }, 15000);
      req.on('close', () => {
        clearInterval(hb);
        task.sseClients.delete(res);
      });
      return;
    }

    const taskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && taskMatch) {
      const task = tasks.get(taskMatch[1]);
      if (!task) return sendJson(res, 404, { error: `Task not found: ${taskMatch[1]}` });
      const waitSec = Math.min(60, Math.max(0, parseInt(urlObj.searchParams.get('wait_sec') || '0', 10) || 0));
      if (waitSec > 0 && task.status === 'running') {
        await waitForTask(task, waitSec);
      }
      return sendJson(res, 200, serializeTask(task));
    }

    const cancelMatch = pathname.match(/^\/tasks\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const task = tasks.get(cancelMatch[1]);
      if (!task) return sendJson(res, 404, { error: `Task not found: ${cancelMatch[1]}` });
      if (task.status === 'running' && task.proc) {
        task.cancelled = true;
        try {
          task.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (task.status === 'running' && task.proc) {
            try {
              task.proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 5000);
      }
      return sendJson(res, 200, serializeTask(task));
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.statusCode || 500;
    return sendJson(res, status, { error: err.message || 'Internal server error' });
  }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`Listening on ${LISTEN_HOST}:${LISTEN_PORT} (auto_approve=${AUTO_APPROVE}, max_depth=${MAX_DEPTH}, max_concurrent=${MAX_CONCURRENT})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`Received ${sig}, shutting down...`);
    for (const t of tasks.values()) {
      if (t.status === 'running' && t.proc) {
        try {
          t.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    try {
      if (fs.existsSync(PEER_BUSY_FILE)) fs.unlinkSync(PEER_BUSY_FILE);
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
