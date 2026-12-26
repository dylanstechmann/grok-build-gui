'use strict';

/**
 * Path-confined durable conversation history (`.grok-build-history/*.json`)
 * and skill discovery (`SKILL.md`) helpers shared by `extension.js` and
 * `web/server.js`. Zero VS Code dependencies.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isSafeSessionId } = require('./cli');
const { isReservedBuiltinCommand, isValidSkillName } = require('./slash');

const HISTORY_DIR = '.grok-build-history';
const MAX_TRANSCRIPT = 600;
const MAX_HISTORY_FILE_BYTES = 5 * 1024 * 1024;
const HISTORY_WRITE_BYTE_BUDGET = MAX_HISTORY_FILE_BYTES - 32 * 1024;
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_TOOL_ARG_STR_CHARS = 16 * 1024;
const MAX_TOOL_RESULT_CHARS = 16 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

const ALLOWED_EVENT_KINDS = new Set([
  'turn_start',
  'system',
  'thinking_delta',
  'thinking_done',
  'text',
  'text_delta',
  'tool_start',
  'tool_end',
  'result',
  'turn_error',
  'turn_end',
  'addNotice',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function logWarn(logger, msg) {
  if (logger && typeof logger.warn === 'function') {
    try { logger.warn(msg); } catch (_) { /* ignore */ }
  }
}

function logError(logger, msg) {
  if (logger && typeof logger.error === 'function') {
    try { logger.error(msg); } catch (_) { /* ignore */ }
  }
}

/**
 * Opens and reads a regular file without following symlinks (`O_NOFOLLOW` where
 * supported), verifying `fh.stat()` size before reading to avoid `lstat -> readFile`
 * TOCTOU windows.
 */
async function readFileNoFollow(filePath, maxBytes) {
  const noFollow = (fs.constants && typeof fs.constants.O_NOFOLLOW === 'number')
    ? fs.constants.O_NOFOLLOW
    : 0;
  if (!noFollow) {
    let preStat;
    try { preStat = await fs.promises.lstat(filePath); } catch (err) { return { ok: false, reason: 'missing', error: err }; }
    if (preStat.isSymbolicLink() || !preStat.isFile()) return { ok: false, reason: 'not-regular' };
    if (typeof maxBytes === 'number' && preStat.size > maxBytes) return { ok: false, reason: 'oversized', stat: preStat };
  }
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow);
    const stat = await fh.stat();
    if (!stat.isFile()) return { ok: false, reason: 'not-regular', stat };
    if (typeof maxBytes === 'number' && stat.size > maxBytes) return { ok: false, reason: 'oversized', stat };
    const data = await fh.readFile('utf8');
    if (typeof maxBytes === 'number' && Buffer.byteLength(data, 'utf8') > maxBytes) {
      return { ok: false, reason: 'oversized', stat };
    }
    return { ok: true, data, stat };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      return { ok: false, reason: 'symlink', error: err };
    }
    return { ok: false, reason: 'error', error: err };
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) { /* ignore */ }
    }
  }
}

function parseFrontmatter(raw) {
  const m = String(raw).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) return { __body: String(raw).trim() };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv && !FORBIDDEN_KEYS.has(kv[1])) fm[kv[1]] = kv[2].trim();
  }
  fm.__body = m[2].trim();
  return fm;
}

