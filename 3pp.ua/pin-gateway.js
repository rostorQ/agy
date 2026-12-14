'use strict';

const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PIN = process.env.WEB_TERMINAL_PIN || '';
if (!/^\d{4}$/.test(PIN)) {
  console.error('[pin-gateway] WEB_TERMINAL_PIN must be set to a 4-digit numeric PIN');
  process.exit(1);
}

const LISTEN_HOST = process.env.PIN_GATEWAY_HOST || '0.0.0.0';
const LISTEN_PORT = parseInt(process.env.PIN_GATEWAY_PORT || '7681', 10);
const TTYD_HOST = process.env.TTYD_HOST || '127.0.0.1';
const TTYD_PORT = parseInt(process.env.TTYD_PORT || '7682', 10);
const SESSION_TTL_SEC = parseInt(process.env.WEB_TERMINAL_SESSION_TTL || '604800', 10);

const COOKIE_NAME = 'agy_pin_session';
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const LOCKOUT_MS = 60 * 1000;
const MAX_BODY_BYTES = 1024;
const UPLOAD_DIR = process.env.WEB_TERMINAL_UPLOAD_DIR || '/workspace/_work';
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
});

const HMAC_SECRET = crypto.randomBytes(32);
const PIN_HASH = crypto.createHash('sha256').update(PIN, 'utf8').digest('hex');
const PIN_BUF = Buffer.from(PIN, 'utf8');

/** @type {Map<string, { count: number, firstAttemptAt: number, lockedUntil: number }>} */
const failedAttempts = new Map();

function signToken(expSec) {
  const payload = `${expSec}:${PIN_HASH}`;
  const sig = crypto.createHmac('sha256', HMAC_SECRET).update(payload).digest('hex');
  return `${expSec}.${sig}`;
}

function verifyToken(token) {
  if (typeof token !== 'string') return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const expStr = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(sigHex)) return false;

  const expSec = Number(expStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec) return false;

  const expectedSig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(`${expStr}:${PIN_HASH}`)
    .digest();
  const actualSig = Buffer.from(sigHex, 'hex');
  if (expectedSig.length !== actualSig.length) return false;
  return crypto.timingSafeEqual(expectedSig, actualSig);
}

function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const parts = cookieHeader.split(';');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) cookies[key] = val;
  }
  return cookies;
}

function isAuthenticated(req) {
  const cookies = parseCookies(req.headers.cookie);
  return verifyToken(cookies[COOKIE_NAME]);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || '';
  const expectedHost = String(hostHeader).split(',')[0].trim().toLowerCase();
  return Boolean(expectedHost) && originHost === expectedHost;
}

function isHttpsRequest(req) {
  const proto = req.headers['x-forwarded-proto'];
  if (!proto) return false;
  return String(proto).split(',')[0].trim().toLowerCase() === 'https';
}

function buildSessionCookie(req, token, maxAgeSec) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const first = String(xff).split(',')[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || 'unknown';
}

function pruneRateLimits(now) {
  if (failedAttempts.size <= 1000) return;
  for (const [ip, rec] of failedAttempts.entries()) {
    const windowExpired = now - rec.firstAttemptAt > ATTEMPT_WINDOW_MS;
    const lockExpired = rec.lockedUntil <= now;
    if (windowExpired && lockExpired) {
      failedAttempts.delete(ip);
    }
  }
}

function getLockoutRemainingSec(ip, now) {
  const rec = failedAttempts.get(ip);
  if (!rec) return 0;
  if (rec.lockedUntil > now) {
    return Math.ceil((rec.lockedUntil - now) / 1000);
  }
  if (now - rec.firstAttemptAt > ATTEMPT_WINDOW_MS) {
    failedAttempts.delete(ip);
  }
  return 0;
}

function recordFailure(ip, now) {
  pruneRateLimits(now);
  let rec = failedAttempts.get(ip);
  if (!rec || now - rec.firstAttemptAt > ATTEMPT_WINDOW_MS || (rec.lockedUntil > 0 && rec.lockedUntil <= now)) {
    rec = { count: 0, firstAttemptAt: now, lockedUntil: 0 };
  }
  rec.count += 1;
  if (rec.count >= MAX_ATTEMPTS) {
    rec.lockedUntil = now + LOCKOUT_MS;
    failedAttempts.set(ip, rec);
    return { locked: true, retryAfter: Math.ceil(LOCKOUT_MS / 1000), remaining: 0 };
  }
  failedAttempts.set(ip, rec);
  return { locked: false, retryAfter: 0, remaining: MAX_ATTEMPTS - rec.count };
}

function verifyPin(candidate) {
  if (typeof candidate !== 'string' || !/^\d{4}$/.test(candidate)) return false;
  const candBuf = Buffer.from(candidate, 'utf8');
  if (candBuf.length !== PIN_BUF.length) return false;
  return crypto.timingSafeEqual(candBuf, PIN_BUF);
}

