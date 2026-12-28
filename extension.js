'use strict';

const vscode = require('vscode');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractContextTokens } = require('./lib/events');
const {
  PERMISSION_MODES,
  REASONING_EFFORTS,
  TIMESTAMP_MODES,
  expandHome,
  resolveBinary: resolveBinaryPath,
  buildChildEnv,
  terminalEnv,
  redactSecrets,
  summarizeMcpList,
  formatMcpListNotice,
  isSafeCliValue,
  isSafeSessionId,
  isSafeExternalUrl,
  parseModelsOutput,
  parseVersionOutput,
  formatExitMessage,
  readContextWindowFromCache,
  terminateProcess,
  runCliCommand,
} = require('./lib/cli');
const {
  isReservedBuiltinCommand,
  createBuiltinRegistry,
  lookupSlashCommand,
  serializeSlashCommandsForUi,
  buildSteerPrompt,
  steerEffortOverride,
  splitSlashInput,
  clipSkillText,
  skillMenuDescription,
} = require('./lib/slash');
const semantic = require('./lib/semantic');
const { createCodeIndexController, normalizeEmbeddingsConfig } = require('./lib/code-index');
const mcpSelection = require('./lib/mcp-selection');
const {
  applyContextWindowOverride: applyContextWindowOverridePure,
  computeSessionStats: computeSessionStatsPure,
  buildTranscriptDigest,
  transcriptToMarkdown,
  buildTurnArgs,
  spawnTurnProcess,
} = require('./lib/session');
const {
  createLiveIpcServer,
} = require('./lib/live-ipc');
const {
  HISTORY_DIR,
  MAX_TRANSCRIPT,
  SAFE_ID_RE,
  discoverSkills: discoverSkillsOnDisk,
  sanitizeTranscriptEvents,
  sanitizeHistoryEntry,
  historyMetadata,
  summarizeTranscriptForPreview,
  titleFromTranscript,
  writeHistoryFile: writeHistoryFileOnDisk,
  deleteHistoryFile: deleteHistoryFileOnDisk,
  deleteHistoryFiles: deleteHistoryFilesOnDisk,
  readHistoryFileById: readHistoryFileOnDisk,
  scanHistoryMetadata,
} = require('./lib/history');

const EXTENSION_VERSION = (() => {
  try { return require('./package.json').version || '0.0.0'; } catch (_) { return '0.0.0'; }
})();

const VIEW_TYPE = 'grokBuild.chat';
const VIEW_ID = 'grokBuild.chatView';
const TRANSCRIPT_KEY = 'grokBuild.transcript';
const SESSION_KEY = 'grokBuild.sessionId';
const CONVERSATIONS_KEY = 'grokBuild.conversations.v2';
const LEGACY_CONVERSATIONS_KEY = 'grokBuild.conversations';
const ACTIVE_CONV_KEY = 'grokBuild.activeConversationId';
const STATS_KEY = 'grokBuild.sessionStats';
const DEFAULT_MAX_HISTORY = 200;
const MAX_SYMLINK_HOPS = 40;

const SECRET_FILE_RE = /(?:^|[\\/])(?:\.env(?:\..+)?|[^\\/]+\.env(?:\.[^\\/]+)?|auth\.json|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\.[^\\/]+)?|[^\\/]*(?:secret|credential|private[_-]?key)[^\\/]*|[^\\/]+\.(?:pem|key|p8|p12|pfx|jks|jwk|keystore|kdbx|token))$|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|docker|grok)(?:[\\/]|$)|(?:^|[\\/])gh[\\/]hosts\.yml$/i;

const ALLOWED_SETTINGS = [
  'executablePath',
  'defaultModel',
  'permissionMode',
  'showThinking',
  'extraArgs',
  'autoIncludeActiveFile',
  'contextWindowTokens',
  'compactModel',
  'streamPartial',
  'reasoningEffort',
  'maxHistory',
  'timestamps',
  'embeddings.source',
  'embeddings.kiloDb',
  'embeddings.autoHint',
  'embeddings.searchLimit',
  'embeddings.searchMinScore',
];

// Security-sensitive settings that must never be overridden by workspace .vscode/settings.json.
const RESTRICTED_SETTINGS = new Set([
  'executablePath',
  'extraArgs',
  'permissionMode',
  'autoIncludeActiveFile',
  'embeddings.autoHint',
]);

// Machine-scoped settings where Remote/Container settings win over local user settings.
const MACHINE_SETTINGS = new Set([
  'executablePath',
  'extraArgs',
]);

let panel = null;
let settingsPanel = null;
const chatSurfaces = new Set();
const readyChatSurfaces = new Set();
const settingsSurfaces = new Set();
const activeHelperProcs = new Set();
let pendingPrefill = '';
let activeTurn = null;
let running = false;
let preSpawnTurnId = 0;
let preSpawnAbort = null;
let hintSentForSessionId = null;
let summarizing = false;
let forking = false;
let activeSummaryHandle = null;
let activeSummaryToken = 0;
let activeTurnId = 0;
let conversationEpoch = 0;
let loadHistorySeq = 0;
let lastMcpServers = null;
let mcpListSeq = 0;
let mcpSaveQueue = Promise.resolve();
let codeIndex = null;
let cliInitialized = false;
let skillRefreshSeq = 0;
let transcript = [];
let conversations = [];
const transcriptCache = new Map();
const legacyTranscripts = new Map();
const deletedHistoryIds = new Set();
let historyMutationGen = 0;
let historyOpQueue = Promise.resolve();
let historyMerged = false;
let historyMergePromise = null;
let historyRequested = false;
let hasPendingLegacyKey = false;
let activeConversationId = null;
let sessionStats = null;
let lastSessionId = null;
let lastContextWindow = null;
let signInTerminal = null;
let lastActiveEditor = null;
let compactSeed = null;
let slashCommands = createBuiltinRegistry();
let cliInfo = { models: [], defaultModel: '', auth: 'unknown', version: '', checked: false };
let refreshCliInfoPromise = null;
let authEpoch = 0;
let discoveredSkills = [];
let statusItem = null;
let logger = null;
let extensionUri = null;
let ctx = null;
let liveIpc = null;
let suppressConfigRefresh = 0;
let persistTimer = null;

function logInfo(msg) {
  if (!logger) return;
  const safe = redactSecrets(msg);
  try {
    if (typeof logger.info === 'function') logger.info(safe);
    else if (typeof logger.appendLine === 'function') logger.appendLine(`[INFO] ${safe}`);
  } catch (_) { /* ignore */ }
}

function logWarn(msg) {
  if (!logger) return;
  const safe = redactSecrets(msg);
  try {
    if (typeof logger.warn === 'function') logger.warn(safe);
    else if (typeof logger.appendLine === 'function') logger.appendLine(`[WARN] ${safe}`);
  } catch (_) { /* ignore */ }
}

function logError(msg) {
  if (!logger) return;
  const safe = redactSecrets(msg);
  try {
    if (typeof logger.error === 'function') logger.error(safe);
    else if (typeof logger.appendLine === 'function') logger.appendLine(`[ERROR] ${safe}`);
  } catch (_) { /* ignore */ }
}

const extLogger = { info: logInfo, warn: logWarn, error: logError };

function cfg() {
  return vscode.workspace.getConfiguration('grokBuild');
}

function isWorkspaceTrusted() {
  return vscode.workspace.isTrusted !== false;
}

function isRemoteHost() {
  return Boolean(vscode.env && vscode.env.remoteName);
}

/**
 * Reads a setting safely: for security-sensitive keys (`executablePath`, `extraArgs`,
 * `permissionMode`, `autoIncludeActiveFile`), ignores workspace/folder overrides via
 * `inspect()` so an untrusted repository cannot hijack CLI execution.
 * For machine-scoped settings (`executablePath`, `extraArgs`) in Remote/Container hosts,
 * never falls back to local host `globalValue` when `globalRemoteValue` is unset.
 */
function getSetting(key, fallback) {
  const conf = cfg();
  if (RESTRICTED_SETTINGS.has(key) && typeof conf.inspect === 'function') {
    const info = conf.inspect(key);
    if (info) {
      if (MACHINE_SETTINGS.has(key)) {
        if (info.globalRemoteValue !== undefined) return info.globalRemoteValue;
        if (isRemoteHost()) {
          if (info.defaultValue !== undefined) return info.defaultValue;
          return fallback;
        }
      }
      if (info.globalValue !== undefined) return info.globalValue;
      if (info.globalRemoteValue !== undefined) return info.globalRemoteValue;
      if (info.globalLocalValue !== undefined) return info.globalLocalValue;
      if (info.defaultValue !== undefined) return info.defaultValue;
      return fallback;
    }
  }
  return conf.get(key, fallback);
}

async function updateConfigSafe(key, value) {
  try {
    await cfg().update(key, value, vscode.ConfigurationTarget.Global);
    return { ok: true, error: null };
  } catch (err) {
    const msg = (err && err.message) || String(err);
    logError(`Failed to update setting "${key}": ${msg}`);
    return { ok: false, error: msg };
  }
}

function workspaceCwd() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return folder ? folder.uri.fsPath : os.homedir();
}

function resolveBinary() {
  return resolveBinaryPath(getSetting('executablePath', ''), os.homedir(), process.env, undefined, workspaceCwd());
}

const EMBEDDINGS_SETTING_KEYS = new Set([
  'embeddings.source',
  'embeddings.kiloDb',
  'embeddings.autoHint',
  'embeddings.searchLimit',
  'embeddings.searchMinScore',
]);

function getEmbeddingsConfig() {
  return normalizeEmbeddingsConfig({
    source: getSetting('embeddings.source', 'auto'),
    kiloDb: getSetting('embeddings.kiloDb', ''),
    autoHint: getSetting('embeddings.autoHint', 'first-turn'),
    searchLimit: getSetting('embeddings.searchLimit', semantic.QUERY_LIMIT),
    searchMinScore: getSetting('embeddings.searchMinScore', semantic.QUERY_MIN_SCORE),
  });
}

function getCodeIndex() {
  if (!codeIndex) {
    codeIndex = createCodeIndexController({
      getSemantic: () => semantic,
      getCwd: () => workspaceCwd(),
      getWorkspaceRoot: () => workspaceCwd(),
      isTrusted: () => isWorkspaceTrusted(),
      getConfig: () => getEmbeddingsConfig(),
      postCodeStatus: (payload, target) => {
        postChat(payload);
        if (target && !chatSurfaces.has(target)) postChat(payload, target);
        for (const webview of settingsSurfaces) {
          if (webview !== target) {
            try { webview.postMessage(payload); } catch (_) { /* webview gone */ }
          }
        }
      },
      postSearchResult: (payload, target) => {
        postChat(payload, target);
      },
      postNotice: (text, target, meta) => {
        const event = {
          kind: 'addNotice',
          text,
          ...(meta && meta.isSearch ? { isSearch: true, results: Array.isArray(meta.results) ? meta.results : [] } : {}),
        };
        postChat({ type: 'event', event }, target);
      },
      logger: extLogger,
    });
  }
  return codeIndex;
}

function ensureCliInitialized() {
  if (cliInitialized || !isWorkspaceTrusted()) return;
  cliInitialized = true;
  registerSkills().catch((err) => logWarn(`Deferred skill discovery failed: ${(err && err.message) || String(err)}`));
  refreshCliInfo().catch((err) => logWarn(`Deferred CLI check failed: ${(err && err.message) || String(err)}`));
}

function childEnv() {
  return buildChildEnv(os.homedir(), process.env);
}

function initSlashCommands() {
  slashCommands = createBuiltinRegistry();
}

async function registerSkills() {
  const seq = ++skillRefreshSeq;
  const expectedCwd = workspaceCwd();
  const expectedTrusted = isWorkspaceTrusted();
  const skills = await discoverSkillsOnDisk({
    cwd: expectedCwd,
    homeDir: os.homedir(),
    trusted: expectedTrusted,
    logger: extLogger,
  });
  if (seq !== skillRefreshSeq || !ctx || workspaceCwd() !== expectedCwd) return;
  const fresh = createBuiltinRegistry();
  for (const skill of skills) {
    const cmd = '/' + skill.name;
    if (isReservedBuiltinCommand(cmd)) continue;
    const existing = fresh.get(cmd);
    if (existing && !existing.steerKind) continue;
    fresh.set(cmd, {
      command: cmd,
      aliases: [],
      description: skillMenuDescription(skill.description),
      handler: 'handleSkillInvoke',
      argsHint: skill.argumentHint,
      needsArg: Boolean(skill.argumentHint),
      builtin: false,
      webSupported: false,
      __skill: skill,
    });
  }
  slashCommands = fresh;
  discoveredSkills = skills;
  refreshUi();
}

// ---- durable history (path-confined, serialized, LRU-cached) ----

function enqueueHistoryOp(fn) {
  const run = historyOpQueue.then(fn, fn);
  historyOpQueue = run.catch((err) => {
    logError(`History operation failed: ${(err && err.message) || String(err)}`);
  });
  return run;
}

