import http from 'node:http';
import { URL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, normalizeConfig, listModels, askOpenCode, geminiToPrompt, makeGeminiResponse, makeGeminiError, parseModelAction, endpointBase, labelForModel } from './core.mjs';
import { syncAntigravity, removeAntigravitySync, antigravityPaths, detectAgyByom, getSyncStatus } from './antigravity-sync.mjs';
import { handleCloudCodeProxy, isCloudCodePath, isAICodePath } from './cloudcode-proxy.mjs';

const startedAt = Date.now();
let cfg = loadConfig();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_PATH = path.join(__dirname, 'ui.html');

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function readUiHtml() {
  try { return fs.readFileSync(UI_PATH, 'utf8'); }
  catch { return '<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:20px">ui.html missing</body>'; }
}

function sendGeminiError(res, code, message, status) {
  json(res, code, makeGeminiError(code, message, status));
}

async function handleGeminiGenerate(req, res, model, action) {
  let body;
  try { body = await readBody(req); } catch (e) { return sendGeminiError(res, 400, 'Invalid JSON body: ' + e.message); }
  const c = normalizeConfig(cfg);
  const enabled = Array.isArray(c.enabledModels) ? c.enabledModels : null;
  if (enabled && enabled.length && !enabled.includes(model)) {
    return sendGeminiError(res, 404, `Model not enabled in rune-opencode plugin: ${model}`);
  }
  const prompt = geminiToPrompt(body, c);
  const result = await askOpenCode({ prompt, model, dir: c.defaultDir, timeoutMs: c.timeoutMs, conversationKey: body.sessionId || body.session_id || null, cfg: c });
  if (!result.ok && !result.text) {
    const msg = result.spawnError || result.stderrTail || result.stdoutTail || `opencode run failed (exit ${result.exitCode})`;
    return sendGeminiError(res, 502, msg, 'UNAVAILABLE');
  }
  const out = makeGeminiResponse(result.text || '(empty response)', model);

  if (action === 'streamGenerateContent') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`data: ${JSON.stringify(out)}\n\n`);
    res.end();
    return;
  }
  return json(res, 200, out);
}

export async function handleApi(method, pathname, req) {
  // UI
  if (method === 'GET' && (pathname === '/' || pathname === '/ui')) {
    return { status: 200, contentType: 'text/html; charset=utf-8', body: readUiHtml() };
  }

  // Plugin API
  if (method === 'GET' && pathname === '/api/health') {
    return { status: 200, json: { ok: true, name: 'rune-opencode-gateway', uptimeSec: Math.floor((Date.now()-startedAt)/1000), endpointBase: endpointBase(cfg), antigravityPaths: antigravityPaths(), agyByom: detectAgyByom(), configPath: process.env.APPDATA + '\\rune-opencode\\config.json', syncStatus: getSyncStatus(cfg) } };
  }
  if (method === 'GET' && pathname === '/api/config') {
    return { status: 200, json: { config: normalizeConfig(cfg), syncStatus: getSyncStatus(cfg) } };
  }
  if (method === 'PUT' && pathname === '/api/config') {
    const body = await readBody(req);
    cfg = saveConfig({ ...cfg, ...body });
    return { status: 200, json: { ok: true, config: cfg, syncStatus: getSyncStatus(cfg) } };
  }
  if (method === 'GET' && pathname === '/api/models') {
    const models = await listModels(cfg);
    const c = normalizeConfig(cfg);
    const out = models.ids.map(id => ({ id, label: labelForModel(id, c), enabled: !Array.isArray(c.enabledModels) || c.enabledModels.includes(id) }));
    if (!Array.isArray(c.enabledModels)) { cfg = saveConfig({ ...c, enabledModels: models.ids }); }
    return { status: 200, json: { source: models.source, models: out, endpointBase: endpointBase(cfg), syncStatus: getSyncStatus(cfg) } };
  }
  if (method === 'POST' && pathname === '/api/sync-antigravity') {
    const body = await readBody(req).catch(()=>({}));
    if (body && typeof body === 'object' && Object.keys(body).length) cfg = saveConfig({ ...cfg, ...body });
    const r = syncAntigravity(cfg);
    return { status: r.ok ? 200 : 500, json: r };
  }
  if (method === 'POST' && pathname === '/api/sync-antigravity/remove') {
    const r = removeAntigravitySync(cfg);
    return { status: r.ok ? 200 : 500, json: r };
  }
  // Gemini model list
  if (method === 'GET' && (pathname === '/v1beta/models' || pathname === '/models')) {
    const models = await listModels(cfg);
    const enabled = Array.isArray(cfg.enabledModels) ? new Set(cfg.enabledModels) : null;
    const items = models.ids.filter(id => !enabled || enabled.has(id)).map(id => ({
      name: `models/${id}`, displayName: labelForModel(id, cfg), supportedGenerationMethods: ['generateContent','streamGenerateContent']
    }));
    return { status: 200, json: { models: items } };
  }
  return null;
}

function isGeminiModelActionPath(pathname) {
  // our own gemini endpoint style: /v1beta/models/<model>:generateContent
  // (must NOT intercept /v1beta1/* AICode paths)
  return /^\/(?:v1beta\/)?models\/.+:(generateContent|streamGenerateContent)$/.test(pathname);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const method = (req.method || 'GET').toUpperCase();
  const pathname = u.pathname || '/';
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
    return res.end();
  }

  try {
    // CloudCode/AICode passthrough (+ catalog injection) so we can be jetski.cloudCodeUrl
    // IMPORTANT: do NOT intercept our own Gemini generate endpoints.
    if (!isGeminiModelActionPath(pathname) && (isCloudCodePath(pathname) || isAICodePath(pathname))) {
      return await handleCloudCodeProxy(req, res, normalizeConfig(cfg));
    }

    const parsed = parseModelAction(pathname);
    if (parsed && method === 'POST' && (parsed.action === 'generateContent' || parsed.action === 'streamGenerateContent')) {
      return await handleGeminiGenerate(req, res, parsed.model, parsed.action);
    }

    const handled = await handleApi(method, pathname, req);
    if (handled) {
      if (handled.json !== undefined) return json(res, handled.status || 200, handled.json);
      res.writeHead(handled.status || 200, { 'Content-Type': handled.contentType || 'text/plain; charset=utf-8', ...(handled.headers || {}) });
      return res.end(handled.body ?? '');
    }

    return json(res, 404, { error: { code: 404, message: `Not found: ${method} ${pathname}`, status: 'NOT_FOUND' } });
  } catch (e) {
    console.error('[rune-opencode] handler error', e && e.stack || e);
    return json(res, 500, { error: { code: 500, message: String(e && e.message || e), status: 'INTERNAL' } });
  }
});

export function startGateway() {
  const c0 = normalizeConfig(cfg);
  return new Promise((resolve) => {
    server.listen(c0.port, c0.host, () => {
      console.error(`[rune-opencode] gateway listening on http://${c0.host}:${c0.port}`);
      console.error(`[rune-opencode] ui: http://${c0.host === '0.0.0.0' ? '127.0.0.1' : c0.host}:${c0.port}/`);
      console.error(`[rune-opencode] opencodeBin=${c0.opencodeBin}`);
      resolve(server);
    });
  });
}

// standalone
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  startGateway().catch((e) => { console.error(e); process.exit(1); });
}
