import https from 'node:https';
import http from 'node:http';
import { URL } from 'node:url';
import zlib from 'node:zlib';
import { labelForModel, normalizeConfig } from './core.mjs';

const DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const PROD  = 'https://cloudcode-pa.googleapis.com';

function upstreams() { return [DAILY, PROD]; }

export function isCloudCodePath(pathname) {
  return pathname.startsWith('/v1internal:') || pathname.startsWith('/v1internal/');
}
export function isAICodePath(pathname) {
  // Match BYOM's isAICodePath: /v1alpha:, /v1alpha/, /v1beta:, /v1main:, /v1main/
  // IMPORTANT: do NOT match /v1beta/ (slash) because that would catch our own /v1beta/models/* endpoints.
  return pathname.startsWith('/v1alpha:') || pathname.startsWith('/v1alpha/') ||
         pathname.startsWith('/v1beta1:') || pathname.startsWith('/v1beta1/') ||
         pathname.startsWith('/v1main:') || pathname.startsWith('/v1main/') ||
         pathname.startsWith('/v1beta:');
}

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function copyReqHeaders(src, { preserveEncoding = true } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(src || {})) {
    const lk = k.toLowerCase();
    if (['host','connection','content-length','transfer-encoding','keep-alive','proxy-connection','upgrade','te'].includes(lk)) continue;
    if (!preserveEncoding && lk === 'accept-encoding') continue;
    out[k] = v;
  }
  return out;
}

function fetchUpstream(targetUrl, { method, headers, body, timeoutMs = 600000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const lib = u.protocol === 'https:' ? https : http;
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { ...headers, host: u.host },
      timeout: timeoutMs,
    };
    const req = lib.request(opts, (res) => resolve(res));
    req.on('timeout', () => { req.destroy(new Error('upstream timeout')); });
    req.on('error', reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

function decodeBody(buf, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
  } catch { }
  return buf;
}

async function proxyWithFallback(req, body, { preserveEncoding = true } = {}) {
  let lastErr = null;
  let lastRes = null;
  const bases = upstreams();
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i];
    const target = base + (req.url || '/');
    try {
      const res = await fetchUpstream(target, { method: req.method || 'GET', headers: copyReqHeaders(req.headers, { preserveEncoding }), body, timeoutMs: 600000 });
      const shouldRetry = i < bases.length - 1 && ([401,403,404,429].includes(res.statusCode) || res.statusCode >= 500);
      if (shouldRetry) { lastRes = res; continue; }
      return res;
    } catch (e) { lastErr = e; }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error('all upstreams failed');
}

function sendBuf(res, status, headers, body) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (['content-encoding','transfer-encoding','content-length','connection','keep-alive'].includes(lk)) continue;
    h[k] = v;
  }
  h['content-length'] = Buffer.byteLength(body);
  res.writeHead(status, h);
  res.end(body);
}

function pickEnabledModels(cfg) {
  const c = cfg || {};
  return Array.isArray(c.enabledModels) ? c.enabledModels.filter(Boolean) : [];
}

