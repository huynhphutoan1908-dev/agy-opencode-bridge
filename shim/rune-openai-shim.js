#!/usr/bin/env node
/**
 * Rune/OpenCode -> OpenAI-compatible local shim
 *
 * Exposes:
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions
 *
 * Intended for agy-byom custom provider (openai-compatible) so OpenCode/Rune
 * models can appear in Antigravity model picker.
 *
 * Env:
 *   OPENCODE_BIN           - path to opencode executable (default: "opencode")
 *   OPENCODE_DEFAULT_DIR   - default working directory (default: cwd)
 *   OPENCODE_TIMEOUT_MS    - default run timeout (default: 180000)
 *   SHIM_HOST              - listen host (default: 127.0.0.1)
 *   SHIM_PORT              - listen port (default: 24181)
 *   SHIM_MODELS            - optional comma-separated model IDs to expose
 *   SHIM_MODELS_FILTER     - optional substring filter for `opencode models` (e.g. "opencode/")
 */

const http = require('http');
const { spawn } = require('child_process');
const { URL } = require('url');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const DEFAULT_DIR = process.env.OPENCODE_DEFAULT_DIR || process.cwd();
const DEFAULT_TIMEOUT = Number(process.env.OPENCODE_TIMEOUT_MS || 180000);
const HOST = process.env.SHIM_HOST || '127.0.0.1';
const PORT = Number(process.env.SHIM_PORT || 24181);
const MODELS_FILTER = String(process.env.SHIM_MODELS_FILTER || '').trim();
const MAX_CAPTURE = 1024 * 1024;
const PROMPT_ARG_LIMIT = 20000; // avoid ENAMETOOLONG / huge argv on Windows
const REUSE_SESSION = String(process.env.SHIM_REUSE_SESSION || '1') !== '0';
const SESSION_MAP_FILE = process.env.SHIM_SESSION_MAP_FILE || path.join(os.tmpdir(), 'rune-openai-shim-sessions.json');

function log(...args) {
  console.error('[rune-openai-shim]', ...args);
}

function loadSessionMap() {
  try {
    const raw = fs.readFileSync(SESSION_MAP_FILE, 'utf8');
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch {
    return {};
  }
}

function saveSessionMap(map) {
  try { fs.writeFileSync(SESSION_MAP_FILE, JSON.stringify(map, null, 2), 'utf8'); } catch {}
}

function sessionKey({ model, dir }) {
  const m = String(model || '').trim();
  const d = path.resolve(String(dir || DEFAULT_DIR));
  return `${d}::${m || '__default__'}`;
}

function rememberSession(key, sessionId) {
  if (!key || !sessionId) return;
  const map = loadSessionMap();
  map[key] = { sessionId, updatedAt: Date.now() };
  saveSessionMap(map);
}

function lookupSession(key) {
  if (!key) return null;
  const map = loadSessionMap();
  const v = map[key];
  if (typeof v === 'string') return v;
  if (v && typeof v.sessionId === 'string') return v.sessionId;
  return null;
}

function appendLimited(buf, chunk, max) {
  if (buf.length >= max) return buf;
  const remaining = max - buf.length;
  const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return buf + s.slice(0, remaining);
}

function runCommand(bin, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT);
  const cwd = options.cwd || DEFAULT_DIR;
  const idleExitMs = Number(options.idleExitMs || 0);
  const idleExitCondition = options.idleExitCondition || null;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    let spawnError = null;
    let idleTimer = null;

    const finish = (extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      resolve({ code: extra.code ?? null, signal: extra.signal ?? null, stdout, stderr, timedOut, spawnError, early_exit: !!extra.early_exit });
    };

    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, ...(options.env || {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const armIdle = () => {
      if (!idleExitMs || !idleExitCondition) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try {
          if (idleExitCondition()) {
            try { child.kill('SIGTERM'); } catch {}
            setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref?.();
            finish({ code: 0, signal: 'SIGTERM', early_exit: true });
          }
        } catch {}
      }, idleExitMs);
      idleTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000).unref?.();
    }, Math.max(1000, timeoutMs));

    child.stdout.on('data', (d) => {
      stdout = appendLimited(stdout, d, MAX_CAPTURE);
      if (options.onStdoutChunk) {
        try { options.onStdoutChunk(typeof d === 'string' ? d : d.toString('utf8')); } catch {}
      }
      armIdle();
    });
    child.stderr.on('data', (d) => { stderr = appendLimited(stderr, d, MAX_CAPTURE); });
    child.on('error', (err) => { spawnError = err; });
    child.on('close', (code, signal) => { finish({ code: code ?? null, signal: signal ?? null }); });
  });
}

