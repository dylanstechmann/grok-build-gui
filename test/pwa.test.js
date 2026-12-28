'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { ROOT, waitFor, makeFakeProc, makeStubSemantic } = require('./helpers');
const webMod = require(path.join(ROOT, 'web/server.js'));
const { createWebServer, parseCliArgs } = webMod;

function httpReq(port, opts) {
  return new Promise((resolve, reject) => {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(Buffer.byteLength(opts.body, 'utf8'));
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: opts.path || '/',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), buffer: buf });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function connectSseRaw(port, pathWithQuery, extraHeaders) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: pathWithQuery,
      headers: Object.assign({ Host: `127.0.0.1:${port}` }, extraHeaders || {}),
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id = null;
          let data = null;
          for (const line of raw.split('\n')) {
            if (line.startsWith('id: ')) id = line.slice(4).trim();
            else if (line.startsWith('data: ')) {
              try { data = JSON.parse(line.slice(6)); } catch (_) { /* ignore */ }
            }
          }
          if (data) frames.push({ id, data });
        }
      });
      resolve({ status: res.statusCode, headers: res.headers, frames, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

function extractCookies(setCookieHeaders) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  const map = {};
  for (const h of list) {
    const first = String(h).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return { raw: list, map, header: Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ') };
}

test('pwa/cli: --help exits 0 without touching files, --flag=value works, invalid --mode/short token/non-loopback bind fail closed, explicit --mode beats saved state', () => {
  // 1. --help via subprocess exits 0 cleanly
  const helpOut = execFileSync(process.execPath, [path.join(ROOT, 'web/server.js'), '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage: node web\/server\.js/);
  assert.match(helpOut, /--allow-simple-browser/);

  // 2. --flag=value parsing
  const parsed = parseCliArgs([
    '--port=9123',
    '--mode=plan',
    '--allowed-hosts=myhost.tailnet.ts.net',
    '--public-origin=https://myhost.tailnet.ts.net',
    '--allow-simple-browser',
    '--trust-workspace',
    '--trust-proxy',
    '--compact-model=grok-4.6',
    '--max-history=50',
    '--no-stream-partial',
    '--extra-args=--foo "bar baz"',
    '--notify-webhook=https://ntfy.sh/test-topic',
    '--token=0123456789abcdef',
  ]);
  assert.equal(parsed.port, 9123);
  assert.equal(parsed.mode, 'plan');
  assert.equal(parsed.hasExplicitMode, true);
  assert.deepEqual(parsed.allowedHosts, ['myhost.tailnet.ts.net']);
  assert.deepEqual(parsed.publicOrigins, ['https://myhost.tailnet.ts.net']);
  assert.equal(parsed.allowSimpleBrowser, true);
  assert.equal(parsed.trustWorkspace, true);
  assert.equal(parsed.trustProxy, true);
  assert.equal(parsed.compactModel, 'grok-4.6');
  assert.equal(parsed.maxHistory, 50);
  assert.equal(parsed.streamPartial, false);
  assert.deepEqual(parsed.extraArgs, ['--foo', 'bar baz']);
  assert.equal(parsed.notifyWebhook, 'https://ntfy.sh/test-topic');

  // 3. Fail closed on invalid --mode, short/empty token (<16), empty --port, empty --token-file, and non-loopback bind without allowlists
  assert.throws(() => parseCliArgs(['--mode=notARealMode']), /Invalid --mode/);
  assert.throws(() => parseCliArgs(['--token=too-short']), /at least 16/);
  assert.throws(() => parseCliArgs(['--token=']), /at least 16/);
  assert.throws(() => parseCliArgs(['--port=']), /Invalid --port/);
  assert.throws(() => parseCliArgs(['--bind=0.0.0.0']), /Refusing non-loopback/);
  assert.throws(() => createWebServer({ token: 'short' }), /at least 16/);
  assert.throws(() => createWebServer({ mode: 'bogus', token: '0123456789abcdef' }), /Invalid mode/);
  assert.throws(() => createWebServer({ bind: '0.0.0.0', token: '0123456789abcdef' }), /Refusing non-loopback/);
  const emptyTokFile = path.join(os.tmpdir(), `grok-empty-tok-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(emptyTokFile, '   \n');
  try {
    assert.throws(() => parseCliArgs(['--token-file', emptyTokFile]), /at least 16/);
  } finally {
    fs.rmSync(emptyTokFile, { force: true });
  }

  // 4. Explicit --mode overrides persisted saved state (hasExplicitMode)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-mode-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-mode-cwd-'));
  try {
    const stateFile = webMod.defaultStatePathForCwd(tmpHome, tmpCwd);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 2,
      cwd: path.resolve(tmpCwd),
      sessionId: null,
      transcript: [],
      config: { mode: 'bypassPermissions' },
    }));
    const app = createWebServer({
      homeDir: tmpHome,
      cwd: tmpCwd,
      token: '0123456789abcdef0123',
      mode: 'plan',
      hasExplicitMode: true,
    });
    assert.equal(app.snapshot().mode, 'plan', 'explicit --mode must override saved state');
    app.shutdown();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/security: --allowed-hosts, --public-origin, --allow-simple-browser, POST /api/auth rate limit & cookies, GET /api/auth/session, X-Grok-CSRF, Content-Type essence, and /api/health vs /api/status', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-pwa-sec-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-pwa-sec-cwd-'));
  const logs = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'pwa-super-secret-token-9999',
    allowedHosts: ['laptop.tailnet.ts.net'],
    publicOrigins: ['https://laptop.tailnet.ts.net'],
    allowSimpleBrowser: true,
    trustProxy: true,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    spawn: () => makeFakeProc(),
  });
  const port = await app.start(0, 0);
  try {
    // 1. --allow-simple-browser omits X-Frame-Options and sets CSP frame-ancestors + manifest-src + worker-src
    const idx = await httpReq(port, { path: '/', headers: { Host: 'laptop.tailnet.ts.net' } });
    assert.equal(idx.status, 200);
    assert.equal(idx.headers['x-frame-options'], undefined, 'allowSimpleBrowser must omit X-Frame-Options');
    assert.match(idx.headers['content-security-policy'], /frame-ancestors 'self' vscode-webview:/);
    assert.match(idx.headers['content-security-policy'], /manifest-src 'self'/);
    assert.match(idx.headers['content-security-policy'], /worker-src 'self'/);

    // 2. GET /api/health is unauthenticated; GET /api/status requires auth
    const health = await httpReq(port, { path: '/api/health', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });
    const unauthStatus = await httpReq(port, { path: '/api/status', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(unauthStatus.status, 401);

    // 3. Strict Content-Type essence check rejects `text/plain; charset=application/json`
    const spoofType = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'text/plain; charset=application/json' },
      body: '{"type":"ready"}',
    });
    assert.equal(spoofType.status, 415, 'Content-Type essence check must reject non-application/json even if substring matches');

    // 3b. Query-string ?t= token auth is rejected on all non-/api/events endpoints
    for (const [method, pathStr] of [
      ['GET', `/api/status?t=${app.token}`],
      ['GET', `/api/auth/session?t=${app.token}`],
      ['GET', `/api/export/current?t=${app.token}`],
      ['GET', `/api/push/vapid-public-key?t=${app.token}`],
      ['POST', `/api/message?t=${app.token}`],
    ]) {
      const qr = await httpReq(port, {
        method,
        path: pathStr,
        headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '100.64.0.44', 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{"type":"ready"}' : undefined,
      });
      assert.ok(qr.status === 401 || qr.status === 403, `${method} ${pathStr} must reject ?t= query token, got ${qr.status}`);
    }

    // 3c. isAllowedOrigin rejects http:// scheme downgrade for --public-origin https://... hosts
    assert.equal(webMod.isAllowedOrigin('http://laptop.tailnet.ts.net', 'laptop.tailnet.ts.net', new Set(['laptop.tailnet.ts.net']), new Set(['https://laptop.tailnet.ts.net'])), false);
    assert.equal(webMod.isAllowedOrigin('https://laptop.tailnet.ts.net', 'laptop.tailnet.ts.net', new Set(['laptop.tailnet.ts.net']), new Set(['https://laptop.tailnet.ts.net'])), true);
    assert.equal(webMod.isAllowedOrigin('http://localhost:8765', 'localhost:8765', new Set(['laptop.tailnet.ts.net']), new Set(['https://laptop.tailnet.ts.net'])), true);
    const downgradeRes = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: {
        Host: 'laptop.tailnet.ts.net',
        Origin: 'http://laptop.tailnet.ts.net',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(downgradeRes.status, 403, 'http:// origin downgrade for https:// publicOrigin must be rejected');

    // 3d. Rightmost X-Forwarded-Proto wins (spoofed leftmost "https, http" must NOT set Secure)
    const spoofHttps = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Forwarded-Proto': 'https, http',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(spoofHttps.status, 200);
    const spoofCookies = extractCookies(spoofHttps.headers['set-cookie']);
    assert.equal(spoofCookies.raw.some((c) => /;\s*Secure/i.test(c)), false, 'rightmost X-Forwarded-Proto=http must not set Secure');

    // 4. Tailscale Serve publicOrigin accepted even when Host is rewritten to 127.0.0.1:<port>!
    const authOk = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://laptop.tailnet.ts.net',
        'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(authOk.status, 200);
    const authData = JSON.parse(authOk.body);
    assert.equal(authData.ok, true);
    assert.ok(authData.csrfToken && authData.csrfToken.length >= 32);
    assert.ok(!authOk.body.includes(app.token), 'POST /api/auth must never echo raw token');

    const cookies = extractCookies(authOk.headers['set-cookie']);
    assert.ok(cookies.raw.some((c) => c.startsWith('grok_sid=') && /HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /Secure/i.test(c)));
    assert.ok(cookies.raw.some((c) => c.startsWith('grok_csrf=') && !/HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /Secure/i.test(c)));

    // 5. GET /api/auth/session works with cookie alone and NEVER returns raw TOKEN
    const sessRes = await httpReq(port, {
      path: '/api/auth/session',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header },
    });
    assert.equal(sessRes.status, 200);
    assert.ok(!sessRes.body.includes(app.token), 'GET /api/auth/session must never return raw token');
    assert.equal(JSON.parse(sessRes.body).mode, 'cookie');

    // Authenticated GET /api/status works with cookie
    const statusRes = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(JSON.parse(statusRes.body).ok, true);

    // 6. Cookie-authenticated POST /api/message REQUIRES X-Grok-CSRF!
    const noCsrf = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://laptop.tailnet.ts.net',
        Cookie: cookies.header,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(noCsrf.status, 403, 'cookie-authenticated POST without X-Grok-CSRF must be rejected');

    const withCsrf = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://laptop.tailnet.ts.net',
        Cookie: cookies.header,
        'X-Grok-CSRF': authData.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(withCsrf.status, 200, 'cookie-authenticated POST with valid X-Grok-CSRF must succeed');

    // 7. POST /api/auth sliding-window rate limiter (10 attempts / 60s -> 429 + Retry-After)
    // Verify client-spoofed leftmost X-Forwarded-For values CANNOT bypass rate limit (rightmost proxy IP wins!)
    for (let i = 0; i < 10; i++) {
      const r = await httpReq(port, {
        method: 'POST',
        path: '/api/auth',
        headers: {
          Host: `127.0.0.1:${port}`,
          'X-Forwarded-For': `198.51.100.${i + 1}, 100.64.0.9`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: 'wrong-token-attempt-xxxx' }),
      });
      assert.equal(r.status, 401);
    }
    const limited = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Forwarded-For': '198.51.100.99, 100.64.0.9',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(limited.status, 429, '11th auth attempt within 60s must return 429 even with spoofed leftmost XFF');
    assert.ok(Number(limited.headers['retry-after']) >= 1, '429 must include Retry-After header');

    // Malformed percent-encoding on /api/export/:id must return 400 (never crash server with URIError!)
    const badExportUri = await httpReq(port, {
      path: '/api/export/%E0%A4%A',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header },
    });
    assert.equal(badExportUri.status, 400);

    // Structured logger must never leak raw token
    assert.ok(!logs.join('\n').includes(app.token), 'structured logger must never log raw token');
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/state: per-cwd ~/.grok/web-state/<hash>.json isolation and read-only legacy import from gui-web-state.json', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-iso-home-'));
  const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-iso-a-'));
  const cwdB = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-iso-b-'));
  const legacyFile = path.join(tmpHome, '.grok', 'gui-web-state.json');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacyContent = JSON.stringify({
    [path.resolve(cwdA)]: { sessionId: 'legacy-sid-a', transcript: [{ kind: 'turn_start', prompt: 'From A' }] },
    [path.resolve(cwdB)]: { sessionId: 'legacy-sid-b', transcript: [{ kind: 'turn_start', prompt: 'From B' }] },
    __config: { model: 'grok-4.6', mode: 'plan' },
  });
  fs.writeFileSync(legacyFile, legacyContent);

  const appA = createWebServer({ homeDir: tmpHome, cwd: cwdA, token: 'iso-token-aaaa-1234', trustWorkspace: true, spawn: () => makeFakeProc() });
  const appB = createWebServer({ homeDir: tmpHome, cwd: cwdB, token: 'iso-token-bbbb-1234', spawn: () => makeFakeProc() });
  try {
    assert.notEqual(appA.getStateFile(), appB.getStateFile(), 'distinct cwds must use isolated state files');
    assert.equal(appA.snapshot().sessionId, 'legacy-sid-a', 'cwdA should import legacy session read-only');
    assert.equal(appB.snapshot().sessionId, 'legacy-sid-b', 'cwdB should import legacy session read-only');
    assert.equal(appA.snapshot().mode, 'plan');

    appA.handleMessage({ type: 'setMode', mode: 'auto' });
    appA.flushStateSync();
    appB.handleMessage({ type: 'setMode', mode: 'dontAsk' });
    appB.flushStateSync();

    // Legacy file remains untouched (read-only import!) and per-cwd files are isolated
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyContent, 'legacy gui-web-state.json must never be mutated');
    assert.equal(JSON.parse(fs.readFileSync(appA.getStateFile(), 'utf8')).config.mode, 'auto');
    assert.equal(JSON.parse(fs.readFileSync(appB.getStateFile(), 'utf8')).config.mode, 'dontAsk');
  } finally {
    await appA.shutdown();
    await appB.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(cwdA, { recursive: true, force: true });
    fs.rmSync(cwdB, { recursive: true, force: true });
  }
});

test('pwa/sse: immutable <bootId>:<epoch>:<seq> delta SSE catch-up (empty delta, read-time coalescing + delta-before-state, eviction & epoch fallback)', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sse-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sse-cwd-'));
  const spawned = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'sse-delta-secret-token-1234',
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      return p;
    },
  });
  const port = await app.start(0, 0);
  const openConns = [];
  try {
    // 1. Initial connection gets state + transcript with bootId:epoch:seq ID
    const c1 = await connectSseRaw(port, `/api/events?t=${app.token}`);
    openConns.push(c1);
    await waitFor(() => c1.frames.some((f) => f.data.type === 'transcript'));
    const cursor0 = c1.frames[0].id;
    assert.match(cursor0, /^[0-9a-f]{16}:0:0$/);

    // 2. Reconnect with afterSeq === eventSeq gets empty delta + state (no full transcript replay!)
    const cSame = await connectSseRaw(port, `/api/events?t=${app.token}&after=${encodeURIComponent(cursor0)}`);
    openConns.push(cSame);
    await waitFor(() => cSame.frames.length >= 2);
    assert.equal(cSame.frames[0].data.type, 'delta');
    assert.deepEqual(cSame.frames[0].data.events, []);
    assert.equal(cSame.frames[1].data.type, 'state');

    // 3. Emit a turn with multiple adjacent text_deltas + error while phone is "backgrounded"
    app.handleMessage({ type: 'send', text: 'Run while backgrounded' });
    const turn = await waitFor(() => spawned.find((s) => s.args.includes('-p')));
    turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }) + '\n');
    turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } } }) + '\n');
    turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from ' } } }) + '\n');
    turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'laptop!' } } }) + '\n');
    turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }) + '\n');
    turn.proc.stderr.emit('data', 'transient err');
    turn.proc.exitCode = 1;
    turn.proc.emit('close', 1, null);

    // Phone wakes up with cursor0 via Last-Event-ID -> gets coalesced delta BEFORE state!
    const cDelta = await connectSseRaw(port, `/api/events?t=${app.token}`, { 'Last-Event-ID': cursor0 });
    openConns.push(cDelta);
    await waitFor(() => cDelta.frames.length >= 2);
    assert.equal(cDelta.frames[0].data.type, 'delta', 'delta MUST arrive BEFORE state');
    assert.equal(cDelta.frames[1].data.type, 'state', 'state MUST arrive AFTER delta');
    const textDeltas = cDelta.frames[0].data.events.filter((e) => e.kind === 'text_delta');
    assert.equal(textDeltas.length, 1, 'adjacent text_delta events must be coalesced at read-time');
    assert.equal(textDeltas[0].text, 'Hello from laptop!');
    assert.ok(cDelta.frames[0].data.events.some((e) => e.kind === 'turn_error'));
    assert.ok(cDelta.frames[0].data.events.some((e) => e.kind === 'turn_end'));

    // 4. Epoch mismatch (after newChat) or wrong bootId falls back to full state + transcript!
    const lastCursorBeforeNew = cDelta.frames[0].id;
    app.handleMessage({ type: 'newChat' });
    const cEpochMismatch = await connectSseRaw(port, `/api/events?t=${app.token}&after=${encodeURIComponent(lastCursorBeforeNew)}`);
    openConns.push(cEpochMismatch);
    await waitFor(() => cEpochMismatch.frames.length >= 2);
    assert.equal(cEpochMismatch.frames[0].data.type, 'state');
    assert.equal(cEpochMismatch.frames[1].data.type, 'transcript');

    const cBootMismatch = await connectSseRaw(port, `/api/events?t=${app.token}&after=deadbeefdeadbeef:0:0`);
    openConns.push(cBootMismatch);
    await waitFor(() => cBootMismatch.frames.length >= 2);
    assert.equal(cBootMismatch.frames[0].data.type, 'state');
    assert.equal(cBootMismatch.frames[1].data.type, 'transcript');

    // 5. Event buffer eviction (>2000 events) falls back to full state + transcript!
    const cursorBeforeFlood = `${app.bootId}:${app.snapshot().conversationEpoch}:${app.getEventSeq()}`;
    for (let i = 0; i < 2005; i++) {
      app.handleMessage({ type: 'openFile', path: `f${i}.txt` });
    }
    const cEvicted = await connectSseRaw(port, `/api/events?t=${app.token}&after=${encodeURIComponent(cursorBeforeFlood)}`);
    openConns.push(cEvicted);
    await waitFor(() => cEvicted.frames.length >= 2);
    assert.equal(cEvicted.frames[0].data.type, 'state', 'evicted cursor must fall back to full state');
    assert.equal(cEvicted.frames[1].data.type, 'transcript', 'evicted cursor must fall back to full transcript');
  } finally {
    openConns.forEach((c) => c.close());
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/parity: web /history, /compact, /export + GET /api/export/:id, /skills gated on --trust-workspace, CLI extraArgs, streamPartial, manifest, sw.js, icons, and Push/Webhook + 410 pruning', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-par-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-par-cwd-'));
  // Place a workspace skill
  const wsSkillDir = path.join(tmpCwd, '.grok', 'skills', 'deploy-check');
  fs.mkdirSync(wsSkillDir, { recursive: true });
  fs.writeFileSync(path.join(wsSkillDir, 'SKILL.md'), '---\nname: deploy-check\nuser-invocable: true\ndescription: Check deploy\n---\nVerify deploy\n');

  // 1. Untrusted web server MUST NOT discover workspace skills
  const untrustedApp = createWebServer({ homeDir: tmpHome, cwd: tmpCwd, token: 'untrusted-web-token-1234', trustWorkspace: false, spawn: () => makeFakeProc() });
  await untrustedApp.refreshSkills();
  assert.equal(untrustedApp.snapshot().skills.length, 0, 'workspace skills must be gated on --trust-workspace');
  await untrustedApp.shutdown();

  // 2. Trusted web server with CLI-only extraArgs, streamPartial: false, mock webPush, and webhook!
  const pushCalls = [];
  const webhookCalls = [];
  const fakeWebPush = {
    setVapidDetails() {},
    generateVAPIDKeys: () => ({ publicKey: 'BElfakeVapidPublicKey1234567890', privateKey: 'fakeVapidPrivateKey' }),
    sendNotification: async (sub, payload) => {
      pushCalls.push({ sub, payload: JSON.parse(payload) });
      if (sub.endpoint.includes('stale-410')) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
    },
  };

  const spawned = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'trusted-web-token-567890',
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    streamPartial: false,
    compactModel: 'grok-4.6',
    extraArgs: ['--system-prompt', 'be terse'],
    notifyWebhook: 'https://ntfy.example/grok-alerts',
    notifyFetch: async (url, init) => { webhookCalls.push({ url, init }); },
    webPush: fakeWebPush,
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      return p;
    },
  });
  const port = await app.start(0, 0);
  let sse = null;
  try {
    // PWA static assets: manifest, sw.js (with Service-Worker-Allowed: /), PNG icons
    const manRes = await httpReq(port, { path: '/manifest.json', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(manRes.status, 200);
    const man = JSON.parse(manRes.body);
    assert.equal(man.display, 'standalone');
    assert.ok(man.icons.some((i) => i.sizes === '192x192' && i.type === 'image/png'));
    assert.ok(man.icons.some((i) => i.sizes === '512x512' && i.type === 'image/png'));

    const swRes = await httpReq(port, { path: '/sw.js', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers['service-worker-allowed'], '/');
    assert.ok(swRes.body.includes("startsWith('/api/')"), 'sw.js must exclude /api/* from caching');

    for (const iconPath of ['/apple-touch-icon.png', '/public/icon-192.png', '/public/icon-512.png']) {
      const ir = await httpReq(port, { path: iconPath, headers: { Host: `127.0.0.1:${port}` } });
      assert.equal(ir.status, 200, `${iconPath} must return 200`);
      assert.equal(ir.buffer[0], 0x89);
      assert.equal(ir.buffer[1], 0x50);
      assert.equal(ir.buffer[2], 0x4e);
      assert.equal(ir.buffer[3], 0x47);
    }

    // Push VAPID key & subscribe/delete (CSRF-protected under cookie auth) + 410 pruning
    const authRes = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    const { csrfToken } = JSON.parse(authRes.body);
    const cookies = extractCookies(authRes.headers['set-cookie']);

    const vapidRes = await httpReq(port, {
      path: '/api/push/vapid-public-key',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header },
    });
    assert.equal(vapidRes.status, 200);
    assert.equal(JSON.parse(vapidRes.body).publicKey, 'BElfakeVapidPublicKey1234567890');

    // Subscribe rejected without CSRF under cookie auth
    const noCsrfSub = await httpReq(port, {
      method: 'POST',
      path: '/api/push/subscribe',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://web.push.apple.com/ok', keys: { p256dh: 'p1', auth: 'a1' } }),
    });
    assert.equal(noCsrfSub.status, 403);

    // Subscribe two valid Web Push endpoints (one healthy, one returning 410 Gone)
    for (const ep of ['https://web.push.apple.com/ok', 'https://fcm.googleapis.com/fcm/send/stale-410']) {
      const subRes = await httpReq(port, {
        method: 'POST',
        path: '/api/push/subscribe',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header, 'X-Grok-CSRF': csrfToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: ep, keys: { p256dh: 'p1', auth: 'a1' } }),
      });
      assert.equal(subRes.status, 200);
    }
    assert.equal(app.getPushSubscriptions().length, 2);
    const subsFileMode = fs.statSync(path.join(tmpHome, '.grok', 'web-push-subs.json')).mode & 0o777;
    assert.equal(subsFileMode, 0o600);

    // Skills discovered when --trust-workspace is true
    await app.refreshSkills();
    assert.ok(app.snapshot().skills.some((s) => s.cmd === '/deploy-check'));

    // Connect SSE, run a turn, verify streamPartial:false, extraArgs, history save, export, push 410 pruning & webhook!
    sse = await connectSseRaw(port, `/api/events?t=${app.token}`);
    await waitFor(() => sse.frames.some((f) => f.data.type === 'transcript'));

    app.handleMessage({ type: 'send', text: 'Build PWA' });
    const t1 = await waitFor(() => spawned.find((s) => s.args.includes('-p')));
    assert.ok(!t1.args.includes('--include-partial-messages'), 'streamPartial=false must omit --include-partial-messages');
    assert.ok(t1.args.includes('--system-prompt') && t1.args.includes('be terse'), 'CLI-only extraArgs must be forwarded verbatim');

    t1.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'pwa-sid-1', model: 'grok-4.7' }) + '\n');
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'PWA built!' }] } }) + '\n');
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'pwa-sid-1', result: 'PWA built!' }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);

    await waitFor(() => pushCalls.length === 2 && webhookCalls.length === 1);
    await waitFor(() => app.getPushSubscriptions().length === 1, 1500);
    assert.equal(app.getPushSubscriptions()[0].endpoint, 'https://web.push.apple.com/ok', '410 Gone subscription must be pruned');
    assert.equal(webhookCalls[0].url, 'https://ntfy.example/grok-alerts');

    // Delete remaining subscription cleanly
    const delSub = await httpReq(port, {
      method: 'DELETE',
      path: '/api/push/subscribe',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header, 'X-Grok-CSRF': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://web.push.apple.com/ok' }),
    });
    assert.equal(delSub.status, 200);
    assert.equal(app.getPushSubscriptions().length, 0);

    // /export over HTTP returns clientAction ONLY to requesting tab (never broadcasts downloadMarkdown to other tabs!)
    await waitFor(() => sse.frames.some((f) => f.data.type === 'history' && f.data.entries.length === 1));
    sse.frames.length = 0;
    const exportPostRes = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header, 'X-Grok-CSRF': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'send', text: '/export' }),
    });
    assert.equal(exportPostRes.status, 200);
    const exportPostJson = JSON.parse(exportPostRes.body);
    assert.ok(exportPostJson.clientAction && exportPostJson.clientAction.type === 'downloadMarkdown', 'requesting tab must receive downloadMarkdown in POST /api/message response');
    assert.ok(exportPostJson.clientAction.content.includes('PWA built!'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sse.frames.some((f) => f.data.type === 'downloadMarkdown'), false, 'other SSE tabs must NOT receive rogue downloadMarkdown broadcast');

    const expRes = await httpReq(port, {
      path: '/api/export/current',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies.header },
    });
    assert.equal(expRes.status, 200);
    assert.match(expRes.headers['content-type'], /text\/markdown/);
    assert.ok(expRes.body.includes('PWA built!'));

    // /compact uses compactModel and sets compactSeed
    app.handleMessage({ type: 'send', text: '/compact' });
    const sumTurn = await waitFor(() => spawned.find((s) => s.args.includes('--max-turns')));
    assert.ok(sumTurn.args.includes('-m') && sumTurn.args.includes('grok-4.6'));
    sumTurn.proc.stdout.emit('data', 'Compact PWA summary');
    sumTurn.proc.exitCode = 0;
    sumTurn.proc.emit('close', 0, null);
    await waitFor(() => app.snapshot().hasCompactSeed === true);

    // /privacy references ~/.grok/web-state/<hash>.json
    app.handleMessage({ type: 'send', text: '/privacy' });
    await waitFor(() => sse.frames.some((f) => f.data.type === 'event' && f.data.event.kind === 'addNotice' && /web-state/.test(f.data.event.text)));
  } finally {
    if (sse) sse.close();
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/bridge.js: cookie-persistence probe, Simple Browser sessionStorage fallback, #t= & legacy ?t= strip, cold 401 pairing, private delivery, and ?after= reconnect', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8');

  // Scenario A0: Fragment #t= pairing is preferred over legacy ?t= and both are stripped immediately!
  const fragReplacedUrls = [];
  const fragAuthTokens = [];
  const fragEsUrls = [];
  const sandboxFrag = {
    location: { search: '?action=new&t=legacy-query-tok', pathname: '/', hash: '#t=frag-preferred-token-9999&keep=1' },
    history: { replaceState: (_s, _t, u) => fragReplacedUrls.push(u) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    EventSource: class { constructor(u) { fragEsUrls.push(u); } close() {} },
    document: { cookie: 'grok_csrf=c-frag', getElementById: () => null, addEventListener() {} },
    fetch: async (url, init) => {
      if (url === '/api/auth') {
        fragAuthTokens.push(JSON.parse(init.body).token);
        return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'c-frag' }) };
      }
      if (url === '/api/auth/session') return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'cookie', csrfToken: 'c-frag' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: { addEventListener() {}, open() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sandboxFrag, { filename: 'web/public/bridge.js' });
  sandboxFrag.window.acquireVsCodeApi();
  assert.equal(fragReplacedUrls[0], '/?action=new#keep=1', '#t= and ?t= must both be stripped immediately while preserving other params/hash');
  await waitFor(() => fragEsUrls.length === 1);
  assert.equal(fragAuthTokens[0], 'frag-preferred-token-9999', '#t= fragment token must take precedence over legacy ?t=');
  assert.equal(fragEsUrls[0], '/api/events', 'cookie-mode EventSource must not leak token');

  // Scenario A: Normal browser/PWA (cookie persists, legacy ?t= fallback) -> drops token, strips ?t=, sends X-Grok-CSRF, tracks lastEventId -> ?after=
  const replacedUrls = [];
  const sessionStore = new Map();
  const fetchCalls = [];
  const esUrls = [];
  const esInstances = [];
  const privateMsgs = [];
  const docListeners = {};
  let docVis = 'hidden';

  class FakeES {
    constructor(url) { this.url = url; this.readyState = 1; esUrls.push(url); esInstances.push(this); }
    close() { this.readyState = 2; }
  }

  const sandboxA = {
    location: { search: '?t=cookie-mode-token-9999', pathname: '/', hash: '' },
    history: { replaceState: (_s, _t, u) => replacedUrls.push(u) },
    sessionStorage: {
      getItem: (k) => sessionStore.get(k) || null,
      setItem: (k, v) => sessionStore.set(k, v),
      removeItem: (k) => sessionStore.delete(k),
    },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    EventSource: FakeES,
    document: {
      cookie: 'grok_csrf=csrf-abc',
      get visibilityState() { return docVis; },
      getElementById: () => null,
      addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (url === '/api/auth') return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'csrf-abc' }) };
      if (url === '/api/auth/session') return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'cookie', csrfToken: 'csrf-abc' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: { addEventListener() {}, open() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sandboxA, { filename: 'web/public/bridge.js' });
  const apiA = sandboxA.window.acquireVsCodeApi();
  apiA.onMessage((m) => privateMsgs.push(m));

  assert.equal(replacedUrls[0], '/', '?t= must be stripped immediately via history.replaceState');
  await waitFor(() => esUrls.length === 1);
  assert.equal(esUrls[0], '/api/events', 'cookie-mode EventSource must NOT leak ?t= in URL');
  assert.equal(sessionStore.has('grokTabToken'), false, 'cookie-mode must not retain token in sessionStorage');

  // Incoming SSE message with lastEventId delivers via private channel, then visibilitychange reconnects with ?after=
  esInstances[0].onmessage({ lastEventId: 'boot1:0:7', data: JSON.stringify({ type: 'state', state: { busy: false } }) });
  assert.equal(privateMsgs.length, 1);
  docVis = 'visible';
  (docListeners.visibilitychange || []).forEach((fn) => fn());
  assert.equal(esUrls[1], '/api/events?after=boot1%3A0%3A7', 'foreground reconnect must pass ?after=lastEventId');

  // POST /api/message sends X-Grok-CSRF (no X-Grok-Token)
  fetchCalls.length = 0;
  apiA.postMessage({ type: 'stop' });
  await waitFor(() => fetchCalls.some((c) => c.url === '/api/message'));
  assert.equal(fetchCalls[0].init.headers['X-Grok-CSRF'], 'csrf-abc');
  assert.equal(fetchCalls[0].init.headers['X-Grok-Token'], undefined);

  // Scenario B: Cross-site Simple Browser iframe (GET /api/auth/session returns 401 -> retains sessionStorage token fallback!)
  const sbStore = new Map();
  const sbEsUrls = [];
  const sandboxB = {
    location: { search: '?t=simple-browser-tok-9999', pathname: '/', hash: '' },
    history: { replaceState() {} },
    sessionStorage: {
      getItem: (k) => sbStore.get(k) || null,
      setItem: (k, v) => sbStore.set(k, v),
      removeItem: (k) => sbStore.delete(k),
    },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    EventSource: class { constructor(u) { sbEsUrls.push(u); } close() {} },
    document: { cookie: '', getElementById: () => null, addEventListener() {} },
    fetch: async (url) => {
      if (url === '/api/auth') return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'c1' }) };
      if (url === '/api/auth/session') return { ok: false, status: 401, json: async () => ({ ok: false }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: { addEventListener() {}, open() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sandboxB, { filename: 'web/public/bridge.js' });
  sandboxB.window.acquireVsCodeApi();
  await waitFor(() => sbEsUrls.length === 1);
  assert.equal(sbStore.get('grokTabToken'), 'simple-browser-tok-9999', 'Simple Browser fallback must keep per-tab token in sessionStorage');
  assert.ok(sbEsUrls[0].includes('t=simple-browser-tok-9999'));

  // Scenario C: Cold PWA load without token (401) opens #pairDialog, submits token, handles downloadMarkdown Blob, and resets busy:false on disconnect!
  const pairEls = {
    pairDialog: { open: false, classList: { add() {}, remove() {} }, showModal() { this.open = true; }, close() { this.open = false; } },
    pairTokenInput: { value: '', _ls: {}, focus() {}, addEventListener(e, fn) { this._ls[e] = fn; } },
    pairSubmit: { _ls: {}, addEventListener(e, fn) { this._ls[e] = fn; } },
    pairError: { textContent: '', classList: { add() {}, remove() {} } },
  };
  let coldEs = null;
  let downloadedName = '';
  const coldMsgs = [];
  const sandboxC = {
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: { createObjectURL: () => 'blob:fake-md', revokeObjectURL() {} },
    EventSource: class { constructor(u) { this.url = u; this.readyState = 1; coldEs = this; } close() { this.readyState = 2; } },
    document: {
      cookie: '',
      body: { appendChild() {} },
      createElement: () => ({ href: '', download: '', click() { downloadedName = this.download; }, remove() {} }),
      getElementById: (id) => pairEls[id] || null,
      addEventListener() {},
    },
    fetch: async (url) => {
      if (url === '/api/auth/session' && !pairEls.pairDialog.open && !coldEs) {
        return { ok: false, status: 401, json: async () => ({ ok: false }) };
      }
      if (url === '/api/auth') return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'cold-csrf' }) };
      if (url === '/api/auth/session') return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'cookie', csrfToken: 'cold-csrf' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: { addEventListener() {}, open() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sandboxC, { filename: 'web/public/bridge.js' });
  const apiC = sandboxC.window.acquireVsCodeApi();
  apiC.onMessage((m) => coldMsgs.push(m));
  await waitFor(() => pairEls.pairDialog.open === true);
  pairEls.pairTokenInput.value = 'cold-pwa-paired-token-1234';
  pairEls.pairSubmit._ls.click();
  await waitFor(() => coldEs !== null);
  assert.equal(pairEls.pairDialog.open, false, 'pairDialog must close after successful pairing');

  // downloadMarkdown triggers Blob anchor download
  coldEs.onmessage({ data: JSON.stringify({ type: 'downloadMarkdown', filename: 'chat-export.md', content: '# Chat' }) });
  assert.equal(downloadedName, 'chat-export.md');

  // SSE disconnect resets stuck busy:true -> busy:false (with _disconnected:true so queued prompts do NOT auto-fire)
  coldMsgs.length = 0;
  coldEs.onerror();
  assert.ok(coldMsgs.some((m) => m.type === 'state' && m.state && m.state.busy === false && m.state._disconnected === true), 'SSE disconnect must reset stuck busy state with _disconnected flag');
});

test('pwa/integration: paired PWA launch avoids 403/pairDialog, re-pair removes .hidden, disconnect pauses queue, delta busy=true preserves running tools, and sw.js never caches ?t= URLs', async () => {
  const { makeMinimalDom } = require('./helpers');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-pwa-int-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-pwa-int-c-'));
  const app = createWebServer({ homeDir: tmpHome, cwd: tmpCwd, token: 'pwa-int-secret-token-9999', spawn: () => makeFakeProc() });
  const port = await app.start(0, 0);
  try {
    // Pair once to obtain valid grok_sid + grok_csrf cookies
    const authRes = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(authRes.status, 200);
    const cookies = extractCookies(authRes.headers['set-cookie']);

    // 1. Already-paired PWA cold launch with BOTH bridge.js + chat.js -> ZERO 403s, ZERO spurious #pairDialog!
    const dom = makeMinimalDom([
      'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
      ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
      'statsLabel', 'authDot', 'hint', ['newChat', 'button'], ['history', 'button'],
      ['settings', 'button'], ['signIn', 'button'], 'queueRow', 'ctxbar', 'ctxbarfill', 'ctxbarlabel',
      ['pairDialog', 'dialog'], ['pairTokenInput', 'input'], ['pairSubmit', 'button'], 'pairError',
    ], { location: { protocol: 'http:', origin: `http://127.0.0.1:${port}`, search: '', pathname: '/', hash: '' } });
    dom.doc.cookie = `grok_csrf=${cookies.map.grok_csrf}`;

    let liveEs = null;
    const fetchLog = [];
    dom.sandbox.URLSearchParams = URLSearchParams;
    dom.sandbox.history = { replaceState() {} };
    dom.sandbox.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    dom.sandbox.localStorage = { getItem: () => null, setItem() {} };
    dom.sandbox.EventSource = class { constructor(u) { this.url = u; this.readyState = 1; liveEs = this; } close() { this.readyState = 2; } };
    dom.sandbox.fetch = async (urlPath, init = {}) => {
      const hdrs = Object.assign({ Host: `127.0.0.1:${port}`, Cookie: cookies.header }, init.headers || {});
      const r = await httpReq(port, { method: init.method || 'GET', path: urlPath, headers: hdrs, body: init.body });
      fetchLog.push({ method: init.method || 'GET', url: urlPath, status: r.status });
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.body) };
    };

    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8'), dom.sandbox, { filename: 'web/public/bridge.js' });
    dom.sandbox.acquireVsCodeApi = dom.sandbox.window.acquireVsCodeApi;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8'), dom.sandbox, { filename: 'media/chat.js' });

    await waitFor(() => liveEs !== null);
    assert.ok(!fetchLog.some((f) => f.status === 403 || f.status === 401), `already-paired launch must not hit 401/403: ${JSON.stringify(fetchLog)}`);
    assert.equal(dom.byId.get('pairDialog').open, false, 'already-paired launch must NOT open pairDialog');

    // 2. While busy with a queued prompt, SSE disconnect must NOT auto-dequeue, and delta with busy:true preserves running tool spinner!
    liveEs.onmessage({ lastEventId: 'b1:0:1', data: JSON.stringify({ type: 'state', state: { busy: true, conversationEpoch: 0 } }) });
    liveEs.onmessage({ lastEventId: 'b1:0:2', data: JSON.stringify({ type: 'event', event: { kind: 'turn_start', prompt: 'Work' } }) });
    fetchLog.length = 0;
    dom.byId.get('input').value = 'Queued follow-up';
    dom.byId.get('send').dispatch('click');
    liveEs.onerror();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchLog.filter((f) => f.url === '/api/message').length, 0, 'SSE disconnect must NOT auto-dequeue queued follow-ups');

    liveEs.onmessage({
      lastEventId: 'b1:0:3',
      data: JSON.stringify({ type: 'delta', busy: true, events: [{ kind: 'tool_start', id: 't-run', name: 'Shell', args: { command: 'npm test' } }] }),
    });
    liveEs.onmessage({ lastEventId: 'b1:0:3', data: JSON.stringify({ type: 'state', state: { busy: true, conversationEpoch: 0 } }) });
    const toolCard = dom.byId.get('transcript').querySelector('.tool');
    assert.equal(toolCard.querySelector('.toolstate').textContent, 'running', 'delta reconnect with busy=true must keep tool running');
    assert.ok(toolCard.querySelector('.spinner'), 'delta reconnect with busy=true must keep tool spinner');

    // 3. Re-opening pairDialog after hidePairDialog() added `.hidden` MUST remove `.hidden` so modal stays visible!
    const dlg = dom.byId.get('pairDialog');
    dlg.classList.add('hidden');
    // Simulate expired session -> closed SSE -> 401 on /api/auth/session
    dom.sandbox.fetch = async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) });
    liveEs.readyState = 2;
    liveEs.onerror();
    await waitFor(() => dlg.open === true);
    assert.equal(dlg.classList.contains('hidden'), false, 'showPairDialog must remove .hidden before showModal()');

    // 4. Service Worker (`web/public/sw.js`) never caches `?t=` tokenized URLs and resolves `/?action=new` offline via `'/'`
    const swListeners = {};
    const storedCacheKeys = new Map();
    const swSandbox = {
      URL,
      self: {
        location: { origin: 'https://laptop.ts.net' },
        addEventListener: (ev, fn) => { swListeners[ev] = fn; },
        skipWaiting: () => Promise.resolve(),
        clients: { claim: () => Promise.resolve(), matchAll: async () => [] },
        registration: { showNotification: async () => {} },
      },
      caches: {
        open: async () => ({
          addAll: async (urls) => { urls.forEach((u) => storedCacheKeys.set(u, { ok: true, body: `cached:${u}` })); },
          put: async (key, val) => { storedCacheKeys.set(typeof key === 'string' ? key : key.url, val); },
        }),
        keys: async () => [],
        delete: async () => true,
        match: async (key) => storedCacheKeys.get(typeof key === 'string' ? key : key.url),
      },
      fetch: async (req) => {
        if (req.url.includes('action=new')) throw new Error('offline');
        return { ok: true, clone() { return { ok: true, body: 'live' }; } };
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/public/sw.js'), 'utf8'), swSandbox, { filename: 'web/public/sw.js' });
    // Install precache
    let installP;
    swListeners.install({ waitUntil: (p) => { installP = p; } });
    await installP;
    // Fetch with ?t=SECRET must NOT write ?t=SECRET into Cache Storage
    let tokResP;
    swListeners.fetch({ request: { method: 'GET', url: 'https://laptop.ts.net/?t=SUPER_SECRET_TOKEN_123' }, respondWith: (p) => { tokResP = p; } });
    await tokResP;
    assert.ok(!Array.from(storedCacheKeys.keys()).some((k) => String(k).includes('SUPER_SECRET_TOKEN_123')), 'sw.js must NEVER cache tokenized ?t= URLs');
    // Fetch /api/status must NOT be intercepted (respondWith not called)
    let apiIntercepted = false;
    swListeners.fetch({ request: { method: 'GET', url: 'https://laptop.ts.net/api/status' }, respondWith: () => { apiIntercepted = true; } });
    assert.equal(apiIntercepted, false, 'sw.js must never intercept /api/*');
    // Offline fetch of /?action=new falls back to cached '/'
    let offlineShortcutP;
    swListeners.fetch({ request: { method: 'GET', url: 'https://laptop.ts.net/?action=new' }, respondWith: (p) => { offlineShortcutP = p; } });
    const offlineShortcutRes = await offlineShortcutP;
    assert.ok(offlineShortcutRes && offlineShortcutRes.body === 'cached:/', 'offline /?action=new shortcut must fall back to cached /');
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/cli: web/server.js startup prints #t= fragment URL only for auto-generated token, suppresses explicit --token from stdout, writes 0600 ~/.grok/gui-web-url, and cleans up on SIGTERM', async () => {
  const { spawn } = require('node:child_process');

  // 1. Auto-generated token -> prints `  open: http://.../#t=<token>` and writes 0600 urlFile
  {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-auto-home-'));
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-auto-cwd-'));
    const urlFile = path.join(tmpHome, '.grok', 'gui-web-url');
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'web/server.js'), '--cwd', tmpCwd, '--port', '0'],
      { env: Object.assign({}, process.env, { HOME: tmpHome, PATH: '' }), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    try {
      await waitFor(() => stdout.includes('  open: http://') && fs.existsSync(urlFile), 5000);
      assert.ok(stdout.includes('/#t='), 'startup stdout must emit #t= fragment URL for auto-generated token');
      assert.ok(!stdout.includes('/?t='), 'startup stdout must not emit ?t= query URL');
      const fileContent = fs.readFileSync(urlFile, 'utf8').trim();
      assert.match(fileContent, /^http:\/\/127\.0\.0\.1:\d+\/#t=[0-9a-f]+$/);
      assert.ok(stdout.includes(fileContent));
      assert.equal(fs.statSync(urlFile).mode & 0o777, 0o600);
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
      assert.equal(fs.existsSync(urlFile), false, 'gui-web-url should be unlinked on SIGTERM');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }

  // 2. Explicit --token -> suppresses `open:` URL and token from stdout AND omits #t= from 0600 urlFile
  {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-frag-home-'));
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-frag-cwd-'));
    const urlFile = path.join(tmpHome, '.grok', 'gui-web-url');
    const token = 'cli-fragment-secret-token-9999';
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'web/server.js'), '--cwd', tmpCwd, '--port', '0', '--token', token],
      { env: Object.assign({}, process.env, { HOME: tmpHome, PATH: '' }), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    try {
      await waitFor(() => stdout.includes('  bind: 127.0.0.1:') && fs.existsSync(urlFile), 5000);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(stdout.includes(token), false, 'startup stdout must not log explicit --token secret');
      assert.equal(stdout.includes('open:'), false, 'startup stdout must omit open: URL when --token is explicit');
      const fileContent = fs.readFileSync(urlFile, 'utf8').trim();
      assert.match(fileContent, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      assert.equal(fileContent.includes(token), false, 'gui-web-url must omit #t=<token> when --token is explicit');
      assert.equal(fs.statSync(urlFile).mode & 0o777, 0o600);
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
      assert.equal(fs.existsSync(urlFile), false, 'gui-web-url should be unlinked on SIGTERM');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }

  // 3. Explicit --token-file -> suppresses token from BOTH stdout and ~/.grok/gui-web-url
  {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-tf-home-'));
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-tf-cwd-'));
    const tokFile = path.join(tmpHome, 'secret.token');
    const urlFile = path.join(tmpHome, '.grok', 'gui-web-url');
    const token = 'file-based-secret-token-8888';
    fs.writeFileSync(tokFile, token + '\n', { mode: 0o600 });
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'web/server.js'), '--cwd', tmpCwd, '--port', '0', '--token-file', tokFile],
      { env: Object.assign({}, process.env, { HOME: tmpHome, PATH: '' }), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    try {
      await waitFor(() => stdout.includes('  bind: 127.0.0.1:') && fs.existsSync(urlFile), 5000);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(stdout.includes(token), false);
      const fileContent = fs.readFileSync(urlFile, 'utf8').trim();
      assert.match(fileContent, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      assert.equal(fileContent.includes(token), false, 'gui-web-url must omit #t=<token> when --token-file is explicit');
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }
});

test('pwa/v0.8.2: version parity (package.json, web/package.json, sw.js), non-pair /api/* rate limit, session TTL/logout/SSE teardown, and push-SSRF allowlist', async () => {
  // 1. Version parity across package.json, web/package.json, and sw.js
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const webPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/package.json'), 'utf8'));
  const swSrc = fs.readFileSync(path.join(ROOT, 'web/public/sw.js'), 'utf8');
  assert.equal(webPkg.version, rootPkg.version, 'web/package.json version must match root package.json');
  assert.ok(swSrc.includes(`'grok-build-shell-v${rootPkg.version}'`), `sw.js CACHE_NAME must match grok-build-shell-v${rootPkg.version}`);

  // 2. Push-SSRF allowlist unit + HTTP checks
  const validSubs = [
    'https://web.push.apple.com/Q123',
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/xyz',
    'https://wns2-bl2p.notify.windows.com/w/?token=1',
    'https://fcm.googleapis.com:443/fcm/send/abc',
  ];
  for (const ep of validSubs) {
    assert.equal(webMod.isValidPushSubscription({ endpoint: ep, keys: { p256dh: 'p', auth: 'a' } }), true, `expected valid push endpoint: ${ep}`);
  }
  const rejectedSubs = [
    'https://push.example/ok',
    'https://127.0.0.1/push',
    'https://[::1]/push',
    'https://169.254.169.254/latest/meta-data/',
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://fcm.googleapis.com.evil.com/push',
    'https://evil-fcm.googleapis.com/push',
    'https://push.apple.com/bare-apex',
    'http://fcm.googleapis.com/insecure',
  ];
  for (const ep of rejectedSubs) {
    assert.equal(webMod.isValidPushSubscription({ endpoint: ep, keys: { p256dh: 'p', auth: 'a' } }), false, `expected rejected SSRF push endpoint: ${ep}`);
  }

  // 3. Rate limiting across non-pair /api/* endpoints + session TTL + CSRF-protected /api/auth/logout + SSE teardown
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v82-sec-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v82-sec-c-'));
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'v82-super-secret-token-9999',
    trustProxy: true,
    sessionTtlMs: 180,
    maxSessions: 2,
    spawn: () => makeFakeProc(),
  });
  const port = await app.start(0, 0);
  try {
    // 3a. 10 failed auth attempts on non-pair /api/* routes (status/message/events/session) trigger 429 on 11th request!
    for (let i = 0; i < 10; i++) {
      const target = i % 3 === 0 ? '/api/status' : (i % 3 === 1 ? '/api/auth/session' : '/api/events');
      const r = await httpReq(port, {
        path: target,
        headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '100.64.9.9', 'X-Grok-Token': `wrong-${i}` },
      });
      assert.ok(r.status === 401 || r.status === 403, `failed attempt ${i} on ${target} must be 401/403, got ${r.status}`);
    }
    const blocked = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '100.64.9.9', 'X-Grok-Token': app.token },
    });
    assert.equal(blocked.status, 429, 'non-pair /api/* brute force must trigger 429 across all /api/* endpoints');
    assert.ok(Number(blocked.headers['retry-after']) >= 1);

    // 3b. Push SSRF rejected over HTTP with 400
    const badPushRes = await httpReq(port, {
      method: 'POST',
      path: '/api/push/subscribe',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://169.254.169.254/metadata', keys: { p256dh: 'p1', auth: 'a1' } }),
    });
    assert.equal(badPushRes.status, 400);

    // 3c. CSRF-protected POST /api/auth/logout revokes session, clears cookies, and closes SSE stream
    const pair1 = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    assert.equal(pair1.status, 200);
    const { csrfToken: csrf1 } = JSON.parse(pair1.body);
    const cookies1 = extractCookies(pair1.headers['set-cookie']);

    let sse1Ended = false;
    const sse1 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { sse1Ended = true; });
        resolve({ res, close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });

    // Missing CSRF on logout -> 403
    const badLogout = await httpReq(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header },
    });
    assert.equal(badLogout.status, 403, 'POST /api/auth/logout must enforce X-Grok-CSRF under cookie auth');

    // Valid CSRF logout -> 200, Max-Age=0 cookies, SSE closed, cookie invalidated!
    const okLogout = await httpReq(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header, 'X-Grok-CSRF': csrf1 },
    });
    assert.equal(okLogout.status, 200);
    const clearCookies = extractCookies(okLogout.headers['set-cookie']);
    assert.ok(clearCookies.raw.some((c) => c.startsWith('grok_sid=;') && /Max-Age=0/i.test(c)));
    await waitFor(() => sse1Ended === true, 1500);
    sse1.close();

    const afterLogout = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header },
    });
    assert.equal(afterLogout.status, 401, 'revoked session cookie must be rejected after logout');

    // 3d. Session eviction (maxSessions=2) closes evicted session's SSE stream
    const pairA = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    const cookiesA = extractCookies(pairA.headers['set-cookie']);
    let sseAEnded = false;
    const sseA = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiesA.header },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { sseAEnded = true; });
        resolve({ res, close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
    // Create 2 more sessions -> evicts session A (maxSessions=2)
    await httpReq(port, { method: 'POST', path: '/api/auth', headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) });
    await httpReq(port, { method: 'POST', path: '/api/auth', headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) });
    await waitFor(() => sseAEnded === true, 1500);
    sseA.close();

    // 3e. Session TTL expiration rejects cookie and closes SSE stream
    const pairTtl = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    const cookiesTtl = extractCookies(pairTtl.headers['set-cookie']);
    let sseTtlEnded = false;
    const sseTtl = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiesTtl.header },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { sseTtlEnded = true; });
        resolve({ res, close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise((r) => setTimeout(r, 230));
    const expiredStatus = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookiesTtl.header },
    });
    assert.equal(expiredStatus.status, 401, 'expired session must return 401');
    await waitFor(() => sseTtlEnded === true, 1500);
    sseTtl.close();
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/bridge.js: pairDialog cancel guard, synchronous Notification.requestPermission with busy guard, and debounced iOS foreground reconnects', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8');

  // 1. #pairDialog blocks cancel while !authReady, and foreground reconnect burst collapses to 1 EventSource
  const docListeners = {};
  const winListeners = {};
  const esUrls = [];
  const esInstances = [];
  let cancelPrevented = false;
  const pairEls = {
    pairDialog: {
      open: false,
      _ls: {},
      classList: { add() {}, remove() {} },
      showModal() { this.open = true; },
      close() { this.open = false; },
      addEventListener(ev, fn) { this._ls[ev] = fn; },
    },
    pairTokenInput: { value: '', _ls: {}, focus() {}, addEventListener(ev, fn) { this._ls[ev] = fn; } },
    pairSubmit: { _ls: {}, addEventListener(ev, fn) { this._ls[ev] = fn; } },
    pairError: { textContent: '', classList: { add() {}, remove() {} } },
    alertsBtn: {
      disabled: false,
      _ls: {},
      _attrs: {},
      classList: { add() {}, remove() {} },
      setAttribute(k, v) { this._attrs[k] = v; },
      addEventListener(ev, fn) { this._ls[ev] = fn; },
    },
  };

  const callOrder = [];
  let resolvePerm;
  const fakeSub = { endpoint: 'https://web.push.apple.com/sub1', toJSON: () => ({ endpoint: 'https://web.push.apple.com/sub1', keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => {} };
  let subscribed = false;

  const sandbox = {
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Uint8Array,
    Notification: {
      permission: 'default',
      requestPermission: () => {
        callOrder.push('requestPermission');
        return new Promise((r) => { resolvePerm = r; });
      },
    },
    navigator: {
      serviceWorker: {
        register: async () => ({
          pushManager: {
            getSubscription: async () => {
              callOrder.push('getSubscription');
              return subscribed ? fakeSub : null;
            },
            subscribe: async () => {
              callOrder.push('subscribe');
              subscribed = true;
              return fakeSub;
            },
          },
        }),
      },
    },
    EventSource: class {
      constructor(u) { this.url = u; this.readyState = 1; esUrls.push(u); esInstances.push(this); }
      close() { this.readyState = 2; }
    },
    document: {
      cookie: '',
      visibilityState: 'visible',
      getElementById: (id) => pairEls[id] || null,
      addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    },
    fetch: async (url) => {
      if (url === '/api/auth/session' && !esInstances.length && !pairEls.pairDialog.open) {
        return { ok: false, status: 401, json: async () => ({ ok: false }) };
      }
      if (url === '/api/auth') return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'c-sync' }) };
      if (url === '/api/auth/session') return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'cookie', csrfToken: 'c-sync' }) };
      if (url === '/api/push/vapid-public-key') return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true, publicKey: 'BElfakeVapidKey' }) };
      if (url === '/api/push/subscribe') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: {
      PushManager: function () {},
      addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
      open() {},
    },
    setTimeout,
    clearTimeout,
  };
  sandbox.PushManager = sandbox.window.PushManager;
  vm.runInNewContext(bridgeSrc, sandbox, { filename: 'web/public/bridge.js' });
  sandbox.window.acquireVsCodeApi();

  await waitFor(() => pairEls.pairDialog.open === true);
  // While !authReady, cancel event on #pairDialog MUST call preventDefault()
  pairEls.pairDialog._ls.cancel({ preventDefault: () => { cancelPrevented = true; } });
  assert.equal(cancelPrevented, true, 'pairDialog cancel must be prevented while !authReady');

  // Complete pairing -> connects SSE & initializes push UI
  pairEls.pairTokenInput.value = 'valid-token-for-bridge-test';
  pairEls.pairSubmit._ls.click();
  await waitFor(() => esUrls.length === 1 && typeof pairEls.alertsBtn._ls.click === 'function');

  // Burst of visibilitychange + pageshow + online within <500ms collapses into 1 reconnect!
  esInstances[0].onmessage({ lastEventId: 'b9:0:4', data: JSON.stringify({ type: 'state', state: { busy: false } }) });
  (docListeners.visibilitychange || []).forEach((fn) => fn());
  (winListeners.pageshow || []).forEach((fn) => fn({ persisted: true }));
  (winListeners.online || []).forEach((fn) => fn());
  assert.equal(esUrls.length, 2, 'iOS wake burst (visibilitychange + pageshow + online) must debounce to 1 reconnect');

  // togglePushSubscription calls Notification.requestPermission() synchronously BEFORE pushManager, and ignores rapid double-clicks
  callOrder.length = 0;
  const p1 = pairEls.alertsBtn._ls.click();
  // Immediately synchronously after click, requestPermission MUST already have been invoked (before getSubscription/subscribe!)
  assert.deepEqual(callOrder, ['requestPermission'], 'Notification.requestPermission must run synchronously on click before pushManager awaits');
  assert.equal(pairEls.alertsBtn.disabled, true, 'alerts button should be disabled while pushBusy');
  // Rapid second click while in-flight is ignored by pushBusy guard
  const p2 = pairEls.alertsBtn._ls.click();
  assert.deepEqual(callOrder, ['requestPermission'], 'rapid second click must be ignored by pushBusy guard');
  resolvePerm('granted');
  await Promise.all([p1, p2]);
  assert.deepEqual(callOrder, ['requestPermission', 'getSubscription', 'subscribe']);
  assert.equal(pairEls.alertsBtn.disabled, false);
});

