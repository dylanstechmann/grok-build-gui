'use strict';

/**
 * Authenticated, loopback-only live session discovery & control IPC server
 * (`~/.grok/gui-live/<cwd-sha256-16>-<pid>.json`) shared by `extension.js`
 * (trusted workspaces) and `web/server.js` (`--trust-workspace`).
 * Zero VS Code or external npm dependencies.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const MAX_EVENT_BUFFER = 2000;
const SSE_PING_MS = 15000;
const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 1000000;

const HEADLESS_UI_ONLY_COMMANDS = new Map([
  ['/settings', 'Open Settings directly in VS Code or pass flags to web/server.js.'],
  ['/config', 'Open Settings directly in VS Code or pass flags to web/server.js.'],
  ['/preferences', 'Open Settings directly in VS Code or pass flags to web/server.js.'],
  ['/prefs', 'Open Settings directly in VS Code or pass flags to web/server.js.'],
  ['/login', 'Run `grok login --device-auth` in a terminal to sign in.'],
  ['/history', 'Read conversation history via the hub or workspace `.grok-build-history/`.'],
  ['/export', 'Export conversations from the VS Code or Web UI.'],
  ['/md', 'Export conversations from the VS Code or Web UI.'],
]);

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const h = hostHeader.trim().toLowerCase();
  const m = h.match(/^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/);
  if (!m) return false;
  if (m[2]) {
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function isLoopbackOriginHeader(originHeader) {
  if (!originHeader) return true; // non-browser / CLI / same-origin requests may omit Origin
  try {
    const u = new URL(String(originHeader));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = String(u.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch (_) {
    return false;
  }
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== 'ESRCH');
  }
}

function computeDiscoveryFileName(cwd, pid) {
  const cwdHash = crypto.createHash('sha256').update(path.resolve(String(cwd || '.'))).digest('hex').slice(0, 16);
  return `${cwdHash}-${pid}.json`;
}

function ensureSafeDirSync(dirPath) {
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    st = fs.lstatSync(dirPath);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory live IPC directory: ${dirPath}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Refusing live IPC directory owned by uid ${st.uid}: ${dirPath}`);
  }
  try { fs.chmodSync(dirPath, 0o700); } catch (_) { /* ignore */ }
  return fs.realpathSync(dirPath);
}

function writeDiscoveryFileAtomicSync(filePath, content) {
  const dir = path.dirname(filePath);
  const safeDir = ensureSafeDirSync(dir);
  const target = path.join(safeDir, path.basename(filePath));
  try {
    const existing = fs.lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite symlinked or non-regular discovery file: ${target}`);
    }
    if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
      throw new Error(`Refusing to overwrite discovery file owned by uid ${existing.uid}: ${target}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const tmp = path.join(safeDir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) { /* ignore */ }
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
  return target;
}

function pruneDeadDiscoveryFiles(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || !ent.name.endsWith('.json')) continue;
    if (ent.isSymbolicLink() || !ent.isFile()) continue;
    const full = path.join(dirPath, ent.name);
    let st;
    try { st = fs.lstatSync(full); } catch (_) { continue; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      const pid = parsed && parsed.pid;
      if (!isPidAlive(pid)) {
        fs.unlinkSync(full);
      }
    } catch (_) {
      // Corrupt or unreadable discovery file from a dead/aborted run -> prune if old or invalid JSON.
      try { fs.unlinkSync(full); } catch (__) { /* ignore */ }
    }
  }
}

function unlinkOwnedDiscoveryFile(filePath, expectedPid, expectedToken) {
  if (!filePath) return false;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.pid !== expectedPid) return false;
    if (expectedToken && parsed.token !== expectedToken) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

