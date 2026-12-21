import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

export const DEFAULTS = {
  host: '127.0.0.1',
  port: 24182,
  opencodeBin: 'C:/Users/huynh/AppData/Roaming/rune-opencode/cli/2.66.1-x64/opencode-cli.exe',
  defaultDir: 'C:/Users/huynh/OneDrive/Documents/Default Project',
  timeoutMs: 180000,
  reuseSession: true,
  maxMessages: 24,
  promptArgLimit: 20000,
  modelsFilter: 'opencode/',
};

export function configDir() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'rune-opencode');
}
export function configPath() { return path.join(configDir(), 'config.json'); }
export function sessionMapPath() { return path.join(configDir(), 'sessions.json'); }

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

export function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return normalizeConfig(parsed);
  } catch {
    return normalizeConfig({});
  }
}

export function normalizeConfig(cfg) {
  const c = { ...DEFAULTS, ...(cfg || {}) };
  c.host = String(c.host || DEFAULTS.host);
  c.port = Number(c.port || DEFAULTS.port) || DEFAULTS.port;
  c.opencodeBin = String(c.opencodeBin || DEFAULTS.opencodeBin);
  c.defaultDir = String(c.defaultDir || DEFAULTS.defaultDir);
  c.timeoutMs = Number(c.timeoutMs || DEFAULTS.timeoutMs) || DEFAULTS.timeoutMs;
  c.reuseSession = c.reuseSession !== false;
  c.maxMessages = Number(c.maxMessages || DEFAULTS.maxMessages) || DEFAULTS.maxMessages;
  c.modelsFilter = String(c.modelsFilter ?? DEFAULTS.modelsFilter);
  c.enabledModels = Array.isArray(c.enabledModels) ? c.enabledModels.filter(Boolean).map(String) : null; // null = all discovered
  c.labelPrefix = typeof c.labelPrefix === 'string' ? c.labelPrefix : '';
  return c;
}

export function saveConfig(cfg) {
  ensureDir(configDir());
  const c = normalizeConfig(cfg);
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), 'utf8');
  return c;
}

export function log(...args) { console.error('[rune-opencode]', ...args); }

function appendLimited(buf, chunk, max) {
  if (buf.length >= max) return buf;
  const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return buf + s.slice(0, max - buf.length);
}

export function runCommand(bin, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs || DEFAULTS.timeoutMs);
  const cwd = options.cwd || options.dir || process.cwd();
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

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: { ...process.env, ...(options.env || {}) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      spawnError = e;
      finish({});
      return;
    }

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
      stdout = appendLimited(stdout, d, 1024 * 1024);
      if (options.onStdoutChunk) {
        try { options.onStdoutChunk(typeof d === 'string' ? d : d.toString('utf8')); } catch {}
      }
      armIdle();
    });
    child.stderr.on('data', (d) => { stderr = appendLimited(stderr, d, 1024 * 1024); });
    child.on('error', (err) => { spawnError = err; finish({}); });
    child.on('close', (code, signal) => { finish({ code: code ?? null, signal: signal ?? null }); });
  });
}