async function isSafeWorkspaceSubdir(wsPath, ...segments) {
  let wsReal;
  try { wsReal = await fs.promises.realpath(wsPath); } catch (_) { return false; }
  let cur = path.resolve(wsPath);
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let stat;
    try { stat = await fs.promises.lstat(cur); } catch (_) { return false; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  try {
    const curReal = await fs.promises.realpath(cur);
    return curReal.startsWith(wsReal + path.sep);
  } catch (_) {
    return false;
  }
}

async function discoverSkills(opts) {
  const options = opts || {};
  const home = options.homeDir || os.homedir();
  const trusted = Boolean(options.trusted);
  const logger = options.logger || null;

  // Personal skills take precedence over workspace skills; untrusted workspaces
  // never load repo skills, and workspace `.grok`/`.grok/skills` must not be symlinks.
  const dirs = [path.join(home, '.grok', 'skills')];
  if (trusted && options.cwd) {
    const ws = path.resolve(options.cwd);
    const wsSkills = path.join(ws, '.grok', 'skills');
    if (path.resolve(wsSkills) !== path.resolve(dirs[0]) && await isSafeWorkspaceSubdir(ws, '.grok', 'skills')) {
      dirs.push(wsSkills);
    }
  }
  const found = [];
  const seenNames = new Set();
  for (const dir of dirs) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
      const skillFile = path.join(dir, ent.name, 'SKILL.md');
      const res = await readFileNoFollow(skillFile, MAX_SKILL_FILE_BYTES);
      if (!res.ok) continue;
      try {
        const fm = parseFrontmatter(res.data);
        if (fm['user-invocable'] !== 'true' && fm['user-invocable'] !== true) continue;
        const name = (fm.name || ent.name).toLowerCase().replace(/\s+/g, '-');
        if (!isValidSkillName(name)) {
          logWarn(logger, `Skipping skill with invalid name: ${name}`);
          continue;
        }
        const cmd = '/' + name;
        if (isReservedBuiltinCommand(cmd) || seenNames.has(name)) continue;
        seenNames.add(name);
        found.push({
          name,
          description: fm.description || '',
          argumentHint: fm['argument-hint'] || null,
          body: fm.__body,
        });
      } catch (_) { /* skip malformed */ }
    }
  }
  return found;
}

async function resolveSafeHistoryDir(opts) {
  const options = opts || {};
  if (!options.trusted || !options.cwd) return null;
  const ws = path.resolve(options.cwd);
  const create = Boolean(options.create);
  const logger = options.logger || null;
  let wsReal;
  try {
    wsReal = await fs.promises.realpath(ws);
  } catch (_) {
    return null;
  }
  const dir = path.join(ws, HISTORY_DIR);
  let stat = null;
  try {
    stat = await fs.promises.lstat(dir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT' || !create) return null;
    try {
      await fs.promises.mkdir(dir);
      stat = await fs.promises.lstat(dir);
    } catch (mkErr) {
      if (mkErr && mkErr.code === 'EEXIST') {
        try { stat = await fs.promises.lstat(dir); } catch (_) { return null; }
      } else {
        return null;
      }
    }
  }
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    logWarn(logger, `Refused to access unsafe history directory: ${dir}`);
    return null;
  }
  let dirReal;
  try {
    dirReal = await fs.promises.realpath(dir);
  } catch (_) {
    return null;
  }
  if (dirReal !== path.join(wsReal, HISTORY_DIR)) {
    logWarn(logger, `Refused to access history directory escaping workspace: ${dir}`);
    return null;
  }
  return dirReal;
}

function truncateString(s, maxChars) {
  if (typeof s !== 'string') return '';
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + '\n… truncated';
}

function sanitizeJsonValue(val, maxStrChars, depth) {
  const d = depth || 0;
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return truncateString(val, maxStrChars);
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'boolean') return val;
  if (d >= 10) return '[nested]';
  if (Array.isArray(val)) {
    return val.slice(0, 200).map((item) => sanitizeJsonValue(item, maxStrChars, d + 1));
  }
  if (typeof val === 'object') {
    const out = {};
    const keys = Object.keys(val).slice(0, 200);
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const v = val[key];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[key] = sanitizeJsonValue(v, maxStrChars, d + 1);
    }
    return out;
  }
  return String(val).slice(0, maxStrChars);
}

function sanitizeUsageObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeSingleEvent(item, opts) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const kind = item.kind;
  if (typeof kind !== 'string' || !ALLOWED_EVENT_KINDS.has(kind)) return null;
  const maxArgStr = (opts && opts.maxArgStr) || MAX_TOOL_ARG_STR_CHARS;
  const maxResultStr = (opts && opts.maxResultStr) || MAX_TOOL_RESULT_CHARS;

  const clean = { kind };
  switch (kind) {
    case 'turn_start':
      if (typeof item.prompt === 'string') clean.prompt = item.prompt;
      if (typeof item.model === 'string') clean.model = item.model.slice(0, 256);
      else if (item.model === null) clean.model = null;
      if (typeof item.mode === 'string') clean.mode = item.mode.slice(0, 64);
      if (typeof item.timestamp === 'string') clean.timestamp = item.timestamp.slice(0, 64);
      break;
    case 'system':
      if (typeof item.sessionId === 'string' && isSafeSessionId(item.sessionId)) clean.sessionId = item.sessionId;
      if (typeof item.model === 'string') clean.model = item.model.slice(0, 256);
      if (typeof item.permissionMode === 'string') clean.permissionMode = item.permissionMode.slice(0, 64);
      if (typeof item.cwd === 'string') clean.cwd = item.cwd.slice(0, 1024);
      if (typeof item.auth === 'string') clean.auth = item.auth.slice(0, 128);
      if (Array.isArray(item.skills)) {
        clean.skills = item.skills.filter((s) => typeof s === 'string').slice(0, 100);
      }
      break;
    case 'thinking_delta':
    case 'text':
    case 'text_delta':
    case 'addNotice':
      clean.text = typeof item.text === 'string' ? item.text : '';
      break;
    case 'thinking_done':
      break;
    case 'tool_start':
      if (typeof item.id === 'string') clean.id = item.id.slice(0, 256);
      else if (item.id === null) clean.id = null;
      clean.name = typeof item.name === 'string' ? item.name.slice(0, 128) : 'Tool';
      if (item.args !== undefined) clean.args = sanitizeJsonValue(item.args, maxArgStr, 0);
      break;
    case 'tool_end':
      if (typeof item.id === 'string') clean.id = item.id.slice(0, 256);
      else if (item.id === null) clean.id = null;
      if (typeof item.name === 'string') clean.name = item.name.slice(0, 128);
      if (typeof item.ok === 'boolean') clean.ok = item.ok;
      else if (item.ok === null) clean.ok = null;
      if (typeof item.result === 'string') clean.result = truncateString(item.result, maxResultStr);
      else if (item.result === null) clean.result = null;
      break;
    case 'result':
      if (typeof item.ok === 'boolean') clean.ok = item.ok;
      if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) clean.durationMs = item.durationMs;
      if (typeof item.costUsd === 'number' && Number.isFinite(item.costUsd)) clean.costUsd = item.costUsd;
      if (item.usage) {
        const u = sanitizeUsageObject(item.usage);
        if (u) clean.usage = u;
      }
      if (typeof item.lastContextTokens === 'number' && Number.isFinite(item.lastContextTokens)) {
        clean.lastContextTokens = item.lastContextTokens;
      }
      if (typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow)) {
        clean.contextWindow = item.contextWindow;
      }
      if (typeof item.text === 'string') clean.text = item.text;
      if (Array.isArray(item.errors)) {
        const errs = item.errors.filter((e) => typeof e === 'string').slice(0, 20);
        if (errs.length) clean.errors = errs;
      }
      if (typeof item.sessionId === 'string' && isSafeSessionId(item.sessionId)) clean.sessionId = item.sessionId;
      if (typeof item.stopReason === 'string') clean.stopReason = item.stopReason.slice(0, 128);
      else if (item.stopReason === null) clean.stopReason = null;
      if (typeof item.timestamp === 'string') clean.timestamp = item.timestamp.slice(0, 64);
      break;
    case 'turn_error':
      // Intentionally strips transient `retryPrompt` on persist/load!
      clean.message = typeof item.message === 'string' ? item.message : 'Unknown error';
      if (typeof item.action === 'string') clean.action = item.action.slice(0, 64);
      else if (item.action === null) clean.action = null;
      break;
    case 'turn_end':
      clean.cancelled = item.cancelled === true;
      if (typeof item.code === 'number' && Number.isFinite(item.code)) clean.code = item.code;
      else if (item.code === null) clean.code = null;
      if (typeof item.signal === 'string') clean.signal = item.signal.slice(0, 32);
      else if (item.signal === null) clean.signal = null;
      break;
    default:
      return null;
  }
  return clean;
}

