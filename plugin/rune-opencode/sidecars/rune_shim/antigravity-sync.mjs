import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, normalizeConfig, labelForModel, buildModelName, ownedPrefix } from './core.mjs';

function home() { return process.env.USERPROFILE || os.homedir(); }
function appData() { return process.env.APPDATA || path.join(home(), 'AppData', 'Roaming'); }

export function antigravityPaths() {
  return {
    cli: path.join(home(), '.gemini', 'antigravity-cli', 'settings.json'),
    hub: path.join(home(), '.gemini', 'antigravity', 'settings.json'),
    ide: path.join(appData(), 'Antigravity IDE', 'User', 'settings.json'),
  };
}

function readJson(file) {
  try {
    let raw = fs.readFileSync(file, 'utf8');
    // tolerate UTF-8 BOM / stray leading chars before JSON
    raw = raw.replace(/^\uFEFF/, '');
    const iObj = raw.indexOf('{');
    const iArr = raw.indexOf('[');
    let i = -1;
    if (iObj >= 0 && iArr >= 0) i = Math.min(iObj, iArr);
    else i = Math.max(iObj, iArr);
    if (i > 0) raw = raw.slice(i);
    return { ok: true, exists: true, data: JSON.parse(raw) };
  }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, exists: false, data: {} };
    return { ok: false, exists: true, error: String(e.message || e) };
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function backupOnce(file) {
  const bak = file + '.rune-opencode.bak';
  if (fs.existsSync(file) && !fs.existsSync(bak)) {
    fs.copyFileSync(file, bak);
  }
  return bak;
}

function normalizeItems(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const modelName = String(item.modelName || '');
      if (!modelName) continue;
      out.push({ label: String(item.label || ''), modelName });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [label, item] of Object.entries(raw)) {
      if (item && typeof item === 'object') out.push({ label: String(item.label || label || ''), modelName: String(item.modelName || '') });
      else out.push({ label: String(label || ''), modelName: String(item || '') });
    }
  }
  return out;
}

function asModelArray(existing, desired, prefix) {
  const kept = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || typeof item !== 'object') return;
    const mn = String(item.modelName || '');
    if (mn.startsWith(prefix)) return; // replace ours
    const key = mn || JSON.stringify(item);
    if (seen.has(key)) return;
    seen.add(key);
    kept.push(item);
  };
  if (Array.isArray(existing)) existing.forEach(push);
  else if (existing && typeof existing === 'object') {
    for (const [label, item] of Object.entries(existing)) {
      if (item && typeof item === 'object') push({ label: item.label || label, ...item });
      else push({ label, modelName: String(item) });
    }
  }
  for (const m of desired) kept.push({ modelName: m.modelName, label: m.label });
  return kept;
}

function asModelMap(existing, desired, prefix) {
  const out = {};
  const add = (label, item) => {
    if (!item || typeof item !== 'object') return;
    const mn = String(item.modelName || '');
    if (mn.startsWith(prefix)) return;
    const k = String(label || item.label || mn || '').trim();
    if (!k) return;
    out[k] = { ...item, label: item.label || k, modelName: mn };
  };
  if (Array.isArray(existing)) {
    for (const item of existing) add(item?.label, item);
  } else if (existing && typeof existing === 'object') {
    for (const [label, item] of Object.entries(existing)) add(label, item);
  }
  for (const m of desired) out[m.label] = { modelName: m.modelName, label: m.label };
  return out;
}

function desiredModels(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const ids = Array.isArray(c.enabledModels) ? c.enabledModels : [];
  return ids.map(id => ({ modelName: buildModelName(id, c), label: labelForModel(id, c), id }));
}

function canonicalizeOwned(items, prefix) {
  return normalizeItems(items)
    .filter(x => x.modelName.startsWith(prefix))
    .map(x => ({ modelName: x.modelName, label: x.label }))
    .sort((a,b) => a.modelName.localeCompare(b.modelName) || a.label.localeCompare(b.label));
}

