'use strict';

/**
 * Shared session stats, transcript formatting, turn-argument building, and
 * turn subprocess runner used by both `extension.js` and `web/server.js`.
 * Zero VS Code dependencies.
 */

const { StringDecoder } = require('string_decoder');
const { createStreamMapper, extractContextTokens } = require('./events');
const {
  PERMISSION_MODES,
  REASONING_EFFORTS,
  isSafeCliValue,
  isSafeSessionId,
  isSignedOutText,
  sendSignal,
  terminateProcess,
  destroyStdio,
} = require('./cli');

const MAX_NDJSON_LINE_BYTES = 8 * 1024 * 1024;
const BAD_RESUME_RE = /session.*not found|failed to resume|invalid session|no such session|unknown session/i;

/**
 * Extracts cache-aware total input tokens matching `grok usage` semantics:
 * - Anthropic streaming shape (`input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens`)
 * - `grok usage` turn shape (`inputTokens` already includes `cachedReadTokens`, so don't double-count)
 */
function extractInputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const input = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0;
  const isGrokUsageShape =
    usage.cachedReadTokens !== undefined &&
    usage.input_tokens === undefined &&
    usage.cache_read_input_tokens === undefined;
  const cacheRead = isGrokUsageShape
    ? 0
    : (Number(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens ?? 0) || 0);
  const cacheCreate = Number(
    usage.cache_creation_input_tokens
      ?? usage.cacheCreationInputTokens
      ?? usage.cacheWriteTokens
      ?? usage.cacheCreationTokens
      ?? 0
  ) || 0;
  return input + cacheRead + cacheCreate;
}

/**
 * Applies user `contextWindowTokens` override (`-1` hides, `> 0` overrides,
 * `0` uses auto-detected window) to a session stats object in place.
 */
function applyContextWindowOverride(stats, contextWindowSetting, fallbackDetectedWindow) {
  if (!stats || typeof stats !== 'object') return stats;
  const raw = Number(contextWindowSetting ?? 0);
  const setting = !Number.isFinite(raw) ? 0 : (raw < 0 ? -1 : Math.floor(raw));
  if (setting < 0) {
    stats.contextWindow = null;
    stats.contextUsedPercent = null;
    return stats;
  }
  if (setting > 0) {
    stats.contextWindow = setting;
  } else {
    const detected = (typeof stats.detectedContextWindow === 'number' && stats.detectedContextWindow > 0)
      ? stats.detectedContextWindow
      : (typeof fallbackDetectedWindow === 'number' && fallbackDetectedWindow > 0 ? fallbackDetectedWindow : null);
    stats.contextWindow = detected;
  }
  const tok = stats.lastContextTokens || 0;
  stats.contextUsedPercent = stats.contextWindow && tok > 0
    ? (tok / stats.contextWindow) * 100
    : null;
  return stats;
}

/**
 * Computes session statistics scoped to the current `sessionId` so turns from
 * an earlier (pre-compaction or pre-fork) session never resurrect `lastContextTokens`
 * when a new session's turn omits stream usage.
 */