function sendJson(res, statusCode, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  const headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    },
    extraHeaders || {}
  );
  res.writeHead(statusCode, headers);
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getPathname(reqUrl) {
  const raw = reqUrl || '/';
  const qIdx = raw.indexOf('?');
  return qIdx === -1 ? raw : raw.slice(0, qIdx);
}

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>Antigravity</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background-color: #0b0f17;
      color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
      -webkit-font-smoothing: antialiased;
      -webkit-tap-highlight-color: transparent;
      user-select: none;
    }
    body {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100%;
      padding: 20px;
      overflow-x: hidden;
      background-image:
        radial-gradient(640px 480px at 50% 42%, rgba(59, 130, 246, 0.16), transparent 70%),
        radial-gradient(420px 360px at 50% 62%, rgba(99, 102, 241, 0.10), transparent 72%),
        radial-gradient(rgba(255, 255, 255, 0.03) 1px, transparent 1px);
      background-size: 100% 100%, 100% 100%, 24px 24px;
    }
    .card {
      position: relative;
      width: 100%;
      max-width: 300px;
      background: rgba(19, 24, 36, 0.88);
      -webkit-backdrop-filter: blur(20px);
      backdrop-filter: blur(20px);
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 18px;
      padding: 18px 18px 16px;
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.08),
        0 24px 64px rgba(0, 0, 0, 0.62),
        0 4px 16px rgba(0, 0, 0, 0.35);
      text-align: center;
      transition: border-color 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
    }
    .card.error-flash {
      border-color: rgba(248, 113, 113, 0.45);
      box-shadow:
        inset 0 1px 0 rgba(248, 113, 113, 0.18),
        0 24px 64px rgba(0, 0, 0, 0.62),
        0 0 28px rgba(239, 68, 68, 0.18);
    }
    .card.success-flash {
      border-color: rgba(52, 211, 153, 0.48);
      box-shadow:
        inset 0 1px 0 rgba(52, 211, 153, 0.2),
        0 24px 64px rgba(0, 0, 0, 0.62),
        0 0 28px rgba(16, 185, 129, 0.2);
    }
    .card.locked {
      border-color: rgba(248, 113, 113, 0.28);
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      margin-bottom: 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.07);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.08em;
      color: #94a3b8;
    }
    .pill-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.85);
      transition: background 0.2s ease, box-shadow 0.2s ease;
    }
    .card.error-flash .pill-dot,
    .card.locked .pill-dot {
      background: #f87171;
      box-shadow: 0 0 8px rgba(248, 113, 113, 0.85);
    }
    .card.success-flash .pill-dot {
      background: #34d399;
      box-shadow: 0 0 8px rgba(52, 211, 153, 0.85);
    }
    .title {
      margin: 0 0 3px;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #f8fafc;
    }
    .subtitle {
      margin: 0 0 14px;
      font-size: 12px;
      color: #8b97ad;
    }
    .dots {
      display: flex;
      justify-content: center;
      gap: 10px;
      margin-bottom: 8px;
    }
    .dots.shake {
      animation: shake 0.38s ease-in-out;
    }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      20% { transform: translateX(-8px); }
      40% { transform: translateX(8px); }
      60% { transform: translateX(-6px); }
      80% { transform: translateX(6px); }
    }
    @keyframes blink {
      0%, 49% { opacity: 1; }
      50%, 100% { opacity: 0.15; }
    }
    @keyframes verifyWave {
      0%, 100% { transform: translateY(0) scale(1); opacity: 0.85; }
      50% { transform: translateY(-4px) scale(1.18); opacity: 1; }
    }
    .dot-box {
      position: relative;
      width: 44px;
      height: 48px;
      border-radius: 12px;
      background: rgba(9, 13, 22, 0.86);
      border: 1.5px solid rgba(255, 255, 255, 0.09);
      box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      transition: border-color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease;
    }
    .dot-box.active {
      border-color: #5b9bff;
      box-shadow:
        inset 0 2px 6px rgba(0, 0, 0, 0.45),
        0 0 0 3px rgba(59, 130, 246, 0.18);
    }
    .dot-box.active::after {
      content: '';
      position: absolute;
      width: 2px;
      height: 16px;
      border-radius: 2px;
      background: #60a5fa;
      animation: blink 1.1s infinite;
    }
    .dot-box.filled {
      border-color: rgba(96, 165, 250, 0.55);
      background: rgba(30, 41, 66, 0.72);
    }
    .dot-box.error {
      border-color: #f87171;
      background: rgba(127, 29, 29, 0.3);
      box-shadow:
        inset 0 2px 6px rgba(0, 0, 0, 0.45),
        0 0 0 3px rgba(248, 113, 113, 0.18);
    }
    .dot-box.success {
      border-color: #34d399;
      background: rgba(6, 78, 59, 0.34);
      box-shadow:
        inset 0 2px 6px rgba(0, 0, 0, 0.4),
        0 0 0 3px rgba(52, 211, 153, 0.2);
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: transparent;
      transform: scale(0.35);
      opacity: 0;
      transition:
        transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1),
        opacity 0.12s ease,
        background 0.15s ease,
        box-shadow 0.15s ease;
    }
    .dot-box.filled .dot {
      opacity: 1;
      background: #e0f2fe;
      transform: scale(1);
      box-shadow: 0 0 10px rgba(96, 165, 250, 0.6);
    }
    .dot-box.error .dot {
      opacity: 1;
      background: #fecaca;
      transform: scale(1);
      box-shadow: 0 0 12px rgba(248, 113, 113, 0.8);
    }
    .dot-box.success .dot {
      opacity: 1;
      background: #a7f3d0;
      transform: scale(1);
      box-shadow: 0 0 12px rgba(52, 211, 153, 0.8);
    }
    .dots.verifying .dot-box.filled .dot {
      animation: verifyWave 0.65s ease-in-out infinite;
    }
    .dots.verifying .dot-box:nth-child(2) .dot { animation-delay: 0.09s; }
    .dots.verifying .dot-box:nth-child(3) .dot { animation-delay: 0.18s; }
    .dots.verifying .dot-box:nth-child(4) .dot { animation-delay: 0.27s; }
    .feedback {
      min-height: 22px;
      margin: 0 0 10px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 5px;
    }
    .status {
      min-height: 16px;
      margin: 0;
      font-size: 11.5px;
      font-weight: 500;
      color: #fca5a5;
    }
    .status.info {
      color: #93c5fd;
    }
    .status.success {
      color: #6ee7b7;
    }
    .attempts-bar {
      display: none;
      align-items: center;
      gap: 5px;
    }
    .attempts-bar.visible {
      display: flex;
    }
    .att-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: rgba(148, 163, 184, 0.55);
      transition: background 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
    }
    .att-dot.spent {
      background: rgba(248, 113, 113, 0.35);
      transform: scale(0.85);
    }
    .att-dot.left {
      background: #fbbf24;
      box-shadow: 0 0 6px rgba(251, 191, 36, 0.5);
    }
    .lock-wrap {
      display: none;
      width: 100%;
      max-width: 176px;
      height: 3px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      overflow: hidden;
    }
    .lock-wrap.visible {
      display: block;
    }
    .lock-fill {
      height: 100%;
      width: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #f87171, #fb923c);
      transition: width 1s linear;
    }
    .keypad {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 7px;
      transition: opacity 0.2s ease;
    }
    .card.locked .keypad {
      opacity: 0.5;
    }
    .key {
      height: 46px;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px;
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.065), rgba(255, 255, 255, 0.03));
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.07),
        0 2px 6px rgba(0, 0, 0, 0.25);
      color: #f1f5f9;
      font-size: 17px;
      font-weight: 500;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition:
        background 0.1s ease,
        border-color 0.1s ease,
        transform 0.07s ease;
    }
    .key:hover:not(:disabled) {
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.11), rgba(255, 255, 255, 0.055));
      border-color: rgba(255, 255, 255, 0.15);
    }
    .key:active:not(:disabled),
    .key.pressed:not(:disabled) {
      background: linear-gradient(180deg, rgba(59, 130, 246, 0.22), rgba(59, 130, 246, 0.12));
      border-color: rgba(96, 165, 250, 0.45);
      transform: scale(0.96);
    }
    .key:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .key.fn {
      font-size: 12.5px;
      font-weight: 500;
      color: #94a3b8;
      background: rgba(255, 255, 255, 0.025);
      border-color: rgba(255, 255, 255, 0.06);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }
    .key.fn:hover:not(:disabled) {
      color: #cbd5e1;
      background: rgba(255, 255, 255, 0.07);
    }
    .hint {
      margin: 11px 0 0;
      font-size: 11px;
      color: #64748b;
    }
    @media (hover: none) and (pointer: coarse) {
      .hint { display: none; }
    }
    @media (max-height: 640px) {
      .card { padding: 14px 16px 14px; }
      .pill { margin-bottom: 5px; }
      .subtitle { margin-bottom: 10px; }
      .dot-box { width: 40px; height: 44px; }
      .feedback { min-height: 20px; margin-bottom: 8px; }
      .key { height: 42px; }
      .hint { margin-top: 8px; }
    }
  </style>