function cacheTranscript(id, events) {
  const sid = String(id || '');
  if (!SAFE_ID_RE.test(sid)) return;
  transcriptCache.delete(sid);
  transcriptCache.set(sid, events.map((e) => ({ ...e })));
  while (transcriptCache.size > 32) {
    let evicted = false;
    for (const key of transcriptCache.keys()) {
      if (key !== activeConversationId) {
        transcriptCache.delete(key);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }
}

async function writeHistoryFileInternal(entry) {
  return writeHistoryFileOnDisk({
    entry,
    cwd: workspaceCwd(),
    trusted: isWorkspaceTrusted(),
    logger: extLogger,
  });
}

async function deleteHistoryFileInternal(id) {
  const sid = String(id || '');
  transcriptCache.delete(sid);
  legacyTranscripts.delete(sid);
  if (!SAFE_ID_RE.test(sid)) return;
  await deleteHistoryFileOnDisk({
    id: sid,
    cwd: workspaceCwd(),
    trusted: isWorkspaceTrusted(),
    logger: extLogger,
  });
}

async function readHistoryFileById(id, cwd) {
  return readHistoryFileOnDisk({
    id,
    cwd: cwd || workspaceCwd(),
    trusted: isWorkspaceTrusted(),
    logger: extLogger,
  });
}

function maxHistoryLimit() {
  const n = Number(getSetting('maxHistory', DEFAULT_MAX_HISTORY));
  if (!Number.isFinite(n) || n < 10) return DEFAULT_MAX_HISTORY;
  return Math.min(1000, Math.floor(n));
}

function sortedConversations() {
  return conversations.map(historyMetadata).sort((a, b) => {
    const pa = a.pinned === true ? 1 : 0;
    const pb = b.pinned === true ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

function broadcastHistory() {
  post({ type: 'history', entries: sortedConversations() });
}

async function persistConversationMetadata() {
  if (!ctx) return;
  const payload = conversations.map((c) => {
    const meta = historyMetadata(c);
    const unmigrated = legacyTranscripts.get(c.id);
    return unmigrated ? { ...meta, transcript: unmigrated } : meta;
  });
  await ctx.workspaceState.update(CONVERSATIONS_KEY, payload);
  if (legacyTranscripts.size === 0 && hasPendingLegacyKey) {
    await ctx.workspaceState.update(LEGACY_CONVERSATIONS_KEY, undefined);
    hasPendingLegacyKey = false;
  }
}

async function persistActiveConversationId() {
  if (ctx) {
    await ctx.workspaceState.update(ACTIVE_CONV_KEY, activeConversationId);
  }
}

async function trimHistoryToLimitInternal() {
  const limit = maxHistoryLimit();
  if (conversations.length <= limit) return false;
  conversations.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const removedIds = [];
  while (conversations.length > limit) {
    // Pass 1: oldest unpinned non-active conversation.
    let dropIdx = -1;
    for (let i = conversations.length - 1; i >= 0; i--) {
      if (conversations[i].pinned !== true && conversations[i].id !== activeConversationId) {
        dropIdx = i;
        break;
      }
    }
    // Pass 2: oldest non-active conversation (never evict activeConversationId ahead of older entries).
    if (dropIdx === -1) {
      for (let i = conversations.length - 1; i >= 0; i--) {
        if (conversations[i].id !== activeConversationId) {
          dropIdx = i;
          break;
        }
      }
    }
    if (dropIdx === -1) dropIdx = conversations.length - 1;
    const [removed] = conversations.splice(dropIdx, 1);
    if (removed) {
      deletedHistoryIds.add(removed.id);
      transcriptCache.delete(removed.id);
      legacyTranscripts.delete(removed.id);
      historyMutationGen++;
      removedIds.push(removed.id);
    }
  }
  if (removedIds.length > 0) {
    await deleteHistoryFilesOnDisk({
      ids: removedIds,
      cwd: workspaceCwd(),
      trusted: isWorkspaceTrusted(),
      concurrency: 8,
      logger: extLogger,
    });
  }
  return removedIds.length > 0;
}

function ensureDurableHistoryMerged() {
  historyRequested = true;
  if (!isWorkspaceTrusted()) return Promise.resolve();
  if (historyMerged) return Promise.resolve();
  if (historyMergePromise) return historyMergePromise;
  historyMergePromise = enqueueHistoryOp(async () => {
    if (historyMerged || !isWorkspaceTrusted()) return;
    await mergeDurableHistoryInternal();
    historyMerged = true;
  }).catch((err) => {
    logWarn(`Durable history merge failed: ${(err && err.message) || String(err)}`);
  }).finally(() => {
    historyMergePromise = null;
  });
  return historyMergePromise;
}

async function mergeDurableHistoryInternal() {
  if (!isWorkspaceTrusted()) return;
  const runCtx = ctx;
  const startGen = historyMutationGen;
  const ws = workspaceCwd();
  const files = await scanHistoryMetadata({
    cwd: ws,
    trusted: true,
    concurrency: 8,
    logger: extLogger,
  });
  // Abort if deactivated or workspace switched while scanning disk.
  if (ctx !== runCtx) return;
  const mutatedDuringScan = historyMutationGen !== startGen;
  const diskById = new Map();
  for (const f of files) {
    if (f && f.id) diskById.set(f.id, f);
  }
  let changed = false;

  // Migrate legacy workspaceState transcripts safely: compare updatedAt/turnCount
  // before dropping legacy transcripts, and evict stale cache when disk wins.
  if (legacyTranscripts.size > 0) {
    for (const [id, legacyEvents] of Array.from(legacyTranscripts.entries())) {
      if (deletedHistoryIds.has(id)) {
        legacyTranscripts.delete(id);
        continue;
      }
      const meta = conversations.find((c) => c.id === id);
      if (!meta) {
        legacyTranscripts.delete(id);
        continue;
      }
      const diskMeta = diskById.get(id);
      if (diskMeta) {
        const diskTs = Date.parse(diskMeta.updatedAt) || 0;
        const memTs = Date.parse(meta.updatedAt) || 0;
        const diskTurns = diskMeta.turnCount || 0;
        const memTurns = meta.turnCount || legacyEvents.filter((e) => e.kind === 'turn_start').length;
        if (diskTs > memTs || (diskTs === memTs && diskTurns >= memTurns)) {
          legacyTranscripts.delete(id);
          transcriptCache.delete(id);
          changed = true;
          continue;
        }
      }
      const ok = await writeHistoryFileInternal({ ...meta, transcript: legacyEvents });
      if (ok) {
        legacyTranscripts.delete(id);
        diskById.set(id, historyMetadata(meta));
        changed = true;
      }
    }
  }

  const byId = new Map(conversations.map((c, idx) => [c.id, idx]));
  for (const f of files) {
    if (!f || !f.id || deletedHistoryIds.has(f.id)) continue;
    const idx = byId.get(f.id);
    if (idx === undefined) {
      conversations.push(historyMetadata(f));
      byId.set(f.id, conversations.length - 1);
      changed = true;
    } else if (!mutatedDuringScan) {
      const existing = conversations[idx];
      const diskTs = Date.parse(f.updatedAt) || 0;
      const memTs = Date.parse(existing.updatedAt) || 0;
      if (diskTs > memTs || (diskTs === memTs && (f.turnCount || 0) > (existing.turnCount || 0))) {
        conversations[idx] = historyMetadata(f);
        transcriptCache.delete(f.id);
        changed = true;
      }
    }
  }

  if (!changed && !hasPendingLegacyKey) return;
  conversations.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  await trimHistoryToLimitInternal();
  await persistConversationMetadata();
  broadcastHistory();
  refreshUi();
}

async function saveConversationToHistory(sessionId, sourceTranscript, opts) {
  if (!sourceTranscript || sourceTranscript.length === 0) return;
  const options = opts || {};
  const expectedEpoch = options.expectedEpoch;
  const capturedConvId = options.targetConvId !== undefined ? options.targetConvId : activeConversationId;
  await ensureDurableHistoryMerged();
  return enqueueHistoryOp(async () => {
    const now = new Date().toISOString();
    const snap = sanitizeTranscriptEvents(sourceTranscript);
    if (!snap.length) return;
    const computedTitle = titleFromTranscript(snap);
    const preview = summarizeTranscriptForPreview(snap);
    let existingIdx = -1;
    if (sessionId) {
      existingIdx = conversations.findIndex((c) => c.sessionId === sessionId);
    }
    if (existingIdx < 0 && capturedConvId) {
      existingIdx = conversations.findIndex((c) => c.id === capturedConvId);
    }
    const existing = existingIdx >= 0 ? conversations[existingIdx] : null;
    const keepForkTitle = existing && typeof existing.title === 'string' && existing.title.endsWith(' (fork)');
    const title = keepForkTitle ? existing.title : computedTitle;
    const cleanSid = typeof sessionId === 'string' && isSafeSessionId(sessionId)
      ? sessionId
      : ((existing && existing.sessionId) || null);
    const entry = {
      id: existing ? existing.id : crypto.randomUUID(),
      title,
      preview,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      sessionId: cleanSid,
      pinned: existing ? existing.pinned === true : false,
      turnCount: snap.filter((e) => e.kind === 'turn_start').length,
      transcript: snap,
    };
    deletedHistoryIds.delete(entry.id);
    historyMutationGen++;
    const sameEpoch = expectedEpoch === undefined || conversationEpoch === expectedEpoch;
    if (sameEpoch) {
      activeConversationId = entry.id;
    }
    cacheTranscript(entry.id, snap);

    if (existingIdx >= 0) {
      conversations.splice(existingIdx, 1);
    }
    conversations.unshift(historyMetadata(entry));

    await trimHistoryToLimitInternal();
    await writeHistoryFileInternal(entry);
    await persistConversationMetadata();
    if (sameEpoch) {
      await persistActiveConversationId();
    }
    refreshUi();
    broadcastHistory();
  });
}

async function resolveFullEntry(id) {
  const sid = String(id || '');
  if (!SAFE_ID_RE.test(sid) || deletedHistoryIds.has(sid)) return null;
  const meta = conversations.find((c) => c.id === sid) || null;
  const cached = transcriptCache.get(sid);
  if (meta && cached) {
    // Refresh LRU position on hit.
    transcriptCache.delete(sid);
    transcriptCache.set(sid, cached);
    return { ...meta, transcript: cached.map((e) => ({ ...e })) };
  }
  const legacy = legacyTranscripts.get(sid);
  if (meta && legacy) {
    return { ...meta, transcript: legacy.map((e) => ({ ...e })) };
  }
  const fromDisk = await readHistoryFileById(sid, workspaceCwd());
  if (fromDisk) {
    if (deletedHistoryIds.has(sid)) return null;
    if (fromDisk.transcript) cacheTranscript(sid, fromDisk.transcript);
    return meta ? { ...fromDisk, pinned: meta.pinned === true } : fromDisk;
  }
  if (meta) {
    return { ...meta, transcript: Array.isArray(meta.transcript) ? meta.transcript : [] };
  }
  return null;
}

async function loadHistoryEntry(id, opts) {
  const options = opts || {};
  const seq = ++loadHistorySeq;
  const startEpoch = conversationEpoch;
  await ensureDurableHistoryMerged();
  const entry = await resolveFullEntry(id);
  if (!entry || seq !== loadHistorySeq || conversationEpoch !== startEpoch) return false;

  conversationEpoch++;
  cancelActiveSummary();
  stopChild(true);
  transcript = sanitizeTranscriptEvents(entry.transcript || []);
  activeConversationId = entry.id;
  lastSessionId = entry.sessionId || null;
  hintSentForSessionId = null;
  compactSeed = null;
  lastContextWindow = null;

  if (!options.resetContextBar && lastSessionId) {
    const computed = computeSessionStats(transcript, lastSessionId);
    lastContextWindow = computed.detectedContextWindow || null;
    sessionStats = computed;
  } else if (!options.resetContextBar && transcript.some((ev) => ev.kind === 'result' && !ev.sessionId)) {
    const computed = computeSessionStats(transcript, null);
    lastContextWindow = computed.detectedContextWindow || null;
    sessionStats = computed;
  } else {
    sessionStats = null;
  }

  const snapTranscript = transcript.slice();
  const snapSid = lastSessionId;
  const snapActiveId = activeConversationId;
  const snapStats = sessionStats;
  if (ctx) {
    if (seq !== loadHistorySeq) return false;
    await ctx.workspaceState.update(TRANSCRIPT_KEY, snapTranscript);
    if (seq !== loadHistorySeq) return false;
    await ctx.workspaceState.update(SESSION_KEY, snapSid);
    if (seq !== loadHistorySeq) return false;
    await ctx.workspaceState.update(ACTIVE_CONV_KEY, snapActiveId);
    if (seq !== loadHistorySeq) return false;
    await ctx.workspaceState.update(STATS_KEY, snapStats);
  }
  if (seq !== loadHistorySeq) return false;
  refreshUi();
  postChat({ type: 'transcript', entries: snapTranscript });
  if (snapSid && isWorkspaceTrusted()) {
    updateSessionStatsFromCli(snapSid)
      .then((r) => { if (r && r.updated) refreshUi(); })
      .catch((err) => logWarn(`Background usage refresh failed: ${(err && err.message) || String(err)}`));
  }
  try {
    if (panel) panel.reveal();
    else await focusChat();
  } catch (_) { /* focusing is best-effort */ }
  return true;
}

async function deleteHistoryEntry(id) {
  const sid = String(id || '');
  if (!SAFE_ID_RE.test(sid)) return;
  await ensureDurableHistoryMerged();
  return enqueueHistoryOp(async () => {
    deletedHistoryIds.add(sid);
    transcriptCache.delete(sid);
    legacyTranscripts.delete(sid);
    historyMutationGen++;
    await deleteHistoryFileInternal(sid);
    conversations = conversations.filter((c) => c.id !== sid);
    if (activeConversationId === sid) {
      activeConversationId = null;
      await persistActiveConversationId();
    }
    await persistConversationMetadata();
    refreshUi();
    broadcastHistory();
  });
}

async function clearAllHistory() {
  await ensureDurableHistoryMerged();
  return enqueueHistoryOp(async () => {
    const idsToDelete = new Set();
    for (const entry of conversations) {
      if (entry && entry.id) {
        deletedHistoryIds.add(entry.id);
        idsToDelete.add(entry.id);
      }
    }
    if (isWorkspaceTrusted()) {
      try {
        const onDisk = await scanHistoryMetadata({
          cwd: workspaceCwd(),
          trusted: true,
          concurrency: 8,
          logger: extLogger,
        });
        for (const f of onDisk) {
          if (f && f.id) {
            deletedHistoryIds.add(f.id);
            idsToDelete.add(f.id);
          }
        }
      } catch (_) { /* best-effort */ }
    }
    if (idsToDelete.size > 0) {
      await deleteHistoryFilesOnDisk({
        ids: Array.from(idsToDelete),
        cwd: workspaceCwd(),
        trusted: isWorkspaceTrusted(),
        concurrency: 8,
        logger: extLogger,
      });
    }
    historyMutationGen++;
    conversations = [];
    transcriptCache.clear();
    legacyTranscripts.clear();
    activeConversationId = null;
    await persistActiveConversationId();
    await persistConversationMetadata();
    refreshUi();
    broadcastHistory();
  });
}

function getContextWindowSetting() {
  const n = Number(getSetting('contextWindowTokens', 0));
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return -1;
  return Math.floor(n);
}

function applyContextWindowOverride(stats) {
  return applyContextWindowOverridePure(stats, getContextWindowSetting(), lastContextWindow);
}

function computeSessionStats(sourceTranscript, sessionId) {
  return computeSessionStatsPure(sourceTranscript, sessionId, {
    contextWindowSetting: getContextWindowSetting(),
    fallbackContextWindow: lastContextWindow,
  });
}

async function refreshDetectedContextWindowIfNeeded() {
  if (!sessionStats || getContextWindowSetting() !== 0 || sessionStats.contextWindow) return;
  const expectedEpoch = conversationEpoch;
  const modelId = sessionStats.primaryModelId || getSetting('defaultModel', '') || cliInfo.defaultModel;
  const detected = await readContextWindowFromCache(modelId, os.homedir());
  if (conversationEpoch !== expectedEpoch || !sessionStats || !detected) return;
  lastContextWindow = detected;
  sessionStats.detectedContextWindow = detected;
  applyContextWindowOverride(sessionStats);
  if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
  refreshUi();
}

async function resetContextWindowForModelChange() {
  lastContextWindow = null;
  if (sessionStats) {
    sessionStats.detectedContextWindow = null;
    applyContextWindowOverride(sessionStats);
    if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
  }
  refreshDetectedContextWindowIfNeeded().catch((err) => {
    logWarn(`Context window refresh failed: ${(err && err.message) || String(err)}`);
  });
}

async function readContextWindow(modelId) {
  const setting = getContextWindowSetting();
  if (setting < 0) return null;
  if (setting > 0) return setting;
  return readContextWindowFromCache(modelId, os.homedir());
}

/**
 * Pure fetch of `grok usage <sid>` JSON output without mutating global state.
 */
async function fetchSessionStatsFromCli(sessionId) {
  if (!isSafeSessionId(sessionId)) {
    return { ok: false, stats: null, error: 'Invalid session ID.' };
  }
  const res = await runCli(['usage', sessionId], 15000);
  if (!res.ok) {
    const detail = (res.err || res.out || '').trim() || formatExitMessage(res.code, res.signal);
    logWarn(`grok usage ${sessionId} failed: ${detail}`);
    return { ok: false, stats: null, error: detail };
  }
  try {
    const data = JSON.parse((res.out || '').trim());
    const sess = (data && data.session) || {};
    const stats = {
      sessionId,
      inputTokens: typeof sess.inputTokens === 'number' ? sess.inputTokens : 0,
      outputTokens: typeof sess.outputTokens === 'number' ? sess.outputTokens : 0,
      costUsd: typeof sess.costUsdTicks === 'number' ? sess.costUsdTicks / 1e10 : 0,
      turnCount: typeof sess.turnCount === 'number' ? sess.turnCount : 0,
      primaryModelId: sess.primaryModelId || undefined,
      lastContextTokens: 0,
      contextWindow: null,
      contextUsedPercent: null,
      lastActivity: (data && data.updatedAt) || new Date().toISOString(),
    };
    if (Array.isArray(data.turns) && data.turns.length) {
      const lastTurn = data.turns[data.turns.length - 1];
      if (lastTurn && typeof lastTurn.inputTokens === 'number') {
        const calls = Math.max(1, Number(lastTurn.modelCalls) || 1);
        stats.lastContextTokens = Math.round((lastTurn.inputTokens + (lastTurn.outputTokens || 0)) / calls);
      }
    }
    return { ok: true, stats, error: null };
  } catch (err) {
    logWarn(`Failed to parse grok usage output for ${sessionId}: ${err && err.message}`);
    return { ok: false, stats: null, error: 'Invalid JSON returned by `grok usage`.' };
  }
}

async function updateSessionStatsFromCli(sessionId) {
  if (!sessionId || !isSafeSessionId(sessionId)) {
    return { ok: false, updated: false, stats: null, error: 'Invalid session ID.' };
  }
  const expectedEpoch = conversationEpoch;
  const expectedConvId = activeConversationId;
  const fetched = await fetchSessionStatsFromCli(sessionId);
  if (conversationEpoch !== expectedEpoch || activeConversationId !== expectedConvId || lastSessionId !== sessionId) {
    return { ok: fetched.ok, updated: false, stats: null, error: fetched.error };
  }

  const base = sessionStats && sessionStats.sessionId === sessionId
    ? { ...sessionStats }
    : computeSessionStats(transcript, sessionId);

  if (fetched.ok && fetched.stats) {
    base.inputTokens = fetched.stats.inputTokens;
    base.outputTokens = fetched.stats.outputTokens;
    base.costUsd = fetched.stats.costUsd;
    base.turnCount = fetched.stats.turnCount;
    if (fetched.stats.primaryModelId) base.primaryModelId = fetched.stats.primaryModelId;
    if (!base.lastContextTokens && fetched.stats.lastContextTokens > 0) {
      base.lastContextTokens = fetched.stats.lastContextTokens;
    }
  }
  base.sessionId = sessionId;

  const cwSetting = getContextWindowSetting();
  if (cwSetting < 0) {
    base.contextWindow = null;
  } else if (cwSetting > 0) {
    base.contextWindow = cwSetting;
  } else {
    const detected = base.detectedContextWindow
      || lastContextWindow
      || await readContextWindow(base.primaryModelId || getSetting('defaultModel', '') || cliInfo.defaultModel);
    // Re-check epoch, active conversation, and sessionId after second await.
    if (conversationEpoch !== expectedEpoch || activeConversationId !== expectedConvId || lastSessionId !== sessionId) {
      return { ok: fetched.ok, updated: false, stats: null, error: fetched.error };
    }
    if (detected) {
      lastContextWindow = detected;
      base.detectedContextWindow = detected;
      base.contextWindow = detected;
    }
  }
  applyContextWindowOverride(base);
  sessionStats = base;
  if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
  return { ok: fetched.ok, updated: true, stats: sessionStats, error: fetched.error };
}

// ---- conversation helpers: summary (cancellable) & export ----

function cancelActiveSummary() {
  activeSummaryToken++;
  summarizing = false;
  if (activeSummaryHandle) {
    const h = activeSummaryHandle;
    activeSummaryHandle = null;
    try { h.cancel(); } catch (_) { /* ignore */ }
  }
}

async function generateConversationSummary(digest, expectedToken) {
  if (!isWorkspaceTrusted()) return null;
  if (expectedToken !== undefined && activeSummaryToken !== expectedToken) return null;
  const prompt = [
    'You are continuing an AI coding-assistant conversation. Summarize the conversation below so that work can continue seamlessly in a fresh session.',
    'Include: the user\u2019s goal, key decisions made, files created or modified (with paths), important code details, the current state of the work, and the next steps.',
    'Be dense and factual. Plain text only, no preamble.',
    '',
    '=== CONVERSATION ===',
    digest,
    '=== END ===',
  ].join('\n');
  const args = ['-p', '--no-memory', '--permission-mode', 'plan', '--max-turns', '1'];
  const compactModel = String(getSetting('compactModel', '') || '').trim();
  if (compactModel && isSafeCliValue(compactModel)) args.push('-m', compactModel);

  let myHandle = null;
  const res = await runCli(args, 180000, prompt, {
    onSpawn: (h) => {
      if (expectedToken !== undefined && activeSummaryToken !== expectedToken) {
        try { h.cancel(); } catch (_) { /* ignore */ }
        return;
      }
      myHandle = h;
      activeSummaryHandle = h;
    },
  });
  if (activeSummaryHandle === myHandle) activeSummaryHandle = null;
  if (expectedToken !== undefined && activeSummaryToken !== expectedToken) {
    return null;
  }
  const text = (res.out || '').trim();
  if (!res.ok || !text) {
    // Redact res.out — never log model output or user code to LogOutputChannel.
    const errSnippet = (res.err || '').trim().slice(0, 300);
    logError(`Summary call failed (code=${res.code}, signal=${res.signal}, timedOut=${Boolean(res.timedOut)}, cancelled=${Boolean(res.cancelled)})${errSnippet ? ': ' + errSnippet : ''}`);
    return null;
  }
  return text;
}

async function exportConversationMarkdown(id) {
  let source = transcript;
  let title = titleFromTranscript(transcript);
  if (id) {
    await ensureDurableHistoryMerged();
    const entry = await resolveFullEntry(id);
    if (!entry) { vscode.window.showWarningMessage('Conversation not found.'); return; }
    source = entry.transcript || [];
    title = entry.title || title;
  }
  if (!source || !source.length) { vscode.window.showInformationMessage('Nothing to export yet.'); return; }
  const dir = path.join(os.homedir(), '.grok-build-exports');
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    try { await fs.promises.chmod(dir, 0o700); } catch (_) { /* ignore */ }
  } catch (_) { /* ignore */ }
  const safe = (title || 'conversation').replace(/[^a-z0-9\-_ ]/gi, '').trim().slice(0, 40).replace(/\s+/g, '-') || 'conversation';
  const file = path.join(dir, `${safe}-${Date.now().toString(36)}.md`);
  try {
    await fs.promises.writeFile(file, transcriptToMarkdown(source, title), { encoding: 'utf8', mode: 0o600 });
    try { await fs.promises.chmod(file, 0o600); } catch (_) { /* ignore */ }
  } catch (err) {
    vscode.window.showWarningMessage(`Export failed: ${err && err.message}`);
    return;
  }
  try { await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true }); } catch (_) { /* open is best-effort */ }
  vscode.window.showInformationMessage(`Exported conversation to ${file}`);
}

async function runSteerTurn(kind, rest) {
  const task = String(rest || '').trim();
  const prompt = buildSteerPrompt(kind, task);
  if (!prompt) return;
  const override = steerEffortOverride(getSetting('reasoningEffort', ''));
  await runTurn(prompt, `/${kind}${task ? ` ${task}` : ''}`, override ? { effortOverride: override } : undefined);
}

async function handleSlashCommand(text, opts) {
  if (typeof text !== 'string' || !text.startsWith('/')) return false;
  const { cmd, rest, arg1 } = splitSlashInput(text);
  if (!cmd) return false;
  const entry = lookupSlashCommand(cmd, slashCommands);
  if (!entry) return false;

  const st = currentState();
  switch (entry.handler) {
    case 'handleContextWindow': {
      if (!sessionStats && st.sessionId && isWorkspaceTrusted()) {
        sessionStats = computeSessionStats(transcript, st.sessionId);
        await updateSessionStatsFromCli(st.sessionId);
        refreshUi();
      }
      const cwSetting = getContextWindowSetting();
      if (cwSetting < 0) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Context window bar is hidden (grokBuild.contextWindowTokens = -1). Set to 0 for auto-detect.' } });
      } else {
        let cw = (sessionStats && sessionStats.contextWindow) || (cwSetting > 0 ? cwSetting : null);
        if (!cw) {
          cw = await readContextWindow(st.model || cliInfo.defaultModel);
        }
        if (cw) {
          const usedTok = (sessionStats && sessionStats.lastContextTokens) || 0;
          const pct = usedTok > 0 ? ((usedTok / cw) * 100).toFixed(1) : null;
          const usedStr = usedTok > 0
            ? `~${usedTok.toLocaleString()} / ${cw.toLocaleString()} tokens (${pct}% used)`
            : `${cw.toLocaleString()} tokens`;
          postChat({ type: 'event', event: { kind: 'addNotice', text: `Context window: ${usedStr}` } });
        } else {
          postChat({ type: 'event', event: { kind: 'addNotice', text: 'Context window info not available yet. Send a message first.' } });
        }
      }
      break;
    }
    case 'handleUsage': {
      const explicitSid = arg1.trim();
      const targetSid = explicitSid || st.sessionId;
      if (!targetSid) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'No session ID available. Start a conversation first.' } });
        break;
      }
      if (!isSafeSessionId(targetSid)) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Invalid session ID: ${targetSid}` } });
        break;
      }
      if (!isWorkspaceTrusted()) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Workspace is untrusted — trust this workspace to run `grok usage`.' } });
        break;
      }
      if (explicitSid && explicitSid !== st.sessionId) {
        const fetched = await fetchSessionStatsFromCli(explicitSid);
        if (!fetched.ok || !fetched.stats) {
          postChat({ type: 'event', event: { kind: 'addNotice', text: `Could not load usage for ${explicitSid.slice(0, 16)}: ${fetched.error || 'unknown error'}` } });
          break;
        }
        const s = fetched.stats;
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Usage for ${explicitSid.slice(0, 8)}: ${s.inputTokens.toLocaleString()} in / ${s.outputTokens.toLocaleString()} out, $${s.costUsd.toFixed(4)} (${s.turnCount} turns)` } });
      } else {
        const res = await updateSessionStatsFromCli(targetSid);
        if (res.ok && res.stats) {
          refreshUi();
          const s = res.stats;
          postChat({ type: 'event', event: { kind: 'addNotice', text: `Usage for ${targetSid.slice(0, 8)}: ${s.inputTokens.toLocaleString()} in / ${s.outputTokens.toLocaleString()} out, $${s.costUsd.toFixed(4)}` } });
        } else {
          postChat({ type: 'event', event: { kind: 'addNotice', text: `Could not refresh usage for ${targetSid.slice(0, 8)}: ${res.error || 'unknown error'}` } });
        }
      }
      break;
    }
    case 'handleSettings':
      createSettingsPanel(ctx).reveal();
      break;
    case 'handleHistory':
      await ensureDurableHistoryMerged();
      postChat({ type: 'showHistory' });
      break;
    case 'handleLogin':
      startSignIn();
      break;
    case 'handleLogout':
      await signOutReal();
      break;
    case 'handlePrivacy':
      postChat({
        type: 'event',
        event: {
          kind: 'addNotice',
          text: 'Privacy: Grok Build uses your grok.com CLI credentials (~/.grok/auth.json) and stores workspace history in .grok-build-history/. Manage account data retention on grok.com, or sign out / clear history in Settings.',
        },
      });
      break;
    case 'handleTimestamps': {
      const val = arg1.trim().toLowerCase();
      if (!val || !TIMESTAMP_MODES.includes(val)) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Usage: /timestamps <off|minimal|on>. Current: ${getSetting('timestamps', 'off')}.` } });
        break;
      }
      const res = await updateConfigSafe('timestamps', val);
      refreshUi();
      postChat({ type: 'event', event: { kind: 'addNotice', text: res.ok ? `Timestamps set to ${val}.` : `Failed to save timestamps: ${res.error}` } });
      break;
    }
    case 'handleAlwaysApprove': {
      const res = await updateConfigSafe('permissionMode', 'bypassPermissions');
      refreshUi();
      postChat({ type: 'event', event: { kind: 'addNotice', text: res.ok ? 'Always approve enabled (bypassPermissions).' : `Failed to update permission mode: ${res.error}` } });
      break;
    }
    case 'handleAutoReview': {
      const res = await updateConfigSafe('permissionMode', 'auto');
      refreshUi();
      postChat({ type: 'event', event: { kind: 'addNotice', text: res.ok ? 'Auto-review enabled.' : `Failed to update permission mode: ${res.error}` } });
      break;
    }
    case 'handleMultiline':
      postChat({ type: 'event', event: { kind: 'addNotice', text: 'Multiline: Shift+Enter for newline, Enter to send.' } });
      break;
    case 'handleCompact': {
      if (!isWorkspaceTrusted()) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Workspace is untrusted — trust this workspace before compacting.' } });
        break;
      }
      if (summarizing) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Compaction or fork summary is already in progress.' } });
        break;
      }
      const hasContent = transcript.some((ev) => ev.kind === 'turn_start' && ev.prompt);
      if (!hasContent) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Nothing to compact yet — send a message first.' } });
        break;
      }
      if (running) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'Wait for the current turn to finish before compacting.' } });
        break;
      }
      const startEpoch = conversationEpoch;
      const startTurnId = activeTurnId;
      const summaryToken = ++activeSummaryToken;
      const digest = buildTranscriptDigest(transcript);
      postChat({ type: 'event', event: { kind: 'addNotice', text: 'Compacting — summarizing the conversation with grok (uses your subscription)…' } });
      summarizing = true;
      refreshUi();
      const compactTask = (async () => {
        let summary = null;
        try {
          summary = await generateConversationSummary(digest, summaryToken);
        } finally {
          if (activeSummaryToken === summaryToken) summarizing = false;
        }
        if (activeSummaryToken !== summaryToken || conversationEpoch !== startEpoch || activeTurnId !== startTurnId || running) {
          if (activeSummaryToken === summaryToken) refreshUi();
          logInfo('Discarding /compact result because the conversation, summary, or turn changed during summarization.');
          return;
        }
        if (!summary) {
          refreshUi();
          postChat({ type: 'event', event: { kind: 'addNotice', text: 'Compaction failed — the summary call did not succeed. Keeping the current session.' } });
          return;
        }
        compactSeed = summary;
        lastSessionId = null;
        hintSentForSessionId = null;
        if (sessionStats) {
          sessionStats = {
            ...sessionStats,
            sessionId: null,
            lastContextTokens: 0,
            contextUsedPercent: null,
          };
          if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
        }
        if (ctx) await ctx.workspaceState.update(SESSION_KEY, null);
        refreshUi();
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Compacted (${summary.length} chars). The next message starts a fresh session seeded with the summary.` } });
      })();
      if (opts && opts.backgroundCompact) {
        compactTask.catch((err) => {
          logWarn(`Background /compact failed: ${(err && err.message) || String(err)}`);
        });
      } else {
        await compactTask;
      }
      break;
    }
    case 'handleModel': {
      const wanted = arg1.trim();
      if (wanted) {
        if (!isSafeCliValue(wanted)) {
          postChat({ type: 'event', event: { kind: 'addNotice', text: `Invalid model ID: "${wanted}" (cannot start with "-" or contain whitespace).` } });
          break;
        }
        const res = await updateConfigSafe('defaultModel', wanted);
        if (res.ok) await resetContextWindowForModelChange();
        refreshUi();
        postChat({ type: 'event', event: { kind: 'addNotice', text: res.ok ? `Model set to ${wanted}.` : `Failed to update model: ${res.error}` } });
      } else {
        const models = cliInfo.models && cliInfo.models.length
          ? cliInfo.models.join(', ')
          : 'unknown — click Refresh status in Settings → Auth';
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Current model: ${st.model || 'CLI default'}. Available: ${models}` } });
      }
      break;
    }
    case 'handleNew':
      await handleWebviewMessage({ type: 'newChat' });
      break;
    case 'handleEffort': {
      const wanted = arg1.trim().toLowerCase();
      if (!REASONING_EFFORTS.includes(wanted)) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Usage: /effort <low|medium|high|xhigh> or /effort (clears). Current: ${getSetting('reasoningEffort', '') || 'CLI default'}.` } });
        break;
      }
      const res = await updateConfigSafe('reasoningEffort', wanted);
      refreshUi();
      postChat({ type: 'event', event: { kind: 'addNotice', text: res.ok ? (wanted ? `Reasoning effort set to ${wanted}.` : 'Reasoning effort cleared (CLI default).') : `Failed to update reasoning effort: ${res.error}` } });
      break;
    }
    case 'handleMcp':
      await publishMcpList(undefined, { emitNotice: true });
      break;
    case 'handleSearch': {
      await getCodeIndex().search(rest, { inline: false });
      break;
    }
    case 'handlePlan':
    case 'handleDeepPlanning':
    case 'handleReview':
    case 'handleReviewTeam':
    case 'handleBoost': {
      if (entry.steerKind) {
        await runSteerTurn(entry.steerKind, rest);
      }
      break;
    }
    case 'handleSkillsList': {
      if (!discoveredSkills.length) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: 'No user-invocable skills found. Add SKILL.md files with `user-invocable: true` under ~/.grok/skills/ or .grok/skills/.' } });
        break;
      }
      const list = discoveredSkills.map((sk) => `/${sk.name}${sk.argumentHint ? ' ' + sk.argumentHint : ''}`).join(', ');
      postChat({ type: 'event', event: { kind: 'addNotice', text: `Skills: ${list}` } });
      break;
    }
    case 'handleSkillInvoke': {
      const skill = entry.__skill;
      if (!skill) break;
      const userArgs = rest;
      const expanded = `${skill.body}\n\n---\nUser request: ${userArgs || '(no arguments given)'}`;
      await runTurn(expanded, `${cmd}${userArgs ? ' ' + userArgs : ''}`);
      break;
    }
    case 'handleExport':
      await exportConversationMarkdown();
      break;
    default:
      return false;
  }
  return true;
}

