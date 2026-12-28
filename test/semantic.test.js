'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const semantic = require('../lib/semantic');
const { createSemanticClient } = semantic;
const { createWebServer } = require('../web/server');
const { waitFor, makeFakeProc, loadExtensionHarness, makeMinimalDom } = require('./helpers');

function healthyFetch() {
  return async () => ({ ok: true });
}

function downFetch() {
  return async () => { throw new Error('down'); };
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
      resolve({ events, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

test('indexNameFor enforces canonical realpath workspace containment and redact scrubs all secret patterns', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-ws-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-out-'));
  try {
    const sub = path.join(ws, 'open-construction-equipment');
    fs.mkdirSync(sub);
    const escapeLink = path.join(ws, 'escape-link');
    fs.symlinkSync(outside, escapeLink);

    assert.equal(semantic.indexNameFor(ws, ws).name, 'workspace');
    assert.equal(semantic.indexNameFor(sub, ws).name, 'open-construction-equipment');
    assert.equal(semantic.indexNameFor(outside, ws).ok, false);
    assert.equal(semantic.indexNameFor(escapeLink, ws).ok, false, 'symlink escaping workspace must fail closed');

    const dirty = [
      'sk-or-v1-abcdef_123',
      'Authorization: Bearer supersecret99',
      'api_key=myKey42',
      'pplx-secret123',
      'xai-secret456',
      'ghp_secret789',
      'github_pat_secret000',
      'https://example.test/?token=qTok&otp=123456&api_key=qKey',
    ].join(' ');
    const clean = semantic.redact(dirty);
    for (const leak of ['sk-or-v1-abcdef', 'supersecret99', 'myKey42', 'pplx-secret123', 'xai-secret456', 'ghp_secret789', 'github_pat_secret000', 'qTok', '123456', 'qKey']) {
      assert.equal(clean.includes(leak), false, `redact must scrub ${leak}; got: ${clean}`);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('buildHint uses POSIX single-quoting against $(id) and rejects control chars / newlines', () => {
  const hint = semantic.buildHint({
    proxyUp: true,
    ready: true,
    name: 'workspace',
    source: 'kilo',
    root: "/workspace/$(id)/o'reilly",
  }, '/tools/semantic_search.py', '/tools/kilo-query.js');
  assert.ok(hint.includes("'\\''"), 'single quotes must be POSIX escaped');
  assert.ok(hint.includes("'/workspace/$(id)/o'\\''reilly'"), `expected POSIX single-quoted root, got: ${hint}`);
  assert.ok(hint.includes('--limit 8 --min-score 0.35 -- '), 'flags must precede -- delimiter');
  assert.equal(hint.includes('"/workspace/$(id)'), false, 'must NOT double-quote root where $(id) expands');

  assert.equal(semantic.buildHint({
    proxyUp: true,
    ready: true,
    name: 'workspace',
    source: 'kilo',
    root: '/workspace/bad\nrm -rf /',
  }), '', 'newlines in root must be rejected');
  assert.equal(semantic.buildHint({
    proxyUp: true,
    ready: true,
    name: 'bad\x00name',
    source: 'local',
    root: '/workspace',
  }), '', 'control chars in name must be rejected');
});

test('queryIndex and beginIndex pass -- delimiter, enforce fresh proxy + 500-char limit + lock contention + stale-PID recovery', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-run-'));
  const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-idx-'));
  const client = createSemanticClient({ workspaceRoot: ws });
  const runs = [];
  const run = async (args) => {
    runs.push(args);
    return { ok: true, code: 0, stdout: '0.500  main.js:2-3\n       token sk-or-v1-secret\n', stderr: '' };
  };
  try {
    const down = await client.queryIndex(ws, ws, 'panel', {
      fetchImpl: downFetch(),
      indexRoot: indexes,
      run,
    });
    assert.match(down.notice, /Embedding proxy is down/);
    assert.match(down.notice, /127\.0\.0\.1:8311\/healthz/);
    assert.equal(runs.length, 0);

    const missing = await client.queryIndex(ws, ws, 'panel', {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      run,
    });
    assert.match(missing.notice, /Build Index/);
    assert.equal(runs.length, 0);

    fs.mkdirSync(path.join(indexes, 'workspace'));
    fs.writeFileSync(path.join(indexes, 'workspace', 'manifest.json'), JSON.stringify({
      name: 'workspace', root: ws, blocks: 3, indexed_at: '2026-12-27T00:00:00Z',
    }));

    // Question > 500 chars includes (max 500 characters)
    const tooLong = await client.queryIndex(ws, ws, 'a'.repeat(501), {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      run,
    });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.notice, /max 500 characters/i);

    // Flags precede `--` delimiter even when question starts with `-`, and include `--proxy-only`
    const found = await client.queryIndex(ws, ws, '-panel', {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      run,
    });
    assert.equal(found.ok, true);
    assert.equal(found.notice.includes('sk-or-v1-'), false);
    assert.deepEqual(runs[0], ['query', '--limit', '8', '--min-score', '0.35', '--proxy-only', '--', 'workspace', '-panel']);

    // Active lock held by live PID (with no childPid yet) blocks beginIndex
    const lockPath = path.join(indexes, '.refresh.lock');
    fs.writeFileSync(lockPath, JSON.stringify({
      lockId: 'other-live',
      pid: process.pid,
      childPid: null,
      startedAt: new Date().toISOString(),
    }));
    const locked = await client.beginIndex(ws, ws, {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      run,
    });
    assert.equal(locked.ok, false);
    assert.match(locked.notice, /already running/i);

    // Dead childPid MUST NOT fall back to still-alive host lock.pid (prevents 6-hour deadlock!)
    assert.equal(semantic.lockBusy({
      lockId: 'dead-child-live-host',
      pid: process.pid,
      childPid: 99999999,
      startedAt: new Date().toISOString(),
    }), false, 'lockBusy must return false when childPid is dead even if host pid is alive');
    assert.equal(semantic.lockBusy({
      lockId: 'live-child',
      pid: 99999999,
      childPid: process.pid,
      startedAt: new Date().toISOString(),
    }), true, 'lockBusy must return true when childPid is alive');
    assert.equal(semantic.lockBusy({
      lockId: 'no-child-live-host',
      pid: process.pid,
      childPid: null,
      startedAt: new Date().toISOString(),
    }), true, 'lockBusy must fall back to host pid only when childPid is unset');

    // Lock file on disk with dead childPid & alive host pid is recovered cleanly
    fs.writeFileSync(lockPath, JSON.stringify({
      lockId: 'dead-child-disk',
      pid: process.pid,
      childPid: 99999999,
      startedAt: new Date().toISOString(),
    }));
    const fastStarted = await client.beginIndex(ws, ws, {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      // Fast-exiting child invoking onSpawn with a valid PID tests updateLockChildPid race:
      // lockUpdate MUST complete/short-circuit strictly BEFORE releaseLock unlinks .refresh.lock!
      run: async (_args, opts) => {
        if (opts && typeof opts.onSpawn === 'function') {
          opts.onSpawn({ pid: process.pid });
        }
        return { ok: true, code: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(fastStarted.ok, true, 'dead childPid lock must be recovered without 6-hour deadlock');
    const fastDone = await fastStarted.promise;
    assert.equal(fastDone.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fs.existsSync(lockPath), false, 'fast-exiting updateLockChildPid race must NEVER resurrect .refresh.lock after release');

    // Stale lock held by dead PID is recovered cleanly and released after indexing
    fs.writeFileSync(lockPath, JSON.stringify({
      lockId: 'dead-lock',
      pid: 99999999,
      childPid: null,
      startedAt: new Date().toISOString(),
    }));
    const started = await client.beginIndex(ws, ws, {
      fetchImpl: healthyFetch(),
      indexRoot: indexes,
      run,
    });
    assert.equal(started.ok, true);
    const done = await started.promise;
    assert.equal(done.ok, true);
    assert.equal(fs.existsSync(lockPath), false, 'lock file must be released after indexing');
  } finally {
    client.dispose();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(indexes, { recursive: true, force: true });
  }
});

test('shared Kilo index: workspace-root fallback, missing kilo-query.js graceful degradation, hintOnly fast-path, --kilo-root/-- flags, and dispose()', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-kilo-'));
  const folder = path.join(ws, 'alpha');
  const unindexedChild = path.join(ws, 'beta');
  fs.mkdirSync(folder);
  fs.mkdirSync(unindexedChild);
  const kiloRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-lance-'));

  const makeKiloDir = (target) => {
    const hash = crypto.createHash('sha256').update(path.resolve(target)).digest('hex').slice(0, 16);
    const dir = path.join(kiloRoot, `${path.basename(target)}-${hash}-cfg`);
    fs.mkdirSync(path.join(dir, 'vector.lance'), { recursive: true });
    return dir;
  };
  makeKiloDir(folder);
  makeKiloDir(ws);

  const client = createSemanticClient({ workspaceRoot: ws });
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) };
  const runs = [];
  const run = async () => { runs.push('run'); return { ok: true, code: 0, stdout: '', stderr: '' }; };

  try {
    // 1. Direct folder Kilo index + hintOnly fast-path skips kiloInspect when proxy is down!
    let inspectCalls = 0;
    const inspect = async () => {
      inspectCalls += 1;
      return { dim: 1024, blocks: 12, indexedAt: '2026-12-27T00:00:00Z' };
    };
    const fastDown = await client.describeTarget(folder, ws, {
      fetchImpl: downFetch(),
      kiloRoot,
      kiloInspect: inspect,
      hintOnly: true,
    });
    assert.equal(fastDown.proxyUp, false);
    assert.equal(fastDown.hint, '');
    assert.equal(inspectCalls, 0, 'hintOnly with down proxy must NOT spawn/invoke kiloInspect');

    // 2. Workspace-root Kilo fallback when focused subfolder (beta) has no dedicated index!
    const wsFallback = await client.describeTarget(unindexedChild, ws, {
      fetchImpl: healthyFetch(),
      kiloRoot,
      kiloInspect: inspect,
    });
    assert.equal(wsFallback.ready, true);
    assert.equal(wsFallback.source, 'kilo');
    assert.equal(wsFallback.scope, 'workspace');
    assert.equal(wsFallback.root, fs.realpathSync(ws));
    assert.match(wsFallback.summary, /Shared Kilo index \(workspace\) · 12 blocks/);
    const fbSearch = await client.queryIndex(unindexedChild, ws, 'panel', {
      fetchImpl: healthyFetch(),
      kiloRoot,
      kiloInspect: inspect,
      kiloSearch: async (root, q, opts) => {
        assert.equal(root, fs.realpathSync(ws));
        assert.equal(q, 'panel');
        assert.equal(opts.kiloRoot, kiloRoot);
        return '0.500  main.js:2-3\n       token sk-or-v1-secret';
      },
      run,
    });
    assert.equal(fbSearch.ok, true);
    assert.equal(fbSearch.notice.includes('sk-or-v1-'), false);
    assert.equal(runs.length, 0);

    // 3. Missing kilo-query.js degrades gracefully to kilo-unreadable without crashing
    const missingHelperClient = createSemanticClient({
      workspaceRoot: ws,
      kiloQueryPath: path.join(ws, 'does-not-exist-kilo-query.js'),
    });
    const degraded = await missingHelperClient.describeTarget(folder, ws, {
      fetchImpl: healthyFetch(),
      kiloRoot,
      logger,
    });
    assert.equal(degraded.ready, false);
    assert.equal(degraded.source, 'kilo-unreadable');
    assert.match(degraded.detail, /not found/i);
    assert.ok(warnings.some((w) => /not found/i.test(w)));

    // 4. Wrong dim reports kilo-skip with expected 1024 / found dim detail
    const wrongDim = await client.describeTarget(folder, ws, {
      fetchImpl: healthyFetch(),
      kiloRoot,
      kiloInspect: async () => ({ dim: 1536, blocks: 0 }),
      logger,
    });
    assert.equal(wrongDim.source, 'kilo-skip');
    assert.match(wrongDim.detail, /1536-dimensional.*expected 1024/);

    // 5. defaultKiloSearch passes --limit, --min-score, --kilo-root BEFORE --, and dispose() kills tracked child
    const fakeHelper = path.join(ws, 'fake-kilo-query.js');
    fs.writeFileSync(fakeHelper, '// stub\n');
    const spawnCalls = [];
    const trackedProcs = [];
    const spawnClient = createSemanticClient({
      workspaceRoot: ws,
      kiloQueryPath: fakeHelper,
      spawn: (bin, args) => {
        spawnCalls.push({ bin, args: args.slice() });
        const p = makeFakeProc();
        trackedProcs.push(p);
        if (args.includes('--stats')) {
          setImmediate(() => {
            p.stdout.emit('data', JSON.stringify({ ok: true, dim: 1024, blocks: 7, indexedAt: '2026-12-27T00:00:00Z' }) + '\n');
            p.exitCode = 0;
            p.emit('close', 0, null);
          });
        } else if (args.includes('keep-running')) {
          // leave open to test dispose()
        } else {
          setImmediate(() => {
            p.stdout.emit('data', '0.880  a.js:1-2\n');
            p.exitCode = 0;
            p.emit('close', 0, null);
          });
        }
        return p;
      },
    });
    const resSearch = await spawnClient.queryIndex(folder, ws, '-flag-like-query', {
      fetchImpl: healthyFetch(),
      kiloRoot,
    });
    assert.equal(resSearch.ok, true);
    const qCall = spawnCalls.find((c) => c.args.includes('-flag-like-query'));
    assert.ok(qCall);
    const dashIdx = qCall.args.indexOf('--');
    assert.ok(dashIdx > 0, 'kilo-query args must include -- delimiter');
    assert.ok(qCall.args.indexOf('--limit') < dashIdx && qCall.args.indexOf('--min-score') < dashIdx && qCall.args.indexOf('--kilo-root') < dashIdx);
    assert.equal(qCall.args[dashIdx + 2], '-flag-like-query');

    // Kick off a hanging process and verify dispose() sends SIGTERM
    const hangingP = spawnClient.runProcess('node', ['keep-running'], { cwd: ws, timeoutMs: 0 });
    await waitFor(() => trackedProcs.length >= 3);
    const hangingProc = trackedProcs[trackedProcs.length - 1];
    spawnClient.dispose();
    assert.ok(hangingProc.killSigs.includes('SIGTERM'), 'dispose() must terminate tracked child processes');
    hangingProc.exitCode = null;
    hangingProc.signalCode = 'SIGTERM';
    hangingProc.emit('close', null, 'SIGTERM');
    await hangingP;
  } finally {
    client.dispose();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(kiloRoot, { recursive: true, force: true });
  }
});

test('web/server.js: /search does not spawn grok, SSE turn_start strips [Code search], proxy-down suppresses stale hint, and pre-spawn stop cancels turn', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-home-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem-cwd-'));
  fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
  const spawned = [];
  const questions = [];
  const indexes = [];
  let proxyUp = true;
  let holdDescribe = null;
  let describeWaiting = null;
  const describeCalls = [];

  const semanticFake = {
    async describeTarget(_abs, _root, deps) {
      describeCalls.push({ hintOnly: Boolean(deps && deps.hintOnly) });
      if (holdDescribe) {
        if (describeWaiting) describeWaiting();
        await holdDescribe;
      }
      if (!proxyUp) {
        return {
          ok: true,
          proxyUp: false,
          ready: false,
          name: 'workspace',
          summary: 'Embedding proxy is down. Search is unavailable.',
          detail: 'Start proxy: python3 .agent-tools/semantic-search/embedding-proxy/proxy.py (http://127.0.0.1:8311/healthz)',
          hint: '',
        };
      }
      return {
        ok: true,
        proxyUp: true,
        ready: true,
        name: 'workspace',
        summary: '3 blocks · updated 2026-12-27T00:00:00Z',
        detail: '',
        hint: '[Code search] Index "workspace" is ready.\n\n',
      };
    },
    async queryIndex(_abs, _root, question) {
      questions.push(question);
      return { ok: false, notice: 'Not indexed. Press Refresh to build this folder.' };
    },
    async beginIndex() {
      indexes.push('refresh');
      return {
        ok: true,
        notice: 'Indexing workspace. This spends embedding money and can take a while.',
        promise: Promise.resolve({ ok: false, notice: 'Code index failed: disk full' }),
        name: 'workspace',
      };
    },
    isIndexing() { return false; },
    dispose() {},
  };

  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'tok-semantic-search-1',
    trustWorkspace: true,
    semantic: semanticFake,
    logger: { info() {}, warn() {}, error() {} },
    spawn: (bin, args) => {
      const proc = makeFakeProc();
      spawned.push({ bin, args, proc });
      return proc;
    },
  });
  const port = await app.start(0, 0);
  const sse = await connectSse(port, app.token);
  try {
    await waitFor(() => sse.events.some((e) => e.type === 'codeStatus'));

    // 1. /search never spawns grok
    app.handleMessage({ type: 'send', text: '/search boom valve' });
    await waitFor(() => questions.length === 1);
    assert.deepEqual(questions, ['boom valve']);
    assert.equal(spawned.some((call) => call.args.includes('-p')), false);

    // 2. codeRefresh failure notice is NEVER double-prefixed ("Code index failed: Code index failed: ...")
    app.handleMessage({ type: 'codeRefresh' });
    await waitFor(() => sse.events.some((e) => e.type === 'event' && e.event.kind === 'addNotice' && /disk full/.test(e.event.text)));
    const failEvt = sse.events.find((e) => e.type === 'event' && e.event.kind === 'addNotice' && /disk full/.test(e.event.text));
    assert.equal(failEvt.event.text, 'Code index failed: disk full');

    // 3. Turn injects [Code search] into stdin ONLY via hintOnly:true — SSE turn_start unconditionally exists and strips [Code search]!
    describeCalls.length = 0;
    await app.handleMessage({ type: 'send', text: 'hello panel' });
    assert.equal(describeCalls.some((c) => c.hintOnly === true), true, 'web runTurn must call describeTarget with { hintOnly: true }');
    const turns = spawned.filter((call) => call.args.includes('-p'));
    assert.equal(turns.length, 1);
    assert.match(turns[0].proc.stdin.written, /\[Code search\] Index "workspace" is ready/);
    assert.match(turns[0].proc.stdin.written, /hello panel/);
    await waitFor(() => sse.events.some((e) => e.type === 'event' && e.event.kind === 'turn_start'));
    const start = sse.events.find((e) => e.type === 'event' && e.event.kind === 'turn_start');
    assert.ok(start, 'SSE turn_start event must exist');
    assert.equal(start.event.prompt, 'hello panel');
    assert.equal(String(start.event.prompt).includes('[Code search]'), false);
    turns[0].proc.exitCode = 0;
    turns[0].proc.emit('close', 0, null);

    // 4. Stopping proxy suppresses stale hint on the very next turn!
    proxyUp = false;
    await app.handleMessage({ type: 'send', text: 'turn after proxy stop' });
    const turn2 = spawned.filter((call) => call.args.includes('-p'))[1];
    assert.ok(turn2);
    assert.equal(turn2.proc.stdin.written.includes('[Code search]'), false, 'proxy down must suppress stale hint');
    turn2.proc.exitCode = 0;
    turn2.proc.emit('close', 0, null);

    // 5. Pre-spawn Stop during await describeTarget cancels cleanly without spawning grok!
    proxyUp = true;
    let releaseDescribe;
    holdDescribe = new Promise((r) => { releaseDescribe = r; });
    const waitingP = new Promise((r) => { describeWaiting = r; });
    const beforeCount = spawned.filter((c) => c.args.includes('-p')).length;
    const turnPromise = app.handleMessage({ type: 'send', text: 'cancel before spawn' });
    await waitingP;
    assert.equal(app.snapshot().busy, true);
    app.handleMessage({ type: 'stop' });
    assert.equal(app.snapshot().busy, false, 'pre-spawn stop must clear busy immediately');
    releaseDescribe();
    holdDescribe = null;
    await turnPromise;
    assert.equal(spawned.filter((c) => c.args.includes('-p')).length, beforeCount, 'cancelled pre-spawn turn must NOT spawn grok');
  } finally {
    sse.close();
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('extension.js: /search, codeStatus, codeRefresh (trusted & untrusted), trusted turn hintOnly + [Code search] injection/stripping, and pre-spawn cancel', async () => {
  let releaseDescribe = null;
  let onDescribeEnter = null;
  const extDescribeCalls = [];
  const extSemantic = {
    async describeTarget(_abs, _root, deps) {
      extDescribeCalls.push({ hintOnly: Boolean(deps && deps.hintOnly) });
      if (onDescribeEnter) {
        const fn = onDescribeEnter;
        onDescribeEnter = null;
        fn();
      }
      if (releaseDescribe) await releaseDescribe;
      return { ok: true, proxyUp: true, ready: true, name: 'workspace', summary: '5 blocks', detail: '', hint: '[Code search] ready\n\n' };
    },
    async queryIndex(_abs, _root, q) {
      return { ok: true, notice: `0.900  app.js:1-2 (${q})` };
    },
    async beginIndex() {
      return {
        ok: true,
        notice: 'Indexing workspace.',
        name: 'workspace',
        promise: Promise.resolve({ ok: false, notice: 'Code index failed: timeout' }),
      };
    },
    isIndexing() { return false; },
    dispose() {},
  };

  const h = loadExtensionHarness({ isTrusted: true, semantic: extSemantic });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await waitFor(() => view.msgs.some((m) => m.type === 'codeStatus' && m.summary === '5 blocks'));

    // /search returns notice without spawning grok
    view.msgs.length = 0;
    const beforeSpawns = h.spawned.length;
    await view.send({ type: 'send', text: '/search auth flow' });
    assert.equal(h.spawned.length, beforeSpawns);
    assert.ok(view.msgs.some((m) => m.type === 'event' && /app\.js:1-2 \(auth flow\)/.test(m.event.text)));

    // codeRefresh failure does not double-prefix
    view.msgs.length = 0;
    await view.send({ type: 'codeRefresh' });
    await waitFor(() => view.msgs.some((m) => m.type === 'event' && /Code index failed: timeout/.test(m.event.text)));
    assert.equal(view.msgs.some((m) => m.type === 'event' && /Code index failed:.*Code index failed:/i.test(m.event.text)), false);

    // Completed trusted turn passes hintOnly:true, injects [Code search] into stdin ONLY, and strips it from turn_start!
    extDescribeCalls.length = 0;
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'inspect parser' });
    assert.equal(extDescribeCalls.some((c) => c.hintOnly === true), true, 'extension runTurn must pass { hintOnly: true }');
    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turnSpawn, 'trusted turn must spawn grok');
    assert.match(turnSpawn.proc.stdin.written, /\[Code search\] ready/);
    assert.match(turnSpawn.proc.stdin.written, /inspect parser/);
    const turnStartEvt = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_start');
    assert.ok(turnStartEvt, 'turn_start event must be posted to chat webview');
    assert.equal(turnStartEvt.event.prompt, 'inspect parser');
    assert.equal(String(turnStartEvt.event.prompt).includes('[Code search]'), false);
    turnSpawn.proc.exitCode = 0;
    turnSpawn.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'event' && m.event.kind === 'turn_end'));

    // Pre-spawn cancel during await semantic.describeTarget prevents spawning grok
    let unlock;
    releaseDescribe = new Promise((r) => { unlock = r; });
    const entered = new Promise((r) => { onDescribeEnter = r; });
    const turnsBefore = h.spawned.filter((s) => s.args.includes('-p')).length;
    const turnP = view.send({ type: 'send', text: 'stop me pre-spawn' });
    await entered;
    await view.send({ type: 'stop' });
    unlock();
    releaseDescribe = null;
    await turnP;
    assert.equal(h.spawned.filter((s) => s.args.includes('-p')).length, turnsBefore, 'pre-spawn stop must prevent spawning grok');

    // Untrusted workspace refuses /search, codeRefresh, and codeStatus
    h.vscodeStub.workspace.isTrusted = false;
    view.msgs.length = 0;
    await view.send({ type: 'codeStatus' });
    await view.send({ type: 'send', text: '/search auth' });
    await view.send({ type: 'codeRefresh' });
    assert.ok(view.msgs.some((m) => m.type === 'codeStatus' && /Trust this workspace/.test(m.summary)));
    assert.ok(view.msgs.some((m) => m.type === 'event' && /Trust this workspace before searching/.test(m.event.text)));
    assert.ok(view.msgs.some((m) => m.type === 'event' && /Trust this workspace before building/.test(m.event.text)));
  } finally {
    h.cleanup();
  }
});