</head>
<body>
  <main class="card" id="card">
    <div class="pill"><span class="pill-dot" aria-hidden="true"></span>WEB TERMINAL</div>
    <h1 class="title">Antigravity</h1>
    <p class="subtitle">4자리 PIN 번호를 입력하세요</p>

    <div class="dots" id="dots" aria-label="PIN 입력 표시">
      <div class="dot-box"><span class="dot"></span></div>
      <div class="dot-box"><span class="dot"></span></div>
      <div class="dot-box"><span class="dot"></span></div>
      <div class="dot-box"><span class="dot"></span></div>
    </div>

    <div class="feedback">
      <p class="status" id="status" role="status" aria-live="polite"></p>
      <div class="attempts-bar" id="attemptsBar" aria-hidden="true">
        <span class="att-dot"></span>
        <span class="att-dot"></span>
        <span class="att-dot"></span>
        <span class="att-dot"></span>
        <span class="att-dot"></span>
      </div>
      <div class="lock-wrap" id="lockWrap" aria-hidden="true">
        <div class="lock-fill" id="lockFill"></div>
      </div>
    </div>

    <div class="keypad" id="keypad">
      <button type="button" class="key" data-digit="1">1</button>
      <button type="button" class="key" data-digit="2">2</button>
      <button type="button" class="key" data-digit="3">3</button>
      <button type="button" class="key" data-digit="4">4</button>
      <button type="button" class="key" data-digit="5">5</button>
      <button type="button" class="key" data-digit="6">6</button>
      <button type="button" class="key" data-digit="7">7</button>
      <button type="button" class="key" data-digit="8">8</button>
      <button type="button" class="key" data-digit="9">9</button>
      <button type="button" class="key fn" data-action="clear">지우기</button>
      <button type="button" class="key" data-digit="0">0</button>
      <button type="button" class="key fn" data-action="backspace" aria-label="뒤로 지우기">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 6H9l-6 6 6 6h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2z"></path>
          <path d="M17 9l-5 6"></path>
          <path d="M12 9l5 6"></path>
        </svg>
      </button>
    </div>

    <p class="hint">키보드 숫자 입력 지원</p>
  </main>

  <script>
    (function () {
      var MAX_TRIES = 5;
      var pin = '';
      var busy = false;
      var lockTimer = null;
      var errorTimer = null;
      var cardEl = document.getElementById('card');
      var boxes = Array.prototype.slice.call(document.querySelectorAll('.dot-box'));
      var dotsEl = document.getElementById('dots');
      var statusEl = document.getElementById('status');
      var attemptsBarEl = document.getElementById('attemptsBar');
      var attDots = Array.prototype.slice.call(attemptsBarEl.querySelectorAll('.att-dot'));
      var lockWrapEl = document.getElementById('lockWrap');
      var lockFillEl = document.getElementById('lockFill');
      var buttons = Array.prototype.slice.call(document.querySelectorAll('.key'));

      function setStatus(text, tone) {
        statusEl.textContent = text || '';
        statusEl.className = tone ? 'status ' + tone : 'status';
      }

      function setAttemptsRemaining(remaining) {
        if (typeof remaining !== 'number' || remaining >= MAX_TRIES || remaining < 0) {
          attemptsBarEl.classList.remove('visible');
          return;
        }
        attemptsBarEl.classList.add('visible');
        var spent = MAX_TRIES - remaining;
        for (var i = 0; i < attDots.length; i++) {
          attDots[i].className = i < spent ? 'att-dot spent' : 'att-dot left';
        }
      }

      function setButtonsDisabled(disabled) {
        for (var i = 0; i < buttons.length; i++) {
          buttons[i].disabled = disabled;
        }
      }

      function flashKey(selector) {
        var btn = document.querySelector(selector);
        if (!btn || btn.disabled) return;
        btn.classList.add('pressed');
        setTimeout(function () {
          btn.classList.remove('pressed');
        }, 130);
      }

      function render(state) {
        for (var i = 0; i < boxes.length; i++) {
          var cls = 'dot-box';
          if (i < pin.length) cls += ' filled';
          else if (i === pin.length && !busy) cls += ' active';
          if (state === 'error') cls += ' error';
          else if (state === 'success') cls += ' success';
          boxes[i].className = cls;
        }
      }

      function triggerShake() {
        dotsEl.classList.remove('shake');
        void dotsEl.offsetWidth;
        dotsEl.classList.add('shake');
      }

      function showFailureFeedback(message, remaining) {
        if (errorTimer) {
          clearTimeout(errorTimer);
          errorTimer = null;
        }
        dotsEl.classList.remove('verifying');
        cardEl.classList.add('error-flash');
        render('error');
        triggerShake();
        setStatus(message, '');
        if (typeof remaining === 'number') {
          setAttemptsRemaining(remaining);
        }
        if (navigator.vibrate) {
          navigator.vibrate([35, 35, 35]);
        }
        errorTimer = setTimeout(function () {
          errorTimer = null;
          cardEl.classList.remove('error-flash');
          pin = '';
          busy = false;
          setButtonsDisabled(false);
          render('');
        }, 420);
      }

      function startLockCountdown(seconds) {
        if (lockTimer) clearInterval(lockTimer);
        if (errorTimer) {
          clearTimeout(errorTimer);
          errorTimer = null;
        }
        dotsEl.classList.remove('verifying');
        setAttemptsRemaining(null);
        var total = Math.max(1, Number(seconds) || 60);
        var remain = total;
        cardEl.classList.remove('error-flash');
        cardEl.classList.add('locked');
        setButtonsDisabled(true);
        lockWrapEl.classList.add('visible');
        lockFillEl.style.transition = 'none';
        lockFillEl.style.width = '100%';
        void lockFillEl.offsetWidth;
        lockFillEl.style.transition = 'width 1s linear';
        lockFillEl.style.width = Math.max(0, ((remain - 1) / total) * 100) + '%';
        setStatus('입력 시도 초과: ' + remain + '초 후 다시 시도하세요', '');

        errorTimer = setTimeout(function () {
          errorTimer = null;
          pin = '';
          render('');
        }, 420);

        lockTimer = setInterval(function () {
          remain -= 1;
          if (remain <= 0) {
            clearInterval(lockTimer);
            lockTimer = null;
            busy = false;
            cardEl.classList.remove('locked');
            lockWrapEl.classList.remove('visible');
            setButtonsDisabled(false);
            setStatus('', '');
            render('');
            return;
          }
          lockFillEl.style.width = Math.max(0, ((remain - 1) / total) * 100) + '%';
          setStatus('입력 시도 초과: ' + remain + '초 후 다시 시도하세요', '');
        }, 1000);
      }

      function submitPin() {
        if (busy || pin.length !== 4) return;
        busy = true;
        setButtonsDisabled(true);
        render('');
        dotsEl.classList.add('verifying');
        setStatus('확인 중...', 'info');

        fetch('/__pin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ pin: pin })
        })
          .then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
              return { status: res.status, ok: res.ok, data: data };
            });
          })
          .then(function (result) {
            if (result.ok && result.data && result.data.ok) {
              dotsEl.classList.remove('verifying');
              setAttemptsRemaining(null);
              cardEl.classList.add('success-flash');
              render('success');
              setStatus('인증 완료 · 터미널 연결 중...', 'success');
              setTimeout(function () {
                window.location.reload();
              }, 220);
              return;
            }
            if (result.status === 429) {
              render('error');
              triggerShake();
              startLockCountdown(result.data && result.data.retryAfter);
              return;
            }
            var rem = result.data && typeof result.data.remaining === 'number' ? result.data.remaining : null;
            showFailureFeedback((result.data && result.data.error) || 'PIN이 올바르지 않습니다.', rem);
          })
          .catch(function () {
            showFailureFeedback('서버에 연결할 수 없습니다.', null);
          });
      }

      function appendDigit(d) {
        if (busy || lockTimer || pin.length >= 4) return;
        pin += d;
        setStatus('', '');
        render('');
        if (pin.length === 4) {
          submitPin();
        }
      }

      function backspace() {
        if (busy || lockTimer || pin.length === 0) return;
        pin = pin.slice(0, -1);
        render('');
      }

      function clearPin() {
        if (busy || lockTimer) return;
        pin = '';
        setStatus('', '');
        render('');
      }

      document.getElementById('keypad').addEventListener('click', function (e) {
        var btn = e.target.closest('button');
        if (!btn || btn.disabled) return;
        var digit = btn.getAttribute('data-digit');
        if (digit !== null) {
          appendDigit(digit);
          return;
        }
        var action = btn.getAttribute('data-action');
        if (action === 'backspace') backspace();
        else if (action === 'clear') clearPin();
      });

      document.addEventListener('keydown', function (e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key >= '0' && e.key <= '9') {
          e.preventDefault();
          flashKey('[data-digit="' + e.key + '"]');
          appendDigit(e.key);
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          flashKey('[data-action="backspace"]');
          backspace();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          flashKey('[data-action="clear"]');
          clearPin();
        } else if (e.key === 'Enter' && pin.length === 4) {
          e.preventDefault();
          submitPin();
        }
      });

      document.addEventListener('paste', function (e) {
        if (busy || lockTimer) return;
        var text = (e.clipboardData || window.clipboardData).getData('text') || '';
        var trimmed = text.trim();
        if (/^\\d{4}$/.test(trimmed)) {
          e.preventDefault();
          pin = trimmed;
          render('');
          submitPin();
        }
      });

      render('');
    })();
  </script>