function computeSessionStats(sourceTranscript, sessionId, opts) {
  const options = opts || {};
  const list = Array.isArray(sourceTranscript) ? sourceTranscript : [];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let turnCount = 0;
  let lastActivity = null;
  let ctxTokens = 0;
  let ctxWindow = (typeof options.fallbackContextWindow === 'number' && options.fallbackContextWindow > 0)
    ? options.fallbackContextWindow
    : null;
  let seenSid = null;
  let matchedAnyResult = false;

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'system' && typeof ev.sessionId === 'string' && ev.sessionId) {
      seenSid = ev.sessionId;
      continue;
    }
    if (ev.kind !== 'result') continue;

    const evSid = (typeof ev.sessionId === 'string' && ev.sessionId) ? ev.sessionId : seenSid;
    if (typeof ev.sessionId === 'string' && ev.sessionId) seenSid = ev.sessionId;

    // Scope strictly to the active session when session IDs are present.
    if (sessionId) {
      if (evSid && evSid !== sessionId) continue;
    } else if (evSid) {
      // Active session is null (e.g., freshly compacted or forked) — skip prior session turns.
      continue;
    }

    matchedAnyResult = true;
    turnCount++;
    if (ev.usage) {
      inputTokens += extractInputTokens(ev.usage);
      outputTokens += Number(ev.usage.output_tokens ?? ev.usage.outputTokens ?? 0) || 0;
    }
    if (typeof ev.lastContextTokens === 'number' && ev.lastContextTokens > 0) {
      ctxTokens = ev.lastContextTokens;
    } else if (ev.usage) {
      const fallbackTok = extractContextTokens(ev.usage);
      if (fallbackTok > 0) ctxTokens = fallbackTok;
    }
    if (typeof ev.contextWindow === 'number' && ev.contextWindow > 0) {
      ctxWindow = ev.contextWindow;
    }
    if (typeof ev.costUsd === 'number' && Number.isFinite(ev.costUsd)) costUsd += ev.costUsd;
    if (ev.timestamp) lastActivity = ev.timestamp;
  }

  if (!ctxTokens && matchedAnyResult && typeof options.fallbackContextTokens === 'number' && options.fallbackContextTokens > 0) {
    ctxTokens = options.fallbackContextTokens;
  }

  const stats = {
    sessionId: sessionId || null,
    inputTokens,
    outputTokens,
    lastContextTokens: ctxTokens,
    costUsd,
    detectedContextWindow: ctxWindow,
    contextWindow: ctxWindow,
    contextUsedPercent: null,
    turnCount,
    lastActivity: lastActivity || new Date().toISOString(),
  };
  applyContextWindowOverride(stats, options.contextWindowSetting, ctxWindow);
  return stats;
}

function formatToolArgsBrief(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'file_path', 'target_file', 'path', 'query', 'pattern', 'url']) {
    if (typeof args[key] === 'string' && args[key]) return args[key];
  }
  try { return JSON.stringify(args).slice(0, 120); } catch (_) { return String(args).slice(0, 120); }
}

function buildTranscriptDigest(source, capChars) {
  const max = capChars || 24000;
  const parts = [];
  for (const ev of (Array.isArray(source) ? source : [])) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'turn_start' && ev.prompt) parts.push(`USER: ${ev.prompt}`);
    else if ((ev.kind === 'text' || ev.kind === 'text_delta') && ev.text) parts.push(`GROK: ${ev.text}`);
    else if (ev.kind === 'tool_start' && ev.name) parts.push(`[tool ${ev.name}] ${formatToolArgsBrief(ev.args)}`);
    else if (ev.kind === 'turn_error' && ev.message) parts.push(`[error] ${ev.message}`);
  }
  let text = parts.join('\n');
  if (text.length > max) text = text.slice(0, max) + '\n…(truncated)';
  return text;
}

function transcriptToMarkdown(source, title) {
  const lines = [`# ${title || 'Conversation'}`, '', `_Exported ${new Date().toISOString()} from Grok Build_`, ''];
  for (const ev of (Array.isArray(source) ? source : [])) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'turn_start' && ev.prompt) { lines.push('## 🧑 User', '', ev.prompt, ''); }
    else if ((ev.kind === 'text' || ev.kind === 'text_delta') && ev.text) { lines.push('## 🤖 Grok', '', ev.text, ''); }
    else if (ev.kind === 'tool_start' && ev.name) { lines.push(`> **Tool: ${ev.name}** — ${formatToolArgsBrief(ev.args)}`, ''); }
    else if (ev.kind === 'tool_end' && ev.result) { lines.push('```', String(ev.result).slice(0, 2000), '```', ''); }
    else if (ev.kind === 'turn_error' && ev.message) { lines.push(`> ⚠️ ${ev.message}`, ''); }
  }
  return lines.join('\n');
}

