'use strict';

// Local code-index client. Talks to the optional local semantic-search tool
// and shared Kilo LanceDB indexes via the local embedding proxy. Never reads
// an API key and never loads external workspace scripts at module load time.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TOOL_PATH = '/workspace/.agent-tools/semantic-search/semantic_search.py';
const INDEX_ROOT = '/workspace/.agent-tools/semantic-search/indexes';
const KILO_QUERY = '/workspace/.agent-tools/semantic-search/kilo-query.js';
const PROXY_SCRIPT = '/workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py';
const PROXY_LOG_PATH = '/tmp/embedding-proxy.log';
const PROXY_URL = 'http://127.0.0.1:8311';
const PROXY_START_CMD = '(set -m; python3 /workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py > /tmp/embedding-proxy.log 2>&1 &)';
const PROXY_START_HINT = PROXY_START_CMD;
const EMBEDDING_SOURCES = ['auto', 'kilo', 'local', 'off'];
const AUTO_HINT_MODES = ['off', 'first-turn', 'always'];
const EXPECTED_DIM = 1024;
const MIN_SEARCH_LIMIT = 1;
const MAX_SEARCH_LIMIT = 50;
const QUERY_LIMIT = 8;
const QUERY_MIN_SCORE = 0.35;
const HEALTH_TIMEOUT_MS = 3000;
const HEALTH_MEMO_MS = 15000;
const KILO_STATS_MEMO_MS = 60000;
const KILO_NEG_MEMO_MS = 20000;
const KILO_CACHE_MAX = 64;
const QUERY_TIMEOUT_MS = 120000;
const INDEX_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 1500;
const DISPOSE_TIMEOUT_MS = 1500;
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;
const MAX_QUESTION_LEN = 500;
const MAX_SYMLINK_HOPS = 40;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const DB_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

function defaultKiloLanceRoot() {
  return process.env.KILO_LANCE_ROOT
    || path.join(os.homedir(), '.local', 'state', 'kilo', 'indexing', 'lancedb');
}

function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return QUERY_LIMIT;
  return Math.max(MIN_SEARCH_LIMIT, Math.min(MAX_SEARCH_LIMIT, Math.floor(n)));
}

function clampMinScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return QUERY_MIN_SCORE;
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));
}

function normalizeEmbeddingSource(value) {
  const s = String(value || '').trim().toLowerCase();
  return EMBEDDING_SOURCES.includes(s) ? s : 'auto';
}

function normalizeAutoHint(value) {
  const s = String(value || '').trim().toLowerCase();
  return AUTO_HINT_MODES.includes(s) ? s : 'first-turn';
}

function isValidKiloDbName(value) {
  const s = String(value || '').trim();
  if (!s || s === '.' || s === '..' || s.includes('..') || s.startsWith('-') || s.length > 160) {
    return false;
  }
  return DB_NAME_RE.test(s);
}