async function togglePin(id) {
  const sid = String(id || '');
  if (!SAFE_ID_RE.test(sid)) return;
  await ensureDurableHistoryMerged();
  return enqueueHistoryOp(async () => {
    const entry = conversations.find((c) => c.id === sid);
    if (!entry) return;
    entry.pinned = !entry.pinned;
    historyMutationGen++;
    const full = await resolveFullEntry(sid);
    if (full) {
      full.pinned = entry.pinned;
      await writeHistoryFileInternal(full);
    }
    await persistConversationMetadata();
    refreshUi();
    broadcastHistory();
  });
}

async function forkConversation(id) {
  if (summarizing || forking) {
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'A summary or fork is already in progress. Wait for it to finish or stop it before forking.' } });
    return;
  }
  forking = true;
  const forkStartEpoch = conversationEpoch;
  let forked = null;
  let snap = null;
  let loaded = false;
  try {
    await ensureDurableHistoryMerged();
    if (conversationEpoch !== forkStartEpoch) return;
    const entry = await resolveFullEntry(id);
    if (!entry || conversationEpoch !== forkStartEpoch) return;
    const now = new Date().toISOString();
    const baseTitle = (entry.title || 'Untitled').replace(/ \(fork\)$/, '');
    snap = sanitizeTranscriptEvents(entry.transcript || []);
    forked = {
      id: crypto.randomUUID(),
      title: `${baseTitle} (fork)`,
      preview: entry.preview || summarizeTranscriptForPreview(snap),
      createdAt: now,
      updatedAt: now,
      sessionId: null,
      pinned: false,
      turnCount: snap.filter((e) => e.kind === 'turn_start').length,
      transcript: snap,
    };

    let committed = false;
    await enqueueHistoryOp(async () => {
      if (conversationEpoch !== forkStartEpoch) return;
      // Set activeConversationId BEFORE trimming so the newly forked conversation is never evicted.
      activeConversationId = forked.id;
      historyMutationGen++;
      cacheTranscript(forked.id, snap);
      conversations.unshift(historyMetadata(forked));
      await trimHistoryToLimitInternal();
      await writeHistoryFileInternal(forked);
      await persistConversationMetadata();
      await persistActiveConversationId();
      committed = true;
    });
    if (!committed || conversationEpoch !== forkStartEpoch) return;

    loaded = await loadHistoryEntry(forked.id, { resetContextBar: true });
    broadcastHistory();
  } finally {
    forking = false;
  }
  if (!forked || !loaded || activeConversationId !== forked.id) return;

  if (!isWorkspaceTrusted()) {
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Fork created (workspace untrusted — skipping automatic summary call).' } });
    return;
  }
  const forkId = forked.id;
  const startEpoch = conversationEpoch;
  const startTurnId = activeTurnId;
  const summaryToken = ++activeSummaryToken;
  postChat({ type: 'event', event: { kind: 'addNotice', text: 'Fork created — summarizing the source conversation with grok to seed the new session…' } });
  summarizing = true;
  refreshUi();
  let summary = null;
  try {
    summary = await generateConversationSummary(buildTranscriptDigest(snap), summaryToken);
  } finally {
    if (activeSummaryToken === summaryToken) summarizing = false;
  }
  if (activeSummaryToken !== summaryToken || conversationEpoch !== startEpoch || activeConversationId !== forkId || activeTurnId !== startTurnId || running) {
    if (activeSummaryToken === summaryToken) refreshUi();
    logInfo('Discarding fork summary because the user switched conversations, cancelled, or started a turn.');
    return;
  }
  if (summary) {
    compactSeed = summary;
    refreshUi();
    postChat({ type: 'event', event: { kind: 'addNotice', text: `Fork ready. The next message starts a fresh session seeded with the summary (${summary.length} chars).` } });
  } else {
    refreshUi();
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Fork ready, but the summary call failed — the next message starts a fresh session without prior context.' } });
  }
}