function sanitizeTranscriptEvents(rawList, opts) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(-MAX_TRANSCRIPT)) {
    const clean = sanitizeSingleEvent(item, opts);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeIsoDate(value, fallbackIso) {
  if (typeof value === 'string' && value) {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return fallbackIso || new Date(0).toISOString();
}

function sanitizeHistoryEntry(raw, expectedId, workspacePath, fallbackIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!SAFE_ID_RE.test(id)) return null;
  if (expectedId && id !== expectedId) return null;
  const cleanSession = typeof raw.sessionId === 'string' && isSafeSessionId(raw.sessionId)
    ? raw.sessionId
    : null;
  const cleanTranscript = Array.isArray(raw.transcript) ? sanitizeTranscriptEvents(raw.transcript) : null;
  const turnCount = cleanTranscript
    ? cleanTranscript.filter((e) => e.kind === 'turn_start').length
    : (typeof raw.turnCount === 'number' && Number.isFinite(raw.turnCount) ? Math.max(0, Math.floor(raw.turnCount)) : 0);
  const updatedAt = sanitizeIsoDate(raw.updatedAt, fallbackIso);
  const createdAt = sanitizeIsoDate(raw.createdAt, updatedAt);
  return {
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : 'Untitled',
    preview: typeof raw.preview === 'string' ? raw.preview.slice(0, 300) : '',
    createdAt,
    updatedAt,
    sessionId: cleanSession,
    pinned: raw.pinned === true,
    turnCount,
    cwd: workspacePath ? path.resolve(workspacePath) : '',
    ...(cleanTranscript ? { transcript: cleanTranscript } : {}),
  };
}

function historyMetadata(entry) {
  return {
    id: entry.id,
    title: entry.title || 'Untitled',
    preview: entry.preview || '',
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    sessionId: entry.sessionId || null,
    pinned: entry.pinned === true,
    turnCount: typeof entry.turnCount === 'number'
      ? entry.turnCount
      : (Array.isArray(entry.transcript) ? entry.transcript.filter((e) => e.kind === 'turn_start').length : 0),
  };
}

function summarizeTranscriptForPreview(source) {
  for (const ev of (Array.isArray(source) ? source : [])) {
    if (!ev) continue;
    if ((ev.kind === 'text' || ev.kind === 'text_delta') && ev.text && ev.text.trim()) {
      return ev.text.trim().slice(0, 120);
    }
    if (ev.kind === 'tool_end' && ev.result) return `[tool] ${String(ev.result).trim().slice(0, 120)}`;
  }
  return '';
}

function titleFromTranscript(source) {
  for (const ev of (Array.isArray(source) ? source : [])) {
    if (ev && ev.kind === 'turn_start' && ev.prompt) return ev.prompt.trim().slice(0, 60) || 'Untitled';
  }
  return 'Untitled';
}

/**
 * Serializes a history payload to compact JSON guaranteed to stay under
 * `byteBudget` (defaulting under `MAX_HISTORY_FILE_BYTES`) by progressively
 * trimming oversized tool/thinking/text payloads and oldest events if needed.
 */
function serializeHistoryWithinBudget(entry, cwd, byteBudget) {
  const budget = byteBudget || HISTORY_WRITE_BYTE_BUDGET;
  const meta = historyMetadata(entry);
  const base = { ...meta, cwd: path.resolve(cwd) };

  let events = sanitizeTranscriptEvents(entry.transcript || []);
  let json = JSON.stringify({ ...base, transcript: events });
  if (Buffer.byteLength(json, 'utf8') <= budget) return json;

  // Step 1: tighten tool args/results to 2 KB
  events = sanitizeTranscriptEvents(entry.transcript || [], { maxArgStr: 2048, maxResultStr: 2048 });
  json = JSON.stringify({ ...base, transcript: events });
  if (Buffer.byteLength(json, 'utf8') <= budget) return json;

  // Step 2: cap large text/thinking/prompt/error strings
  for (const cap of [32768, 8192, 2048]) {
    events = events.map((ev) => {
      const next = { ...ev };
      if (typeof next.text === 'string' && next.text.length > cap) next.text = truncateString(next.text, cap);
      if (typeof next.prompt === 'string' && next.prompt.length > cap) next.prompt = truncateString(next.prompt, cap);
      if (typeof next.message === 'string' && next.message.length > cap) next.message = truncateString(next.message, cap);
      if (Array.isArray(next.errors)) {
        next.errors = next.errors.map((e) => (typeof e === 'string' && e.length > cap ? truncateString(e, cap) : e));
      }
      if (next.args !== undefined) next.args = sanitizeJsonValue(next.args, Math.min(cap, 1024), 0);
      if (typeof next.result === 'string' && next.result.length > Math.min(cap, 1024)) {
        next.result = truncateString(next.result, Math.min(cap, 1024));
      }
      return next;
    });
    json = JSON.stringify({ ...base, transcript: events });
    if (Buffer.byteLength(json, 'utf8') <= budget) return json;
  }

  // Step 3: drop oldest events while preserving the newest entries
  while (events.length > 1 && Buffer.byteLength(json, 'utf8') > budget) {
    events = events.slice(Math.max(1, Math.floor(events.length / 4)));
    json = JSON.stringify({ ...base, transcript: events });
  }

  // Step 4: guarantee budget even if a single huge event (e.g. wide tool_start.args) remains
  if (Buffer.byteLength(json, 'utf8') > budget && events.length > 0) {
    events = events.map((ev) => {
      const next = { ...ev };
      if (next.args !== undefined) next.args = { truncated: true };
      if (typeof next.text === 'string' && next.text.length > 512) next.text = truncateString(next.text, 512);
      if (typeof next.prompt === 'string' && next.prompt.length > 512) next.prompt = truncateString(next.prompt, 512);
      if (typeof next.message === 'string' && next.message.length > 512) next.message = truncateString(next.message, 512);
      if (typeof next.result === 'string' && next.result.length > 512) next.result = truncateString(next.result, 512);
      if (Array.isArray(next.errors)) {
        next.errors = next.errors.slice(0, 3).map((e) => (typeof e === 'string' ? truncateString(e, 256) : e));
      }
      return next;
    });
    json = JSON.stringify({ ...base, transcript: events });
  }
  if (Buffer.byteLength(json, 'utf8') > budget) {
    json = JSON.stringify({ ...base, transcript: [] });
  }
  return json;
}

async function writeHistoryFile(opts) {
  const options = opts || {};
  const entry = options.entry;
  const logger = options.logger || null;
  const sid = String((entry && entry.id) || '');
  if (!SAFE_ID_RE.test(sid)) {
    logWarn(logger, `Refused to write history file with invalid id: ${entry && entry.id}`);
    return false;
  }
  const cwd = options.cwd;
  const dir = await resolveSafeHistoryDir({ cwd, trusted: options.trusted, create: true, logger });
  if (!dir) return false;
  const file = path.resolve(dir, `${sid}.json`);
  if (!file.startsWith(dir + path.sep)) return false;
  let tmp = null;
  try {
    try {
      const existingStat = await fs.promises.lstat(file);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        logWarn(logger, `Refused to overwrite non-regular history path: ${file}`);
        return false;
      }
      if (existingStat.size > MAX_HISTORY_FILE_BYTES) {
        logWarn(logger, `Refused to overwrite oversized history file (${existingStat.size} bytes): ${sid}`);
        return false;
      }
    } catch (stErr) {
      if (!stErr || stErr.code !== 'ENOENT') throw stErr;
    }
    tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
    const serialized = serializeHistoryWithinBudget(entry, cwd, options.byteBudget);
    await fs.promises.writeFile(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmp, file);
    tmp = null;
    return true;
  } catch (err) {
    if (tmp) {
      try { await fs.promises.unlink(tmp); } catch (_) { /* ignore */ }
    }
    logError(logger, `Failed to write history file ${sid}: ${err && err.message}`);
    return false;
  }
}