function sameOwned(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function getSyncStatus(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const paths = antigravityPaths();
  const prefix = ownedPrefix(c);
  const desired = desiredModels(c).map(({modelName,label}) => ({modelName,label})).sort((a,b)=>a.modelName.localeCompare(b.modelName)||a.label.localeCompare(b.label));
  const files = {};
  let pendingCount = 0;
  for (const [name, file] of Object.entries(paths)) {
    const r = readJson(file);
    if (!r.ok) {
      files[name] = { file, exists: !!r.exists, error: r.error, pending: true, reason: 'read_error' };
      pendingCount++;
      continue;
    }
    if (!r.exists) {
      const pending = desired.length > 0;
      files[name] = { file, exists: false, pending, reason: pending ? 'missing' : 'missing_no_models' , ownedCount: 0, desiredCount: desired.length };
      if (pending) pendingCount++;
      continue;
    }
    const doc = (r.data && typeof r.data === 'object') ? r.data : {};
    const cmc = (doc.customModelsConfig && typeof doc.customModelsConfig === 'object') ? doc.customModelsConfig : {};
    const owned = canonicalizeOwned(cmc.customModels, prefix);
    const pending = !sameOwned(owned, desired);
    files[name] = { file, exists: true, pending, ownedCount: owned.length, desiredCount: desired.length };
    if (pending) pendingCount++;
  }
  return {
    ok: true,
    prefix,
    desiredCount: desired.length,
    pending: pendingCount > 0,
    pendingCount,
    files,
    paths,
  };
}

function mergeIntoFile(file, cfg, { createIfMissing = false } = {}) {
  const res = readJson(file);
  if (!res.ok) return { file, ok: false, error: res.error };
  if (!res.exists && !createIfMissing) return { file, ok: true, skipped: true, reason: 'missing' };
  const doc = (res.data && typeof res.data === 'object') ? res.data : {};
  const cmc = (doc.customModelsConfig && typeof doc.customModelsConfig === 'object') ? doc.customModelsConfig : {};
  const prefix = ownedPrefix(cfg);
  const desired = desiredModels(cfg);

  // Keep existing shape when possible (hub/cli usually array)
  const current = cmc.customModels;
  const next = Array.isArray(current) || current == null ? asModelArray(current, desired, prefix) : asModelMap(current, desired, prefix);
  doc.customModelsConfig = { ...cmc, customModels: next };

  backupOnce(file);
  writeJson(file, doc);
  return { file, ok: true, changed: true, count: desired.length };
}

function removeFromFile(file, cfg) {
  const res = readJson(file);
  if (!res.ok) return { file, ok: false, error: res.error };
  if (!res.exists) return { file, ok: true, skipped: true, reason: 'missing' };
  const doc = (res.data && typeof res.data === 'object') ? res.data : {};
  const cmc = (doc.customModelsConfig && typeof doc.customModelsConfig === 'object') ? doc.customModelsConfig : null;
  if (!cmc) return { file, ok: true, skipped: true, reason: 'no-customModelsConfig' };
  const prefix = ownedPrefix(cfg);
  const current = cmc.customModels;
  if (Array.isArray(current)) cmc.customModels = current.filter(x => !(x && typeof x === 'object' && String(x.modelName || '').startsWith(prefix)));
  else if (current && typeof current === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(current)) {
      const mn = v && typeof v === 'object' ? String(v.modelName || '') : String(v || '');
      if (!mn.startsWith(prefix)) out[k] = v;
    }
    cmc.customModels = out;
  }
  doc.customModelsConfig = cmc;
  backupOnce(file);
  writeJson(file, doc);
  return { file, ok: true, changed: true };
}

export function syncAntigravity(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const paths = antigravityPaths();
  const results = [];
  // hub + cli: only create/modify cli if exists? create hub too? be safe: modify if exists
  results.push(mergeIntoFile(paths.cli, c, { createIfMissing: false }));
  results.push(mergeIntoFile(paths.hub, c, { createIfMissing: false }));
  results.push(mergeIntoFile(paths.ide, c, { createIfMissing: fs.existsSync(paths.ide) }));
  const status = getSyncStatus(c);
  return { ok: results.every(r => r.ok), prefix: ownedPrefix(c), count: desiredModels(c).length, results, paths, syncStatus: status };
}

export function removeAntigravitySync(cfg) {
  const c = normalizeConfig(cfg || loadConfig());
  const paths = antigravityPaths();
  const results = [removeFromFile(paths.cli, c), removeFromFile(paths.hub, c), removeFromFile(paths.ide, c)];
  const status = getSyncStatus(c);
  return { ok: results.every(r => r.ok), results, paths, syncStatus: status };
}

export function detectAgyByom() {
  // Best-effort detection only
  const bin = path.join(process.env.LOCALAPPDATA || path.join(home(), 'AppData', 'Local'), 'agy-byom', 'bin', 'agy-byom.exe');
  return { installed: fs.existsSync(bin), bin };
}