function tryParseJsonLines(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !(t.startsWith('{') || t.startsWith('['))) continue;
    try { events.push(JSON.parse(t)); } catch {}
  }
  return events;
}

function pickSessionId(events) {
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (typeof ev.sessionID === 'string') return ev.sessionID;
    if (typeof ev.sessionId === 'string') return ev.sessionId;
    if (typeof ev.session_id === 'string') return ev.session_id;
    if (ev.session && typeof ev.session.id === 'string') return ev.session.id;
    if (ev.properties && typeof ev.properties.sessionID === 'string') return ev.properties.sessionID;
    if (ev.data && typeof ev.data.sessionID === 'string') return ev.data.sessionID;
  }
  return null;
}

function extractText(events, rawStdout) {
  const byMessage = new Map();
  const order = [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    let msgId = ev.part?.messageID || ev.messageID || ev.message?.id || null;
    let text = null;
    const synthetic = !!(ev.part && ev.part.synthetic);

    if (typeof ev.text === 'string' && (ev.type === 'text' || ev.type === 'assistant' || ev.role === 'assistant')) text = ev.text;
    if (!text && ev.part && typeof ev.part === 'object' && typeof ev.part.text === 'string') {
      if (ev.part.type === 'text' || ev.type?.includes?.('text')) text = ev.part.text;
    }
    if (!text && ev.delta && typeof ev.delta === 'string' && (ev.type?.includes?.('text') || ev.part?.type === 'text')) text = ev.delta;
    if (!text && typeof ev.content === 'string' && (ev.type === 'text' || ev.type === 'message')) text = ev.content;
    if (!text && ev.message && typeof ev.message === 'object' && Array.isArray(ev.message.content)) {
      const parts = [];
      for (const c of ev.message.content) { if (c && typeof c.text === 'string') parts.push(c.text); }
      if (parts.length) text = parts.join('');
    }

    if (typeof text !== 'string' || !text.trim()) continue;
    if (synthetic && ev.part?.metadata?.compaction_continue) continue;
    if (text.trim() === 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.') continue;

    const key = msgId || `__nomsg__${order.length}`;
    if (!byMessage.has(key)) { byMessage.set(key, { text: '', synthetic }); order.push(key); }
    const entry = byMessage.get(key);
    entry.text += text;
    entry.synthetic = entry.synthetic && synthetic;
  }

  // Prefer the LAST non-synthetic assistant text (final answer after tool calls).
  // Synthetic compaction/continuation markers are already filtered above.
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byMessage.get(order[i]);
    if (!entry.synthetic && entry.text.trim()) return entry.text.trim();
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byMessage.get(order[i]);
    if (entry.text.trim()) return entry.text.trim();
  }

  // No text events found. Don't leak raw JSONL event stream into the answer.
  const nonJson = rawStdout.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return t && !(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'));
  }).join('\n').trim();
  if (nonJson) return nonJson;

  // Last resort: summarize tool/error state instead of dumping raw JSON.
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'error' && ev.error) {
      const msg = ev.error.message || ev.error.data?.message || JSON.stringify(ev.error);
      return `[opencode error] ${msg}`;
    }
  }
  return '';
}

function tail(text, max = 4000) {
  if (!text) return '';
  return text.length > max ? text.slice(text.length - max) : text;
}