async function isNonSymlinkRegularFileOrMissing(filePath) {
  try {
    const stat = await fs.promises.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

async function maybeOfferGitignore() {
  try {
    if (!ctx || !isWorkspaceTrusted() || ctx.workspaceState.get('grokBuild.gitignorePrompted', false)) return;
    const cwd = workspaceCwd();
    if (!fs.existsSync(path.join(cwd, '.git'))) return;
    const gi = path.join(cwd, '.gitignore');
    if (!(await isNonSymlinkRegularFileOrMissing(gi))) {
      logWarn(`Refused to modify symlinked or non-regular .gitignore at ${gi}`);
      await ctx.workspaceState.update('grokBuild.gitignorePrompted', true);
      return;
    }
    let text = '';
    try { text = await fs.promises.readFile(gi, 'utf8'); } catch (_) { /* no file yet */ }
    if (text.split('\n').some((l) => l.trim() === HISTORY_DIR || l.trim() === HISTORY_DIR + '/')) {
      await ctx.workspaceState.update('grokBuild.gitignorePrompted', true);
      return;
    }
    await ctx.workspaceState.update('grokBuild.gitignorePrompted', true);
    const pick = await vscode.window.showInformationMessage(
      'Grok Build stores conversation history in `.grok-build-history/` inside this workspace. Add it to .gitignore?',
      'Add to .gitignore',
      'Not now'
    );
    if (pick === 'Add to .gitignore') {
      if (!(await isNonSymlinkRegularFileOrMissing(gi))) {
        logWarn(`Refused to write symlinked or non-regular .gitignore at ${gi}`);
        return;
      }
      const prefix = text && !text.endsWith('\n') ? '\n' : '';
      await fs.promises.writeFile(gi, text + prefix + `\n# Grok Build conversation history\n${HISTORY_DIR}/\n`, 'utf8');
      vscode.window.showInformationMessage('Added `.grok-build-history/` to .gitignore.');
    }
  } catch (err) {
    logWarn(`maybeOfferGitignore failed: ${err && err.message}`);
  }
}

/** Real sign-out: runs `grok logout`, which clears cached credentials. */
async function signOutReal() {
  if (!isWorkspaceTrusted()) {
    refreshUi();
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Workspace is untrusted — trust this workspace before running `grok logout`.' } });
    return;
  }
  authEpoch++;
  postChat({ type: 'event', event: { kind: 'addNotice', text: 'Signing out via `grok logout`…' } });
  const res = await runCli(['logout'], 20000);
  if (res.ok) {
    authEpoch++;
    cliInfo = { models: [], defaultModel: '', auth: 'signed-out', version: cliInfo.version, checked: true };
    refreshUi();
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Signed out (credentials cleared). Use /login to re-authenticate.' } });
  } else {
    refreshUi();
    const detail = (res.err || res.out || '').trim().split('\n').slice(-2).join(' ');
    postChat({ type: 'event', event: { kind: 'addNotice', text: `grok logout did not succeed${detail ? `: ${detail}` : ''}. You may need to sign out from the CLI.` } });
  }
}

/**
 * Paste terminal output:
 * 1. Selected terminal text (`copySelection`)
 * 2. Last shell-integration command output (`copyLastCommandOutput`)
 * 3. Fallback: `selectAll` -> `copySelection` -> `clearSelection`
 * Always verifies clipboard changed via sentinel and restores original clipboard.
 */
async function useTerminalContext() {
  const prevClip = await vscode.env.clipboard.readText().catch(() => '');
  const sentinel = `__grok_term_probe_${crypto.randomBytes(8).toString('hex')}__`;
  let captured = '';
  const tryProbe = async (fn) => {
    await vscode.env.clipboard.writeText(sentinel);
    await fn();
    const text = await vscode.env.clipboard.readText().catch(() => sentinel);
    return (text && text !== sentinel && text.trim()) ? text : '';
  };
  try {
    captured = await tryProbe(() =>
      vscode.commands.executeCommand('workbench.action.terminal.copySelection').catch(() => undefined));
    if (!captured) {
      captured = await tryProbe(() =>
        vscode.commands.executeCommand('workbench.action.terminal.copyLastCommandOutput').catch(() => undefined));
    }
    if (!captured) {
      captured = await tryProbe(async () => {
        await vscode.commands.executeCommand('workbench.action.terminal.selectAll').catch(() => undefined);
        await vscode.commands.executeCommand('workbench.action.terminal.copySelection').catch(() => undefined);
        await vscode.commands.executeCommand('workbench.action.terminal.clearSelection').catch(() => undefined);
      });
    }
  } finally {
    await vscode.env.clipboard.writeText(prevClip).catch(() => undefined);
  }
  if (!captured) {
    vscode.window.showInformationMessage('No terminal output captured. Select text in the terminal and retry, or run a command that produces output first.');
    return;
  }
  const tail = captured.length > 6000
    ? `…(earlier output omitted)\n${captured.slice(-6000)}`
    : captured;
  await focusChat();
  prefill(`Terminal output:\n\`\`\`\n${tail}\n\`\`\`\n\n`);
}

function getEffectiveActiveEditor() {
  const cur = vscode.window.activeTextEditor;
  if (cur && cur.document && (!cur.document.uri || cur.document.uri.scheme === undefined || cur.document.uri.scheme === 'file')) {
    return cur;
  }
  if (lastActiveEditor && lastActiveEditor.document && !lastActiveEditor.document.isClosed) {
    return lastActiveEditor;
  }
  return null;
}

function activeFileLabel() {
  const ed = getEffectiveActiveEditor();
  if (!ed || !ed.document || !ed.document.uri) return '';
  const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
  return rel ? path.basename(rel) : '';
}

function isSecretFilePath(filePath) {
  return SECRET_FILE_RE.test(String(filePath || ''));
}

function currentState() {
  const configuredModel = String(getSetting('defaultModel', '') || '').trim();
  const effectiveModel = configuredModel || cliInfo.defaultModel || '';
  const rawExtraArgs = getSetting('extraArgs', []);
  return {
    model: effectiveModel,
    configuredModel,
    models: cliInfo.models,
    mode: getSetting('permissionMode', 'bypassPermissions') || 'bypassPermissions',
    showThinking: getSetting('showThinking', true) !== false,
    sessionId: lastSessionId,
    activeConversationId,
    conversationEpoch,
    busy: running,
    summarizing,
    auth: cliInfo.auth,
    cwd: workspaceCwd(),
    trusted: isWorkspaceTrusted(),
    sessionStats,
    executablePath: getSetting('executablePath', '') || '',
    extraArgs: Array.isArray(rawExtraArgs) ? rawExtraArgs : [],
    cliVersion: cliInfo.version || '',
    cliChecked: cliInfo.checked === true,
    autoIncludeActiveFile: getSetting('autoIncludeActiveFile', false) === true,
    activeFileName: activeFileLabel(),
    contextWindowTokens: getContextWindowSetting(),
    hasCompactSeed: !!compactSeed,
    compactModel: getSetting('compactModel', '') || '',
    reasoningEffort: getSetting('reasoningEffort', '') || '',
    streamPartial: getSetting('streamPartial', true) !== false,
    maxHistory: maxHistoryLimit(),
    timestamps: getSetting('timestamps', 'off') || 'off',
    embeddings: getEmbeddingsConfig(),
    skills: discoveredSkills.map((sk) => ({ cmd: '/' + sk.name, desc: clipSkillText(sk.description) })),
    slashCommands: serializeSlashCommandsForUi(slashCommands, { webOnly: false }),
    capabilities: { openFile: true, history: true, settingsPanel: true, fileContext: true },
  };
}

function flushTranscriptNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (ctx) {
    return Promise.resolve(ctx.workspaceState.update(TRANSCRIPT_KEY, transcript.slice())).catch((err) => {
      logWarn(`Failed to persist transcript: ${(err && err.message) || String(err)}`);
    });
  }
  return Promise.resolve();
}

function persistTranscriptSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (ctx) {
      Promise.resolve(ctx.workspaceState.update(TRANSCRIPT_KEY, transcript.slice())).catch((err) => {
        logWarn(`Failed to persist transcript: ${(err && err.message) || String(err)}`);
      });
    }
  }, 3000);
  if (persistTimer && typeof persistTimer.unref === 'function') persistTimer.unref();
}

function pushTranscript(entry) {
  const copy = { ...entry };
  if (copy.kind === 'turn_error' && 'retryPrompt' in copy) delete copy.retryPrompt;
  transcript.push(copy);
  if (transcript.length > MAX_TRANSCRIPT) transcript = transcript.slice(-MAX_TRANSCRIPT);
  persistTranscriptSoon();
}

function post(message, target) {
  if (!target && liveIpc && message && message.type === 'state') {
    liveIpc.publish(message);
  }
  if (target) {
    try { target.postMessage(message); } catch (_) { /* webview gone */ }
    return;
  }
  for (const webview of chatSurfaces) {
    try { webview.postMessage(message); } catch (_) { /* webview gone */ }
  }
  for (const webview of settingsSurfaces) {
    try { webview.postMessage(message); } catch (_) { /* webview gone */ }
  }
}

function postChat(message, target) {
  if (!target && liveIpc && message && (message.type === 'event' || message.type === 'transcript' || message.type === 'clear')) {
    liveIpc.publish(message);
  }
  if (target) {
    try { target.postMessage(message); } catch (_) { /* webview gone */ }
    return;
  }
  for (const webview of chatSurfaces) {
    try { webview.postMessage(message); } catch (_) { /* webview gone */ }
  }
}

function emitEvent(event) {
  if (event.kind === 'text_delta' || event.kind === 'thinking_delta') {
    const last = transcript.length ? transcript[transcript.length - 1] : null;
    if (last && last.kind === event.kind) {
      last.text += event.text;
      persistTranscriptSoon();
      postChat({ type: 'event', event });
      return;
    }
  }
  pushTranscript(event);
  postChat({ type: 'event', event });
}

function getWebviewHtml(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  const v = encodeURIComponent(EXTENSION_VERSION);
  const cssUri = `${webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'))}?v=${v}`;
  const jsUri = `${webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'))}?v=${v}`;
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
    'font-src ' + webview.cspSource,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="color-scheme" content="light dark" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<link rel="stylesheet" href="${cssUri}" />
<title>Grok Build</title>
</head>
<body>
  <header class="topbar">
    <div class="brand"><span class="logo" aria-hidden="true">◆</span><h1 class="title">Grok Build</h1><span id="authDot" class="dot" role="img" title="auth" aria-label="Authentication status unknown"></span></div>
    <div class="controls">
      <button id="mcpBtn" type="button" class="icon" aria-expanded="false" aria-controls="mcpList" title="Show or hide MCP servers" aria-label="Show or hide MCP servers">MCP</button>
      <button id="newChat" type="button" class="icon" title="New chat" aria-label="New chat">＋</button>
      <button id="history" type="button" class="icon" title="History" aria-label="Conversation history">🕒</button>
      <button id="settings" type="button" class="icon" title="Settings panel" aria-label="Open settings">⚙</button>
    </div>
  </header>
  <div id="untrustedBanner" class="untrusted-banner hidden" role="region" aria-label="Workspace trust notice">
    <span>Workspace is untrusted — Grok Build CLI is disabled until this workspace is trusted.</span>
    <button id="manageTrustBtn" type="button" class="secondary">Manage Trust</button>
  </div>
  <main id="transcript" class="transcript" role="log" aria-label="Conversation"></main>
  <div id="srStatus" class="visually-hidden" role="status" aria-live="polite" aria-atomic="true"></div>
  <div id="nowBar" class="now-bar hidden" role="status" aria-live="polite"></div>
  <section id="workbench" class="workbench" aria-label="Commands, code search, and MCP servers">
    <div id="cmdDock" class="cmd-dock" role="group" aria-label="Quick commands">
      <button type="button" class="cmd-chip" data-send="/plan" title="Plan the work, then carry it out in this turn">Plan</button>
      <button type="button" class="cmd-chip" data-send="/deep-planning" title="Inspect carefully, then finish the work in this turn">Deep</button>
      <button type="button" class="cmd-chip" data-send="/review" title="Review the current work and fix the problems found">Review</button>
      <button type="button" class="cmd-chip" data-send="/review-team" title="Review correctness, security, and tests, then fix clear problems">Team</button>
      <button type="button" class="cmd-chip" data-send="/boost" title="Keep working until the task is done">Boost</button>
      <button type="button" class="cmd-chip" data-send="/compact" title="Summarize this chat and continue in a fresh session">Compact</button>
      <button type="button" class="cmd-chip" data-send="/usage" title="Show session token and cost totals">Usage</button>
      <button type="button" class="cmd-chip" data-send="/context-window" title="Show context window size and usage">Context</button>
    </div>
    <div id="cmdBlock" class="cmd-block is-collapsed">
      <div id="cmdResizeHandle" class="cmd-resize-handle" hidden tabindex="0" role="separator" aria-orientation="horizontal" aria-valuemin="100" aria-valuemax="500" aria-valuenow="260" aria-label="Resize command list" title="Drag or use Up/Down arrows to resize command list"></div>
      <div class="mcp-head">
        <button id="cmdToggle" type="button" class="mcp-toggle" aria-expanded="false" aria-controls="slash-menu" title="Show commands and skills">
          <span class="mcp-chevron" aria-hidden="true"></span>
          <span class="mcp-label">Commands</span>
          <span id="cmdSummary" class="mcp-summary">Type / to filter, or click to browse.</span>
          <span class="mcp-cue" aria-hidden="true">Show</span>
        </button>
        <button id="cmdShorter" type="button" class="cmd-chip cmd-size" hidden title="Make the command list shorter" aria-label="Make the command list shorter">Shorter</button>
        <button id="cmdTaller" type="button" class="cmd-chip cmd-size" hidden title="Make the command list taller" aria-label="Make the command list taller">Taller</button>
      </div>
      <div id="slash-menu" class="slash-menu hidden" role="listbox" aria-label="Commands and skills" hidden></div>
    </div>
    <div id="codeBlock" class="code-search is-collapsed">
      <div class="mcp-head">
        <button id="codeToggle" type="button" class="mcp-toggle" aria-expanded="false" aria-controls="codeBody" title="Show code search">
          <span class="mcp-chevron" aria-hidden="true"></span>
          <span class="mcp-label">Code</span>
          <span id="codeSummary" class="mcp-summary">Checking the index…</span>
          <span class="mcp-cue" aria-hidden="true">Show</span>
        </button>
        <button id="codeCheck" type="button" class="cmd-chip" title="Re-check embedding proxy and index status">Check</button>
        <button id="codeRefresh" type="button" class="cmd-chip" title="Build or re-index this folder locally. This spends embedding money." disabled>Build Index</button>
        <button id="codeSearch" type="button" class="cmd-chip" title="Search the workspace code index" disabled>Search</button>
      </div>
      <div id="codeBody" class="code-body" hidden>
        <div id="codeStatusText" class="code-body-line">Build Index creates a local index for this folder. Opening this view does not index.</div>
        <div id="codeMetaLine" class="code-body-line code-body-meta"></div>
        <div id="codeDetailLine" class="code-body-line code-body-meta hidden"></div>
        <div id="codeProgressLine" class="code-body-line code-progress hidden" aria-live="polite"></div>
        <div class="code-section code-proxy-row">
          <span id="codeProxyInfo" class="code-body-meta">Proxy: checking…</span>
          <div class="code-btn-group">
            <button id="codeStartProxy" type="button" class="cmd-chip code-mini-btn" title="Start the local embedding proxy">Start Proxy</button>
            <button id="codeStopProxy" type="button" class="cmd-chip code-mini-btn" title="Stop the local embedding proxy" disabled>Stop Proxy</button>
            <button id="codeCopyProxy" type="button" class="cmd-chip code-mini-btn" title="Copy local embedding proxy start command">Copy Cmd</button>
          </div>
        </div>
        <div class="code-section code-grid">
          <label class="code-field" for="codeSourceSelect">Source
            <select id="codeSourceSelect" aria-label="Embeddings source">
              <option value="auto">Auto</option>
              <option value="kilo">Shared Kilo</option>
              <option value="local">Local</option>
              <option value="off">Off</option>
            </select>
          </label>
          <label class="code-field" for="codeKiloDbSelect">Kilo DB
            <select id="codeKiloDbSelect" aria-label="Kilo LanceDB database">
              <option value="">Auto (folder / workspace)</option>
            </select>
          </label>
          <label class="code-field" for="codeAutoHintSelect">Prompt hint
            <select id="codeAutoHintSelect" aria-label="Prompt hint policy">
              <option value="off">Off</option>
              <option value="first-turn">First turn</option>
              <option value="always">Always</option>
            </select>
          </label>
          <label class="code-field code-field-num" for="codeLimitInput">Max results
            <input id="codeLimitInput" type="number" min="1" max="50" step="1" value="8" aria-label="Max code search results" />
          </label>
          <label class="code-field code-field-num" for="codeMinScoreInput">Min score
            <input id="codeMinScoreInput" type="number" min="0" max="1" step="0.05" value="0.35" aria-label="Minimum similarity score" />
          </label>
          <div class="code-field code-field-action">
            <button id="codeClearLocal" type="button" class="cmd-chip code-mini-btn" title="Delete this folder's local semantic index" disabled>Clear Local Index</button>
          </div>
        </div>
        <div class="code-section code-search-box">
          <div class="code-search-row">
            <input id="codeSearchInput" type="text" placeholder="Search code semantically…" aria-label="Semantic code search query" />
            <button id="codeSearchSubmit" type="button" class="cmd-chip code-mini-btn" disabled>Search</button>
          </div>
          <div id="codeSearchResults" class="code-results hidden" role="region" aria-label="Code search results"></div>
        </div>
      </div>
    </div>
    <div class="mcp-block is-collapsed">
      <div class="mcp-head">
        <button id="mcpToggle" type="button" class="mcp-toggle" aria-expanded="false" aria-controls="mcpList" title="Show MCP servers">
          <span class="mcp-chevron" aria-hidden="true"></span>
          <span class="mcp-label">MCP</span>
          <span id="mcpSummary" class="mcp-summary">Loading servers…</span>
          <span class="mcp-cue" aria-hidden="true">Show</span>
        </button>
        <button id="mcpRefresh" type="button" class="cmd-chip" title="Refresh MCP servers">Refresh</button>
        <button id="mcpSave" type="button" class="cmd-chip" title="Save which servers Grok may use" disabled>Save</button>
      </div>
      <div id="mcpList" class="mcp-list" role="list" hidden></div>
      <p id="mcpEmpty" class="muted mcp-empty" hidden></p>
    </div>
  </section>
  <footer class="composer">
    <div class="composer-pickers">
      <select id="modelSelect" title="Model" aria-label="Model"></select>
      <select id="modeSelect" title="Permission mode" aria-label="Permission mode">
        <option value="bypassPermissions">tools: auto</option>
        <option value="acceptEdits">edits: auto</option>
        <option value="auto">auto-review</option>
        <option value="plan">plan (read-only)</option>
        <option value="dontAsk">strict</option>
        <option value="default">ask</option>
      </select>
    </div>
    <div class="ctxline"><span id="cwdLabel"></span><span id="statsLabel" class="muted"></span><span id="sessionLabel" class="muted"></span><span class="spacer"></span><button id="fileCtx" type="button" class="ctxtoggle" aria-pressed="false" title="Include the active editor file with every message">📎 file</button></div>
    <div id="ctxbar" class="ctxbar hidden" role="progressbar" aria-label="Context window usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" title="Estimated context usage"><div class="ctxbar-track"><div id="ctxbarfill" class="ctxbar-fill"></div></div><span id="ctxbarlabel" class="muted"></span></div>
    <div id="queueRow" class="queue hidden"></div>
    <div class="inputrow">
      <textarea id="input" rows="2" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-haspopup="listbox" aria-label="Message Grok" placeholder="Message…  Enter sends, Shift+Enter for a new line"></textarea>
      <button id="send" type="button" class="send" title="Send">Send</button>
      <button id="stop" type="button" class="stop hidden" title="Stop">Stop</button>
    </div>
    <div class="hint muted" id="hint">Enter sends · Shift+Enter newline · / opens commands · Ctrl+Alt+G opens chat</div>
  </footer>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

function getSettingsHtml(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'settings.css'));
  const extraArgsUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'extra-args.js'));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'settings.js'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
    'font-src ' + webview.cspSource,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="color-scheme" content="light dark" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<link rel="stylesheet" href="${cssUri}" />
