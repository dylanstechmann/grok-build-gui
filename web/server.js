'use strict';

// Local & Tailscale web GUI / iPhone PWA server for the Grok Build CLI.
// Reuses the extension's shared CLI, event mapper, session runner, durable
// history, slash registry, and chat webview UI with zero required runtime deps.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn: defaultSpawn } = require('child_process');
const { extractContextTokens } = require('../lib/events');
const {
  PERMISSION_MODES,
  REASONING_EFFORTS,
  TIMESTAMP_MODES,
  resolveBinary,
  buildChildEnv,
  redactSecrets,
  summarizeMcpList,
  formatMcpListNotice,
  isSafeCliValue,
  isSafeSessionId,
  parseExtraArgs,
  parseModelsOutput,
  formatExitMessage,
  readContextWindowFromCache,
  terminateProcess,
  runCliCommand,
} = require('../lib/cli');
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
} = require('../lib/slash');
const semanticApi = require('../lib/semantic');
const { createCodeIndexController, normalizeEmbeddingsConfig } = require('../lib/code-index');
const mcpSelection = require('../lib/mcp-selection');
const {
  computeSessionStats,
  buildTranscriptDigest,
  transcriptToMarkdown,
  buildTurnArgs,
  spawnTurnProcess,
} = require('../lib/session');
const {
  MAX_TRANSCRIPT,
  SAFE_ID_RE,
  discoverSkills,
  sanitizeTranscriptEvents,
  historyMetadata,
  summarizeTranscriptForPreview,
  titleFromTranscript,
  writeHistoryFile,
  deleteHistoryFile,
  deleteHistoryFiles,
  readHistoryFileById,
  scanHistoryMetadata,
} = require('../lib/history');
const {
  createLiveIpcServer,
  tokensMatch,
  closeHttpServerGracefully,
} = require('../lib/live-ipc');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const MIN_TOKEN_LENGTH = 16;
const MAX_EVENT_BUFFER = 2000;
const MAX_EVENT_BUFFER_BYTES = 4 * 1024 * 1024;
const TRUSTED_TRANSCRIPT_CACHE_MAX = 32;
const UNTRUSTED_TRANSCRIPT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SSE_PING_MS = 15000;
const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024;
const AUTH_RATE_LIMIT_MAX = 10;
const AUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_SESSIONS = 64;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SSE_TICKET_TTL_MS = 30 * 1000;
const MAX_SSE_TICKETS = 128;
const ELEVATED_MODES = new Set(['bypassPermissions', 'acceptEdits', 'auto']);
const ALLOWED_PUSH_SUFFIXES = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
];

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function buildSecurityHeaders(opts) {
  const allowSimpleBrowser = Boolean(opts && opts.allowSimpleBrowser);
  const frameAncestors = allowSimpleBrowser
    ? "frame-ancestors 'self' vscode-webview: http://127.0.0.1:* http://localhost:*"
    : "frame-ancestors 'none'";
  const headers = {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
      "base-uri 'none'",
      frameAncestors,
      "form-action 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (!allowSimpleBrowser) {
    headers['X-Frame-Options'] = 'DENY';
  }
  return headers;
}

const SECURITY_HEADERS = buildSecurityHeaders({ allowSimpleBrowser: false });

function safeJoin(base, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(String(urlPath || '')); } catch (_) { return null; }
  if (decoded.includes('\0')) return null;
  const root = path.resolve(base);
  const rel = decoded.replace(/^\/+/, '');
  const target = path.resolve(root, rel);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}

function isLoopbackBind(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '[::1]' || s === 'localhost';
}

function isLoopbackRemoteAddress(remote) {
  const r = String(remote || '').trim().toLowerCase();
  return r === '127.0.0.1' || r === '::1' || r === '::ffff:127.0.0.1';
}

function isRequestHttps(req, trustProxy) {
  if (!req || typeof req !== 'object') return false;
  if (req.socket && req.socket.encrypted) return true;
  const remote = (req.socket && req.socket.remoteAddress) || '';
  if (trustProxy && isLoopbackRemoteAddress(remote)) {
    const hdr = req.headers && req.headers['x-forwarded-proto'];
    const parts = String(hdr || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length && parts[parts.length - 1] === 'https') return true;
  }
  return false;
}

function isAllowedPushHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host.includes(':') || /^[\d.]+$/.test(host)) return false;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host)) return false;
  if (host === 'fcm.googleapis.com') return true;
  return ALLOWED_PUSH_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

function isValidPushSubscription(sub) {
  if (!isPlainObject(sub)) return false;
  if (typeof sub.endpoint !== 'string' || sub.endpoint.length > 2048) return false;
  try {
    const u = new URL(sub.endpoint);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    if (!isAllowedPushHost(u.hostname)) return false;
  } catch (_) {
    return false;
  }
  if (!isPlainObject(sub.keys)) return false;
  if (typeof sub.keys.p256dh !== 'string' || !sub.keys.p256dh || sub.keys.p256dh.length > 512) return false;
  if (typeof sub.keys.auth !== 'string' || !sub.keys.auth || sub.keys.auth.length > 256) return false;
  return true;
}

function normalizeAllowedHosts(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const out = new Set();
  for (const item of list) {
    const h = String(item || '').trim().toLowerCase();
    if (!h || /[\s/\\?#]/.test(h)) continue;
    out.add(h);
  }
  return out;
}

function normalizePublicOrigins(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const out = new Set();
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s) continue;
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error(`Invalid public origin protocol: ${s}`);
    }
    out.add(u.origin.toLowerCase());
  }
  return out;
}

function isAllowedHost(hostHeader, allowedHosts) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const h = hostHeader.trim().toLowerCase();
  const m = h.match(/^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/);
  if (m) {
    if (m[2]) {
      const port = Number(m[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    }
    return true;
  }
  if (allowedHosts && allowedHosts.size > 0) {
    if (allowedHosts.has(h)) return true;
    if (h.startsWith('[')) {
      const m6 = h.match(/^(\[[^\]]+\]):(\d{1,5})$/);
      if (m6) {
        const port = Number(m6[2]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535 && allowedHosts.has(m6[1])) {
          return true;
        }
      }
    } else {
      const colon = h.lastIndexOf(':');
      if (colon > 0) {
        const hostOnly = h.slice(0, colon);
        const port = Number(h.slice(colon + 1));
        if (Number.isInteger(port) && port >= 1 && port <= 65535 && allowedHosts.has(hostOnly)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isAllowedOrigin(originHeader, hostHeader, allowedHosts, publicOrigins) {
  if (!originHeader) return true; // non-CORS / same-origin EventSource or CLI requests may omit Origin
  if (!isAllowedHost(hostHeader, allowedHosts)) return false;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (publicOrigins && publicOrigins.size > 0) {
      const origLower = u.origin.toLowerCase();
      if (publicOrigins.has(origLower)) return true;
      const uHostname = u.hostname.toLowerCase();
      if (u.protocol !== 'https:' && !isLoopbackBind(uHostname)) {
        const hasHttpsForHost = Array.from(publicOrigins).some((o) => {
          try {
            const po = new URL(o);
            return po.protocol === 'https:' && po.hostname.toLowerCase() === uHostname;
          } catch (_) {
            return false;
          }
        });
        if (hasHttpsForHost) return false;
        const allHttps = Array.from(publicOrigins).every((o) => o.startsWith('https://'));
        if (allHttps) return false;
      }
    }
    return u.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch (_) {
    return false;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
    }
  }
  return out;
}

function defaultStatePathForCwd(homeDir, cwd) {
  const hash = crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16);
  return path.join(homeDir, '.grok', 'web-state', `${hash}.json`);
}

function createDefaultLogger() {
  return {
    info: (m) => console.log(`[grok-web] ${redactSecrets(m)}`),
    warn: (m) => console.warn(`[grok-web WARN] ${redactSecrets(m)}`),
    error: (m) => console.error(`[grok-web ERROR] ${redactSecrets(m)}`),
  };
}

function writeFileAtomicSync(filePath, content, mode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: mode || 0o600 });
    try { fs.chmodSync(tmp, mode || 0o600); } catch (_) { /* ignore */ }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

async function writeFileAtomicAsync(filePath, content, mode) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, content, { encoding: 'utf8', mode: mode || 0o600 });
    try { await fs.promises.chmod(tmp, mode || 0o600); } catch (_) { /* ignore */ }
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    try { await fs.promises.unlink(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

function tryRequireWebPush() {
  try { return require('web-push'); } catch (_) { return null; }
}

function formatUsage() {
  return [
    'Usage: node web/server.js [options]',
    '',
    'Options:',
    '  -h, --help                 Show this help message and exit',
    '  --cwd <path>               Working directory for grok turns (default: current directory)',
    '  --port <number>            Port to listen on (default: 8765)',
    '  --bind <ip>                Bind address (default: 127.0.0.1; non-loopback requires --allowed-hosts or --public-origin)',
    '  --token <secret>           Access token (>= 16 chars; default: random 32-hex; omitted from stdout & ~/.grok/gui-web-url)',
    '  --token-file <path>        Read access token (>= 16 chars) from file (omitted from stdout & ~/.grok/gui-web-url)',
    '  --mode <mode>              Lock permission mode: ' + PERMISSION_MODES.join(', ') + ' (default: plan unless --trust-workspace; elevated modes require --trust-workspace)',
    '  --allowed-hosts <csv>      Additional allowed Host headers (e.g. myhost.tailnet.ts.net)',
    '  --public-origin <csv>      Additional allowed Origin headers (e.g. https://myhost.tailnet.ts.net)',
    '  --allow-simple-browser     Allow VS Code Simple Browser framing (CSP frame-ancestors)',
    '  --trust-workspace          Enable workspace .grok/skills/, .grok-build-history/, local code search/indexing, MCP toggles, and loopback Live IPC (~/.grok/gui-live/*.json)',
    '  --trust-proxy              Trust X-Forwarded-Proto/X-Forwarded-For from loopback reverse proxy',
    '  --compact-model <id>       Model used for /compact and fork summaries',
    '  --max-history <n>          Maximum saved conversations (10-1000, default: 200)',
    '  --no-stream-partial        Disable --include-partial-messages token streaming',
    '  --extra-arg <arg>          Append a single extra CLI arg to turns (repeatable)',
    '  --extra-args <string>      Quote-aware extra CLI args appended to turns',
    '  --notify-webhook <url>     POST webhook notification (e.g. ntfy/Pushover) on turn end/error',
    '',
    'Notes:',
    '  - SSE uses session cookies or single-use POST /api/events/ticket (query ?t= fallback is restricted strictly to GET /api/events).',
    '  - Sessions expire after 24h and can be revoked via CSRF-protected POST /api/auth/logout.',
    '  - Passing --trust-workspace also starts the loopback Live IPC server (~/.grok/gui-live/<hash>-<pid>.json).',
  ].join('\n');
}

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    help: false,
    cwd: process.cwd(),
    port: 8765,
    bind: '127.0.0.1',
    token: '',
    hasExplicitToken: false,
    tokenFile: '',
    mode: undefined,
    hasExplicitMode: false,
    allowedHosts: [],
    publicOrigins: [],
    allowSimpleBrowser: false,
    trustWorkspace: false,
    trustProxy: false,
    compactModel: '',
    maxHistory: 200,
    streamPartial: true,
    extraArgs: [],
    notifyWebhook: '',
  };

  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] || '');
    if (raw === '-h' || raw === '--help') {
      out.help = true;
      return out;
    }
    if (!raw.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${raw}`);
    }
    let key = raw.slice(2);
    let val = null;
    const eqIdx = key.indexOf('=');
    if (eqIdx >= 0) {
      val = key.slice(eqIdx + 1);
      key = key.slice(0, eqIdx);
    }

    const needVal = () => {
      if (val !== null) return val;
      if (i + 1 >= args.length) throw new Error(`Missing value for --${key}`);
      return String(args[++i]);
    };

    switch (key) {
      case 'cwd':
        out.cwd = path.resolve(needVal());
        break;
      case 'port': {
        const rawPort = needVal().trim();
        if (!/^\d+$/.test(rawPort)) throw new Error(`Invalid --port: ${rawPort}`);
        const p = Number(rawPort);
        if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`Invalid --port: ${p}`);
        out.port = p;
        break;
      }
      case 'bind':
        out.bind = needVal().trim();
        break;
      case 'token':
        out.token = needVal();
        out.hasExplicitToken = true;
        break;
      case 'token-file':
        out.tokenFile = path.resolve(needVal());
        out.hasExplicitToken = true;
        break;
      case 'mode': {
        const m = needVal().trim();
        if (!PERMISSION_MODES.includes(m)) {
          throw new Error(`Invalid --mode "${m}". Valid modes: ${PERMISSION_MODES.join(', ')}`);
        }
        out.mode = m;
        out.hasExplicitMode = true;
        break;
      }
      case 'allowed-hosts':
        out.allowedHosts.push(...needVal().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case 'public-origin':
        out.publicOrigins.push(...needVal().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case 'allow-simple-browser':
        out.allowSimpleBrowser = val === null ? true : val !== 'false';
        break;
      case 'trust-workspace':
        out.trustWorkspace = val === null ? true : val !== 'false';
        break;
      case 'trust-proxy':
        out.trustProxy = val === null ? true : val !== 'false';
        break;
      case 'compact-model': {
        const cm = needVal().trim();
        if (cm && !isSafeCliValue(cm)) throw new Error(`Invalid --compact-model: ${cm}`);
        out.compactModel = cm;
        break;
      }
      case 'max-history': {
        const rawMax = needVal().trim();
        const n = rawMax ? Number(rawMax) : NaN;
        if (!Number.isFinite(n)) throw new Error(`Invalid --max-history: ${rawMax}`);
        out.maxHistory = Math.max(10, Math.min(1000, Math.floor(n)));
        break;
      }
      case 'stream-partial':
        out.streamPartial = val === null ? true : val !== 'false';
        break;
      case 'no-stream-partial':
        out.streamPartial = false;
        break;
      case 'extra-arg':
        out.extraArgs.push(needVal());
        break;
      case 'extra-args':
        out.extraArgs.push(...parseExtraArgs(needVal()));
        break;
      case 'notify-webhook': {
        const urlStr = needVal().trim();
        const u = new URL(urlStr);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          throw new Error(`Invalid --notify-webhook protocol: ${urlStr}`);
        }
        out.notifyWebhook = urlStr;
        break;
      }
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  if (out.tokenFile) {
    out.token = fs.readFileSync(out.tokenFile, 'utf8').trim();
  }
  if ((out.hasExplicitToken || out.token) && out.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Access token must be at least ${MIN_TOKEN_LENGTH} characters long.`);
  }
  if (out.extraArgs.length > 64) {
    throw new Error('At most 64 extra CLI arguments are allowed.');
  }
  if (!isLoopbackBind(out.bind) && !out.allowedHosts.length && !out.publicOrigins.length) {
    throw new Error(`Refusing non-loopback --bind "${out.bind}" without --allowed-hosts or --public-origin.`);
  }
  if (out.hasExplicitMode && ELEVATED_MODES.has(out.mode) && !out.trustWorkspace) {
    throw new Error(`Refusing elevated --mode "${out.mode}" without --trust-workspace.`);
  }
  // Validate public origins early (fail closed)
  normalizePublicOrigins(out.publicOrigins);
  return out;
}