test('pwa/v0.8.2 edge cases: mixed publicOrigin scheme downgrade, isRequestHttps loopback check, expired SSE push block, Bearer+cookie logout revocation, case-insensitive bearer, and bridge pageshow/onerror races', async () => {
  // 1. Mixed publicOrigins + custom port http:// scheme downgrade MUST be rejected
  assert.equal(
    webMod.isAllowedOrigin(
      'http://box.tailnet.ts.net:8765',
      'box.tailnet.ts.net:8765',
      new Set(['box.tailnet.ts.net', 'lan.local']),
      new Set(['https://box.tailnet.ts.net', 'http://lan.local:8765'])
    ),
    false,
    'http:// downgrade on custom port for an https:// publicOrigin hostname must be rejected even with mixed http:// publicOrigins'
  );
  assert.equal(
    webMod.isAllowedOrigin(
      'http://box.tailnet.ts.net',
      'box.tailnet.ts.net',
      new Set(['box.tailnet.ts.net', 'lan.local']),
      new Set(['https://box.tailnet.ts.net:8443', 'http://lan.local:8765'])
    ),
    false,
    'http:// downgrade on default port for an https://host:port publicOrigin hostname must be rejected'
  );
  assert.equal(
    webMod.isAllowedOrigin(
      'http://lan.local:8765',
      'lan.local:8765',
      new Set(['box.tailnet.ts.net', 'lan.local']),
      new Set(['https://box.tailnet.ts.net', 'http://lan.local:8765'])
    ),
    true,
    'explicitly listed http:// publicOrigin remains allowed'
  );

  // 2. isRequestHttps verifies loopback remoteAddress and rightmost X-Forwarded-Proto
  assert.equal(
    webMod.isRequestHttps({ socket: { remoteAddress: '192.168.1.50' }, headers: { 'x-forwarded-proto': 'https' } }, true),
    false,
    'non-loopback remoteAddress must never be trusted for X-Forwarded-Proto'
  );
  assert.equal(
    webMod.isRequestHttps({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'http, https' } }, true),
    true,
    'loopback remoteAddress with rightmost X-Forwarded-Proto=https must be treated as HTTPS'
  );
  assert.equal(
    webMod.isRequestHttps({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-proto': 'https, http' } }, true),
    false,
    'loopback remoteAddress with rightmost X-Forwarded-Proto=http must NOT be treated as HTTPS'
  );
  assert.equal(
    webMod.isRequestHttps({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'https' } }, false),
    false,
    'without trustProxy, X-Forwarded-Proto must be ignored'
  );

  // 3. Server HTTP checks: case-insensitive Bearer, Bearer+Cookie logout revocation, and expired SSE receives ZERO broadcasts
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v82-edge-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v82-edge-c-'));
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'edge-case-secret-token-4444',
    sessionTtlMs: 140,
    logger: { info() {}, warn() {}, error() {} },
    spawn: () => makeFakeProc(),
  });
  const port = await app.start(0, 0);
  try {
    // 3a. Lowercase `bearer` accepted per RFC 7235
    const bearerRes = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `bearer ${app.token}` },
    });
    assert.equal(bearerRes.status, 200, 'case-insensitive Authorization: bearer must succeed');

    // 3b. POST /api/auth/logout with BOTH Authorization: Bearer AND Cookie: grok_sid revokes the cookie session & closes its SSE
    const pair1 = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    const cookies1 = extractCookies(pair1.headers['set-cookie']);
    let sse1Ended = false;
    const sse1 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { sse1Ended = true; });
        resolve({ close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
    const hybridLogout = await httpReq(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${app.token}`, Cookie: cookies1.header },
    });
    assert.equal(hybridLogout.status, 200);
    await waitFor(() => sse1Ended === true, 1500);
    sse1.close();
    const afterHybridLogout = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookies1.header },
    });
    assert.equal(afterHybridLogout.status, 401, 'Bearer+Cookie logout must revoke the server-side grok_sid session');

    // 3c. Expired cookie session SSE is closed BEFORE receiving any post-expiry broadcast (no 15s ping wait!)
    const pair2 = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token }),
    });
    const cookies2 = extractCookies(pair2.headers['set-cookie']);
    let postExpiryData = '';
    let sse2Ended = false;
    const sse2 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookies2.header },
      }, (res) => {
        res.setEncoding('utf8');
        let initialDone = false;
        res.on('data', (chunk) => {
          if (initialDone) postExpiryData += chunk;
          if (chunk.includes('"type":"transcript"')) initialDone = true;
        });
        res.on('end', () => { sse2Ended = true; });
        resolve({ close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise((r) => setTimeout(r, 180));
    app.handleMessage({ type: 'signIn' });
    await waitFor(() => sse2Ended === true, 1500);
    sse2.close();
    assert.equal(postExpiryData.includes('grok login'), false, 'expired SSE stream must never receive post-expiry broadcasts');
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }

  // 4. bridge.js: non-persisted initial pageshow leaves CONNECTING EventSource intact, and stale onerror 401 probe cannot clobber re-paired session
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8');
  const winL = {};
  const docL = {};
  const esList = [];
  let resolveStaleProbe = null;
  let sessionCallCount = 0;
  const pairDlg = {
    open: false,
    _ls: {},
    classList: { add() {}, remove() {} },
    showModal() { this.open = true; },
    close() { this.open = false; },
    addEventListener(ev, fn) { this._ls[ev] = fn; },
  };
  const pairInp = { value: '', _ls: {}, focus() {}, addEventListener(ev, fn) { this._ls[ev] = fn; } };
  const pairSub = { _ls: {}, addEventListener(ev, fn) { this._ls[ev] = fn; } };
  const els = { pairDialog: pairDlg, pairTokenInput: pairInp, pairSubmit: pairSub, pairError: { textContent: '', classList: { add() {}, remove() {} } } };
  const sb = {
    location: { search: '', pathname: '/', hash: '#t=initial-token-123456' },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    EventSource: class {
      constructor(u) { this.url = u; this.readyState = 0; esList.push(this); }
      close() { this.readyState = 2; }
    },
    document: {
      cookie: '',
      visibilityState: 'visible',
      getElementById: (id) => els[id] || null,
      addEventListener: (e, f) => { (docL[e] ||= []).push(f); },
    },
    fetch: async (url) => {
      if (url === '/api/auth') return { ok: true, status: 200, json: async () => ({ ok: true, csrfToken: 'c-edge' }) };
      if (url === '/api/auth/session') {
        sessionCallCount++;
        if (sessionCallCount === 2) {
          // Slow stale probe triggered by onerror on ES #1
          return new Promise((r) => { resolveStaleProbe = r; });
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'cookie', csrfToken: 'c-edge' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    window: { addEventListener: (e, f) => { (winL[e] ||= []).push(f); }, open() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sb, { filename: 'web/public/bridge.js' });
  sb.window.acquireVsCodeApi();
  await waitFor(() => esList.length === 1);
  assert.equal(esList[0].readyState, 0);
  // Non-persisted initial pageshow while ES is CONNECTING must NOT close ES #1!
  (winL.pageshow || []).forEach((fn) => fn({ persisted: false }));
  assert.equal(esList.length, 1, 'non-persisted pageshow must not kill a CONNECTING EventSource');
  assert.equal(esList[0].readyState, 0);

  // Trigger closed onerror on ES #1 -> kicks off slow session probe; reconnect via visibilitychange BEFORE probe resolves
  esList[0].readyState = 2;
  esList[0].onerror();
  await waitFor(() => typeof resolveStaleProbe === 'function');
  (docL.visibilitychange || []).forEach((fn) => fn());
  assert.equal(esList.length, 2, 'reconnectNow creates ES #2');
  resolveStaleProbe({ ok: false, status: 401, json: async () => ({ ok: false }) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pairDlg.open, false, 'stale onerror 401 probe from ES #1 must not pop up #pairDialog over active ES #2');
});

test('pwa/v0.8.3: unpaired cold boot without grok_csrf fires zero /api/auth/session, zero POST /api/message, zero 401/403s, credential-less session probes never burn rate limit, and post-pair flushes listMcp', async () => {
  const { makeMinimalDom } = require('./helpers');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v83-cold-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v83-cold-c-'));
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'v83-cold-boot-secret-token-99',
    trustWorkspace: true,
    trustProxy: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    spawn: (_bin, args) => {
      const p = makeFakeProc();
      if (args[0] === 'mcp' && args[1] === 'list') {
        setImmediate(() => {
          p.stdout.emit('data', '  blender: /usr/bin/blender-mcp\n');
          p.exitCode = 0;
          p.emit('close', 0, null);
        });
      }
      return p;
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  const port = await app.start(0, 0);
  try {
    // 0. Server-side check: 12 credential-less GET /api/auth/session probes never burn rate-limit strikes (0 429s)
    for (let i = 0; i < 12; i++) {
      const probeRes = await httpReq(port, {
        path: '/api/auth/session',
        headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '100.64.22.22' },
      });
      assert.equal(probeRes.status, 401, `credential-less probe ${i} must return 401, never 429`);
    }
    const stillAllowed = await httpReq(port, {
      path: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '100.64.22.22', 'X-Grok-Token': app.token },
    });
    assert.equal(stillAllowed.status, 200, 'credential-less /api/auth/session probes must not burn auth rate limit');

    const dom = makeMinimalDom([
      'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
      ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
      'statsLabel', 'authDot', 'hint', ['newChat', 'button'], ['history', 'button'],
      ['settings', 'button'], ['signIn', 'button'], 'queueRow', 'ctxbar', 'ctxbarfill', 'ctxbarlabel',
      'mcpList', 'mcpSummary', 'mcpEmpty', ['mcpToggle', 'button'], ['mcpBtn', 'button'],
      ['mcpRefresh', 'button'], ['mcpSave', 'button'],
      'codeBlock', 'codeSummary', 'codeBody', ['codeToggle', 'button'], ['codeRefresh', 'button'], ['codeSearch', 'button'],
      ['pairDialog', 'dialog'], ['pairTokenInput', 'input'], ['pairSubmit', 'button'], 'pairError',
    ], { location: { protocol: 'http:', origin: `http://127.0.0.1:${port}`, search: '', pathname: '/', hash: '' } });

    let cookieHeader = '';
    let liveEs = null;
    const fetchLog = [];
    dom.sandbox.URLSearchParams = URLSearchParams;
    dom.sandbox.history = { replaceState() {} };
    dom.sandbox.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    dom.sandbox.localStorage = { getItem: () => null, setItem() {} };
    dom.sandbox.EventSource = class {
      constructor(u) { this.url = u; this.readyState = 0; liveEs = this; }
      close() { this.readyState = 2; }
    };
    dom.sandbox.fetch = async (urlPath, init = {}) => {
      const hdrs = Object.assign({ Host: `127.0.0.1:${port}` }, cookieHeader ? { Cookie: cookieHeader } : {}, init.headers || {});
      const r = await httpReq(port, { method: init.method || 'GET', path: urlPath, headers: hdrs, body: init.body });
      if (r.headers['set-cookie']) {
        const parsed = extractCookies(r.headers['set-cookie']);
        cookieHeader = parsed.header;
        if (parsed.map.grok_csrf) dom.doc.cookie = `grok_csrf=${parsed.map.grok_csrf}`;
      }
      fetchLog.push({ method: init.method || 'GET', url: urlPath, status: r.status, body: init.body || '' });
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.body) };
    };

    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8'), dom.sandbox, { filename: 'web/public/bridge.js' });
    dom.sandbox.acquireVsCodeApi = dom.sandbox.window.acquireVsCodeApi;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8'), dom.sandbox, { filename: 'media/chat.js' });

    await waitFor(() => dom.byId.get('pairDialog').open === true);
    await new Promise((r) => setTimeout(r, 40));

    // Unpaired cold boot without grok_csrf MUST fire ZERO /api/auth/session, ZERO POST /api/message, ZERO 401/403s!
    assert.equal(fetchLog.some((f) => f.url === '/api/auth/session'), false, `unpaired load without grok_csrf must fire ZERO /api/auth/session: ${JSON.stringify(fetchLog)}`);
    assert.equal(fetchLog.some((f) => f.url === '/api/message'), false, `unpaired load must fire ZERO POST /api/message: ${JSON.stringify(fetchLog)}`);
    assert.equal(fetchLog.some((f) => f.status === 401 || f.status === 403), false, `unpaired load must produce ZERO 401/403 responses: ${JSON.stringify(fetchLog)}`);
    assert.equal(dom.byId.get('pairError').textContent, '', 'unpaired load must not overwrite #pairError with forbidden');

    // Submit valid token -> pairs, creates CONNECTING EventSource (readyState=0), still holds queued listMcp until onopen!
    dom.byId.get('pairTokenInput').value = app.token;
    dom.byId.get('pairSubmit').dispatch('click');
    await waitFor(() => liveEs !== null);
    assert.equal(dom.byId.get('pairDialog').open, false);
    assert.equal(fetchLog.some((f) => f.url === '/api/message'), false, 'queued listMcp must wait for SSE onopen');

    // Fire SSE onopen -> flushes queued listMcp cleanly with HTTP 200!
    liveEs.readyState = 1;
    liveEs.onopen();
    await waitFor(() => fetchLog.some((f) => f.url === '/api/message' && f.status === 200));
    const msgCalls = fetchLog.filter((f) => f.url === '/api/message');
    assert.equal(msgCalls.length, 1);
    assert.equal(JSON.parse(msgCalls[0].body).type, 'listMcp');
    assert.equal(fetchLog.some((f) => f.status === 403), false);
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('pwa/v0.8.4: cookie+CSRF POST /api/message for /search, codeStatus/codeRefresh/codeSearch/setEmbeddings/webPrefs/saveMcpSelection, --mode lock & !trustWorkspace 403, single-use SSE ticket, stale codeStatus re-probe, and multiline slash preservation', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v84-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v84-cwd-'));

  // 1. Fail closed on elevated --mode without --trust-workspace
  assert.throws(
    () => parseCliArgs(['--mode=bypassPermissions']),
    /Refusing elevated --mode/
  );
  assert.throws(
    () => createWebServer({ homeDir: tmpHome, cwd: tmpCwd, token: 'v84-mode-fail-0001', mode: 'auto', trustWorkspace: false }),
    /Refusing elevated mode/
  );

  // 2. Untrusted server defaults to `plan` and refuses elevated modes with HTTP 403 (code: workspace_untrusted)
  const untrustedApp = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'v84-untrusted-tok-1234',
    trustWorkspace: false,
    spawn: () => makeFakeProc(),
    logger: { info() {}, warn() {}, error() {} },
  });
  const untrustedPort = await untrustedApp.start(0, 0);
  try {
    assert.equal(untrustedApp.snapshot().mode, 'plan', 'untrusted web server must default to read-only plan mode');
    const authRes = await httpReq(untrustedPort, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${untrustedPort}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: untrustedApp.token }),
    });
    const ck = extractCookies(authRes.headers['set-cookie']);
    const csrf = JSON.parse(authRes.body).csrfToken;
    for (const mode of ['bypassPermissions', 'acceptEdits', 'auto']) {
      const r = await httpReq(untrustedPort, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${untrustedPort}`, Cookie: ck.header, 'X-Grok-CSRF': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'setMode', mode }),
      });
      assert.equal(r.status, 403, `untrusted server must reject setMode(${mode}) with 403`);
      assert.equal(JSON.parse(r.body).code, 'workspace_untrusted');
      assert.equal(untrustedApp.snapshot().mode, 'plan');
    }
    const yoloRes = await httpReq(untrustedPort, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${untrustedPort}`, Cookie: ck.header, 'X-Grok-CSRF': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'send', text: '/always-approve' }),
    });
    assert.equal(yoloRes.status, 403);
    assert.equal(untrustedApp.snapshot().mode, 'plan');
  } finally {
    await untrustedApp.shutdown();
  }

  // 3. Trusted server with explicit --mode=acceptEdits locks mode server-side + exercises cookie+CSRF endpoints, SSE ticket, stale codeStatus re-probe, and multiline /plan!
  let proxyUp = false;
  let describeFreshCount = 0;
  let refreshCount = 0;
  let searchCalls = [];
  const mcpState = { blender: true, github: false };
  const spawnedTurns = [];
  const semanticFake = {
    async describeTarget(_abs, _root, deps) {
      if (deps && deps.freshProxy) describeFreshCount += 1;
      return {
        ok: true,
        proxyUp,
        proxyHealth: proxyUp ? { up: true, ok: true, model: 'qwen/qwen3-embedding-8b', dim: 1024, cached: 500 } : { up: false, ok: false },
        ready: proxyUp,
        name: 'workspace',
        root: tmpCwd,
        source: proxyUp ? 'local' : '',
        blocks: proxyUp ? 15 : 0,
        summary: proxyUp ? '15 blocks' : 'Embedding proxy is down. Search is unavailable.',
        detail: '',
        hint: proxyUp ? '[Code search] ready\n\n' : '',
      };
    },
    async listKiloDatabases() {
      return { ok: true, databases: [{ dbName: 'demo-db', dim: 1024, blocks: 99, compatible: true, ready: true }] };
    },
    async queryIndex(_abs, _root, q, deps) {
      searchCalls.push({ q, deps });
      return {
        ok: true,
        notice: '0.880  src/app.js:10-20\n       function boot() {}',
        results: [{ score: 0.88, file: 'src/app.js', startLine: 10, endLine: 20, preview: 'function boot() {}' }],
        source: 'local',
      };
    },
    async beginIndex(_abs, _root, deps) {
      refreshCount += 1;
      return { ok: true, name: 'workspace', notice: `Indexing (forceLocal=${Boolean(deps && deps.forceLocal)})`, promise: Promise.resolve({ ok: true, notice: 'Done.' }) };
    },
    isIndexing: () => false,
    dispose: () => Promise.resolve(),
  };

  const lockedApp = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'v84-trusted-locked-tok',
    trustWorkspace: true,
    mode: 'acceptEdits',
    hasExplicitMode: true,
    semantic: semanticFake,
    logger: { info() {}, warn() {}, error() {} },
    spawn: (_bin, args) => {
      const p = makeFakeProc();
      if (args[0] === 'mcp') {
        setImmediate(() => {
          if (args[1] === 'list') {
            p.stdout.emit('data', `  blender: /bin/blender${mcpState.blender ? '' : ' (disabled)'}\n  github: /bin/gh${mcpState.github ? '' : ' (disabled)'}\n`);
          } else if (args[1] === 'enable' || args[1] === 'disable') {
            mcpState[args[2]] = args[1] === 'enable';
          }
          p.exitCode = 0;
          p.emit('close', 0, null);
        });
      } else if (args.includes('-p')) {
        spawnedTurns.push({ args, proc: p });
        setImmediate(() => {
          p.exitCode = 0;
          p.emit('close', 0, null);
        });
      }
      return p;
    },
  });
  const port = await lockedApp.start(0, 0);
  try {
    const authRes = await httpReq(port, {
      method: 'POST',
      path: '/api/auth',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: lockedApp.token }),
    });
    const ck = extractCookies(authRes.headers['set-cookie']);
    const csrf = JSON.parse(authRes.body).csrfToken;
    const postMsg = (payload) => httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        Cookie: ck.header,
        'X-Grok-CSRF': csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    // 3a. Single-use POST /api/events/ticket works ONCE and fails on reuse!
    const tRes = await httpReq(port, {
      method: 'POST',
      path: '/api/events/ticket',
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'X-Grok-Token': lockedApp.token },
    });
    assert.equal(tRes.status, 200);
    const { ticket } = JSON.parse(tRes.body);
    assert.ok(ticket && ticket.length >= 32);

    // Flip proxyUp to true AFTER initial down startup probe -> SSE connect must re-probe fresh because lastCodeStatus.proxyUp was false!
    await waitFor(() => lockedApp.snapshot().mode === 'acceptEdits');
    proxyUp = true;
    const beforeFresh = describeFreshCount;
    const sse = await connectSseRaw(port, `/api/events?ticket=${encodeURIComponent(ticket)}`);
    try {
      await waitFor(() => sse.frames.some((f) => f.data && f.data.type === 'codeStatus' && f.data.proxyUp === true));
      assert.ok(describeFreshCount > beforeFresh, 'SSE connect must re-probe fresh when lastCodeStatus.proxyUp was false');

      // Reusing the same single-use ticket must be rejected (403)!
      const reuseRes = await httpReq(port, {
        path: `/api/events?ticket=${encodeURIComponent(ticket)}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(reuseRes.status, 403, 'single-use SSE ticket must be rejected on second use');

      // 3b. --mode lock rejects setMode, /always-approve, and /auto-review with 403 (code: mode_locked)
      for (const payload of [
        { type: 'setMode', mode: 'bypassPermissions' },
        { type: 'send', text: '/always-approve' },
        { type: 'send', text: '/auto-review' },
      ]) {
        const r = await postMsg(payload);
        assert.equal(r.status, 403, `locked --mode must reject ${JSON.stringify(payload)} with 403`);
        assert.equal(JSON.parse(r.body).code, 'mode_locked');
        assert.equal(lockedApp.snapshot().mode, 'acceptEdits');
      }

      // 3c. Cookie+CSRF POST /api/message for /search, codeStatus, codeRefresh, codeSearch, setEmbeddingsSettings, updateWebPreferences, /settings, saveMcpSelection
      const settingsRes = await postMsg({ type: 'send', text: '/settings' });
      assert.equal(settingsRes.status, 200);
      assert.equal(JSON.parse(settingsRes.body).clientAction.type, 'openWebPreferences');

      const embRes = await postMsg({ type: 'setEmbeddingsSettings', values: { 'embeddings.searchLimit': 15, 'embeddings.autoHint': 'always' } });
      assert.equal(embRes.status, 200);
      assert.equal(lockedApp.snapshot().embeddings.searchLimit, 15);
      assert.equal(lockedApp.snapshot().embeddings.autoHint, 'always');

      const prefsRes = await postMsg({ type: 'updateWebPreferences', values: { timestamps: 'on', showThinking: false } });
      assert.equal(prefsRes.status, 200);
      assert.equal(lockedApp.snapshot().timestamps, 'on');
      assert.equal(lockedApp.snapshot().showThinking, false);

      const searchSlashRes = await postMsg({ type: 'send', text: '/search find boot' });
      assert.equal(searchSlashRes.status, 200);
      await waitFor(() => searchCalls.some((c) => c.q === 'find boot'));
      assert.equal(searchCalls[0].deps.limit, 15);

      const inlineSearchRes = await postMsg({ type: 'codeSearch', question: 'inline query' });
      assert.equal(inlineSearchRes.status, 200);
      await waitFor(() => sse.frames.some((f) => f.data && f.data.type === 'codeSearchResults' && f.data.question === 'inline query'));

      const statusRes = await postMsg({ type: 'codeStatus', fresh: true });
      assert.equal(statusRes.status, 200);

      const refreshRes = await postMsg({ type: 'codeRefresh', forceLocal: true });
      assert.equal(refreshRes.status, 200);
      await waitFor(() => refreshCount >= 1);

      const mcpRes = await postMsg({ type: 'saveMcpSelection', local: { blender: true, github: true } });
      assert.equal(mcpRes.status, 200);
      await waitFor(() => mcpState.github === true);

      // 3d. Multiline `/plan` preserves newlines, indentation, and code fences!
      const multilineCmd = '/plan Fix bug:\n```js\n  const x = 1;\n  return x;\n```';
      const mlRes = await postMsg({ type: 'send', text: multilineCmd });
      assert.equal(mlRes.status, 200);
      await waitFor(() => spawnedTurns.length === 1);
      assert.ok(spawnedTurns[0].proc.stdin.written.includes('```js\n  const x = 1;\n  return x;\n```'), 'multiline slash command must preserve newlines, indentation, and code fences');

      // 3e. updateWebPreferences ignores invalid compactModel/kiloDb and surfaces a notice
      const badPrefRes = await postMsg({ type: 'updateWebPreferences', values: { compactModel: '--bad-flag', 'embeddings.kiloDb': '../escape' } });
      assert.equal(badPrefRes.status, 200);
      assert.equal(lockedApp.snapshot().compactModel, '');
      assert.equal(lockedApp.snapshot().embeddings.kiloDb, '');
      await waitFor(() => sse.frames.some((f) => f.data && f.data.type === 'event' && /Ignored invalid/i.test(f.data.event.text || '')));

      // 3f. POST /api/events/ticket enforces auth rate limit (HTTP 429 + Retry-After after 10 failures)
      let got429 = false;
      for (let i = 0; i < 12; i += 1) {
        const badTick = await httpReq(port, {
          method: 'POST',
          path: '/api/events/ticket',
          headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'X-Grok-Token': 'wrong-token-12345678' },
        });
        if (badTick.status === 429) {
          got429 = true;
          assert.ok(badTick.headers['retry-after'], '429 from /api/events/ticket must include Retry-After');
          break;
        }
      }
      assert.equal(got429, true, 'POST /api/events/ticket must enforce auth rate limiting (429)');
    } finally {
      sse.close();
    }
  } finally {
    await lockedApp.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});
