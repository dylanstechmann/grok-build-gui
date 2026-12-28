'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { ROOT, waitFor, makeFakeProc, makeStubSemantic } = require('./helpers');
const { createWebServer } = require(path.join(ROOT, 'web/server.js'));

function httpReq(port, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: opts.path || '/',
      headers: opts.headers || {},
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function connectSse(port, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: `/api/events?t=${encodeURIComponent(token)}`,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try { events.push(JSON.parse(line.slice(6))); } catch (_) { /* ignore */ }
            }
          }
        }
      });
      resolve({ status: res.statusCode, headers: res.headers, events, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

test('web/server.js: enforces Host, Origin, Content-Type, token, /media/ confinement, and security headers', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-cwd-'));
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'secret-test-token-123',
    spawn: () => makeFakeProc(),
  });
  const port = await app.start(0, 0);
  try {
    // 1. Security headers on index.html and /media/chat.js
    const idx = await httpReq(port, { path: '/', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(idx.status, 200);
    assert.ok(idx.headers['content-security-policy'], 'CSP header required');
    assert.equal(idx.headers['x-frame-options'], 'DENY');
    assert.equal(idx.headers['referrer-policy'], 'no-referrer');
    assert.equal(idx.headers['x-content-type-options'], 'nosniff');

    const mediaOk = await httpReq(port, { path: '/media/chat.js', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(mediaOk.status, 200);

    // 2. /media/ path traversal MUST be blocked (cannot read extension.js or package.json!)
    const trav1 = await httpReq(port, { path: '/media/../extension.js', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(trav1.status, 404, '/media/../extension.js must be blocked');
    const trav2 = await httpReq(port, { path: '/media/%2e%2e/package.json', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(trav2.status, 404, 'encoded /media/%2e%2e/package.json must be blocked');

    // 3. DNS rebinding evil Host rejected
    const badHost = await httpReq(port, { path: '/', headers: { Host: 'evil.example.com' } });
    assert.equal(badHost.status, 403, 'non-loopback Host header must be rejected');

    // 4. Evil Origin and cross-port localhost Origin rejected on POST /api/message
    const badOrigin = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://evil.example.com',
        'X-Grok-Token': app.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(badOrigin.status, 403, 'cross-origin POST must be rejected');

    const crossPortOrigin = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port === 3000 ? 3001 : 3000}`,
        'X-Grok-Token': app.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(crossPortOrigin.status, 403, 'cross-port localhost Origin must be rejected');

    // Forwarded loopback port (Host === Origin host) is allowed
    const forwardedOk = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: 'localhost:9999',
        Origin: 'http://localhost:9999',
        'X-Grok-Token': app.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(forwardedOk.status, 200, 'same-origin forwarded loopback port should be allowed');

    // 5. Missing/wrong token AND query-string ?t= on non-/api/events endpoints are rejected
    const badToken = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': 'wrong', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(badToken.status, 403);

    const queryTokenRejected = await httpReq(port, {
      method: 'POST',
      path: `/api/message?t=${app.token}`,
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(queryTokenRejected.status, 403, '?t= query-string token auth must be rejected on POST /api/message');

    // 6. Missing Content-Type: application/json rejected (CSRF defense)
    const badType = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(badType.status, 415, 'non-JSON Content-Type must be rejected with 415');
  } finally {
    app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('web/server.js: multi-tab ready does not reset other tabs, slash commands are not billed as LLM prompts, models_cache fallback populates ctxbar, auth handles "Not logged in", and shutdown flushes atomic state', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web2-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web2-cwd-'));
  fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.grok', 'models_cache.json'), JSON.stringify({
    models: { 'grok-4.7': { info: { context_window: 200000 } } },
  }));

  const spawned = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'tok-web-parity-1234',
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      if (args[0] === 'models') {
        setImmediate(() => {
          p.stdout.emit('data', 'Not logged in.\n');
          p.exitCode = 0;
          p.emit('close', 0, null);
        });
      }
      return p;
    },
  });
  const port = await app.start(0, 0);
  let tab1 = null;
  let tab2 = null;
  try {
    // 1. Auth "Not logged in" classified as signed-out
    await app.refreshCliInfo();
    assert.equal(app.snapshot().auth, 'signed-out', '"Not logged in" must classify as signed-out');

    // 2. Connect Tab 1 via SSE
    tab1 = await connectSse(port, app.token);
    await waitFor(() => tab1.events.some((e) => e.type === 'transcript'));
    const initialTranscriptCount = tab1.events.filter((e) => e.type === 'transcript').length;
    assert.equal(initialTranscriptCount, 1);

    // 3. Connect Tab 2 and send POST /api/message { type: 'ready' } -> MUST NOT broadcast transcript reset to Tab 1!
    tab2 = await connectSse(port, app.token);
    await waitFor(() => tab2.events.some((e) => e.type === 'transcript'));
    const readyRes = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'X-Grok-Token': app.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(readyRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tab1.events.filter((e) => e.type === 'transcript').length, 1, 'Tab 2 ready must NOT broadcast transcript reset to Tab 1');

    // 4. Web-parity slash commands (/history, /compact, /export, /skills) work locally and NEVER spawn `grok -p` on empty chat!
    const beforeSpawns = spawned.length;
    for (const cmd of ['/history', '/compact', '/export', '/skills']) {
      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'send', text: cmd }),
      });
    }
    assert.equal(spawned.length, beforeSpawns, 'local slash commands must never be billed to grok -p');
    await waitFor(() => tab1.events.some((e) => e.type === 'showHistory'));
    await waitFor(() => tab1.events.filter((e) => e.type === 'event' && e.event.kind === 'addNotice').length >= 3);

    // 5. openFile emits path notice instead of silent drop
    await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'openFile', path: 'src/app.js' }),
    });
    await waitFor(() => tab1.events.some((e) => e.type === 'event' && e.event.kind === 'addNotice' && e.event.text.includes('src/app.js')));

    // 6. Real turn without modelUsage.contextWindow falls back to ~/.grok/models_cache.json!
    await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'setModel', model: 'grok-4.7' }),
    });
    await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'send', text: 'Hello web' }),
    });
    const turnSpawn = await waitFor(() => spawned.find((s) => s.args.includes('-p')));
    turnSpawn.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'web-sid-1', model: 'grok-4.7' }) + '\n');
    turnSpawn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 10000, output_tokens: 1000, cache_read_input_tokens: 9000 } } }) + '\n');
    turnSpawn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'web-sid-1', result: 'Web reply' }) + '\n');
    turnSpawn.proc.exitCode = 0;
    turnSpawn.proc.emit('close', 0, null);

    await waitFor(() => app.snapshot().sessionStats && app.snapshot().sessionStats.contextWindow === 200000);
    assert.equal(app.snapshot().sessionStats.lastContextTokens, 20000);
    assert.equal(Math.round(app.snapshot().sessionStats.contextUsedPercent), 10);

    // 7. shutdown flushes pending debounced per-cwd state atomically to disk with mode 0600
    await app.shutdown();
    const saved = JSON.parse(fs.readFileSync(app.getStateFile(), 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(saved.sessionId, 'web-sid-1');
    const mode = fs.statSync(app.getStateFile()).mode & 0o777;
    assert.equal(mode, 0o600, 'state file should have 0600 permissions');
  } finally {
    if (tab1) tab1.close();
    if (tab2) tab2.close();
    app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('web/public/bridge.js: passes noopener,noreferrer on window.open, surfaces failed POSTs and SSE disconnect/reconnect', async () => {
  const vm = require('node:vm');
  const opened = [];
  const dispatched = [];
  let esInstance = null;
  let fetchMode = 'http500';

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      esInstance = this;
    }
  }
  class FakeMessageEvent {
    constructor(type, init) {
      this.type = type;
      this.data = init && init.data;
    }
  }

  const sandbox = {
    location: { search: '', hash: '#t=tok123' },
    URLSearchParams,
    EventSource: FakeEventSource,
    MessageEvent: FakeMessageEvent,
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => {
      if (fetchMode === 'http500') return { ok: false, status: 500 };
      if (fetchMode === 'reject') throw new Error('ECONNREFUSED');
      return { ok: true, status: 200 };
    },
    window: {
      open: (url, target, features) => opened.push({ url, target, features }),
      dispatchEvent: (ev) => dispatched.push(ev.data),
    },
  };
  const src = fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'web/public/bridge.js' });
  const api = sandbox.window.acquireVsCodeApi();

  // 1. openExternal enforces https?:// and passes noopener,noreferrer
  api.postMessage({ type: 'openExternal', href: 'https://x.ai' });
  api.postMessage({ type: 'openExternal', href: 'javascript:alert(1)' });
  api.postMessage({ type: 'openExternal', href: 'http:evil' });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://x.ai');
  assert.equal(opened[0].features, 'noopener,noreferrer');

  // 2. Failed POST (HTTP 500) surfaces turn_error for `send` with retryPrompt preserved
  dispatched.length = 0;
  api.postMessage({ type: 'send', text: 'important unsent prompt' });
  await waitFor(() => dispatched.some((d) => d.type === 'event' && d.event.kind === 'turn_error'));
  const errEvt = dispatched.find((d) => d.type === 'event' && d.event.kind === 'turn_error').event;
  assert.equal(errEvt.retryPrompt, 'important unsent prompt', 'failed send POST must attach retryPrompt so Retry restores user input');

  // 3. Network failure surfaces notice for non-send
  fetchMode = 'reject';
  dispatched.length = 0;
  api.postMessage({ type: 'stop' });
  await waitFor(() => dispatched.some((d) => d.type === 'event' && d.event.kind === 'addNotice' && /Could not reach/.test(d.event.text)));

  // 4. SSE disconnect/reconnect notices (debounced)
  dispatched.length = 0;
  esInstance.onopen();
  esInstance.onerror();
  esInstance.onerror(); // duplicate error should not spam
  assert.equal(dispatched.filter((d) => d.event && /Disconnected/.test(d.event.text)).length, 1);
  esInstance.onopen();
  assert.equal(dispatched.filter((d) => d.event && /Reconnected/.test(d.event.text)).length, 1);
});

test('web/public/bridge.js v0.8.4: single-use ticket closes on readyState=0 error, policy 403 avoids duplicate turn_error/pairDialog, and failed codeSearch emits codeSearchResults(ok:false)', async () => {
  const vm = require('node:vm');
  const esInstances = [];
  const dispatched = [];
  let pairOpened = false;
  let postResponse = { ok: true, status: 200, json: async () => ({ ok: true }) };
  let ticketSeq = 0;

  class TicketFakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING (standards-compliant initial state)
      this.closed = false;
      esInstances.push(this);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }
  class FakeMessageEvent {
    constructor(_t, init) { this.data = init.data; }
  }

  const sandbox = {
    location: { search: '', hash: '#t=tok-ticket-12345678' },
    URL,
    URLSearchParams,
    EventSource: TicketFakeEventSource,
    MessageEvent: FakeMessageEvent,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { _m: new Map(), getItem(k) { return this._m.get(k) || null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } },
    document: {
      getElementById: (id) => (id === 'pairDialog'
        ? { open: false, showModal() { pairOpened = true; this.open = true; }, close() { this.open = false; } }
        : null),
    },
    fetch: async (url) => {
      if (url === '/api/auth') return { ok: false, status: 500 }; // force token+ticket fallback mode
      if (url === '/api/events/ticket') {
        ticketSeq += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, ticket: `single-use-ticket-${ticketSeq}-abcdef` }) };
      }
      if (url === '/api/auth/session') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === '/api/message') return postResponse;
      return { ok: true, status: 200 };
    },
    window: {
      open: () => {},
      dispatchEvent: (ev) => dispatched.push(ev.data),
    },
  };
  const src = fs.readFileSync(path.join(ROOT, 'web/public/bridge.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'web/public/bridge.js' });
  const api = sandbox.window.acquireVsCodeApi();

  await waitFor(() => esInstances.length === 1);
  assert.match(esInstances[0].url, /ticket=single-use-ticket-1-abcdef/);
  esInstances[0].readyState = 1;
  esInstances[0].onopen();

  // 1. Policy HTTP 403 (`code: 'mode_locked'`) while SSE open MUST NOT open pairDialog or emit duplicate Retry turn_error
  dispatched.length = 0;
  postResponse = {
    ok: false,
    status: 403,
    json: async () => ({ ok: false, code: 'mode_locked', error: 'Permission mode is locked to "plan" by --mode.' }),
  };
  api.postMessage({ type: 'send', text: '/always-approve' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(pairOpened, false, 'policy 403 must not open #pairDialog');
  assert.equal(dispatched.some((d) => d.type === 'event' && d.event.kind === 'turn_error'), false, 'policy 403 over live SSE must not emit bogus Retry turn_error');

  // 2. Failed POST /api/message for codeSearch emits codeSearchResults(ok:false) so UI never freezes on Searching…
  dispatched.length = 0;
  postResponse = { ok: false, status: 500, json: async () => ({ ok: false, error: 'Search backend error' }) };
  api.postMessage({ type: 'codeSearch', question: 'find router' });
  await waitFor(() => dispatched.some((d) => d.type === 'codeSearchResults' && d.ok === false));
  const sr = dispatched.find((d) => d.type === 'codeSearchResults');
  assert.equal(sr.question, 'find router');
  assert.match(sr.notice, /Search backend error/);

  // 3. Single-use ticket EventSource closes immediately on error even when readyState === 0 (CONNECTING)
  esInstances[0].readyState = 0;
  esInstances[0].onerror();
  assert.equal(esInstances[0].closed, true, 'single-use ticket EventSource must close immediately on error even at readyState=0');
});

test('web/server.js: restores sessionStats on restart, clears stale --resume, handles HEAD without body, allows https loopback origin, rejects >1MB POST cleanly, and handles exit-0 result errors', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web3-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web3-cwd-'));
  const stateFile = path.join(tmpHome, '.grok', 'gui-web-state.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({
    [path.resolve(tmpCwd)]: {
      sessionId: 'stale-web-sid',
      transcript: [
        { kind: 'turn_start', prompt: 'Previous turn' },
        { kind: 'result', ok: true, costUsd: 0.02, usage: { input_tokens: 4000, output_tokens: 500 }, lastContextTokens: 4500, contextWindow: 100000 },
      ],
    },
  }));

  const spawned = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    stateFile,
    token: 'tok-web3-12345678',
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      return p;
    },
  });
  const port = await app.start(0, 0);
  try {
    // 1. Restarted server restores sessionStats from saved transcript!
    const snap = app.snapshot();
    assert.ok(snap.sessionStats, 'loadState must reconstruct sessionStats from reloaded transcript');
    assert.equal(snap.sessionStats.turnCount, 1);
    assert.equal(snap.sessionStats.lastContextTokens, 4500);
    assert.equal(snap.sessionStats.contextWindow, 100000);

    // 2. HEAD /media/chat.js returns 200 with empty body
    const headRes = await httpReq(port, { method: 'HEAD', path: '/media/chat.js', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, '', 'HEAD request must return empty body');

    // 3. https loopback origin matching Host is allowed
    const httpsOk = await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: 'localhost:9999', Origin: 'https://localhost:9999', 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(httpsOk.status, 200);

    // 4. >1MB multi-chunk POST returns 413 JSON cleanly without TCP reset or server crash
    const tooBig = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json', Connection: 'close' },
      }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      req.on('error', reject);
      const chunk = 'x'.repeat(600000);
      req.write(chunk);
      req.write(chunk);
      req.end();
    });
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.body, /payload too large/);

    // 5. Stale --resume failure clears sessionId
    await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'send', text: 'Resume me' }),
    });
    const t1 = await waitFor(() => spawned.find((s) => s.args.includes('--resume')));
    t1.proc.stderr.emit('data', 'Error: session not found\n');
    t1.proc.exitCode = 1;
    t1.proc.emit('close', 1, null);
    assert.equal(app.snapshot().sessionId, null, 'stale --resume error must clear sessionId in web server');

    // 6. Exit-0 turn with result.ok=false ("Not logged in") marks signed-out instead of signed-in!
    await httpReq(port, {
      method: 'POST',
      path: '/api/message',
      headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'send', text: 'Exit 0 error' }),
    });
    const t2 = spawned[spawned.length - 1];
    t2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['Not logged in'] }) + '\n');
    t2.proc.exitCode = 0;
    t2.proc.emit('close', 0, null);
    assert.equal(app.snapshot().auth, 'signed-out', 'exit-0 result.ok=false must not fake signed-in');
  } finally {
    app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('web/server.js: historyQueue + deletedHistoryIds prevent refreshCliInfo resurrection, summary cancel clears summarizing synchronously, and keep-alive shutdown is fast', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web4-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web4-cwd-'));
  const histDir = path.join(tmpCwd, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(histDir, 'conv-keep.json'), JSON.stringify({
    id: 'conv-keep',
    title: 'Keep me',
    preview: 'keep',
    createdAt: nowIso,
    updatedAt: nowIso,
    turnCount: 1,
    transcript: [{ kind: 'turn_start', prompt: 'Keep' }],
  }));
  fs.writeFileSync(path.join(histDir, 'conv-del.json'), JSON.stringify({
    id: 'conv-del',
    title: 'Delete me',
    preview: 'del',
    createdAt: nowIso,
    updatedAt: nowIso,
    turnCount: 1,
    transcript: [{ kind: 'turn_start', prompt: 'Delete' }],
  }));

  const spawned = [];
  let releaseModels = null;
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    token: 'tok-web4-12345678',
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      if (args[0] === 'models') {
        releaseModels = () => {
          p.stdout.emit('data', 'Logged in\n* grok-4.7\n');
          p.exitCode = 0;
          p.emit('close', 0, null);
        };
      }
      return p;
    },
  });
  const port = await app.start(0, 0);
  const liveIpc = app.getLiveIpc();
  const keepAliveAgent = new http.Agent({ keepAlive: true });
  try {
    // 1. Load initial history, delete conv-del, then re-present conv-del.json on disk during
    //    syncTrustedDiskHistory() so deletedHistoryIds is genuinely exercised against a live disk file!
    const sse = await connectSse(port, app.token);
    try {
      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'listHistory' }),
      });
      await waitFor(() => sse.events.some((e) => e.type === 'history' && e.entries.length === 2));

      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'deleteHistory', id: 'conv-del' }),
      });
      await waitFor(() => !fs.existsSync(path.join(histDir, 'conv-del.json')));

      // Simulate stale/concurrent file still visible on disk when refreshCliInfo -> syncTrustedDiskHistory scans!
      fs.writeFileSync(path.join(histDir, 'conv-del.json'), JSON.stringify({
        id: 'conv-del',
        title: 'Resurrected Ghost',
        preview: 'ghost',
        createdAt: nowIso,
        updatedAt: new Date(Date.now() + 5000).toISOString(),
        turnCount: 1,
        transcript: [{ kind: 'turn_start', prompt: 'Ghost' }],
      }));

      const refreshP = app.refreshCliInfo();
      await waitFor(() => typeof releaseModels === 'function');
      releaseModels();
      await refreshP;

      const histCountBefore = sse.events.filter((e) => e.type === 'history').length;
      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'listHistory' }),
      });
      await waitFor(() => sse.events.filter((e) => e.type === 'history').length > histCountBefore);
      const latestHist = sse.events.filter((e) => e.type === 'history').pop().entries;
      assert.deepEqual(latestHist.map((e) => e.id), ['conv-keep'], 'deletedHistoryIds must block resurrecting conv-del even when conv-del.json is present on disk during syncTrustedDiskHistory');

      // Attempting loadHistory on a tombstoned id must NOT load or resurrect it
      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'loadHistory', id: 'conv-del' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.notEqual(app.snapshot().activeConversationId, 'conv-del', 'loadHistory must ignore tombstoned deletedHistoryIds');

      // 2. Synchronous summary cancellation in web/server.js prevents 409 on immediate /api/live/send
      await httpReq(port, {
        method: 'POST',
        path: '/api/message',
        headers: { Host: `127.0.0.1:${port}`, 'X-Grok-Token': app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'send', text: 'Seed turn' }),
      });
      const seedTurn = await waitFor(() => spawned.find((s) => s.args.includes('-p') && s.args.includes('streaming-messages-json')));
      seedTurn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'w4-sid', result: 'ok' }) + '\n');
      seedTurn.proc.exitCode = 0;
      seedTurn.proc.emit('close', 0, null);
      await waitFor(() => app.snapshot().busy === false);

      app.handleMessage({ type: 'send', text: '/compact' });
      const sumProc = await waitFor(() => spawned.find((s) => s.args.includes('--max-turns')));
      assert.equal(app.snapshot().summarizing, true);

      // Cancel via live IPC /api/live/stop before sumProc closes
      const stopRes = await httpReq(liveIpc.getPort(), {
        method: 'POST',
        path: '/api/live/stop',
        headers: { Host: `127.0.0.1:${liveIpc.getPort()}`, Authorization: `Bearer ${liveIpc.token}` },
      });
      assert.equal(stopRes.status, 200);
      assert.equal(app.snapshot().summarizing, false, 'web/server.js cancelActiveSummary must clear summarizing synchronously');

      const sendAfterStop = await httpReq(liveIpc.getPort(), {
        method: 'POST',
        path: '/api/live/send',
        headers: {
          Host: `127.0.0.1:${liveIpc.getPort()}`,
          Authorization: `Bearer ${liveIpc.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: 'Turn after cancelled web compact' }),
      });
      assert.equal(sendAfterStop.status, 200, 'immediate /api/live/send after /api/live/stop must not return 409');

      // Late close of cancelled summary must not set compactSeed or clobber running turn
      sumProc.proc.stdout.emit('data', 'STALE WEB SUMMARY');
      sumProc.proc.exitCode = 0;
      sumProc.proc.emit('close', 0, null);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(app.snapshot().hasCompactSeed, false);
      assert.equal(app.snapshot().busy, true);

      const t2 = spawned.filter((s) => s.args.includes('streaming-messages-json'))[1];
      t2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'w4-sid', result: 'done' }) + '\n');
      t2.proc.exitCode = 0;
      t2.proc.emit('close', 0, null);
      await waitFor(() => app.snapshot().busy === false);

      // 2b. forkHistory synchronous `forking` duplicate guard + cancellation clears summarizing synchronously
      await waitFor(() => sse.events.some((e) => e.type === 'history' && e.entries.some((x) => x.sessionId === 'w4-sid' && x.turnCount === 2)));
      const histEventsBeforeFork = sse.events.filter((e) => e.type === 'history');
      const histBeforeFork = histEventsBeforeFork[histEventsBeforeFork.length - 1].entries.length;
      const sumCountBefore = spawned.filter((s) => s.args.includes('--max-turns')).length;
      app.handleMessage({ type: 'forkHistory', id: 'conv-keep' });
      app.handleMessage({ type: 'forkHistory', id: 'conv-keep' }); // duplicate rapid fork must be blocked by `forking` guard!
      const forkSum = await waitFor(() => spawned.filter((s) => s.args.includes('--max-turns'))[sumCountBefore]);
      assert.equal(app.snapshot().summarizing, true);
      await waitFor(() => sse.events.filter((e) => e.type === 'history').length > histEventsBeforeFork.length);
      const histAfterFork = sse.events.filter((e) => e.type === 'history').pop().entries;
      assert.equal(histAfterFork.length, histBeforeFork + 1, 'rapid double forkHistory must create only ONE fork');

      app.handleMessage({ type: 'stop' });
      assert.equal(app.snapshot().summarizing, false, 'stopping forkHistory summary must clear summarizing synchronously');
      forkSum.proc.stdout.emit('data', 'STALE FORK SUMMARY');
      forkSum.proc.exitCode = 0;
      forkSum.proc.emit('close', 0, null);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(app.snapshot().hasCompactSeed, false, 'cancelled fork summary must not set compactSeed');
    } finally {
      sse.close();
    }

    // 3. Keep-alive HTTP socket must not stall shutdown()
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        agent: keepAliveAgent,
        method: 'GET',
        path: '/api/health',
        headers: { Host: `127.0.0.1:${port}` },
      }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
    const t0 = Date.now();
    await app.shutdown();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `web/server shutdown with idle keep-alive socket must complete quickly (took ${elapsed}ms)`);
  } finally {
    keepAliveAgent.destroy();
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('redactSecrets: scrubs #t=, ?t=, token/code/otp params, Bearer, X-Grok-Token, X-Grok-CSRF, and grok_sid/grok_csrf cookies in web/server.js and extension.js', async () => {
  const { redactSecrets } = require(path.join(ROOT, 'lib/cli.js'));
  const { loadExtensionHarness } = require('./helpers');

  const raw = [
    'url=http://127.0.0.1:8765/#t=fragSecret123',
    'sse=/api/events?t=querySecret456&after=1:0:2',
    'oauth=https://example.test/cb?token=tok789&code=code111&otp=222333',
    'Authorization: Bearer bearerSecretAAA.bbb',
    'X-Grok-Token: hdrTokBBB',
    'X-Grok-CSRF: hdrCsrfCCC',
    'Cookie: grok_sid=sidDDD; grok_csrf=csrfEEE; theme=dark',
  ].join(' | ');
  const scrubbed = redactSecrets(raw);

  for (const secret of ['fragSecret123', 'querySecret456', 'tok789', 'code111', '222333', 'bearerSecretAAA', 'hdrTokBBB', 'hdrCsrfCCC', 'sidDDD', 'csrfEEE']) {
    assert.equal(scrubbed.includes(secret), false, `redactSecrets must scrub ${secret}; got: ${scrubbed}`);
  }
  assert.ok(scrubbed.includes('after=1:0:2'), 'non-secret query params must remain intact');
  assert.ok(scrubbed.includes('theme=dark'), 'non-secret cookies must remain intact');

  // Verify extension.js extLogger scrubs secrets written to OutputChannel
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    // Trigger logWarn via setModel with a malicious string containing secrets
    await view.send({ type: 'setModel', model: '-bad Bearer extSecret999 X-Grok-Token: extTok888 #t=extFrag777 grok_sid=extSid666' });
    const allExtLogs = h.logs.map((l) => l.msg).join('\n');
    for (const s of ['extSecret999', 'extTok888', 'extFrag777', 'extSid666']) {
      assert.equal(allExtLogs.includes(s), false, `extension OutputChannel must scrub ${s}`);
    }
    assert.ok(allExtLogs.includes('[REDACTED]'), 'extension OutputChannel should emit [REDACTED] marker');
  } finally {
    h.cleanup();
  }
});