test('Code row reports status + proxy recovery details, full state matrix (indexing/kilo-skip/kilo-unreadable/workspace-override), two-step confirm, Check/expand fresh probes, and inline Search', () => {
  const dom = makeMinimalDom([
    'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', 'queueRow', 'codeBlock', 'codeSummary', 'codeBody',
    'codeStatusText', 'codeMetaLine', 'codeDetailLine', 'codeProgressLine', 'codeProxyInfo',
    ['codeToggle', 'button'], ['codeCheck', 'button'], ['codeRefresh', 'button'], ['codeSearch', 'button'],
    ['codeStartProxy', 'button'], ['codeStopProxy', 'button'], ['codeCopyProxy', 'button'],
    ['codeSourceSelect', 'select'], ['codeKiloDbSelect', 'select'], ['codeAutoHintSelect', 'select'],
    ['codeLimitInput', 'input'], ['codeMinScoreInput', 'input'], ['codeClearLocal', 'button'],
    ['codeSearchInput', 'input'], ['codeSearchSubmit', 'button'], 'codeSearchResults',
  ]);
  const src = fs.readFileSync(path.join(__dirname, '../media/chat.js'), 'utf8');
  vm.runInNewContext(src, dom.sandbox, { filename: 'media/chat.js' });

  // No duplicate startup codeStatus message (ready pushes it!)
  assert.equal(dom.posted.some((m) => m.type === 'codeStatus'), false, 'chat.js must not emit duplicate startup codeStatus');

  const summary = dom.byId.get('codeSummary');
  const toggle = dom.byId.get('codeToggle');
  const checkBtn = dom.byId.get('codeCheck');
  const body = dom.byId.get('codeBody');
  const input = dom.byId.get('input');
  const refreshBtn = dom.byId.get('codeRefresh');
  const searchBtn = dom.byId.get('codeSearch');
  const searchInp = dom.byId.get('codeSearchInput');
  const searchSubmit = dom.byId.get('codeSearchSubmit');
  const clearBtn = dom.byId.get('codeClearLocal');
  const startProxyBtn = dom.byId.get('codeStartProxy');
  const stopProxyBtn = dom.byId.get('codeStopProxy');
  toggle.setAttribute('aria-expanded', 'false');
  body.setAttribute('hidden', '');
  dom.posted.length = 0;

  // 1. Proxy down -> buttons disabled, Start Proxy enabled, #codeDetailLine shows health URL + start command
  dom.win.dispatchMessage({
    type: 'codeStatus',
    trusted: true,
    summary: 'Embedding proxy is down. Search is unavailable.',
    root: '/workspace/demo',
    source: '',
    indexing: false,
    proxyUp: false,
    ready: false,
  });
  assert.match(summary.textContent, /Embedding proxy is down/);
  assert.match(dom.byId.get('codeDetailLine').textContent, /127\.0\.0\.1:8311\/healthz/);
  assert.match(dom.byId.get('codeDetailLine').textContent, /proxy\.py/);
  assert.equal(refreshBtn.disabled, true);
  assert.equal(searchBtn.disabled, true);
  assert.equal(startProxyBtn.disabled, false);
  assert.equal(stopProxyBtn.disabled, true);

  // Expanding #codeToggle sends { type: 'codeStatus', fresh: true }; Check also sends it
  toggle.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(body.getAttribute('hidden') == null, true);
  assert.ok(dom.posted.some((m) => m.type === 'codeStatus' && m.fresh === true), 'expanding #codeToggle must request fresh codeStatus');
  dom.posted.length = 0;
  checkBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'codeStatus' && m.fresh === true), 'Check button must request fresh codeStatus');
  toggle.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(body.getAttribute('hidden'), '');

  // 2. Shared Kilo (folder scope) + proxyUp -> Search enabled, Build Index disabled; proxy telemetry shown
  dom.win.dispatchMessage({
    type: 'codeStatus',
    trusted: true,
    summary: 'Shared Kilo index · 100 blocks',
    root: '/workspace/demo',
    source: 'kilo',
    scope: 'folder',
    dbName: 'demo-abc',
    blocks: 100,
    indexing: false,
    proxyUp: true,
    proxyHealth: { up: true, model: 'qwen/qwen3-embedding-8b', dim: 1024, cached: 42000 },
    ready: true,
  });
  assert.equal(searchBtn.disabled, false);
  assert.equal(refreshBtn.disabled, true);
  assert.equal(startProxyBtn.disabled, true);
  assert.equal(stopProxyBtn.disabled, false);
  assert.match(dom.byId.get('codeProxyInfo').textContent, /qwen\/qwen3-embedding-8b.*1024d.*42,000 cached/);

  // 3. Shared Kilo (workspace scope) -> allows building a dedicated local folder index!
  dom.win.dispatchMessage({
    type: 'codeStatus',
    trusted: true,
    summary: 'Shared Kilo index (workspace) · 100 blocks',
    root: '/workspace',
    source: 'kilo',
    scope: 'workspace',
    blocks: 100,
    indexing: false,
    proxyUp: true,
    ready: true,
  });
  assert.equal(searchBtn.disabled, false);
  assert.equal(refreshBtn.disabled, false, 'workspace-wide Kilo DB must allow building a dedicated local folder index');

  // 4. kilo-skip and kilo-unreadable -> formatted cleanly (NEVER raw kilo-skip/kilo-unreadable) and allow local override build!
  for (const [srcKind, expectedLabel] of [['kilo-skip', /Shared Kilo \(incompatible/], ['kilo-unreadable', /Shared Kilo \(unreadable\)/]]) {
    dom.win.dispatchMessage({
      type: 'codeStatus',
      trusted: true,
      summary: 'Incompatible index',
      root: '/workspace/demo',
      source: srcKind,
      foundDim: 1536,
      indexing: false,
      proxyUp: true,
      ready: false,
    });
    assert.equal(searchBtn.disabled, true);
    assert.equal(refreshBtn.disabled, false, `${srcKind} must allow building a local index`);
    const meta = dom.byId.get('codeMetaLine').textContent;
    assert.match(meta, expectedLabel);
    assert.equal(meta.includes(srcKind), false, `UI must never render raw "${srcKind}"`);
  }

  // 5. indexing: true -> #codeSearch disabled, #codeRefresh switches to Cancel and posts codeCancel!
  dom.posted.length = 0;
  dom.win.dispatchMessage({
    type: 'codeStatus',
    trusted: true,
    summary: 'Indexing… embedded 2/5 batches',
    root: '/workspace/demo',
    source: 'local',
    indexing: true,
    progress: { phase: 'embed', doneBatches: 2, totalBatches: 5, text: 'embedded 2/5 batches' },
    proxyUp: true,
    ready: true,
  });
  assert.equal(searchBtn.disabled, true, '#codeSearch must be disabled while indexing');
  assert.equal(refreshBtn.disabled, false);
  assert.equal(refreshBtn.textContent, 'Cancel');
  refreshBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'codeCancel'));

  // 6. Local index + proxyUp -> two-step confirm on Build Index/Re-index and Clear Local Index
  dom.posted.length = 0;
  dom.win.dispatchMessage({
    type: 'codeStatus',
    trusted: true,
    summary: '42 blocks · updated 2026-12-27',
    root: '/workspace/demo',
    source: 'local',
    hasLocalIndex: true,
    indexing: false,
    proxyUp: true,
    ready: true,
    canBuildLocal: true,
    canClearLocal: true,
  });
  assert.equal(refreshBtn.textContent, 'Re-index');
  refreshBtn.dispatch('click');
  assert.equal(refreshBtn.textContent, 'Confirm re-index', 'first click must arm two-step confirm');
  assert.equal(dom.posted.some((m) => m.type === 'codeRefresh'), false);
  refreshBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'codeRefresh' && m.forceLocal === true));

  dom.posted.length = 0;
  clearBtn.dispatch('click');
  assert.equal(clearBtn.textContent, 'Confirm clear');
  assert.equal(dom.posted.some((m) => m.type === 'codeClearLocal'), false);
  clearBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'codeClearLocal'));

  // 7. Inline semantic search decoupled from #input draft + structured clickable file:line results!
  dom.posted.length = 0;
  input.value = 'my untouched composer draft';
  searchInp.value = 'authentication handler';
  searchSubmit.dispatch('click');
  assert.equal(input.value, 'my untouched composer draft', 'inline search must never touch #input draft');
  assert.equal(searchSubmit.disabled, true);
  assert.equal(searchSubmit.textContent, 'Searching…');
  assert.ok(dom.posted.some((m) => m.type === 'codeSearch' && m.question === 'authentication handler'));

  dom.win.dispatchMessage({
    type: 'codeSearchResults',
    ok: true,
    question: 'authentication handler',
    results: [{ score: 0.912, file: 'lib/auth.js', startLine: 42, endLine: 55, preview: 'function verifyToken() {' }],
    notice: '0.912  lib/auth.js:42-55',
  });
  assert.equal(searchSubmit.disabled, false);
  assert.equal(searchSubmit.textContent, 'Search');
  const pathBtn = dom.byId.get('codeSearchResults').querySelector('.code-result-path');
  assert.ok(pathBtn && pathBtn.textContent === 'lib/auth.js:42-55');
  dom.posted.length = 0;
  pathBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'openFile' && m.path === 'lib/auth.js' && m.line === 42));
});

