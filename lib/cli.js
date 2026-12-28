'use strict';

/**
 * Shared CLI utilities used by both the VS Code extension (`extension.js`) and
 * the local web server (`web/server.js`). Zero VS Code dependencies.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { parseExtraArgs, formatExtraArgs } = require('../media/extra-args');

const PERMISSION_MODES = [
  'bypassPermissions',
  'acceptEdits',
  'auto',
  'plan',
  'dontAsk',
  'default',
];

const REASONING_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'];
const TIMESTAMP_MODES = ['off', 'minimal', 'on'];

const SIGNED_OUT_RE = /\b(?:(?:not(?:\s+currently|\s+yet)?|no\s+longer|never|isn't|aren't)\s+(?:logged|signed)\s+in|not\s+authenticated|unauthenticated|logged\s+out|signed\s+out|auth(?:entication)?\s+(?:required|expired|failed))\b/i;
const SIGNED_IN_RE = /\b(?:you\s+are\s+)?(?:logged|signed)\s+in\b/i;

function expandHome(value, homeDir) {
  const s = String(value || '').trim();
  if (!s) return '';
  const home = homeDir || os.homedir();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(home, s.slice(2));
  }
  return s;
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function getPathEnvKey(env) {
  if (!env || typeof env !== 'object') return 'PATH';
  const existing = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return existing || 'PATH';
}

function resolveBinary(configuredPath, homeDir, envObj, platformOverride, workspaceCwd) {
  const home = homeDir || os.homedir();
  const configured = expandHome(configuredPath, home);
  if (configured) return configured;

  const platform = platformOverride || process.platform;
  const binNames = platform === 'win32' ? ['grok.exe', 'grok.cmd', 'grok'] : ['grok'];
  const preferredDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.grok', 'bin'),
  ];
  for (const dir of preferredDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExistingFile(candidate)) return candidate;
    }
  }

  // Resolve bare `grok` across absolute, non-cwd/non-workspace PATH segments to harden against cwd hijacking.
  const env = envObj || process.env;
  const pathKey = getPathEnvKey(env);
  const rawPath = typeof env[pathKey] === 'string' ? env[pathKey] : '';
  const delim = platform === 'win32' ? ';' : path.delimiter;
  const blockedDirs = new Set();
  const addBlocked = (dirPath) => {
    if (!dirPath) return;
    try {
      const resolved = platform === 'win32' ? path.win32.resolve(String(dirPath)) : path.resolve(String(dirPath));
      blockedDirs.add(platform === 'win32' ? resolved.toLowerCase() : resolved);
      try {
        const real = fs.realpathSync(resolved);
        blockedDirs.add(platform === 'win32' ? real.toLowerCase() : real);
      } catch (_) { /* ignore missing dir */ }
    } catch (_) { /* ignore */ }
  };
  try { addBlocked(process.cwd()); } catch (_) { /* ignore */ }
  if (workspaceCwd) addBlocked(workspaceCwd);

  for (const rawSeg of rawPath.split(delim)) {
    const seg = rawSeg.trim().replace(/^"(.*)"$/, '$1');
    if (!seg || seg === '.') continue;
    const isAbs = platform === 'win32'
      ? path.win32.isAbsolute(seg)
      : path.isAbsolute(seg);
    if (!isAbs) continue;
    const segResolved = platform === 'win32' ? path.win32.resolve(seg) : path.resolve(seg);
    const segKey = platform === 'win32' ? segResolved.toLowerCase() : segResolved;
    if (blockedDirs.has(segKey)) continue;
    let segRealKey = '';
    try {
      const real = fs.realpathSync(segResolved);
      segRealKey = platform === 'win32' ? real.toLowerCase() : real;
    } catch (_) { segRealKey = ''; }
    if (segRealKey && blockedDirs.has(segRealKey)) continue;
    for (const name of binNames) {
      const candidate = platform === 'win32' ? path.win32.join(seg, name) : path.join(seg, name);
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return 'grok';
}

function sanitizeEnvPathAndLocale(homeDir, baseEnv, platformOverride) {
  const home = homeDir || os.homedir();
  const env = Object.assign({}, baseEnv || process.env);
  const platform = platformOverride || process.platform;
  const delim = platform === 'win32' ? ';' : path.delimiter;
  const pathKey = getPathEnvKey(env);
  const extras = [path.join(home, '.local', 'bin'), path.join(home, '.grok', 'bin')];
  const rawPath = typeof env[pathKey] === 'string' ? env[pathKey] : '';
  const kept = [];
  const seen = new Set();

  for (const extra of extras) {
    if (extra && !seen.has(extra)) {
      seen.add(extra);
      kept.push(extra);
    }
  }
  for (const rawSeg of rawPath.split(delim)) {
    const seg = rawSeg.trim().replace(/^"(.*)"$/, '$1');
    if (!seg || seg === '.') continue;
    const isAbs = platform === 'win32'
      ? path.win32.isAbsolute(seg)
      : path.isAbsolute(seg);
    if (!isAbs) continue;
    if (!seen.has(seg)) {
      seen.add(seg);
      kept.push(seg);
    }
  }
  env[pathKey] = kept.join(delim);

  const utf8Locale = platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const isAsciiOrEmpty = (v) => v === undefined || v === null || /^(?:|C|POSIX)$/i.test(String(v).trim());
  if (env.LC_ALL !== undefined && isAsciiOrEmpty(env.LC_ALL)) {
    env.LC_ALL = utf8Locale;
  }
  if (isAsciiOrEmpty(env.LANG)) {
    env.LANG = utf8Locale;
  }
  if (env.LC_CTYPE !== undefined) {
    if (isAsciiOrEmpty(env.LC_CTYPE)) env.LC_CTYPE = utf8Locale;
  } else if (env.LC_ALL === undefined && env.LANG === utf8Locale) {
    env.LC_CTYPE = utf8Locale;
  }
  return env;
}

function buildChildEnv(homeDir, baseEnv, platformOverride) {
  const env = sanitizeEnvPathAndLocale(homeDir, baseEnv, platformOverride);
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

function terminalEnv(homeDir, baseEnv, platformOverride) {
  return sanitizeEnvPathAndLocale(homeDir, baseEnv, platformOverride);
}

function redactSecrets(text) {
  return String(text || '')
    .replace(/\bsk-or-v1-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bpplx-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bxai-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bghp_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/([?&#](?:t|token|code|otp|api_key)=)[^&\s#'"<>)\]}]+/gi, '$1[REDACTED]')
    .replace(/(\bBearer\s+)[^\s'",;)}\]]+/gi, '$1[REDACTED]')
    .replace(/(\bapi[_-]?key["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, '$1[REDACTED]')
    .replace(/(\bX-Grok-(?:Token|CSRF)["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, '$1[REDACTED]')
    .replace(/(\bgrok_(?:sid|csrf)=)[^;\s,'"<>)\]}]+/gi, '$1[REDACTED]');
}

/**
 * `grok mcp list` prints `name: command-or-url` lines. Keep the name, transport,
 * and disabled flag. Drop command lines and URLs so secrets in env or queries
 * never reach the chat transcript.
 */
function summarizeMcpList(text) {
  const items = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:-]{0,80}):\s+(\S.*)$/);
    if (!match) continue;
    let detail = match[2].trim();
    const disabled = /\(disabled\)\s*$/i.test(detail);
    detail = detail.replace(/\s*\(disabled\)\s*$/i, '').trim();
    items.push({
      name: match[1],
      kind: /^https?:\/\//i.test(detail) ? 'http' : 'stdio',
      disabled,
    });
  }
  return items;
}

function formatMcpListNotice(stdout, errorText) {
  const items = summarizeMcpList(stdout);
  if (items.length) {
    const body = items.map((item) => `${item.name} (${item.kind}${item.disabled ? ', disabled' : ''})`).join(', ');
    return `MCP servers: ${body}. Grok turns load these from your grok MCP config.`;
  }
  const err = redactSecrets(String(errorText || '')).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (err) return `Could not list MCP servers. ${err}`;
  return 'No MCP servers are configured for Grok. Configure them in ~/.grok/config.toml or with `grok mcp add`.';
}

function shellQuote(value) {
  const s = String(value || '');
  if (!s) return "''";
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\"'\"'") + "'";
}

/**
 * Validates CLI argument values that are passed after flags like `-m`,
 * `--resume`, or `grok usage <sid>`. Rejects leading `-`, any leading/trailing
 * or embedded whitespace, and control characters so untrusted strings cannot
 * inject CLI flags.
 */
function isSafeCliValue(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s || value !== s || s.length > 256) return false;
  if (s.startsWith('-')) return false;
  if (/[\s\x00-\x1f\x7f]/.test(s)) return false;
  return true;
}

/**
 * Stricter validator for session IDs passed to `--resume` or `grok usage`:
 * rejects path separators (`/`, `\`) and traversal (`..`) in addition to
 * `isSafeCliValue`.
 */
function isSafeExternalUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  let u;
  try { u = new URL(trimmed); } catch (_) { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') {
    const host = String(u.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  }
  return false;
}

function isSafeSessionId(value) {
  if (!isSafeCliValue(value)) return false;
  if (/[/\\]/.test(value) || value.includes('..')) return false;
  return true;
}

function isSignedOutText(text) {
  return SIGNED_OUT_RE.test(String(text || ''));
}

function parseAuthFromLine(line) {
  const s = String(line || '');
  if (!s) return null;
  // Check negative phrases first so "Not logged in" never matches "logged in".
  if (SIGNED_OUT_RE.test(s)) return 'signed-out';
  if (SIGNED_IN_RE.test(s)) return 'signed-in';
  return null;
}

function parseModelsOutput(text) {
  const models = [];
  let defaultModel = '';
  let auth = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([*-])\s+(\S+)/);
    if (m) {
      models.push(m[2]);
      if (!defaultModel && m[1] === '*') defaultModel = m[2];
    }
    const lineAuth = parseAuthFromLine(line);
    if (lineAuth) auth = lineAuth;
  }
  return { models, defaultModel: defaultModel || models[0] || '', auth };
}

function parseVersionOutput(text) {
  const m = String(text || '').match(/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/);
  return m ? m[1] : '';
}

function formatExitMessage(code, signal) {
  if (typeof code === 'number') return `grok exited with code ${code}`;
  if (signal) return `grok terminated by signal ${signal}`;
  return 'grok exited unexpectedly';
}

async function readContextWindowFromCache(modelId, homeDir) {
  if (!modelId) return null;
  const home = homeDir || os.homedir();
  try {
    const raw = await fs.promises.readFile(path.join(home, '.grok', 'models_cache.json'), 'utf8');
    const d = JSON.parse(raw);
    const models = (d && d.models) || {};
    let info = models[modelId] && models[modelId].info;
    if (!info) {
      const base = String(modelId).replace(/-(build|build-fast|fast)$/i, '');
      info = models[base] && models[base].info;
      if (!info) {
        const key = Object.keys(models).find((k) => String(modelId).startsWith(k) || k.startsWith(base));
        if (key) info = models[key].info;
      }
    }
    return (info && typeof info.context_window === 'number' && info.context_window > 0)
      ? info.context_window
      : null;
  } catch (_) {
    return null;
  }
}

function sendSignal(proc, sig, detached) {
  if (!proc) return;
  if (detached && process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch (_) {
      // Fallback to direct proc.kill (e.g. ESRCH on group or test stub)
    }
  }
  try { proc.kill(sig); } catch (_) { /* ignore */ }
}

function hasExited(proc) {
  if (!proc) return true;
  return (proc.exitCode !== null && proc.exitCode !== undefined)
    || (proc.signalCode !== null && proc.signalCode !== undefined);
}

/**
 * Terminates a child process (and its process group when spawned detached on POSIX).
 * Uses exit/close listeners + exitCode/signalCode rather than `proc.killed` (which
 * Node sets immediately on SIGTERM, preventing SIGKILL escalation).
 */
function terminateProcess(proc, opts) {
  const graceMs = (opts && typeof opts.graceMs === 'number') ? opts.graceMs : 2000;
  const detached = Boolean(opts && opts.detached);
  if (!proc) return { cancel() {} };

  const hasGroup = detached && process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0;
  const stdioAlreadyDestroyed = Boolean(
    (opts && opts.ignoreClose)
    || (proc.stdout && proc.stdout.destroyed)
    || (proc.stderr && proc.stderr.destroyed)
  );
  let closed = false;
  let exited = hasExited(proc);
  let timer = null;

  const cleanup = () => {
    closed = true;
    exited = true;
    if (timer) { clearTimeout(timer); timer = null; }
  };

  if (typeof proc.once === 'function') {
    // For detached process groups, wait for `close` (all stdio FDs closed) before
    // cancelling SIGKILL escalation so a grandchild ignoring SIGTERM still gets killed
    // even after the process-group leader exits. If our stdio streams were already
    // destroyed (e.g., on detach), `close` fires immediately on leader exit without
    // proving grandchildren exited, so keep the group SIGKILL timer active.
    if (!hasGroup) {
      proc.once('exit', cleanup);
      proc.once('close', cleanup);
    } else {
      proc.once('exit', () => { exited = true; });
      if (!stdioAlreadyDestroyed) {
        proc.once('close', cleanup);
      }
    }
  }

  sendSignal(proc, 'SIGTERM', detached);

  if (!closed && (!exited || hasGroup)) {
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      if (hasGroup) {
        // Kill any surviving leader or grandchildren in the detached process group.
        sendSignal(proc, 'SIGKILL', true);
      } else if (!exited && !hasExited(proc)) {
        sendSignal(proc, 'SIGKILL', false);
      }
    }, graceMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    cancel() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

function destroyStdio(proc) {
  if (!proc) return;
  try { if (proc.stdout && typeof proc.stdout.destroy === 'function') proc.stdout.destroy(); } catch (_) { /* ignore */ }
  try { if (proc.stderr && typeof proc.stderr.destroy === 'function') proc.stderr.destroy(); } catch (_) { /* ignore */ }
  try { if (proc.stdin && typeof proc.stdin.destroy === 'function') proc.stdin.destroy(); } catch (_) { /* ignore */ }
}

/**
 * Runs a helper CLI command with UTF-8 decoding, bounded output buffers,
 * guaranteed single settlement on timeout / error / grandchild-held stdio,
 * and tracking for clean shutdown.
 */
function runCliCommand(spawnFn, binary, args, opts) {
  const options = opts || {};
  const timeoutMs = options.timeoutMs || 20000;
  const maxStdoutChars = options.maxStdoutChars || 2 * 1024 * 1024;
  const maxStderrChars = options.maxStderrChars || 256 * 1024;
  const postExitGraceMs = typeof options.postExitGraceMs === 'number' ? options.postExitGraceMs : 500;
  const killGraceMs = typeof options.killGraceMs === 'number' ? options.killGraceMs : 1000;
  const detached = process.platform !== 'win32' && options.detached !== false;
  const trackSet = options.activeSet || null;

  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnFn(binary, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached,
      });
    } catch (err) {
      resolve({
        ok: false,
        out: '',
        err: String(err),
        code: -1,
        signal: null,
        timedOut: false,
        outTruncated: false,
        errTruncated: false,
        errorCode: err && err.code,
      });
      return;
    }

    let out = '';
    let err = '';
    let outTruncated = false;
    let errTruncated = false;
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let postExitTimer = null;
    let killFallbackTimer = null;
    let termHandle = null;

    const handle = {
      proc,
      detached,
      cancel() {
        if (settled) return;
        cancelled = true;
        termHandle = terminateProcess(proc, { graceMs: killGraceMs, detached });
        if (!killFallbackTimer) {
          killFallbackTimer = setTimeout(() => {
            destroyStdio(proc);
            finish({
              ok: false,
              code: null,
              signal: 'SIGKILL',
              timedOut: false,
              cancelled: true,
            });
          }, killGraceMs + 300);
          if (killFallbackTimer && typeof killFallbackTimer.unref === 'function') killFallbackTimer.unref();
        }
      },
    };
    if (trackSet) trackSet.add(handle);
    if (typeof options.onSpawn === 'function') {
      try { options.onSpawn(handle); } catch (_) { /* ignore */ }
    }

    function appendOut(s) {
      if (outTruncated || !s) return;
      if (out.length + s.length > maxStdoutChars) {
        out += s.slice(0, Math.max(0, maxStdoutChars - out.length));
        outTruncated = true;
      } else {
        out += s;
      }
    }

    function appendErr(s) {
      if (errTruncated || !s) return;
      if (err.length + s.length > maxStderrChars) {
        err += s.slice(0, Math.max(0, maxStderrChars - err.length));
        errTruncated = true;
      } else {
        err += s;
      }
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      appendOut(outDecoder.end());
      appendErr(errDecoder.end());
      clearTimeout(timer);
      if (postExitTimer) { clearTimeout(postExitTimer); postExitTimer = null; }
      if (killFallbackTimer) { clearTimeout(killFallbackTimer); killFallbackTimer = null; }
      if (termHandle) termHandle.cancel();
      if (trackSet) trackSet.delete(handle);
      let finalErr = result.err !== undefined ? result.err : err;
      const isTimedOut = Boolean(result.timedOut || timedOut);
      if (isTimedOut) {
        const timeoutNote = `CLI command timed out after ${timeoutMs}ms`;
        if (!finalErr.includes(timeoutNote)) {
          finalErr = finalErr ? `${finalErr}\n${timeoutNote}` : timeoutNote;
        }
      }
      resolve(Object.assign({}, result, {
        out,
        err: finalErr,
        timedOut: isTimedOut,
        cancelled: Boolean(result.cancelled || cancelled),
        outTruncated,
        errTruncated,
      }));
    }

    const timer = setTimeout(() => {
      timedOut = true;
      termHandle = terminateProcess(proc, { graceMs: killGraceMs, detached });
      killFallbackTimer = setTimeout(() => {
        destroyStdio(proc);
        appendOut(outDecoder.end());
        appendErr(errDecoder.end());
        finish({
          ok: false,
          err: err ? `${err}\nCLI command timed out after ${timeoutMs}ms` : `CLI command timed out after ${timeoutMs}ms`,
          code: null,
          signal: 'SIGKILL',
          timedOut: true,
        });
      }, killGraceMs + 300);
      if (killFallbackTimer && typeof killFallbackTimer.unref === 'function') killFallbackTimer.unref();
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    if (proc.stdout) {
      if (typeof proc.stdout.setEncoding === 'function') proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        if (outTruncated) return;
        const s = typeof chunk === 'string' ? chunk : outDecoder.write(Buffer.from(chunk));
        appendOut(s);
      });
    }

    if (proc.stderr) {
      if (typeof proc.stderr.setEncoding === 'function') proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        if (errTruncated) return;
        const s = typeof chunk === 'string' ? chunk : errDecoder.write(Buffer.from(chunk));
        appendErr(s);
      });
    }

    if (proc.stdin) {
      proc.stdin.on('error', () => { /* some CLIs close stdin early */ });
      try {
        if (options.stdinText !== undefined && options.stdinText !== null) {
          proc.stdin.write(String(options.stdinText));
        }
        proc.stdin.end();
      } catch (_) { /* ignore */ }
    }

    proc.on('error', (e) => {
      finish({
        ok: false,
        out,
        err: err ? `${err}\n${String(e)}` : String(e),
        code: -1,
        signal: null,
        timedOut,
        errorCode: e && e.code,
      });
    });

    proc.on('exit', (code, signal) => {
      if (settled || postExitTimer) return;
      postExitTimer = setTimeout(() => {
        postExitTimer = null;
        if (timedOut) sendSignal(proc, 'SIGKILL', detached);
        destroyStdio(proc);
        finish({
          ok: !timedOut && code === 0 && !signal,
          code: code === undefined ? null : code,
          signal: signal || null,
          timedOut,
        });
      }, postExitGraceMs);
      if (postExitTimer && typeof postExitTimer.unref === 'function') postExitTimer.unref();
    });

    proc.on('close', (code, signal) => {
      finish({
        ok: !timedOut && code === 0 && !signal,
        code: code === undefined ? null : code,
        signal: signal || null,
        timedOut,
      });
    });
  });
}

module.exports = {
  PERMISSION_MODES,
  REASONING_EFFORTS,
  TIMESTAMP_MODES,
  expandHome,
  resolveBinary,
  buildChildEnv,
  terminalEnv,
  redactSecrets,
  summarizeMcpList,
  formatMcpListNotice,
  shellQuote,
  isSafeCliValue,
  isSafeSessionId,
  isSafeExternalUrl,
  parseExtraArgs,
  formatExtraArgs,
  isSignedOutText,
  parseAuthFromLine,
  parseModelsOutput,
  parseVersionOutput,
  formatExitMessage,
  readContextWindowFromCache,
  sendSignal,
  terminateProcess,
  destroyStdio,
  runCliCommand,
};