/**
 * Builds the `grok -p` argument array for a headless turn.
 * `extraArgs` are appended verbatim as configured (never passed through
 * `isSafeCliValue` because CLI flags legitimately begin with `-`).
 */
function buildTurnArgs(params) {
  const p = params || {};
  const mode = PERMISSION_MODES.includes(p.mode) ? p.mode : 'bypassPermissions';
  const args = ['-p', '--output-format', 'streaming-messages-json', '--permission-mode', mode];
  if (p.streamPartial !== false) args.push('--include-partial-messages');
  const effort = String(p.reasoningEffort || '').trim();
  if (effort && REASONING_EFFORTS.includes(effort)) args.push('--reasoning-effort', effort);
  const model = String(p.model || '').trim();
  if (model && isSafeCliValue(model)) args.push('-m', model);
  const sid = typeof p.sessionId === 'string' && isSafeSessionId(p.sessionId) ? p.sessionId : null;
  if (sid) args.push('--resume', sid);
  if (Array.isArray(p.extraArgs)) {
    const capped = p.extraArgs.slice(0, 64);
    for (const extra of capped) {
      const s = String(extra);
      if (s.length > 0) args.push(s);
    }
  }
  return args;
}

/**
 * Spawns and manages a single headless `grok` turn process with:
 * - Bounded 8 MB NDJSON line buffer (discards oversized line to next `\n` + rate-limited warning)
 * - Per-turn malformed-JSON & unknown-event summary logging
 * - Unified `failed` + `turnResultFailed` signed-out detection
 * - `destroyStdio()` on detach
 * - Post-kill fallback settlement timer on `stop(false)` + post-exit grandchild stdio fallback
 */