test('semantic v0.8.4: proxyHealth memo/coalescing/fresh via cfg.fetchImpl, runProcess timeout escalation + AbortSignal, beginIndex+dispose lock unlink, indexNameFor slash/dot normalization, resolveNodeBin, startProxy/stopProxy identity, and codeIndex stale drops', async () => {
  const { createCodeIndexController } = require('../lib/code-index');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84-ws-'));
  const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84-idx-'));
  const kiloRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84-kilo-'));

  try {
    // 1. indexNameFor slash-collision (a/b vs a-b) & dot-folder (.github) normalization
    fs.mkdirSync(path.join(ws, 'a', 'b'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'a-b'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.github'), { recursive: true });
    const abSlash = semantic.indexNameFor(path.join(ws, 'a', 'b'), ws);
    const abDash = semantic.indexNameFor(path.join(ws, 'a-b'), ws);
    const dotDir = semantic.indexNameFor(path.join(ws, '.github'), ws);
    assert.equal(abSlash.ok, true);
    assert.equal(abDash.ok, true);
    assert.equal(dotDir.ok, true);
    assert.notEqual(abSlash.name, abDash.name, 'a/b and a-b must not collide');
    assert.equal(abSlash.relPosix, 'a/b');
    assert.equal(dotDir.name.startsWith('.'), false, 'dot-folder index name must not start with "."');

    // 2. proxyHealth memo, in-flight coalescing, and fresh: true bypass via cfg.fetchImpl
    let fetchCalls = 0;
    let releaseFetch = null;
    const healthClient = createSemanticClient({
      workspaceRoot: ws,
      fetchImpl: async () => {
        fetchCalls += 1;
        if (releaseFetch) await releaseFetch;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            model: 'qwen/qwen3-embedding-8b',
            dim: 1024,
            cached: 12345,
            cacheBackend: 'sqlite',
            pid: 4242,
            uptimeSec: 99.5,
            migrating: false,
          }),
        };
      },
    });
    let unlockFetch;
    releaseFetch = new Promise((r) => { unlockFetch = r; });
    const [h1, h2] = await Promise.all([
      healthClient.proxyHealth(),
      healthClient.proxyHealth(),
      Promise.resolve().then(() => unlockFetch()),
    ]);
    releaseFetch = null;
    assert.equal(fetchCalls, 1, 'concurrent proxyHealth calls must coalesce into 1 fetch');
    assert.equal(h1.up, true);
    assert.equal(h1.model, 'qwen/qwen3-embedding-8b');
    assert.equal(h1.cached, 12345);
    assert.equal(h1.cacheBackend, 'sqlite');
    assert.equal(h2.pid, 4242);

    // Memo hit avoids second fetch
    await healthClient.proxyHealthy();
    assert.equal(fetchCalls, 1, 'memoized proxyHealthy must reuse cached result within 15s');
    // fresh: true bypasses memo
    await healthClient.proxyHealth({ fresh: true });
    assert.equal(fetchCalls, 2, 'fresh: true must bypass 15s proxyHealth memo');
    await healthClient.dispose();

    // 3. resolveNodeBin honors SEMANTIC_NODE env var
    const fakeNode = path.join(ws, 'fake-node');
    fs.writeFileSync(fakeNode, '#!/bin/sh\n');
    const prevNodeEnv = process.env.SEMANTIC_NODE;
    try {
      process.env.SEMANTIC_NODE = fakeNode;
      const nodeClient = createSemanticClient({ workspaceRoot: ws });
      assert.equal(await nodeClient.resolveNodeBin(), fakeNode);
      await nodeClient.dispose();
    } finally {
      if (prevNodeEnv === undefined) delete process.env.SEMANTIC_NODE;
      else process.env.SEMANTIC_NODE = prevNodeEnv;
    }

    // 4. runProcess timeout SIGTERM -> SIGKILL escalation & AbortSignal
    let spawnedProc = null;
    const escClient = createSemanticClient({
      workspaceRoot: ws,
      spawn: () => {
        spawnedProc = makeFakeProc();
        return spawnedProc;
      },
    });
    const toRes = await escClient.runProcess('node', ['hang.js'], {
      cwd: ws,
      timeoutMs: 25,
      killGraceMs: 25,
    });
    assert.equal(toRes.ok, false);
    assert.equal(toRes.timedOut, true);
    assert.ok(spawnedProc.killSigs.includes('SIGTERM') && spawnedProc.killSigs.includes('SIGKILL'), `expected SIGTERM->SIGKILL, got ${JSON.stringify(spawnedProc.killSigs)}`);

    const ac = new AbortController();
    const abortP = escClient.runProcess('node', ['hang2.js'], {
      cwd: ws,
      timeoutMs: 0,
      killGraceMs: 25,
      signal: ac.signal,
    });
    await waitFor(() => spawnedProc && spawnedProc.killSigs.length === 0);
    ac.abort();
    const abortRes = await abortP;
    assert.equal(abortRes.aborted, true);
    assert.ok(spawnedProc.killSigs.includes('SIGTERM'));
    await escClient.dispose();

    // 5. beginIndex() + dispose() terminates running child AND unlinks .refresh.lock!
    const fakeTool = path.join(ws, 'fake_semantic.py');
    fs.writeFileSync(fakeTool, '# stub\n');
    let idxChild = null;
    const lockClient = createSemanticClient({
      workspaceRoot: ws,
      toolPath: fakeTool,
      indexRoot: indexes,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
      spawn: () => {
        idxChild = makeFakeProc();
        idxChild.pid = 0;
        const origKill = idxChild.kill.bind(idxChild);
        idxChild.kill = (sig) => {
          origKill(sig);
          if (sig === 'SIGTERM') {
            setImmediate(() => {
              idxChild.signalCode = 'SIGTERM';
              idxChild.emit('exit', null, 'SIGTERM');
              idxChild.emit('close', null, 'SIGTERM');
            });
          }
          return true;
        };
        return idxChild;
      },
    });
    const lockPath = path.join(indexes, '.refresh.lock');
    const begun = await lockClient.beginIndex(ws, ws, { forceLocal: true });
    assert.equal(begun.ok, true);
    await waitFor(() => idxChild !== null && fs.existsSync(lockPath));
    await lockClient.dispose();
    assert.equal(fs.existsSync(lockPath), false, 'awaiting semantic.dispose() must unlink .refresh.lock');
    await begun.promise;

    // 6. 0-row Kilo DB classified as kilo-empty (ready: false) + explicit kiloDb & --prefix subfolder query
    const wsHash = semantic.pathHash(ws);
    const subDir = path.join(ws, 'a', 'b');
    const kiloDbName = `workspace-${wsHash}-cfg`;
    fs.mkdirSync(path.join(kiloRoot, kiloDbName, 'vector.lance'), { recursive: true });
    const kClient = createSemanticClient({
      workspaceRoot: ws,
      kiloRoot,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    });
    const emptyDesc = await kClient.describeTarget(subDir, ws, {
      kiloInspect: async () => ({ dim: 1024, blocks: 0, compatible: true, ready: false }),
    });
    assert.equal(emptyDesc.ready, false);
    assert.equal(emptyDesc.source, 'kilo-empty');

    let capturedSearchOpts = null;
    const subQuery = await kClient.queryIndex(subDir, ws, 'find symbol', {
      kiloDb: kiloDbName,
      limit: 12,
      minScore: 0.42,
      kiloInspect: async () => ({ dim: 1024, blocks: 500, compatible: true, ready: true, dbName: kiloDbName }),
      kiloSearch: async (root, q, opts) => {
        capturedSearchOpts = { root, q, opts };
        return '0.810  a/b/file.js:10-20\n       const x = 1;\n';
      },
    });
    assert.equal(subQuery.ok, true);
    assert.equal(capturedSearchOpts.opts.prefix, 'a/b', 'workspace Kilo DB query from subfolder must pass --prefix');
    assert.equal(capturedSearchOpts.opts.dbName, kiloDbName);
    assert.equal(capturedSearchOpts.opts.limit, 12);
    assert.equal(capturedSearchOpts.opts.minScore, 0.42);
    assert.equal(subQuery.results.length, 1);
    assert.equal(subQuery.results[0].file, 'a/b/file.js');
    assert.equal(subQuery.results[0].startLine, 10);
    await kClient.dispose();

    // 7. stopProxy refuses non-proxy process identity; kills verified proxy PID
    const killedPids = [];
    const badStopClient = createSemanticClient({
      workspaceRoot: ws,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, pid: 55555 }) }),
      readCmdline: async () => '/usr/bin/node unrelated-server.js',
      kill: (pid, sig) => killedPids.push([pid, sig]),
    });
    const refused = await badStopClient.stopProxy({ waitMs: 250 });
    assert.equal(refused.ok, false);
    assert.match(refused.notice, /identity did not match/i);
    assert.equal(killedPids.length, 0);
    await badStopClient.dispose();

    let proxyAlive = true;
    const goodStopClient = createSemanticClient({
      workspaceRoot: ws,
      fetchImpl: async () => (proxyAlive
        ? { ok: true, json: async () => ({ ok: true, pid: 55556 }) }
        : { ok: false }),
      readCmdline: async () => 'python3 /workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py',
      kill: (pid, sig) => {
        killedPids.push([pid, sig]);
        proxyAlive = false;
      },
    });
    const stopped = await goodStopClient.stopProxy({ waitMs: 500 });
    assert.equal(stopped.ok, true);
    assert.deepEqual(killedPids, [[55556, 'SIGTERM']]);
    await goodStopClient.dispose();

    // 8. codeIndex stale statusSeq drops & post-dispose suppression
    const postedStatuses = [];
    const postedNotices = [];
    let releaseFirstDescribe = null;
    let callNum = 0;
    let resolveIndexPromise = null;
    const ctrl = createCodeIndexController({
      semantic: {
        async describeTarget() {
          callNum += 1;
          const myNum = callNum;
          if (myNum === 1) {
            await new Promise((r) => { releaseFirstDescribe = r; });
            return { ok: true, proxyUp: false, ready: false, summary: 'STALE-1' };
          }
          return { ok: true, proxyUp: true, ready: true, summary: 'FRESH-2', source: 'local', blocks: 9 };
        },
        async beginIndex() {
          return {
            ok: true,
            name: 'workspace',
            notice: 'Started',
            promise: new Promise((r) => { resolveIndexPromise = r; }),
          };
        },
        isIndexing: () => false,
        dispose: () => Promise.resolve(),
      },
      getCwd: () => ws,
      getWorkspaceRoot: () => ws,
      isTrusted: () => true,
      postCodeStatus: (p) => postedStatuses.push(p),
      postNotice: (t) => postedNotices.push(t),
    });
    const pSlow = ctrl.publishStatus();
    const pFast = ctrl.publishStatus({ fresh: true });
    await pFast;
    releaseFirstDescribe();
    await pSlow;
    assert.equal(postedStatuses.length, 1, 'stale earlier publishStatus must be dropped by statusSeq');
    assert.equal(postedStatuses[0].summary, 'FRESH-2');

    await ctrl.refresh({ forceLocal: true });
    postedStatuses.length = 0;
    postedNotices.length = 0;
    await ctrl.dispose();
    // Late promise settlement after dispose() MUST be suppressed!
    resolveIndexPromise({ ok: true, notice: 'LATE NOTICE AFTER DISPOSE' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(postedNotices.length, 0, 'post-dispose index promise settlement must be suppressed');
    assert.equal(postedStatuses.length, 0, 'post-dispose status broadcast must be suppressed');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(indexes, { recursive: true, force: true });
    fs.rmSync(kiloRoot, { recursive: true, force: true });
  }
});