test('web/server.js: loadHistoryEntry synchronizes with historyQueue + loadHistorySeq and clearAllHistory parallelizes bulk deletes', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web5-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web5-cwd-'));
  const histDir = path.join(tmpCwd, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });
  for (let i = 0; i < 16; i++) {
    const id = `conv-bulk-${String(i).padStart(2, '0')}`;
    const ts = new Date(Date.now() - (20 - i) * 1000).toISOString();
    fs.writeFileSync(path.join(histDir, `${id}.json`), JSON.stringify({
      id,
      title: `Bulk ${i}`,
      preview: `msg ${i}`,
      createdAt: ts,
      updatedAt: ts,
      turnCount: 1,
      transcript: [{ kind: 'turn_start', prompt: `Prompt ${i}` }],
    }));
  }

  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    token: 'tok-web5-bulk-1234',
    spawn: () => makeFakeProc(),
  });
  const port = await app.start(0, 0);
  const sse = await connectSse(port, app.token);
  try {
    await waitFor(() => sse.events.some((e) => e.type === 'transcript'));
    app.handleMessage({ type: 'listHistory' });
    await waitFor(() => sse.events.some((e) => e.type === 'history' && e.entries.length === 16));

    // Fire rapid back-to-back loadHistory calls -> loadHistorySeq ensures the last requested entry wins!
    app.handleMessage({ type: 'loadHistory', id: 'conv-bulk-01' });
    app.handleMessage({ type: 'loadHistory', id: 'conv-bulk-15' });
    await waitFor(() => app.snapshot().activeConversationId === 'conv-bulk-15');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(app.snapshot().activeConversationId, 'conv-bulk-15', 'loadHistorySeq must ensure last loadHistory wins');

    // clearAllHistory removes all 16 files on disk cleanly via bounded parallel deletion
    app.handleMessage({ type: 'clearAllHistory' });
    await waitFor(() => fs.readdirSync(histDir).filter((f) => f.endsWith('.json')).length === 0);
    assert.equal(fs.readdirSync(histDir).filter((f) => f.endsWith('.json')).length, 0);
  } finally {
    sse.close();
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('web/server.js & extension.js: superseded forkHistory/forkConversation does not hijack newChat or spawn orphaned summary, and runTurn invalidates stale queued loadHistory', async () => {
  const { loadExtensionHarness } = require('./helpers');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web6-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web6-c-'));
  const histDir = path.join(tmpCwd, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(histDir, 'conv-src.json'), JSON.stringify({
    id: 'conv-src',
    title: 'Source Chat',
    preview: 'hello',
    createdAt: nowIso,
    updatedAt: nowIso,
    turnCount: 1,
    transcript: [{ kind: 'turn_start', prompt: 'Hello source' }],
  }));

  let summarySpawns = 0;
  const turnProcs = [];
  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    token: 'tok-web6-fork-1234',
    logger: { info() {}, warn() {}, error() {} },
    spawn: (_bin, args) => {
      const p = makeFakeProc();
      if (args.includes('--max-turns')) summarySpawns++;
      if (args.includes('streaming-messages-json')) turnProcs.push(p);
      return p;
    },
  });
  await app.start(0, 0);
  try {
    app.handleMessage({ type: 'listHistory' });
    await new Promise((r) => setTimeout(r, 40));

    // 1. forkHistory immediately superseded by newChat must NOT hijack activeConversationId or spawn orphaned summary
    app.handleMessage({ type: 'forkHistory', id: 'conv-src' });
    app.handleMessage({ type: 'newChat' });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(summarySpawns, 0, 'superseded web forkHistory must not spawn orphaned summary');
    assert.equal(app.snapshot().summarizing, false, 'superseded web forkHistory must leave summarizing=false');
    assert.equal(app.snapshot().activeConversationId, null, 'superseded web forkHistory must not overwrite newChat activeConversationId');

    // 2. Queued loadHistory superseded synchronously by runTurn must NOT kill the just-started turn
    app.handleMessage({ type: 'loadHistory', id: 'conv-src' });
    app.handleMessage({ type: 'send', text: 'Fresh prompt wins' });
    await waitFor(() => turnProcs.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(app.snapshot().busy, true, 'stale queued loadHistory must not stop newly started runTurn');
    assert.equal(turnProcs[0].killSigs.length, 0, 'stale queued loadHistory must not SIGTERM running turn');
    turnProcs[0].exitCode = 0;
    turnProcs[0].emit('close', 0, null);
    await waitFor(() => app.snapshot().busy === false);
  } finally {
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }

  // 3. extension.js forkConversation superseded by newChat must NOT spawn orphaned summary
  const extWs = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext6-ws-'));
  const extHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext6-h-'));
  const extHistDir = path.join(extWs, '.grok-build-history');
  fs.mkdirSync(extHistDir, { recursive: true });
  fs.writeFileSync(path.join(extHistDir, 'ext-src.json'), JSON.stringify({
    id: 'ext-src',
    title: 'Ext Source',
    preview: 'hi',
    createdAt: nowIso,
    updatedAt: nowIso,
    turnCount: 1,
    transcript: [{ kind: 'turn_start', prompt: 'Hi ext' }],
  }));
  let extSummaries = 0;
  const h = loadExtensionHarness({
    isTrusted: true,
    tmpDir: extWs,
    tmpHome: extHome,
    onSpawn: (_bin, args, proc) => {
      if (args.includes('--max-turns')) extSummaries++;
      if (args[0] === 'models') {
        setImmediate(() => { proc.stdout.emit('data', 'Logged in\n* grok-4.7\n'); proc.exitCode = 0; proc.emit('close', 0, null); });
      }
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'listHistory' });
    // Trigger forkConversation then immediately supersede with newChat
    const forkP = view.send({ type: 'forkHistory', id: 'ext-src' });
    const newP = view.send({ type: 'newChat' });
    await Promise.all([forkP, newP]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(extSummaries, 0, 'superseded extension forkConversation must not spawn orphaned summary');
  } finally {
    await h.ext.deactivate();
    h.cleanup();
    fs.rmSync(extWs, { recursive: true, force: true });
    fs.rmSync(extHome, { recursive: true, force: true });
  }
});