function coalesceEventsAtReadTime(entries) {
  const out = [];
  for (const item of entries) {
    if (!item || !item.msg) continue;
    if (item.msg.type !== 'event' || !item.msg.event) continue;
    const ev = item.msg.event;
    if (ev.kind === 'text_delta' || ev.kind === 'thinking_delta') {
      const prev = out.length ? out[out.length - 1] : null;
      if (prev && prev.kind === ev.kind) {
        out[out.length - 1] = { ...prev, text: String(prev.text || '') + String(ev.text || '') };
        continue;
      }
    }
    out.push({ ...ev });
  }
  return out;
}

function createWebServer(options) {
  const opts = options || {};
  const HOME = opts.homeDir || os.homedir();
  const CWD = path.resolve(opts.cwd || process.cwd());
  const BIND = opts.bind || '127.0.0.1';
  const allowSimpleBrowser = Boolean(opts.allowSimpleBrowser);
  const trustWorkspace = Boolean(opts.trustWorkspace);
  const trustProxy = Boolean(opts.trustProxy);
  const rawLog = opts.logger || createDefaultLogger();
  const log = {
    info: (m) => { if (rawLog && typeof rawLog.info === 'function') rawLog.info(redactSecrets(m)); },
    warn: (m) => { if (rawLog && typeof rawLog.warn === 'function') rawLog.warn(redactSecrets(m)); },
    error: (m) => { if (rawLog && typeof rawLog.error === 'function') rawLog.error(redactSecrets(m)); },
  };
  const sessionTtlMs = (typeof opts.sessionTtlMs === 'number' && opts.sessionTtlMs > 0)
    ? opts.sessionTtlMs
    : SESSION_TTL_MS;
  const maxSessions = (typeof opts.maxSessions === 'number' && opts.maxSessions > 0)
    ? Math.floor(opts.maxSessions)
    : MAX_SESSIONS;

  const publicOrigins = normalizePublicOrigins(opts.publicOrigins || opts.publicOrigin || []);
  const allowedHosts = normalizeAllowedHosts(opts.allowedHosts || []);
  for (const orig of publicOrigins) {
    try { allowedHosts.add(new URL(orig).host.toLowerCase()); } catch (_) { /* ignore */ }
  }

  if (!isLoopbackBind(BIND) && allowedHosts.size === 0 && publicOrigins.size === 0) {
    throw new Error(`Refusing non-loopback bind "${BIND}" without allowedHosts or publicOrigins.`);
  }

  if (opts.mode !== undefined && opts.mode !== '' && !PERMISSION_MODES.includes(opts.mode)) {
    throw new Error(`Invalid mode "${opts.mode}". Valid modes: ${PERMISSION_MODES.join(', ')}`);
  }
  const hasExplicitMode = Boolean(opts.hasExplicitMode || (typeof opts.mode === 'string' && opts.mode.length > 0));
  if (hasExplicitMode && ELEVATED_MODES.has(opts.mode) && !trustWorkspace) {
    throw new Error(`Refusing elevated mode "${opts.mode}" without trustWorkspace.`);
  }

  let TOKEN;
  if (opts.token !== undefined && opts.token !== null && opts.token !== '') {
    if (typeof opts.token !== 'string' || opts.token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`Access token must be at least ${MIN_TOKEN_LENGTH} characters long.`);
    }
    TOKEN = opts.token;
  } else {
    TOKEN = crypto.randomBytes(16).toString('hex');
  }

  const cliExtraArgs = Array.isArray(opts.extraArgs)
    ? opts.extraArgs.slice(0, 64).map((v) => String(v)).filter((v) => v.length > 0)
    : [];
  if (Array.isArray(opts.extraArgs) && opts.extraArgs.length > 64) {
    throw new Error('At most 64 extraArgs are allowed.');
  }

  const notifyWebhook = typeof opts.notifyWebhook === 'string' && opts.notifyWebhook.trim()
    ? opts.notifyWebhook.trim()
    : '';
  if (notifyWebhook) {
    const wu = new URL(notifyWebhook);
    if (wu.protocol !== 'http:' && wu.protocol !== 'https:') {
      throw new Error(`Invalid notifyWebhook protocol: ${notifyWebhook}`);
    }
  }

  const ROOT = path.resolve(__dirname, '..');
  const PUBLIC = path.join(__dirname, 'public');
  const MEDIA = path.join(ROOT, 'media');
  const STATE_FILE = opts.stateFile || defaultStatePathForCwd(HOME, CWD);
  const LEGACY_STATE_FILE = path.join(HOME, '.grok', 'gui-web-state.json');
  const VAPID_FILE = path.join(HOME, '.grok', 'web-push-vapid.json');
  const SUBS_FILE = path.join(HOME, '.grok', 'web-push-subs.json');
  const spawnFn = opts.spawn || defaultSpawn;
  const semantic = opts.semantic || semanticApi.createSemanticClient({ workspaceRoot: CWD, logger: log });
  const headersBase = buildSecurityHeaders({ allowSimpleBrowser });
  const serverBootId = crypto.randomBytes(8).toString('hex');

  const slashRegistry = createBuiltinRegistry();
  let discoveredSkills = [];
  let webSlashList = serializeSlashCommandsForUi(slashRegistry, { webOnly: true });

  let session = { sessionId: null, transcript: [] };
  let conversations = [];
  const transcriptCache = new Map();
  const transcriptCacheSizes = new Map();
  let transcriptCacheBytes = 0;
  let activeConversationId = null;
  let config = {
    model: '',
    mode: hasExplicitMode ? opts.mode : (trustWorkspace ? 'bypassPermissions' : 'plan'),
    showThinking: true,
    reasoningEffort: '',
    timestamps: 'off',
    streamPartial: opts.streamPartial !== false,
    compactModel: typeof opts.compactModel === 'string' && isSafeCliValue(opts.compactModel.trim())
      ? opts.compactModel.trim()
      : '',
    maxHistory: typeof opts.maxHistory === 'number' && Number.isFinite(opts.maxHistory)
      ? Math.max(10, Math.min(1000, Math.floor(opts.maxHistory)))
      : 200,
    embeddings: normalizeEmbeddingsConfig({}),
  };
  let models = [];
  let defaultModel = '';
  let auth = 'unknown';
  let running = false;
  let preSpawnTurnId = 0;
  let preSpawnAbort = null;
  let hintSentForSessionId = null;
  let shuttingDown = false;
  let summarizing = false;
  let forking = false;
  let activeTurn = null;
  let activeSummaryHandle = null;
  let activeSummaryToken = 0;
  let activeTurnId = 0;
  let conversationEpoch = 0;
  let loadHistorySeq = 0;
  let lastMcpServers = null;
  let mcpListSeq = 0;
  let mcpSaveQueue = Promise.resolve();
  let skillRefreshSeq = 0;
  let historyQueue = Promise.resolve();
  const deletedHistoryIds = new Set();
  let eventSeq = 0;
  const eventBuffer = [];
  let eventBufferBytes = 0;
  let sessionStats = null;
  let lastContextWindow = null;
  let compactSeed = null;
  let boundPort = opts.port || 0;
  const clients = new Map(); // res -> { sid }
  const activeHelperProcs = new Set();
  const sessions = new Map(); // sid -> { sid, csrf, createdAt }
  const sseTickets = new Map(); // ticket -> { sid, mode, expiresAt }
  const authRateHits = new Map(); // ip -> number[] timestamps

  let liveIpc = trustWorkspace
    ? createLiveIpcServer({
        mode: 'web',
        homeDir: HOME,
        cwd: CWD,
        trusted: true,
        logger: log,
        getEpoch: () => conversationEpoch,
        getState: () => ({
          mode: 'web',
          cwd: CWD,
          busy: Boolean(running || summarizing || forking),
          trusted: trustWorkspace,
          epoch: conversationEpoch,
          state: snapshot(),
          transcriptTail: session.transcript.slice(-200),
        }),
        onSend: (text) => handleMessage({ type: 'send', text }),
        onStop: () => stopChild(false),
        onNew: () => handleMessage({ type: 'newChat' }),
      })
    : null;

  // ---- Web Push setup (optional `web-push` module or injected mock) ----
  const webPush = opts.webPush !== undefined ? opts.webPush : tryRequireWebPush();
  let vapidKeys = null;
  let pushSubscriptions = [];

  function initPushState() {
    if (webPush && typeof webPush.setVapidDetails === 'function') {
      try {
        if (opts.vapidKeys && opts.vapidKeys.publicKey && opts.vapidKeys.privateKey) {
          vapidKeys = { publicKey: opts.vapidKeys.publicKey, privateKey: opts.vapidKeys.privateKey };
        } else if (fs.existsSync(VAPID_FILE)) {
          const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
          if (isPlainObject(parsed) && typeof parsed.publicKey === 'string' && typeof parsed.privateKey === 'string') {
            vapidKeys = parsed;
          }
        }
        if (!vapidKeys && typeof webPush.generateVAPIDKeys === 'function') {
          vapidKeys = webPush.generateVAPIDKeys();
          writeFileAtomicSync(VAPID_FILE, JSON.stringify(vapidKeys), 0o600);
        }
        if (vapidKeys) {
          webPush.setVapidDetails('mailto:grok-build@localhost', vapidKeys.publicKey, vapidKeys.privateKey);
        }
      } catch (err) {
        log.warn(`Web Push VAPID initialization failed: ${(err && err.message) || String(err)}`);
        vapidKeys = null;
      }
    }
    try {
      if (fs.existsSync(SUBS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'));
        if (Array.isArray(parsed)) {
          pushSubscriptions = parsed.filter((s) => isValidPushSubscription(s));
        }
      }
    } catch (_) { pushSubscriptions = []; }
  }

  async function savePushSubscriptions() {
    try {
      await writeFileAtomicAsync(SUBS_FILE, JSON.stringify(pushSubscriptions), 0o600);
    } catch (err) {
      log.warn(`Failed to persist push subscriptions: ${(err && err.message) || String(err)}`);
    }
  }

  async function sendWebhookNotification(title, body) {
    if (!notifyWebhook) return;
    if (typeof opts.notifyFetch === 'function') {
      try {
        await opts.notifyFetch(notifyWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title },
          body,
        });
      } catch (err) {
        log.warn(`Webhook notification failed: ${(err && err.message) || String(err)}`);
      }
      return;
    }
    await new Promise((resolve) => {
      try {
        const u = new URL(notifyWebhook);
        const transport = u.protocol === 'https:' ? https : http;
        const req = transport.request({
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          method: 'POST',
          timeout: 5000,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            Title: title,
            'Content-Length': Buffer.byteLength(body, 'utf8'),
          },
        }, (res) => {
          res.resume();
          resolve();
        });
        req.on('timeout', () => { try { req.destroy(); } catch (_) { /* ignore */ } resolve(); });
        req.on('error', (err) => {
          log.warn(`Webhook notification error: ${(err && err.message) || String(err)}`);
          resolve();
        });
        req.write(body);
        req.end();
      } catch (err) {
        log.warn(`Webhook notification threw: ${(err && err.message) || String(err)}`);
        resolve();
      }
    });
  }

  async function notifyTurnOutcome(title, body) {
    const tasks = [];
    if (webPush && vapidKeys && pushSubscriptions.length > 0 && typeof webPush.sendNotification === 'function') {
      const payload = JSON.stringify({ title, body, tag: 'grok-turn', url: '/' });
      const staleEndpoints = new Set();
      tasks.push(
        Promise.all(pushSubscriptions.map(async (sub) => {
          try {
            await webPush.sendNotification(sub, payload);
          } catch (err) {
            const code = err && (err.statusCode || err.status);
            if (code === 410 || code === 404) {
              staleEndpoints.add(sub.endpoint);
            } else {
              log.warn(`Web Push send failed (${code || 'error'}): ${(err && err.message) || String(err)}`);
            }
          }
        })).then(async () => {
          if (staleEndpoints.size > 0) {
            pushSubscriptions = pushSubscriptions.filter((s) => !staleEndpoints.has(s.endpoint));
            await savePushSubscriptions();
          }
        })
      );
    }
    if (notifyWebhook) {
      tasks.push(sendWebhookNotification(title, body));
    }
    if (tasks.length) await Promise.allSettled(tasks);
  }

  // ---- Skills & Slash Registry ----
  function rebuildSlashRegistry() {
    const fresh = createBuiltinRegistry();
    for (const sk of discoveredSkills) {
      const cmd = '/' + sk.name;
      if (isReservedBuiltinCommand(cmd)) continue;
      const existing = fresh.get(cmd);
      if (existing && !existing.steerKind) continue;
      fresh.set(cmd, {
        command: cmd,
        aliases: [],
        description: skillMenuDescription(sk.description),
        handler: 'handleSkillInvoke',
        argsHint: sk.argumentHint,
        needsArg: Boolean(sk.argumentHint),
        builtin: false,
        webSupported: true,
        __skill: sk,
      });
    }
    slashRegistry.clear();
    for (const [k, v] of fresh.entries()) slashRegistry.set(k, v);
    webSlashList = serializeSlashCommandsForUi(slashRegistry, { webOnly: true });
  }

  async function refreshSkills() {
    const seq = ++skillRefreshSeq;
    try {
      const skills = await discoverSkills({
        cwd: CWD,
        homeDir: HOME,
        trusted: trustWorkspace,
        logger: log,
      });
      if (seq !== skillRefreshSeq || shuttingDown) return;
      discoveredSkills = skills;
      rebuildSlashRegistry();
    } catch (err) {
      log.warn(`Skill discovery failed: ${(err && err.message) || String(err)}`);
    }
  }

  function estimateEntriesBytes(entries) {
    try { return Buffer.byteLength(JSON.stringify(entries || []), 'utf8'); }
    catch (_) { return 1024; }
  }

  function evictTranscriptCacheEntry(id) {
    if (!transcriptCache.has(id)) return;
    transcriptCache.delete(id);
    const sz = transcriptCacheSizes.get(id) || 0;
    transcriptCacheSizes.delete(id);
    transcriptCacheBytes = Math.max(0, transcriptCacheBytes - sz);
  }

  function clearTranscriptCache() {
    transcriptCache.clear();
    transcriptCacheSizes.clear();
    transcriptCacheBytes = 0;
  }

  function cacheTranscript(id, entries) {
    if (!id || !Array.isArray(entries)) return;
    evictTranscriptCacheEntry(id);
    const bytes = estimateEntriesBytes(entries);
    transcriptCache.set(id, entries);
    transcriptCacheSizes.set(id, bytes);
    transcriptCacheBytes += bytes;

    if (trustWorkspace) {
      while (transcriptCache.size > TRUSTED_TRANSCRIPT_CACHE_MAX) {
        let dropKey = null;
        for (const k of transcriptCache.keys()) {
          if (k !== activeConversationId && k !== id) { dropKey = k; break; }
        }
        if (!dropKey) break;
        evictTranscriptCacheEntry(dropKey);
      }
    } else {
      while (transcriptCacheBytes > UNTRUSTED_TRANSCRIPT_CACHE_MAX_BYTES && transcriptCache.size > 1) {
        let dropKey = null;
        for (const k of transcriptCache.keys()) {
          if (k !== activeConversationId && k !== id) { dropKey = k; break; }
        }
        if (!dropKey) break;
        evictTranscriptCacheEntry(dropKey);
      }
    }
  }

  function getCachedTranscript(id) {
    if (!transcriptCache.has(id)) return undefined;
    const val = transcriptCache.get(id);
    transcriptCache.delete(id);
    transcriptCache.set(id, val);
    return val;
  }

  function snapshot() {
    return {
      model: config.model || defaultModel || '',
      configuredModel: config.model || '',
      models,
      mode: config.mode,
      modeLocked: hasExplicitMode,
      showThinking: config.showThinking,
      reasoningEffort: config.reasoningEffort || '',
      timestamps: config.timestamps || 'off',
      streamPartial: config.streamPartial !== false,
      compactModel: config.compactModel || '',
      maxHistory: config.maxHistory,
      embeddings: normalizeEmbeddingsConfig(config.embeddings),
      hasCompactSeed: Boolean(compactSeed),
      sessionId: session.sessionId,
      activeConversationId,
      conversationEpoch,
      sessionStats,
      busy: running,
      summarizing,
      auth,
      trusted: true, // Web server can always run turns; workspace-specific skills/history/elevated modes are gated by trustWorkspace
      workspaceTrusted: trustWorkspace,
      cwd: CWD,
      skills: discoveredSkills.map((sk) => ({ cmd: '/' + sk.name, desc: clipSkillText(sk.description) })),
      slashCommands: webSlashList,
      capabilities: { openFile: false, history: true, settingsPanel: false, fileContext: false, export: true, webPreferences: true },
    };
  }

  function grokPath() {
    return resolveBinary(opts.executablePath || '', HOME, process.env, undefined, CWD);
  }

  function grokEnv() {
    return buildChildEnv(HOME, process.env);
  }

  // ---- Per-CWD State Persistence & Read-Only Legacy Import ----
  function applyLoadedData(entry, cfgObj) {
    if (isPlainObject(entry)) {
      session.sessionId = typeof entry.sessionId === 'string' && isSafeSessionId(entry.sessionId)
        ? entry.sessionId
        : null;
      session.transcript = Array.isArray(entry.transcript)
        ? sanitizeTranscriptEvents(entry.transcript)
        : [];
      if (typeof entry.activeConversationId === 'string' && SAFE_ID_RE.test(entry.activeConversationId)) {
        activeConversationId = entry.activeConversationId;
      }
      if (Array.isArray(entry.conversations)) {
        conversations = [];
        for (const c of entry.conversations) {
          if (!isPlainObject(c) || typeof c.id !== 'string' || !SAFE_ID_RE.test(c.id)) continue;
          const cleanTranscript = Array.isArray(c.transcript) ? sanitizeTranscriptEvents(c.transcript) : null;
          if (cleanTranscript) cacheTranscript(c.id, cleanTranscript);
          conversations.push(historyMetadata({
            id: c.id,
            title: typeof c.title === 'string' ? c.title.slice(0, 200) : 'Untitled',
            preview: typeof c.preview === 'string' ? c.preview.slice(0, 300) : '',
            createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date(0).toISOString(),
            updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : new Date(0).toISOString(),
            sessionId: typeof c.sessionId === 'string' && isSafeSessionId(c.sessionId) ? c.sessionId : null,
            pinned: c.pinned === true,
            turnCount: typeof c.turnCount === 'number' ? c.turnCount : (cleanTranscript ? cleanTranscript.filter((e) => e.kind === 'turn_start').length : 0),
          }));
        }
      }
    }
    if (isPlainObject(cfgObj)) {
      if (typeof cfgObj.model === 'string' && (!cfgObj.model || isSafeCliValue(cfgObj.model))) {
        config.model = cfgObj.model;
      }
      if (!hasExplicitMode && PERMISSION_MODES.includes(cfgObj.mode) && (trustWorkspace || !ELEVATED_MODES.has(cfgObj.mode))) {
        config.mode = cfgObj.mode;
      }
      if (typeof cfgObj.showThinking === 'boolean') config.showThinking = cfgObj.showThinking;
      if (REASONING_EFFORTS.includes(cfgObj.reasoningEffort)) config.reasoningEffort = cfgObj.reasoningEffort;
      if (TIMESTAMP_MODES.includes(cfgObj.timestamps)) config.timestamps = cfgObj.timestamps;
      if (opts.streamPartial === undefined && typeof cfgObj.streamPartial === 'boolean') {
        config.streamPartial = cfgObj.streamPartial;
      }
      if (!opts.compactModel && typeof cfgObj.compactModel === 'string' && (!cfgObj.compactModel || isSafeCliValue(cfgObj.compactModel))) {
        config.compactModel = cfgObj.compactModel;
      }
      if (opts.maxHistory === undefined && typeof cfgObj.maxHistory === 'number' && Number.isFinite(cfgObj.maxHistory)) {
        config.maxHistory = Math.max(10, Math.min(1000, Math.floor(cfgObj.maxHistory)));
      }
      if (isPlainObject(cfgObj.embeddings)) {
        config.embeddings = normalizeEmbeddingsConfig(cfgObj.embeddings);
      }
    }
    if (session.transcript.length > 0) {
      const computed = computeSessionStats(session.transcript, session.sessionId);
      if (computed.turnCount > 0) {
        sessionStats = computed;
        lastContextWindow = computed.detectedContextWindow || null;
      }
    }
  }

  function loadState() {
    let loaded = false;
    try {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        if (parsed.version === 2 || 'transcript' in parsed || 'sessionId' in parsed) {
          applyLoadedData(parsed, parsed.config);
        } else if (isPlainObject(parsed[CWD]) || isPlainObject(parsed.__config)) {
          // Compatibility when opts.stateFile points directly to a legacy map file.
          applyLoadedData(parsed[CWD], parsed.__config);
        }
        loaded = true;
      }
    } catch (_) { /* first run or missing */ }

    if (!loaded && !opts.stateFile && STATE_FILE !== LEGACY_STATE_FILE) {
      // Read-only legacy import from ~/.grok/gui-web-state.json on first run.
      try {
        const raw = fs.readFileSync(LEGACY_STATE_FILE, 'utf8');
        const legacy = JSON.parse(raw);
        if (isPlainObject(legacy) && (isPlainObject(legacy[CWD]) || isPlainObject(legacy.__config))) {
          applyLoadedData(legacy[CWD], legacy.__config);
        }
      } catch (_) { /* no legacy file */ }
    }
  }

  function serializePerCwdState() {
    const convPayload = conversations.slice(0, config.maxHistory).map((c) => {
      const meta = historyMetadata(c);
      if (!trustWorkspace) {
        const tr = transcriptCache.get(c.id);
        if (tr) return { ...meta, transcript: tr };
      }
      return meta;
    });
    return JSON.stringify({
      version: 2,
      cwd: CWD,
      sessionId: session.sessionId,
      activeConversationId,
      transcript: session.transcript.slice(-MAX_TRANSCRIPT),
      config,
      conversations: convPayload,
    });
  }

  let saveTimer = null;
  let saveGen = 0;
  let flushedGen = 0;
  let saveQueue = Promise.resolve();

  async function writeStateAtomic(targetGen) {
    if (targetGen < flushedGen) return;
    try {
      await writeFileAtomicAsync(STATE_FILE, serializePerCwdState(), 0o600);
      if (targetGen > flushedGen) flushedGen = targetGen;
    } catch (err) {
      log.warn(`Failed to write web state: ${(err && err.message) || String(err)}`);
    }
  }

  function flushStateSync() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (saveGen <= flushedGen) return;
    const targetGen = saveGen;
    try {
      writeFileAtomicSync(STATE_FILE, serializePerCwdState(), 0o600);
      flushedGen = targetGen;
    } catch (err) {
      log.warn(`Failed to flush web state: ${(err && err.message) || String(err)}`);
    }
  }

  function saveState() {
    const targetGen = ++saveGen;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveQueue = saveQueue.then(() => writeStateAtomic(targetGen));
    }, 300);
    if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  // ---- SSE Broadcast & Immutable Delta Ring Buffer ----
  function closeSseClientsForSid(sid, reason) {
    if (!sid) return;
    for (const [res, meta] of Array.from(clients.entries())) {
      if (meta && meta.sid === sid) {
        clients.delete(res);
        log.info(`Closed SSE stream (${reason || 'session ended'}).`);
        try { res.end(); } catch (_) { /* ignore */ }
      }
    }
  }

  function pruneExpiredSessions() {
    const now = Date.now();
    for (const [sid, sess] of Array.from(sessions.entries())) {
      if (!sess || (now - sess.createdAt) > sessionTtlMs) {
        sessions.delete(sid);
        closeSseClientsForSid(sid, 'session expired');
      }
    }
  }

  function writeSseFrame(res, frame) {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res);
      return;
    }
    const meta = clients.get(res);
    if (meta && meta.sid) {
      const sess = sessions.get(meta.sid);
      if (!sess || (Date.now() - sess.createdAt) > sessionTtlMs) {
        if (sess) sessions.delete(meta.sid);
        clients.delete(res);
        log.info('Closed SSE stream (session expired).');
        try { res.end(); } catch (_) { /* ignore */ }
        return;
      }
    }
    if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
      log.warn('Dropping slow SSE client exceeding 1 MB backpressure limit.');
      clients.delete(res);
      try { res.end(); } catch (_) { /* ignore */ }
      return;
    }
    try {
      res.write(frame);
    } catch (_) {
      clients.delete(res);
    }
  }

  function broadcastRaw(message) {
    if (liveIpc && message && (message.type === 'state' || message.type === 'transcript')) {
      liveIpc.publish(message);
    }
    pruneExpiredSessions();
    const frame = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of Array.from(clients.keys())) {
      writeSseFrame(res, frame);
    }
  }

  function recordAndBroadcast(message) {
    if (liveIpc && message && (message.type === 'event' || message.type === 'clear')) {
      liveIpc.publish(message);
    }
    pruneExpiredSessions();
    const seq = ++eventSeq;
    const jsonStr = JSON.stringify(message);
    const bytes = Buffer.byteLength(jsonStr, 'utf8');
    const entry = Object.freeze({ seq, epoch: conversationEpoch, msg: message, bytes });
    eventBuffer.push(entry);
    eventBufferBytes += bytes;
    while (eventBuffer.length > MAX_EVENT_BUFFER || (eventBufferBytes > MAX_EVENT_BUFFER_BYTES && eventBuffer.length > 1)) {
      const removed = eventBuffer.shift();
      if (removed && typeof removed.bytes === 'number') {
        eventBufferBytes = Math.max(0, eventBufferBytes - removed.bytes);
      }
    }
    const idStr = `${serverBootId}:${conversationEpoch}:${seq}`;
    const frame = `id: ${idStr}\ndata: ${jsonStr}\n\n`;
    for (const res of Array.from(clients.keys())) {
      writeSseFrame(res, frame);
    }
  }

  function notice(text, meta) {
    const ev = {
      kind: 'addNotice',
      text: String(text || ''),
      ...(meta && meta.isSearch ? { isSearch: true, results: Array.isArray(meta.results) ? meta.results : [] } : {}),
    };
    recordAndBroadcast({ type: 'event', event: ev });
  }

  const codeIndex = createCodeIndexController({
    getSemantic: () => semantic,
    getCwd: () => CWD,
    getWorkspaceRoot: () => CWD,
    isTrusted: () => trustWorkspace,
    getConfig: () => config.embeddings,
    postCodeStatus: (payload) => { broadcastRaw(payload); },
    postSearchResult: (payload) => { broadcastRaw(payload); },
    postNotice: (text, _target, meta) => { notice(text, meta); },
    logger: log,
    untrustedStatusText: 'Start the web server with --trust-workspace to search code.',
    untrustedSearchText: 'Start the web server with --trust-workspace before searching code.',
    untrustedBuildText: 'Start the web server with --trust-workspace before building a code index.',
    untrustedProxyText: 'Start the web server with --trust-workspace before controlling the embedding proxy.',
    untrustedClearText: 'Start the web server with --trust-workspace before clearing a local index.',
  });

  function saveMcpSelection(msg) {
    if (!trustWorkspace) {
      broadcastRaw({ type: 'mcpSaveResult', ok: false });
      notice('Start the web server with --trust-workspace before saving MCP servers.');
      return Promise.resolve();
    }
    const desired = msg && msg.local;
    const run = mcpSaveQueue.then(async () => {
      try {
        let current = lastMcpServers;
        if (!Array.isArray(current)) {
          const listRes = await runCliCommand(spawnFn, grokPath(), ['mcp', 'list'], {
            cwd: CWD,
            env: grokEnv(),
            timeoutMs: 20000,
            activeSet: activeHelperProcs,
          });
          if (!listRes.ok) {
            const detail = formatMcpListNotice('', listRes.err || formatExitMessage(listRes.code, listRes.signal));
            log.warn(`saveMcpSelection failed to load MCP list: ${detail}`);
            broadcastRaw({ type: 'mcpSaveResult', ok: false });
            notice(detail);
            return;
          }
          current = summarizeMcpList(listRes.out);
          lastMcpServers = current;
        }
        const { changes, rejected } = mcpSelection.diffMcpSelection(current, desired);
        const result = await mcpSelection.applyMcpChanges(changes, (change) =>
          runCliCommand(spawnFn, grokPath(), ['mcp', change.action, change.name], {
            cwd: CWD,
            env: grokEnv(),
            timeoutMs: 20000,
            activeSet: activeHelperProcs,
          }));
        for (const fail of result.failed) {
          log.warn(`grok mcp ${fail.action} ${fail.name} failed: ${fail.error}`);
        }
        await publishMcpList({ emitNotice: false });
        broadcastRaw({ type: 'mcpSaveResult', ok: result.failed.length === 0 });
        notice(mcpSelection.formatMcpSaveSummary(result, rejected));
      } catch (err) {
        log.warn(`saveMcpSelection failed: ${(err && err.message) || String(err)}`);
        broadcastRaw({ type: 'mcpSaveResult', ok: false });
        notice('Could not save MCP servers.');
      }
    });
    mcpSaveQueue = run.catch(() => {});
    return run;
  }

  function publishMcpList(opts) {
    const seq = ++mcpListSeq;
    const emitNotice = Boolean(opts && opts.emitNotice);
    if (!trustWorkspace) {
      lastMcpServers = null;
      const msg = 'Start the web server with --trust-workspace to list MCP servers.';
      broadcastRaw({ type: 'mcpServers', servers: [], error: msg });
      if (emitNotice) notice(msg);
      return Promise.resolve();
    }
    return runCliCommand(spawnFn, grokPath(), ['mcp', 'list'], {
      cwd: CWD,
      env: grokEnv(),
      timeoutMs: 20000,
      activeSet: activeHelperProcs,
    }).then((res) => {
      if (seq !== mcpListSeq || shuttingDown) return;
      if (!res.ok) {
        log.warn(`grok mcp list failed (code=${res.code}, signal=${res.signal || 'none'}): ${(res.err || '').trim()}`);
        const text = formatMcpListNotice('', res.err || 'grok mcp list failed');
        broadcastRaw({
          type: 'mcpServers',
          servers: Array.isArray(lastMcpServers) ? lastMcpServers : [],
          error: text,
        });
        if (emitNotice) notice(text);
        return;
      }
      const servers = summarizeMcpList(res.out);
      lastMcpServers = servers;
      const text = formatMcpListNotice(res.out, '');
      broadcastRaw({ type: 'mcpServers', servers, error: servers.length ? '' : text });
      if (emitNotice) notice(text);
    }).catch((err) => {
      if (seq !== mcpListSeq || shuttingDown) return;
      log.warn(`publishMcpList failed: ${(err && err.message) || String(err)}`);
      const text = formatMcpListNotice('', (err && err.message) || 'grok mcp list failed');
      broadcastRaw({
        type: 'mcpServers',
        servers: Array.isArray(lastMcpServers) ? lastMcpServers : [],
        error: text,
      });
      if (emitNotice) notice(text);
    });
  }

  function pushTranscript(entry) {
    const copy = { ...entry };
    if (copy.kind === 'turn_error' && 'retryPrompt' in copy) delete copy.retryPrompt;
    session.transcript.push(copy);
    if (session.transcript.length > MAX_TRANSCRIPT) session.transcript = session.transcript.slice(-MAX_TRANSCRIPT);
  }

  function emit(event) {
    if (event.kind === 'text_delta' || event.kind === 'thinking_delta') {
      const last = session.transcript.length ? session.transcript[session.transcript.length - 1] : null;
      if (last && last.kind === event.kind) {
        last.text += event.text;
        recordAndBroadcast({ type: 'event', event });
        return;
      }
    }
    pushTranscript(event);
    recordAndBroadcast({ type: 'event', event });
  }

  // ---- History management (web parity + optional trusted workspace .grok-build-history) ----
  function sortedConversations() {
    return conversations.map(historyMetadata).sort((a, b) => {
      const pa = a.pinned === true ? 1 : 0;
      const pb = b.pinned === true ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }

  function enqueueHistoryOp(fn) {
    const run = historyQueue.then(fn, fn);
    historyQueue = run.catch((err) => {
      log.warn(`History operation failed: ${(err && err.message) || String(err)}`);
    });
    return run;
  }

  async function syncTrustedDiskHistory() {
    if (!trustWorkspace) return;
    return enqueueHistoryOp(async () => {
      try {
        const files = await scanHistoryMetadata({ cwd: CWD, trusted: true, concurrency: 8, logger: log });
        const byId = new Map(conversations.map((c, i) => [c.id, i]));
        let changed = false;
        for (const f of files) {
          if (!f || !f.id || deletedHistoryIds.has(f.id)) continue;
          const idx = byId.get(f.id);
          if (idx === undefined) {
            conversations.push(historyMetadata(f));
            byId.set(f.id, conversations.length - 1);
            changed = true;
          } else {
            const cur = conversations[idx];
            if ((Date.parse(f.updatedAt) || 0) > (Date.parse(cur.updatedAt) || 0)) {
              conversations[idx] = historyMetadata(f);
              evictTranscriptCacheEntry(f.id);
              changed = true;
            }
          }
        }
        if (changed) saveState();
      } catch (err) {
        log.warn(`Trusted disk history sync failed: ${(err && err.message) || String(err)}`);
      }
    });
  }

  async function trimHistory() {
    const limit = config.maxHistory;
    if (conversations.length <= limit) return;
    conversations.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const removedIds = [];
    while (conversations.length > limit) {
      let dropIdx = -1;
      for (let i = conversations.length - 1; i >= 0; i--) {
        if (conversations[i].pinned !== true && conversations[i].id !== activeConversationId) { dropIdx = i; break; }
      }
      if (dropIdx === -1) {
        for (let i = conversations.length - 1; i >= 0; i--) {
          if (conversations[i].id !== activeConversationId) { dropIdx = i; break; }
        }
      }
      if (dropIdx === -1) dropIdx = conversations.length - 1;
      const [removed] = conversations.splice(dropIdx, 1);
      if (removed) {
        deletedHistoryIds.add(removed.id);
        evictTranscriptCacheEntry(removed.id);
        removedIds.push(removed.id);
      }
    }
    if (trustWorkspace && removedIds.length > 0) {
      await deleteHistoryFiles({ ids: removedIds, cwd: CWD, trusted: true, concurrency: 8, logger: log });
    }
  }

  async function saveCurrentConversationToHistory(sid, sourceTranscript, saveOpts) {
    if (!sourceTranscript || !sourceTranscript.length) return;
    const optsSave = saveOpts || {};
    const expectedEpoch = optsSave.expectedEpoch;
    const capturedConvId = optsSave.targetConvId !== undefined ? optsSave.targetConvId : activeConversationId;
    const snap = sanitizeTranscriptEvents(sourceTranscript);
    if (!snap.length) return;
    return enqueueHistoryOp(async () => {
      const now = new Date().toISOString();
      let existingIdx = sid ? conversations.findIndex((c) => c.sessionId === sid) : -1;
      if (existingIdx < 0 && capturedConvId) {
        existingIdx = conversations.findIndex((c) => c.id === capturedConvId);
      }
      const existing = existingIdx >= 0 ? conversations[existingIdx] : null;
      const keepFork = existing && typeof existing.title === 'string' && existing.title.endsWith(' (fork)');
      const entry = {
        id: existing ? existing.id : crypto.randomUUID(),
        title: keepFork ? existing.title : titleFromTranscript(snap),
        preview: summarizeTranscriptForPreview(snap),
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now,
        sessionId: (sid && isSafeSessionId(sid)) ? sid : ((existing && existing.sessionId) || null),
        pinned: existing ? existing.pinned === true : false,
        turnCount: snap.filter((e) => e.kind === 'turn_start').length,
        transcript: snap,
      };
      deletedHistoryIds.delete(entry.id);
      const sameEpoch = expectedEpoch === undefined || conversationEpoch === expectedEpoch;
      if (sameEpoch) {
        activeConversationId = entry.id;
      }
      cacheTranscript(entry.id, snap);
      if (existingIdx >= 0) conversations.splice(existingIdx, 1);
      conversations.unshift(historyMetadata(entry));
      await trimHistory();
      if (trustWorkspace) {
        await writeHistoryFile({ entry, cwd: CWD, trusted: true, logger: log });
      }
      saveState();
      broadcastRaw({ type: 'history', entries: sortedConversations() });
    });
  }

  async function resolveHistoryEntry(id) {
    const sid = String(id || '');
    if (!SAFE_ID_RE.test(sid) || deletedHistoryIds.has(sid)) return null;
    const meta = conversations.find((c) => c.id === sid) || null;
    const cached = getCachedTranscript(sid);
    if (meta && cached) return { ...meta, transcript: cached.map((e) => ({ ...e })) };
    if (trustWorkspace) {
      const fromDisk = await readHistoryFileById({ id: sid, cwd: CWD, trusted: true, logger: log });
      if (fromDisk) {
        if (deletedHistoryIds.has(sid)) return null;
        if (fromDisk.transcript) cacheTranscript(sid, fromDisk.transcript);
        return meta ? { ...fromDisk, pinned: meta.pinned === true } : fromDisk;
      }
    }
    if (meta) return { ...meta, transcript: [] };
    return null;
  }

  async function loadHistoryEntry(id, optsLoad) {
    const seq = ++loadHistorySeq;
    const startEpoch = conversationEpoch;
    return enqueueHistoryOp(async () => {
      if (seq !== loadHistorySeq || conversationEpoch !== startEpoch) return false;
      const entry = await resolveHistoryEntry(id);
      if (!entry || deletedHistoryIds.has(entry.id) || seq !== loadHistorySeq || conversationEpoch !== startEpoch) return false;
      conversationEpoch++;
      cancelActiveSummary();
      stopChild(true);
      session.transcript = sanitizeTranscriptEvents(entry.transcript || []);
      session.sessionId = entry.sessionId || null;
      activeConversationId = entry.id;
      hintSentForSessionId = null;
      compactSeed = null;
      lastContextWindow = null;
      if (optsLoad && optsLoad.resetContextBar) {
        sessionStats = null;
      } else {
        const computed = computeSessionStats(session.transcript, session.sessionId);
        sessionStats = computed.turnCount > 0 ? computed : null;
        lastContextWindow = computed.detectedContextWindow || null;
      }
      saveState();
      pruneExpiredSessions();
      const curId = `${serverBootId}:${conversationEpoch}:${eventSeq}`;
      const stateObj = snapshot();
      if (liveIpc) liveIpc.publish({ type: 'state', state: stateObj });
      const stateFrame = `id: ${curId}\ndata: ${JSON.stringify({ type: 'state', state: stateObj })}\n\n`;
      for (const res of Array.from(clients.keys())) writeSseFrame(res, stateFrame);
      broadcastRaw({ type: 'transcript', entries: session.transcript });
      return true;
    });
  }

  async function deleteHistoryEntry(id) {
    const sid = String(id || '');
    if (!SAFE_ID_RE.test(sid)) return;
    return enqueueHistoryOp(async () => {
      deletedHistoryIds.add(sid);
      evictTranscriptCacheEntry(sid);
      conversations = conversations.filter((c) => c.id !== sid);
      if (activeConversationId === sid) activeConversationId = null;
      if (trustWorkspace) {
        await deleteHistoryFile({ id: sid, cwd: CWD, trusted: true, logger: log });
      }
      saveState();
      broadcastRaw({ type: 'history', entries: sortedConversations() });
    });
  }

  async function clearAllHistory() {
    return enqueueHistoryOp(async () => {
      const idsToDelete = new Set();
      for (const c of conversations) {
        if (c && c.id) {
          deletedHistoryIds.add(c.id);
          idsToDelete.add(c.id);
        }
      }
      if (trustWorkspace) {
        try {
          const onDisk = await scanHistoryMetadata({ cwd: CWD, trusted: true, concurrency: 8, logger: log });
          for (const f of onDisk) {
            if (f && f.id) {
              deletedHistoryIds.add(f.id);
              idsToDelete.add(f.id);
            }
          }
        } catch (_) { /* best-effort */ }
        if (idsToDelete.size > 0) {
          await deleteHistoryFiles({ ids: Array.from(idsToDelete), cwd: CWD, trusted: true, concurrency: 8, logger: log });
        }
      }
      conversations = [];
      clearTranscriptCache();
      activeConversationId = null;
      saveState();
      broadcastRaw({ type: 'history', entries: [] });
    });
  }

  async function togglePinHistory(id) {
    const sid = String(id || '');
    if (!SAFE_ID_RE.test(sid)) return;
    return enqueueHistoryOp(async () => {
      const meta = conversations.find((c) => c.id === sid);
      if (!meta) return;
      meta.pinned = !meta.pinned;
      if (trustWorkspace) {
        const full = await resolveHistoryEntry(sid);
        if (full) {
          full.pinned = meta.pinned;
          await writeHistoryFile({ entry: full, cwd: CWD, trusted: true, logger: log });
        }
      }
      saveState();
      broadcastRaw({ type: 'history', entries: sortedConversations() });
    });
  }

  async function generateSummary(digest, expectedToken) {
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
    if (config.compactModel && isSafeCliValue(config.compactModel)) args.push('-m', config.compactModel);
    let myHandle = null;
    const res = await runCliCommand(spawnFn, grokPath(), args, {
      cwd: CWD,
      env: grokEnv(),
      timeoutMs: 180000,
      stdinText: prompt,
      activeSet: activeHelperProcs,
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
      log.warn(`Web summary call failed (code=${res.code}, signal=${res.signal}, timedOut=${Boolean(res.timedOut)})`);
      return null;
    }
    return text;
  }

  function cancelActiveSummary() {
    activeSummaryToken++;
    summarizing = false;
    if (activeSummaryHandle) {
      const h = activeSummaryHandle;
      activeSummaryHandle = null;
      try { h.cancel(); } catch (_) { /* ignore */ }
    }
  }

  async function runCompact() {
    if (summarizing) {
      notice('Compaction or fork summary is already in progress.');
      return;
    }
    if (running) {
      notice('Wait for the current turn to finish before compacting.');
      return;
    }
    if (!session.transcript.some((e) => e.kind === 'turn_start' && e.prompt)) {
      notice('Nothing to compact yet — send a message first.');
      return;
    }
    const startEpoch = conversationEpoch;
    const startTurnId = activeTurnId;
    const summaryToken = ++activeSummaryToken;
    const digest = buildTranscriptDigest(session.transcript);
    notice('Compacting — summarizing the conversation with grok (uses your subscription)…');
    summarizing = true;
    broadcastRaw({ type: 'state', state: snapshot() });
    let summary = null;
    try {
      summary = await generateSummary(digest, summaryToken);
    } finally {
      if (activeSummaryToken === summaryToken) summarizing = false;
    }
    if (activeSummaryToken !== summaryToken || conversationEpoch !== startEpoch || activeTurnId !== startTurnId || running) {
      if (activeSummaryToken === summaryToken) broadcastRaw({ type: 'state', state: snapshot() });
      return;
    }
    if (!summary) {
      broadcastRaw({ type: 'state', state: snapshot() });
      notice('Compaction failed — keeping the current session.');
      return;
    }
    compactSeed = summary;
    session.sessionId = null;
    hintSentForSessionId = null;
    if (sessionStats) {
      sessionStats = { ...sessionStats, sessionId: null, lastContextTokens: 0, contextUsedPercent: null };
    }
    saveState();
    broadcastRaw({ type: 'state', state: snapshot() });
    notice(`Compacted (${summary.length} chars). The next message starts a fresh session seeded with the summary.`);
  }

  async function forkHistory(id) {
    if (summarizing || forking) {
      notice('A fork or summary is already in progress. Stop or wait before forking.');
      return;
    }
    forking = true;
    const forkStartEpoch = conversationEpoch;
    let forked = null;
    let snap = null;
    try {
      await enqueueHistoryOp(async () => {
        if (conversationEpoch !== forkStartEpoch) return;
        const entry = await resolveHistoryEntry(id);
        if (!entry || deletedHistoryIds.has(entry.id) || conversationEpoch !== forkStartEpoch) return;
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
        deletedHistoryIds.delete(forked.id);
        activeConversationId = forked.id;
        cacheTranscript(forked.id, snap);
        conversations.unshift(historyMetadata(forked));
        await trimHistory();
        if (trustWorkspace) {
          await writeHistoryFile({ entry: forked, cwd: CWD, trusted: true, logger: log });
        }
        saveState();
      });
      if (!forked || conversationEpoch !== forkStartEpoch) return;
      const loaded = await loadHistoryEntry(forked.id, { resetContextBar: true });
      broadcastRaw({ type: 'history', entries: sortedConversations() });
      if (!loaded || activeConversationId !== forked.id) return;

      const forkId = forked.id;
      const startEpoch = conversationEpoch;
      const startTurnId = activeTurnId;
      const summaryToken = ++activeSummaryToken;
      notice('Fork created — summarizing the source conversation with grok to seed the new session…');
      summarizing = true;
      forking = false;
      broadcastRaw({ type: 'state', state: snapshot() });
      let summary = null;
      try {
        summary = await generateSummary(buildTranscriptDigest(snap), summaryToken);
      } finally {
        if (activeSummaryToken === summaryToken) summarizing = false;
      }
      if (activeSummaryToken !== summaryToken || conversationEpoch !== startEpoch || activeConversationId !== forkId || activeTurnId !== startTurnId || running) {
        if (activeSummaryToken === summaryToken) broadcastRaw({ type: 'state', state: snapshot() });
        return;
      }
      if (summary) {
        compactSeed = summary;
        broadcastRaw({ type: 'state', state: snapshot() });
        notice(`Fork ready. The next message starts a fresh session seeded with the summary (${summary.length} chars).`);
      } else {
        broadcastRaw({ type: 'state', state: snapshot() });
        notice('Fork ready, but the summary call failed — the next message starts a fresh session without prior context.');
      }
    } finally {
      forking = false;
    }
  }

  async function buildExportPayload(id) {
    let source = session.transcript;
    let title = titleFromTranscript(session.transcript);
    if (id && id !== 'current') {
      const entry = await resolveHistoryEntry(id);
      if (!entry) return null;
      source = entry.transcript || [];
      title = entry.title || title;
    }
    if (!source || !source.length) return { empty: true };
    const safe = (title || 'conversation').replace(/[^a-z0-9\-_ ]/gi, '').trim().slice(0, 40).replace(/\s+/g, '-') || 'conversation';
    return {
      empty: false,
      filename: `${safe}.md`,
      content: transcriptToMarkdown(source, title),
    };
  }

  async function ensureContextWindowForStats() {
    if (!sessionStats || sessionStats.contextWindow) return;
    const expectedEpoch = conversationEpoch;
    const cw = lastContextWindow || await readContextWindowFromCache(config.model || defaultModel, HOME);
    if (conversationEpoch !== expectedEpoch || !sessionStats || !cw) return;
    lastContextWindow = cw;
    sessionStats.detectedContextWindow = cw;
    sessionStats.contextWindow = cw;
    sessionStats.contextUsedPercent = sessionStats.lastContextTokens
      ? (sessionStats.lastContextTokens / cw) * 100
      : null;
  }

  async function refreshCliInfo() {
    try {
      const res = await runCliCommand(spawnFn, grokPath(), ['models'], {
        cwd: CWD,
        env: grokEnv(),
        timeoutMs: 25000,
        activeSet: activeHelperProcs,
      });
      if (!res.ok) log.warn(`grok models exited code=${res.code} signal=${res.signal} timedOut=${Boolean(res.timedOut)}`);
      const parsed = parseModelsOutput((res.out || '') + '\n' + (res.err || ''));
      if (parsed.auth) auth = parsed.auth;
      if (parsed.models.length) {
        models = parsed.models;
        defaultModel = parsed.defaultModel;
      }
      await refreshSkills();
      await syncTrustedDiskHistory();
      await ensureContextWindowForStats();
      broadcastRaw({ type: 'state', state: snapshot() });
      saveState();
    } catch (err) {
      log.warn(`refreshCliInfo failed: ${(err && err.message) || String(err)}`);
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
      emit({ kind: 'turn_end', cancelled: true, code: null, signal: null });
      broadcastRaw({ type: 'state', state: snapshot() });
    } else if (hadSummary && !detach) {
      notice('Summarization cancelled.');
      broadcastRaw({ type: 'state', state: snapshot() });
    }
  }

  function refreshCodeHint(opts) {
    if (shuttingDown) return Promise.resolve();
    return codeIndex.publishStatus({ fresh: Boolean(opts && opts.fresh) });
  }

  function handleCodeRefresh(opts) {
    return codeIndex.refresh({ forceLocal: Boolean(opts && opts.forceLocal) });
  }

  function trySetMode(nextMode) {
    if (!PERMISSION_MODES.includes(nextMode)) {
      return { ok: false, status: 400, code: 'invalid_mode', error: `Invalid permission mode "${nextMode}".` };
    }
    if (hasExplicitMode && nextMode !== config.mode) {
      const msg = `Permission mode is locked to "${config.mode}" by --mode.`;
      broadcastRaw({ type: 'state', state: snapshot() });
      notice(msg);
      return { ok: false, status: 403, code: 'mode_locked', error: msg };
    }
    if (!trustWorkspace && ELEVATED_MODES.has(nextMode)) {
      const msg = `Start the web server with --trust-workspace to enable "${nextMode}" mode.`;
      broadcastRaw({ type: 'state', state: snapshot() });
      notice(msg);
      return { ok: false, status: 403, code: 'workspace_untrusted', error: msg };
    }
    config.mode = nextMode;
    saveState();
    broadcastRaw({ type: 'state', state: snapshot() });
    return { ok: true };
  }

  function applyEmbeddingsPatch(values, patchOpts) {
    if (!isPlainObject(values)) return { changed: false, invalid: [] };
    const deferBroadcast = Boolean(patchOpts && patchOpts.deferBroadcast);
    const cur = normalizeEmbeddingsConfig(config.embeddings);
    const next = Object.assign({}, cur);
    let changed = false;
    const invalid = [];
    if ('embeddings.source' in values || 'source' in values) {
      const raw = 'embeddings.source' in values ? values['embeddings.source'] : values.source;
      const v = semanticApi.normalizeEmbeddingSource(raw);
      if (v !== next.source) { next.source = v; changed = true; }
    }
    if ('embeddings.kiloDb' in values || 'kiloDb' in values) {
      const raw = String('embeddings.kiloDb' in values ? values['embeddings.kiloDb'] : values.kiloDb || '').trim();
      if (raw && !semanticApi.isValidKiloDbName(raw)) {
        invalid.push('kiloDb');
      } else if (raw !== next.kiloDb) {
        next.kiloDb = raw;
        changed = true;
      }
    }
    if ('embeddings.autoHint' in values || 'autoHint' in values) {
      const raw = 'embeddings.autoHint' in values ? values['embeddings.autoHint'] : values.autoHint;
      const v = semanticApi.normalizeAutoHint(raw);
      if (v !== next.autoHint) { next.autoHint = v; changed = true; }
    }
    if ('embeddings.searchLimit' in values || 'searchLimit' in values) {
      const raw = 'embeddings.searchLimit' in values ? values['embeddings.searchLimit'] : values.searchLimit;
      const v = semanticApi.clampLimit(raw);
      if (v !== next.searchLimit) { next.searchLimit = v; changed = true; }
    }
    if ('embeddings.searchMinScore' in values || 'searchMinScore' in values) {
      const raw = 'embeddings.searchMinScore' in values ? values['embeddings.searchMinScore'] : values.searchMinScore;
      const v = semanticApi.clampMinScore(raw);
      if (v !== next.searchMinScore) { next.searchMinScore = v; changed = true; }
    }
    if (changed) {
      config.embeddings = next;
      if (!deferBroadcast) {
        saveState();
        broadcastRaw({ type: 'state', state: snapshot() });
        refreshCodeHint({ fresh: true }).catch(() => {});
      }
    } else if (invalid.length && !deferBroadcast) {
      broadcastRaw({ type: 'state', state: snapshot() });
      notice(`Ignored invalid embeddings setting: ${invalid.join(', ')}.`);
    }
    return { changed, invalid };
  }

  async function runTurn(text, displayPrompt, turnOpts) {
    const prompt = String(text || '').trim();
    if (!prompt) return;
    const shownPrompt = displayPrompt != null ? String(displayPrompt) : prompt;
    const options = turnOpts && typeof turnOpts === 'object' ? turnOpts : {};
    if (running) {
      recordAndBroadcast({
        type: 'event',
        event: {
          kind: 'turn_error',
          message: 'A turn is already running. Wait for it to finish or stop it first.',
          retryPrompt: shownPrompt,
        },
      });
      return;
    }

    const turnId = ++activeTurnId;
    loadHistorySeq++;
    const turnEpoch = conversationEpoch;
    running = true;
    const effectiveModel = config.model || defaultModel || '';
    emit({ kind: 'turn_start', prompt: shownPrompt, model: effectiveModel || null, mode: config.mode, timestamp: new Date().toISOString() });
    broadcastRaw({ type: 'state', state: snapshot() });

    let cliPrompt = prompt;
    const usedCompactSeed = compactSeed;
    if (usedCompactSeed) {
      cliPrompt = `Context from earlier in this conversation (summary of prior turns, produced by grok):\n\n${usedCompactSeed}\n\n---\n\nContinue the conversation. The user's next message follows:\n\n${cliPrompt}`;
    }
    let injectedHint = false;
    if (trustWorkspace) {
      preSpawnTurnId = turnId;
      const isFirstTurn = !session.sessionId || hintSentForSessionId !== session.sessionId;
      const probeAc = new AbortController();
      preSpawnAbort = probeAc;
      try {
        const hint = await codeIndex.getTurnHint({ isFirstTurn, signal: probeAc.signal });
        if (hint) {
          cliPrompt = hint + cliPrompt;
          injectedHint = true;
        }
      } catch (err) {
        log.warn(`Code search hint check failed: ${(err && err.message) || String(err)}`);
      } finally {
        if (preSpawnAbort === probeAc) preSpawnAbort = null;
        if (preSpawnTurnId === turnId) preSpawnTurnId = 0;
      }
      if (turnId !== activeTurnId || conversationEpoch !== turnEpoch || !running || shuttingDown) {
        return;
      }
      if (injectedHint) {
        hintSentForSessionId = session.sessionId || '__pending__';
      }
    }

    const sid = session.sessionId && isSafeSessionId(session.sessionId) ? session.sessionId : null;
    const configuredEffort = config.reasoningEffort;
    const effortOverride = typeof options.effortOverride === 'string' ? options.effortOverride : '';
    const args = buildTurnArgs({
      mode: config.mode,
      streamPartial: config.streamPartial !== false,
      reasoningEffort: effortOverride && REASONING_EFFORTS.includes(effortOverride) ? effortOverride : configuredEffort,
      model: effectiveModel,
      sessionId: sid,
      extraArgs: cliExtraArgs,
    });
    const attemptedBin = grokPath();
    let turnContextTokens = 0;

    const handle = spawnTurnProcess({
      spawnFn,
      binary: attemptedBin,
      args,
      cwd: CWD,
      env: grokEnv(),
      stdinText: cliPrompt,
      sessionId: sid,
      detached: process.platform !== 'win32',
      logger: log,
      onSpawnError(err) {
        if (turnId !== activeTurnId) return;
        running = false;
        log.error(`Turn ${turnId} spawn threw: ${(err && err.code) || String(err)}`);
        emit({
          kind: 'turn_error',
          message: err && err.code === 'ENOENT'
            ? `grok executable not found at "${attemptedBin}". Ensure grok is installed on PATH.`
            : String(err),
        });
        emit({ kind: 'turn_end', cancelled: false, code: -1, signal: null });
        broadcastRaw({ type: 'state', state: snapshot() });
        void notifyTurnOutcome('Grok Build — Error', 'Failed to start grok CLI.');
      },
      onBufferOverflow() {
        notice('Warning: CLI emitted an oversized stream line (>8 MB) that was discarded.');
      },
      onEvent(ui) {
        if (turnId !== activeTurnId) return;
        if (ui.kind === 'system') {
          if (ui.sessionId && isSafeSessionId(ui.sessionId)) {
            session.sessionId = ui.sessionId;
            if (hintSentForSessionId === '__pending__') hintSentForSessionId = ui.sessionId;
            saveState();
          }
          if (ui.auth) auth = 'signed-in';
          emit(ui);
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
            session.sessionId = ui.sessionId;
            if (hintSentForSessionId === '__pending__') hintSentForSessionId = ui.sessionId;
            saveState();
          }
          if (typeof ui.contextWindow === 'number' && ui.contextWindow > 0) lastContextWindow = ui.contextWindow;
          if (!turnContextTokens && ui.usage) {
            const fallbackTok = extractContextTokens(ui.usage);
            if (fallbackTok > 0) {
              turnContextTokens = fallbackTok;
            }
          }
          emit({
            ...ui,
            lastContextTokens: turnContextTokens || undefined,
            contextWindow: ui.contextWindow || lastContextWindow || undefined,
            timestamp: new Date().toISOString(),
          });
          sessionStats = computeSessionStats(session.transcript, session.sessionId, {
            fallbackContextWindow: lastContextWindow,
          });
          return;
        }
        emit(ui);
      },
      onSettle(summary) {
        if (turnId !== activeTurnId) return;
        activeTurn = null;
        running = false;

        if (summary.spawnError) {
          log.error(`Turn ${turnId} process error (${summary.spawnError.code || 'error'}, ${summary.durationMs}ms)`);
          emit({
            kind: 'turn_error',
            message: summary.spawnError.code === 'ENOENT'
              ? `grok executable not found at "${attemptedBin}". Ensure grok is installed on PATH.`
              : String(summary.spawnError),
          });
          emit({ kind: 'turn_end', cancelled: false, code: -1, signal: null });
          broadcastRaw({ type: 'state', state: snapshot() });
          void notifyTurnOutcome('Grok Build — Error', 'Grok CLI encountered a spawn error.');
          return;
        }

        if (summary.signedOut) {
          auth = 'signed-out';
        } else if (summary.succeeded) {
          auth = 'signed-in';
          if (usedCompactSeed && compactSeed === usedCompactSeed) compactSeed = null;
        }

        if (summary.badResume) {
          session.sessionId = null;
          hintSentForSessionId = null;
          if (sessionStats) {
            sessionStats = {
              ...sessionStats,
              sessionId: null,
              lastContextTokens: 0,
              contextUsedPercent: null,
            };
          }
        }

        if (summary.failed) {
          let detail = summary.stderrTail;
          if (summary.badResume) {
            detail += '\n\n(Stale session ID cleared — click Retry to continue in a fresh session.)';
          }
          emit({
            kind: 'turn_error',
            message: detail || formatExitMessage(summary.code, summary.signal),
            action: summary.signedOut ? 'signIn' : null,
          });
        }
        emit({ kind: 'turn_end', cancelled: summary.cancelled, code: summary.code, signal: summary.signal });
        saveState();
        broadcastRaw({ type: 'state', state: snapshot() });

        log.info(`Turn ${turnId} settled (succeeded=${summary.succeeded}, cancelled=${summary.cancelled}, code=${summary.code}, durationMs=${summary.durationMs})`);

        if (summary.failed || summary.turnResultFailed) {
          void notifyTurnOutcome('Grok Build — Turn Failed', (summary.stderrTail || summary.turnResultErrorText || 'Turn failed').slice(0, 180));
        } else if (!summary.cancelled) {
          const preview = summarizeTranscriptForPreview(session.transcript.slice(-10)) || 'Response finished.';
          void notifyTurnOutcome('Grok Build — Ready', preview.slice(0, 180));
        }

        if (summary.succeeded) {
          const finalSid = session.sessionId || sid;
          const targetConvId = activeConversationId;
          const transcriptSnap = session.transcript.map((e) => ({ ...e }));
          (async () => {
            if (conversationEpoch === turnEpoch) {
              await saveCurrentConversationToHistory(finalSid, transcriptSnap, {
                expectedEpoch: turnEpoch,
                targetConvId,
              });
            }
            if (sessionStats && !sessionStats.contextWindow) {
              await ensureContextWindowForStats();
              broadcastRaw({ type: 'state', state: snapshot() });
            }
          })().catch((err) => log.warn(`Post-turn hook failed: ${(err && err.message) || String(err)}`));
        }
      },
    });

    if (!handle) return;
    activeTurn = handle;
    log.info(`Spawning turn ${turnId} (pid=${handle.pid || 'n/a'}, model=${effectiveModel || 'default'}, mode=${config.mode}, extraArgsCount=${cliExtraArgs.length}, resumed=${Boolean(sid)})`);
  }

  function handleLocalSlash(text, returnClientAction) {
    if (typeof text !== 'string' || !text.startsWith('/')) return { handled: false };
    const { cmd, rest, arg1 } = splitSlashInput(text);
    if (!cmd) return { handled: false };
    const entry = lookupSlashCommand(cmd, slashRegistry);
    if (!entry) return { handled: false };

    switch (entry.handler) {
      case 'handleNew':
        handleMessage({ type: 'newChat' });
        return { handled: true };
      case 'handleModel':
        if (arg1) {
          if (!isSafeCliValue(arg1)) {
            notice(`Invalid model ID: "${arg1}"`);
            return { handled: true };
          }
          config.model = arg1;
          lastContextWindow = null;
          if (sessionStats) { sessionStats.detectedContextWindow = null; sessionStats.contextWindow = null; sessionStats.contextUsedPercent = null; }
          saveState();
          broadcastRaw({ type: 'state', state: snapshot() });
          ensureContextWindowForStats().then(() => broadcastRaw({ type: 'state', state: snapshot() })).catch(() => {});
          notice(`Model set to ${arg1}.`);
        } else {
          notice(`Current model: ${config.model || defaultModel || 'CLI default'}. Available: ${models.join(', ') || 'unknown'}`);
        }
        return { handled: true };
      case 'handleAlwaysApprove': {
        const res = trySetMode('bypassPermissions');
        if (!res.ok) return { handled: true, httpError: res };
        notice('Always approve enabled (bypassPermissions).');
        return { handled: true };
      }
      case 'handleAutoReview': {
        const res = trySetMode('auto');
        if (!res.ok) return { handled: true, httpError: res };
        notice('Auto-review enabled.');
        return { handled: true };
      }
      case 'handleEffort': {
        const wanted = arg1.toLowerCase();
        if (!REASONING_EFFORTS.includes(wanted)) {
          notice(`Usage: /effort <low|medium|high|xhigh> or /effort (clears). Current: ${config.reasoningEffort || 'CLI default'}.`);
          return { handled: true };
        }
        config.reasoningEffort = wanted;
        saveState();
        broadcastRaw({ type: 'state', state: snapshot() });
        notice(wanted ? `Reasoning effort set to ${wanted}.` : 'Reasoning effort cleared (CLI default).');
        return { handled: true };
      }
      case 'handleTimestamps': {
        const wanted = arg1.toLowerCase();
        if (!TIMESTAMP_MODES.includes(wanted)) {
          notice(`Usage: /timestamps <off|minimal|on>. Current: ${config.timestamps || 'off'}.`);
          return { handled: true };
        }
        config.timestamps = wanted;
        saveState();
        broadcastRaw({ type: 'state', state: snapshot() });
        notice(`Timestamps set to ${wanted}.`);
        return { handled: true };
      }
      case 'handleContextWindow':
        if (sessionStats && sessionStats.contextWindow) {
          const pct = sessionStats.contextUsedPercent != null ? sessionStats.contextUsedPercent.toFixed(1) : '?';
          notice(`Context window: ~${(sessionStats.lastContextTokens || 0).toLocaleString()} / ${sessionStats.contextWindow.toLocaleString()} tokens (${pct}% used)`);
        } else {
          notice('Context window info not available yet. Send a message first.');
        }
        return { handled: true };
      case 'handleUsage': {
        const sid = arg1 || session.sessionId;
        if (!sid) {
          notice('No session ID available. Start a conversation first.');
          return { handled: true };
        }
        if (!isSafeSessionId(sid)) {
          notice(`Invalid session ID: ${sid}`);
          return { handled: true };
        }
        const usageEpoch = conversationEpoch;
        runCliCommand(spawnFn, grokPath(), ['usage', sid], {
          cwd: CWD,
          env: grokEnv(),
          timeoutMs: 15000,
          activeSet: activeHelperProcs,
        }).then((res) => {
          if (conversationEpoch !== usageEpoch) return;
          if (!res.ok) {
            notice(`Could not load usage for ${sid.slice(0, 8)}: ${(res.err || formatExitMessage(res.code, res.signal)).trim()}`);
            return;
          }
          try {
            const data = JSON.parse((res.out || '').trim());
            const s = (data && data.session) || {};
            const inp = typeof s.inputTokens === 'number' ? s.inputTokens : 0;
            const out = typeof s.outputTokens === 'number' ? s.outputTokens : 0;
            const cost = typeof s.costUsdTicks === 'number' ? s.costUsdTicks / 1e10 : 0;
            notice(`Usage for ${sid.slice(0, 8)}: ${inp.toLocaleString()} in / ${out.toLocaleString()} out, $${cost.toFixed(4)}`);
          } catch (_) {
            notice(`Could not parse usage JSON for ${sid.slice(0, 8)}.`);
          }
        }).catch(() => {});
        return { handled: true };
      }
      case 'handleMultiline':
        notice('Multiline: Shift+Enter for newline, Enter to send.');
        return { handled: true };
      case 'handleLogin':
        notice('Run `grok login --device-auth` in a terminal, then continue here.');
        return { handled: true };
      case 'handleLogout':
        notice('Signing out via `grok logout`…');
        runCliCommand(spawnFn, grokPath(), ['logout'], {
          cwd: CWD,
          env: grokEnv(),
          timeoutMs: 20000,
          activeSet: activeHelperProcs,
        }).then((res) => {
          if (res.ok) {
            auth = 'signed-out';
            models = [];
            broadcastRaw({ type: 'state', state: snapshot() });
            notice('Signed out (credentials cleared). Run `grok login --device-auth` in a terminal to sign back in.');
          } else {
            notice(`grok logout failed: ${(res.err || formatExitMessage(res.code, res.signal)).trim()}`);
          }
        }).catch(() => {});
        return { handled: true };
      case 'handleSettings': {
        const action = { type: 'openWebPreferences' };
        if (returnClientAction) return { handled: true, clientActionPromise: Promise.resolve(action) };
        broadcastRaw(action);
        return { handled: true };
      }
      case 'handlePrivacy':
        notice('Privacy: Grok Build uses your grok.com CLI credentials (~/.grok/auth.json) and persists per-cwd web state in ~/.grok/web-state/<hash>.json (mode 600).');
        return { handled: true };
      case 'handleHistory':
        syncTrustedDiskHistory().then(() => {
          broadcastRaw({ type: 'showHistory' });
          broadcastRaw({ type: 'history', entries: sortedConversations() });
        }).catch(() => {});
        return { handled: true };
      case 'handleCompact':
        runCompact().catch((err) => log.warn(`/compact failed: ${(err && err.message) || String(err)}`));
        return { handled: true };
      case 'handleExport': {
        const exportPromise = buildExportPayload('current').then((payload) => {
          if (!payload || payload.empty) {
            notice('Nothing to export yet.');
            return null;
          }
          const action = {
            type: 'downloadMarkdown',
            id: 'current',
            filename: payload.filename,
            url: '/api/export/current',
            content: payload.content,
          };
          if (returnClientAction) return action;
          broadcastRaw(action);
          return null;
        }).catch((err) => {
          log.warn(`/export failed: ${(err && err.message) || String(err)}`);
          return null;
        });
        return { handled: true, clientActionPromise: returnClientAction ? exportPromise : null };
      }
      case 'handleMcp':
        publishMcpList({ emitNotice: true });
        return { handled: true };
      case 'handleSearch': {
        codeIndex.search(rest, { inline: false }).catch((err) => {
          log.warn(`Code search failed: ${(err && err.message) || String(err)}`);
          notice('Search failed.');
        });
        return { handled: true };
      }
      case 'handlePlan':
      case 'handleDeepPlanning':
      case 'handleReview':
      case 'handleReviewTeam':
      case 'handleBoost': {
        const kind = entry.steerKind;
        const task = rest;
        const prompt = kind ? buildSteerPrompt(kind, task) : '';
        if (prompt) {
          const override = steerEffortOverride(config.reasoningEffort);
          return {
            handled: true,
            workPromise: runTurn(prompt, `/${kind}${task ? ` ${task}` : ''}`, override ? { effortOverride: override } : undefined),
          };
        }
        return { handled: true };
      }
      case 'handleSkillsList':
        refreshSkills().then(() => {
          broadcastRaw({ type: 'state', state: snapshot() });
          if (!discoveredSkills.length) {
            const wsNote = trustWorkspace
              ? '~/.grok/skills/ or .grok/skills/'
              : '~/.grok/skills/ (pass --trust-workspace to also load repo .grok/skills/)';
            notice(`No user-invocable skills found. Add SKILL.md files with \`user-invocable: true\` under ${wsNote}.`);
            return;
          }
          const list = discoveredSkills.map((sk) => `/${sk.name}${sk.argumentHint ? ' ' + sk.argumentHint : ''}`).join(', ');
          notice(`Skills: ${list}`);
        }).catch(() => {});
        return { handled: true };
      case 'handleSkillInvoke': {
        const skill = entry.__skill;
        if (!skill) return { handled: true };
        const userArgs = rest;
        const expanded = `${skill.body}\n\n---\nUser request: ${userArgs || '(no arguments given)'}`;
        return {
          handled: true,
          workPromise: runTurn(expanded, `${cmd}${userArgs ? ' ' + userArgs : ''}`),
        };
      }
      default:
        notice(`${entry.command} is not supported in this web GUI.`);
        return { handled: true };
    }
  }

  function applyWebPreferences(values) {
    if (!isPlainObject(values)) return { ok: true };
    if ('mode' in values && typeof values.mode === 'string' && values.mode !== config.mode) {
      const mRes = trySetMode(values.mode);
      if (!mRes.ok) return mRes;
    }
    let changed = false;
    let modelChanged = false;
    let maxHistoryChanged = false;
    const rejected = [];
    if ('model' in values && typeof values.model === 'string') {
      const m = values.model.trim();
      if (m && !isSafeCliValue(m)) {
        rejected.push('model');
      } else if (m !== config.model) {
        config.model = m;
        lastContextWindow = null;
        if (sessionStats) { sessionStats.detectedContextWindow = null; sessionStats.contextWindow = null; sessionStats.contextUsedPercent = null; }
        changed = true;
        modelChanged = true;
      }
    }
    if ('showThinking' in values) {
      const v = Boolean(values.showThinking);
      if (v !== config.showThinking) { config.showThinking = v; changed = true; }
    }
    if ('reasoningEffort' in values && typeof values.reasoningEffort === 'string') {
      const v = values.reasoningEffort.trim().toLowerCase();
      if (REASONING_EFFORTS.includes(v) && v !== config.reasoningEffort) { config.reasoningEffort = v; changed = true; }
    }
    if ('timestamps' in values && typeof values.timestamps === 'string') {
      const v = values.timestamps.trim().toLowerCase();
      if (TIMESTAMP_MODES.includes(v) && v !== config.timestamps) { config.timestamps = v; changed = true; }
    }
    if ('streamPartial' in values) {
      const v = Boolean(values.streamPartial);
      if (v !== config.streamPartial) { config.streamPartial = v; changed = true; }
    }
    if ('compactModel' in values && typeof values.compactModel === 'string') {
      const cm = values.compactModel.trim();
      if (cm && !isSafeCliValue(cm)) {
        rejected.push('compactModel');
      } else if (cm !== config.compactModel) {
        config.compactModel = cm;
        changed = true;
      }
    }
    if ('maxHistory' in values) {
      const n = Number(values.maxHistory);
      if (Number.isFinite(n)) {
        const clamped = Math.max(10, Math.min(1000, Math.floor(n)));
        if (clamped !== config.maxHistory) { config.maxHistory = clamped; changed = true; maxHistoryChanged = true; }
      }
    }
    const embRes = applyEmbeddingsPatch(values, { deferBroadcast: true });
    if (embRes.invalid.length) rejected.push(...embRes.invalid);
    if (changed || embRes.changed) {
      saveState();
      broadcastRaw({ type: 'state', state: snapshot() });
    }
    if (embRes.changed) {
      refreshCodeHint({ fresh: true }).catch(() => {});
    }
    if (modelChanged) {
      ensureContextWindowForStats().then(() => broadcastRaw({ type: 'state', state: snapshot() })).catch(() => {});
    }
    if (maxHistoryChanged) {
      enqueueHistoryOp(async () => {
        await trimHistory();
        saveState();
        broadcastRaw({ type: 'history', entries: sortedConversations() });
      }).catch(() => {});
    }
    if (rejected.length) {
      notice(changed || embRes.changed
        ? `Preferences saved (ignored invalid: ${rejected.join(', ')}).`
        : `Ignored invalid preference value: ${rejected.join(', ')}.`);
    } else if (changed || embRes.changed) {
      notice('Preferences saved.');
    }
    return { ok: true };
  }

  function handleMessage(msg, returnClientAction) {
    if (!msg || typeof msg !== 'object') return null;
    switch (msg.type) {
      case 'listMcp':
        publishMcpList();
        break;
      case 'codeStatus':
        refreshCodeHint({ fresh: Boolean(msg.fresh) });
        break;
      case 'codeRefresh':
        handleCodeRefresh({ forceLocal: Boolean(msg.forceLocal) });
        break;
      case 'codeCancel':
        codeIndex.cancel().catch(() => {});
        break;
      case 'codeClearLocal':
        codeIndex.clearLocal().catch(() => {});
        break;
      case 'codeSearch':
        codeIndex.search(msg.question, { inline: true }).catch(() => {});
        break;
      case 'codeStartProxy':
        codeIndex.startProxy().catch(() => {});
        break;
      case 'codeStopProxy':
        codeIndex.stopProxy().catch(() => {});
        break;
      case 'setEmbeddingsSettings':
        applyEmbeddingsPatch(msg.values);
        break;
      case 'updateWebPreferences': {
        const res = applyWebPreferences(msg.values);
        if (!res.ok) return { __httpError: res };
        return null;
      }
      case 'saveMcpSelection':
        saveMcpSelection(msg);
        break;
      case 'ready':
        // SSE /api/events already pushes initial state + transcript exclusively to
        // the newly connected client. Never broadcast transcript reset to other tabs.
        break;
      case 'send': {
        const slashRes = handleLocalSlash(msg.text, returnClientAction);
        if (slashRes.handled) {
          if (slashRes.httpError) return { __httpError: slashRes.httpError };
          if (slashRes.clientActionPromise) return slashRes.clientActionPromise;
          if (slashRes.workPromise) return slashRes.workPromise.then(() => null);
          return null;
        }
        return runTurn(msg.text).then(() => null);
      }
      case 'stop':
        stopChild(false);
        break;
      case 'newChat':
        conversationEpoch++;
        loadHistorySeq++;
        cancelActiveSummary();
        stopChild(true);
        session.sessionId = null;
        session.transcript = [];
        activeConversationId = null;
        hintSentForSessionId = null;
        sessionStats = null;
        lastContextWindow = null;
        compactSeed = null;
        saveState();
        recordAndBroadcast({ type: 'clear' });
        broadcastRaw({ type: 'state', state: snapshot() });
        break;
      case 'setModel': {
        const m = String(msg.model || '').trim();
        if (m && !isSafeCliValue(m)) break;
        config.model = m;
        lastContextWindow = null;
        if (sessionStats) { sessionStats.detectedContextWindow = null; sessionStats.contextWindow = null; sessionStats.contextUsedPercent = null; }
        saveState();
        broadcastRaw({ type: 'state', state: snapshot() });
        ensureContextWindowForStats().then(() => broadcastRaw({ type: 'state', state: snapshot() })).catch(() => {});
        break;
      }
      case 'setMode': {
        const mode = String(msg.mode || '');
        const res = trySetMode(mode);
        if (!res.ok) return { __httpError: res };
        break;
      }
      case 'listHistory':
        syncTrustedDiskHistory().then(() => {
          broadcastRaw({ type: 'history', entries: sortedConversations() });
        }).catch(() => {});
        break;
      case 'loadHistory':
        loadHistoryEntry(msg.id).catch((err) => log.warn(`loadHistory failed: ${(err && err.message) || String(err)}`));
        break;
      case 'deleteHistory':
        deleteHistoryEntry(msg.id).catch((err) => log.warn(`deleteHistory failed: ${(err && err.message) || String(err)}`));
        break;
      case 'clearAllHistory':
        clearAllHistory().catch((err) => log.warn(`clearAllHistory failed: ${(err && err.message) || String(err)}`));
        break;
      case 'togglePinHistory':
        togglePinHistory(msg.id).catch((err) => log.warn(`togglePinHistory failed: ${(err && err.message) || String(err)}`));
        break;
      case 'forkHistory':
        forkHistory(msg.id).catch((err) => log.warn(`forkHistory failed: ${(err && err.message) || String(err)}`));
        break;
      case 'exportHistory': {
        const targetId = msg.id || 'current';
        const exportPromise = buildExportPayload(targetId).then((payload) => {
          if (!payload || payload.empty) {
            notice('Nothing to export yet.');
            return null;
          }
          const action = {
            type: 'downloadMarkdown',
            id: targetId,
            filename: payload.filename,
            url: '/api/export/' + encodeURIComponent(targetId),
            content: payload.content,
          };
          if (returnClientAction) return action;
          broadcastRaw(action);
          return null;
        }).catch((err) => {
          log.warn(`exportHistory failed: ${(err && err.message) || String(err)}`);
          return null;
        });
        return returnClientAction ? exportPromise : null;
      }
      case 'openFile': {
        const raw = String(msg.path || '').trim();
        if (!raw) break;
        const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(CWD, raw);
        notice(`File path: ${resolved}`);
        break;
      }
      case 'signIn':
        notice('Run `grok login --device-auth` in a terminal, then click Refresh status or continue here.');
        break;
      case 'refreshAuth':
        refreshCliInfo().catch((err) => log.warn(`refreshAuth failed: ${(err && err.message) || String(err)}`));
        break;
      case 'openSettings':
      case 'openSettingsPanel': {
        const action = { type: 'openWebPreferences' };
        if (returnClientAction) return action;
        broadcastRaw(action);
        break;
      }
      case 'openExternal':
        break;
      default:
        break;
    }
  }

  // ---- HTTP Helpers: Auth, Rate Limit, JSON Body, Static Files ----
  function getClientIp(req) {
    const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
    if (trustProxy && isLoopbackRemoteAddress(remote)) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.trim()) {
        // Use the rightmost entry appended by the single trusted loopback reverse proxy
        // (e.g., Tailscale Serve / cloudflared) so clients cannot spoof the leftmost IP.
        const parts = fwd.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length) return parts[parts.length - 1];
      }
    }
    return remote;
  }

  function isReqHttps(req) {
    return isRequestHttps(req, trustProxy);
  }

  function isAuthRateLimited(ip) {
    const now = Date.now();
    const cutoff = now - AUTH_RATE_LIMIT_WINDOW_MS;
    const list = (authRateHits.get(ip) || []).filter((ts) => ts > cutoff);
    if (list.length === 0) authRateHits.delete(ip);
    else authRateHits.set(ip, list);
    if (list.length >= AUTH_RATE_LIMIT_MAX) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + AUTH_RATE_LIMIT_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const cutoff = now - AUTH_RATE_LIMIT_WINDOW_MS;
    if (authRateHits.size >= 1000) {
      for (const [k, hits] of authRateHits.entries()) {
        const active = hits.filter((ts) => ts > cutoff);
        if (active.length === 0) authRateHits.delete(k);
        else authRateHits.set(k, active);
      }
      while (authRateHits.size >= 1000) {
        const oldestKey = authRateHits.keys().next().value;
        authRateHits.delete(oldestKey);
      }
    }
    const list = (authRateHits.get(ip) || []).filter((ts) => ts > cutoff);
    list.push(now);
    authRateHits.set(ip, list);
  }

  function extractExplicitToken(req, url, allowQueryToken) {
    if (allowQueryToken) {
      const queryToken = url.searchParams.get('t') || '';
      if (queryToken) return queryToken;
    }
    const hdr = req.headers['x-grok-token'];
    if (typeof hdr === 'string' && hdr) return hdr;
    const authHdr = req.headers.authorization;
    if (typeof authHdr === 'string') {
      const m = authHdr.match(/^Bearer\s+(.+)$/i);
      if (m && m[1]) return m[1].trim();
    }
    return '';
  }

  function pruneExpiredSseTickets() {
    const now = Date.now();
    for (const [k, v] of Array.from(sseTickets.entries())) {
      if (!v || now > v.expiresAt) sseTickets.delete(k);
    }
  }

  function consumeSseTicket(ticket) {
    if (typeof ticket !== 'string' || !ticket) return null;
    pruneExpiredSseTickets();
    const rec = sseTickets.get(ticket);
    if (!rec) return null;
    sseTickets.delete(ticket);
    if (Date.now() > rec.expiresAt) return null;
    if (rec.sid) {
      const sess = sessions.get(rec.sid);
      if (!sess || (Date.now() - sess.createdAt) > sessionTtlMs) {
        if (sess) sessions.delete(rec.sid);
        return null;
      }
      return { ok: true, mode: 'ticket', session: sess };
    }
    return { ok: true, mode: 'ticket', session: null };
  }

  function authenticateRequest(req, url, allowQueryToken) {
    const explicit = extractExplicitToken(req, url, Boolean(allowQueryToken));
    if (explicit && tokensMatch(explicit, TOKEN)) {
      return { ok: true, mode: 'token', session: null };
    }
    if (allowQueryToken) {
      const ticket = url.searchParams.get('ticket') || '';
      if (ticket) {
        const ticketAuth = consumeSseTicket(ticket);
        if (ticketAuth) return ticketAuth;
      }
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.grok_sid) {
      const sess = sessions.get(cookies.grok_sid);
      if (sess && tokensMatch(cookies.grok_sid, sess.sid)) {
        if ((Date.now() - sess.createdAt) > sessionTtlMs) {
          sessions.delete(sess.sid);
          closeSseClientsForSid(sess.sid, 'session expired');
          return { ok: false, mode: null, session: null, expired: true };
        }
        return { ok: true, mode: 'cookie', session: sess };
      }
    }
    return { ok: false, mode: null, session: null };
  }

  function verifyCsrf(req, authInfo) {
    if (!authInfo || !authInfo.ok) return false;
    if (authInfo.mode === 'token') return true;
    if (authInfo.mode === 'cookie' && authInfo.session) {
      const provided = typeof req.headers['x-grok-csrf'] === 'string' ? req.headers['x-grok-csrf'] : '';
      return tokensMatch(provided, authInfo.session.csrf);
    }
    return false;
  }

  function sendJson(res, status, obj, extraHeaders) {
    if (status >= 400) {
      log.warn(`HTTP ${status}: ${(obj && obj.error) || 'error'}`);
    }
    res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headersBase, extraHeaders || {}));
    res.end(JSON.stringify(obj));
  }

  function sendText(res, status, text, headOnly, extraHeaders) {
    if (status >= 400) {
      log.warn(`HTTP ${status}: ${text}`);
    }
    res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headersBase, extraHeaders || {}));
    res.end(headOnly ? undefined : text);
  }

  function hasJsonContentType(req) {
    const essence = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    return essence === 'application/json';
  }

  function readJsonBody(req, res, maxBytes, onBody) {
    let body = '';
    let size = 0;
    let aborted = false;
    req.setEncoding('utf8');
    req.on('error', () => { aborted = true; });
    req.on('data', (d) => {
      if (aborted) return;
      size += Buffer.byteLength(d, 'utf8');
      if (size > maxBytes) {
        aborted = true;
        if (!res.headersSent) {
          res.writeHead(413, Object.assign({
            'Content-Type': 'application/json; charset=utf-8',
            Connection: 'close',
          }, headersBase));
          res.end('{"ok":false,"error":"payload too large"}', () => {
            try { req.socket && req.socket.destroy(); } catch (_) { /* ignore */ }
          });
        }
        req.resume();
        return;
      }
      body += d;
    });
    req.on('end', () => {
      if (aborted) return;
      let parsed;
      try {
        parsed = JSON.parse(body || '{}');
      } catch (err) {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
        return;
      }
      onBody(parsed);
    });
  }

  function serveFile(baseDir, file, res, headOnly, overrideHeaders) {
    fs.realpath(baseDir, (baseErr, realBase) => {
      if (baseErr) {
        sendText(res, 404, 'not found', headOnly);
        return;
      }
      fs.realpath(file, (realErr, realFile) => {
        if (realErr || (realFile !== realBase && !realFile.startsWith(realBase + path.sep))) {
          sendText(res, 404, 'not found', headOnly);
          return;
        }
        fs.readFile(realFile, (err, data) => {
          if (err) {
            sendText(res, 404, 'not found', headOnly);
            return;
          }
          res.writeHead(200, Object.assign({
            'Content-Type': MIME[path.extname(realFile)] || 'application/octet-stream',
            'Cache-Control': 'no-store',
          }, headersBase, overrideHeaders || {}));
          res.end(headOnly ? undefined : data);
        });
      });
    });
  }

  function parseAfterCursor(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const parts = raw.trim().split(':');
    if (parts.length !== 3) return null;
    const bootId = parts[0];
    const epoch = Number(parts[1]);
    const seq = Number(parts[2]);
    if (!bootId || !Number.isInteger(epoch) || !Number.isInteger(seq) || seq < 0) return null;
    return { bootId, epoch, seq };
  }

  // ---- HTTP Request Router ----
  const server = http.createServer((req, res) => {
    const activePort = (server.address() && server.address().port) || boundPort;
    if (!isAllowedHost(req.headers.host, allowedHosts)) {
      sendText(res, 403, 'forbidden host', req.method === 'HEAD');
      return;
    }

    let url;
    try { url = new URL(req.url, `http://127.0.0.1:${activePort || 80}`); }
    catch (_) {
      sendText(res, 400, 'bad request', req.method === 'HEAD');
      return;
    }
    const p = url.pathname;

    // 1. Unauthenticated health probe
    if (p === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headersBase));
      res.end(req.method === 'HEAD' ? undefined : '{"ok":true}');
      return;
    }

    // Enforce failed-attempt rate limit across ALL authenticated /api/* endpoints.
    const ip = p.startsWith('/api/') ? getClientIp(req) : '';
    if (p.startsWith('/api/')) {
      const rl = isAuthRateLimited(ip);
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: 'Too many authentication attempts. Try again later.' }, {
          'Retry-After': String(rl.retryAfterSec),
        });
        return;
      }
    }

    // 2. Authentication endpoints
    if (p === '/api/auth') {
      if (req.method !== 'POST') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden origin' });
        return;
      }
      if (!hasJsonContentType(req)) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
        return;
      }
      readJsonBody(req, res, 16 * 1024, (body) => {
        const candidate = (isPlainObject(body) && typeof body.token === 'string' && body.token)
          || extractExplicitToken(req, url, false);
        if (!tokensMatch(candidate, TOKEN)) {
          recordAuthFailure(ip);
          sendJson(res, 401, { ok: false, error: 'Invalid access token' });
          return;
        }
        pruneExpiredSessions();
        const sid = crypto.randomBytes(24).toString('hex');
        const csrf = crypto.randomBytes(24).toString('hex');
        sessions.set(sid, { sid, csrf, createdAt: Date.now() });
        while (sessions.size > maxSessions) {
          const oldest = sessions.keys().next().value;
          sessions.delete(oldest);
          closeSseClientsForSid(oldest, 'session evicted');
        }
        const secureAttr = isReqHttps(req) ? '; Secure' : '';
        const maxAgeSec = Math.max(1, Math.floor(sessionTtlMs / 1000));
        sendJson(res, 200, { ok: true, csrfToken: csrf }, {
          'Cache-Control': 'no-store',
          'Set-Cookie': [
            `grok_sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`,
            `grok_csrf=${csrf}; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`,
          ],
        });
      });
      return;
    }

    if (p === '/api/auth/logout') {
      if (req.method !== 'POST') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden origin' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        const suppliedCreds = Boolean(extractExplicitToken(req, url, false) || parseCookies(req.headers.cookie).grok_sid);
        if (suppliedCreds) recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' }, { 'Cache-Control': 'no-store' });
        return;
      }
      if (!verifyCsrf(req, info)) {
        sendJson(res, 403, { ok: false, error: 'invalid csrf token' });
        return;
      }
      let sidToRevoke = (info.session && info.session.sid) || '';
      if (!sidToRevoke) {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies.grok_sid) {
          const sess = sessions.get(cookies.grok_sid);
          if (sess && tokensMatch(cookies.grok_sid, sess.sid)) {
            sidToRevoke = sess.sid;
          }
        }
      }
      if (sidToRevoke) {
        sessions.delete(sidToRevoke);
        closeSseClientsForSid(sidToRevoke, 'logout');
      }
      const secureAttr = isReqHttps(req) ? '; Secure' : '';
      sendJson(res, 200, { ok: true }, {
        'Cache-Control': 'no-store',
        'Set-Cookie': [
          `grok_sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`,
          `grok_csrf=; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`,
        ],
      });
      return;
    }

    if (p === '/api/auth/session') {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden origin' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        const suppliedCreds = Boolean(extractExplicitToken(req, url, false) || parseCookies(req.headers.cookie).grok_sid);
        if (suppliedCreds) recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' }, { 'Cache-Control': 'no-store' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        mode: info.mode,
        ...(info.session ? { csrfToken: info.session.csrf } : {}),
      }, { 'Cache-Control': 'no-store' });
      return;
    }

    // 3. Authenticated status probe
    if (p === '/api/status') {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      sendJson(res, 200, { ok: true, busy: running, auth, seq: eventSeq, epoch: conversationEpoch }, { 'Cache-Control': 'no-store' });
      return;
    }

    // 4a. Short-lived single-use SSE ticket (preferred over ?t= query fallback)
    if (p === '/api/events/ticket') {
      if (req.method !== 'POST') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const rl = isAuthRateLimited(ip);
      if (rl.limited) {
        sendJson(res, 429, { ok: false, error: 'Too many authentication attempts. Try again later.' }, {
          'Retry-After': String(rl.retryAfterSec),
          'Cache-Control': 'no-store',
        });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (!verifyCsrf(req, info)) {
        sendJson(res, 403, { ok: false, error: 'invalid csrf token' });
        return;
      }
      pruneExpiredSseTickets();
      const ticket = crypto.randomBytes(24).toString('hex');
      sseTickets.set(ticket, {
        sid: info.session ? info.session.sid : '',
        mode: info.mode,
        expiresAt: Date.now() + SSE_TICKET_TTL_MS,
      });
      while (sseTickets.size > MAX_SSE_TICKETS) {
        const oldest = sseTickets.keys().next().value;
        sseTickets.delete(oldest);
      }
      sendJson(res, 200, { ok: true, ticket, expiresInSec: Math.floor(SSE_TICKET_TTL_MS / 1000) }, { 'Cache-Control': 'no-store' });
      return;
    }

    // 4. Authenticated SSE stream with immutable delta catch-up (?ticket= or legacy ?t= allowed ONLY here)
    if (p === '/api/events') {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendText(res, 403, 'forbidden');
        return;
      }
      const info = authenticateRequest(req, url, true);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendText(res, 403, 'forbidden');
        return;
      }
      res.writeHead(200, Object.assign({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      }, headersBase));
      res.write('retry: 1000\n\n');

      const cursorRaw = req.headers['last-event-id'] || url.searchParams.get('after') || '';
      const cursor = parseAfterCursor(String(cursorRaw));
      const curId = `${serverBootId}:${conversationEpoch}:${eventSeq}`;

      let sentDelta = false;
      if (cursor && cursor.bootId === serverBootId && cursor.epoch === conversationEpoch) {
        if (cursor.seq === eventSeq) {
          // Completely caught up — send empty delta, then state.
          res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'delta', events: [], busy: running })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'state', state: snapshot() })}\n\n`);
          sentDelta = true;
        } else if (cursor.seq < eventSeq && eventBuffer.length > 0 && eventBuffer[0].seq <= cursor.seq + 1) {
          const missed = eventBuffer.filter((e) => e.seq > cursor.seq && e.epoch === conversationEpoch);
          const hadClear = missed.some((e) => e.msg && e.msg.type === 'clear');
          if (!hadClear) {
            const coalesced = coalesceEventsAtReadTime(missed);
            // Send delta BEFORE state so missed turn_end/turn_error flags apply before busy:false,
            // while carrying authoritative `busy: running` so still-running tools stay active!
            res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'delta', events: coalesced, busy: running })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: 'state', state: snapshot() })}\n\n`);
            sentDelta = true;
          }
        }
      }

      if (!sentDelta) {
        res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'state', state: snapshot() })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'transcript', entries: session.transcript })}\n\n`);
      }

      clients.set(res, { sid: info.session ? info.session.sid : '' });
      const cachedCode = codeIndex.getLastStatus();
      if (cachedCode) {
        writeSseFrame(res, `data: ${JSON.stringify(cachedCode)}\n\n`);
      }
      if (!codeIndex.isProbed() || !cachedCode || !cachedCode.proxyUp) {
        refreshCodeHint({ fresh: true });
      }
      const cleanupClient = () => clients.delete(res);
      req.on('close', cleanupClient);
      res.on('close', cleanupClient);
      res.on('error', cleanupClient);
      return;
    }

    // 5. Authenticated POST /api/message (CSRF-protected under cookie auth)
    if (p === '/api/message') {
      if (req.method !== 'POST') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (!verifyCsrf(req, info)) {
        sendJson(res, 403, { ok: false, error: 'invalid csrf token' });
        return;
      }
      if (!hasJsonContentType(req)) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
        return;
      }
      readJsonBody(req, res, 1000000, (body) => {
        Promise.resolve().then(() => handleMessage(body, true)).then((result) => {
          if (result && result.__httpError) {
            sendJson(res, result.__httpError.status || 403, {
              ok: false,
              code: result.__httpError.code || 'forbidden',
              error: result.__httpError.error || 'forbidden',
            });
            return;
          }
          sendJson(res, 200, result ? { ok: true, clientAction: result } : { ok: true });
        }).catch((err) => {
          sendJson(res, 400, { ok: false, error: String(err) });
        });
      });
      return;
    }

    // 6. Authenticated Markdown export endpoint: GET /api/export/:id
    if (p.startsWith('/api/export/')) {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      let id;
      try {
        id = decodeURIComponent(p.slice('/api/export/'.length));
      } catch (_) {
        sendJson(res, 400, { ok: false, error: 'Invalid conversation id' });
        return;
      }
      if (id !== 'current' && !SAFE_ID_RE.test(id)) {
        sendJson(res, 400, { ok: false, error: 'Invalid conversation id' });
        return;
      }
      buildExportPayload(id).then((payload) => {
        if (!payload || payload.empty) {
          sendJson(res, 404, { ok: false, error: 'Conversation not found or empty' });
          return;
        }
        res.writeHead(200, Object.assign({
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${payload.filename}"`,
          'Cache-Control': 'no-store',
        }, headersBase));
        res.end(payload.content);
      }).catch((err) => {
        sendJson(res, 500, { ok: false, error: (err && err.message) || 'Export failed' });
      });
      return;
    }

    // 7. Web Push VAPID & Subscription endpoints
    if (p === '/api/push/vapid-public-key') {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        enabled: Boolean(webPush && vapidKeys && vapidKeys.publicKey),
        publicKey: (vapidKeys && vapidKeys.publicKey) || null,
        webhookConfigured: Boolean(notifyWebhook),
      }, { 'Cache-Control': 'no-store' });
      return;
    }

    if (p === '/api/push/subscribe') {
      if (req.method !== 'POST' && req.method !== 'DELETE') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedHosts, publicOrigins)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const info = authenticateRequest(req, url, false);
      if (!info.ok) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (!verifyCsrf(req, info)) {
        sendJson(res, 403, { ok: false, error: 'invalid csrf token' });
        return;
      }
      if (!hasJsonContentType(req)) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
        return;
      }
      readJsonBody(req, res, 32 * 1024, (body) => {
        if (req.method === 'POST') {
          if (!isValidPushSubscription(body)) {
            sendJson(res, 400, { ok: false, error: 'Invalid push subscription payload' });
            return;
          }
          const cleanSub = {
            endpoint: body.endpoint,
            keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
          };
          pushSubscriptions = pushSubscriptions.filter((s) => s.endpoint !== cleanSub.endpoint);
          pushSubscriptions.push(cleanSub);
          if (pushSubscriptions.length > 32) pushSubscriptions = pushSubscriptions.slice(-32);
          savePushSubscriptions().then(() => {
            sendJson(res, 200, { ok: true, count: pushSubscriptions.length });
          });
        } else {
          const endpoint = isPlainObject(body) && typeof body.endpoint === 'string' ? body.endpoint : '';
          if (!endpoint) {
            sendJson(res, 400, { ok: false, error: 'Missing endpoint' });
            return;
          }
          pushSubscriptions = pushSubscriptions.filter((s) => s.endpoint !== endpoint);
          savePushSubscriptions().then(() => {
            sendJson(res, 200, { ok: true, count: pushSubscriptions.length });
          });
        }
      });
      return;
    }

    // 8. Static files, PWA Manifest, Service Worker, and Icons
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, 'method not allowed');
      return;
    }
    const headOnly = req.method === 'HEAD';
    if (p === '/' || p === '/index.html') { serveFile(PUBLIC, path.join(PUBLIC, 'index.html'), res, headOnly); return; }
    if (p === '/manifest.json') {
      serveFile(PUBLIC, path.join(PUBLIC, 'manifest.json'), res, headOnly, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
      });
      return;
    }
    if (p === '/sw.js') {
      serveFile(PUBLIC, path.join(PUBLIC, 'sw.js'), res, headOnly, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Service-Worker-Allowed': '/',
        'Cache-Control': 'no-cache',
      });
      return;
    }
    if (p === '/apple-touch-icon.png') {
      serveFile(PUBLIC, path.join(PUBLIC, 'apple-touch-icon.png'), res, headOnly);
      return;
    }
    if (p === '/favicon.ico') {
      serveFile(PUBLIC, path.join(PUBLIC, 'icon-192.png'), res, headOnly);
      return;
    }
    if (p.startsWith('/public/')) {
      const file = safeJoin(PUBLIC, p.slice('/public'.length));
      if (file) { serveFile(PUBLIC, file, res, headOnly); return; }
    }
    if (p.startsWith('/media/')) {
      // Strictly confined to MEDIA directory (never ROOT!).
      const file = safeJoin(MEDIA, p.slice('/media'.length));
      if (file) { serveFile(MEDIA, file, res, headOnly); return; }
    }
    sendText(res, 404, 'not found', headOnly);
  });

  const pingInterval = setInterval(() => {
    pruneExpiredSessions();
    for (const res of Array.from(clients.keys())) {
      writeSseFrame(res, ': ping\n\n');
    }
  }, SSE_PING_MS);
  if (typeof pingInterval.unref === 'function') pingInterval.unref();

  let shutdownPromise = null;
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    mcpListSeq++;
    skillRefreshSeq++;
    sseTickets.clear();
    clearInterval(pingInterval);

    const procsToDrain = [];
    // Capture summary child process BEFORE cancelActiveSummary() nulls activeSummaryHandle!
    if (activeSummaryHandle && activeSummaryHandle.proc) procsToDrain.push(activeSummaryHandle.proc);
    if (activeTurn && activeTurn.proc) procsToDrain.push(activeTurn.proc);
    cancelActiveSummary();
    stopChild(true);
    const codeDisposePromise = Promise.resolve(codeIndex.dispose()).catch(() => {});
    for (const h of Array.from(activeHelperProcs)) {
      if (h && h.proc) procsToDrain.push(h.proc);
      terminateProcess(h.proc, { graceMs: 500, detached: h.detached });
    }
    activeHelperProcs.clear();
    flushStateSync();

    for (const res of Array.from(clients.keys())) {
      try { res.end(); } catch (_) { /* ignore */ }
    }
    clients.clear();

    const closePromise = closeHttpServerGracefully(server, 500);

    const drainProcs = Promise.all(procsToDrain.map((proc) => new Promise((resolve) => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null || typeof proc.once !== 'function') {
        resolve();
        return;
      }
      proc.once('exit', resolve);
      proc.once('close', resolve);
    })));

    const liveStopPromise = liveIpc ? liveIpc.stop().catch(() => {}) : Promise.resolve();
    let drainTimer = null;
    shutdownPromise = Promise.race([
      Promise.allSettled([closePromise, liveStopPromise, codeDisposePromise, drainProcs, historyQueue, saveQueue]),
      new Promise((resolve) => {
        drainTimer = setTimeout(resolve, 2600);
        if (drainTimer && typeof drainTimer.unref === 'function') drainTimer.unref();
      }),
    ]).finally(() => {
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      flushStateSync();
    });
    return shutdownPromise;
  }

  function start(port, maxRetries) {
    const startPort = typeof port === 'number' ? port : 8765;
    const retries = typeof maxRetries === 'number' ? maxRetries : 10;
    return new Promise((resolve, reject) => {
      function tryListen(p, remaining) {
        const onError = (err) => {
          server.removeListener('error', onError);
          if (err && err.code === 'EADDRINUSE' && remaining > 0) {
            tryListen(p + 1, remaining - 1);
          } else {
            reject(err);
          }
        };
        server.once('error', onError);
        server.listen(p, BIND, () => {
          server.removeListener('error', onError);
          server.on('error', (err) => {
            log.warn(`Web HTTP server error: ${(err && err.message) || String(err)}`);
          });
          boundPort = server.address().port;
          refreshCodeHint();
          if (!liveIpc) {
            resolve(boundPort);
            return;
          }
          const ipcInstance = liveIpc;
          ipcInstance.start()
            .then(() => resolve(boundPort))
            .catch((err) => {
              log.warn(`Live IPC server failed to start: ${(err && err.message) || String(err)}`);
              if (liveIpc === ipcInstance) liveIpc = null;
              resolve(boundPort);
            });
        });
      }
      tryListen(startPort, retries);
    });
  }

  loadState();
  initPushState();

  return {
    server,
    token: TOKEN,
    bootId: serverBootId,
    start,
    shutdown,
    refreshCliInfo,
    refreshSkills,
    handleMessage,
    snapshot,
    flushStateSync,
    notifyTurnOutcome,
    getStateFile: () => STATE_FILE,
    getPushSubscriptions: () => pushSubscriptions.slice(),
    getEventSeq: () => eventSeq,
    getLiveIpc: () => liveIpc,
  };
}