test('semantic v0.8.4 review fixes: strict matchesProxyIdentity, health {ok:false}, startProxy single-flight, custom indexRoot/proxyUrl env, collections default kind, subfolder explicit kiloDb prefix, fresh-probe preservation, and inline search disconnect reset', async () => {
  const { createCodeIndexController } = require('../lib/code-index');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84r-ws-'));
  const sub = path.join(ws, 'subpkg');
  const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84r-idx-'));
  const kiloRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sem84r-kilo-'));
  fs.mkdirSync(sub, { recursive: true });

  try {
    // 1. matchesProxyIdentity rejects substring / flag / wrong-dir impersonation
    const scriptPath = '/workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py';
    assert.equal(semantic.matchesProxyIdentity(`python3 ${scriptPath}`, scriptPath), true);
    assert.equal(semantic.matchesProxyIdentity(`/usr/bin/env python3 -u ${scriptPath} 8311`, scriptPath), true);
    assert.equal(semantic.matchesProxyIdentity('python3 embedding-proxy/proxy.py', scriptPath), true);
    assert.equal(semantic.matchesProxyIdentity('python3 proxy.py', scriptPath), true);
    assert.equal(semantic.matchesProxyIdentity('python3 /tmp/other/my_proxy.py', scriptPath), false);
    assert.equal(semantic.matchesProxyIdentity('python3 /tmp/proxy.py', scriptPath), false);
    assert.equal(semantic.matchesProxyIdentity('python3 -c "# proxy.py"', scriptPath), false);

    // 2. proxyHealth treats HTTP 200 { ok: false } as down
    const badHealthClient = createSemanticClient({
      workspaceRoot: ws,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false, model: 'x', dim: 1024 }) }),
    });
    const bh = await badHealthClient.proxyHealth({ fresh: true });
    assert.equal(bh.up, false);
    assert.equal(bh.ok, false);
    await badHealthClient.dispose();

    // 3. startProxy single-flight coalescing prevents duplicate spawns on concurrent clicks
    const fakeProxy = path.join(ws, 'proxy.py');
    fs.writeFileSync(fakeProxy, '# stub\n');
    let proxySpawnCount = 0;
    let healthyAfter = false;
    const sfClient = createSemanticClient({
      workspaceRoot: ws,
      proxyScript: fakeProxy,
      proxyLogPath: path.join(ws, 'proxy.log'),
      fetchImpl: async () => (healthyAfter ? { ok: true, json: async () => ({ ok: true, pid: 1234 }) } : { ok: false }),
      spawn: () => {
        proxySpawnCount += 1;
        setTimeout(() => { healthyAfter = true; }, 40);
        const p = makeFakeProc();
        p.unref = () => {};
        return p;
      },
    });
    const [r1, r2] = await Promise.all([sfClient.startProxy({ waitMs: 500 }), sfClient.startProxy({ waitMs: 500 })]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(proxySpawnCount, 1, 'concurrent startProxy calls must coalesce into 1 spawn');
    await sfClient.dispose();

    // 4. clearLocalIndex forwards custom SEMANTIC_INDEX_ROOT and EMBEDDING_PROXY_URL in child env
    const fakeTool = path.join(ws, 'semantic_search.py');
    fs.writeFileSync(fakeTool, '# stub\n');
    let capturedEnv = null;
    const envClient = createSemanticClient({
      workspaceRoot: ws,
      toolPath: fakeTool,
      indexRoot: indexes,
      proxyUrl: 'http://127.0.0.1:18311',
      spawn: (_bin, _args, opts) => {
        capturedEnv = opts && opts.env;
        const p = makeFakeProc();
        setImmediate(() => {
          p.stdout.emit('data', 'cleared: workspace\n');
          p.exitCode = 0;
          p.emit('close', 0, null);
        });
        return p;
      },
    });
    const cleared = await envClient.clearLocalIndex(ws, ws);
    assert.equal(cleared.ok, true);
    assert.equal(capturedEnv.SEMANTIC_INDEX_ROOT, indexes);
    assert.equal(capturedEnv.EMBEDDING_PROXY_URL, 'http://127.0.0.1:18311');
    await envClient.dispose();

    // 5. findKiloIndex accepts collections.json entries omitting `kind` (matching kilo-query.js)
    const colDb = 'custom-collection-db';
    fs.mkdirSync(path.join(kiloRoot, colDb, 'vector.lance'), { recursive: true });
    fs.writeFileSync(path.join(kiloRoot, 'collections.json'), JSON.stringify([
      { id: 'c1', name: 'MyCol', workspacePath: ws, dbName: colDb },
    ]));
    const foundCol = await semantic.findKiloIndex(ws, kiloRoot);
    assert.ok(foundCol && foundCol.dbName === colDb, 'findKiloIndex must default omitted collection kind to physical');

    // 6. Explicit workspace-wide Kilo DB from subfolder (cwd === workspaceRoot) resolves --prefix & ancestor root!
    let capturedQueryOpts = null;
    const subClient = createSemanticClient({
      workspaceRoot: sub,
      kiloRoot,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    });
    const descWithWs = await subClient.describeTarget(sub, sub, {
      kiloDb: colDb,
      kiloDbWorkspacePath: ws,
      kiloInspect: async () => ({ dim: 1024, blocks: 200, compatible: true, ready: true, dbName: colDb }),
    });
    assert.equal(descWithWs.ready, true);
    assert.equal(descWithWs.scope, 'workspace');
    assert.equal(descWithWs.prefix, 'subpkg');
    assert.equal(fs.realpathSync(descWithWs.root), fs.realpathSync(ws));

    const ctrlSub = createCodeIndexController({
      semantic: {
        describeTarget: (a, b, d) => subClient.describeTarget(a, b, {
          ...d,
          kiloInspect: async () => ({ dim: 1024, blocks: 200, compatible: true, ready: true, dbName: colDb }),
        }),
        listKiloDatabases: async () => ({
          ok: true,
          databases: [{ dbName: colDb, dim: 1024, blocks: 200, compatible: true, ready: true, workspacePath: ws }],
        }),
        queryIndex: (a, b, q, d) => subClient.queryIndex(a, b, q, {
          ...d,
          kiloInspect: async () => ({ dim: 1024, blocks: 200, compatible: true, ready: true, dbName: colDb }),
          kiloSearch: async (rootArg, _q, o) => {
            capturedQueryOpts = { root: rootArg, opts: o };
            return '0.880  subpkg/index.js:5-10\n       export {};\n';
          },
        }),
        isIndexing: () => false,
        dispose: () => subClient.dispose(),
      },
      getCwd: () => sub,
      getWorkspaceRoot: () => sub,
      isTrusted: () => true,
      getConfig: () => ({ source: 'auto', kiloDb: colDb, autoHint: 'first-turn', searchLimit: 8, searchMinScore: 0.35 }),
    });
    const stSub = await ctrlSub.publishStatus({ fresh: true });
    assert.equal(stSub.prefix, 'subpkg');
    assert.equal(fs.realpathSync(stSub.root), fs.realpathSync(ws));
    await ctrlSub.search('find export', { inline: true });
    assert.equal(capturedQueryOpts.opts.prefix, 'subpkg');
    assert.equal(capturedQueryOpts.opts.dbName, colDb);
    await ctrlSub.dispose();

    // 7. Non-fresh publishStatus superseding an in-flight fresh probe preserves fresh: true!
    const freshFlags = [];
    let releaseProbe1 = null;
    const freshCtrl = createCodeIndexController({
      semantic: {
        async describeTarget(_a, _b, d) {
          freshFlags.push(Boolean(d && d.freshProxy));
          if (freshFlags.length === 1) {
            await new Promise((r) => { releaseProbe1 = r; });
          }
          return { ok: true, proxyUp: true, ready: true, summary: 'ok' };
        },
        isIndexing: () => false,
        dispose: () => Promise.resolve(),
      },
      getCwd: () => ws,
      getWorkspaceRoot: () => ws,
      isTrusted: () => true,
    });
    const p1 = freshCtrl.publishStatus({ fresh: true });
    const p2 = freshCtrl.publishStatus({ fresh: false });
    await p2;
    releaseProbe1();
    await p1;
    assert.deepEqual(freshFlags, [true, true], 'non-fresh publishStatus superseding a fresh probe must preserve fresh: true');
    await freshCtrl.dispose();

    // 8. Inline search resets Searching… state cleanly on SSE disconnect (_disconnected: true)
    const dom = makeMinimalDom([
      'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
      ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
      'statsLabel', 'authDot', 'hint', 'queueRow', 'codeBlock', 'codeSummary', 'codeBody',
      ['codeToggle', 'button'], ['codeSearch', 'button'], ['codeSearchInput', 'input'],
      ['codeSearchSubmit', 'button'], 'codeSearchResults',
    ]);
    const chatSrc = fs.readFileSync(path.join(__dirname, '../media/chat.js'), 'utf8');
    vm.runInNewContext(chatSrc, dom.sandbox, { filename: 'media/chat.js' });
    dom.win.dispatchMessage({ type: 'codeStatus', trusted: true, proxyUp: true, ready: true, indexing: false, summary: 'Ready' });
    dom.byId.get('codeSearchInput').value = 'disconnect test';
    dom.byId.get('codeSearchSubmit').dispatch('click');
    assert.equal(dom.byId.get('codeSearchSubmit').textContent, 'Searching…');
    assert.equal(dom.byId.get('codeSearchSubmit').disabled, true);
    dom.win.dispatchMessage({ type: 'state', state: { busy: false, _disconnected: true } });
    assert.equal(dom.byId.get('codeSearchSubmit').textContent, 'Search');
    assert.equal(dom.byId.get('codeSearchSubmit').disabled, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(indexes, { recursive: true, force: true });
    fs.rmSync(kiloRoot, { recursive: true, force: true });
  }
});
