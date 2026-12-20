#!/usr/bin/env node
/**
 * OpenCode MCP Bridge for Antigravity
 * Exposes local OpenCode CLI (opencode run / models / session) as MCP stdio tools.
 *
 * Env:
 *   OPENCODE_BIN           - path to opencode executable (default: "opencode")
 *   OPENCODE_DEFAULT_DIR   - default working directory for runs
 *   OPENCODE_DEFAULT_MODEL - default model (provider/model)
 *   OPENCODE_DEFAULT_AGENT - default agent
 */

const readline = require('readline');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const DEFAULT_DIR = process.env.OPENCODE_DEFAULT_DIR || process.cwd();
const DEFAULT_MODEL = process.env.OPENCODE_DEFAULT_MODEL || '';
const DEFAULT_AGENT = process.env.OPENCODE_DEFAULT_AGENT || '';
const MAX_CAPTURE = 1024 * 1024; // 1MB capture per stream

const TOOLS = [
  {
    name: 'ask_opencode',
    description: 'Run a prompt through the local OpenCode CLI and return the result. Uses the local OpenCode config/provider/model. Returns response text and session id (when detected) so you can continue the same conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The prompt/message to send to OpenCode.' },
        dir: { type: 'string', description: 'Working directory / project path. Defaults to OPENCODE_DEFAULT_DIR.' },
        model: { type: 'string', description: 'Model as provider/model. Defaults to OPENCODE_DEFAULT_MODEL or OpenCode config.' },
        agent: { type: 'string', description: 'Agent name. Optional.' },
        session: { type: 'string', description: 'Existing OpenCode session id to continue.' },
        continue_last: { type: 'boolean', description: 'Continue the last OpenCode session (ignored when session is provided).' },
        attach: { type: 'string', description: 'Attach to a running opencode server URL, e.g. http://127.0.0.1:4096.' },
        variant: { type: 'string', description: 'Model variant (provider-specific reasoning effort).' },
        pure: { type: 'boolean', description: 'Run with --pure (skip external plugins/MCP boot). Default false (Rune CLI does not support --pure). Set true only for opencode builds that support it.' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds. Default 180000.' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'opencode_models',
    description: 'List available OpenCode models (local OpenCode CLI).',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Optional provider filter.' },
        dir: { type: 'string', description: 'Working directory. Defaults to OPENCODE_DEFAULT_DIR.' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds. Default 60000.' }
      }
    }
  },
  {
    name: 'opencode_session_list',
    description: 'List OpenCode sessions (local OpenCode CLI).',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Working directory. Defaults to OPENCODE_DEFAULT_DIR.' },
        limit: { type: 'number', description: 'Max sessions to show (if supported).' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds. Default 60000.' }
      }
    }
  }
];

function appendLimited(buf, chunk, max) {
  if (buf.length >= max) return buf;
  const remaining = max - buf.length;
  const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return buf + s.slice(0, remaining);
}

function runCommand(bin, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 300000);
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
    child.on('close', (code, signal) => {
      finish({ code: code ?? null, signal: signal ?? null });
    });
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
  // Prefer the FIRST real answer (earliest text-bearing assistant message),
  // because opencode --format json may continue with compaction/summary steps.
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
    // skip explicit compaction continue sentinel
    if (synthetic && ev.part?.metadata?.compaction_continue) continue;
    if (text.trim() === 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.') continue;

    const key = msgId || `__nomsg__${order.length}`;
    if (!byMessage.has(key)) { byMessage.set(key, { text: '', synthetic }); order.push(key); }
    const entry = byMessage.get(key);
    entry.text += text;
    entry.synthetic = entry.synthetic && synthetic;
  }

  // pick first non-synthetic message with text
  for (const key of order) {
    const entry = byMessage.get(key);
    if (!entry.synthetic && entry.text.trim()) return entry.text.trim();
  }
  // fallback: any text
  for (const key of order) {
    const entry = byMessage.get(key);
    if (entry.text.trim()) return entry.text.trim();
  }

  // fallback: strip json lines and return remaining text; else raw
  const nonJson = rawStdout.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return t && !(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'));
  }).join('\n').trim();
  return nonJson || rawStdout.trim();
}

function tail(text, max = 4000) {
  if (!text) return '';
  return text.length > max ? text.slice(text.length - max) : text;
}