if (require.main === module) {
  let cliOpts;
  try {
    cliOpts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${(err && err.message) || String(err)}`);
    console.error('');
    console.error(formatUsage());
    process.exit(1);
  }
  if (cliOpts.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const HOME = os.homedir();
  const urlFile = path.join(HOME, '.grok', 'gui-web-url');
  const app = createWebServer({
    cwd: cliOpts.cwd,
    port: cliOpts.port,
    bind: cliOpts.bind,
    token: cliOpts.token || undefined,
    mode: cliOpts.mode,
    hasExplicitMode: cliOpts.hasExplicitMode,
    allowedHosts: cliOpts.allowedHosts,
    publicOrigins: cliOpts.publicOrigins,
    allowSimpleBrowser: cliOpts.allowSimpleBrowser,
    trustWorkspace: cliOpts.trustWorkspace,
    trustProxy: cliOpts.trustProxy,
    compactModel: cliOpts.compactModel,
    maxHistory: cliOpts.maxHistory,
    streamPartial: cliOpts.streamPartial,
    extraArgs: cliOpts.extraArgs,
    notifyWebhook: cliOpts.notifyWebhook,
    homeDir: HOME,
  });

  app.start(cliOpts.port, 10).then((actualPort) => {
    const displayHost = cliOpts.bind === '::1' ? '[::1]' : cliOpts.bind;
    const baseUrl = `http://${displayHost}:${actualPort}/`;
    const url = cliOpts.hasExplicitToken ? baseUrl : `${baseUrl}#t=${app.token}`;
    console.log('Grok Build web GUI');
    console.log('  cwd:  ' + cliOpts.cwd);
    console.log('  bind: ' + cliOpts.bind + ':' + actualPort);
    if (!cliOpts.hasExplicitToken) {
      console.log('  open: ' + url);
    }
    try {
      writeFileAtomicSync(urlFile, url + '\n', 0o600);
    } catch (_) { /* ignore */ }
    app.refreshCliInfo().catch(() => {});
  }).catch((err) => {
    console.error('Failed to listen:', err && err.message);
    process.exit(1);
  });

  let exiting = false;
  const onSignal = () => {
    if (exiting) return;
    exiting = true;
    try { fs.unlinkSync(urlFile); } catch (_) { /* ignore */ }
    app.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

module.exports = {
  createWebServer,
  parseCliArgs,
  formatUsage,
  buildSecurityHeaders,
  SECURITY_HEADERS,
  safeJoin,
  tokensMatch,
  redactSecrets,
  isAllowedHost,
  isAllowedOrigin,
  isRequestHttps,
  isValidPushSubscription,
  defaultStatePathForCwd,
  coalesceEventsAtReadTime,
};