const ICON_URIS = {
  deepseek: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cGF0aCBkPSJNMjMuNzQ4IDQuNDgyYy0uMjU0LS4xMjQtLjM2NC4xMTMtLjUxMi4yMzQtLjA1MS4wMzktLjA5NC4wOS0uMTM3LjEzNi0uMzcyLjM5Ny0uODA2LjY1Ny0xLjM3My42MjYtLjgyOS0uMDQ2LTEuNTM3LjIxNC0yLjE2My44NDgtLjEzMy0uNzgyLS41NzUtMS4yNDgtMS4yNDctMS41NDgtLjM1Mi0uMTU2LS43MDgtLjMxMS0uOTU1LS42NS0uMTcyLS4yNDEtLjIxOS0uNTEtLjMwNS0uNzc0LS4wNTUtLjE2LS4xMS0uMzIzLS4yOTMtLjM1LS4yLS4wMzEtLjI3OC4xMzYtLjM1Ni4yNzYtLjMxMy41NzItLjQzNCAxLjIwMi0uNDIyIDEuODQuMDI3IDEuNDM2LjYzMyAyLjU4IDEuODM4IDMuMzkzLjEzNy4wOTMuMTcyLjE4Ny4xMjkuMzIzLS4wODIuMjgtLjE4LjU1Mi0uMjY2LjgzMy0uMDU1LjE3OS0uMTM3LjIxNy0uMzI5LjE0YTUuNTI2IDUuNTI2IDAgMDEtMS43MzYtMS4xOGMtLjg1Ny0uODI4LTEuNjMxLTEuNzQyLTIuNTk3LTIuNDU4YTExLjM2NSAxMS4zNjUgMCAwMC0uNjg5LS40NzFjLS45ODUtLjk1Ny4xMy0xLjc0My4zODgtMS44MzYuMjctLjA5OC4wOTMtLjQzMi0uNzc5LS40MjgtLjg3Mi4wMDQtMS42Ny4yOTUtMi42ODcuNjg0YTMuMDU1IDMuMDU1IDAgMDEtLjQ2NS4xMzcgOS41OTcgOS41OTcgMCAwMC0yLjg4My0uMTAyYy0xLjg4NS4yMS0zLjM5IDEuMTAyLTQuNDk3IDIuNjIzQy4wODIgOC42MDYtLjIzMSAxMC42ODQuMTUyIDEyLjg1Yy40MDMgMi4yODQgMS41NjkgNC4xNzUgMy4zNiA1LjY1MyAxLjg1OCAxLjUzMyAzLjk5NyAyLjI4NCA2LjQzOCAyLjE0IDEuNDgyLS4wODUgMy4xMzMtLjI4NCA0Ljk5NC0xLjg2LjQ3LjIzNC45NjIuMzI3IDEuNzguMzk3LjYzLjA1OSAxLjIzNi0uMDMgMS43MDUtLjEyOC43MzUtLjE1Ni42ODQtLjgzNy40MTktLjk2MS0yLjE1NS0xLjAwNC0xLjY4Mi0uNTk1LTIuMTEzLS45MjYgMS4wOTYtMS4yOTYgMi43NDYtMi42NDIgMy4zOTItNy4wMDMuMDUtLjM0Ny4wMDctLjU2NSAwLS44NDUtLjAwNC0uMTcuMDM1LS4yMzcuMjMtLjI1NmE0LjE3MyA0LjE3MyAwIDAwMS41NDUtLjQ3NWMxLjM5Ni0uNzYzIDEuOTYtMi4wMTUgMi4wOTMtMy41MTcuMDItLjIzLS4wMDQtLjQ2Ny0uMjQ3LS41ODh6TTExLjU4MSAxOGMtMi4wODktMS42NDItMy4xMDItMi4xODMtMy41Mi0yLjE2LS4zOTIuMDI0LS4zMjEuNDcxLS4yMzUuNzYzLjA5LjI4OC4yMDcuNDg2LjM3MS43MzkuMTE0LjE2Ny4xOTIuNDE2LS4xMTMuNjAzLS42NzMuNDE2LTEuODQyLS4xNC0xLjg5Ny0uMTY3LTEuMzYxLS44MDItMi41LTEuODYtMy4zMDEtMy4zMDctLjc3NC0xLjM5My0xLjIyNC0yLjg4Ny0xLjI5OC00LjQ4Mi0uMDItLjM4Ni4wOTMtLjUyMi40NzctLjU5MmE0LjY5NiA0LjY5NiAwIDAxMS41MjktLjAzOWMyLjEzMi4zMTIgMy45NDYgMS4yNjUgNS40NjggMi43NzQuODY4Ljg2IDEuNTI1IDEuODg3IDIuMjAyIDIuODkxLjcyIDEuMDY2IDEuNDk0IDIuMDgyIDIuNDggMi45MTQuMzQ4LjI5Mi42MjUuNTE0Ljg5MS42NzctLjgwMi4wOS0yLjE0LjExLTMuMDU0LS42MTR6bTEtNi40NGEuMzA2LjMwNiAwIDAxLjQxNS0uMjg3LjMwMi4zMDIgMCAwMS4yLjI4OC4zMDYuMzA2IDAgMDEtLjMxLjMwNy4zMDMuMzAzIDAgMDEtLjMwNC0uMzA4em0zLjExIDEuNTk2Yy0uMi4wODEtLjM5OS4xNTEtLjU5LjE2YTEuMjQ1IDEuMjQ1IDAgMDEtLjc5OC0uMjU0Yy0uMjc0LS4yMy0uNDctLjM1OC0uNTUyLS43NThhMS43MyAxLjczIDAgMDEuMDE2LS41ODhjLjA3LS4zMjctLjAwOC0uNTM3LS4yMzktLjcyNy0uMTg3LS4xNTYtLjQyNi0uMTk5LS42ODgtLjE5OWEuNTU5LjU1OSAwIDAxLS4yNTQtLjA3OGMtLjExLS4wNTQtLjItLjE5LS4xMTQtLjM1OC4wMjgtLjA1NC4xNi0uMTg2LjE5Mi0uMjEuMzU2LS4yMDIuNzY3LS4xMzYgMS4xNDYuMDE2LjM1Mi4xNDQuNjE4LjQwOCAxLjAwMS43ODIuMzkxLjQ1MS40NjIuNTc2LjY4NS45MTQuMTc2LjI2NS4zMzYuNTM3LjQ0NS44NDguMDY3LjE5NS0uMDE5LjM1NC0uMjUuNDUyeiIgZmlsbD0iIzRENkJGRSI+PC9wYXRoPjwvc3ZnPg==',
  nvidia: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cGF0aCBkPSJNMTAuMjEyIDguOTc2VjcuNjJjLjEyNy0uMDEuMjU2LS4wMTcuMzg4LS4wMjEgMy41OTYtLjExNyA1Ljk1NyAzLjE4NCA1Ljk1NyAzLjE4NHMtMi41NDggMy42NDctNS4yODIgMy42NDdhMy4yMjcgMy4yMjcgMCAwMS0xLjA2My0uMTc1di00LjEwOWMxLjQuMTc0IDEuNjgxLjgxMiAyLjUyMyAyLjI1OGwxLjg3My0xLjYyN2E0LjkwNSA0LjkwNSAwIDAwLTMuNjctMS44NDYgNi41OTQgNi41OTQgMCAwMC0uNzI5LjA0NG0wLTQuNDc2djIuMDI1Yy4xMy0uMDEuMjU5LS4wMTkuMzg4LS4wMjQgNS4wMDItLjE3NCA4LjI2MSA0LjIyNiA4LjI2MSA0LjIyNnMtMy43NDMgNC42OS03LjY0MyA0LjY5Yy0uMzM4IDAtLjY3NS0uMDMxLTEuMDA3LS4wOTJ2MS4yNWMuMjc4LjAzOC41NTguMDU3LjgzOC4wNTcgMy42MjkgMCA2LjI1My0xLjkxIDguNzk0LTQuMTY5LjQyMS4zNDcgMi4xNDYgMS4xOTMgMi41MDEgMS41NjQtMi40MTYgMi4wODMtOC4wNDggMy43NjMtMTEuMjQgMy43NjMtLjMwOCAwLS42MDMtLjAyLS44OTQtLjA0OFYxOS41SDI0di0xNUgxMC4yMXptMCA5Ljc1NnYxLjA2OGMtMy4zNTYtLjYxNi00LjI4Ny00LjIxLTQuMjg3LTQuMjFhNy4xNzMgNy4xNzMgMCAwMTQuMjg3LTIuMTM4djEuMTcyaC0uMDA1YTMuMTgyIDMuMTgyIDAgMDAtMi41MDIgMS4xNzhzLjYxNSAyLjI3NiAyLjUwNyAyLjkzMW0tNS45NjEtMy4zYzEuNDM2LTEuOTM1IDMuNjA0LTMuMTQ4IDUuOTYxLTMuMzM2VjYuNTIzQzUuODEgNi44ODcgMiAxMC43MjMgMiAxMC43MjNzMi4xNTggNi40MjcgOC4yMSA3LjAxNXYtMS4xNjZDNS43NyAxNiA0LjI1IDEwLjk1OCA0LjI1IDEwLjk1OGgtLjAwMnoiIGZpbGw9IiM3NEI3MUIiIGZpbGwtcnVsZT0ibm9uemVybyI+PC9wYXRoPjwvc3ZnPg==',
  mistral: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cGF0aCBkPSJNMy40MjggMy40aDMuNDI5djMuNDI4SDMuNDI4VjMuNHptMTMuNzE0IDBoMy40M3YzLjQyOGgtMy40M1YzLjR6IiBmaWxsPSJnb2xkIj48L3BhdGg+PHBhdGggZD0iTTMuNDI4IDYuODI4aDYuODU3djMuNDI5SDMuNDI5VjYuODI4em0xMC4yODYgMGg2Ljg1N3YzLjQyOWgtNi44NTdWNi44Mjh6IiBmaWxsPSIjRkZBRjAwIj48L3BhdGg+PHBhdGggZD0iTTMuNDI4IDEwLjI1OGgxNy4xNDR2My40MjhIMy40Mjh2LTMuNDI4eiIgZmlsbD0iI0ZGODIwNSI+PC9wYXRoPjxwYXRoIGQ9Ik0zLjQyOCAxMy42ODZoMy40Mjl2My40MjhIMy40Mjh2LTMuNDI4em02Ljg1OCAwaDMuNDI5djMuNDI4aC0zLjQyOXYtMy40Mjh6bTYuODU2IDBoMy40M3YzLjQyOGgtMy40M3YtMy40Mjh6IiBmaWxsPSIjRkE1MDBGIj48L3BhdGg+PHBhdGggZD0iTTAgMTcuMTE0aDEwLjI4NnYzLjQyOUgwdi0zLjQyOXptMTMuNzE0IDBIMjR2My40MjlIMTMuNzE0di0zLjQyOXoiIGZpbGw9IiNFMTA1MDAiPjwvcGF0aD48L3N2Zz4=',
  kimi: 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cGF0aCBkPSJNMjEuODQ2IDBhMS45MjMgMS45MjMgMCAxMTAgMy44NDZIMjAuMTVhLjIyNi4yMjYgMCAwMS0uMjI3LS4yMjZWMS45MjNDMTkuOTIzLjg2MSAyMC43ODQgMCAyMS44NDYgMHoiIGZpbGw9IiMxNzgzRkYiPjwvcGF0aD48cGF0aCBkPSJNMTEuMDY1IDExLjE5OWw3LjI1Ny03LjJjLjEzNy0uMTM2LjA2LS40MS0uMTE2LS40MUgxNC4zYS4xNjQuMTY0IDAgMDAtLjExNy4wNTFsLTcuODIgNy43NTZjLS4xMjIuMTItLjMwMi4wMTMtLjMwMi0uMTc5VjMuODJjMC0uMTI3LS4wODMtLjIzLS4xODUtLjIzSDMuMTg2Yy0uMTAzIDAtLjE4Ni4xMDMtLjE4Ni4yM1YxOS43N2MwIC4xMjguMDgzLjIzLjE4Ni4yM2gyLjY5Yy4xMDMgMCAuMTg2LS4xMDIuMTg2LS4yM3YtMy4yNWMwLS4wNjkuMDI1LS4xMzUuMDY5LS4xNzhsMi40MjQtMi40MDZhLjE1OC4xNTggMCAwMS4yMDUtLjAyM2w2LjQ4NCA0Ljc3MmE3LjY3NyA3LjY3NyAwIDAwMy40NTMgMS4yODNjLjEwOC4wMTIuMi0uMDk1LjItLjIzdi0zLjA2YzAtLjExNy0uMDctLjIxMi0uMTY0LS4yMjdhNS4wMjggNS4wMjggMCAwMS0yLjAyNy0uODA3bC01LjYxMy00LjA2NGMtLjExNy0uMDc4LS4xMzItLjI3OS0uMDI4LS4zODF6IiBmaWxsPSIjRkZGRkZGIj48L3BhdGg+PC9zdmc+',
  rune: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0Ij48cGF0aCBmaWxsPSJub25lIiBzdHJva2U9IiNBNzhCRkEiIHN0cm9rZS13aWR0aD0iMS45IiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBkPSJNMTIgMi44TDIwIDcuNHY5LjJsLTggNC42LTgtNC42VjcuNEwxMiAyLjh6Ii8+PHBhdGggZmlsbD0ibm9uZSIgc3Ryb2tlPSIjQTc4QkZBIiBzdHJva2Utd2lkdGg9IjEuNyIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIgZD0iTTQgNy40TDEyIDEybDgtNC42TTEyIDEydjkuMiIvPjwvc3ZnPg=='
};

function iconForModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('deepseek')) return ICON_URIS.deepseek;
  if (id.includes('nemotron') || id.includes('nvidia')) return ICON_URIS.nvidia;
  if (id.includes('mistral') || id.includes('devstral') || id.includes('mixtral')) return ICON_URIS.mistral;
  if (id.includes('kimi') || id.includes('moonshot')) return ICON_URIS.kimi;
  return ICON_URIS.rune;
}

function buildCatalogEntry(slot, modelId, displayName) {
  const modelUrl = `gemini-api://${modelId}`;
  return {
    model: slot,
    displayName,
    modelUrl,
    maxTokens: 327680,
    maxOutputTokens: 65536,
    recommended: true,
    supportsThinking: false,
    supportsThoughtCirculation: false,
    supportsImages: false,
    supportsVideo: false,
    supportsPdf: false,
    supportedMimeTypes: { "text/plain": true, "image/png": true, "image/jpeg": true, "image/webp": true },
    apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
    modelProvider: "MODEL_PROVIDER_GOOGLE",
    toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
    quotaInfo: { remainingFraction: 1.0 },
    iconDetails: { uri: iconForModel(modelId) },
  };
}

function collectUsedSlots(modelsMap) {
  const used = new Set();
  for (const v of Object.values(modelsMap || {})) {
    if (v && typeof v === 'object' && typeof v.model === 'string') used.add(v.model);
  }
  return used;
}
function allocSlot(used, startN) {
  let candidate = startN;
  while (used.has(`MODEL_PLACEHOLDER_M${candidate}`)) candidate++;
  const slot = `MODEL_PLACEHOLDER_M${candidate}`;
  used.add(slot);
  return slot;
}