async function askOpenCode(args) {
  const prompt = String(args.prompt || '').trim();
  if (!prompt) throw new Error('prompt is required');

  const dir = String(args.dir || DEFAULT_DIR);
  const model = String(args.model || DEFAULT_MODEL || '').trim();
  const agent = String(args.agent || DEFAULT_AGENT || '').trim();
  const session = String(args.session || '').trim();
  const attach = String(args.attach || '').trim();
  const variant = String(args.variant || '').trim();
  const continueLast = !!args.continue_last;
  const pure = args.pure === undefined ? false : !!args.pure;
  const timeoutMs = Number(args.timeout_ms || 180000);

  const buildArgs = (usePure) => {
    const cmdArgs = ['run', '--format', 'json'];
    if (usePure) cmdArgs.push('--pure');
    if (model) cmdArgs.push('--model', model);
    if (agent) cmdArgs.push('--agent', agent);
    if (session) cmdArgs.push('--session', session);
    else if (continueLast) cmdArgs.push('--continue');
    if (attach) cmdArgs.push('--attach', attach);
    if (variant) cmdArgs.push('--variant', variant);
    // Rune CLI doesn't support --dir; rely on cwd instead.
    cmdArgs.push('--', prompt);
    return cmdArgs;
  };

  const runOnce = async (usePure) => {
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
          // ignore synthetic compaction continue marker
          if (!(ev.part.synthetic && ev.part.metadata?.compaction_continue)) sawText = true;
        }
        if (ev && ev.type === 'step_finish' && ev.part && ev.part.reason === 'stop') sawStop = true;
        // If opencode continues into compaction/next step after answering, exit early.
        if (sawText && sawStop && ev && ev.type === 'step_start') forceExit = true;
        if (sawText && sawStop && ev && ev.type === 'text' && ev.part?.synthetic && ev.part?.metadata?.compaction_continue) forceExit = true;
      }
    };

    const cmdArgs = buildArgs(usePure);
    const result = await runCommand(OPENCODE_BIN, cmdArgs, {
      cwd: dir,
      timeoutMs,
      onStdoutChunk,
      idleExitMs: 2000,
      idleExitCondition: () => (sawText && sawStop && (Date.now() - lastEventAt) >= 1500) || forceExit,
    });
    return { result, cmdArgs };
  };

  let { result, cmdArgs } = await runOnce(pure);
  const combinedErr = `${result.stderr || ''}\n${result.stdout || ''}`;
  if (pure && result.code !== 0 && /unrecognized flag|unknown option|unknown flag/i.test(combinedErr) && /--pure/.test(combinedErr)) {
    ({ result, cmdArgs } = await runOnce(false));
  }
  const events = tryParseJsonLines(result.stdout);
  const sessionId = pickSessionId(events);
  const text = extractText(events, result.stdout);

  return {
    ok: (result.code === 0 || result.early_exit) && !result.timedOut && !result.spawnError,
    exit_code: result.code,
    signal: result.signal,
    timed_out: result.timedOut,
    early_exit: !!result.early_exit,
    session_id: sessionId,
    model: model || null,
    agent: agent || null,
    dir,
    text,
    stderr_tail: tail(result.stderr),
    stdout_tail: events.length ? '' : tail(result.stdout),
    spawn_error: result.spawnError ? String(result.spawnError.message || result.spawnError) : null,
    command: [OPENCODE_BIN, ...cmdArgs]
  };
}

async function listModels(args) {
  const dir = String(args?.dir || DEFAULT_DIR);
  const provider = String(args?.provider || '').trim();
  const timeoutMs = Number(args?.timeout_ms || 60000);
  const cmdArgs = ['models'];
  if (provider) cmdArgs.push(provider);
  const result = await runCommand(OPENCODE_BIN, cmdArgs, { cwd: dir, timeoutMs });
  const out = (result.stdout || '').trim();
  return {
    ok: result.code === 0 && !result.timedOut && !result.spawnError,
    exit_code: result.code,
    timed_out: result.timedOut,
    dir,
    models_text: tail(out, 12000),
    stderr_tail: tail(result.stderr),
    spawn_error: result.spawnError ? String(result.spawnError.message || result.spawnError) : null
  };
}

async function listSessions(args) {
  const dir = String(args?.dir || DEFAULT_DIR);
  const limit = args?.limit;
  const timeoutMs = Number(args?.timeout_ms || 60000);
  const cmdArgs = ['session', 'list'];
  if (limit !== undefined && limit !== null && String(limit).trim() !== '') {
    cmdArgs.push('--limit', String(limit));
  }
  const result = await runCommand(OPENCODE_BIN, cmdArgs, { cwd: dir, timeoutMs });
  const out = (result.stdout || '').trim();
  return {
    ok: result.code === 0 && !result.timedOut && !result.spawnError,
    exit_code: result.code,
    timed_out: result.timedOut,
    dir,
    sessions_text: tail(out, 12000),
    stderr_tail: tail(result.stderr),
    spawn_error: result.spawnError ? String(result.spawnError.message || result.spawnError) : null
  };
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

let pending = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && pending === 0) process.exit(0);
}

function sendResponse(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialize') {
    return sendResponse(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'opencode-bridge', version: '0.1.0' }
    });
  }
  if (method === 'notifications/initialized') return;
  if (method === 'tools/list') return sendResponse(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    pending++;
    try {
      let payload;
      if (name === 'ask_opencode') payload = await askOpenCode(args || {});
      else if (name === 'opencode_models') payload = await listModels(args || {});
      else if (name === 'opencode_session_list') payload = await listSessions(args || {});
      else throw new Error(`Unknown tool: ${name}`);

      sendResponse(id, { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
    } catch (err) {
      sendResponse(id, { isError: true, content: [{ type: 'text', text: `Error calling ${name}: ${err.message}` }] });
    } finally {
      pending--;
      maybeExit();
    }
    return;
  }
  if (id !== undefined) sendError(id, -32601, `Method not found: ${method}`);
});

rl.on('close', () => { stdinClosed = true; maybeExit(); });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));