</body>
</html>`;

function handleHealth(res) {
  let finished = false;
  function reply(statusCode, text) {
    if (finished) return;
    finished = true;
    res.writeHead(statusCode, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(text);
  }

  const probe = http.request(
    {
      hostname: TTYD_HOST,
      port: TTYD_PORT,
      path: '/',
      method: 'GET',
      timeout: 2000,
    },
    (upstreamRes) => {
      upstreamRes.resume();
      if (upstreamRes.statusCode && upstreamRes.statusCode < 500) {
        reply(200, 'ok\n');
      } else {
        reply(503, 'ttyd unreachable\n');
      }
    }
  );

  probe.on('timeout', () => {
    probe.destroy();
    reply(503, 'ttyd unreachable\n');
  });

  probe.on('error', () => {
    reply(503, 'ttyd unreachable\n');
  });

  probe.end();
}

async function handleLogin(req, res) {
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: '허용되지 않은 요청 출처입니다.' });
    return;
  }

  const ip = getClientIp(req);
  const now = Date.now();
  const lockRemain = getLockoutRemainingSec(ip, now);
  if (lockRemain > 0) {
    sendJson(
      res,
      429,
      {
        ok: false,
        error: `잠시 후 다시 시도하세요 (${lockRemain}초).`,
        retryAfter: lockRemain,
      },
      { 'Retry-After': String(lockRemain) }
    );
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { ok: false, error: '잘못된 요청입니다.' });
    return;
  }

  const candidate = body && typeof body.pin === 'string' ? body.pin : '';
  if (verifyPin(candidate)) {
    failedAttempts.delete(ip);
    const expSec = Math.floor(now / 1000) + SESSION_TTL_SEC;
    const token = signToken(expSec);
    sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildSessionCookie(req, token, SESSION_TTL_SEC) }
    );
    return;
  }

  const failure = recordFailure(ip, now);
  if (failure.locked) {
    sendJson(
      res,
      429,
      {
        ok: false,
        error: `입력 시도를 초과했습니다. ${failure.retryAfter}초 후 다시 시도하세요.`,
        retryAfter: failure.retryAfter,
      },
      { 'Retry-After': String(failure.retryAfter) }
    );
    return;
  }

  sendJson(res, 401, {
    ok: false,
    error: `PIN이 올바르지 않습니다. (남은 시도: ${failure.remaining}회)`,
    remaining: failure.remaining,
  });
}

function handleLogout(req, res) {
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  sendJson(
    res,
    200,
    { ok: true },
    { 'Set-Cookie': buildSessionCookie(req, '', 0) }
  );
}

function readBinaryBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function formatUploadFilename(ext) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  return `paste-${stamp}-${rand}${ext}`;
}

async function handleUpload(req, res) {
  if (!isAuthenticated(req)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }

  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_IMAGE_EXT[mime];
  if (!ext) {
    sendJson(res, 415, { ok: false, error: '지원하지 않는 이미지 형식입니다.' });
    return;
  }

  let buf;
  try {
    buf = await readBinaryBody(req, MAX_UPLOAD_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, {
      ok: false,
      error: err.statusCode === 413 ? '이미지가 너무 큽니다 (최대 20MB).' : '업로드 요청 오류',
    });
    return;
  }

  if (!buf || buf.length === 0) {
    sendJson(res, 400, { ok: false, error: '빈 이미지 데이터입니다.' });
    return;
  }

  try {
    await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
    const name = formatUploadFilename(ext);
    const fullPath = path.join(UPLOAD_DIR, name);
    await fs.promises.writeFile(fullPath, buf);
    sendJson(res, 200, { ok: true, path: fullPath, name, size: buf.length });
  } catch (err) {
    console.error('[pin-gateway] upload write failed:', err);
    sendJson(res, 500, { ok: false, error: '이미지 저장에 실패했습니다.' });
  }
}

const TERMINAL_ENHANCE_SCRIPT = `(function () {
  if (window.__agyTermEnhanced) return;
  window.__agyTermEnhanced = true;

  var OrigWS = window.WebSocket;
  var activeWs = null;
  var toastEl = null;
  var toastTimer = null;

  function showToast(msg) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText =
        'position:fixed;right:16px;bottom:16px;z-index:999999;' +
        'padding:8px 14px;border-radius:10px;' +
        'background:rgba(15,23,42,0.92);color:#e2e8f0;' +
        'border:1px solid rgba(148,163,184,0.28);' +
        'box-shadow:0 8px 24px rgba(0,0,0,0.45);' +
        'font:500 12.5px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
        'pointer-events:none;opacity:0;transition:opacity 0.16s ease;';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.style.opacity = '0';
    }, 2200);
  }

  function copyFallback(text) {
    if (!document.body) return false;
    var prev = document.activeElement;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(ta);
    if (prev && typeof prev.focus === 'function') {
      try { prev.focus(); } catch (e) {}
    }
    return ok;
  }

  function copyToClipboard(text) {
    if (!text) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        function () { showToast('클립보드에 복사됨'); },
        function () {
          if (copyFallback(text)) showToast('클립보드에 복사됨');
        }
      );
      return;
    }
    if (copyFallback(text)) {
      showToast('클립보드에 복사됨');
    }
  }

  // Stateful OSC 52 parser (supports split WebSocket frames, UTF-8 Korean, BEL and ST terminators)
  var oscState = 0;
  var oscSelLen = 0;
  var oscPayload = [];
  var MAX_OSC_BYTES = 524288;

  function flushOsc52() {
    if (oscPayload.length === 0) return;
    var chars = new Array(oscPayload.length);
    for (var i = 0; i < oscPayload.length; i++) {
      chars[i] = String.fromCharCode(oscPayload[i]);
    }
    var b64 = chars.join('').replace(/\\s+/g, '');
    if (!b64 || b64 === '?') return;
    try {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var j = 0; j < bin.length; j++) {
        out[j] = bin.charCodeAt(j);
      }
      var decoded = new TextDecoder('utf-8').decode(out);
      if (decoded) copyToClipboard(decoded);
    } catch (e) {}
  }

  function feedOsc52(bytes) {
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      if (oscState === 0) {
        if (b === 0x1b) oscState = 1;
      } else if (oscState === 1) {
        if (b === 0x5d) oscState = 2;
        else if (b !== 0x1b) oscState = 0;
      } else if (oscState === 2) {
        oscState = b === 0x35 ? 3 : (b === 0x1b ? 1 : 0);
      } else if (oscState === 3) {
        oscState = b === 0x32 ? 4 : (b === 0x1b ? 1 : 0);
      } else if (oscState === 4) {
        if (b === 0x3b) {
          oscState = 5;
          oscSelLen = 0;
        } else {
          oscState = b === 0x1b ? 1 : 0;
        }
      } else if (oscState === 5) {
        if (b === 0x3b) {
          oscState = 6;
          oscPayload = [];
        } else if (b === 0x07) {
          oscState = 0;
        } else if (b === 0x1b) {
          oscState = 1;
        } else {
          oscSelLen += 1;
          if (oscSelLen > 32) oscState = 0;
        }
      } else if (oscState === 6) {
        if (b === 0x07) {
          flushOsc52();
          oscPayload = [];
          oscState = 0;
        } else if (b === 0x1b) {
          oscState = 7;
        } else {
          if (oscPayload.length >= MAX_OSC_BYTES) {
            oscPayload = [];
            oscState = 0;
          } else {
            oscPayload.push(b);
          }
        }
      } else if (oscState === 7) {
        if (b === 0x5c) {
          flushOsc52();
          oscPayload = [];
          oscState = 0;
        } else {
          oscPayload = [];
          oscState = b === 0x1b ? 1 : 0;
        }
      }
    }
  }

  function handleWsBytes(bytes) {
    if (!bytes || bytes.length < 2 || bytes[0] !== 0x30) return;
    feedOsc52(bytes.subarray(1));
  }

  function WrappedWebSocket(url, protocols) {
    var ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    if (String(url || '').indexOf('/ws') !== -1) {
      activeWs = ws;
      ws.addEventListener('message', function (ev) {
        if (ev.data instanceof ArrayBuffer) {
          handleWsBytes(new Uint8Array(ev.data));
        } else if (ev.data && typeof ev.data.arrayBuffer === 'function') {
          ev.data.arrayBuffer().then(function (buf) {
            handleWsBytes(new Uint8Array(buf));
          }).catch(function () {});
        }
      });
      ws.addEventListener('close', function () {
        if (activeWs === ws) activeWs = null;
      });
    }
    return ws;
  }
  WrappedWebSocket.prototype = OrigWS.prototype;
  WrappedWebSocket.CONNECTING = OrigWS.CONNECTING;
  WrappedWebSocket.OPEN = OrigWS.OPEN;
  WrappedWebSocket.CLOSING = OrigWS.CLOSING;
  WrappedWebSocket.CLOSED = OrigWS.CLOSED;
  window.WebSocket = WrappedWebSocket;

  function sendTerminalInput(text) {
    if (!activeWs || activeWs.readyState !== OrigWS.OPEN) {
      showToast('터미널 연결 대기 중입니다');
      return false;
    }
    var encoded = new TextEncoder().encode(text);
    var frame = new Uint8Array(encoded.length + 1);
    frame[0] = 0x30;
    frame.set(encoded, 1);
    activeWs.send(frame);
    return true;
  }

  function uploadAndInsertImage(file) {
    showToast('이미지 업로드 중...');
    fetch('/__pin/upload', {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      credentials: 'same-origin',
      body: file
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          return { ok: res.ok, status: res.status, data: data };
        });
      })
      .then(function (result) {
        if (result.ok && result.data && result.data.ok && result.data.path) {
          if (sendTerminalInput(result.data.path + ' ')) {
            showToast('이미지 첨부됨: ' + result.data.name);
          }
          return;
        }
        showToast('이미지 업로드 실패: ' + ((result.data && result.data.error) || result.status));
      })
      .catch(function () {
        showToast('이미지 업로드 중 연결 오류');
      });
  }

  window.addEventListener('paste', function (e) {
    var cd = e.clipboardData;
    if (!cd) return;
    var imageFile = null;
    if (cd.items) {
      for (var i = 0; i < cd.items.length; i++) {
        var item = cd.items[i];
        if (item.kind === 'file' && item.type && item.type.toLowerCase().indexOf('image/') === 0) {
          imageFile = item.getAsFile();
          if (imageFile) break;
        }
      }
    }
    if (!imageFile && cd.files) {
      for (var j = 0; j < cd.files.length; j++) {
        var f = cd.files[j];
        if (f.type && f.type.toLowerCase().indexOf('image/') === 0) {
          imageFile = f;
          break;
        }
      }
    }
    if (!imageFile) return;
    e.preventDefault();
    e.stopPropagation();
    uploadAndInsertImage(imageFile);
  }, true);

  window.addEventListener('dragover', function (e) {
    var dt = e.dataTransfer;
    if (!dt || !dt.types) return;
    for (var i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === 'Files') {
        e.preventDefault();
        return;
      }
    }
  }, true);

  window.addEventListener('drop', function (e) {
    var dt = e.dataTransfer;
    if (!dt || !dt.files || dt.files.length === 0) return;
    var imageFile = null;
    for (var i = 0; i < dt.files.length; i++) {
      var f = dt.files[i];
      if (f.type && f.type.toLowerCase().indexOf('image/') === 0) {
        imageFile = f;
        break;
      }
    }
    if (!imageFile) return;
    e.preventDefault();
    e.stopPropagation();
    uploadAndInsertImage(imageFile);
  }, true);

  function getTerminalInstance() {
    if (window.term && typeof window.term.getSelection === 'function') return window.term;
    var ta = document.querySelector('.xterm-helper-textarea');
    if (ta && ta.__xtermTerminal && typeof ta.__xtermTerminal.getSelection === 'function') {
      return ta.__xtermTerminal;
    }
    return null;
  }

  function getSelectedTerminalText() {
    var term = getTerminalInstance();
    if (term) {
      var t = term.getSelection();
      if (t) return t;
    }
    var sel = window.getSelection();
    return sel ? sel.toString() : '';
  }

  function clearTerminalSelection() {
    var term = getTerminalInstance();
    if (term && typeof term.clearSelection === 'function') term.clearSelection();
    var sel = window.getSelection();
    if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
  }

  window.addEventListener('mouseup', function () {
    setTimeout(function () {
      var txt = getSelectedTerminalText();
      if (txt) copyToClipboard(txt);
    }, 10);
  });

  window.addEventListener('keydown', function (e) {
    var key = (e.key || '').toLowerCase();
    var code = e.code || '';

    // Allow Ctrl+V / Cmd+V to trigger native browser paste instead of xterm.js ^V
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (code === 'KeyV' || key === 'v')) {
      var ta = document.querySelector('.xterm-helper-textarea');
      if (ta && document.activeElement !== ta) {
        try { ta.focus(); } catch (err) {}
      }
      e.stopPropagation();
      return;
    }

    if (code !== 'KeyC' && key !== 'c') return;
    var txt = getSelectedTerminalText();
    if (!txt) return;
    var isCopy =
      (e.ctrlKey && e.shiftKey && !e.altKey) ||
      (e.metaKey && !e.altKey) ||
      (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey);
    if (!isCopy) return;
    e.preventDefault();
    e.stopPropagation();
    copyToClipboard(txt);
    clearTerminalSelection();
  }, true);
})();`;

function injectEnhanceScript(html) {
  const tag = `<script>${TERMINAL_ENHANCE_SCRIPT}</script>`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${tag}</head>`);
  }
  if (/<script\b/i.test(html)) {
    return html.replace(/<script\b/i, `${tag}<script`);
  }
  return tag + html;
}