<title>Grok Settings</title>
</head>
<body>
  <header class="topbar">
    <div class="brand"><span class="logo" aria-hidden="true">◆</span><h1 class="title">Grok Settings</h1></div>
    <div class="controls">
      <button id="back" type="button" class="icon" title="Back to chat" aria-label="Close settings">←</button>
    </div>
  </header>
  <main class="settings">
    <div class="tabbar" role="tablist" aria-label="Settings sections">
      <button id="tabbtn-general" type="button" class="tab active" role="tab" aria-selected="true" aria-controls="tab-general" tabindex="0" data-tab="general">General</button>
      <button id="tabbtn-auth" type="button" class="tab" role="tab" aria-selected="false" aria-controls="tab-auth" tabindex="-1" data-tab="auth">Auth</button>
      <button id="tabbtn-history" type="button" class="tab" role="tab" aria-selected="false" aria-controls="tab-history" tabindex="-1" data-tab="history">History</button>
      <button id="tabbtn-about" type="button" class="tab" role="tab" aria-selected="false" aria-controls="tab-about" tabindex="-1" data-tab="about">About</button>
    </div>
    <div class="tab-content" id="tab-general" role="tabpanel" aria-labelledby="tabbtn-general">
      <h2>General</h2>
      <label for="setting-model">Model <select id="setting-model"><option value="">CLI default</option></select></label>
      <label for="setting-mode">Permission mode <select id="setting-mode">
        <option value="bypassPermissions">Tools: auto</option>
        <option value="acceptEdits">Edits: auto</option>
        <option value="auto">Auto-review</option>
        <option value="plan">Plan (read-only)</option>
        <option value="dontAsk">Strict</option>
        <option value="default">Ask</option>
      </select></label>
      <label class="checkbox-row" for="setting-showthinking"><input type="checkbox" id="setting-showthinking" checked /><span>Show thinking</span></label>
      <label for="setting-exepath">Executable path <input type="text" id="setting-exepath" placeholder="Auto-detect (e.g. ~/.local/bin/grok)" /></label>
      <label for="setting-extraargs">Extra args <input type="text" id="setting-extraargs" placeholder='--flag "value with spaces"' /></label>
      <label class="checkbox-row" for="setting-includefile"><input type="checkbox" id="setting-includefile" /><span>Include active file with every message</span></label>
      <label for="setting-ctxwindow">Context window tokens (0 = auto-detect, -1 = hide) <input type="number" id="setting-ctxwindow" min="-1" step="1000" /></label>
      <label for="setting-compactmodel">Summary model for /compact and forks (empty = CLI default) <input type="text" id="setting-compactmodel" placeholder="e.g. grok-4.7-build-fast" /></label>
      <label class="checkbox-row" for="setting-streampartial"><input type="checkbox" id="setting-streampartial" checked /><span>Stream partial messages (token-by-token text)</span></label>
      <label for="setting-effort">Reasoning effort <select id="setting-effort"><option value="">CLI default</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="xhigh">xhigh</option></select></label>
      <label for="setting-timestamps">Turn timestamps <select id="setting-timestamps"><option value="off">Off</option><option value="minimal">Minimal (HH:MM)</option><option value="on">Full (HH:MM:SS)</option></select></label>
      <h2 class="section-heading">Embeddings &amp; Code Search</h2>
      <label for="setting-emb-source">Index source <select id="setting-emb-source">
        <option value="auto">Auto (local folder, then shared Kilo)</option>
        <option value="kilo">Shared Kilo LanceDB only</option>
        <option value="local">Local folder index only</option>
        <option value="off">Off</option>
      </select></label>
      <label for="setting-emb-kilodb">Kilo LanceDB database (empty = auto) <select id="setting-emb-kilodb"><option value="">Auto (folder / workspace)</option></select></label>
      <label for="setting-emb-autohint">Prompt hint injection <select id="setting-emb-autohint">
        <option value="off">Off</option>
        <option value="first-turn">First turn of session</option>
        <option value="always">Always</option>
      </select></label>
      <label for="setting-emb-limit">Max search results (1–50) <input type="number" id="setting-emb-limit" min="1" max="50" step="1" value="8" /></label>
      <label for="setting-emb-minscore">Minimum similarity score (0.0–1.0) <input type="number" id="setting-emb-minscore" min="0" max="1" step="0.05" value="0.35" /></label>
      <div class="btn-row">
        <button id="setting-save" type="button" class="send">Save</button>
        <span id="setting-dirty" class="muted hidden" aria-live="polite">Unsaved changes</span>
      </div>
      <div id="setting-error" class="form-error hidden" role="alert"></div>
      <dialog id="confirm-unsaved-dialog" aria-labelledby="confirm-unsaved-title">
        <h2 id="confirm-unsaved-title">Discard unsaved changes?</h2>
        <p class="muted">You have unsaved settings changes. Close settings and discard them?</p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="secondary" autofocus>Keep editing</button>
          <button type="submit" value="discard" class="stop">Discard &amp; close</button>
        </form>
      </dialog>
    </div>
    <div class="tab-content hidden" id="tab-auth" role="tabpanel" aria-labelledby="tabbtn-auth">
      <h2>Auth</h2>
      <div id="auth-status">Auth status: checking…</div>
      <div class="btn-row">
        <button id="auth-signin" type="button" class="send">Sign in / re-authenticate</button>
        <button id="auth-signout" type="button" class="stop">Sign out</button>
        <button id="auth-refresh" type="button" class="secondary">Refresh status</button>
      </div>
    </div>
    <div class="tab-content hidden" id="tab-history" role="tabpanel" aria-labelledby="tabbtn-history">
      <h2>History</h2>
      <p class="muted">Conversations are stored under <code>&lt;workspace&gt;/.grok-build-history/</code>. Exports go to <code>~/.grok-build-exports/</code>.</p>
      <label for="setting-maxhistory">Max entries <input type="number" id="setting-maxhistory" value="200" min="10" max="1000" /></label>
      <div class="btn-row">
        <button id="history-save-max" type="button" class="secondary">Save limit</button>
        <button id="history-list" type="button" class="send">Refresh list</button>
        <button id="history-clear" type="button" class="stop">Clear all history</button>
      </div>
      <div id="history-list-out"></div>
      <dialog id="confirm-clear-dialog" aria-labelledby="confirm-clear-title">
        <h2 id="confirm-clear-title">Clear all conversation history?</h2>
        <p class="muted">This deletes all saved conversations in this workspace and cannot be undone.</p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="secondary" autofocus>Cancel</button>
          <button type="submit" value="confirm" class="stop">Clear all</button>
        </form>
      </dialog>
    </div>
    <div class="tab-content hidden" id="tab-about" role="tabpanel" aria-labelledby="tabbtn-about">
      <h2>About</h2>
      <p>Grok Build (private VS Code extension)</p>
      <p>Version ${EXTENSION_VERSION}</p>
      <p>Drives the Grok Build CLI using your grok.com subscription.</p>
      <p id="cli-version">CLI version: checking…</p>
    </div>
  </main>
  <script nonce="${nonce}" src="${extraArgsUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

function createPanel(context) {
  if (panel) { panel.reveal(); return panel; }
  const created = vscode.window.createWebviewPanel(
    VIEW_TYPE,
    'Grok Build',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    }
  );
  attachPanel(context, created);
  return created;
}

function updateStatusBar(st) {
  if (!statusItem) return;
  const state = st || currentState();
  const model = state.model || 'default model';
  statusItem.text = state.trusted ? `$(sparkle) Grok ${model}` : '$(shield) Grok (untrusted)';
  statusItem.tooltip = state.trusted
    ? `Grok Build — ${state.mode}${state.sessionId ? `\nsession ${state.sessionId}` : ''}\nclick to open chat`
    : 'Grok Build — workspace is untrusted';
  statusItem.show();
}

function refreshUi() {
  const st = currentState();
  post({ type: 'state', state: st });
  updateStatusBar(st);
}

function validateSettingValue(key, value) {
  if (!ALLOWED_SETTINGS.includes(key)) return { ok: false };
  switch (key) {
    case 'executablePath': {
      if (typeof value !== 'string') return { ok: false };
      if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false };
      return { ok: true, value: value.trim() };
    }
    case 'defaultModel':
    case 'compactModel': {
      if (typeof value !== 'string') return { ok: false };
      const trimmed = value.trim();
      if (trimmed && !isSafeCliValue(trimmed)) return { ok: false };
      return { ok: true, value: trimmed };
    }
    case 'permissionMode':
      return typeof value === 'string' && PERMISSION_MODES.includes(value)
        ? { ok: true, value }
        : { ok: false };
    case 'reasoningEffort':
      return typeof value === 'string' && REASONING_EFFORTS.includes(value)
        ? { ok: true, value }
        : { ok: false };
    case 'timestamps':
      return typeof value === 'string' && TIMESTAMP_MODES.includes(value)
        ? { ok: true, value }
        : { ok: false };
    case 'showThinking':
    case 'autoIncludeActiveFile':
    case 'streamPartial':
      return { ok: true, value: Boolean(value) };
    case 'extraArgs':
      if (!Array.isArray(value) || value.length > 64) return { ok: false };
      return { ok: true, value: value.map((v) => String(v)).filter((v) => v.length > 0) };
    case 'contextWindowTokens': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: n < 0 ? -1 : Math.floor(n) };
    }
    case 'maxHistory': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: Math.max(10, Math.min(1000, Math.floor(n))) };
    }
    case 'embeddings.source':
      return typeof value === 'string' && semantic.EMBEDDING_SOURCES.includes(value.trim().toLowerCase())
        ? { ok: true, value: value.trim().toLowerCase() }
        : { ok: false };
    case 'embeddings.kiloDb': {
      if (typeof value !== 'string') return { ok: false };
      const trimmed = value.trim();
      if (trimmed && !semantic.isValidKiloDbName(trimmed)) return { ok: false };
      return { ok: true, value: trimmed };
    }
    case 'embeddings.autoHint':
      return typeof value === 'string' && semantic.AUTO_HINT_MODES.includes(value.trim().toLowerCase())
        ? { ok: true, value: value.trim().toLowerCase() }
        : { ok: false };
    case 'embeddings.searchLimit': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: semantic.clampLimit(n) };
    }
    case 'embeddings.searchMinScore': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: semantic.clampMinScore(n) };
    }
    default:
      return { ok: false };
  }
}

/**
 * Canonicalizes a path including non-existent tails AND dangling symlinks
 * using `lstatSync` + `readlinkSync` (loop-bounded, fail-closed returning `null`).
 */