function injectIntoCatalog(doc, enabledModels) {
  if (!doc || typeof doc !== 'object') return { injected: 0, reason: 'no-doc' };
  const modelsMap = (doc.models && typeof doc.models === 'object' && !Array.isArray(doc.models)) ? doc.models : null;
  if (!modelsMap) return { injected: 0, reason: 'no-models-map' };

  const usedSlots = collectUsedSlots(modelsMap);
  const addedKeys = [];
  let n = 950;
  for (const id of (enabledModels || [])) {
    const safeId = String(id);
    const key = `byom/rune/${safeId.replace(/[^a-zA-Z0-9._/-]/g, '-').toLowerCase()}`;
    if (modelsMap[key]) continue;
    const slot = allocSlot(usedSlots, n++);
    const label = labelForModel(safeId);
    modelsMap[key] = buildCatalogEntry(slot, safeId, label);
    addedKeys.push(key);
  }

  if (addedKeys.length > 0) {
    let sorts = Array.isArray(doc.agentModelSorts) ? doc.agentModelSorts : null;
    if (!sorts) { sorts = []; doc.agentModelSorts = sorts; }
    let target = null;
    for (const s of sorts) {
      if (s && typeof s === 'object' && String(s.displayName || '').toLowerCase() === 'recommended') { target = s; break; }
    }
    if (!target) {
      target = { displayName: 'Recommended', groups: [{ displayName: 'Models', modelIds: [] }] };
      sorts.unshift(target);
    }
    if (!Array.isArray(target.groups) || target.groups.length === 0) target.groups = [{ displayName: 'Models', modelIds: [] }];
    const g0 = target.groups[0];
    if (!Array.isArray(g0.modelIds)) g0.modelIds = [];
    const seen = new Set(g0.modelIds.map(String));
    for (const k of addedKeys) { if (!seen.has(k)) { g0.modelIds.push(k); seen.add(k); } }
  }

  return { injected: addedKeys.length, keys: addedKeys };
}