function decompressUpstream(buf, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip') return zlib.gunzipSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  return null;
}

function proxyHttpToTtyd(req, res) {
  const headers = Object.assign({}, req.headers);
  delete headers.cookie;
  const shouldInject = req.method === 'GET' && getPathname(req.url) === '/';
  if (shouldInject) {
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }

  const upstreamReq = http.request(
    {
      hostname: TTYD_HOST,
      port: TTYD_PORT,
      path: req.url || '/',
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
      if (!shouldInject || upstreamRes.statusCode !== 200 || !contentType.includes('text/html')) {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
        return;
      }

      const chunks = [];
      upstreamRes.on('data', (chunk) => chunks.push(chunk));
      upstreamRes.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        try {
          const decodedBuf = decompressUpstream(rawBuf, upstreamRes.headers['content-encoding']);
          if (!decodedBuf) {
            res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
            res.end(rawBuf);
            return;
          }
          const modifiedHtml = injectEnhanceScript(decodedBuf.toString('utf8'));
          const outBuf = Buffer.from(modifiedHtml, 'utf8');
          const outHeaders = Object.assign({}, upstreamRes.headers);
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];
          delete outHeaders.etag;
          outHeaders['content-length'] = outBuf.length;
          outHeaders['cache-control'] = 'no-store';
          outHeaders['x-agy-enhanced'] = '1';
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(outBuf);
        } catch (err) {
          console.error('[pin-gateway] html inject failed:', err);
          res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
          res.end(rawBuf);
        }
      });
    }
  );

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Bad Gateway: ttyd is not ready\n');
    } else {
      res.destroy();
    }
  });

  req.on('aborted', () => {
    upstreamReq.destroy();
  });

  req.pipe(upstreamReq);
}