function canonicalizePathSync(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  const tail = [];
  let hops = 0;

  while (true) {
    if (hops > MAX_SYMLINK_HOPS) return null;
    try {
      const real = fs.realpathSync(cur);
      if (!tail.length) return real;
      return path.join(real, ...tail.reverse());
    } catch (err) {
      // Check if `cur` itself is a dangling symlink (lstat succeeds while realpath throws ENOENT).
      let lstat = null;
      try { lstat = fs.lstatSync(cur); } catch (_) { lstat = null; }
      if (lstat && lstat.isSymbolicLink()) {
        hops++;
        if (hops > MAX_SYMLINK_HOPS) return null;
        let linkTarget;
        try { linkTarget = fs.readlinkSync(cur); } catch (_) { return null; }
        // Resolve relative symlink targets against the physical canonical parent directory
        // (matching POSIX kernel resolution when ancestor directories are themselves symlinks).
        let baseDir = path.dirname(cur);
        try { baseDir = fs.realpathSync(baseDir); } catch (_) { /* fall back to lexical parent if unreachable */ }
        const resolvedLink = path.resolve(baseDir, linkTarget);
        cur = tail.length ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
        tail.length = 0;
        continue;
      }
      // Fail closed on symlink loops or non-ENOENT filesystem errors (e.g. EACCES, ENOTDIR).
      if (err && err.code !== 'ENOENT') return null;
      if (lstat && !lstat.isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isCanonicalPathInsideWorkspace(canonicalTarget) {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!folders.length || !canonicalTarget) return false;
  for (const f of folders) {
    const root = canonicalizePathSync(f.uri.fsPath);
    if (!root) continue;
    if (canonicalTarget === root || canonicalTarget.startsWith(root + path.sep)) return true;
  }
  return false;
}

async function applySettingsBatch(entries, source) {
  const rejected = [];
  const appliedKeys = new Set();
  let lastError = null;
  suppressConfigRefresh++;
  try {
    for (const [key, value] of entries) {
      const checked = validateSettingValue(key, value);
      if (!checked.ok) {
        logWarn(`Rejected invalid setting update for ${key}`);
        rejected.push(String(key || ''));
        continue;
      }
      const res = await updateConfigSafe(key, checked.value);
      if (!res.ok) {
        rejected.push(String(key || ''));
        lastError = res.error;
        continue;
      }
      appliedKeys.add(key);
    }
    if (appliedKeys.has('maxHistory')) {
      await ensureDurableHistoryMerged();
      await enqueueHistoryOp(async () => {
        const trimmed = await trimHistoryToLimitInternal();
        if (trimmed) {
          await persistConversationMetadata();
          broadcastHistory();
        }
      });
    }
    if (appliedKeys.has('defaultModel')) {
      lastContextWindow = null;
      if (sessionStats) {
        sessionStats.detectedContextWindow = null;
        applyContextWindowOverride(sessionStats);
        if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
      }
    }
    if (appliedKeys.has('contextWindowTokens') && sessionStats) {
      applyContextWindowOverride(sessionStats);
      if (ctx) await ctx.workspaceState.update(STATS_KEY, sessionStats);
    }
  } finally {
    suppressConfigRefresh--;
  }
  post({
    type: 'settingsResult',
    ok: rejected.length === 0,
    rejected,
    ...(lastError ? { error: lastError } : {}),
  }, source);
  refreshUi();
  if (appliedKeys.has('contextWindowTokens') || appliedKeys.has('defaultModel')) {
    refreshDetectedContextWindowIfNeeded().catch((err) => {
      logWarn(`Context window refresh failed: ${(err && err.message) || String(err)}`);
    });
  }
  if (appliedKeys.has('executablePath')) {
    refreshCliInfo().catch((err) => {
      logWarn(`CLI refresh after executablePath change failed: ${(err && err.message) || String(err)}`);
    });
  }
  for (const key of EMBEDDINGS_SETTING_KEYS) {
    if (appliedKeys.has(key)) {
      publishCodeStatus({ fresh: true }).catch((err) => {
        logWarn(`Code status refresh after embeddings setting change failed: ${(err && err.message) || String(err)}`);
      });
      break;
    }
  }
}

async function publishCodeStatus(sourceOrOpts) {
  const opts = sourceOrOpts && typeof sourceOrOpts === 'object' && !('postMessage' in sourceOrOpts)
    ? sourceOrOpts
    : { target: sourceOrOpts, fresh: false };
  return getCodeIndex().publishStatus(opts);
}

async function handleCodeRefresh(source, opts) {
  return getCodeIndex().refresh({
    target: source,
    forceLocal: Boolean(opts && opts.forceLocal),
  });
}

async function handleSetEmbeddingsSettings(values, source) {
  if (!values || typeof values !== 'object') return;
  const entries = Object.entries(values).filter(([key]) => EMBEDDINGS_SETTING_KEYS.has(key));
  if (!entries.length) return;
  suppressConfigRefresh++;
  let changed = false;
  let rejected = false;
  try {
    for (const [key, value] of entries) {
      const checked = validateSettingValue(key, value);
      if (!checked.ok) {
        logWarn(`Rejected invalid embeddings setting update for ${key}`);
        rejected = true;
        continue;
      }
      const res = await updateConfigSafe(key, checked.value);
      if (res.ok) changed = true;
      else rejected = true;
    }
  } finally {
    suppressConfigRefresh--;
  }
  if (changed) {
    refreshUi();
    await publishCodeStatus({ fresh: true, target: source });
  } else if (rejected) {
    refreshUi();
    await publishCodeStatus({ fresh: false, target: source });
  }
}

async function handleWebviewMessage(msg, source, kind, opts) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'listMcp':
      await publishMcpList(source);
      break;
    case 'codeStatus':
      await publishCodeStatus({ fresh: Boolean(msg.fresh), target: source });
      break;
    case 'codeRefresh':
      await handleCodeRefresh(source, { forceLocal: Boolean(msg.forceLocal) });
      break;
    case 'codeCancel':
      await getCodeIndex().cancel({ target: source });
      break;
    case 'codeClearLocal':
      await getCodeIndex().clearLocal({ target: source });
      break;
    case 'codeSearch':
      await getCodeIndex().search(msg.question, { inline: true, target: source });
      break;
    case 'codeStartProxy':
      await getCodeIndex().startProxy({ target: source });
      break;
    case 'codeStopProxy':
      await getCodeIndex().stopProxy({ target: source });
      break;
    case 'setEmbeddingsSettings':
      await handleSetEmbeddingsSettings(msg.values, source);
      break;
    case 'saveMcpSelection':
      await saveMcpSelection(msg, source);
      break;
    case 'ready':
      ensureCliInitialized();
      ensureDurableHistoryMerged().catch(() => {});
      post({ type: 'state', state: currentState() }, source);
      if (kind !== 'settings') {
        if (source) readyChatSurfaces.add(source);
        postChat({ type: 'transcript', entries: transcript }, source);
        if (source && pendingPrefill) {
          postChat({ type: 'prefill', text: pendingPrefill }, source);
          pendingPrefill = '';
        }
      }
      publishCodeStatus({ fresh: false, target: source }).catch(() => {});
      break;
    case 'send':
      ensureCliInitialized();
      if (await handleSlashCommand(msg.text, opts)) break;
      await runTurn(msg.text);
      break;
    case 'stop':
      stopChild(false);
      break;
    case 'newChat':
      conversationEpoch++;
      loadHistorySeq++;
      cancelActiveSummary();
      stopChild(true);
      transcript = [];
      activeConversationId = null;
      sessionStats = null;
      lastSessionId = null;
      hintSentForSessionId = null;
      lastContextWindow = null;
      compactSeed = null;
      pendingPrefill = '';
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      if (ctx) {
        await ctx.workspaceState.update(TRANSCRIPT_KEY, transcript);
        await ctx.workspaceState.update(SESSION_KEY, null);
        await ctx.workspaceState.update(ACTIVE_CONV_KEY, null);
        await ctx.workspaceState.update(STATS_KEY, null);
      }
      postChat({ type: 'clear' });
      refreshUi();
      break;
    case 'setModel': {
      const m = String(msg.model || '').trim();
      if (m && !isSafeCliValue(m)) {
        logWarn(`Rejected unsafe model value from webview: ${m}`);
        break;
      }
      const res = await updateConfigSafe('defaultModel', m);
      if (res.ok) await resetContextWindowForModelChange();
      refreshUi();
      break;
    }
    case 'setMode': {
      const mode = String(msg.mode || 'bypassPermissions');
      if (!PERMISSION_MODES.includes(mode)) {
        logWarn(`Rejected invalid permission mode from webview: ${mode}`);
        break;
      }
      await updateConfigSafe('permissionMode', mode);
      refreshUi();
      break;
    }
    case 'updateSetting': {
      if (kind !== 'settings') {
        logWarn(`Blocked updateSetting(${msg.key}) from non-settings webview.`);
        break;
      }
      await applySettingsBatch([[msg.key, msg.value]], source);
      break;
    }
    case 'updateSettings': {
      if (kind !== 'settings') {
        logWarn('Blocked updateSettings from non-settings webview.');
        break;
      }
      const vals = msg.values && typeof msg.values === 'object' ? msg.values : null;
      if (!vals) break;
      await applySettingsBatch(Object.entries(vals), source);
      break;
    }
    case 'signIn':
      startSignIn();
      break;
    case 'signOut':
      await signOutReal();
      break;
    case 'refreshAuth':
      await refreshCliInfo();
      break;
    case 'manageTrust':
      await vscode.commands.executeCommand('workbench.trust.manage');
      break;
    case 'toggleAutoInclude': {
      const next = getSetting('autoIncludeActiveFile', false) === true ? false : true;
      await updateConfigSafe('autoIncludeActiveFile', next);
      refreshUi();
      break;
    }
    case 'openFile': {
      const raw = expandHome(String(msg.path || '').trim(), os.homedir());
      if (!raw) break;
      try {
        let resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceCwd(), raw);
        if (!path.isAbsolute(raw) && !fs.existsSync(resolved)) {
          const codeRoot = codeIndex && codeIndex.getLastStatus && codeIndex.getLastStatus() && codeIndex.getLastStatus().root;
          if (codeRoot && codeRoot !== workspaceCwd()) {
            const alt = path.resolve(codeRoot, raw);
            if (fs.existsSync(alt)) resolved = alt;
          }
        }
        const canonical = canonicalizePathSync(resolved);
        if (!canonical) {
          vscode.window.showWarningMessage(`Could not safely resolve path: ${raw}`);
          break;
        }
        if (!isCanonicalPathInsideWorkspace(canonical)) {
          const choice = await vscode.window.showWarningMessage(
            `Open file outside this workspace?\n${canonical}`,
            { modal: true },
            'Open'
          );
          if (choice !== 'Open') break;
        }
        const showOpts = { preview: true };
        const lineNum = Number(msg.line);
        if (Number.isInteger(lineNum) && lineNum >= 1 && typeof vscode.Range === 'function') {
          showOpts.selection = new vscode.Range(lineNum - 1, 0, lineNum - 1, 0);
        }
        await vscode.window.showTextDocument(vscode.Uri.file(canonical), showOpts);
      } catch (err) {
        vscode.window.showWarningMessage(`Could not open ${raw}: ${err && err.message}`);
      }
      break;
    }
    case 'exportHistory':
      await exportConversationMarkdown(msg.id || null);
      break;
    case 'togglePinHistory':
      await togglePin(msg.id);
      break;
    case 'forkHistory':
      await forkConversation(msg.id);
      break;
    case 'closeSettingsPanel':
      if (kind !== 'settings') {
        logWarn('Blocked closeSettingsPanel from non-settings webview.');
        break;
      }
      if (settingsPanel) settingsPanel.dispose();
      break;
    case 'openSettings':
    case 'openSettingsPanel':
      await vscode.commands.executeCommand('grokBuild.openSettings');
      break;
    case 'listHistory':
      if (!historyMerged && isWorkspaceTrusted()) await ensureDurableHistoryMerged();
      post({ type: 'history', entries: sortedConversations() }, source);
      break;
    case 'loadHistory':
      await loadHistoryEntry(msg.id);
      break;
    case 'deleteHistory':
      await deleteHistoryEntry(msg.id);
      break;
    case 'clearAllHistory':
      if (kind !== 'settings') {
        logWarn('Blocked clearAllHistory from non-settings webview.');
        break;
      }
      await clearAllHistory();
      break;
    case 'getStats':
      post({ type: 'stats', stats: sessionStats }, source);
      break;
    case 'openExternal':
      if (isSafeExternalUrl(msg.href)) {
        await vscode.env.openExternal(vscode.Uri.parse(msg.href.trim()));
      } else {
        logWarn('Blocked unsafe external URL from webview.');
      }
      break;
    default:
      break;
  }
}

function stopChild(detach) {
  const hadSummary = summarizing || Boolean(activeSummaryHandle);
  const hadPreSpawn = !activeTurn && preSpawnTurnId !== 0;
  cancelActiveSummary();
  if (preSpawnAbort) {
    try { preSpawnAbort.abort(); } catch (_) { /* ignore */ }
    preSpawnAbort = null;
  }
  const handle = activeTurn;
  if (detach || hadPreSpawn) {
    activeTurnId++;
    preSpawnTurnId = 0;
    activeTurn = null;
    running = false;
  }
  if (handle) {
    handle.stop(Boolean(detach));
  } else if (hadPreSpawn && !detach) {
    emitEvent({ kind: 'turn_end', cancelled: true, code: null, signal: null });
    void flushTranscriptNow();
    refreshUi();
  } else if (hadSummary && !detach) {
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Summarization cancelled.' } });
    refreshUi();
  }
}

function notifyTurnFinished(summary) {
  try {
    if (!summary || summary.cancelled) return;
    const winState = vscode.window && vscode.window.state;
    if (!winState || winState.focused !== false) return;
    const text = summary.failed || summary.turnResultFailed
      ? 'Grok finished a turn with an error.'
      : 'Grok finished a turn.';
    Promise.resolve(vscode.window.showInformationMessage(text, 'Show')).then((choice) => {
      if (choice !== 'Show') return;
      Promise.resolve(vscode.commands.executeCommand(`${VIEW_ID}.focus`)).catch(() => {});
    }).catch(() => {});
  } catch (_) { /* test doubles may omit this API */ }
}