function pipeResponse(upstreamRes, res) {
  const headers = {};
  for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
    const lk = k.toLowerCase();
    if (['connection','keep-alive','transfer-encoding'].includes(lk)) continue;
    headers[k] = v;
  }
  res.writeHead(upstreamRes.statusCode || 502, headers);
  upstreamRes.pipe(res);
  upstreamRes.on('error', () => { try { res.end(); } catch {} });
}

export async function handleCloudCodeProxy(req, res, cfg) {
  const pathname = (() => { try { return new URL(req.url || '/', 'http://x').pathname; } catch { return req.url || '/'; } })();
  const isFetchModels = req.method === 'POST' && /\/v1internal:fetchAvailableModels/i.test(pathname);

  const body = await readBodyBuffer(req);

  if (isFetchModels) {
    let upstream;
    try {
      upstream = await proxyWithFallback(req, body, { preserveEncoding: false });
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream error: ' + (e && e.message || e) } }));
      return true;
    }
    try {
      const chunks = [];
      for await (const c of upstream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks);
      if ((upstream.statusCode || 0) !== 200) {
        sendBuf(res, upstream.statusCode || 502, upstream.headers, raw);
        return true;
      }
      const decoded = decodeBody(raw, upstream.headers['content-encoding']);
      const text = decoded.toString('utf8');
      const doc = JSON.parse(text);
      const r = injectIntoCatalog(doc, pickEnabledModels(cfg));
      const out = Buffer.from(JSON.stringify(doc), 'utf8');
      const headers = { ...upstream.headers, 'content-type': 'application/json; charset=utf-8' };
      headers['x-rune-opencode-injected'] = String(r.injected || 0);
      sendBuf(res, upstream.statusCode, headers, out);
      console.error('[rune-opencode] fetchAvailableModels injected=', r.injected, 'reason=', r.reason || '', 'keys=', (r.keys||[]).length);
      return true;
    } catch (e) {
      console.error('[rune-opencode] catalog inject failed:', e && e.message || e);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'catalog inject failed: ' + (e && e.message || e) } }));
      return true;
    }
  }

  let upstream;
  try {
    upstream = await proxyWithFallback(req, body, { preserveEncoding: true });
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream error: ' + (e && e.message || e) } }));
    return true;
  }
  pipeResponse(upstream, res);
  return true;
}