async function runOpenCodeOnce({ prompt, model, dir, timeoutMs, sessionId, title }) {
  const cmdArgs = ['run', '--format', 'json'];
  if (model) cmdArgs.push('--model', model);
  if (sessionId) cmdArgs.push('--session', sessionId);
  if (title) cmdArgs.push('--title', title);

  let promptFile = null;
  const useFile = Buffer.byteLength(prompt || '', 'utf8') > PROMPT_ARG_LIMIT;
  if (useFile) {
    promptFile = path.join(os.tmpdir(), `rune-shim-prompt-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(promptFile, prompt, 'utf8');
    cmdArgs.push('-f', promptFile);
    cmdArgs.push('--', 'Follow the instructions in the attached file exactly. Respond with the requested output only.');
  } else {
    cmdArgs.push('--', prompt);
  }

  let sawText = false;
  let sawStop = false;
  let lastEventAt = Date.now();
  let forceExit = false;

  const onStdoutChunk = (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      let ev;
      try { ev = JSON.parse(t); } catch { continue; }
      lastEventAt = Date.now();
      if (ev && ev.type === 'text' && ev.part && typeof ev.part.text === 'string' && ev.part.text.trim()) {
        if (!(ev.part.synthetic && ev.part.metadata?.compaction_continue)) sawText = true;
      }
      if (ev && ev.type === 'step_finish' && ev.part && ev.part.reason === 'stop') sawStop = true;
      if (sawText && sawStop && ev && ev.type === 'step_start') forceExit = true;
      if (sawText && sawStop && ev && ev.type === 'text' && ev.part?.synthetic && ev.part?.metadata?.compaction_continue) forceExit = true;
    }
  };

  let result;
  try {
    result = await runCommand(OPENCODE_BIN, cmdArgs, {
      cwd: dir || DEFAULT_DIR,
      timeoutMs: Number(timeoutMs || DEFAULT_TIMEOUT),
      onStdoutChunk,
      idleExitMs: 2000,
      idleExitCondition: () => (sawText && sawStop && (Date.now() - lastEventAt) >= 1500) || forceExit,
    });
  } finally {
    if (promptFile) { try { fs.unlinkSync(promptFile); } catch {} }
  }

  const events = tryParseJsonLines(result.stdout);
  const sessionIdOut = pickSessionId(events);
  const text = extractText(events, result.stdout);
  const ok = (result.code === 0 || result.early_exit) && !result.timedOut && !result.spawnError;
  return {
    ok,
    text,
    sessionId: sessionIdOut,
    exitCode: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    earlyExit: !!result.early_exit,
    stderrTail: tail(result.stderr),
    stdoutTail: events.length ? '' : tail(result.stdout),
    spawnError: result.spawnError ? String(result.spawnError.message || result.spawnError) : null,
    command: [OPENCODE_BIN, ...cmdArgs],
    prompt_via_file: !!promptFile,
  };
}

async function askOpenCode({ prompt, model, dir, timeoutMs, conversationKey }) {
  const key = conversationKey || sessionKey({ model, dir });
  let reusedSessionId = (REUSE_SESSION ? lookupSession(key) : null);

  // If we have a mapped session, continue it. Otherwise start a fresh session
  // and remember it (so later turns reuse the same OpenCode session).
  let title = null;
  if (!reusedSessionId && REUSE_SESSION) {
    title = `shim-${(model || 'model').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40)}-${Date.now().toString(36)}`;
  }

  let result = await runOpenCodeOnce({ prompt, model, dir, timeoutMs, sessionId: reusedSessionId, title });
  if (reusedSessionId && result && !result.ok) {
    const errText = `${result.stderrTail || ''}\n${result.stdoutTail || ''}\n${result.spawnError || ''}`;
    // If the mapped session is stale/bad, start a new one once.
    if (/session/i.test(errText) || /not found/i.test(errText) || /unknown/i.test(errText)) {
      log('mapped session failed, retrying with fresh session', { key, reusedSessionId });
      reusedSessionId = null;
      result = await runOpenCodeOnce({ prompt, model, dir, timeoutMs, sessionId: null, title: `shim-retry-${Date.now().toString(36)}` });
    }
  }

  if (REUSE_SESSION && result && result.sessionId) {
    rememberSession(key, result.sessionId);
  }

  return { ...result, reused_session: !!reusedSessionId, session_key: key };
}

function normalizeModelsText(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const ids = [];
  for (const line of lines) {
    if (line.startsWith('{') || line.startsWith('[')) continue;
    const id = line.split(/\s+/)[0];
    if (!id || !id.includes('/')) continue;
    if (MODELS_FILTER && !id.toLowerCase().includes(MODELS_FILTER.toLowerCase())) continue;
    ids.push(id);
  }
  return Array.from(new Set(ids));
}

async function listModels() {
  const envList = String(process.env.SHIM_MODELS || '').trim();
  if (envList) {
    const ids = envList.split(',').map(s => s.trim()).filter(Boolean);
    return { ids, source: 'env' };
  }
  const res = await runCommand(OPENCODE_BIN, ['models'], { cwd: DEFAULT_DIR, timeoutMs: 60000 });
  if (res.code === 0 && !res.timedOut && !res.spawnError) {
    const ids = normalizeModelsText(res.stdout);
    if (ids.length) return { ids, source: 'opencode_models' };
  }
  return { ids: ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free'], source: 'fallback' };
}

function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function extractConversationHint(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '').toLowerCase();
    if (role !== 'system' && role !== 'developer') continue;
    const text = flattenContent(m.content);
    if (!text) continue;
    // Prefer explicit IDs if the client ever passes them.
    const patterns = [
      /(?:^|\b)(?:conversation_id|conversationId|session_id|sessionId|thread_id|threadId)\s*[:=]\s*([A-Za-z0-9._:-]{6,})/i,
      /(?:^|\b)(?:x-conversation-id|x-session-id)\s*[:=]\s*([A-Za-z0-9._:-]{6,})/i,
    ];
    for (const re of patterns) {
      const m2 = text.match(re);
      if (m2 && m2[1]) return m2[1];
    }
  }
  return null;
}

function pickConversationKey(body, model, dir) {
  // If caller provides a stable id, honor it.
  const explicit = body.conversation_id || body.conversationId || body.session_id || body.sessionId || body.thread_id || body.threadId;
  if (typeof explicit === 'string' && explicit.trim()) {
    return sessionKey({ model, dir }) + '::' + explicit.trim();
  }
  const hinted = extractConversationHint(body.messages);
  if (hinted) return sessionKey({ model, dir }) + '::' + hinted;

  // Default: reuse one OpenCode session per (dir + model). This avoids creating
  // a brand-new "Untitled session" for every single request (the reported issue).
  return sessionKey({ model, dir });
}

function messagesToPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  // Antigravity often sends long conversation snapshots. For a continued OpenCode
  // session, resending the whole history creates bloat. Keep a small tail.
  const MAX_MESSAGES = Number(process.env.SHIM_MAX_MESSAGES || 24);
  const sliced = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  const systemParts = [];
  const lines = [];
  for (const m of sliced) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user').toLowerCase();
    const text = flattenContent(m.content).trim();
    if (!text) continue;
    if (role === 'system' || role === 'developer') {
      // Keep only the latest system/developer block to reduce prompt bloat.
      systemParts.length = 0;
      systemParts.push(text);
      continue;
    }
    lines.push(`[${role}] ${text}`);
  }
  const body = lines.length ? lines.join('\n\n') : flattenContent(sliced[sliced.length - 1]?.content).trim();
  if (systemParts.length) {
    return `System instructions:\n${systemParts.join('\n\n')}\n\nConversation:\n${body}\n\n[assistant]`;
  }
  return body;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

function sendOpenAIError(res, status, message, type = 'invalid_request_error', code = null) {
  sendJson(res, status, { error: { message, type, code } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function makeCompletion({ id, model, text, finishReason = 'stop', promptTokens = 0, completionTokens = 0 }) {
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: finishReason,
      }
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    }
  };
}

function writeSse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

async function handleChatCompletions(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendOpenAIError(res, 400, `Invalid JSON body: ${e.message}`);
  }

  const model = String(body.model || '').trim();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const prompt = messagesToPrompt(messages);
  if (!prompt) return sendOpenAIError(res, 400, 'messages is required');

  const timeoutMs = Number(body.timeout_ms || DEFAULT_TIMEOUT);
  const dir = String(body.dir || DEFAULT_DIR);
  const conversationKey = pickConversationKey(body, model, dir);

  log('chat.completions', { model, dir, stream: !!body.stream, promptChars: prompt.length, reuse: REUSE_SESSION, conversationKey });
  const result = await askOpenCode({ prompt, model, dir, timeoutMs, conversationKey });

  if (!result.ok && !result.text) {
    const msg = result.spawnError || result.stderrTail || result.stdoutTail || `opencode run failed (exit ${result.exitCode})`;
    log('error', msg);
    return sendOpenAIError(res, 502, msg, 'upstream_error');
  }

  const text = result.text || '(empty response)';
  const id = `chatcmpl_${(result.sessionId || Date.now().toString(36)).replace(/[^a-zA-Z0-9_-]/g, '').slice(-24)}`;
  const outModel = model || 'opencode/unknown';

  if (body.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    writeSse(res, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: outModel,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
    });
    writeSse(res, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: outModel,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }]
    });
    writeSse(res, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: outModel,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  return sendJson(res, 200, makeCompletion({ id, model: outModel, text, finishReason: 'stop' }));
}

async function handleModels(res) {
  const { ids, source } = await listModels();
  const now = Math.floor(Date.now() / 1000);
  return sendJson(res, 200, {
    object: 'list',
    data: ids.map(id => ({ id, object: 'model', created: now, owned_by: 'opencode-rune' })),
    source,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const method = (req.method || 'GET').toUpperCase();
  log(method, url.pathname);

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  try {
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return sendJson(res, 200, { ok: true, name: 'rune-openai-shim', opencode_bin: OPENCODE_BIN, default_dir: DEFAULT_DIR, reuse_session: REUSE_SESSION });
    }
    if (method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      return await handleModels(res);
    }
    if (method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      return await handleChatCompletions(req, res);
    }
    return sendOpenAIError(res, 404, `Not found: ${method} ${url.pathname}`, 'not_found');
  } catch (e) {
    log('handler error', e && e.stack || e);
    return sendOpenAIError(res, 500, String(e && e.message || e), 'server_error');
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(`OPENCODE_BIN=${OPENCODE_BIN}`);
  log(`DEFAULT_DIR=${DEFAULT_DIR}`);
  log(`REUSE_SESSION=${REUSE_SESSION} map=${SESSION_MAP_FILE}`);
});