async function runTurn(text, displayPrompt, turnOpts) {
  const prompt = String(text || '').trim();
  if (!prompt) return;
  const shownPrompt = displayPrompt != null ? String(displayPrompt) : prompt;
  const options = turnOpts && typeof turnOpts === 'object' ? turnOpts : {};

  if (running) {
    postChat({
      type: 'event',
      event: {
        kind: 'turn_error',
        message: 'A turn is already running. Wait for it to finish or stop it before sending another message.',
        retryPrompt: shownPrompt,
      },
    });
    return;
  }
  if (!isWorkspaceTrusted()) {
    postChat({
      type: 'event',
      event: {
        kind: 'turn_error',
        message: 'Workspace is untrusted. Trust this workspace in VS Code before running Grok Build CLI.',
        action: 'trust',
        retryPrompt: shownPrompt,
      },
    });
    return;
  }

  const turnId = ++activeTurnId;
  loadHistorySeq++;
  const turnEpoch = conversationEpoch;
  running = true;
  const st = currentState();
  emitEvent({
    kind: 'turn_start',
    prompt: shownPrompt,
    model: st.model || null,
    mode: st.mode,
    timestamp: new Date().toISOString(),
  });
  refreshUi();

  let cliPrompt = prompt;
  const usedCompactSeed = compactSeed;
  if (usedCompactSeed) {
    cliPrompt = `Context from earlier in this conversation (summary of prior turns, produced by grok):\n\n${usedCompactSeed}\n\n---\n\nContinue the conversation. The user's next message follows:\n\n${cliPrompt}`;
  }
  if (getSetting('autoIncludeActiveFile', false) === true) {
    const editor = getEffectiveActiveEditor();
    if (editor && editor.document) {
      const fsPath = editor.document.uri && editor.document.uri.fsPath;
      const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
      const canonical = fsPath ? canonicalizePathSync(fsPath) : null;
      if (isSecretFilePath(rel) || isSecretFilePath(fsPath) || (canonical && isSecretFilePath(canonical))) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Skipped auto-including sensitive file: ${rel}` } });
      } else if (!fsPath || !isCanonicalPathInsideWorkspace(canonical)) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: `Skipped auto-including file outside workspace: ${rel}` } });
      } else {
        const content = editor.document.getText().slice(0, 8000);
        cliPrompt = `Active file \`${rel}\` (current editor content):\n\n\`\`\`\n${content}\n\`\`\`\n\n${cliPrompt}`;
      }
    }
  }
  preSpawnTurnId = turnId;
  const isFirstTurn = !lastSessionId || hintSentForSessionId !== lastSessionId;
  const probeAc = new AbortController();
  preSpawnAbort = probeAc;
  let injectedHint = false;
  try {
    const hint = await getCodeIndex().getTurnHint({ isFirstTurn, signal: probeAc.signal });
    if (hint) {
      cliPrompt = hint + cliPrompt;
      injectedHint = true;
    }
  } catch (err) {
    logWarn(`Code search hint check failed: ${(err && err.message) || String(err)}`);
  } finally {
    if (preSpawnAbort === probeAc) preSpawnAbort = null;
    if (preSpawnTurnId === turnId) preSpawnTurnId = 0;
  }
  if (turnId !== activeTurnId || conversationEpoch !== turnEpoch || !running || !ctx) {
    return;
  }
  if (injectedHint) {
    hintSentForSessionId = lastSessionId || '__pending__';
  }

  const mode = PERMISSION_MODES.includes(st.mode) ? st.mode : 'bypassPermissions';
  const extras = Array.isArray(getSetting('extraArgs', [])) ? getSetting('extraArgs', []) : [];
  const sid = typeof lastSessionId === 'string' && isSafeSessionId(lastSessionId) ? lastSessionId : null;
  const configuredEffort = getSetting('reasoningEffort', '');
  const effortOverride = typeof options.effortOverride === 'string' ? options.effortOverride : '';
  const args = buildTurnArgs({
    mode,
    streamPartial: getSetting('streamPartial', true) !== false,
    reasoningEffort: effortOverride && REASONING_EFFORTS.includes(effortOverride) ? effortOverride : configuredEffort,
    model: st.model,
    sessionId: sid,
    extraArgs: extras,
  });

  const attemptedBin = resolveBinary();
  let turnContextTokens = 0;

  const handle = spawnTurnProcess({
    spawnFn: spawn,
    binary: attemptedBin,
    args,
    cwd: workspaceCwd(),
    env: childEnv(),
    stdinText: cliPrompt,
    sessionId: sid,
    detached: process.platform !== 'win32',
    logger: extLogger,
    onSpawnError(err) {
      if (turnId !== activeTurnId) return;
      running = false;
      const missing = err && err.code === 'ENOENT';
      logError(`Turn ${turnId} spawn threw (code=${(err && err.code) || 'unknown'})`);
      emitEvent({
        kind: 'turn_error',
        message: missing
          ? `grok executable not found at "${attemptedBin}". Set grokBuild.executablePath.`
          : String(err),
        action: missing ? 'install' : null,
      });
      emitEvent({ kind: 'turn_end', cancelled: false, code: -1, signal: null });
      void flushTranscriptNow();
      refreshUi();
    },
    onBufferOverflow() {
      postChat({
        type: 'event',
        event: { kind: 'addNotice', text: 'Warning: CLI emitted an oversized stream line (>8 MB) that was discarded.' },
      });
    },
    onEvent(ui) {
      if (turnId !== activeTurnId) return;
      if (ui.kind === 'system') {
        if (ui.sessionId && isSafeSessionId(ui.sessionId)) {
          lastSessionId = ui.sessionId;
          if (hintSentForSessionId === '__pending__') hintSentForSessionId = ui.sessionId;
          if (ctx) Promise.resolve(ctx.workspaceState.update(SESSION_KEY, ui.sessionId)).catch(() => {});
        }
        if (ui.auth && cliInfo.auth !== 'signed-in') {
          cliInfo.auth = 'signed-in';
          refreshUi();
        }
        emitEvent(ui);
        return;
      }
      if (ui.kind === 'usage_update') {
        if (typeof ui.contextTokens === 'number' && ui.contextTokens > 0) {
          turnContextTokens = ui.contextTokens;
        }
        return;
      }
      if (ui.kind === 'result') {
        if (ui.sessionId && isSafeSessionId(ui.sessionId)) {
          lastSessionId = ui.sessionId;
          if (hintSentForSessionId === '__pending__') hintSentForSessionId = ui.sessionId;
          if (ctx) Promise.resolve(ctx.workspaceState.update(SESSION_KEY, ui.sessionId)).catch(() => {});
        }
        if (typeof ui.contextWindow === 'number' && ui.contextWindow > 0) {
          lastContextWindow = ui.contextWindow;
        }
        if (!turnContextTokens && ui.usage) {
          const fallbackTok = extractContextTokens(ui.usage);
          if (fallbackTok > 0) {
            turnContextTokens = fallbackTok;
          }
        }
        const enriched = {
          ...ui,
          lastContextTokens: turnContextTokens || undefined,
          contextWindow: ui.contextWindow || lastContextWindow || undefined,
          timestamp: new Date().toISOString(),
        };
        emitEvent(enriched);
        sessionStats = computeSessionStats(transcript, lastSessionId);
        if (ctx) Promise.resolve(ctx.workspaceState.update(STATS_KEY, sessionStats)).catch(() => {});
        return;
      }
      emitEvent(ui);
    },
    onSettle(summary) {
      if (turnId !== activeTurnId) return;
      activeTurn = null;
      running = false;

      if (summary.spawnError) {
        const missing = summary.spawnError.code === 'ENOENT';
        logError(`Turn ${turnId} process error (code=${summary.spawnError.code || 'unknown'}, durationMs=${summary.durationMs})`);
        emitEvent({
          kind: 'turn_error',
          message: missing
            ? `grok executable not found at "${attemptedBin}". Set grokBuild.executablePath.`
            : String(summary.spawnError),
          action: missing ? 'install' : null,
        });
        emitEvent({ kind: 'turn_end', cancelled: false, code: -1, signal: null });
        refreshUi();
        return;
      }

      if (summary.signedOut) {
        cliInfo.auth = 'signed-out';
      } else if (summary.succeeded) {
        cliInfo.auth = 'signed-in';
        if (usedCompactSeed && compactSeed === usedCompactSeed) {
          compactSeed = null;
        }
      }

      if (summary.badResume) {
        lastSessionId = null;
        hintSentForSessionId = null;
        if (sessionStats) {
          sessionStats = {
            ...sessionStats,
            sessionId: null,
            lastContextTokens: 0,
            contextUsedPercent: null,
          };
          if (ctx) {
            Promise.resolve(ctx.workspaceState.update(STATS_KEY, sessionStats)).catch(() => {});
          }
        }
        if (ctx) {
          Promise.resolve(ctx.workspaceState.update(SESSION_KEY, null)).catch((err) => {
            logWarn(`Failed to clear stale session ID: ${(err && err.message) || String(err)}`);
          });
        }
      }

      if (summary.failed) {
        let detail = summary.stderrTail;
        if (summary.badResume) {
          detail += '\n\n(Stale session ID cleared — click Retry to continue in a fresh session.)';
        }
        const msgText = detail || formatExitMessage(summary.code, summary.signal);
        logWarn(`Turn ${turnId} ended (outcome=error, code=${summary.code}, signal=${summary.signal || 'none'}, durationMs=${summary.durationMs})`);
        emitEvent({
          kind: 'turn_error',
          message: msgText,
          action: summary.signedOut ? 'signIn' : null,
        });
      } else {
        const outcome = summary.cancelled ? 'cancelled' : (summary.turnResultFailed ? 'result-error' : 'ok');
        logInfo(`Turn ${turnId} ended (outcome=${outcome}, code=${summary.code}, signal=${summary.signal || 'none'}, durationMs=${summary.durationMs})`);
      }

      emitEvent({ kind: 'turn_end', cancelled: summary.cancelled, code: summary.code, signal: summary.signal });
      void flushTranscriptNow();
      notifyTurnFinished(summary);
      // Unlock UI immediately after updating SESSION_KEY/auth/compactSeed.
      refreshUi();

      if (summary.succeeded) {
        const finalSid = lastSessionId || sid;
        const targetConvId = activeConversationId;
        const transcriptSnapshot = transcript.map((e) => ({ ...e }));
        (async () => {
          try {
            if (conversationEpoch === turnEpoch) {
              await saveConversationToHistory(finalSid, transcriptSnapshot, {
                expectedEpoch: turnEpoch,
                targetConvId,
              });
            }
            if (finalSid && conversationEpoch === turnEpoch) {
              const res = await updateSessionStatsFromCli(finalSid);
              if (res && res.updated) refreshUi();
            }
            void maybeOfferGitignore();
          } catch (err) {
            logError(`Post-turn persistence failed: ${err && err.message}`);
          }
        })();
      }
    },
  });

  if (!handle) return;
  activeTurn = handle;
  logInfo(`Spawning turn ${turnId} (pid=${handle.pid || 'n/a'}, model=${st.model || 'default'}, mode=${mode}, extraArgsCount=${extras.length}, resumed=${Boolean(sid)})`);
}

function saveMcpSelection(msg, source) {
  if (!isWorkspaceTrusted()) {
    postChat({ type: 'mcpSaveResult', ok: false }, source);
    postChat({ type: 'event', event: { kind: 'addNotice', text: 'Trust this workspace before saving MCP servers.' } }, source);
    return Promise.resolve();
  }
  const desired = msg && msg.local;
  const run = mcpSaveQueue.then(async () => {
    try {
      let current = lastMcpServers;
      if (!Array.isArray(current)) {
        const listRes = await runCli(['mcp', 'list'], 20000);
        if (!listRes.ok) {
          const detail = formatMcpListNotice('', listRes.err || formatExitMessage(listRes.code, listRes.signal));
          logWarn(`saveMcpSelection failed to load MCP list: ${detail}`);
          postChat({ type: 'mcpSaveResult', ok: false }, source);
          postChat({ type: 'event', event: { kind: 'addNotice', text: detail } }, source);
          return;
        }
        current = summarizeMcpList(listRes.out);
        lastMcpServers = current;
      }
      const { changes, rejected } = mcpSelection.diffMcpSelection(current, desired);
      const result = await mcpSelection.applyMcpChanges(changes, (change) =>
        runCli(['mcp', change.action, change.name], 20000));
      for (const fail of result.failed) {
        logWarn(`grok mcp ${fail.action} ${fail.name} failed: ${fail.error}`);
      }
      await publishMcpList(undefined, { emitNotice: false });
      const summaryText = mcpSelection.formatMcpSaveSummary(result, rejected);
      postChat({ type: 'mcpSaveResult', ok: result.failed.length === 0 }, source);
      postChat({ type: 'event', event: { kind: 'addNotice', text: summaryText } }, source);
    } catch (err) {
      logWarn(`saveMcpSelection failed: ${(err && err.message) || String(err)}`);
      postChat({ type: 'mcpSaveResult', ok: false }, source);
      postChat({ type: 'event', event: { kind: 'addNotice', text: 'Could not save MCP servers.' } }, source);
    }
  });
  mcpSaveQueue = run.catch(() => {});
  return run;
}

async function publishMcpList(target, opts) {
  const seq = ++mcpListSeq;
  const expectedCwd = workspaceCwd();
  const emitNotice = Boolean(opts && opts.emitNotice);
  const broadcastServers = (payload) => {
    postChat(payload);
    if (target && !chatSurfaces.has(target)) postChat(payload, target);
  };
  if (!isWorkspaceTrusted()) {
    lastMcpServers = null;
    const msg = 'Trust this workspace to list MCP servers.';
    broadcastServers({ type: 'mcpServers', servers: [], error: msg });
    if (emitNotice) {
      postChat({ type: 'event', event: { kind: 'addNotice', text: msg } }, target);
    }
    return;
  }
  try {
    const res = await runCli(['mcp', 'list'], 20000);
    if (seq !== mcpListSeq || !ctx || workspaceCwd() !== expectedCwd) return;
    if (!res.ok) {
      logWarn(`grok mcp list failed (code=${res.code}, signal=${res.signal || 'none'}): ${(res.err || '').trim()}`);
      const noticeText = formatMcpListNotice('', res.err || 'grok mcp list failed');
      broadcastServers({
        type: 'mcpServers',
        servers: Array.isArray(lastMcpServers) ? lastMcpServers : [],
        error: noticeText,
      });
      if (emitNotice) {
        postChat({ type: 'event', event: { kind: 'addNotice', text: noticeText } }, target);
      }
      return;
    }
    const servers = summarizeMcpList(res.out);
    lastMcpServers = servers;
    const noticeText = formatMcpListNotice(res.out, '');
    broadcastServers({ type: 'mcpServers', servers, error: servers.length ? '' : noticeText });
    if (emitNotice) {
      postChat({ type: 'event', event: { kind: 'addNotice', text: noticeText } }, target);
    }
  } catch (err) {
    if (seq !== mcpListSeq || !ctx || workspaceCwd() !== expectedCwd) return;
    logWarn(`publishMcpList failed: ${(err && err.message) || String(err)}`);
    const noticeText = formatMcpListNotice('', (err && err.message) || 'grok mcp list failed');
    broadcastServers({
      type: 'mcpServers',
      servers: Array.isArray(lastMcpServers) ? lastMcpServers : [],
      error: noticeText,
    });
    if (emitNotice) {
      postChat({ type: 'event', event: { kind: 'addNotice', text: noticeText } }, target);
    }
  }
}

function runCli(args, timeoutMs, stdinText, extraOpts) {
  if (!isWorkspaceTrusted()) {
    return Promise.resolve({
      ok: false,
      out: '',
      err: 'Workspace is untrusted.',
      code: -1,
      signal: null,
      timedOut: false,
      outTruncated: false,
      errTruncated: false,
    });
  }
  return runCliCommand(spawn, resolveBinary(), args, Object.assign({
    cwd: workspaceCwd(),
    env: childEnv(),
    timeoutMs: timeoutMs || 20000,
    stdinText,
    activeSet: activeHelperProcs,
  }, extraOpts || {}));
}

function refreshCliInfo() {
  if (!isWorkspaceTrusted()) {
    cliInfo.checked = false;
    refreshUi();
    return Promise.resolve();
  }
  if (refreshCliInfoPromise) return refreshCliInfoPromise;
  const startAuthEpoch = authEpoch;
  refreshCliInfoPromise = (async () => {
    const [ver, res] = await Promise.all([
      runCli(['--version'], 15000),
      runCli(['models'], 25000),
    ]);
    const parsedVer = parseVersionOutput(ver.out || '');
    if (parsedVer) cliInfo.version = parsedVer;
    else if (!ver.ok) logWarn(`grok --version failed (code=${ver.code}, timedOut=${Boolean(ver.timedOut)})`);

    if (authEpoch === startAuthEpoch) {
      const parsed = parseModelsOutput((res.out || '') + '\n' + (res.err || ''));
      if (parsed.auth) cliInfo.auth = parsed.auth;
      if (parsed.models.length) {
        cliInfo.models = parsed.models;
        cliInfo.defaultModel = parsed.defaultModel;
      }
      cliInfo.checked = true;
    }
    refreshUi();
  })().catch((err) => {
    logWarn(`refreshCliInfo failed: ${(err && err.message) || String(err)}`);
  }).finally(() => {
    refreshCliInfoPromise = null;
  });
  return refreshCliInfoPromise;
}

function startSignIn() {
  if (!isWorkspaceTrusted()) {
    vscode.window.showWarningMessage('Trust this workspace before launching the Grok sign-in terminal.');
    return;
  }
  if (signInTerminal && signInTerminal.exitStatus === undefined) {
    signInTerminal.show();
    return;
  }
  const bin = resolveBinary();
  const env = terminalEnv(os.homedir(), process.env);
  const termOpts = process.platform === 'win32'
    ? {
        name: 'Grok sign-in',
        shellPath: bin,
        shellArgs: ['login', '--device-auth'],
        env,
      }
    : {
        name: 'Grok sign-in',
        shellPath: 'sh',
        shellArgs: [
          '-c',
          '"$@"; ec=$?; if [ "$ec" -ne 0 ]; then printf "\\n[grok exited with code %s — press Enter to close] " "$ec"; IFS= read -r _; fi; exit "$ec"',
          'grok-signin',
          bin,
          'login',
          '--device-auth',
        ],
        env,
      };
  const term = vscode.window.createTerminal(termOpts);
  signInTerminal = term;
  term.show();
  vscode.window.showInformationMessage('Approve the device code in the terminal, then close it (or click Refresh status in Settings → Auth).');
}

async function pickModel() {
  if (!cliInfo.models.length && isWorkspaceTrusted()) await refreshCliInfo();
  const models = cliInfo.models.length ? cliInfo.models : ['grok-4.7', 'grok-4.6'];
  const items = [{ label: '$(sparkle) CLI default', modelValue: '', description: cliInfo.defaultModel ? `currently ${cliInfo.defaultModel}` : '' }]
    .concat(models.map((m) => ({ label: m, modelValue: m, description: m === cliInfo.defaultModel ? 'CLI default' : '' })));
  const pick = await vscode.window.showQuickPick(items, { title: 'Grok model' });
  if (!pick) return;
  const res = await updateConfigSafe('defaultModel', pick.modelValue);
  if (res.ok) await resetContextWindowForModelChange();
  refreshUi();
}

async function askAboutSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) {
    vscode.window.showInformationMessage('Select some code first.');
    return;
  }
  const doc = editor.document;
  const rel = vscode.workspace.asRelativePath(doc.uri, false);
  const start = editor.selection.start.line + 1;
  const end = editor.selection.end.line + 1;
  const code = doc.getText(editor.selection);
  const text = `Regarding \`${rel}\` lines ${start}-${end}:\n\n\`\`\`${doc.languageId}\n${code}\n\`\`\`\n\n`;
  await focusChat();
  prefill(text);
}

function trackWebview(webview, kind = 'chat') {
  const bucket = kind === 'settings' ? settingsSurfaces : chatSurfaces;
  bucket.add(webview);
  const sub = webview.onDidReceiveMessage((msg) => {
    return Promise.resolve(handleWebviewMessage(msg, webview, kind)).catch((err) => {
      logError(`Unhandled webview message error (${kind}/${msg && msg.type}): ${(err && err.message) || String(err)}`);
    });
  });
  return () => {
    bucket.delete(webview);
    if (kind !== 'settings') readyChatSurfaces.delete(webview);
    try { sub.dispose(); } catch (_) { /* ignore */ }
  };
}

function focusChat() {
  return Promise.resolve(vscode.commands.executeCommand(`${VIEW_ID}.focus`)).catch(() => {
    createPanel(ctx).reveal();
  });
}

function prefill(text) {
  if (!text) return;
  let delivered = false;
  for (const webview of readyChatSurfaces) {
    try { webview.postMessage({ type: 'prefill', text }); delivered = true; } catch (_) { /* ignore */ }
  }
  if (!delivered) pendingPrefill = text;
}

class ChatViewProvider {
  resolveWebviewView(view) {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    };
    view.webview.html = getWebviewHtml(view.webview);
    const untrack = trackWebview(view.webview, 'chat');
    ensureCliInitialized();
    ensureDurableHistoryMerged().catch(() => {});
    view.onDidDispose(() => untrack());
  }
}