function createLiveIpcServer(options) {
  const opts = options || {};
  const mode = opts.mode === 'web' ? 'web' : 'vscode';
  const getHomeDir = () => (typeof opts.homeDir === 'function' ? opts.homeDir() : (opts.homeDir || os.homedir()));
  const getCwd = () => path.resolve(typeof opts.cwd === 'function' ? opts.cwd() : (opts.cwd || process.cwd()));
  const isTrusted = () => (typeof opts.isTrusted === 'function' ? Boolean(opts.isTrusted()) : opts.trusted !== false);
  const getState = typeof opts.getState === 'function' ? opts.getState : () => ({});
  const onSend = typeof opts.onSend === 'function' ? opts.onSend : async () => {};
  const onStop = typeof opts.onStop === 'function' ? opts.onStop : async () => {};
  const onNew = typeof opts.onNew === 'function' ? opts.onNew : async () => {};
  const log = opts.logger || null;

  const token = (typeof opts.token === 'string' && opts.token.length >= 16)
    ? opts.token
    : crypto.randomBytes(32).toString('hex');
  const bootId = crypto.randomBytes(8).toString('hex');

  let server = null;
  let boundPort = 0;
  let discoveryFilePath = null;
  let pingInterval = null;
  let started = false;
  let stopped = false;
  let startPromise = null;
  let eventSeq = 0;
  const eventBuffer = [];
  const sseClients = new Set();

  function logWarn(msg) {
    if (log && typeof log.warn === 'function') {
      try { log.warn(msg); } catch (_) { /* ignore */ }
    }
  }

  function sendJson(res, status, obj) {
    res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, BASE_HEADERS));
    res.end(JSON.stringify(obj));
  }

  function extractToken(req) {
    const authHdr = req.headers.authorization;
    if (typeof authHdr === 'string') {
      const m = authHdr.match(/^Bearer\s+(.+)$/i);
      if (m && m[1]) return m[1].trim();
    }
    const xTok = req.headers['x-grok-token'];
    if (typeof xTok === 'string' && xTok.trim()) return xTok.trim();
    return '';
  }

  function writeSseFrame(res, frame) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      return;
    }
    if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
      sseClients.delete(res);
      try { res.end(); } catch (_) { /* ignore */ }
      return;
    }
    try {
      res.write(frame);
    } catch (_) {
      sseClients.delete(res);
    }
  }

  function currentSnapshot() {
    const raw = getState() || {};
    const st = raw.state && typeof raw.state === 'object' ? raw.state : {};
    const tail = Array.isArray(raw.transcriptTail)
      ? raw.transcriptTail.slice(-200)
      : (Array.isArray(raw.transcript) ? raw.transcript.slice(-200) : []);
    const epoch = typeof st.conversationEpoch === 'number'
      ? st.conversationEpoch
      : (typeof raw.epoch === 'number' ? raw.epoch : 0);
    return {
      mode,
      cwd: raw.cwd ? path.resolve(raw.cwd) : getCwd(),
      busy: Boolean(raw.busy !== undefined ? raw.busy : (st.busy || st.summarizing)),
      trusted: raw.trusted !== undefined ? Boolean(raw.trusted) : isTrusted(),
      epoch,
      state: st,
      transcriptTail: tail,
    };
  }

  function publish(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type !== 'state' && msg.type !== 'event' && msg.type !== 'transcript' && msg.type !== 'clear') {
      return;
    }
    const snap = currentSnapshot();
    const seq = ++eventSeq;
    const idStr = `${bootId}:${snap.epoch}:${seq}`;
    const entry = Object.freeze({ seq, epoch: snap.epoch, id: idStr, msg });
    eventBuffer.push(entry);
    if (eventBuffer.length > MAX_EVENT_BUFFER) eventBuffer.shift();
    if (!sseClients.size) return;
    const frame = `id: ${idStr}\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const res of Array.from(sseClients)) {
      writeSseFrame(res, frame);
    }
  }

  function parseAfterCursor(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const s = raw.trim();
    if (/^\d+$/.test(s)) {
      return { bootId, epoch: null, seq: Number(s), numericOnly: true };
    }
    const parts = s.split(':');
    if (parts.length !== 3) return null;
    const bId = parts[0];
    const ep = Number(parts[1]);
    const seq = Number(parts[2]);
    if (!bId || !Number.isInteger(ep) || !Number.isInteger(seq) || seq < 0) return null;
    return { bootId: bId, epoch: ep, seq, numericOnly: false };
  }

  function readJsonBody(req, res, onBody) {
    const essence = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (essence !== 'application/json') {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    let body = '';
    let size = 0;
    let aborted = false;
    req.setEncoding('utf8');
    req.on('error', () => { aborted = true; });
    req.on('data', (chunk) => {
      if (aborted) return;
      size += Buffer.byteLength(chunk, 'utf8');
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        if (!res.headersSent) {
          res.writeHead(413, Object.assign({
            'Content-Type': 'application/json; charset=utf-8',
            Connection: 'close',
          }, BASE_HEADERS));
          res.end('{"ok":false,"error":"payload too large"}', () => {
            try { req.socket && req.socket.destroy(); } catch (_) { /* ignore */ }
          });
        }
        req.resume();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (aborted) return;
      let parsed;
      try {
        parsed = JSON.parse(body || '{}');
      } catch (_) {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
        return;
      }
      onBody(parsed);
    });
  }

  function handleRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host' });
      return;
    }
    if (!isLoopbackOriginHeader(req.headers.origin)) {
      sendJson(res, 403, { ok: false, error: 'forbidden origin' });
      return;
    }
    const provided = extractToken(req);
    if (!tokensMatch(provided, token)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    let url;
    try {
      url = new URL(req.url, `http://127.0.0.1:${boundPort || 80}`);
    } catch (_) {
      sendJson(res, 400, { ok: false, error: 'bad request' });
      return;
    }
    const p = url.pathname;

    if (p === '/api/live/state') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      const snap = currentSnapshot();
      sendJson(res, 200, {
        ok: true,
        mode: snap.mode,
        cwd: snap.cwd,
        busy: snap.busy,
        state: snap.state,
        transcriptTail: snap.transcriptTail,
      });
      return;
    }

    if (p === '/api/live/events') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      res.writeHead(200, Object.assign({
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      }, BASE_HEADERS));
      res.write('retry: 1000\n\n');

      const snap = currentSnapshot();
      const curId = `${bootId}:${snap.epoch}:${eventSeq}`;
      const cursorRaw = req.headers['last-event-id'] || url.searchParams.get('after') || '';
      const cursor = parseAfterCursor(String(cursorRaw));

      let replayed = false;
      if (cursor && cursor.bootId === bootId && (cursor.numericOnly || cursor.epoch === snap.epoch)) {
        if (cursor.seq === eventSeq) {
          res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'state', state: snap.state })}\n\n`);
          replayed = true;
        } else if (cursor.seq < eventSeq && eventBuffer.length > 0 && eventBuffer[0].seq <= cursor.seq + 1) {
          const missed = eventBuffer.filter((e) => e.seq > cursor.seq && e.epoch === snap.epoch);
          for (const item of missed) {
            res.write(`id: ${item.id}\ndata: ${JSON.stringify(item.msg)}\n\n`);
          }
          if (!missed.length || missed[missed.length - 1].msg.type !== 'state') {
            res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'state', state: snap.state })}\n\n`);
          }
          replayed = true;
        }
      }

      if (!replayed) {
        res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'state', state: snap.state })}\n\n`);
        res.write(`id: ${curId}\ndata: ${JSON.stringify({ type: 'transcript', entries: snap.transcriptTail })}\n\n`);
      }

      sseClients.add(res);
      const cleanupClient = () => sseClients.delete(res);
      req.on('close', cleanupClient);
      res.on('close', cleanupClient);
      res.on('error', cleanupClient);
      return;
    }

    if (p === '/api/live/send') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      readJsonBody(req, res, async (body) => {
        const snap = currentSnapshot();
        if (!snap.trusted) {
          sendJson(res, 403, { ok: false, error: 'Workspace is untrusted.' });
          return;
        }
        if (snap.busy) {
          sendJson(res, 409, { ok: false, error: 'A turn or summary is already in progress.' });
          return;
        }
        const text = body && typeof body === 'object' && typeof body.text === 'string'
          ? body.text.trim()
          : '';
        if (!text) {
          sendJson(res, 400, { ok: false, error: 'Missing non-empty "text" field.' });
          return;
        }
        if (text.startsWith('/')) {
          const cmd = text.split(/\s+/)[0].toLowerCase();
          if (HEADLESS_UI_ONLY_COMMANDS.has(cmd)) {
            sendJson(res, 400, {
              ok: false,
              error: `Slash command "${cmd}" is only supported in the interactive UI. ${HEADLESS_UI_ONLY_COMMANDS.get(cmd)}`,
            });
            return;
          }
        }
        try {
          await Promise.resolve(onSend(text));
          if (!res.headersSent) sendJson(res, 200, { ok: true });
        } catch (err) {
          logWarn(`Live IPC onSend error: ${(err && err.message) || String(err)}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
      });
      return;
    }

    if (p === '/api/live/stop') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      Promise.resolve()
        .then(() => onStop())
        .then(() => {
          if (!res.headersSent) sendJson(res, 200, { ok: true });
        })
        .catch((err) => {
          logWarn(`Live IPC onStop error: ${(err && err.message) || String(err)}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
        });
      return;
    }

    if (p === '/api/live/new') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      Promise.resolve()
        .then(() => onNew())
        .then(() => {
          if (!res.headersSent) sendJson(res, 200, { ok: true });
        })
        .catch((err) => {
          logWarn(`Live IPC onNew error: ${(err && err.message) || String(err)}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
        });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  function start() {
    if (stopped) return Promise.resolve(null);
    if (started && boundPort) return Promise.resolve(boundPort);
    if (startPromise) return startPromise;

    startPromise = new Promise((resolve, reject) => {
      server = http.createServer(handleRequest);
      server.once('error', (err) => {
        startPromise = null;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        if (stopped) {
          try { server.close(); } catch (_) { /* ignore */ }
          server = null;
          startPromise = null;
          resolve(null);
          return;
        }
        boundPort = server.address().port;
        started = true;
        try {
          const homeDir = getHomeDir();
          const cwd = getCwd();
          const liveDir = ensureSafeDirSync(path.join(homeDir, '.grok', 'gui-live'));
          pruneDeadDiscoveryFiles(liveDir);
          const fileName = computeDiscoveryFileName(cwd, process.pid);
          const payload = JSON.stringify({
            pid: process.pid,
            port: boundPort,
            token,
            cwd,
            mode,
            startedAt: new Date().toISOString(),
          }, null, 2) + '\n';
          discoveryFilePath = writeDiscoveryFileAtomicSync(path.join(liveDir, fileName), payload);
        } catch (err) {
          logWarn(`Failed to write live IPC discovery file: ${(err && err.message) || String(err)}`);
        }
        pingInterval = setInterval(() => {
          for (const res of Array.from(sseClients)) {
            writeSseFrame(res, ': ping\n\n');
          }
        }, SSE_PING_MS);
        if (typeof pingInterval.unref === 'function') pingInterval.unref();
        resolve(boundPort);
      });
    });
    return startPromise;
  }

  function stop() {
    if (stopped) return Promise.resolve();
    stopped = true;
    started = false;
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
    if (discoveryFilePath) {
      unlinkOwnedDiscoveryFile(discoveryFilePath, process.pid, token);
      discoveryFilePath = null;
    }
    for (const res of Array.from(sseClients)) {
      try { res.end(); } catch (_) { /* ignore */ }
    }
    sseClients.clear();
    if (!server) return Promise.resolve();
    const s = server;
    server = null;
    boundPort = 0;
    return new Promise((resolve) => {
      let finished = false;
      let forceTimer = null;
      const done = () => {
        if (finished) return;
        finished = true;
        if (forceTimer) { clearTimeout(forceTimer); forceTimer = null; }
        resolve();
      };
      forceTimer = setTimeout(() => {
        try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections(); } catch (_) { /* ignore */ }
        done();
      }, 500);
      if (forceTimer && typeof forceTimer.unref === 'function') forceTimer.unref();
      try {
        s.close(() => done());
        if (typeof s.closeIdleConnections === 'function') s.closeIdleConnections();
      } catch (_) {
        done();
      }
    });
  }

  return {
    token,
    bootId,
    start,
    stop,
    publish,
    getPort: () => boundPort,
    getDiscoveryFile: () => discoveryFilePath,
    getEventSeq: () => eventSeq,
  };
}

module.exports = {
  createLiveIpcServer,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  isPidAlive,
  computeDiscoveryFileName,
  pruneDeadDiscoveryFiles,
  unlinkOwnedDiscoveryFile,
  tokensMatch,
  HEADLESS_UI_ONLY_COMMANDS,
};