function tryParseJsonLines(text) {
  const events = [];
  for (const line of String(text || '').split(/\r?\n/)) {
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

export function extractText(events, rawStdout) {
  const byMessage = new Map();
  const order = [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const msgId = ev.part?.messageID || ev.messageID || ev.message?.id || null;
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

  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byMessage.get(order[i]);
    if (!entry.synthetic && entry.text.trim()) return entry.text.trim();
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byMessage.get(order[i]);
    if (entry.text.trim()) return entry.text.trim();
  }

  const nonJson = String(rawStdout || '').split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return t && !(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'));
  }).join('\n').trim();
  if (nonJson) return nonJson;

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

function loadSessionMap() {
  try {
    const raw = fs.readFileSync(sessionMapPath(), 'utf8');
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch { return {}; }
}
function saveSessionMap(map) {
  try { ensureDir(configDir()); fs.writeFileSync(sessionMapPath(), JSON.stringify(map, null, 2), 'utf8'); } catch {}
}
function sessionKey({ model, dir, conversationKey }) {
  const d = path.resolve(String(dir || DEFAULTS.defaultDir));
  const m = String(model || '').trim() || '__default__';
  const c = String(conversationKey || '').trim();
  return c ? `${d}::${m}::${c}` : `${d}::${m}`;
}
function lookupSession(key) {
  const map = loadSessionMap();
  const v = map[key];
  if (typeof v === 'string') return v;
  if (v && typeof v.sessionId === 'string') return v.sessionId;
  return null;
}
function rememberSession(key, sessionId) {
  if (!key || !sessionId) return;
  const map = loadSessionMap();
  map[key] = { sessionId, updatedAt: Date.now() };
  saveSessionMap(map);
}

export async function listModels(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const envList = Array.isArray(c.models) && c.models.length ? c.models : null;
  if (envList) return { ids: envList.map(String), source: 'config' };
  const res = await runCommand(c.opencodeBin, ['models'], { cwd: c.defaultDir, timeoutMs: 60000 });
  if (res.code === 0 && !res.timedOut && !res.spawnError) {
    const ids = [];
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('{') || t.startsWith('[')) continue;
      const id = t.split(/\s+/)[0];
      if (!id || !id.includes('/')) continue;
      if (c.modelsFilter && !id.toLowerCase().includes(String(c.modelsFilter).toLowerCase())) continue;
      ids.push(id);
    }
    const uniq = Array.from(new Set(ids));
    if (uniq.length) return { ids: uniq, source: 'opencode_models' };
  }
  return { ids: ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free'], source: 'fallback' };
}

async function runOpenCodeOnce({ prompt, model, dir, timeoutMs, sessionId, title, cfg }) {
  const c = normalizeConfig(cfg || loadConfig());
  const cmdArgs = ['run', '--format', 'json'];
  if (model) cmdArgs.push('--model', model);
  if (sessionId) cmdArgs.push('--session', sessionId);
  if (title) cmdArgs.push('--title', title);

  let promptFile = null;
  const useFile = Buffer.byteLength(prompt || '', 'utf8') > (c.promptArgLimit || DEFAULTS.promptArgLimit);
  if (useFile) {
    promptFile = path.join(os.tmpdir(), `rune-opencode-prompt-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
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
      let ev; try { ev = JSON.parse(t); } catch { continue; }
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
    result = await runCommand(c.opencodeBin, cmdArgs, {
      cwd: dir || c.defaultDir,
      timeoutMs: Number(timeoutMs || c.timeoutMs),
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
    ok, text, sessionId: sessionIdOut,
    exitCode: result.code, signal: result.signal,
    timedOut: result.timedOut, earlyExit: !!result.early_exit,
    stderrTail: tail(result.stderr), stdoutTail: events.length ? '' : tail(result.stdout),
    spawnError: result.spawnError ? String(result.spawnError.message || result.spawnError) : null,
    command: [c.opencodeBin, ...cmdArgs],
  };
}

function tail(text, max = 4000) {
  const s = String(text || '');
  return s.length > max ? s.slice(s.length - max) : s;
}

export async function askOpenCode({ prompt, model, dir, timeoutMs, conversationKey, cfg }) {
  const c = normalizeConfig(cfg || loadConfig());
  const key = sessionKey({ model, dir: dir || c.defaultDir, conversationKey });
  let reusedSessionId = c.reuseSession ? lookupSession(key) : null;
  let title = null;
  if (!reusedSessionId && c.reuseSession) {
    title = `shim-${String(model || 'model').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40)}-${Date.now().toString(36)}`;
  }

  let result = await runOpenCodeOnce({ prompt, model, dir: dir || c.defaultDir, timeoutMs, sessionId: reusedSessionId, title, cfg: c });
  if (reusedSessionId && result && !result.ok) {
    const errText = `${result.stderrTail || ''}\n${result.stdoutTail || ''}\n${result.spawnError || ''}`;
    if (/session/i.test(errText) || /not found/i.test(errText) || /unknown/i.test(errText)) {
      log('mapped session failed, retrying fresh', { key, reusedSessionId });
      reusedSessionId = null;
      result = await runOpenCodeOnce({ prompt, model, dir: dir || c.defaultDir, timeoutMs, sessionId: null, title: `shim-retry-${Date.now().toString(36)}`, cfg: c });
    }
  }
  if (c.reuseSession && result && result.sessionId) rememberSession(key, result.sessionId);
  return { ...result, reused_session: !!reusedSessionId, session_key: key };
}

export function flattenGeminiContent(content) {
  if (!content || typeof content !== 'object') return '';
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const texts = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string' && p.text.trim()) {
      // skip thought parts? keep as text context maybe not necessary; include only non-thought
      if (p.thought === true) continue;
      texts.push(p.text);
    } else if (p.functionCall && typeof p.functionCall === 'object') {
      texts.push(`[tool_call ${p.functionCall.name || ''}] ${JSON.stringify(p.functionCall.args || {})}`);
    } else if (p.functionResponse && typeof p.functionResponse === 'object') {
      texts.push(`[tool_response ${p.functionResponse.name || ''}] ${JSON.stringify(p.functionResponse.response || {})}`);
    } else if (p.inlineData && p.inlineData.mimeType) {
      texts.push(`[inline_data ${p.inlineData.mimeType}]`);
    } else if (p.fileData && p.fileData.fileUri) {
      texts.push(`[file ${p.fileData.fileUri}]`);
    }
  }
  return texts.join('\n').trim();
}

export function geminiToPrompt(body, cfg) {
  const req = body && typeof body === 'object' ? body : {};
  const system = req.systemInstruction || req.system_instruction || null;
  const contents = Array.isArray(req.contents) ? req.contents : [];
  const systemText = flattenGeminiContent(system);
  const lines = [];
  const maxMessages = Number((cfg || loadConfig()).maxMessages || 24);
  const sliced = contents.length > maxMessages ? contents.slice(-maxMessages) : contents;
  for (const c of sliced) {
    if (!c || typeof c !== 'object') continue;
    const role = String(c.role || 'user').toLowerCase();
    const text = flattenGeminiContent(c);
    if (!text) continue;
    lines.push(`[${role}] ${text}`);
  }
  const bodyText = lines.join('\n\n').trim();
  if (systemText) {
    return `System instructions:\n${systemText}\n\nConversation:\n${bodyText}\n\n[assistant]`;
  }
  return bodyText || '(empty prompt)';
}

export function makeGeminiResponse(text, model) {
  return {
    candidates: [{
      content: { role: 'model', parts: [{ text: String(text || '') }] },
      finishReason: 'STOP',
      index: 0,
    }],
    usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
    modelVersion: model || '',
    responseId: `rune_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
  };
}

export function makeGeminiError(code, message, status) {
  const s = status || (code === 400 ? 'INVALID_ARGUMENT' : code === 404 ? 'NOT_FOUND' : code === 429 ? 'RESOURCE_EXHAUSTED' : code === 503 ? 'UNAVAILABLE' : 'INTERNAL');
  return { error: { code, message: String(message || ''), status: s } };
}

export function parseModelAction(urlPath) {
  // supports /v1beta/models/<model>:action and /models/<model>:action
  // model id may contain slashes (e.g. opencode/big-pickle) and may be URL-encoded.
  const m = String(urlPath || '').match(/^\/(?:v1beta\/)?models\/(.+):([A-Za-z]+)$/);
  if (!m) return null;
  let model = m[1];
  try { model = decodeURIComponent(model); } catch {}
  return { model, action: m[2] };
}

export function endpointBase(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const host = c.host === '0.0.0.0' ? '127.0.0.1' : c.host;
  return `http://${host}:${c.port}`;
}

export function ownedPrefix(cfg) {
  return `gemini-api://${endpointBase(cfg)}/models/`;
}

export function buildModelName(modelId, cfg) {
  return `${ownedPrefix(cfg)}${modelId}`;
}

const BRAND_MAP = {
  deepseek: 'DeepSeek',
  mimo: 'MiMo',
  nemotron: 'Nemotron',
  openai: 'OpenAI',
  qwen: 'Qwen',
  kimi: 'Kimi',
  mistral: 'Mistral',
  devstral: 'Devstral',
  gemini: 'Gemini',
  llama: 'Llama',
  claude: 'Claude',
  gpt: 'GPT',
  vl: 'VL',
  ocr: 'OCR',
  hy4: 'HY4',
  hy: 'HY',
};

function titleToken(tok) {
  if (!tok) return '';
  const lower = tok.toLowerCase();
  if (BRAND_MAP[lower]) return BRAND_MAP[lower];
  // version-like: v4.1, v2.6, 3.5, 1214 etc
  if (/^v?\d+(?:\.\d+)*[a-z]*$/i.test(tok)) {
    return lower.startsWith('v') ? ('V' + tok.slice(1)) : tok;
  }
  // mixed tokens like hy4, kimi2p5 should fall back to brand map or title-case
  if (/^[a-z]+\d+[a-z0-9.]*$/i.test(tok) && BRAND_MAP[lower]) return BRAND_MAP[lower];
  return tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase();
}

const DISPLAY_NAME_OVERRIDES = {
  'opencode/deepseek-v4.1-flash-free': 'DeepSeek V4.1 Flash 1214',
};

export function humanizeModelId(modelId) {
  const raw = String(modelId || '').trim();
  if (DISPLAY_NAME_OVERRIDES[raw]) return DISPLAY_NAME_OVERRIDES[raw];
  const short = raw.includes('/') ? raw.split('/').slice(1).join('/') : raw;
  let tokens = short.split(/[-_\s]+/).filter(Boolean);
  tokens = tokens.filter(t => t.toLowerCase() !== 'free');
  const words = tokens.map(titleToken).filter(Boolean);
  let name = words.join(' ').replace(/\s+/g, ' ').trim();
  // normalize some common acronyms/casing
  name = name
    .replace(/\bVl\b/g, 'VL')
    .replace(/\bOcr\b/g, 'OCR')
    .replace(/\bApi\b/g, 'API')
    .replace(/\bGguf\b/g, 'GGUF')
    .replace(/\bLlm\b/g, 'LLM');
  return name || short;
}

export function labelForModel(modelId, cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const name = humanizeModelId(modelId);
  const prefix = (c.labelPrefix ?? 'Rune ').toString();
  if (prefix && name.toLowerCase().startsWith(prefix.toLowerCase())) return name;
  return `${prefix}${name}`;
}
