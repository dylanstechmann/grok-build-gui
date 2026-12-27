'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { ROOT, waitFor, makeFakeProc, makeStubSemantic, loadExtensionHarness } = require('./helpers');
const liveIpc = require(path.join(ROOT, 'lib/live-ipc.js'));
const { createWebServer } = require(path.join(ROOT, 'web/server.js'));

function httpReq(port, opts) {
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ Host: `127.0.0.1:${port}` }, opts.headers || {});
    if (opts.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(Buffer.byteLength(opts.body, 'utf8'));
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: opts.path || '/api/live/state',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function connectLiveSse(port, token, pathWithQuery, extraHeaders) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: pathWithQuery || '/api/live/events',
      headers: Object.assign({
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
      }, extraHeaders || {}),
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

test('live-ipc: enforces Host, Origin, Bearer/X-Grok-Token auth, discovery 0700/0600, dead-PID pruning, and PID ownership unlink', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-cwd-'));
  const liveDir = path.join(tmpHome, '.grok', 'gui-live');
  fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 });

  // Seed a dead-PID discovery file AND an alive-PID sibling file
  const deadFile = path.join(liveDir, 'deadbeef00000000-99999999.json');
  fs.writeFileSync(deadFile, JSON.stringify({ pid: 99999999, port: 1234, token: 'x'.repeat(64), cwd: tmpCwd }));
  const aliveSiblingFile = path.join(liveDir, `alive00000000000-${process.pid}.json`);
  fs.writeFileSync(aliveSiblingFile, JSON.stringify({ pid: process.pid, port: 4321, token: 'y'.repeat(64), cwd: tmpCwd }));

  let busy = false;
  let trusted = true;
  const ipc = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: tmpHome,
    cwd: tmpCwd,
    isTrusted: () => trusted,
    getState: () => ({
      mode: 'vscode',
      cwd: tmpCwd,
      busy,
      trusted,
      epoch: 0,
      state: { busy, auth: 'signed-in', conversationEpoch: 0 },
      transcriptTail: [{ kind: 'turn_start', prompt: 'hi' }],
    }),
  });

  const port = await ipc.start();
  try {
    assert.ok(port > 0);
    const discPath = ipc.getDiscoveryFile();
    assert.ok(discPath && fs.existsSync(discPath));
    const expectedHash = crypto.createHash('sha256').update(path.resolve(tmpCwd)).digest('hex').slice(0, 16);
    assert.equal(path.basename(discPath), `${expectedHash}-${process.pid}.json`);
    assert.equal(fs.statSync(liveDir).mode & 0o777, 0o700, '~/.grok/gui-live must be 0700');
    assert.equal(fs.statSync(discPath).mode & 0o777, 0o600, 'discovery file must be 0600');

    const disc = JSON.parse(fs.readFileSync(discPath, 'utf8'));
    assert.equal(disc.version, 1, 'discovery JSON must include version: 1');
    assert.equal(disc.pid, process.pid);
    assert.equal(disc.port, port);
    assert.equal(disc.token, ipc.token);
    assert.equal(disc.cwd, path.resolve(tmpCwd));
    assert.equal(disc.mode, 'vscode');
    assert.ok(disc.startedAt);

    // Dead PID pruned, alive sibling preserved
    assert.equal(fs.existsSync(deadFile), false, 'dead-PID discovery file must be pruned on startup');
    assert.equal(fs.existsSync(aliveSiblingFile), true, 'alive-PID sibling file must be preserved');

    // 1. Non-loopback Host -> 403
    const badHost = await httpReq(port, { headers: { Host: 'evil.example:80', Authorization: `Bearer ${ipc.token}` } });
    assert.equal(badHost.status, 403);

    // 2. Non-loopback Origin -> 403; loopback Origin -> 200
    const badOrigin = await httpReq(port, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${ipc.token}` } });
    assert.equal(badOrigin.status, 403);
    const okOrigin = await httpReq(port, { headers: { Origin: 'http://localhost:3000', Authorization: `Bearer ${ipc.token}` } });
    assert.equal(okOrigin.status, 200);

    // 3. Missing / invalid token -> 401; Bearer & X-Grok-Token -> 200
    const noTok = await httpReq(port, {});
    assert.equal(noTok.status, 401);
    const badTok = await httpReq(port, { headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(badTok.status, 401);
    const xTok = await httpReq(port, { headers: { 'X-Grok-Token': ipc.token } });
    assert.equal(xTok.status, 200);
    assert.equal(JSON.parse(xTok.body).mode, 'vscode');

    // 4. Ownership check before unlink: if another PID overwrote the path, stop() MUST NOT unlink it
    const otherOwnerPayload = JSON.stringify({ pid: process.pid + 1, port: 9999, token: 'other', cwd: tmpCwd });
    fs.writeFileSync(discPath, otherOwnerPayload, { mode: 0o600 });
    await ipc.stop();
    assert.equal(fs.existsSync(discPath), true, 'stop() must not unlink discovery file owned by another PID');
  } finally {
    await ipc.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('live-ipc: extension.js trusted vs untrusted lifecycle, SSE ring buffer (?after=/Last-Event-ID), send/409/slash-400/stop/new', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext-live-ws-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext-live-home-'));
  const liveDir = path.join(tmpHome, '.grok', 'gui-live');

  // 1. Untrusted workspace does NOT create discovery file until trust is granted
  const h = loadExtensionHarness({ isTrusted: false, tmpDir, tmpHome });
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.ext._internal.getLiveIpc(), null, 'untrusted workspace must not start live IPC');
    assert.equal(fs.existsSync(liveDir), false);

    h.triggerGrantTrust();
    const ipc = await waitFor(() => h.ext._internal.getLiveIpc());
    await waitFor(() => ipc.getPort() > 0 && ipc.getDiscoveryFile() && fs.existsSync(ipc.getDiscoveryFile()));
    const port = ipc.getPort();
    const tok = ipc.token;

    // 2. Connect SSE client
    const sse = await connectLiveSse(port, tok);
    try {
      await waitFor(() => sse.frames.some((f) => f.data.type === 'transcript'));
      const cursor0 = sse.frames[0].id;

      // 3. UI-only slash commands rejected with 400 and clear message over headless IPC
      for (const badCmd of ['/settings', '/config', '/login', '/history', '/export', '/md']) {
        const res = await httpReq(port, {
          method: 'POST',
          path: '/api/live/send',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: badCmd }),
        });
        assert.equal(res.status, 400, `${badCmd} should return 400 over headless IPC`);
        assert.match(JSON.parse(res.body).error, /interactive UI/i);
      }

      // 4. POST /api/live/send starts turn, streams events, and rejects concurrent send with 409
      const sendRes = await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello from mobile hub' }),
      });
      assert.equal(sendRes.status, 200);

      const busyRes = await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Concurrent send' }),
      });
      assert.equal(busyRes.status, 409, 'concurrent /api/live/send while running must return 409');

      const turn = await waitFor(() => h.spawned.find((s) => s.args.includes('-p')));
      turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }) + '\n');
      turn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Live answer' } } }) + '\n');
      turn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'live-sid-1', result: 'Live answer' }) + '\n');
      turn.proc.exitCode = 0;
      turn.proc.emit('close', 0, null);

      await waitFor(() => sse.frames.some((f) => f.data.type === 'event' && f.data.event.kind === 'turn_end'));

      // 5. Reconnect with Last-Event-ID / ?after= replays missed events from ring buffer
      const sseCatchUp = await connectLiveSse(port, tok, `/api/live/events?after=${encodeURIComponent(cursor0)}`);
      try {
        await waitFor(() => sseCatchUp.frames.some((f) => f.data.type === 'event' && f.data.event.kind === 'turn_end'));
        assert.ok(sseCatchUp.frames.some((f) => f.data.type === 'event' && f.data.event.kind === 'text_delta' && f.data.event.text === 'Live answer'));
      } finally {
        sseCatchUp.close();
      }

      // 6. GET /api/live/state reflects updated transcriptTail & busy=false
      const stateRes = await httpReq(port, {
        path: '/api/live/state',
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(stateRes.status, 200);
      const stateJson = JSON.parse(stateRes.body);
      assert.equal(stateJson.busy, false);
      assert.ok(stateJson.transcriptTail.some((e) => e.kind === 'text_delta' && e.text === 'Live answer'));

      // 7. Start /compact (summarizing=true) -> 409 on send, then POST /api/live/stop cancels active summary!
      await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '/compact' }),
      });
      const sumProc = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
      const sumBusyRes = await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'While summarizing' }),
      });
      assert.equal(sumBusyRes.status, 409, 'concurrent /api/live/send while summarizing must return 409');

      const stopRes = await httpReq(port, {
        method: 'POST',
        path: '/api/live/stop',
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(stopRes.status, 200);
      assert.ok(sumProc.proc.killSigs.includes('SIGTERM'), 'POST /api/live/stop must cancel active summary process');
      sumProc.proc.exitCode = null;
      sumProc.proc.signalCode = 'SIGTERM';
      sumProc.proc.emit('close', null, 'SIGTERM');
      await waitFor(() => JSON.parse((fs.readFileSync(ipc.getDiscoveryFile(), 'utf8'))).pid === process.pid);
      await waitFor(async () => {
        const r = await httpReq(port, { path: '/api/live/state', headers: { Authorization: `Bearer ${tok}` } });
        return JSON.parse(r.body).busy === false;
      });

      // 8. POST /api/live/new clears transcript & emits clear frame
      const newRes = await httpReq(port, {
        method: 'POST',
        path: '/api/live/new',
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(newRes.status, 200);
      await waitFor(() => sse.frames.some((f) => f.data.type === 'clear'));

      // 9. Untrusted workspace rejects POST /api/live/send with 403
      h.vscodeStub.workspace.isTrusted = false;
      const untrustedSend = await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Blocked' }),
      });
      assert.equal(untrustedSend.status, 403);
    } finally {
      sse.close();
    }

    // 10. deactivate() unlinks owned discovery file cleanly
    const discFile = ipc.getDiscoveryFile();
    await h.ext.deactivate();
    assert.equal(fs.existsSync(discFile), false, 'deactivate() must remove discovery file');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('live-ipc: POST /api/live/new awaits onNew, synchronous summary cancel prevents 409/clobber on immediate send, keep-alive stop is fast, and POSIX UID check rejects foreign owner', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-race-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-race-cwd-'));

  // 1. Unit test: POST /api/live/new awaits async onNew() before 200 OK, and keep-alive agent does not stall stop()
  const order = [];
  let ipc1 = null;
  ipc1 = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: tmpHome,
    cwd: tmpCwd,
    trusted: true,
    getState: () => ({ mode: 'vscode', cwd: tmpCwd, busy: false, trusted: true, epoch: 0, state: {}, transcriptTail: [] }),
    onNew: async () => {
      await new Promise((r) => setTimeout(r, 40));
      order.push('onNew:clear');
      ipc1.publish({ type: 'clear' });
    },
    onSend: async (text) => {
      order.push(`onSend:${text}`);
    },
  });
  const port1 = await ipc1.start();
  const keepAliveAgent = new http.Agent({ keepAlive: true });
  try {
    const resNew = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: port1,
        agent: keepAliveAgent,
        method: 'POST',
        path: '/api/live/new',
        headers: { Host: `127.0.0.1:${port1}`, Authorization: `Bearer ${ipc1.token}` },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(resNew.status, 200);
    const resSend = await httpReq(port1, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${ipc1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'after-new' }),
    });
    assert.equal(resSend.status, 200);
    assert.deepEqual(order, ['onNew:clear', 'onSend:after-new'], 'onNew clear must complete before 200 OK and subsequent onSend');

    const t0 = Date.now();
    await ipc1.stop();
    const stopElapsed = Date.now() - t0;
    assert.ok(stopElapsed < 1500, `ipc.stop() with idle keep-alive socket must finish quickly (took ${stopElapsed}ms)`);
  } finally {
    keepAliveAgent.destroy();
    await ipc1.stop();
  }

  // 2. POSIX UID mismatch check in ensureSafeDirSync / unlinkOwnedDiscoveryFile
  if (typeof process.getuid === 'function') {
    const origGetUid = process.getuid;
    const fakeUid = origGetUid() + 1;
    process.getuid = () => fakeUid;
    try {
      const ipcUid = liveIpc.createLiveIpcServer({
        mode: 'vscode',
        homeDir: tmpHome,
        cwd: tmpCwd,
        trusted: true,
        getState: () => ({}),
      });
      // liveDir was created by origGetUid(), so start() should catch UID mismatch and not write a discovery file
      await ipcUid.start();
      assert.equal(ipcUid.getDiscoveryFile(), null, 'ensureSafeDirSync must reject directory owned by different UID');
      await ipcUid.stop();
    } finally {
      process.getuid = origGetUid;
    }
  }

  // 3. Extension harness: cancelled /compact clears summarizing synchronously so immediate POST /api/live/send gets 200 (not 409) even before old summary exits
  const tmpExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext-sum-ws-'));
  const tmpExtHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext-sum-home-'));
  const h = loadExtensionHarness({ isTrusted: true, tmpDir: tmpExtDir, tmpHome: tmpExtHome });
  try {
    const ipc = await waitFor(() => h.ext._internal.getLiveIpc());
    await waitFor(() => ipc.getPort() > 0);
    const port = ipc.getPort();
    const tok = ipc.token;

    // Complete turn 1 so /compact has content
    await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First turn' }),
    });
    const t1 = await waitFor(() => h.spawned.find((s) => s.args.includes('-p')));
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-sum-1', result: 'ok' }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);
    await waitFor(async () => {
      const r = await httpReq(port, { path: '/api/live/state', headers: { Authorization: `Bearer ${tok}` } });
      return JSON.parse(r.body).busy === false;
    });

    // Start /compact, then stop it WITHOUT closing sumProc yet
    await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/compact' }),
    });
    const sumProc = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    const stopRes = await httpReq(port, {
      method: 'POST',
      path: '/api/live/stop',
      headers: { Authorization: `Bearer ${tok}` },
    });
    assert.equal(stopRes.status, 200);

    // Immediately verify busy is false and immediate POST /api/live/send returns 200 (not 409) BEFORE sumProc exits
    const stateAfterStop = JSON.parse((await httpReq(port, { path: '/api/live/state', headers: { Authorization: `Bearer ${tok}` } })).body);
    assert.equal(stateAfterStop.busy, false, 'cancelActiveSummary must clear summarizing synchronously');
    assert.equal(stateAfterStop.state.summarizing, false);

    const immediateSend = await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Immediate follow-up' }),
    });
    assert.equal(immediateSend.status, 200, 'immediate /api/live/send after /api/live/stop must not return 409');

    // Now sumProc exits asynchronously with stale output -> must NOT clear running or set compactSeed
    sumProc.proc.stdout.emit('data', 'STALE CANCELLED SUMMARY');
    sumProc.proc.exitCode = 0;
    sumProc.proc.emit('close', 0, null);
    await new Promise((r) => setTimeout(r, 25));

    const stateWhileRunning = JSON.parse((await httpReq(port, { path: '/api/live/state', headers: { Authorization: `Bearer ${tok}` } })).body);
    assert.equal(stateWhileRunning.busy, true, 'late cancelled summary exit must not clear new turn busy state');
    assert.equal(stateWhileRunning.state.hasCompactSeed, false, 'late cancelled summary exit must not set compactSeed');

    const t2 = h.spawned.filter((s) => s.args.includes('streaming-messages-json'))[1];
    t2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-sum-1', result: 'done' }) + '\n');
    t2.proc.exitCode = 0;
    t2.proc.emit('close', 0, null);
  } finally {
    await h.ext.deactivate();
    h.cleanup();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
    fs.rmSync(tmpExtDir, { recursive: true, force: true });
    fs.rmSync(tmpExtHome, { recursive: true, force: true });
  }
});

test('live-ipc: web/server.js enables live IPC only with --trust-workspace and cleans up on shutdown', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-live-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-live-cwd-'));

  // 1. Without trustWorkspace -> no live IPC
  const untrustedWeb = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'web-no-live-token-1234',
    trustWorkspace: false,
    spawn: () => makeFakeProc(),
  });
  await untrustedWeb.start(0, 0);
  try {
    assert.equal(untrustedWeb.getLiveIpc(), null);
    assert.equal(fs.existsSync(path.join(tmpHome, '.grok', 'gui-live')), false);
  } finally {
    await untrustedWeb.shutdown();
  }

  // 2. With trustWorkspace -> writes discovery file with mode: "web", serves live state/send/stop/new, and removes file on shutdown
  const spawned = [];
  const trustedWeb = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'web-live-ipc-token-1234',
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    spawn: (bin, args) => {
      const p = makeFakeProc();
      spawned.push({ bin, args, proc: p });
      return p;
    },
  });
  await trustedWeb.start(0, 0);
  const ipc = trustedWeb.getLiveIpc();
  assert.ok(ipc && ipc.getPort() > 0);
  const discFile = ipc.getDiscoveryFile();
  try {
    assert.ok(discFile && fs.existsSync(discFile));
    const disc = JSON.parse(fs.readFileSync(discFile, 'utf8'));
    assert.equal(disc.mode, 'web');
    assert.equal(disc.cwd, path.resolve(tmpCwd));

    const stRes = await httpReq(disc.port, {
      path: '/api/live/state',
      headers: { Authorization: `Bearer ${disc.token}` },
    });
    assert.equal(stRes.status, 200);
    assert.equal(JSON.parse(stRes.body).mode, 'web');

    const sendRes = await httpReq(disc.port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${disc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run from web live IPC' }),
    });
    assert.equal(sendRes.status, 200);
    const turn = await waitFor(() => spawned.find((s) => s.args.includes('-p')));
    const stopRes = await httpReq(disc.port, {
      method: 'POST',
      path: '/api/live/stop',
      headers: { Authorization: `Bearer ${disc.token}` },
    });
    assert.equal(stopRes.status, 200);
    assert.ok(turn.proc.killSigs.includes('SIGTERM'));
    turn.proc.exitCode = null;
    turn.proc.signalCode = 'SIGTERM';
    turn.proc.emit('close', null, 'SIGTERM');
  } finally {
    await trustedWeb.shutdown();
    assert.equal(fs.existsSync(discFile), false, 'web shutdown() must remove live IPC discovery file');
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('live-ipc: v0.8.2 hardening — symlink refusal, 415/413/400, Last-Event-ID + byte-cap eviction, client cap, slash blocks, untrusted stop/new, busy new 409/force, getEpoch fast-path, operational logs, workspace folder refresh, and clearAllHistory disk rescan', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-v82-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-v82-c-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-v82-out-'));

  // 1. Symlinked ~/.grok parent directory AND symlinked ~/.grok/gui-live directory are refused
  const symParentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-live-v82-symp-'));
  fs.symlinkSync(outsideDir, path.join(symParentHome, '.grok'));
  const symParentIpc = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: symParentHome,
    cwd: tmpCwd,
    getEpoch: () => 0,
    getState: () => ({}),
  });
  await symParentIpc.start();
  assert.equal(symParentIpc.getDiscoveryFile(), null, 'symlinked ~/.grok parent directory must be refused');
  assert.equal(fs.readdirSync(outsideDir).length, 0, 'must not create gui-live or write discovery file through symlinked ~/.grok');
  await symParentIpc.stop();
  fs.rmSync(symParentHome, { recursive: true, force: true });

  fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(tmpHome, '.grok', 'gui-live'));
  const symDirLogs = [];
  const symDirIpc = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: tmpHome,
    cwd: tmpCwd,
    logger: { info: (m) => symDirLogs.push(m), warn: (m) => symDirLogs.push(m) },
    getEpoch: () => 0,
    getState: () => ({}),
  });
  await symDirIpc.start();
  assert.equal(symDirIpc.getDiscoveryFile(), null, 'symlinked ~/.grok/gui-live must be refused');
  assert.equal(fs.readdirSync(outsideDir).length, 0, 'must not write discovery file into symlinked directory');
  await symDirIpc.stop();
  fs.unlinkSync(path.join(tmpHome, '.grok', 'gui-live'));

  // 2. Symlinked target discovery file is refused
  const liveDir = path.join(tmpHome, '.grok', 'gui-live');
  fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const targetName = liveIpc.computeDiscoveryFileName(tmpCwd, process.pid);
  const victimFile = path.join(outsideDir, 'victim.json');
  fs.writeFileSync(victimFile, 'keep-untouched');
  fs.symlinkSync(victimFile, path.join(liveDir, targetName));
  const symFileIpc = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: tmpHome,
    cwd: tmpCwd,
    getEpoch: () => 0,
    getState: () => ({}),
  });
  await symFileIpc.start();
  assert.equal(symFileIpc.getDiscoveryFile(), null, 'symlinked discovery target file must be refused');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'keep-untouched');
  await symFileIpc.stop();
  fs.unlinkSync(path.join(liveDir, targetName));

  // 3. Full hardening checks on an active Live IPC server
  let busy = false;
  let trusted = true;
  let epoch = 0;
  let getStateCalls = 0;
  let newCalls = 0;
  const opLogs = [];
  const ipc = liveIpc.createLiveIpcServer({
    mode: 'vscode',
    homeDir: tmpHome,
    cwd: tmpCwd,
    isTrusted: () => trusted,
    maxEventBufferBytes: 1024,
    maxSseClients: 2,
    logger: {
      info: (m) => opLogs.push({ level: 'info', msg: m }),
      warn: (m) => opLogs.push({ level: 'warn', msg: m }),
    },
    getEpoch: () => epoch,
    getState: () => {
      getStateCalls++;
      return {
        mode: 'vscode',
        cwd: tmpCwd,
        busy,
        trusted,
        epoch,
        state: { busy, conversationEpoch: epoch },
        transcriptTail: [{ kind: 'turn_start', prompt: 'tail' }],
      };
    },
    onSend: async () => {},
    onStop: async () => {},
    onNew: async () => { newCalls++; },
  });

  const port = await ipc.start();
  const sseConns = [];
  try {
    // 3a. Lightweight getEpoch avoids getState() during publish()
    getStateCalls = 0;
    for (let i = 0; i < 5; i++) {
      ipc.publish({ type: 'event', event: { kind: 'text_delta', text: `chunk-${i}` } });
    }
    assert.equal(getStateCalls, 0, 'publish() with getEpoch must NEVER invoke getState()');

    // 3b. 415, 400 (bad JSON & empty text), 413 (>1MB) on /api/live/send
    const r415 = await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'text/plain' },
      body: '{"text":"hi"}',
    });
    assert.equal(r415.status, 415);

    const r400Json = await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(r400Json.status, 400);

    const r400Empty = await httpReq(port, {
      method: 'POST',
      path: '/api/live/send',
      headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(r400Empty.status, 400);

    const r413 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/live/send',
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          Connection: 'close',
        },
      }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      req.on('error', reject);
      const chunk = 'a'.repeat(600000);
      req.write(chunk);
      req.write(chunk);
      req.end();
    });
    assert.equal(r413.status, 413);

    // 3c. Blocked privilege-mutating / sign-out slash commands on /api/live/send
    for (const cmd of ['/always-approve', '/yolo', '/auto-review', '/auto', '/logout']) {
      const r = await httpReq(port, {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cmd }),
      });
      assert.equal(r.status, 400, `${cmd} must be blocked on /api/live/send`);
    }

    // 3d. Untrusted workspace rejects /api/live/stop and /api/live/new with 403
    trusted = false;
    const stopUntrusted = await httpReq(port, { method: 'POST', path: '/api/live/stop', headers: { Authorization: `Bearer ${ipc.token}` } });
    assert.equal(stopUntrusted.status, 403, '/api/live/stop must reject untrusted workspace');
    const newUntrusted = await httpReq(port, { method: 'POST', path: '/api/live/new', headers: { Authorization: `Bearer ${ipc.token}` } });
    assert.equal(newUntrusted.status, 403, '/api/live/new must reject untrusted workspace');
    trusted = true;

    // 3e. Busy /api/live/new returns 409 unless ?force=true or {"force":true}
    busy = true;
    const newBusy = await httpReq(port, { method: 'POST', path: '/api/live/new', headers: { Authorization: `Bearer ${ipc.token}` } });
    assert.equal(newBusy.status, 409, '/api/live/new must return 409 when busy without force');
    const newForceQuery = await httpReq(port, { method: 'POST', path: '/api/live/new?force=true', headers: { Authorization: `Bearer ${ipc.token}` } });
    assert.equal(newForceQuery.status, 200, '/api/live/new?force=true must succeed when busy');
    const newForceBody = await httpReq(port, {
      method: 'POST',
      path: '/api/live/new',
      headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(newForceBody.status, 200, '/api/live/new with {"force":true} must succeed when busy');
    assert.equal(newCalls, 2);
    busy = false;

    // 3f. Last-Event-ID header replay AND byte-cap eviction fallback to full transcript snapshot
    const cursorBefore = `${ipc.bootId}:0:${ipc.getEventSeq()}`;
    ipc.publish({ type: 'event', event: { kind: 'text_delta', text: 'replay-via-header' } });
    const sseReplay = await connectLiveSse(port, ipc.token, '/api/live/events', { 'Last-Event-ID': cursorBefore });
    sseConns.push(sseReplay);
    await waitFor(() => sseReplay.frames.some((f) => f.data.type === 'event' && f.data.event.text === 'replay-via-header'));
    assert.equal(sseReplay.frames.some((f) => f.data.type === 'transcript'), false, 'Last-Event-ID hit must replay delta instead of full transcript');

    // Flood >1024 bytes to evict cursorBefore from byte-capped buffer
    for (let i = 0; i < 6; i++) {
      ipc.publish({ type: 'event', event: { kind: 'text_delta', text: 'x'.repeat(250) } });
    }
    const sseEvicted = await connectLiveSse(port, ipc.token, '/api/live/events', { 'Last-Event-ID': cursorBefore });
    sseConns.push(sseEvicted);
    await waitFor(() => sseEvicted.frames.some((f) => f.data.type === 'transcript'));

    // 3g. Client cap (maxSseClients=2): 3rd SSE client gets 503
    const r503 = await httpReq(port, { path: '/api/live/events', headers: { Authorization: `Bearer ${ipc.token}` } });
    assert.equal(r503.status, 503, 'exceeding maxSseClients must return 503');
  } finally {
    sseConns.forEach((c) => c.close());
    await ipc.stop();
  }

  // 3h. Secret-free operational logs emitted for startup, 4xx/5xx, actions, and shutdown
  const logText = opLogs.map((l) => l.msg).join('\n');
  assert.ok(logText.includes('Live IPC listening on'), 'startup must be logged');
  assert.ok(logText.includes('Live IPC HTTP 415'), '4xx rejections must be logged');
  assert.ok(logText.includes('Live IPC action: new'), 'actions must be logged');
  assert.ok(logText.includes('Live IPC stopped'), 'shutdown must be logged');
  assert.equal(logText.includes(ipc.token), false, 'operational logs must never leak Live IPC token');

  // 4. extension.js onDidChangeWorkspaceFolders refreshes discovery file & clearAllHistory removes post-merge disk files
  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ws-a-'));
  const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ws-b-'));
  const extHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ext-v82-home-'));
  const h = loadExtensionHarness({ isTrusted: true, tmpDir: wsA, tmpHome: extHome });
  try {
    const extIpc = await waitFor(() => h.ext._internal.getLiveIpc());
    await waitFor(() => extIpc.getDiscoveryFile() && fs.existsSync(extIpc.getDiscoveryFile()));
    const oldDisc = extIpc.getDiscoveryFile();
    assert.equal(JSON.parse(fs.readFileSync(oldDisc, 'utf8')).cwd, path.resolve(wsA));

    // Switch workspace folder from wsA -> wsB
    h.triggerWorkspaceFoldersChange([{ uri: { fsPath: wsB } }]);
    const newDisc = extIpc.getDiscoveryFile();
    assert.notEqual(newDisc, oldDisc, 'discovery path must update on workspace folder change');
    assert.equal(fs.existsSync(oldDisc), false, 'old workspace discovery file must be unlinked on switch');
    assert.equal(fs.existsSync(newDisc), true, 'new workspace discovery file must exist');
    assert.equal(JSON.parse(fs.readFileSync(newDisc, 'utf8')).cwd, path.resolve(wsB));

    // clearAllHistory removes files written to .grok-build-history/ AFTER initial merge!
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'listHistory' });
    const postMergeDir = path.join(wsB, '.grok-build-history');
    fs.mkdirSync(postMergeDir, { recursive: true });
    const postMergeFile = path.join(postMergeDir, 'late-disk-conv.json');
    fs.writeFileSync(postMergeFile, JSON.stringify({
      id: 'late-disk-conv',
      title: 'Late disk file',
      updatedAt: new Date().toISOString(),
      transcript: [{ kind: 'turn_start', prompt: 'Late' }],
    }));
    const sp = await h.openSettingsPanel();
    await sp.emitMessage({ type: 'clearAllHistory' });
    await waitFor(() => !fs.existsSync(postMergeFile));
    assert.equal(fs.existsSync(postMergeFile), false, 'extension clearAllHistory must rescan and remove post-merge files on disk');

    // Verify start() failure nulls liveIpc in web/server.js
    const origCreateServer = http.createServer;
    let callIdx = 0;
    http.createServer = function (...args) {
      callIdx++;
      const s = origCreateServer.apply(this, args);
      if (callIdx === 2) {
        // 1st server is web/server.js main HTTP server; 2nd is liveIpc server
        s.listen = () => {
          setImmediate(() => s.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
          return s;
        };
      }
      return s;
    };
    const failHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-fail-ipc-h-'));
    const failCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-fail-ipc-c-'));
    const failWeb = createWebServer({
      homeDir: failHome,
      cwd: failCwd,
      trustWorkspace: true,
      semantic: makeStubSemantic({ root: failCwd }),
      token: 'fail-live-ipc-token-1234',
      logger: { info() {}, warn() {}, error() {} },
      spawn: () => makeFakeProc(),
    });
    try {
      await failWeb.start(0, 0);
      assert.equal(failWeb.getLiveIpc(), null, 'web/server.js must null liveIpc when start() fails');
    } finally {
      http.createServer = origCreateServer;
      await failWeb.shutdown();
      fs.rmSync(failHome, { recursive: true, force: true });
      fs.rmSync(failCwd, { recursive: true, force: true });
    }

    // Verify start() failure ALSO nulls liveIpc in extension.js
    const origExtCreateServer = http.createServer;
    http.createServer = function (...args) {
      const s = origExtCreateServer.apply(this, args);
      s.listen = () => {
        setImmediate(() => s.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
        return s;
      };
      return s;
    };
    const failExtHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-fail-ext-h-'));
    const failExtWs = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-fail-ext-w-'));
    const hFail = loadExtensionHarness({ isTrusted: true, tmpDir: failExtWs, tmpHome: failExtHome });
    try {
      await waitFor(() => hFail.ext._internal.getLiveIpc() === null, 1500);
      assert.equal(hFail.ext._internal.getLiveIpc(), null, 'extension.js must null liveIpc when start() fails');
    } finally {
      http.createServer = origExtCreateServer;
      await hFail.ext.deactivate();
      hFail.cleanup();
      fs.rmSync(failExtHome, { recursive: true, force: true });
      fs.rmSync(failExtWs, { recursive: true, force: true });
    }
  } finally {
    await h.ext.deactivate();
    h.cleanup();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
    fs.rmSync(extHome, { recursive: true, force: true });
  }
});