function redact(text, maxLen) {
  const limit = Number.isFinite(maxLen) ? maxLen : 4000;
  const clean = String(text || '')
    .replace(/\bsk-or-v1-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bpplx-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bxai-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bghp_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/([?&#](?:t|token|code|otp|api_key)=)[^&\s#'"<>)\]}]+/gi, '$1[redacted]')
    .replace(/(\bBearer\s+)\S+/gi, '$1[redacted]')
    .replace(/(\bapi[_-]?key["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, '$1[redacted]')
    .replace(/(\bX-Grok-(?:Token|CSRF)["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, '$1[redacted]')
    .replace(/(\bgrok_(?:sid|csrf)=)[^;\s,'"<>)\]}]+/gi, '$1[redacted]');
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit)}…`;
}

function logMessage(logger, level, msg) {
  if (!logger) return;
  const fn = typeof logger[level] === 'function' ? logger[level] : null;
  if (!fn) return;
  try {
    fn.call(logger, redact(msg, 1000));
  } catch (_) { /* ignore logger errors */ }
}

/**
 * POSIX-safe single-quoting. Rejects control characters and newlines by
 * returning `null` so callers can refuse to emit an unsafe command hint.
 */
function shellQuote(value) {
  const s = String(value == null ? '' : value);
  if (CTRL_CHAR_RE.test(s)) return null;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function pathHash(absPath) {
  return crypto.createHash('sha256').update(path.resolve(String(absPath || ''))).digest('hex').slice(0, 16);
}

/**
 * Canonicalizes a path including non-existent tails and dangling symlinks,
 * failing closed (`null`) on symlink loops or unexpected filesystem errors.
 */
function canonicalizeSync(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  const tail = [];
  let hops = 0;

  while (true) {
    if (hops > MAX_SYMLINK_HOPS) return null;
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      let lstat = null;
      try { lstat = fs.lstatSync(cur); } catch (_) { lstat = null; }
      if (lstat && lstat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) return null;
        let linkTarget;
        try { linkTarget = fs.readlinkSync(cur); } catch (_) { return null; }
        let baseDir = path.dirname(cur);
        try { baseDir = fs.realpathSync(baseDir); } catch (_) { /* fallback lexical parent */ }
        const resolvedLink = path.resolve(baseDir, linkTarget);
        cur = tail.length ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
        tail.length = 0;
        continue;
      }
      if (err && err.code !== 'ENOENT') return null;
      if (lstat && !lstat.isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function canonicalizeAsync(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  const tail = [];
  let hops = 0;

  while (true) {
    if (hops > MAX_SYMLINK_HOPS) return null;
    try {
      const real = await fs.promises.realpath(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      let lstat = null;
      try { lstat = await fs.promises.lstat(cur); } catch (_) { lstat = null; }
      if (lstat && lstat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) return null;
        let linkTarget;
        try { linkTarget = await fs.promises.readlink(cur); } catch (_) { return null; }
        let baseDir = path.dirname(cur);
        try { baseDir = await fs.promises.realpath(baseDir); } catch (_) { /* fallback lexical parent */ }
        const resolvedLink = path.resolve(baseDir, linkTarget);
        cur = tail.length ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
        tail.length = 0;
        continue;
      }
      if (err && err.code !== 'ENOENT') return null;
      if (lstat && !lstat.isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function finalizeIndexName(abs, ws) {
  if (!abs || !ws) return { ok: false, error: 'Folder is outside the workspace.' };
  if (abs === ws) return { ok: true, name: 'workspace', root: abs, workspaceRoot: ws, relPosix: '' };
  const rel = path.relative(ws, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, error: 'Folder is outside the workspace.' };
  }
  const relPosix = rel.split(path.sep).join('/');
  // Keep clean, backward-compatible names for simple direct child directories (e.g. "grok-build-gui").
  if (!rel.includes(path.sep) && NAME_RE.test(rel)) {
    return { ok: true, name: rel, root: abs, workspaceRoot: ws, relPosix };
  }
  // For nested paths (a/b vs a-b), dot-leading folders (.github), or special chars,
  // normalize leading dots/punctuation and append a short canonical hash to prevent collisions.
  const suffix = pathHash(abs).slice(0, 8);
  const cleaned = relPosix
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[-]+$/g, '');
  const base = (cleaned || 'dir').slice(0, 71);
  const name = `${base}-${suffix}`;
  if (!NAME_RE.test(name)) return { ok: false, error: 'Could not name this folder index.' };
  return { ok: true, name, root: abs, workspaceRoot: ws, relPosix };
}

function indexNameFor(absPath, workspaceRoot) {
  const rawAbs = String(absPath || '').trim();
  const rawWs = String(workspaceRoot || '').trim();
  if (!rawAbs || !rawWs) return { ok: false, error: 'Folder is outside the workspace.' };
  return finalizeIndexName(canonicalizeSync(rawAbs), canonicalizeSync(rawWs));
}

async function indexNameForAsync(absPath, workspaceRoot) {
  const rawAbs = String(absPath || '').trim();
  const rawWs = String(workspaceRoot || '').trim();
  if (!rawAbs || !rawWs) return { ok: false, error: 'Folder is outside the workspace.' };
  const [abs, ws] = await Promise.all([canonicalizeAsync(rawAbs), canonicalizeAsync(rawWs)]);
  return finalizeIndexName(abs, ws);
}

async function fileExistsAsync(filePath) {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (_) {
    return false;
  }
}

async function isDirAsync(dirPath) {
  try {
    return (await fs.promises.stat(dirPath)).isDirectory();
  } catch (_) {
    return false;
  }
}

async function samePath(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  if (left === right) return true;
  try {
    const [rl, rr] = await Promise.all([fs.promises.realpath(left), fs.promises.realpath(right)]);
    return rl === rr;
  } catch (_) {
    return false;
  }
}

async function readManifest(name, indexRoot) {
  if (!NAME_RE.test(String(name || ''))) return null;
  const root = indexRoot || INDEX_ROOT;
  try {
    const raw = await fs.promises.readFile(path.join(root, name, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

async function manifestMatches(manifest, targetRoot) {
  if (!manifest || !manifest.root || !targetRoot) return false;
  return samePath(manifest.root, targetRoot);
}

async function findKiloIndex(absPath, kiloRoot) {
  const root = kiloRoot || defaultKiloLanceRoot();
  let names = [];
  try {
    names = await fs.promises.readdir(root);
  } catch (_) {
    return null;
  }
  const resolvedAbs = path.resolve(String(absPath || ''));
  const hashes = new Set([pathHash(resolvedAbs)]);
  try {
    const realAbs = await fs.promises.realpath(resolvedAbs);
    if (realAbs !== resolvedAbs) hashes.add(pathHash(realAbs));
  } catch (_) { /* ignore missing target */ }

  const candidateNames = new Set();
  for (const name of names) {
    if (!isValidKiloDbName(name)) continue;
    for (const h of hashes) {
      if (name.includes(`-${h}-`) || name.endsWith(`-${h}`)) {
        candidateNames.add(name);
        break;
      }
    }
  }

  // Also check Kilo collections.json for physical collections mapped to absPath.
  const colFiles = [path.join(root, 'collections.json'), path.join(path.dirname(root), 'collections.json')];
  for (const colFile of colFiles) {
    let parsed;
    try {
      parsed = JSON.parse(await fs.promises.readFile(colFile, 'utf8'));
    } catch (_) {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || (item.kind && item.kind !== 'physical')) continue;
      const dbName = typeof item.dbName === 'string' ? item.dbName.trim() : '';
      const wsPath = typeof item.workspacePath === 'string' ? item.workspacePath.trim() : '';
      if (!isValidKiloDbName(dbName) || !wsPath) continue;
      const inc = Array.isArray(item.includePaths) ? item.includePaths.filter((p) => typeof p === 'string' && p.trim()) : [];
      let matched = false;
      if (inc.length === 0) {
        matched = await samePath(wsPath, resolvedAbs);
      } else if (inc.length === 1) {
        matched = (await samePath(path.resolve(wsPath, inc[0]), resolvedAbs)) || (await samePath(wsPath, resolvedAbs));
      } else {
        matched = await samePath(wsPath, resolvedAbs);
      }
      if (matched) candidateNames.add(dbName);
    }
  }

  const hits = [];
  for (const name of candidateNames) {
    const dir = path.join(root, name);
    const vector = path.join(dir, 'vector.lance');
    let st;
    try {
      const lst = await fs.promises.lstat(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const vlst = await fs.promises.lstat(vector);
      if (vlst.isSymbolicLink()) continue;
      st = await fs.promises.stat(vector);
    } catch (_) {
      continue;
    }
    if (!st.isDirectory()) continue;
    hits.push({ dbName: name, dir, mtimeMs: st.mtimeMs, indexedAt: st.mtime.toISOString() });
  }
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits[0] || null;
}

function parseSemverTuple(name) {
  const m = String(name || '').match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return [-1, -1, -1];
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

function compareSemverDesc(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) return tb[i] - ta[i];
  }
  return String(b).localeCompare(String(a));
}

function formatStatus(status) {
  if (!status) return 'Code search is unavailable.';
  if (status.source === 'off' || status.requestedSource === 'off') {
    return 'Code search is off.';
  }
  const proxyNote = status.proxyUp ? '' : ' Embedding proxy is down, so search is paused.';
  if (status.source === 'kilo-skip') {
    const dimNote = status.foundDim && status.foundDim !== EXPECTED_DIM
      ? ` (${status.foundDim}-dim, expected ${EXPECTED_DIM})`
      : (status.reason ? ` (${status.reason})` : '');
    return `Shared Kilo index is incompatible${dimNote}. Not rebuilding it.${proxyNote}`;
  }
  if (status.source === 'kilo-unreadable') {
    return `Shared Kilo index is on disk but could not be read. Not rebuilding it.${proxyNote}`;
  }
  if (status.source === 'kilo-empty') {
    return `Shared Kilo index has 0 blocks.${proxyNote || ' Build a local index or re-index in Kilo.'}`;
  }
  if (!status.ready) {
    if (!status.proxyUp) return 'Embedding proxy is down. Search is unavailable.';
    if (status.requestedSource === 'kilo') {
      return 'No compatible shared Kilo index found for this folder.';
    }
    return 'Not indexed. Build Index creates a local index for this folder.';
  }
  const blocks = Number(status.blocks) || 0;
  const when = String(status.indexedAt || '').trim();
  let line;
  if (status.source === 'kilo') {
    const scopeLabel = status.scope === 'workspace' ? 'Shared Kilo index (workspace)' : 'Shared Kilo index';
    const count = blocks ? `${blocks.toLocaleString()} blocks` : 'ready';
    line = when ? `${scopeLabel} · ${count} · updated ${when}` : `${scopeLabel} · ${count}`;
  } else {
    line = when ? `${blocks.toLocaleString()} blocks · updated ${when}` : `${blocks.toLocaleString()} blocks`;
  }
  return proxyNote ? `${line}.${proxyNote}` : line;
}

function buildHint(status, toolPath, kiloQueryPath, opts) {
  if (!status || !status.proxyUp || !status.ready || !status.name) return '';
  if (status.source === 'off' || status.requestedSource === 'off') return '';
  if (CTRL_CHAR_RE.test(String(status.name)) || CTRL_CHAR_RE.test(String(status.root || ''))) return '';
  const options = opts || {};
  const limit = clampLimit(options.limit != null ? options.limit : (status.limit != null ? status.limit : QUERY_LIMIT));
  const minScore = clampMinScore(options.minScore != null ? options.minScore : (status.minScore != null ? status.minScore : QUERY_MIN_SCORE));

  if (status.source === 'kilo') {
    const kq = kiloQueryPath || KILO_QUERY;
    const quotedHelper = shellQuote(kq);
    const quotedRoot = shellQuote(status.root);
    if (!quotedHelper || !quotedRoot) return '';
    const extraFlags = [];
    if (status.dbName && isValidKiloDbName(status.dbName) && status.explicitKiloDb) {
      const qDb = shellQuote(status.dbName);
      if (!qDb) return '';
      extraFlags.push(`--db ${qDb}`);
    }
    if (status.prefix) {
      const qPrefix = shellQuote(status.prefix);
      if (!qPrefix) return '';
      extraFlags.push(`--prefix ${qPrefix}`);
    }
    const extraStr = extraFlags.length ? ` ${extraFlags.join(' ')}` : '';
    return `[Code search] Shared Kilo index "${status.name}" is ready. Run: node ${quotedHelper} --limit ${limit} --min-score ${minScore}${extraStr} -- ${quotedRoot} "question". Then open the named files. The index is a search aid. Other workspace projects stay available.\n\n`;
  }
  const tool = toolPath || TOOL_PATH;
  const quotedTool = shellQuote(tool);
  const quotedName = shellQuote(status.name);
  if (!quotedTool || !quotedName) return '';
  return `[Code search] Index "${status.name}" is ready. Run: python3 ${quotedTool} query --proxy-only --limit ${limit} --min-score ${minScore} -- ${quotedName} "question". Then open the named files. The index is a search aid. Other workspace projects stay available.\n\n`;
}

function formatQueryOutput(stdout) {
  const text = redact(stdout, 16000).trim();
  if (!text) return 'No matches.';
  if (text === 'index is empty') return 'Index is empty. Re-index to rebuild it.';
  return text;
}

function parseSearchResults(text) {
  const raw = String(text || '');
  if (!raw.trim() || raw.trim() === 'No matches.' || /^Index is empty\b/i.test(raw.trim())) {
    return [];
  }
  const lines = raw.split(/\r?\n/);
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(/^(-?\d+(?:\.\d+)?)\s+(.+?):(\d+)(?:-(\d+))?\s*$/);
    if (!m) continue;
    const score = Number(m[1]);
    const file = String(m[2] || '').trim();
    const startLine = Math.max(1, Number(m[3]) || 1);
    const endLine = Math.max(startLine, Number(m[4]) || startLine);
    let preview = '';
    if (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !/^-?\d+(?:\.\d+)?\s+.+?:\d+/.test(lines[i + 1])) {
      preview = redact(lines[i + 1].trim(), 200);
      i += 1;
    }
    items.push({
      score: Number.isFinite(score) ? score : 0,
      file,
      startLine,
      endLine,
      preview,
    });
  }
  return items;
}

function parseIndexProgressLine(line) {
  const clean = redact(String(line || '').trim(), 240);
  if (!clean) return null;
  let m = clean.match(/^(\d+)\s+files,\s+(\d+)\s+blocks,\s+(\d+)\s+new unique segments\s+\((\d+)\s+cached\)/i);
  if (m) {
    return {
      phase: 'scan',
      files: Number(m[1]) || 0,
      blocks: Number(m[2]) || 0,
      newSegments: Number(m[3]) || 0,
      cachedSegments: Number(m[4]) || 0,
      text: clean,
    };
  }
  m = clean.match(/^embedded\s+(\d+)\/(\d+)\s+batches/i);
  if (m) {
    return {
      phase: 'embed',
      doneBatches: Number(m[1]) || 0,
      totalBatches: Number(m[2]) || 0,
      text: clean,
    };
  }
  m = clean.match(/^done:\s+(\d+)\s+blocks indexed\s+\((\d+)\s+newly embedded\)/i);
  if (m) {
    return {
      phase: 'done',
      blocks: Number(m[1]) || 0,
      newSegments: Number(m[2]) || 0,
      text: clean,
    };
  }
  return null;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function lockBusy(lock) {
  if (!lock) return false;
  const started = Date.parse(lock.startedAt || '');
  if (!Number.isFinite(started)) return false;
  if (Date.now() - started >= LOCK_STALE_MS) return false;
  if (Number.isInteger(lock.childPid) && lock.childPid > 0) {
    return pidAlive(lock.childPid);
  }
  return pidAlive(lock.pid);
}

function lockFile(indexRoot) {
  return path.join(indexRoot, '.refresh.lock');
}

async function readLock(indexRoot) {
  try {
    const raw = await fs.promises.readFile(lockFile(indexRoot), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

async function takeLock(indexRoot, logger) {
  try {
    await fs.promises.mkdir(indexRoot, { recursive: true });
  } catch (err) {
    const msg = redact(err && err.message, 200);
    logMessage(logger, 'warn', `Could not create index directory: ${msg}`);
    return { ok: false, busy: false, error: msg || 'Could not create index directory.' };
  }
  const file = lockFile(indexRoot);
  const lockId = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    lockId,
    pid: process.pid,
    childPid: null,
    startedAt: new Date().toISOString(),
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tmp = path.join(indexRoot, `.refresh.lock.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      try {
        await fs.promises.link(tmp, file);
        return { ok: true, busy: false, error: '', lockId };
      } catch (linkErr) {
        if (!linkErr || linkErr.code !== 'EEXIST') {
          const msg = redact(linkErr && linkErr.message, 200);
          logMessage(logger, 'warn', `Lock acquisition failed: ${msg}`);
          return { ok: false, busy: false, error: msg || 'Could not acquire index lock.' };
        }
        const existing = await readLock(indexRoot);
        if (lockBusy(existing)) {
          return { ok: false, busy: true, error: 'An index is already running.' };
        }
        try {
          await fs.promises.unlink(file);
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code !== 'ENOENT') {
            return { ok: false, busy: true, error: 'An index is already running.' };
          }
        }
      }
    } catch (err) {
      const msg = redact(err && err.message, 200);
      logMessage(logger, 'warn', `Lock temp-file write failed: ${msg}`);
      return { ok: false, busy: false, error: msg || 'Could not write lock file.' };
    } finally {
      await fs.promises.unlink(tmp).catch(() => {});
    }
  }
  return { ok: false, busy: true, error: 'An index is already running.' };
}

async function updateLockChildPid(indexRoot, lockId, childPid, isReleased) {
  if (!lockId || !Number.isInteger(childPid) || childPid <= 0) return;
  if (typeof isReleased === 'function' && isReleased()) return;
  const current = await readLock(indexRoot);
  if (!current || current.lockId !== lockId) return;
  if (typeof isReleased === 'function' && isReleased()) return;
  const tmp = path.join(indexRoot, `.refresh.lock.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const next = JSON.stringify({ ...current, childPid });
    await fs.promises.writeFile(tmp, next, { encoding: 'utf8', mode: 0o600 });
    if (typeof isReleased === 'function' && isReleased()) {
      await fs.promises.unlink(tmp).catch(() => {});
      return;
    }
    const fresh = await readLock(indexRoot);
    if (!fresh || fresh.lockId !== lockId || (typeof isReleased === 'function' && isReleased())) {
      await fs.promises.unlink(tmp).catch(() => {});
      return;
    }
    await fs.promises.rename(tmp, lockFile(indexRoot));
  } catch (_) {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

async function releaseLock(indexRoot, lockId) {
  const current = await readLock(indexRoot);
  if (!current) return;
  const owned = lockId ? current.lockId === lockId : current.pid === process.pid;
  if (owned) {
    await fs.promises.unlink(lockFile(indexRoot)).catch(() => {});
  }
}

function sendSignal(child, sig, detached) {
  if (!child) return;
  if (detached && process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch (_) {
      // Fall back to direct child signal (e.g., ESRCH or stubbed child).
    }
  }
  try { child.kill(sig); } catch (_) { /* ignore */ }
}

function destroyPipes(child) {
  if (!child) return;
  try { if (child.stdout && typeof child.stdout.destroy === 'function') child.stdout.destroy(); } catch (_) { /* ignore */ }
  try { if (child.stderr && typeof child.stderr.destroy === 'function') child.stderr.destroy(); } catch (_) { /* ignore */ }
}

function stripIndexFailedPrefix(text) {
  return String(text || '').replace(/^(?:(?:Code\s+)?Index failed:\s*)+/i, '').trim();
}

function lruSet(map, key, value, maxSize) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function readOptionalProxyToken() {
  const direct = String(process.env.EMBEDDING_PROXY_TOKEN || '').trim();
  if (direct) return direct;
  const file = String(process.env.EMBEDDING_PROXY_TOKEN_FILE || '').trim();
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function emptyHealth() {
  return {
    up: false,
    ok: false,
    model: '',
    dim: 0,
    cached: 0,
    cacheBackend: '',
    cachePath: '',
    pid: 0,
    uptimeSec: 0,
    migrating: false,
  };
}

function createAbortSignal(timeoutMs, externalSignal) {
  const timeoutSig = AbortSignal.timeout(timeoutMs || HEALTH_TIMEOUT_MS);
  if (!externalSignal) return timeoutSig;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSig, externalSignal]);
  }
  const ac = new AbortController();
  const abort = () => { try { ac.abort(); } catch (_) { /* ignore */ } };
  if (timeoutSig.aborted || externalSignal.aborted) {
    abort();
    return ac.signal;
  }
  timeoutSig.addEventListener('abort', abort, { once: true });
  externalSignal.addEventListener('abort', abort, { once: true });
  return ac.signal;
}

async function readProcessCommandLine(pid, runCmd) {
  if (!Number.isInteger(pid) || pid <= 1) return '';
  if (process.platform === 'linux') {
    try {
      const buf = await fs.promises.readFile(`/proc/${pid}/cmdline`);
      if (buf && buf.length) {
        return buf.toString('utf8').replace(/\u0000+/g, ' ').trim();
      }
    } catch (_) { /* fall through */ }
  }
  if (typeof runCmd === 'function') {
    const res = await runCmd('ps', ['-p', String(pid), '-o', 'args='], { timeoutMs: 3000, detached: false });
    if (res && res.ok && res.stdout) return String(res.stdout).trim();
  }
  return '';
}

function matchesProxyIdentity(cmdline, proxyScriptPath) {
  const s = String(cmdline || '').trim();
  if (!s) return false;
  const tokens = s.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const full = path.resolve(proxyScriptPath || PROXY_SCRIPT);
  const base = path.basename(full);
  const parentBase = path.basename(path.dirname(full));
  const relPosix = parentBase ? `${parentBase}/${base}` : '';
  const relWin = parentBase ? `${parentBase}\\${base}` : '';
  const pyRe = /^(?:.*[/\\])?python3?(?:\.\d+)?(?:\.exe)?$/i;

  let argStart = 1;
  if (/^(?:.*[/\\])?env$/i.test(tokens[0])) {
    while (argStart < tokens.length && (tokens[argStart].startsWith('-') || tokens[argStart].includes('='))) {
      argStart += 1;
    }
    if (argStart >= tokens.length || !pyRe.test(tokens[argStart])) return false;
    argStart += 1;
  } else if (!pyRe.test(tokens[0])) {
    return false;
  }

  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '-c' || tok === '-m') return false;
    if (tok.startsWith('-')) continue;
    const normTok = tok.replace(/^['"]|['"]$/g, '');
    if (normTok === full || normTok === base) return true;
    if (relPosix && (normTok === relPosix || normTok.endsWith(`/${relPosix}`))) return true;
    if (relWin && (normTok === relWin || normTok.endsWith(`\\${relWin}`))) return true;
    return false;
  }
  return false;
}

function createSemanticClient(clientOpts) {
  const cfg = clientOpts || {};
  const defaultToolPath = cfg.toolPath || TOOL_PATH;
  const cfgIndexRoot = cfg.indexRoot || INDEX_ROOT;
  const cfgKiloQuery = cfg.kiloQueryPath || KILO_QUERY;
  const cfgProxyScript = cfg.proxyScript || PROXY_SCRIPT;
  const cfgProxyLogPath = cfg.proxyLogPath || PROXY_LOG_PATH;
  const defaultKiloRoot = cfg.kiloRoot || undefined;
  const proxyUrl = cfg.proxyUrl || PROXY_URL;
  const defaultWorkspaceRoot = cfg.workspaceRoot || '';
  const defaultLogger = cfg.logger || null;
  const spawnImpl = cfg.spawn || spawn;
  const killImpl = cfg.kill || ((pid, sig) => process.kill(pid, sig));
  const readCmdlineImpl = cfg.readCmdline || null;

  let activeJob = null;
  let healthMemo = { at: 0, health: emptyHealth() };
  let healthInFlight = null;
  let startProxyInFlight = null;
  let stopProxyInFlight = null;
  const kiloStatsCache = new Map();
  const kiloInspectInFlight = new Map();
  const kiloListCache = new Map();
  const kiloListInFlight = new Map();
  let nodeBinMemo = '';
  const activeChildren = new Set();
  const heldLocks = new Set();

  function pickLogger(deps) {
    return (deps && deps.logger) || defaultLogger;
  }

  async function resolveSafeCwdAsync(preferred) {
    const candidates = [preferred, defaultWorkspaceRoot, os.homedir()];
    for (const dir of candidates) {
      if (!dir) continue;
      if (await isDirAsync(dir)) return dir;
    }
    return os.homedir();
  }

  async function resolveNodeBin() {
    if (nodeBinMemo) return nodeBinMemo;
    // Bypass Electron's `process.execPath` inside the VS Code Extension Host:
    // its Node ABI mismatches external native modules like `@lancedb` and it
    // launches Electron unless specially flagged.
    const fromEnv = String(process.env.SEMANTIC_NODE || '').trim();
    if (fromEnv) {
      try {
        if ((await fs.promises.stat(fromEnv)).isFile()) {
          nodeBinMemo = fromEnv;
          return nodeBinMemo;
        }
      } catch (_) { /* fall through */ }
    }
    const nvmRoot = '/usr/local/share/nvm/versions/node';
    try {
      const versions = (await fs.promises.readdir(nvmRoot)).sort(compareSemverDesc);
      for (const ver of versions) {
        const candidate = path.join(nvmRoot, ver, 'bin', 'node');
        try {
          if ((await fs.promises.stat(candidate)).isFile()) {
            nodeBinMemo = candidate;
            return nodeBinMemo;
          }
        } catch (_) { /* continue */ }
      }
    } catch (_) { /* fall through to PATH */ }
    nodeBinMemo = 'node';
    return nodeBinMemo;
  }

  async function runProcess(bin, args, opts) {
    const options = opts || {};
    const timeoutMs = Number(options.timeoutMs) || 0;
    const killGraceMs = Number(options.killGraceMs) || KILL_GRACE_MS;
    const detached = process.platform !== 'win32' && options.detached !== false;
    const extSignal = options.signal || null;
    const onStdoutLine = typeof options.onStdoutLine === 'function' ? options.onStdoutLine : null;

    if (extSignal && extSignal.aborted) {
      return {
        ok: false,
        code: -1,
        signal: 'ABORT_ERR',
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: 'Aborted',
      };
    }

    const cwd = await resolveSafeCwdAsync(options.cwd);
    if (extSignal && extSignal.aborted) {
      return {
        ok: false,
        code: -1,
        signal: 'ABORT_ERR',
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: 'Aborted',
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer = null;
      let killTimer = null;
      let fallbackTimer = null;
      let child;

      const entry = { child: null, detached, killTimer: null };

      const onAbort = () => {
        if (settled || aborted) return;
        aborted = true;
        terminateNow('Aborted');
      };

      const done = (result) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
        if (extSignal && typeof extSignal.removeEventListener === 'function') {
          extSignal.removeEventListener('abort', onAbort);
        }
        activeChildren.delete(entry);
        resolve(result);
      };

      const terminateNow = (reasonText) => {
        if (!child || settled) return;
        sendSignal(child, 'SIGTERM', detached);
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = null;
            sendSignal(child, 'SIGKILL', detached);
            destroyPipes(child);
            if (!fallbackTimer) {
              fallbackTimer = setTimeout(() => {
                fallbackTimer = null;
                finish(null, 'SIGKILL', reasonText);
              }, 300);
              if (fallbackTimer && typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
            }
          }, killGraceMs);
          if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
        }
      };

      try {
        const spawnEnv = options.env && typeof options.env === 'object'
          ? Object.assign({}, process.env, options.env)
          : process.env;
        child = spawnImpl(bin, args, {
          cwd,
          env: spawnEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached,
        });
      } catch (err) {
        done({
          ok: false,
          code: -1,
          signal: null,
          timedOut: false,
          aborted: false,
          stdout: '',
          stderr: redact(err && err.message),
        });
        return;
      }

      entry.child = child;
      activeChildren.add(entry);
      if (extSignal && typeof extSignal.addEventListener === 'function') {
        extSignal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof options.onSpawn === 'function') {
        try { options.onSpawn(child); } catch (_) { /* ignore */ }
      }

      let stdout = '';
      let stderr = '';
      let lineBuf = '';
      const cap = 200000;
      if (child.stdout) {
        child.stdout.on('data', (buf) => {
          const chunk = buf.toString();
          if (stdout.length < cap) stdout += chunk;
          if (onStdoutLine) {
            lineBuf += chunk;
            let nl;
            while ((nl = lineBuf.indexOf('\n')) >= 0) {
              const line = lineBuf.slice(0, nl).replace(/\r$/, '');
              lineBuf = lineBuf.slice(nl + 1);
              try { onStdoutLine(line); } catch (_) { /* ignore */ }
            }
          }
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (buf) => {
          if (stderr.length < cap) stderr += buf.toString();
        });
      }

      const finish = (code, signal, errText) => {
        if (onStdoutLine && lineBuf.trim()) {
          const tail = lineBuf.replace(/\r$/, '');
          lineBuf = '';
          try { onStdoutLine(tail); } catch (_) { /* ignore */ }
        }
        const finalErr = errText || (aborted
          ? 'Aborted'
          : (timedOut ? `Process timed out after ${timeoutMs}ms` : stderr));
        done({
          ok: !timedOut && !aborted && code === 0 && !signal,
          code: code == null ? -1 : code,
          signal: signal || null,
          timedOut,
          aborted,
          stdout: redact(stdout, cap),
          stderr: redact(finalErr, 16000),
        });
      };

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          terminateNow(`Process timed out after ${timeoutMs}ms`);
        }, timeoutMs);
        if (timeoutTimer && typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
      }

      child.on('error', (err) => finish(-1, null, err && err.message));
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  async function proxyHealth(fetchImplOrOpts, timeoutMsArg, optsArg) {
    let fetchImpl = null;
    let timeoutMs = HEALTH_TIMEOUT_MS;
    let fresh = false;
    let extSignal = null;

    if (fetchImplOrOpts && typeof fetchImplOrOpts === 'object') {
      fetchImpl = fetchImplOrOpts.fetchImpl || null;
      timeoutMs = fetchImplOrOpts.timeoutMs || HEALTH_TIMEOUT_MS;
      fresh = Boolean(fetchImplOrOpts.fresh);
      extSignal = fetchImplOrOpts.signal || null;
    } else {
      fetchImpl = typeof fetchImplOrOpts === 'function' ? fetchImplOrOpts : null;
      timeoutMs = timeoutMsArg || HEALTH_TIMEOUT_MS;
      fresh = Boolean(optsArg && optsArg.fresh);
      extSignal = (optsArg && optsArg.signal) || null;
    }

    if (extSignal && extSignal.aborted) {
      return emptyHealth();
    }

    const fn = fetchImpl || cfg.fetchImpl || global.fetch;
    const useMemo = !fetchImpl;
    const now = Date.now();
    if (useMemo && !fresh && healthMemo.at > 0 && now - healthMemo.at < HEALTH_MEMO_MS) {
      return { ...healthMemo.health };
    }
    if (useMemo && !fresh && healthInFlight) {
      const h = await healthInFlight;
      return { ...h };
    }
    if (typeof fn !== 'function') {
      const down = emptyHealth();
      if (useMemo) healthMemo = { at: now, health: down };
      return down;
    }

    const probe = (async () => {
      const result = emptyHealth();
      try {
        const headers = {};
        const tok = readOptionalProxyToken();
        if (tok) headers.Authorization = `Bearer ${tok}`;
        const fetchOpts = {
          signal: createAbortSignal(timeoutMs || HEALTH_TIMEOUT_MS, extSignal),
          ...(tok ? { headers } : {}),
        };
        const res = await fn(`${proxyUrl}/healthz`, fetchOpts);
        if (res && res.ok) {
          result.up = true;
          result.ok = true;
          if (typeof res.json === 'function') {
            try {
              const data = await res.json();
              if (data && typeof data === 'object' && !Array.isArray(data)) {
                if (data.ok === false) {
                  result.up = false;
                  result.ok = false;
                }
                if (typeof data.model === 'string') result.model = data.model;
                if (Number.isFinite(Number(data.dim))) result.dim = Number(data.dim);
                if (Number.isFinite(Number(data.cached))) result.cached = Number(data.cached);
                if (typeof data.cacheBackend === 'string') result.cacheBackend = data.cacheBackend;
                if (typeof data.cachePath === 'string') result.cachePath = data.cachePath;
                if (Number.isInteger(data.pid) && data.pid > 0) result.pid = data.pid;
                if (Number.isFinite(Number(data.uptimeSec))) result.uptimeSec = Number(data.uptimeSec);
                result.migrating = Boolean(data.migrating);
              }
            } catch (_) { /* minimal ok response without JSON body */ }
          }
        }
      } catch (_) {
        result.up = false;
        result.ok = false;
      }
      if (useMemo && !(extSignal && extSignal.aborted)) {
        healthMemo = { at: Date.now(), health: { ...result } };
      }
      return result;
    })();

    if (useMemo && !fresh) {
      healthInFlight = probe;
      try {
        return { ...(await probe) };
      } finally {
        if (healthInFlight === probe) healthInFlight = null;
      }
    }
    return { ...(await probe) };
  }

  async function proxyHealthy(fetchImplOrOpts, timeoutMsArg, optsArg) {
    const h = await proxyHealth(fetchImplOrOpts, timeoutMsArg, optsArg);
    return Boolean(h && h.up);
  }

  async function defaultKiloInspect(absPath, opts) {
    const options = opts || {};
    const kiloQueryPath = options.kiloQueryPath || cfgKiloQuery;
    const kiloRoot = options.kiloRoot || defaultKiloRoot;
    const dbName = options.dbName && isValidKiloDbName(options.dbName) ? options.dbName : '';
    const key = absPath ? path.resolve(String(absPath)) : '';
    const cacheKey = `${kiloRoot || ''}::${dbName}::${key}`;
    const fresh = Boolean(options.fresh);

    if (!fresh) {
      const hit = lruGet(kiloStatsCache, cacheKey);
      if (hit) {
        const ttl = hit.ok ? KILO_STATS_MEMO_MS : KILO_NEG_MEMO_MS;
        if (Date.now() - hit.at < ttl) {
          if (hit.ok) return hit.info;
          throw new Error(hit.error || 'Could not read the Kilo index.');
        }
      }
      const inFlight = kiloInspectInFlight.get(cacheKey);
      if (inFlight) return inFlight;
    }

    const task = (async () => {
      try {
        if (!(await fileExistsAsync(kiloQueryPath))) {
          throw new Error(`Kilo query helper not found at ${kiloQueryPath}.`);
        }
        const nodeBin = await resolveNodeBin();
        const args = [kiloQueryPath, '--stats'];
        if (kiloRoot) args.push('--kilo-root', kiloRoot);
        if (dbName) args.push('--db', dbName);
        if (key) args.push('--', key);
        const res = await runProcess(nodeBin, args, {
          cwd: options.cwd || defaultWorkspaceRoot || key || os.homedir(),
          timeoutMs: 20000,
          signal: options.signal,
        });
        if (!res || !res.ok) {
          if (res && res.aborted) throw new Error('Aborted');
          throw new Error((res && res.stderr) || 'Could not read the Kilo index.');
        }
        const line = String(res.stdout || '').trim().split('\n').filter(Boolean).pop();
        const info = JSON.parse(line || '');
        if (!info || typeof info !== 'object' || Array.isArray(info)) {
          throw new Error('Could not read the Kilo index.');
        }
        lruSet(kiloStatsCache, cacheKey, { at: Date.now(), ok: true, info }, KILO_CACHE_MAX);
        return info;
      } catch (err) {
        const msg = redact((err && err.message) || 'Could not read the Kilo index.', 300);
        if (!(options.signal && options.signal.aborted) && msg !== 'Aborted') {
          lruSet(kiloStatsCache, cacheKey, { at: Date.now(), ok: false, error: msg }, KILO_CACHE_MAX);
        }
        throw err;
      }
    })();

    if (!fresh) kiloInspectInFlight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (kiloInspectInFlight.get(cacheKey) === task) kiloInspectInFlight.delete(cacheKey);
    }
  }

  async function listKiloDatabases(targetDir, opts) {
    const options = opts || {};
    const kiloQueryPath = options.kiloQueryPath || cfgKiloQuery;
    const kiloRoot = options.kiloRoot || defaultKiloRoot;
    const resolvedTarget = targetDir ? path.resolve(String(targetDir)) : '';
    const cacheKey = `${kiloRoot || ''}::${resolvedTarget}`;
    const fresh = Boolean(options.fresh);

    if (typeof options.kiloList === 'function') {
      const raw = await options.kiloList(resolvedTarget, { kiloRoot, fresh, signal: options.signal });
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.databases) ? raw.databases : []);
      return { ok: true, kiloRoot: kiloRoot || defaultKiloLanceRoot(), databases: normalizeKiloDbList(list) };
    }

    if (!fresh) {
      const hit = lruGet(kiloListCache, cacheKey);
      if (hit) {
        const ttl = hit.ok ? KILO_STATS_MEMO_MS : KILO_NEG_MEMO_MS;
        if (Date.now() - hit.at < ttl) {
          return hit.data;
        }
      }
      const inFlight = kiloListInFlight.get(cacheKey);
      if (inFlight) return inFlight;
    }

    const task = (async () => {
      if (!(await fileExistsAsync(kiloQueryPath))) {
        const fail = { ok: false, kiloRoot: kiloRoot || defaultKiloLanceRoot(), databases: [], error: `Kilo query helper not found at ${kiloQueryPath}.` };
        lruSet(kiloListCache, cacheKey, { at: Date.now(), ok: false, data: fail }, KILO_CACHE_MAX);
        return fail;
      }
      const nodeBin = await resolveNodeBin();
      const args = [kiloQueryPath, '--list'];
      if (kiloRoot) args.push('--kilo-root', kiloRoot);
      if (resolvedTarget) args.push('--', resolvedTarget);
      const res = await runProcess(nodeBin, args, {
        cwd: options.cwd || defaultWorkspaceRoot || resolvedTarget || os.homedir(),
        timeoutMs: 20000,
        signal: options.signal,
      });
      if (!res || !res.ok) {
        const fail = {
          ok: false,
          kiloRoot: kiloRoot || defaultKiloLanceRoot(),
          databases: [],
          error: redact((res && res.stderr) || 'Could not list Kilo databases.', 300),
        };
        if (!(options.signal && options.signal.aborted)) {
          lruSet(kiloListCache, cacheKey, { at: Date.now(), ok: false, data: fail }, KILO_CACHE_MAX);
        }
        return fail;
      }
      try {
        const line = String(res.stdout || '').trim().split('\n').filter(Boolean).pop();
        const parsed = JSON.parse(line || '{}');
        const out = {
          ok: Boolean(parsed && parsed.ok !== false),
          kiloRoot: (parsed && parsed.kiloRoot) || kiloRoot || defaultKiloLanceRoot(),
          databases: normalizeKiloDbList(parsed && parsed.databases),
        };
        lruSet(kiloListCache, cacheKey, { at: Date.now(), ok: true, data: out }, KILO_CACHE_MAX);
        return out;
      } catch (err) {
        const fail = { ok: false, kiloRoot: kiloRoot || defaultKiloLanceRoot(), databases: [], error: redact(err && err.message, 300) };
        lruSet(kiloListCache, cacheKey, { at: Date.now(), ok: false, data: fail }, KILO_CACHE_MAX);
        return fail;
      }
    })();

    if (!fresh) kiloListInFlight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (kiloListInFlight.get(cacheKey) === task) kiloListInFlight.delete(cacheKey);
    }
  }

  function normalizeKiloDbList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const dbName = String(item.dbName || '').trim();
      if (!isValidKiloDbName(dbName)) continue;
      const blocks = Math.max(0, Number(item.blocks) || 0);
      const dim = Number(item.dim) || 0;
      const compatible = item.compatible !== false && dim === EXPECTED_DIM;
      const ready = Boolean(item.ready !== false && compatible && blocks > 0);
      const reason = item.reason || (!compatible
        ? (dim && dim !== EXPECTED_DIM ? `${dim}-dim` : 'incompatible')
        : (blocks <= 0 ? 'empty' : ''));
      out.push({
        dbName,
        dim,
        model: String(item.model || ''),
        provider: String(item.provider || ''),
        blocks,
        complete: Boolean(item.complete),
        compatible,
        ready,
        ...(reason ? { reason: String(reason) } : {}),
        kind: String(item.kind || 'physical'),
        ...(item.collectionName ? { collectionName: String(item.collectionName) } : {}),
        ...(Array.isArray(item.includePaths) ? { includePaths: item.includePaths.map(String) } : {}),
        ...(item.workspacePath ? { workspacePath: String(item.workspacePath) } : {}),
        indexedAt: String(item.indexedAt || ''),
      });
    }
    return out;
  }

  async function defaultKiloSearch(absPath, question, opts) {
    const options = opts || {};
    const kiloQueryPath = options.kiloQueryPath || cfgKiloQuery;
    const kiloRoot = options.kiloRoot || defaultKiloRoot;
    if (!(await fileExistsAsync(kiloQueryPath))) {
      throw new Error(`Kilo query helper not found at ${kiloQueryPath}.`);
    }
    const limit = clampLimit(options.limit);
    const minScore = clampMinScore(options.minScore);
    const nodeBin = await resolveNodeBin();
    const args = [
      kiloQueryPath,
      '--limit', String(limit),
      '--min-score', String(minScore),
    ];
    if (kiloRoot) args.push('--kilo-root', kiloRoot);
    if (options.dbName && isValidKiloDbName(options.dbName)) {
      args.push('--db', options.dbName);
    }
    if (options.prefix && !CTRL_CHAR_RE.test(String(options.prefix))) {
      args.push('--prefix', String(options.prefix));
    }
    args.push('--', path.resolve(String(absPath || '')), String(question || ''));
    const childEnv = proxyUrl !== PROXY_URL ? { EMBEDDING_PROXY_URL: proxyUrl } : undefined;
    const res = await runProcess(nodeBin, args, {
      cwd: options.cwd || defaultWorkspaceRoot || path.resolve(String(absPath || '')),
      env: childEnv,
      timeoutMs: options.timeoutMs || QUERY_TIMEOUT_MS,
      signal: options.signal,
    });
    if (!res || !res.ok) throw new Error((res && (res.stderr || res.stdout)) || 'Search failed.');
    return res.stdout;
  }

  function classifyKiloInfo(info, fallbackIndexedAt, targetRoot, scope, fallbackDbName, logger) {
    const dim = info && Number(info.dim);
    const blocks = Math.max(0, Number(info && info.blocks) || 0);
    const dbName = String((info && info.dbName) || fallbackDbName || '');
    const indexedAt = String((info && info.indexedAt) || fallbackIndexedAt || '');
    const compatible = info && info.compatible !== false;

    if (dim === EXPECTED_DIM && compatible) {
      if (blocks <= 0) {
        const detail = `Shared Kilo index at ${targetRoot} has 0 blocks.`;
        logMessage(logger, 'info', detail);
        return {
          ready: false,
          source: 'kilo-empty',
          scope,
          root: targetRoot,
          dbName,
          blocks: 0,
          indexedAt,
          foundDim: dim,
          reason: 'empty',
          detail,
        };
      }
      return {
        ready: true,
        source: 'kilo',
        scope,
        root: targetRoot,
        dbName,
        blocks,
        indexedAt,
        foundDim: dim,
        reason: '',
        detail: '',
      };
    }
    if (info && ((dim && dim !== EXPECTED_DIM) || !compatible)) {
      const reason = String(info.reason || (dim && dim !== EXPECTED_DIM
        ? `${dim}-dimensional embeddings (expected ${EXPECTED_DIM})`
        : (info.model ? `incompatible model ${info.model}` : 'incompatible index')));
      const detail = `Shared Kilo index at ${targetRoot} uses ${reason}.`;
      logMessage(logger, 'warn', detail);
      return {
        ready: false,
        source: 'kilo-skip',
        scope,
        root: targetRoot,
        dbName,
        blocks: 0,
        indexedAt,
        foundDim: dim || 0,
        reason,
        detail,
      };
    }
    const detail = `Shared Kilo index at ${targetRoot} returned no valid vector dimension.`;
    logMessage(logger, 'warn', detail);
    return {
      ready: false,
      source: 'kilo-unreadable',
      scope,
      root: targetRoot,
      dbName,
      blocks: 0,
      indexedAt,
      foundDim: 0,
      reason: 'unreadable',
      detail,
    };
  }

  async function inspectExplicitKiloDb(dbName, targetRoot, workspaceRoot, deps, logger) {
    const d = deps || {};
    const kiloRoot = d.kiloRoot || defaultKiloRoot;
    try {
      const info = d.kiloInspect
        ? await d.kiloInspect(path.join(kiloRoot || defaultKiloLanceRoot(), dbName), targetRoot, { dbName })
        : await defaultKiloInspect(targetRoot, {
            kiloRoot,
            dbName,
            kiloQueryPath: d.kiloQueryPath || cfgKiloQuery,
            cwd: workspaceRoot || targetRoot,
            fresh: Boolean(d.freshKilo),
            signal: d.signal,
          });
      const classified = classifyKiloInfo(info, '', targetRoot, 'custom', dbName, logger);
      classified.explicitKiloDb = true;
      return classified;
    } catch (err) {
      const errMsg = redact((err && err.message) || String(err), 300);
      const detail = `Could not read selected Kilo index "${dbName}": ${errMsg}`;
      logMessage(logger, 'warn', detail);
      return {
        ready: false,
        source: 'kilo-unreadable',
        scope: 'custom',
        root: targetRoot,
        dbName,
        explicitKiloDb: true,
        blocks: 0,
        indexedAt: '',
        foundDim: 0,
        reason: 'unreadable',
        detail,
      };
    }
  }

  async function inspectKiloCandidate(targetRoot, scope, deps, logger) {
    const d = deps || {};
    const kiloRoot = d.kiloRoot || defaultKiloRoot;
    const kilo = await findKiloIndex(targetRoot, kiloRoot);
    if (!kilo) return null;
    try {
      const info = d.kiloInspect
        ? await d.kiloInspect(kilo.dir, targetRoot)
        : await defaultKiloInspect(targetRoot, {
            kiloRoot,
            kiloQueryPath: d.kiloQueryPath || cfgKiloQuery,
            cwd: d.workspaceRoot || targetRoot,
            fresh: Boolean(d.freshKilo),
            signal: d.signal,
          });
      return classifyKiloInfo(info, kilo.indexedAt || '', targetRoot, scope, kilo.dbName || '', logger);
    } catch (err) {
      const errMsg = redact((err && err.message) || String(err), 300);
      const detail = `Could not read shared Kilo index: ${errMsg}`;
      logMessage(logger, 'warn', detail);
      return {
        ready: false,
        source: 'kilo-unreadable',
        scope,
        root: targetRoot,
        dbName: kilo.dbName || '',
        blocks: 0,
        indexedAt: kilo.indexedAt || '',
        foundDim: 0,
        reason: 'unreadable',
        detail,
      };
    }
  }

  async function attachKilo(base, root, workspaceRoot, relPosix, deps, logger) {
    const d = deps || {};
    const explicitDb = typeof d.kiloDb === 'string' && isValidKiloDbName(d.kiloDb) ? d.kiloDb.trim() : '';
    if (explicitDb) {
      const custom = await inspectExplicitKiloDb(explicitDb, root, workspaceRoot, d, logger);
      Object.assign(base, custom);
      if (custom.ready) {
        const wsHash = workspaceRoot ? pathHash(workspaceRoot) : '';
        if (relPosix && workspaceRoot && workspaceRoot !== root && (explicitDb.includes(`-${wsHash}-`) || explicitDb.endsWith(`-${wsHash}`))) {
          base.scope = 'workspace';
          base.root = workspaceRoot;
          base.prefix = relPosix;
        } else if (d.kiloDbWorkspacePath) {
          const [canonDbWs, canonRoot] = await Promise.all([
            canonicalizeAsync(d.kiloDbWorkspacePath),
            canonicalizeAsync(root),
          ]);
          if (canonDbWs && canonRoot && canonDbWs !== canonRoot) {
            const subRel = path.relative(canonDbWs, canonRoot);
            if (subRel && subRel !== '..' && !subRel.startsWith(`..${path.sep}`) && !path.isAbsolute(subRel)) {
              base.scope = 'workspace';
              base.root = canonDbWs;
              base.prefix = subRel.split(path.sep).join('/');
            }
          }
        }
      }
      return;
    }

    const primary = await inspectKiloCandidate(root, 'folder', d, logger);
    if (primary && primary.ready) {
      Object.assign(base, primary);
      return;
    }
    // Workspace-root fallback: if the focused folder has no usable dedicated
    // Kilo index, check whether the enclosing workspace root has a shared one.
    if (workspaceRoot && workspaceRoot !== root) {
      const wsCandidate = await inspectKiloCandidate(workspaceRoot, 'workspace', d, logger);
      if (wsCandidate && wsCandidate.ready) {
        Object.assign(base, wsCandidate);
        base.name = 'workspace';
        base.prefix = relPosix || '';
        return;
      }
      if (!primary && wsCandidate) {
        Object.assign(base, wsCandidate);
        return;
      }
    }
    if (primary) {
      Object.assign(base, primary);
    }
  }

  function proxyRecoveryDetail() {
    return `Start proxy: ${PROXY_START_CMD} (${proxyUrl}/healthz)`;
  }

  async function describeTarget(absPath, workspaceRoot, deps) {
    const d = deps || {};
    const logger = pickLogger(d);
    const requestedSource = normalizeEmbeddingSource(d.source);
    const explicitKiloDb = typeof d.kiloDb === 'string' && isValidKiloDbName(d.kiloDb) ? d.kiloDb.trim() : '';
    const limit = clampLimit(d.limit);
    const minScore = clampMinScore(d.minScore);

    if (d.hintOnly && requestedSource === 'off') {
      return {
        ok: true,
        proxyUp: false,
        proxyHealth: emptyHealth(),
        ready: false,
        name: '',
        root: '',
        scope: 'folder',
        blocks: 0,
        indexedAt: '',
        source: 'off',
        requestedSource: 'off',
        dbName: '',
        prefix: '',
        foundDim: 0,
        hasLocalIndex: false,
        detail: '',
        summary: 'Code search is off.',
        hint: '',
      };
    }

    const health = await proxyHealth(d.fetchImpl, d.healthTimeoutMs, {
      fresh: Boolean(d.freshProxy),
      signal: d.signal,
    });
    const proxyUp = Boolean(health && health.up);
    const named = await indexNameForAsync(absPath, workspaceRoot);
    const base = {
      ok: Boolean(named.ok),
      proxyUp,
      proxyHealth: health,
      ready: false,
      name: named.ok ? named.name : '',
      localName: named.ok ? named.name : '',
      root: named.ok ? named.root : '',
      folderRoot: named.ok ? named.root : '',
      scope: 'folder',
      blocks: 0,
      indexedAt: '',
      source: requestedSource === 'off' ? 'off' : '',
      requestedSource,
      dbName: '',
      explicitKiloDb: false,
      prefix: '',
      foundDim: 0,
      reason: '',
      hasLocalIndex: false,
      limit,
      minScore,
      detail: '',
      summary: '',
      hint: '',
    };
    if (!named.ok) {
      base.ok = false;
      base.summary = named.error || 'Folder is outside the workspace.';
      return base;
    }
    if (d.signal && d.signal.aborted) {
      base.summary = 'Code search check cancelled.';
      return base;
    }
    if (requestedSource === 'off') {
      base.summary = formatStatus(base);
      return base;
    }
    // Fast-path for pre-turn hint injection: when the proxy is down, no hint
    // will be emitted anyway, so skip spawning `kilo-query.js --stats`.
    if (d.hintOnly && !proxyUp) {
      base.detail = proxyRecoveryDetail();
      base.summary = formatStatus(base);
      base.hint = '';
      return base;
    }

    const indexRoot = d.indexRoot || cfgIndexRoot;
    const manifest = await readManifest(named.name, indexRoot);
    const localValid = Boolean(manifest && (await manifestMatches(manifest, named.root)));
    base.hasLocalIndex = localValid;

    if (requestedSource === 'local') {
      if (localValid) {
        base.ready = true;
        base.source = 'local';
        base.blocks = Number(manifest.blocks) || 0;
        base.indexedAt = String(manifest.indexed_at || '');
      }
    } else if (requestedSource === 'kilo') {
      await attachKilo(base, named.root, named.workspaceRoot, named.relPosix, { ...d, workspaceRoot: named.workspaceRoot }, logger);
    } else {
      // 'auto': explicit kiloDb takes precedence; otherwise local folder index wins, then Kilo fallback.
      if (explicitKiloDb) {
        await attachKilo(base, named.root, named.workspaceRoot, named.relPosix, { ...d, workspaceRoot: named.workspaceRoot }, logger);
      } else if (localValid) {
        base.ready = true;
        base.source = 'local';
        base.blocks = Number(manifest.blocks) || 0;
        base.indexedAt = String(manifest.indexed_at || '');
      } else if (!d.indexRoot || d.kiloRoot) {
        await attachKilo(base, named.root, named.workspaceRoot, named.relPosix, { ...d, workspaceRoot: named.workspaceRoot }, logger);
      }
    }

    if (!proxyUp) {
      const recovery = proxyRecoveryDetail();
      base.detail = base.detail ? `${base.detail} ${recovery}` : recovery;
    }
    base.summary = formatStatus(base);
    base.hint = buildHint(base, d.toolPath || defaultToolPath, d.kiloQueryPath || cfgKiloQuery, { limit, minScore });
    return base;
  }

  async function defaultRun(args, opts) {
    const options = opts || {};
    const toolPath = options.toolPath || defaultToolPath;
    if (!(await fileExistsAsync(toolPath))) {
      return {
        ok: false,
        code: -1,
        signal: null,
        timedOut: false,
        aborted: false,
        stdout: '',
        stderr: `Semantic search tool not found at ${toolPath}.`,
      };
    }
    const indexRoot = options.indexRoot || cfgIndexRoot;
    const childEnv = {};
    if (indexRoot && indexRoot !== INDEX_ROOT) childEnv.SEMANTIC_INDEX_ROOT = indexRoot;
    if (proxyUrl && proxyUrl !== PROXY_URL) childEnv.EMBEDDING_PROXY_URL = proxyUrl;
    return runProcess('python3', [toolPath, ...args], {
      cwd: options.cwd || defaultWorkspaceRoot || os.homedir(),
      env: Object.keys(childEnv).length ? childEnv : undefined,
      timeoutMs: options.timeoutMs,
      onSpawn: options.onSpawn,
      onStdoutLine: options.onStdoutLine,
      signal: options.signal,
    });
  }

  async function queryIndex(absPath, workspaceRoot, question, deps) {
    if (activeJob) return { ok: false, notice: 'An index is running. Search when it finishes.', results: [] };
    const d = deps || {};
    const logger = pickLogger(d);
    const limit = clampLimit(d.limit);
    const minScore = clampMinScore(d.minScore);
    const status = await describeTarget(absPath, workspaceRoot, { ...d, freshProxy: true, limit, minScore });
    if (status.source === 'off' || status.requestedSource === 'off') {
      return { ok: false, notice: 'Code search is turned off in embeddings settings.', results: [] };
    }
    if (!status.proxyUp || !status.ok) {
      const detail = !status.proxyUp && status.detail ? ` ${status.detail}` : '';
      return { ok: false, notice: `${status.summary || 'Search is unavailable.'}${detail}`.trim(), results: [] };
    }
    const q = String(question || '').replace(/\u0000/g, '').trim();
    if (!q) return { ok: false, notice: 'Usage: /search <question>', results: [] };
    if (!status.ready) {
      if (status.source === 'kilo' || status.source === 'kilo-unreadable' || status.source === 'kilo-skip' || status.source === 'kilo-empty') {
        const extra = status.detail ? ` ${status.detail}` : '';
        return { ok: false, notice: `${status.summary || 'The shared Kilo index could not be searched.'}${extra}`.trim(), results: [] };
      }
      return { ok: false, notice: 'Not indexed. Press Build Index to index this folder.', results: [] };
    }
    if (q.length > MAX_QUESTION_LEN) {
      return { ok: false, notice: `Search question is too long (max ${MAX_QUESTION_LEN} characters).`, results: [] };
    }
    if (status.source === 'kilo') {
      const search = d.kiloSearch || defaultKiloSearch;
      try {
        const text = await search(status.root, q, {
          limit,
          minScore,
          kiloRoot: d.kiloRoot || defaultKiloRoot,
          kiloQueryPath: d.kiloQueryPath || cfgKiloQuery,
          dbName: status.explicitKiloDb ? status.dbName : (status.dbName || undefined),
          prefix: status.prefix || undefined,
          cwd: workspaceRoot || status.root,
          timeoutMs: d.queryTimeoutMs || QUERY_TIMEOUT_MS,
          signal: d.signal,
        });
        const formatted = formatQueryOutput(text);
        return {
          ok: true,
          notice: formatted,
          results: parseSearchResults(formatted),
          name: status.name,
          source: 'kilo',
          dbName: status.dbName || '',
          prefix: status.prefix || '',
        };
      } catch (err) {
        const msg = redact((err && err.message) || String(err), 400);
        logMessage(logger, 'warn', `Kilo code search failed: ${msg}`);
        return { ok: false, notice: `Search failed: ${msg}`, results: [] };
      }
    }
    const run = d.run || defaultRun;
    const res = await run([
      'query', '--limit', String(limit), '--min-score', String(minScore), '--proxy-only', '--', status.name, q,
    ], {
      timeoutMs: d.queryTimeoutMs || QUERY_TIMEOUT_MS,
      toolPath: d.toolPath || defaultToolPath,
      indexRoot: d.indexRoot || cfgIndexRoot,
      cwd: workspaceRoot || status.root,
      signal: d.signal,
    });
    if (!res || !res.ok) {
      const err = redact((res && (res.stderr || res.stdout)) || 'Search failed.', 400);
      logMessage(logger, 'warn', `Local code search failed: ${err}`);
      return { ok: false, notice: `Search failed: ${err}`, results: [] };
    }
    const formatted = formatQueryOutput(res.stdout);
    return {
      ok: true,
      notice: formatted,
      results: parseSearchResults(formatted),
      name: status.name,
      source: 'local',
    };
  }

  async function beginIndex(absPath, workspaceRoot, deps) {
    if (activeJob) return { ok: false, notice: 'An index is already running.', promise: null };
    activeJob = { name: '', child: null, detached: process.platform !== 'win32', cancelled: false, progress: null };
    const d = deps || {};
    const logger = pickLogger(d);
    const forceLocal = Boolean(d.forceLocal || normalizeEmbeddingSource(d.source) === 'local');
    const onProgress = typeof d.onProgress === 'function' ? d.onProgress : null;
    try {
      const status = await describeTarget(absPath, workspaceRoot, {
        ...d,
        source: forceLocal ? 'local' : d.source,
        freshProxy: true,
      });
      if (status.source === 'off' || status.requestedSource === 'off') {
        activeJob = null;
        return { ok: false, notice: 'Code search is turned off in embeddings settings.', promise: null };
      }
      if (!status.proxyUp || !status.ok) {
        activeJob = null;
        const detail = !status.proxyUp && status.detail ? ` ${status.detail}` : '';
        return { ok: false, notice: `${status.summary || 'Search is unavailable.'}${detail}`.trim(), promise: null };
      }
      if (!forceLocal && status.source === 'kilo' && status.scope === 'folder' && status.ready) {
        activeJob = null;
        return {
          ok: true,
          notice: 'Using the shared Kilo index. Not rebuilding it.',
          promise: null,
          name: status.name,
        };
      }
      if (!forceLocal && (status.source === 'kilo-unreadable' || status.source === 'kilo-skip')) {
        activeJob = null;
        const extra = status.detail ? ` ${status.detail}` : '';
        return {
          ok: false,
          notice: `${status.summary || 'The shared Kilo index is already on disk. Not rebuilding it.'}${extra}`.trim(),
          promise: null,
          name: status.name,
        };
      }
      const targetName = status.localName || status.name;
      const targetRoot = status.folderRoot || status.root;
      if (!targetName || !targetRoot) {
        activeJob = null;
        return { ok: false, notice: 'Could not determine folder index target.', promise: null };
      }
      const indexRoot = d.indexRoot || cfgIndexRoot;
      const lockRes = await takeLock(indexRoot, logger);
      if (!lockRes.ok) {
        activeJob = null;
        const msg = lockRes.busy
          ? 'An index is already running.'
          : `Index failed: ${stripIndexFailedPrefix(lockRes.error || 'could not acquire lock.')}`;
        return { ok: false, notice: msg, promise: null };
      }
      const job = {
        name: targetName,
        child: null,
        detached: process.platform !== 'win32',
        cancelled: false,
        progress: null,
      };
      activeJob = job;
      const run = d.run || defaultRun;
      const indexTimeoutMs = d.indexTimeoutMs || INDEX_TIMEOUT_MS;
      let lockUpdate = Promise.resolve();
      let lockReleased = false;
      const heldEntry = {
        indexRoot,
        lockId: lockRes.lockId,
        child: null,
        detached: process.platform !== 'win32',
        cancelled: false,
      };
      heldLocks.add(heldEntry);
      const isLockCancelledOrReleased = () => lockReleased || heldEntry.cancelled;
      const promise = Promise.resolve()
        .then(() => run(['index', '--name', targetName, '--proxy-only', '--', targetRoot], {
          timeoutMs: indexTimeoutMs,
          toolPath: d.toolPath || defaultToolPath,
          indexRoot,
          cwd: workspaceRoot || targetRoot,
          onStdoutLine: (line) => {
            const parsed = parseIndexProgressLine(line);
            if (!parsed) return;
            job.progress = parsed;
            if (onProgress) {
              try { onProgress(parsed); } catch (_) { /* ignore */ }
            }
          },
          onSpawn: (child) => {
            job.child = child || null;
            heldEntry.child = child || null;
            if (job.cancelled && child) {
              sendSignal(child, 'SIGTERM', job.detached);
            }
            if (child && Number.isInteger(child.pid) && child.pid > 0) {
              lockUpdate = lockUpdate
                .then(() => updateLockChildPid(indexRoot, lockRes.lockId, child.pid, isLockCancelledOrReleased))
                .catch(() => {});
            }
          },
        }))
        .then((res) => {
          if (job.cancelled) {
            return { ok: false, cancelled: true, notice: `Code index cancelled for ${targetName}.` };
          }
          if (!res || !res.ok) {
            const rawErr = redact((res && (res.stderr || res.stdout)) || 'unknown error', 400);
            const cleanErr = stripIndexFailedPrefix(rawErr) || 'unknown error';
            logMessage(logger, 'error', `Code index failed for ${targetName}: ${cleanErr}`);
            return { ok: false, notice: `Code index failed: ${cleanErr}` };
          }
          return { ok: true, notice: `Code index finished for ${targetName}.` };
        })
        .catch((err) => {
          if (job.cancelled) {
            return { ok: false, cancelled: true, notice: `Code index cancelled for ${targetName}.` };
          }
          const cleanErr = stripIndexFailedPrefix(redact((err && err.message) || String(err), 400)) || 'unknown error';
          logMessage(logger, 'error', `Code index threw for ${targetName}: ${cleanErr}`);
          return { ok: false, notice: `Code index failed: ${cleanErr}` };
        })
        .finally(async () => {
          lockReleased = true;
          await lockUpdate.catch(() => {});
          if (activeJob === job) activeJob = null;
          heldLocks.delete(heldEntry);
          await releaseLock(indexRoot, lockRes.lockId);
        });
      return {
        ok: true,
        notice: `Indexing ${targetName}. This spends embedding money and can take a while.`,
        promise,
        name: targetName,
      };
    } catch (err) {
      activeJob = null;
      const cleanErr = stripIndexFailedPrefix(redact((err && err.message) || String(err), 400)) || 'unknown error';
      logMessage(logger, 'error', `Code index setup failed: ${cleanErr}`);
      return { ok: false, notice: `Code index failed: ${cleanErr}`, promise: null };
    }
  }

  function cancelIndex() {
    if (!activeJob) return { ok: false, notice: 'No code index is currently running.' };
    const job = activeJob;
    job.cancelled = true;
    const child = job.child;
    if (child) {
      sendSignal(child, 'SIGTERM', Boolean(job.detached));
      const t = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          sendSignal(child, 'SIGKILL', Boolean(job.detached));
          destroyPipes(child);
        }
      }, 600);
      if (t && typeof t.unref === 'function') t.unref();
      if (typeof child.once === 'function') {
        const stopTimer = () => clearTimeout(t);
        child.once('exit', stopTimer);
        child.once('close', stopTimer);
      }
    }
    return { ok: true, notice: `Cancelling code index${job.name ? ` for ${job.name}` : ''}…` };
  }

  async function clearLocalIndex(absPathOrName, workspaceRoot, deps) {
    if (activeJob) {
      return { ok: false, notice: 'Cannot clear local index while an index build is running.' };
    }
    const d = deps || {};
    const logger = pickLogger(d);
    let name = '';
    if (workspaceRoot) {
      const named = await indexNameForAsync(absPathOrName, workspaceRoot);
      if (!named.ok) return { ok: false, notice: named.error || 'Folder is outside the workspace.' };
      name = named.name;
    } else {
      name = String(absPathOrName || '').trim();
    }
    if (!NAME_RE.test(name)) {
      return { ok: false, notice: 'Invalid local index name.' };
    }
    const run = d.run || defaultRun;
    const res = await run(['clear', '--name', name], {
      timeoutMs: d.timeoutMs || 20000,
      toolPath: d.toolPath || defaultToolPath,
      indexRoot: d.indexRoot || cfgIndexRoot,
      cwd: workspaceRoot || defaultWorkspaceRoot || os.homedir(),
      signal: d.signal,
    });
    if (!res || !res.ok) {
      const err = redact((res && (res.stderr || res.stdout)) || 'Could not clear local index.', 300);
      logMessage(logger, 'warn', `Clear local index failed for ${name}: ${err}`);
      return { ok: false, notice: `Could not clear local index: ${err}`, name };
    }
    return { ok: true, notice: `Cleared local index "${name}".`, name };
  }

  async function startProxy(opts) {
    if (startProxyInFlight) return startProxyInFlight;
    const task = (async () => {
    const options = opts || {};
    const logger = pickLogger(options);
    const current = await proxyHealth({ fresh: true, fetchImpl: options.fetchImpl });
    if (current.up) {
      return { ok: true, alreadyRunning: true, health: current, notice: 'Embedding proxy is already running.' };
    }
    // Always use server-locked cfgProxyScript (never caller-supplied script path).
    const script = path.resolve(cfgProxyScript);
    try {
      const st = await fs.promises.lstat(script);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, health: current, notice: 'Refused to start proxy: script is not a regular file.' };
      }
    } catch (_) {
      return { ok: false, health: current, notice: `Embedding proxy script not found at ${script}.` };
    }

    let logFd = null;
    try {
      const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
        | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
      logFd = fs.openSync(cfgProxyLogPath, openFlags, 0o600);
    } catch (_) {
      logFd = null;
    }

    let child;
    let exitedEarly = false;
    try {
      child = spawnImpl('python3', [script], {
        cwd: path.dirname(script),
        env: process.env,
        detached: true,
        stdio: ['ignore', logFd !== null ? logFd : 'ignore', logFd !== null ? logFd : 'ignore'],
      });
      if (child && typeof child.once === 'function') {
        child.once('exit', () => { exitedEarly = true; });
        child.once('error', () => { exitedEarly = true; });
      }
      if (child && typeof child.unref === 'function') child.unref();
    } catch (err) {
      const msg = redact((err && err.message) || String(err), 300);
      logMessage(logger, 'warn', `Failed to start embedding proxy: ${msg}`);
      return { ok: false, health: current, notice: `Could not start embedding proxy: ${msg}` };
    } finally {
      if (logFd !== null) {
        try { fs.closeSync(logFd); } catch (_) { /* ignore */ }
      }
    }

    const waitMs = typeof options.waitMs === 'number' ? options.waitMs : 4000;
    const deadline = Date.now() + Math.max(200, waitMs);
    let latest = emptyHealth();
    while (Date.now() < deadline) {
      latest = await proxyHealth({ fresh: true, fetchImpl: options.fetchImpl, timeoutMs: 1200 });
      if (latest.up) {
        return { ok: true, alreadyRunning: false, health: latest, notice: 'Embedding proxy started.' };
      }
      if (exitedEarly) break;
      await new Promise((r) => setTimeout(r, 180));
    }
    return {
      ok: false,
      health: latest,
      notice: `Embedding proxy did not become healthy at ${proxyUrl}/healthz. Check ${cfgProxyLogPath}.`,
    };
    })();
    startProxyInFlight = task;
    try {
      return await task;
    } finally {
      if (startProxyInFlight === task) startProxyInFlight = null;
    }
  }

  async function stopProxy(opts) {
    if (stopProxyInFlight) return stopProxyInFlight;
    const task = (async () => {
    const options = opts || {};
    const logger = pickLogger(options);
    const current = await proxyHealth({ fresh: true, fetchImpl: options.fetchImpl });
    if (!current.up) {
      return { ok: true, alreadyStopped: true, health: current, notice: 'Embedding proxy is not running.' };
    }
    const pid = Number(current.pid);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return { ok: false, health: current, notice: 'Could not verify embedding proxy PID from /healthz.' };
    }
    const cmdline = readCmdlineImpl
      ? await readCmdlineImpl(pid)
      : await readProcessCommandLine(pid, runProcess);
    if (!matchesProxyIdentity(cmdline, cfgProxyScript)) {
      logMessage(logger, 'warn', `Refused to stop PID ${pid}: command line did not match embedding proxy.`);
      return { ok: false, health: current, notice: `Refused to stop PID ${pid}: process identity did not match embedding proxy.` };
    }
    try {
      killImpl(pid, 'SIGTERM');
    } catch (err) {
      if (!err || err.code !== 'ESRCH') {
        const msg = redact((err && err.message) || String(err), 200);
        return { ok: false, health: current, notice: `Could not stop embedding proxy (PID ${pid}): ${msg}` };
      }
    }
    const waitMs = typeof options.waitMs === 'number' ? options.waitMs : 3000;
    const deadline = Date.now() + Math.max(200, waitMs);
    let latest = current;
    while (Date.now() < deadline) {
      latest = await proxyHealth({ fresh: true, fetchImpl: options.fetchImpl, timeoutMs: 1000 });
      if (!latest.up) {
        return { ok: true, alreadyStopped: false, health: latest, notice: 'Embedding proxy stopped.' };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, health: latest, notice: `Embedding proxy (PID ${pid}) is still responding after SIGTERM.` };
    })();
    stopProxyInFlight = task;
    try {
      return await task;
    } finally {
      if (stopProxyInFlight === task) stopProxyInFlight = null;
    }
  }

  function isIndexing() {
    return Boolean(activeJob);
  }

  function getProgress() {
    return activeJob && activeJob.progress ? { ...activeJob.progress } : null;
  }

  function dispose() {
    if (activeJob) activeJob.cancelled = true;
    activeJob = null;
    healthInFlight = null;
    healthMemo = { at: 0, health: emptyHealth() };
    kiloStatsCache.clear();
    kiloInspectInFlight.clear();
    kiloListCache.clear();
    kiloListInFlight.clear();

    const waitList = [];

    const waitForChildTermination = (child, detached, graceMs) => {
      if (!child) return Promise.resolve();
      sendSignal(child, 'SIGTERM', detached);
      if (child.exitCode !== null || child.signalCode !== null || typeof child.once !== 'function') {
        destroyPipes(child);
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        let settled = false;
        let killTimer = null;
        let hardTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (killTimer) { clearTimeout(killTimer); killTimer = null; }
          if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
          destroyPipes(child);
          resolve();
        };
        killTimer = setTimeout(() => {
          killTimer = null;
          sendSignal(child, 'SIGKILL', detached);
          destroyPipes(child);
          hardTimer = setTimeout(finish, 250);
          if (hardTimer && typeof hardTimer.unref === 'function') hardTimer.unref();
        }, graceMs);
        if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
        child.once('close', finish);
        child.once('exit', finish);
      });
    };

    const childWaitMap = new Map();
    for (const entry of Array.from(activeChildren)) {
      activeChildren.delete(entry);
      const child = entry && entry.child;
      if (!child) continue;
      const p = waitForChildTermination(child, Boolean(entry.detached), 500);
      childWaitMap.set(child, p);
      waitList.push(p);
    }

    for (const held of Array.from(heldLocks)) {
      heldLocks.delete(held);
      held.cancelled = true;
      const child = held.child;
      const childDone = child
        ? (childWaitMap.get(child) || waitForChildTermination(child, Boolean(held.detached), 500))
        : Promise.resolve();
      waitList.push(
        childDone.finally(() => releaseLock(held.indexRoot, held.lockId).catch(() => {}))
      );
    }

    if (!waitList.length) return Promise.resolve();
    let capTimer = null;
    return Promise.race([
      Promise.allSettled(waitList),
      new Promise((resolve) => {
        capTimer = setTimeout(resolve, DISPOSE_TIMEOUT_MS);
        if (capTimer && typeof capTimer.unref === 'function') capTimer.unref();
      }),
    ]).finally(() => {
      if (capTimer) { clearTimeout(capTimer); capTimer = null; }
    });
  }

  return {
    TOOL_PATH: defaultToolPath,
    INDEX_ROOT: cfgIndexRoot,
    KILO_QUERY: cfgKiloQuery,
    PROXY_SCRIPT: cfgProxyScript,
    get KILO_LANCE_ROOT() { return defaultKiloLanceRoot(); },
    PROXY_URL: proxyUrl,
    PROXY_START_CMD,
    PROXY_START_HINT,
    EMBEDDING_SOURCES,
    AUTO_HINT_MODES,
    EXPECTED_DIM,
    MIN_SEARCH_LIMIT,
    MAX_SEARCH_LIMIT,
    QUERY_LIMIT,
    QUERY_MIN_SCORE,
    INDEX_TIMEOUT_MS,
    clampLimit,
    clampMinScore,
    normalizeEmbeddingSource,
    normalizeAutoHint,
    isValidKiloDbName,
    redact,
    shellQuote,
    pathHash,
    findKiloIndex,
    indexNameFor,
    indexNameForAsync,
    readManifest,
    manifestMatches,
    lockBusy,
    parseSearchResults,
    parseIndexProgressLine,
    matchesProxyIdentity,
    resolveNodeBin,
    runProcess,
    proxyHealth,
    proxyHealthy,
    listKiloDatabases,
    formatStatus,
    buildHint,
    describeTarget,
    queryIndex,
    beginIndex,
    cancelIndex,
    clearLocalIndex,
    startProxy,
    stopProxy,
    isIndexing,
    getProgress,
    dispose,
  };
}

const defaultClient = createSemanticClient();

module.exports = {
  TOOL_PATH,
  INDEX_ROOT,
  KILO_QUERY,
  PROXY_SCRIPT,
  get KILO_LANCE_ROOT() { return defaultKiloLanceRoot(); },
  PROXY_URL,
  PROXY_START_CMD,
  PROXY_START_HINT,
  EMBEDDING_SOURCES,
  AUTO_HINT_MODES,
  EXPECTED_DIM,
  MIN_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  QUERY_LIMIT,
  QUERY_MIN_SCORE,
  INDEX_TIMEOUT_MS,
  createSemanticClient,
  clampLimit,
  clampMinScore,
  normalizeEmbeddingSource,
  normalizeAutoHint,
  isValidKiloDbName,
  redact,
  shellQuote,
  pathHash,
  findKiloIndex,
  indexNameFor,
  indexNameForAsync,
  readManifest,
  manifestMatches,
  lockBusy,
  parseSearchResults,
  parseIndexProgressLine,
  matchesProxyIdentity,
  formatStatus,
  buildHint,
  resolveNodeBin: (...args) => defaultClient.resolveNodeBin(...args),
  runProcess: (...args) => defaultClient.runProcess(...args),
  proxyHealth: (...args) => defaultClient.proxyHealth(...args),
  proxyHealthy: (...args) => defaultClient.proxyHealthy(...args),
  listKiloDatabases: (...args) => defaultClient.listKiloDatabases(...args),
  describeTarget: (...args) => defaultClient.describeTarget(...args),
  queryIndex: (...args) => defaultClient.queryIndex(...args),
  beginIndex: (...args) => defaultClient.beginIndex(...args),
  cancelIndex: (...args) => defaultClient.cancelIndex(...args),
  clearLocalIndex: (...args) => defaultClient.clearLocalIndex(...args),
  startProxy: (...args) => defaultClient.startProxy(...args),
  stopProxy: (...args) => defaultClient.stopProxy(...args),
  isIndexing: () => defaultClient.isIndexing(),
  getProgress: () => defaultClient.getProgress(),
  dispose: () => defaultClient.dispose(),
};
