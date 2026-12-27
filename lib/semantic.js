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
const PROXY_URL = 'http://127.0.0.1:8311';
const PROXY_START_HINT = 'python3 .agent-tools/semantic-search/embedding-proxy/proxy.py';
const EXPECTED_DIM = 1024;
const QUERY_LIMIT = 8;
const QUERY_MIN_SCORE = 0.35;
const HEALTH_TIMEOUT_MS = 3000;
const HEALTH_MEMO_MS = 15000;
const KILO_STATS_MEMO_MS = 60000;
const QUERY_TIMEOUT_MS = 120000;
const INDEX_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 1500;
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;
const MAX_QUESTION_LEN = 500;
const MAX_SYMLINK_HOPS = 40;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

function defaultKiloLanceRoot() {
  return process.env.KILO_LANCE_ROOT
    || path.join(os.homedir(), '.local', 'state', 'kilo', 'indexing', 'lancedb');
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
  if (abs === ws) return { ok: true, name: 'workspace', root: abs, workspaceRoot: ws };
  const rel = path.relative(ws, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, error: 'Folder is outside the workspace.' };
  }
  const name = rel.split(path.sep).join('-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  if (!NAME_RE.test(name)) return { ok: false, error: 'Could not name this folder index.' };
  return { ok: true, name, root: abs, workspaceRoot: ws };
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
  const hash = pathHash(absPath);
  const needle = `-${hash}-`;
  const hits = [];
  for (const name of names) {
    if (!name.includes(needle)) continue;
    const dir = path.join(root, name);
    const vector = path.join(dir, 'vector.lance');
    let st;
    try {
      st = await fs.promises.stat(vector);
    } catch (_) {
      continue;
    }
    if (!st.isDirectory()) continue;
    hits.push({ dir, mtimeMs: st.mtimeMs, indexedAt: st.mtime.toISOString() });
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
  const proxyNote = status.proxyUp ? '' : ' Embedding proxy is down, so search is paused.';
  if (status.source === 'kilo-skip') {
    const dimNote = status.foundDim ? ` (${status.foundDim}-dim, expected ${EXPECTED_DIM})` : '';
    return `Shared Kilo index uses a different embedding size${dimNote}. Not rebuilding it.${proxyNote}`;
  }
  if (status.source === 'kilo-unreadable') {
    return `Shared Kilo index is on disk but could not be read. Not rebuilding it.${proxyNote}`;
  }
  if (!status.ready) {
    if (!status.proxyUp) return 'Embedding proxy is down. Search is unavailable.';
    return 'Not indexed. Refresh builds this folder.';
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

function buildHint(status, toolPath, kiloQueryPath) {
  if (!status || !status.proxyUp || !status.ready || !status.name) return '';
  if (CTRL_CHAR_RE.test(String(status.name)) || CTRL_CHAR_RE.test(String(status.root || ''))) return '';
  if (status.source === 'kilo') {
    const kq = kiloQueryPath || KILO_QUERY;
    const quotedHelper = shellQuote(kq);
    const quotedRoot = shellQuote(status.root);
    if (!quotedHelper || !quotedRoot) return '';
    return `[Code search] Shared Kilo index "${status.name}" is ready. Run: node ${quotedHelper} --limit ${QUERY_LIMIT} --min-score ${QUERY_MIN_SCORE} -- ${quotedRoot} "question". Then open the named files. The index is a search aid. Other workspace projects stay available.\n\n`;
  }
  const tool = toolPath || TOOL_PATH;
  const quotedTool = shellQuote(tool);
  const quotedName = shellQuote(status.name);
  if (!quotedTool || !quotedName) return '';
  return `[Code search] Index "${status.name}" is ready. Run: python3 ${quotedTool} query --limit ${QUERY_LIMIT} --min-score ${QUERY_MIN_SCORE} -- ${quotedName} "question". Then open the named files. The index is a search aid. Other workspace projects stay available.\n\n`;
}

function formatQueryOutput(stdout) {
  const text = redact(stdout, 4000).trim();
  if (!text) return 'No matches.';
  if (text === 'index is empty') return 'Index is empty. Refresh to rebuild it.';
  return text;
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

function createSemanticClient(clientOpts) {
  const cfg = clientOpts || {};
  const defaultToolPath = cfg.toolPath || TOOL_PATH;
  const cfgIndexRoot = cfg.indexRoot || INDEX_ROOT;
  const cfgKiloQuery = cfg.kiloQueryPath || KILO_QUERY;
  const defaultKiloRoot = cfg.kiloRoot || undefined;
  const proxyUrl = cfg.proxyUrl || PROXY_URL;
  const defaultWorkspaceRoot = cfg.workspaceRoot || '';
  const defaultLogger = cfg.logger || null;
  const spawnImpl = cfg.spawn || spawn;

  let activeJob = null;
  let healthMemo = { at: 0, ok: false };
  let healthInFlight = null;
  const kiloStatsCache = new Map();
  const kiloInspectInFlight = new Map();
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
    const cwd = await resolveSafeCwdAsync(options.cwd);

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timeoutTimer = null;
      let killTimer = null;
      let fallbackTimer = null;
      let child;

      const entry = { child: null, detached, killTimer: null };

      const done = (result) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
        activeChildren.delete(entry);
        resolve(result);
      };

      try {
        child = spawnImpl(bin, args, {
          cwd,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached,
        });
      } catch (err) {
        done({
          ok: false,
          code: -1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: redact(err && err.message),
        });
        return;
      }

      entry.child = child;
      activeChildren.add(entry);
      if (typeof options.onSpawn === 'function') {
        try { options.onSpawn(child); } catch (_) { /* ignore */ }
      }

      let stdout = '';
      let stderr = '';
      const cap = 200000;
      if (child.stdout) {
        child.stdout.on('data', (buf) => {
          if (stdout.length < cap) stdout += buf.toString();
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (buf) => {
          if (stderr.length < cap) stderr += buf.toString();
        });
      }

      const finish = (code, signal, errText) => {
        const finalErr = errText || (timedOut ? `Process timed out after ${timeoutMs}ms` : stderr);
        done({
          ok: !timedOut && code === 0 && !signal,
          code: code == null ? -1 : code,
          signal: signal || null,
          timedOut,
          stdout: redact(stdout),
          stderr: redact(finalErr),
        });
      };

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          sendSignal(child, 'SIGTERM', detached);
          killTimer = setTimeout(() => {
            sendSignal(child, 'SIGKILL', detached);
            destroyPipes(child);
            fallbackTimer = setTimeout(() => {
              finish(null, 'SIGKILL', `Process timed out after ${timeoutMs}ms`);
            }, 300);
            if (fallbackTimer && typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
          }, killGraceMs);
          if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
        }, timeoutMs);
        if (timeoutTimer && typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
      }

      child.on('error', (err) => finish(-1, null, err && err.message));
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  async function proxyHealthy(fetchImplOrOpts, timeoutMsArg, optsArg) {
    let fetchImpl = null;
    let timeoutMs = HEALTH_TIMEOUT_MS;
    let fresh = false;

    if (fetchImplOrOpts && typeof fetchImplOrOpts === 'object') {
      fetchImpl = fetchImplOrOpts.fetchImpl || null;
      timeoutMs = fetchImplOrOpts.timeoutMs || HEALTH_TIMEOUT_MS;
      fresh = Boolean(fetchImplOrOpts.fresh);
    } else {
      fetchImpl = typeof fetchImplOrOpts === 'function' ? fetchImplOrOpts : null;
      timeoutMs = timeoutMsArg || HEALTH_TIMEOUT_MS;
      fresh = Boolean(optsArg && optsArg.fresh);
    }

    const fn = fetchImpl || cfg.fetchImpl || global.fetch;
    const useMemo = !fetchImpl;
    const now = Date.now();
    if (useMemo && !fresh && now - healthMemo.at < HEALTH_MEMO_MS) return healthMemo.ok;
    if (useMemo && !fresh && healthInFlight) return healthInFlight;
    if (typeof fn !== 'function') {
      if (useMemo) healthMemo = { at: now, ok: false };
      return false;
    }

    const probe = (async () => {
      let ok = false;
      try {
        const res = await fn(`${proxyUrl}/healthz`, {
          signal: AbortSignal.timeout(timeoutMs || HEALTH_TIMEOUT_MS),
        });
        ok = Boolean(res && res.ok);
      } catch (_) {
        ok = false;
      }
      if (useMemo) healthMemo = { at: Date.now(), ok };
      return ok;
    })();

    if (useMemo && !fresh) {
      healthInFlight = probe;
      try {
        return await probe;
      } finally {
        if (healthInFlight === probe) healthInFlight = null;
      }
    }
    return probe;
  }

  async function defaultKiloInspect(absPath, opts) {
    const options = opts || {};
    const kiloQueryPath = options.kiloQueryPath || cfgKiloQuery;
    const kiloRoot = options.kiloRoot || defaultKiloRoot;
    const key = path.resolve(String(absPath || ''));
    const cacheKey = `${kiloRoot || ''}::${key}`;
    const hit = kiloStatsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < KILO_STATS_MEMO_MS) return hit.info;
    const inFlight = kiloInspectInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const task = (async () => {
      if (!(await fileExistsAsync(kiloQueryPath))) {
        throw new Error(`Kilo query helper not found at ${kiloQueryPath}.`);
      }
      const nodeBin = await resolveNodeBin();
      const args = [kiloQueryPath, '--stats'];
      if (kiloRoot) args.push('--kilo-root', kiloRoot);
      args.push('--', key);
      const res = await runProcess(nodeBin, args, {
        cwd: options.cwd || defaultWorkspaceRoot || key,
        timeoutMs: 20000,
      });
      if (!res || !res.ok) throw new Error((res && res.stderr) || 'Could not read the Kilo index.');
      const line = String(res.stdout || '').trim().split('\n').filter(Boolean).pop();
      const info = JSON.parse(line || '');
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        throw new Error('Could not read the Kilo index.');
      }
      kiloStatsCache.set(cacheKey, { at: Date.now(), info });
      return info;
    })();

    kiloInspectInFlight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (kiloInspectInFlight.get(cacheKey) === task) kiloInspectInFlight.delete(cacheKey);
    }
  }

  async function defaultKiloSearch(absPath, question, opts) {
    const options = opts || {};
    const kiloQueryPath = options.kiloQueryPath || cfgKiloQuery;
    const kiloRoot = options.kiloRoot || defaultKiloRoot;
    if (!(await fileExistsAsync(kiloQueryPath))) {
      throw new Error(`Kilo query helper not found at ${kiloQueryPath}.`);
    }
    const limit = options.limit || QUERY_LIMIT;
    const minScore = options.minScore == null ? QUERY_MIN_SCORE : options.minScore;
    const nodeBin = await resolveNodeBin();
    const args = [
      kiloQueryPath,
      '--limit', String(limit),
      '--min-score', String(minScore),
    ];
    if (kiloRoot) args.push('--kilo-root', kiloRoot);
    args.push('--', path.resolve(String(absPath || '')), String(question || ''));
    const res = await runProcess(nodeBin, args, {
      cwd: options.cwd || defaultWorkspaceRoot || path.resolve(String(absPath || '')),
      timeoutMs: options.timeoutMs || QUERY_TIMEOUT_MS,
    });
    if (!res || !res.ok) throw new Error((res && (res.stderr || res.stdout)) || 'Search failed.');
    return res.stdout;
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
          });
      const dim = info && Number(info.dim);
      if (dim === EXPECTED_DIM) {
        return {
          ready: true,
          source: 'kilo',
          scope,
          root: targetRoot,
          blocks: Number(info.blocks) || 0,
          indexedAt: String((info && info.indexedAt) || kilo.indexedAt || ''),
          foundDim: dim,
          detail: '',
        };
      }
      if (info && dim && dim !== EXPECTED_DIM) {
        const detail = `Shared Kilo index at ${targetRoot} uses ${dim}-dimensional embeddings (expected ${EXPECTED_DIM}).`;
        logMessage(logger, 'warn', detail);
        return {
          ready: false,
          source: 'kilo-skip',
          scope,
          root: targetRoot,
          blocks: 0,
          indexedAt: String((info && info.indexedAt) || kilo.indexedAt || ''),
          foundDim: dim,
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
        blocks: 0,
        indexedAt: kilo.indexedAt || '',
        foundDim: 0,
        detail,
      };
    } catch (err) {
      const errMsg = redact((err && err.message) || String(err), 300);
      const detail = `Could not read shared Kilo index: ${errMsg}`;
      logMessage(logger, 'warn', detail);
      return {
        ready: false,
        source: 'kilo-unreadable',
        scope,
        root: targetRoot,
        blocks: 0,
        indexedAt: kilo.indexedAt || '',
        foundDim: 0,
        detail,
      };
    }
  }

  async function attachKilo(base, root, workspaceRoot, deps, logger) {
    const primary = await inspectKiloCandidate(root, 'folder', deps, logger);
    if (primary && primary.ready) {
      Object.assign(base, primary);
      return;
    }
    // Workspace-root fallback: if the focused folder has no usable dedicated
    // Kilo index, check whether the enclosing workspace root has a shared one.
    if (workspaceRoot && workspaceRoot !== root) {
      const wsCandidate = await inspectKiloCandidate(workspaceRoot, 'workspace', deps, logger);
      if (wsCandidate && wsCandidate.ready) {
        Object.assign(base, wsCandidate);
        base.name = 'workspace';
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
    return `Start proxy: ${PROXY_START_HINT} (${proxyUrl}/healthz)`;
  }

  async function describeTarget(absPath, workspaceRoot, deps) {
    const d = deps || {};
    const logger = pickLogger(d);
    const proxyUp = await proxyHealthy(d.fetchImpl, d.healthTimeoutMs, { fresh: Boolean(d.freshProxy) });
    const named = await indexNameForAsync(absPath, workspaceRoot);
    const base = {
      ok: Boolean(named.ok),
      proxyUp,
      ready: false,
      name: named.ok ? named.name : '',
      root: named.ok ? named.root : '',
      scope: 'folder',
      blocks: 0,
      indexedAt: '',
      source: '',
      foundDim: 0,
      detail: '',
      summary: '',
      hint: '',
    };
    if (!named.ok) {
      base.ok = false;
      base.summary = named.error || 'Folder is outside the workspace.';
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
    if (manifest && (await manifestMatches(manifest, named.root))) {
      base.ready = true;
      base.source = 'local';
      base.blocks = Number(manifest.blocks) || 0;
      base.indexedAt = String(manifest.indexed_at || '');
    } else if (!d.indexRoot) {
      await attachKilo(base, named.root, named.workspaceRoot, { ...d, workspaceRoot: named.workspaceRoot }, logger);
    }
    if (!proxyUp) {
      const recovery = proxyRecoveryDetail();
      base.detail = base.detail ? `${base.detail} ${recovery}` : recovery;
    }
    base.summary = formatStatus(base);
    base.hint = buildHint(base, d.toolPath || defaultToolPath, d.kiloQueryPath || cfgKiloQuery);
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
        stdout: '',
        stderr: `Semantic search tool not found at ${toolPath}.`,
      };
    }
    return runProcess('python3', [toolPath, ...args], {
      cwd: options.cwd || defaultWorkspaceRoot || os.homedir(),
      timeoutMs: options.timeoutMs,
      onSpawn: options.onSpawn,
    });
  }

  async function queryIndex(absPath, workspaceRoot, question, deps) {
    if (activeJob) return { ok: false, notice: 'An index is running. Search when it finishes.' };
    const d = deps || {};
    const logger = pickLogger(d);
    const status = await describeTarget(absPath, workspaceRoot, { ...d, freshProxy: true });
    if (!status.proxyUp || !status.ok) {
      const detail = !status.proxyUp && status.detail ? ` ${status.detail}` : '';
      return { ok: false, notice: `${status.summary || 'Search is unavailable.'}${detail}`.trim() };
    }
    const q = String(question || '').replace(/\u0000/g, '').trim();
    if (!q) return { ok: false, notice: 'Usage: /search <question>' };
    if (!status.ready) {
      if (status.source === 'kilo' || status.source === 'kilo-unreadable' || status.source === 'kilo-skip') {
        const extra = status.detail ? ` ${status.detail}` : '';
        return { ok: false, notice: `${status.summary || 'The shared Kilo index could not be searched.'}${extra}`.trim() };
      }
      return { ok: false, notice: 'Not indexed. Press Refresh to build this folder.' };
    }
    if (q.length > MAX_QUESTION_LEN) {
      return { ok: false, notice: `Search question is too long (max ${MAX_QUESTION_LEN} characters).` };
    }
    if (status.source === 'kilo') {
      const search = d.kiloSearch || defaultKiloSearch;
      try {
        const text = await search(status.root, q, {
          limit: QUERY_LIMIT,
          minScore: QUERY_MIN_SCORE,
          kiloRoot: d.kiloRoot || defaultKiloRoot,
          kiloQueryPath: d.kiloQueryPath || cfgKiloQuery,
          cwd: workspaceRoot || status.root,
          timeoutMs: d.queryTimeoutMs || QUERY_TIMEOUT_MS,
        });
        return { ok: true, notice: formatQueryOutput(text), name: status.name };
      } catch (err) {
        const msg = redact((err && err.message) || String(err), 400);
        logMessage(logger, 'warn', `Kilo code search failed: ${msg}`);
        return { ok: false, notice: `Search failed: ${msg}` };
      }
    }
    const run = d.run || defaultRun;
    const res = await run([
      'query', '--limit', String(QUERY_LIMIT), '--min-score', String(QUERY_MIN_SCORE), '--', status.name, q,
    ], {
      timeoutMs: d.queryTimeoutMs || QUERY_TIMEOUT_MS,
      toolPath: d.toolPath || defaultToolPath,
      cwd: workspaceRoot || status.root,
    });
    if (!res || !res.ok) {
      const err = redact((res && (res.stderr || res.stdout)) || 'Search failed.', 400);
      logMessage(logger, 'warn', `Local code search failed: ${err}`);
      return { ok: false, notice: `Search failed: ${err}` };
    }
    return { ok: true, notice: formatQueryOutput(res.stdout), name: status.name };
  }

  async function beginIndex(absPath, workspaceRoot, deps) {
    if (activeJob) return { ok: false, notice: 'An index is already running.', promise: null };
    activeJob = { name: '' };
    const d = deps || {};
    const logger = pickLogger(d);
    try {
      const status = await describeTarget(absPath, workspaceRoot, { ...d, freshProxy: true });
      if (!status.proxyUp || !status.ok) {
        activeJob = null;
        const detail = !status.proxyUp && status.detail ? ` ${status.detail}` : '';
        return { ok: false, notice: `${status.summary || 'Search is unavailable.'}${detail}`.trim(), promise: null };
      }
      if (status.source === 'kilo') {
        activeJob = null;
        return {
          ok: true,
          notice: 'Using the shared Kilo index. Not rebuilding it.',
          promise: null,
          name: status.name,
        };
      }
      if (status.source === 'kilo-unreadable' || status.source === 'kilo-skip') {
        activeJob = null;
        const extra = status.detail ? ` ${status.detail}` : '';
        return {
          ok: false,
          notice: `${status.summary || 'The shared Kilo index is already on disk. Not rebuilding it.'}${extra}`.trim(),
          promise: null,
          name: status.name,
        };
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
      activeJob = { name: status.name };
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
        .then(() => run(['index', '--name', status.name, '--', status.root], {
          timeoutMs: indexTimeoutMs,
          toolPath: d.toolPath || defaultToolPath,
          cwd: workspaceRoot || status.root,
          onSpawn: (child) => {
            heldEntry.child = child || null;
            if (child && Number.isInteger(child.pid) && child.pid > 0) {
              lockUpdate = lockUpdate
                .then(() => updateLockChildPid(indexRoot, lockRes.lockId, child.pid, isLockCancelledOrReleased))
                .catch(() => {});
            }
          },
        }))
        .then((res) => {
          if (!res || !res.ok) {
            const rawErr = redact((res && (res.stderr || res.stdout)) || 'unknown error', 400);
            const cleanErr = stripIndexFailedPrefix(rawErr) || 'unknown error';
            logMessage(logger, 'error', `Code index failed for ${status.name}: ${cleanErr}`);
            return { ok: false, notice: `Code index failed: ${cleanErr}` };
          }
          return { ok: true, notice: `Code index finished for ${status.name}.` };
        })
        .catch((err) => {
          const cleanErr = stripIndexFailedPrefix(redact((err && err.message) || String(err), 400)) || 'unknown error';
          logMessage(logger, 'error', `Code index threw for ${status.name}: ${cleanErr}`);
          return { ok: false, notice: `Code index failed: ${cleanErr}` };
        })
        .finally(async () => {
          lockReleased = true;
          await lockUpdate.catch(() => {});
          activeJob = null;
          heldLocks.delete(heldEntry);
          await releaseLock(indexRoot, lockRes.lockId);
        });
      return {
        ok: true,
        notice: `Indexing ${status.name}. This spends embedding money and can take a while.`,
        promise,
        name: status.name,
      };
    } catch (err) {
      activeJob = null;
      const cleanErr = stripIndexFailedPrefix(redact((err && err.message) || String(err), 400)) || 'unknown error';
      logMessage(logger, 'error', `Code index setup failed: ${cleanErr}`);
      return { ok: false, notice: `Code index failed: ${cleanErr}`, promise: null };
    }
  }

  function isIndexing() {
    return Boolean(activeJob);
  }

  function dispose() {
    activeJob = null;
    healthInFlight = null;
    healthMemo = { at: 0, ok: false };
    kiloStatsCache.clear();
    kiloInspectInFlight.clear();

    for (const entry of Array.from(activeChildren)) {
      activeChildren.delete(entry);
      const child = entry && entry.child;
      if (!child) continue;
      sendSignal(child, 'SIGTERM', Boolean(entry.detached));
      const t = setTimeout(() => {
        sendSignal(child, 'SIGKILL', Boolean(entry.detached));
        destroyPipes(child);
      }, 500);
      if (t && typeof t.unref === 'function') t.unref();
      if (typeof child.once === 'function') {
        const clearEscalation = () => clearTimeout(t);
        child.once('close', clearEscalation);
        child.once('exit', clearEscalation);
      }
    }

    for (const held of Array.from(heldLocks)) {
      heldLocks.delete(held);
      held.cancelled = true;
      const child = held.child;
      const unlinkAfterExit = () => {
        releaseLock(held.indexRoot, held.lockId).catch(() => {});
      };
      if (!child || child.exitCode !== null || child.signalCode !== null || typeof child.once !== 'function') {
        unlinkAfterExit();
      } else {
        let done = false;
        const onExited = () => {
          if (done) return;
          done = true;
          clearTimeout(lockTimer);
          unlinkAfterExit();
        };
        const lockTimer = setTimeout(() => {
          sendSignal(child, 'SIGKILL', Boolean(held.detached));
          destroyPipes(child);
          onExited();
        }, 600);
        if (lockTimer && typeof lockTimer.unref === 'function') lockTimer.unref();
        child.once('close', onExited);
        child.once('exit', onExited);
      }
    }
  }

  return {
    TOOL_PATH: defaultToolPath,
    INDEX_ROOT: cfgIndexRoot,
    KILO_QUERY: cfgKiloQuery,
    get KILO_LANCE_ROOT() { return defaultKiloLanceRoot(); },
    PROXY_URL: proxyUrl,
    PROXY_START_HINT,
    EXPECTED_DIM,
    QUERY_LIMIT,
    QUERY_MIN_SCORE,
    INDEX_TIMEOUT_MS,
    redact,
    shellQuote,
    pathHash,
    findKiloIndex,
    indexNameFor,
    indexNameForAsync,
    readManifest,
    manifestMatches,
    lockBusy,
    resolveNodeBin,
    runProcess,
    proxyHealthy,
    formatStatus,
    buildHint,
    describeTarget,
    queryIndex,
    beginIndex,
    isIndexing,
    dispose,
  };
}

const defaultClient = createSemanticClient();

module.exports = {
  TOOL_PATH,
  INDEX_ROOT,
  KILO_QUERY,
  get KILO_LANCE_ROOT() { return defaultKiloLanceRoot(); },
  PROXY_URL,
  PROXY_START_HINT,
  EXPECTED_DIM,
  QUERY_LIMIT,
  QUERY_MIN_SCORE,
  INDEX_TIMEOUT_MS,
  createSemanticClient,
  redact,
  shellQuote,
  pathHash,
  findKiloIndex,
  indexNameFor,
  indexNameForAsync,
  readManifest,
  manifestMatches,
  lockBusy,
  formatStatus,
  buildHint,
  resolveNodeBin: (...args) => defaultClient.resolveNodeBin(...args),
  runProcess: (...args) => defaultClient.runProcess(...args),
  proxyHealthy: (...args) => defaultClient.proxyHealthy(...args),
  describeTarget: (...args) => defaultClient.describeTarget(...args),
  queryIndex: (...args) => defaultClient.queryIndex(...args),
  beginIndex: (...args) => defaultClient.beginIndex(...args),
  isIndexing: () => defaultClient.isIndexing(),
  dispose: () => defaultClient.dispose(),
};
