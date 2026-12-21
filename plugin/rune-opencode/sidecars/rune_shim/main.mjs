import { SidecarApp, Response } from 'sidecar_sdk';
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import os from 'node:os';
import { loadConfig, normalizeConfig, endpointBase } from './core.mjs';
import { startGateway } from './server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_PATH = join(process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming'), 'rune-opencode', 'sidecar.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { mkdirSync(dirname(LOG_PATH), { recursive: true }); appendFileSync(LOG_PATH, line, 'utf8'); } catch {}
  console.error('[rune-opencode-sidecar]', ...args);
}

function loadUiHtml() {
  try { return readFileSync(join(__dirname, 'ui.html'), 'utf8'); }
  catch { return '<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:20px">ui.html missing</body>'; }
}

function getBase() {
  const cfg = normalizeConfig(loadConfig());
  return endpointBase(cfg);
}

function proxyToGateway(path, opts = {}, timeoutMs = 30000) {
  const base = getBase();
  const url = new URL(path, base);
  return new Promise((resolve) => {
    const data = opts.body ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : null;
    const req = http.request(url, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.on('data', (d) => buf += d.toString('utf8'));
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(buf); } catch { parsed = { raw: buf }; }
        resolve(new Response(JSON.stringify(parsed), { status: res.statusCode || 200, contentType: 'application/json; charset=utf-8' }));
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(new Response(JSON.stringify({ offline: true, error: 'timeout' }), { status: 504, contentType: 'application/json; charset=utf-8' })); });
    req.on('error', (e) => resolve(new Response(JSON.stringify({ offline: true, error: String(e.message || e) }), { status: 503, contentType: 'application/json; charset=utf-8' })));
    if (data) req.write(data);
    req.end();
  });
}

async function isGatewayHealthy() {
  const base = getBase();
  try {
    const u = new URL('/api/health', base);
    return await new Promise((resolve) => {
      const req = http.get(u, { timeout: 1500 }, (res) => {
        let buf = ''; res.on('data', d => buf += d); res.on('end', () => resolve(res.statusCode === 200 && buf.includes('"ok":true')));
      });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  } catch { return false; }
}

const app = new SidecarApp();
app.page('/', () => new Response(loadUiHtml(), { contentType: 'text/html; charset=utf-8' }));

app.api('/api/health', () => proxyToGateway('/api/health'), 'GET');
app.api('/api/config', () => proxyToGateway('/api/config'), 'GET');
app.api('/api/config', (data) => proxyToGateway('/api/config', { method: 'PUT', body: JSON.stringify(data || {}) }), 'PUT');
app.api('/api/models', () => proxyToGateway('/api/models', {}, 60000), 'GET');
app.api('/api/sync-antigravity', (data) => proxyToGateway('/api/sync-antigravity', { method: 'POST', body: JSON.stringify(data || {}) }, 60000), 'POST');
app.api('/api/sync-antigravity/remove', (data) => proxyToGateway('/api/sync-antigravity/remove', { method: 'POST', body: JSON.stringify(data || {}) }, 30000), 'POST');

async function main() {
  log('starting', 'cwd=' + process.cwd(), 'port=' + process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  // Important: start gateway first so the sidecar UI can proxy to it immediately.
  if (await isGatewayHealthy()) {
    log('gateway already healthy on ' + getBase() + ' (reusing)');
  } else {
    log('starting gateway');
    await startGateway();
    log('gateway started');
  }

  await app.run();
  log('Antigravity sidecar UI registered');
}

main().catch((e) => {
  log('fatal', e && e.stack || String(e));
  process.exit(1);
});