function spawnTurnProcess(options) {
  const opts = options || {};
  const spawnFn = opts.spawnFn;
  const binary = opts.binary;
  const args = Array.isArray(opts.args) ? opts.args : [];
  const cwd = opts.cwd;
  const env = opts.env;
  const stdinText = opts.stdinText != null ? String(opts.stdinText) : '';
  const sessionId = opts.sessionId || null;
  const detached = opts.detached !== undefined ? Boolean(opts.detached) : (process.platform !== 'win32');
  const maxLineBytes = typeof opts.maxLineBytes === 'number' && opts.maxLineBytes > 0
    ? opts.maxLineBytes
    : MAX_NDJSON_LINE_BYTES;
  const postExitGraceMs = typeof opts.postExitGraceMs === 'number' ? opts.postExitGraceMs : 1500;
  const killGraceMs = typeof opts.killGraceMs === 'number' ? opts.killGraceMs : 2000;
  const log = opts.logger || null;
  const startedAt = Date.now();

  let proc;
  try {
    proc = spawnFn(binary, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached,
    });
  } catch (err) {
    if (typeof opts.onSpawnError === 'function') opts.onSpawnError(err);
    return null;
  }

  const mapper = createStreamMapper();
  const outDecoder = new StringDecoder('utf8');
  const errDecoder = new StringDecoder('utf8');
  let buffer = '';
  let bufferBytes = 0;
  let discardingOversizedLine = false;
  let oversizedLines = 0;
  let overflowWarned = false;
  let malformedLines = 0;
  let stderrTail = '';
  let turnResultFailed = false;
  let turnResultErrorText = '';
  let killedByUser = false;
  let isDetached = false;
  let settled = false;
  let postExitTimer = null;
  let stopFallbackTimer = null;
  let termHandle = null;

  function warnLog(msg) {
    if (log && typeof log.warn === 'function') {
      try { log.warn(msg); } catch (_) { /* ignore */ }
    }
  }

  function clearTimers() {
    if (postExitTimer) { clearTimeout(postExitTimer); postExitTimer = null; }
    if (stopFallbackTimer) { clearTimeout(stopFallbackTimer); stopFallbackTimer = null; }
    if (termHandle) { termHandle.cancel(); termHandle = null; }
  }

  function processLine(line) {
    if (!line || settled || isDetached) return;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch (_) {
      malformedLines++;
      return;
    }
    for (const ui of mapper.map(raw)) {
      if (settled || isDetached) return;
      if (ui.kind === 'result' && ui.ok === false) {
        turnResultFailed = true;
        const msg = String(ui.text || (Array.isArray(ui.errors) ? ui.errors.join('\n') : '') || '');
        if (msg) turnResultErrorText = turnResultErrorText ? `${turnResultErrorText}\n${msg}` : msg;
      }
      if (typeof opts.onEvent === 'function') opts.onEvent(ui);
    }
  }

  function ingestStdoutChunk(chunk) {
    if (settled || isDetached) return;
    const text = typeof chunk === 'string' ? chunk : outDecoder.write(Buffer.from(chunk));
    if (!text) return;

    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (discardingOversizedLine) {
        if (nl === -1) return;
        // Reached end of oversized line; resume normal parsing after `\n`.
        discardingOversizedLine = false;
        buffer = '';
        bufferBytes = 0;
        pos = nl + 1;
        continue;
      }
      if (nl === -1) {
        const tail = text.slice(pos);
        const tailBytes = Buffer.byteLength(tail, 'utf8');
        if (bufferBytes + tailBytes > maxLineBytes) {
          oversizedLines++;
          discardingOversizedLine = true;
          buffer = '';
          bufferBytes = 0;
          if (!overflowWarned) {
            overflowWarned = true;
            warnLog(`NDJSON line exceeded ${maxLineBytes} byte limit; discarding until next newline.`);
            if (typeof opts.onBufferOverflow === 'function') opts.onBufferOverflow(maxLineBytes);
          }
          return;
        }
        buffer += tail;
        bufferBytes += tailBytes;
        return;
      }
      const part = text.slice(pos, nl);
      const partBytes = Buffer.byteLength(part, 'utf8');
      if (bufferBytes + partBytes > maxLineBytes) {
        oversizedLines++;
        buffer = '';
        bufferBytes = 0;
        if (!overflowWarned) {
          overflowWarned = true;
          warnLog(`NDJSON line exceeded ${maxLineBytes} byte limit; discarding line.`);
          if (typeof opts.onBufferOverflow === 'function') opts.onBufferOverflow(maxLineBytes);
        }
      } else {
        const fullLine = (buffer + part).trim();
        buffer = '';
        bufferBytes = 0;
        if (fullLine) processLine(fullLine);
      }
      pos = nl + 1;
    }
  }

  function settle(code, signal, spawnError) {
    if (settled || isDetached) return;
    clearTimers();
    settled = true;

    if (!spawnError) {
      const remaining = outDecoder.end();
      if (remaining && !discardingOversizedLine) {
        const remBytes = Buffer.byteLength(remaining, 'utf8');
        if (bufferBytes + remBytes <= maxLineBytes) {
          buffer += remaining;
        } else {
          oversizedLines++;
          buffer = '';
        }
      }
      const tailErr = errDecoder.end();
      if (tailErr) stderrTail = (stderrTail + tailErr).slice(-8000);
      if (!discardingOversizedLine && buffer.trim()) {
        processLine(buffer.trim());
      }
      buffer = '';
      bufferBytes = 0;
    }

    const unknownEvents = mapper.getUnknownEvents();
    if (malformedLines > 0 || oversizedLines > 0 || unknownEvents.total > 0) {
      const parts = [];
      if (malformedLines > 0) parts.push(`malformedLines=${malformedLines}`);
      if (oversizedLines > 0) parts.push(`oversizedLines=${oversizedLines}`);
      if (unknownEvents.total > 0) {
        const typeSummary = Object.entries(unknownEvents.types).map(([k, v]) => `${k}:${v}`).join(',');
        parts.push(`unknownEvents=${unknownEvents.total}(${typeSummary})`);
      }
      warnLog(`Turn stream diagnostics: ${parts.join(', ')}`);
    }

    const cancelled = killedByUser && !spawnError;
    const failed = Boolean(spawnError) || (!cancelled && (code !== 0 || Boolean(signal)));
    const stderrTrimmed = stderrTail.trim();
    const signedOut = !cancelled && !spawnError && (
      (failed && isSignedOutText(stderrTrimmed))
      || (turnResultFailed && isSignedOutText(turnResultErrorText))
    );
    const badResume = Boolean(!cancelled && !spawnError && failed && sessionId && BAD_RESUME_RE.test(stderrTrimmed));
    const succeeded = !cancelled && !failed && !turnResultFailed && !spawnError;

    if (typeof opts.onSettle === 'function') {
      opts.onSettle({
        cancelled,
        failed,
        turnResultFailed,
        succeeded,
        signedOut,
        badResume,
        code: code === undefined ? null : code,
        signal: signal || null,
        stderrTail: stderrTrimmed,
        turnResultErrorText,
        durationMs: Date.now() - startedAt,
        malformedLines,
        oversizedLines,
        unknownEvents,
        spawnError: spawnError || null,
      });
    }
  }

  if (proc.stdout) {
    if (typeof proc.stdout.setEncoding === 'function') proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', ingestStdoutChunk);
  }

  if (proc.stderr) {
    if (typeof proc.stderr.setEncoding === 'function') proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      if (settled || isDetached) return;
      const s = typeof chunk === 'string' ? chunk : errDecoder.write(Buffer.from(chunk));
      if (s) stderrTail = (stderrTail + s).slice(-8000);
    });
  }

  if (proc.stdin) {
    proc.stdin.on('error', () => { /* process may exit before write */ });
    try {
      proc.stdin.write(stdinText);
      proc.stdin.end();
    } catch (_) { /* ignore */ }
  }

  proc.on('error', (err) => {
    settle(-1, null, err);
  });

  proc.on('exit', (code, signal) => {
    if (settled || isDetached || postExitTimer) return;
    postExitTimer = setTimeout(() => {
      postExitTimer = null;
      if (!settled && !isDetached) {
        warnLog('Turn child exited but stdio remained open (grandchild); forcing turn cleanup.');
        if (killedByUser) sendSignal(proc, 'SIGKILL', detached);
        destroyStdio(proc);
        settle(code, signal, null);
      }
    }, postExitGraceMs);
    if (postExitTimer && typeof postExitTimer.unref === 'function') postExitTimer.unref();
  });

  proc.on('close', (code, signal) => {
    settle(code, signal, null);
  });

  function stop(detach) {
    if (detach) {
      if (isDetached) return;
      isDetached = true;
      settled = true;
      clearTimers();
      destroyStdio(proc);
      terminateProcess(proc, { graceMs: killGraceMs, detached, ignoreClose: true });
      return;
    }
    if (settled || isDetached) return;
    killedByUser = true;
    if (!termHandle) {
      termHandle = terminateProcess(proc, { graceMs: killGraceMs, detached });
    }
    if (!stopFallbackTimer) {
      stopFallbackTimer = setTimeout(() => {
        stopFallbackTimer = null;
        if (!settled && !isDetached) {
          warnLog('Stopped turn did not close after SIGKILL grace window; forcing settlement.');
          sendSignal(proc, 'SIGKILL', detached);
          destroyStdio(proc);
          settle(null, 'SIGKILL', null);
        }
      }, killGraceMs + 500);
      if (stopFallbackTimer && typeof stopFallbackTimer.unref === 'function') stopFallbackTimer.unref();
    }
  }

  return {
    proc,
    detached,
    pid: proc.pid || null,
    stop,
    isSettled: () => settled || isDetached,
  };
}

module.exports = {
  MAX_NDJSON_LINE_BYTES,
  BAD_RESUME_RE,
  extractInputTokens,
  applyContextWindowOverride,
  computeSessionStats,
  formatToolArgsBrief,
  buildTranscriptDigest,
  transcriptToMarkdown,
  buildTurnArgs,
  spawnTurnProcess,
};