const server = http.createServer((req, res) => {
  const pathname = getPathname(req.url);

  if (req.method === 'GET' && pathname === '/__pin/health') {
    handleHealth(res);
    return;
  }

  if (req.method === 'POST' && pathname === '/__pin/login') {
    handleLogin(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/__pin/logout') {
    handleLogout(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/__pin/upload') {
    handleUpload(req, res);
    return;
  }

  if (!isAuthenticated(req)) {
    const accept = String(req.headers.accept || '');
    if (req.method === 'GET' && (pathname === '/' || accept.includes('text/html'))) {
      const htmlBuf = Buffer.from(LOGIN_HTML, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': htmlBuf.length,
      });
      res.end(htmlBuf);
      return;
    }
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  proxyHttpToTtyd(req, res);
});

server.on('upgrade', (req, socket, head) => {
  if (!isAuthenticated(req) || !isSameOrigin(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const upstream = net.connect(TTYD_PORT, TTYD_HOST);
  socket.setNoDelay(true);
  socket.setTimeout(0);
  upstream.setNoDelay(true);
  upstream.setTimeout(0);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (!socket.destroyed) socket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  }

  upstream.on('connect', () => {
    const lines = [`${req.method} ${req.url || '/'} HTTP/${req.httpVersion}`];
    const raw = req.rawHeaders || [];
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i];
      const value = raw[i + 1];
      if (name.toLowerCase() === 'cookie') continue;
      lines.push(`${name}: ${value}`);
    }
    lines.push('', '');

    upstream.write(lines.join('\r\n'));
    if (head && head.length > 0) {
      upstream.write(head);
    }

    socket.pipe(upstream);
    upstream.pipe(socket);
  });

  upstream.on('error', cleanup);
  upstream.on('close', cleanup);
  socket.on('error', cleanup);
  socket.on('close', cleanup);
});

function shutdown(signal) {
  console.error(`[pin-gateway] received ${signal}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[pin-gateway] listening on ${LISTEN_HOST}:${LISTEN_PORT} -> ${TTYD_HOST}:${TTYD_PORT}`);
});