function attachPanel(context, webviewPanel) {
  panel = webviewPanel;
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
  };
  panel.webview.html = getWebviewHtml(panel.webview);
  const untrack = trackWebview(panel.webview, 'chat');
  ensureCliInitialized();
  ensureDurableHistoryMerged().catch(() => {});
  panel.onDidDispose(() => {
    untrack();
    panel = null;
    if (chatSurfaces.size === 0) stopChild(true);
  }, null, context.subscriptions);
}

function attachSettingsPanel(context, webviewPanel) {
  settingsPanel = webviewPanel;
  settingsPanel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
  };
  settingsPanel.webview.html = getSettingsHtml(settingsPanel.webview);
  const untrack = trackWebview(settingsPanel.webview, 'settings');
  ensureCliInitialized();
  settingsPanel.onDidDispose(() => {
    untrack();
    settingsPanel = null;
  }, null, context.subscriptions);
}

function createSettingsPanel(context) {
  if (settingsPanel) { settingsPanel.reveal(); return settingsPanel; }
  const created = vscode.window.createWebviewPanel(
    'grokBuild.settings',
    'Grok Settings',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    }
  );
  attachSettingsPanel(context, created);
  return created;
}

function loadStoredConversations(context) {
  conversations = [];
  legacyTranscripts.clear();
  hasPendingLegacyKey = false;
  const ws = workspaceCwd();
  const byId = new Map();

  const ingest = (rawList, isLegacy) => {
    if (!Array.isArray(rawList)) return;
    if (isLegacy && rawList.length > 0) hasPendingLegacyKey = true;
    for (const raw of rawList) {
      const sanitized = sanitizeHistoryEntry(raw, null, ws);
      if (!sanitized) continue;
      if (sanitized.transcript && sanitized.transcript.length > 0) {
        const existingLegacy = legacyTranscripts.get(sanitized.id);
        if (!existingLegacy || sanitized.transcript.length >= existingLegacy.length) {
          legacyTranscripts.set(sanitized.id, sanitized.transcript);
          cacheTranscript(sanitized.id, sanitized.transcript);
        }
      }
      const prevIdx = byId.get(sanitized.id);
      if (prevIdx === undefined) {
        byId.set(sanitized.id, conversations.length);
        conversations.push(historyMetadata(sanitized));
      } else {
        const prev = conversations[prevIdx];
        const nextTs = Date.parse(sanitized.updatedAt) || 0;
        const prevTs = Date.parse(prev.updatedAt) || 0;
        if (nextTs > prevTs || (nextTs === prevTs && (sanitized.turnCount || 0) > (prev.turnCount || 0))) {
          conversations[prevIdx] = historyMetadata(sanitized);
        }
      }
    }
  };

  const v2 = context.workspaceState.get(CONVERSATIONS_KEY, undefined);
  const legacy = context.workspaceState.get(LEGACY_CONVERSATIONS_KEY, undefined);
  ingest(v2, false);
  ingest(legacy, true);
}

function startLiveIpcIfTrusted() {
  if (!isWorkspaceTrusted() || liveIpc) return;
  const instance = createLiveIpcServer({
    mode: 'vscode',
    homeDir: () => os.homedir(),
    cwd: () => workspaceCwd(),
    isTrusted: () => isWorkspaceTrusted(),
    logger: extLogger,
    getEpoch: () => conversationEpoch,
    getState: () => {
      ensureCliInitialized();
      return {
        mode: 'vscode',
        cwd: workspaceCwd(),
        busy: Boolean(running || summarizing || forking),
        trusted: isWorkspaceTrusted(),
        epoch: conversationEpoch,
        state: currentState(),
        transcriptTail: transcript.slice(-200),
      };
    },
    onSend: (text) => {
      ensureCliInitialized();
      return handleWebviewMessage({ type: 'send', text }, undefined, undefined, { backgroundCompact: true });
    },
    onStop: () => stopChild(false),
    onNew: () => {
      ensureCliInitialized();
      return handleWebviewMessage({ type: 'newChat' });
    },
  });
  liveIpc = instance;
  instance.start().catch((err) => {
    if (liveIpc === instance) liveIpc = null;
    logWarn(`Live IPC server failed to start: ${(err && err.message) || String(err)}`);
  });
}

function activate(context) {
  ctx = context;
  extensionUri = context.extensionUri;
  liveIpc = null;
  forking = false;
  historyMerged = false;
  historyMergePromise = null;
  historyRequested = false;
  deletedHistoryIds.clear();
  historyMutationGen = 0;

  if (typeof vscode.window.createOutputChannel === 'function') {
    try {
      logger = vscode.window.createOutputChannel('Grok Build', { log: true });
      context.subscriptions.push(logger);
    } catch (_) { logger = null; }
  }

  transcript = sanitizeTranscriptEvents(context.workspaceState.get(TRANSCRIPT_KEY, []) || []);
  loadStoredConversations(context);

  const storedActiveId = context.workspaceState.get(ACTIVE_CONV_KEY, null);
  activeConversationId = (typeof storedActiveId === 'string' && SAFE_ID_RE.test(storedActiveId))
    ? storedActiveId
    : null;

  sessionStats = context.workspaceState.get(STATS_KEY, null);
  const storedSid = context.workspaceState.get(SESSION_KEY, null);
  lastSessionId = typeof storedSid === 'string' && isSafeSessionId(storedSid) ? storedSid : null;
  if (sessionStats && typeof sessionStats.detectedContextWindow === 'number' && sessionStats.detectedContextWindow > 0) {
    lastContextWindow = sessionStats.detectedContextWindow;
  } else if (sessionStats && typeof sessionStats.contextWindow === 'number' && sessionStats.contextWindow > 0 && getContextWindowSetting() === 0) {
    lastContextWindow = sessionStats.contextWindow;
    sessionStats.detectedContextWindow = sessionStats.contextWindow;
  } else {
    lastContextWindow = null;
  }
  if (sessionStats) {
    if (!sessionStats.lastContextTokens && transcript.length) {
      const recomputed = computeSessionStats(transcript, lastSessionId);
      if (recomputed.lastContextTokens > 0) {
        sessionStats.lastContextTokens = recomputed.lastContextTokens;
      }
      if (!sessionStats.detectedContextWindow && recomputed.detectedContextWindow) {
        sessionStats.detectedContextWindow = recomputed.detectedContextWindow;
        lastContextWindow = recomputed.detectedContextWindow;
      }
    }
    applyContextWindowOverride(sessionStats);
  }

  if (vscode.window.activeTextEditor) {
    lastActiveEditor = vscode.window.activeTextEditor;
  }

  initSlashCommands();

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusItem.command = 'grokBuild.open';
  statusItem.name = 'Grok Build';
  context.subscriptions.push(statusItem);

  const disposables = [
    vscode.commands.registerCommand('grokBuild.open', () => { ensureCliInitialized(); return focusChat(); }),
    vscode.commands.registerCommand('grokBuild.newChat', async () => {
      ensureCliInitialized();
      await handleWebviewMessage({ type: 'newChat' });
      focusChat();
    }),
    vscode.commands.registerCommand('grokBuild.openEditor', () => { ensureCliInitialized(); createPanel(context).reveal(); }),
    vscode.commands.registerCommand('grokBuild.stop', () => stopChild(false)),
    vscode.commands.registerCommand('grokBuild.askSelection', () => { ensureCliInitialized(); return askAboutSelection(); }),
    vscode.commands.registerCommand('grokBuild.pickModel', () => { ensureCliInitialized(); return pickModel(); }),
    vscode.commands.registerCommand('grokBuild.signIn', () => { ensureCliInitialized(); return startSignIn(); }),
    vscode.commands.registerCommand('grokBuild.openSettings', () => {
      ensureCliInitialized();
      createSettingsPanel(context).reveal();
    }),
    vscode.commands.registerCommand('grokBuild.signOut', async () => {
      ensureCliInitialized();
      await signOutReal();
    }),
    vscode.commands.registerCommand('grokBuild.useTerminalContext', () => { ensureCliInitialized(); return useTerminalContext(); }),
    vscode.commands.registerCommand('grokBuild.exportConversation', () => { ensureCliInitialized(); return exportConversationMarkdown(); }),
    vscode.commands.registerCommand('grokBuild.clearHistory', async () => {
      const choice = await vscode.window.showWarningMessage(
        'Clear all saved Grok Build conversation history for this workspace? This cannot be undone.',
        { modal: true },
        'Clear All'
      );
      if (choice !== 'Clear All') return;
      await clearAllHistory();
      vscode.window.showInformationMessage('Conversation history cleared.');
    }),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      deserializeWebviewPanel: async (webviewPanel) => {
        attachPanel(context, webviewPanel);
        updateStatusBar();
      },
    }),
    vscode.window.registerWebviewPanelSerializer('grokBuild.settings', {
      deserializeWebviewPanel: async (webviewPanel) => {
        attachSettingsPanel(context, webviewPanel);
      },
    }),
    vscode.window.registerWebviewViewProvider(VIEW_ID, new ChatViewProvider(context), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (suppressConfigRefresh > 0) return;
      if (!e.affectsConfiguration('grokBuild')) return;
      if (e.affectsConfiguration('grokBuild.defaultModel')) {
        resetContextWindowForModelChange().catch((err) => logWarn(`Config defaultModel sync failed: ${(err && err.message) || String(err)}`));
      }
      if (e.affectsConfiguration('grokBuild.contextWindowTokens') && sessionStats) {
        applyContextWindowOverride(sessionStats);
        if (ctx) {
          Promise.resolve(ctx.workspaceState.update(STATS_KEY, sessionStats)).catch((err) => {
            logWarn(`Failed to persist stats on config change: ${(err && err.message) || String(err)}`);
          });
        }
        refreshDetectedContextWindowIfNeeded().catch((err) => {
          logWarn(`Context window detect failed: ${(err && err.message) || String(err)}`);
        });
      }
      if (e.affectsConfiguration('grokBuild.maxHistory')) {
        ensureDurableHistoryMerged()
          .then(() => enqueueHistoryOp(async () => {
            const trimmed = await trimHistoryToLimitInternal();
            if (trimmed) {
              await persistConversationMetadata();
              broadcastHistory();
            }
          }))
          .catch((err) => logWarn(`Config maxHistory trim failed: ${(err && err.message) || String(err)}`));
      }
      if (e.affectsConfiguration('grokBuild.executablePath')) {
        refreshCliInfo().catch((err) => logWarn(`Config executablePath refresh failed: ${(err && err.message) || String(err)}`));
      }
      if (e.affectsConfiguration('grokBuild.embeddings')) {
        publishCodeStatus({ fresh: true }).catch((err) => logWarn(`Config embeddings refresh failed: ${(err && err.message) || String(err)}`));
      }
      refreshUi();
    }),
  ];

  if (typeof vscode.window.onDidCloseTerminal === 'function') {
    disposables.push(vscode.window.onDidCloseTerminal((term) => {
      if (signInTerminal && term === signInTerminal) {
        signInTerminal = null;
        refreshCliInfo().catch((err) => logWarn(`Post sign-in refresh failed: ${(err && err.message) || String(err)}`));
      }
    }));
  }

  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    disposables.push(vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (ed && ed.document && (!ed.document.uri || ed.document.uri.scheme === undefined || ed.document.uri.scheme === 'file')) {
        lastActiveEditor = ed;
        if (getSetting('autoIncludeActiveFile', false) === true) refreshUi();
      }
    }));
  }

  if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
    disposables.push(vscode.workspace.onDidCloseTextDocument((doc) => {
      if (lastActiveEditor && lastActiveEditor.document === doc) {
        lastActiveEditor = null;
        if (getSetting('autoIncludeActiveFile', false) === true) refreshUi();
      }
    }));
  }

  if (typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function') {
    disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      logInfo('Workspace trust granted — initializing CLI info, skills, and durable history.');
      cliInitialized = true;
      startLiveIpcIfTrusted();
      registerSkills().catch((err) => logWarn(`Skill discovery on trust failed: ${(err && err.message) || String(err)}`));
      if (historyRequested || chatSurfaces.size > 0 || settingsSurfaces.size > 0 || hasPendingLegacyKey) {
        ensureDurableHistoryMerged().catch((err) => logWarn(`History merge on trust failed: ${(err && err.message) || String(err)}`));
      }
      refreshCliInfo().catch((err) => logWarn(`CLI refresh on trust failed: ${(err && err.message) || String(err)}`));
      publishCodeStatus({ fresh: true }).catch((err) => logWarn(`Code status refresh on trust failed: ${(err && err.message) || String(err)}`));
      publishMcpList().catch((err) => logWarn(`MCP refresh on trust failed: ${(err && err.message) || String(err)}`));
      refreshUi();
    }));
  }

  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (liveIpc && typeof liveIpc.refreshDiscovery === 'function') {
        liveIpc.refreshDiscovery();
      }
      if (isWorkspaceTrusted() && cliInitialized) {
        registerSkills().catch((err) => logWarn(`Skill discovery on workspace change failed: ${(err && err.message) || String(err)}`));
      }
      publishCodeStatus({ fresh: true }).catch((err) => logWarn(`Code status refresh on workspace change failed: ${(err && err.message) || String(err)}`));
      publishMcpList().catch((err) => logWarn(`MCP refresh on workspace change failed: ${(err && err.message) || String(err)}`));
      refreshUi();
    }));
  }

  context.subscriptions.push(...disposables);

  updateStatusBar();
  if (isWorkspaceTrusted()) {
    startLiveIpcIfTrusted();
    // Defer registerSkills(), refreshCliInfo(), and durable history scans until
    // first webview open, command invocation, or incoming Live IPC request.
  } else {
    logInfo('Workspace is untrusted — deferring CLI checks, workspace skills, and durable history.');
  }
}

function waitProcExit(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null || typeof proc.once !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.once('close', resolve);
  });
}

function deactivate() {
  const pendingFlushes = [];
  if (liveIpc) {
    const ipc = liveIpc;
    liveIpc = null;
    pendingFlushes.push(ipc.stop().catch(() => {}));
  }
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (ctx) {
      pendingFlushes.push(Promise.resolve(ctx.workspaceState.update(TRANSCRIPT_KEY, transcript.slice())).catch(() => {}));
    }
  }
  pendingFlushes.push(historyOpQueue.catch(() => {}));

  // Capture summary, active turn, and helper child processes BEFORE cancelling so deactivate() can await their exit.
  const summaryProc = activeSummaryHandle && activeSummaryHandle.proc ? activeSummaryHandle.proc : null;
  const turnProc = activeTurn && activeTurn.proc ? activeTurn.proc : null;
  if (summaryProc) pendingFlushes.push(waitProcExit(summaryProc));
  if (turnProc) pendingFlushes.push(waitProcExit(turnProc));

  cancelActiveSummary();
  stopChild(true);

  if (codeIndex) {
    const ci = codeIndex;
    codeIndex = null;
    pendingFlushes.push(Promise.resolve(ci.dispose()).catch(() => {}));
  } else if (typeof semantic.dispose === 'function') {
    pendingFlushes.push(Promise.resolve(semantic.dispose()).catch(() => {}));
  }

  for (const h of Array.from(activeHelperProcs)) {
    if (h && h.proc) pendingFlushes.push(waitProcExit(h.proc));
    terminateProcess(h.proc, { graceMs: 500, detached: h.detached });
  }
  activeHelperProcs.clear();

  // Reset module globals cleanly.
  activeSummaryToken++;
  preSpawnTurnId = 0;
  preSpawnAbort = null;
  hintSentForSessionId = null;
  cliInitialized = false;
  lastMcpServers = null;
  mcpListSeq++;
  skillRefreshSeq++;
  mcpSaveQueue = Promise.resolve();
  summarizing = false;
  forking = false;
  running = false;
  activeTurn = null;
  activeSummaryHandle = null;
  refreshCliInfoPromise = null;
  historyMerged = false;
  historyMergePromise = null;
  historyRequested = false;
  hasPendingLegacyKey = false;
  legacyTranscripts.clear();
  transcriptCache.clear();
  deletedHistoryIds.clear();
  chatSurfaces.clear();
  readyChatSurfaces.clear();
  settingsSurfaces.clear();
  panel = null;
  settingsPanel = null;
  signInTerminal = null;
  lastActiveEditor = null;
  statusItem = null;
  ctx = null;

  let timeoutId = null;
  const bounded = Promise.race([
    Promise.allSettled(pendingFlushes),
    new Promise((resolve) => {
      timeoutId = setTimeout(resolve, 1500);
      if (timeoutId && typeof timeoutId.unref === 'function') timeoutId.unref();
    }),
  ]).finally(() => {
    if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
  });
  return bounded;
}

module.exports = {
  activate,
  deactivate,
  _internal: {
    buildTranscriptDigest,
    transcriptToMarkdown,
    canonicalizePathSync,
    isSecretFilePath,
    getWebviewHtml,
    getSettingsHtml,
    getLiveIpc: () => liveIpc,
  },
};