async function deleteHistoryFile(opts) {
  const options = opts || {};
  const sid = String(options.id || '');
  if (!SAFE_ID_RE.test(sid)) return false;
  const dir = await resolveSafeHistoryDir({ cwd: options.cwd, trusted: options.trusted, create: false, logger: options.logger });
  if (!dir) return false;
  const file = path.resolve(dir, `${sid}.json`);
  if (!file.startsWith(dir + path.sep)) return false;
  try {
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    await fs.promises.unlink(file);
    return true;
  } catch (_) {
    return false;
  }
}

async function deleteHistoryFiles(opts) {
  const options = opts || {};
  const ids = Array.isArray(options.ids)
    ? Array.from(new Set(options.ids.map((id) => String(id || '')).filter((id) => SAFE_ID_RE.test(id))))
    : [];
  if (!ids.length) return 0;
  const dir = await resolveSafeHistoryDir({ cwd: options.cwd, trusted: options.trusted, create: false, logger: options.logger });
  if (!dir) return 0;
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || 8));
  let deleted = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) {
      const sid = ids[cursor++];
      const file = path.resolve(dir, `${sid}.json`);
      if (!file.startsWith(dir + path.sep)) continue;
      try {
        const stat = await fs.promises.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        await fs.promises.unlink(file);
        deleted++;
      } catch (_) { /* ignore missing */ }
    }
  }
  const workerCount = Math.min(concurrency, ids.length);
  const workers = [];
  for (let i = 0; i < workerCount; i++) workers.push(worker());
  await Promise.all(workers);
  return deleted;
}

async function readHistoryFileById(opts) {
  const options = opts || {};
  const sid = String(options.id || '');
  if (!SAFE_ID_RE.test(sid)) return null;
  const ws = path.resolve(options.cwd || '.');
  const logger = options.logger || null;
  const dir = options.dir || await resolveSafeHistoryDir({ cwd: ws, trusted: options.trusted, create: false, logger });
  if (!dir) return null;
  const file = path.resolve(dir, `${sid}.json`);
  if (!file.startsWith(dir + path.sep)) return null;

  const res = await readFileNoFollow(file, MAX_HISTORY_FILE_BYTES);
  if (!res.ok) {
    if (res.reason === 'oversized') {
      logWarn(logger, `Skipped oversized history file ${sid} (> ${MAX_HISTORY_FILE_BYTES} bytes)`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(res.data);
    return sanitizeHistoryEntry(parsed, sid, ws, res.stat && res.stat.mtime ? res.stat.mtime.toISOString() : undefined);
  } catch (err) {
    logWarn(logger, `Could not parse history entry ${sid}: ${err && err.message}`);
    return null;
  }
}

/**
 * Metadata-only directory scanner: validates `.grok-build-history` ONCE,
 * reads files with bounded concurrency, and immediately discards full
 * transcripts after extracting lightweight metadata.
 */
async function scanHistoryMetadata(opts) {
  const options = opts || {};
  const ws = path.resolve(options.cwd || '.');
  const logger = options.logger || null;
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || 8));
  const dir = await resolveSafeHistoryDir({ cwd: ws, trusted: options.trusted, create: false, logger });
  if (!dir) return [];
  let dirents;
  try { dirents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return []; }

  const stems = [];
  for (const ent of dirents) {
    if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith('.json')) continue;
    const stem = ent.name.slice(0, -5);
    if (!SAFE_ID_RE.test(stem)) continue;
    stems.push(stem);
  }

  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < stems.length) {
      const idx = cursor++;
      const stem = stems[idx];
      const full = await readHistoryFileById({ id: stem, cwd: ws, trusted: options.trusted, dir, logger });
      if (full) {
        // Immediately drop full transcript array — keep lightweight metadata only.
        results.push(historyMetadata(full));
      }
    }
  }
  const workerCount = Math.min(concurrency, stems.length);
  const workers = [];
  for (let i = 0; i < workerCount; i++) workers.push(worker());
  await Promise.all(workers);

  return results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

module.exports = {
  HISTORY_DIR,
  MAX_TRANSCRIPT,
  MAX_HISTORY_FILE_BYTES,
  HISTORY_WRITE_BYTE_BUDGET,
  MAX_SKILL_FILE_BYTES,
  SAFE_ID_RE,
  ALLOWED_EVENT_KINDS,
  readFileNoFollow,
  parseFrontmatter,
  isSafeWorkspaceSubdir,
  discoverSkills,
  resolveSafeHistoryDir,
  sanitizeTranscriptEvents,
  sanitizeIsoDate,
  sanitizeHistoryEntry,
  historyMetadata,
  summarizeTranscriptForPreview,
  titleFromTranscript,
  serializeHistoryWithinBudget,
  writeHistoryFile,
  deleteHistoryFile,
  deleteHistoryFiles,
  readHistoryFileById,
  scanHistoryMetadata,
};
