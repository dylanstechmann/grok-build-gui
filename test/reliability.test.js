'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, waitFor, makeFakeProc, loadExtensionHarness } = require('./helpers');
const cli = require(path.join(ROOT, 'lib/cli.js'));
const events = require(path.join(ROOT, 'lib/events.js'));

// ============================================================================
// 1. lib/cli.js unit tests
// ============================================================================

test('cli: parseAuthFromLine and isSignedOutText accurately distinguish "Not logged in" from "Logged in"', () => {
  assert.equal(cli.parseAuthFromLine('Not logged in. Run `grok login`.'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('You are not logged in'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('Error: not signed in'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('Not authenticated'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('Session logged out'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('You are logged in with grok.com.'), 'signed-in');
  assert.equal(cli.parseAuthFromLine('Signed in as user@example.com'), 'signed-in');

  assert.equal(cli.isSignedOutText('Error: Not logged in'), true);
  assert.equal(cli.isSignedOutText('You are logged in with grok.com.'), false);

  const parsed = cli.parseModelsOutput('Not logged in.\nPlease run grok login.\n');
  assert.equal(parsed.auth, 'signed-out');
});

test('cli: expandHome expands ~ and ~/ paths, and parseExtraArgs/formatExtraArgs preserve spaces and quotes', () => {
  assert.equal(cli.expandHome('~/.local/bin/grok', '/home/alice'), path.join('/home/alice', '.local/bin/grok'));
  assert.equal(cli.expandHome('~', '/home/alice'), '/home/alice');
  assert.equal(cli.expandHome('/usr/bin/grok', '/home/alice'), '/usr/bin/grok');

  const parsed = cli.parseExtraArgs('--system-prompt "be concise and clear" --tag \'v 1\' --flag');
  assert.deepEqual(parsed, ['--system-prompt', 'be concise and clear', '--tag', 'v 1', '--flag']);
  const formatted = cli.formatExtraArgs(parsed);
  assert.deepEqual(cli.parseExtraArgs(formatted), parsed, 'formatExtraArgs -> parseExtraArgs must round-trip');
});

test('cli: terminateProcess escalates SIGTERM to SIGKILL even though Node sets proc.killed=true immediately, and cancels timer on exit', async () => {
  const stubborn = makeFakeProc();
  cli.terminateProcess(stubborn, { graceMs: 30, detached: false });
  assert.deepEqual(stubborn.killSigs, ['SIGTERM']);
  assert.equal(stubborn.killed, true, 'Node sets proc.killed=true right after SIGTERM');

  await waitFor(() => stubborn.killSigs.includes('SIGKILL'), 500);
  assert.deepEqual(stubborn.killSigs, ['SIGTERM', 'SIGKILL'], 'SIGKILL escalation must fire when process ignores SIGTERM');

  // Cooperative process exits promptly -> SIGKILL must NOT be sent
  const polite = makeFakeProc();
  cli.terminateProcess(polite, { graceMs: 30, detached: false });
  assert.deepEqual(polite.killSigs, ['SIGTERM']);
  polite.exitCode = 0;
  polite.emit('exit', 0, null);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(polite.killSigs, ['SIGTERM'], 'SIGKILL must NOT fire after process already exited');
});

test('cli: runCliCommand handles split UTF-8 bytes, size cap, timeout settlement, and post-exit grandchild stdio fallback', async () => {
  // 1. UTF-8 multi-byte characters & size cap
  const utfRes = await cli.runCliCommand(
    () => {
      const p = makeFakeProc();
      setImmediate(() => {
        p.stdout.emit('data', 'Hello 🌍 ');
        p.stdout.emit('data', 'X'.repeat(500));
        p.exitCode = 0;
        p.emit('close', 0, null);
      });
      return p;
    },
    '/fake/grok',
    ['--version'],
    { maxStdoutChars: 50, timeoutMs: 1000 }
  );
  assert.equal(utfRes.ok, true);
  assert.equal(utfRes.out.length, 50, 'stdout should be capped at maxStdoutChars');
  assert.ok(utfRes.out.startsWith('Hello 🌍'));

  // 2. Post-exit grandchild stdio wedge: exit fires, close NEVER fires -> settles cleanly and destroys stdio
  let wedgedProc;
  const wedgeRes = await cli.runCliCommand(
    () => {
      wedgedProc = makeFakeProc();
      setImmediate(() => {
        wedgedProc.stdout.emit('data', 'done-before-grandchild');
        wedgedProc.exitCode = 0;
        wedgedProc.emit('exit', 0, null);
        // intentionally never emit 'close'
      });
      return wedgedProc;
    },
    '/fake/grok',
    ['models'],
    { postExitGraceMs: 25, timeoutMs: 2000 }
  );
  assert.equal(wedgeRes.ok, true);
  assert.equal(wedgeRes.out, 'done-before-grandchild');
  assert.equal(wedgedProc.stdout.destroyed, true, 'post-exit fallback must destroy held stdout');

  // 3. Timeout settles cleanly even if process ignores SIGTERM & SIGKILL
  const timeoutRes = await cli.runCliCommand(
    () => makeFakeProc(),
    '/fake/grok',
    ['models'],
    { timeoutMs: 30, killGraceMs: 20 }
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.match(timeoutRes.err, /timed out/i);
});

// ============================================================================
// 2. lib/events.js unit tests
// ============================================================================

test('events: merges message_start + message_delta usage, falls back to assistant.message.usage, and does not double-count cachedReadTokens', () => {
  // 1. message_start has input+cache, message_delta only has output_tokens
  const m1 = events.createStreamMapper();
  const out1 = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 1500, cache_read_input_tokens: 10000, output_tokens: 1 } } } },
    { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 300 } } },
  ].flatMap((l) => m1.map(l));
  const u1 = out1.filter((e) => e.kind === 'usage_update');
  assert.equal(u1.length, 2);
  assert.equal(u1[0].contextTokens, 11501);
  assert.equal(u1[1].contextTokens, 11800, 'message_delta must preserve input/cache tokens from message_start');

  // 2. assistant.message.usage captured when stream_events lacked usage
  const m2 = events.createStreamMapper();
  const out2 = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 4000, output_tokens: 50, cache_read_input_tokens: 1000 } } },
  ].flatMap((l) => m2.map(l));
  const u2 = out2.find((e) => e.kind === 'usage_update');
  assert.ok(u2, 'assistant.message.usage must be captured when stream_event had no usage');
  assert.equal(u2.contextTokens, 5050);

  // 3. grok usage payload with cachedReadTokens must NOT double-count cachedReadTokens
  assert.equal(
    events.extractContextTokens({ inputTokens: 18253, outputTokens: 40, cachedReadTokens: 10112 }),
    18293,
    'cachedReadTokens is already included in grok usage inputTokens'
  );
  // Anthropic stream usage still sums input_tokens + cache_read_input_tokens + output_tokens
  assert.equal(
    events.extractContextTokens({ input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 100 }),
    12100
  );
});

test('events: supports server_tool_use, web_search_tool_result (deduped + errors), result.errors, and preserves plain user JSON in summarize()', () => {
  const m = events.createStreamMapper();
  const mapped = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'ws1' } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv-1', name: 'web_search', input: {} } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"grok cli"}' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    {
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'web_search_tool_result',
          tool_use_id: 'srv-1',
          content: [{ type: 'web_search_result', title: 'xAI Docs', url: 'https://docs.x.ai' }],
        },
      },
    },
    // Whole assistant message echo should not duplicate server_tool_use or web_search_tool_result
    {
      type: 'assistant',
      message: {
        id: 'ws1',
        content: [
          { type: 'server_tool_use', id: 'srv-1', name: 'web_search', input: { query: 'grok cli' } },
          { type: 'web_search_tool_result', tool_use_id: 'srv-1', content: [{ type: 'web_search_result', title: 'xAI Docs', url: 'https://docs.x.ai' }] },
        ],
      },
    },
    { type: 'result', subtype: 'error', is_error: true, errors: ['Rate limit exceeded', 'Try again later'], session_id: 's1' },
  ].flatMap((l) => m.map(l));

  // Also test web_search_tool_result_error handling
  const mErr = events.createStreamMapper();
  const wsErr = mErr.map({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'web_search_tool_result',
        tool_use_id: 'srv-err-1',
        content: { type: 'web_search_tool_result_error', error_code: 'rate_limited' },
      },
    },
  });
  assert.equal(wsErr.length, 1);
  assert.equal(wsErr[0].kind, 'tool_end');
  assert.equal(wsErr[0].ok, false);
  assert.equal(wsErr[0].result, 'rate_limited');

  const starts = mapped.filter((e) => e.kind === 'tool_start');
  const ends = mapped.filter((e) => e.kind === 'tool_end');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, 'Web search');
  assert.deepEqual(starts[0].args, { query: 'grok cli' });
  assert.equal(ends.length, 1);
  assert.equal(ends[0].ok, true);
  assert.ok(ends[0].result.includes('xAI Docs'));

  const res = mapped.find((e) => e.kind === 'result');
  assert.equal(res.ok, false);
  assert.deepEqual(res.errors, ['Rate limit exceeded', 'Try again later']);
  assert.match(res.text, /Rate limit exceeded/);

  // summarize() must NOT strip fields from plain user JSON files
  const userJson = '{"message":"hello","status":200,"nested":{"a":1}}';
  assert.equal(events.summarize(userJson), userJson, 'plain user JSON must be preserved intact');
  // But Grok CLI envelopes still unwrap cleanly
  const grokEnv = JSON.stringify({ type: 'ReadFile', FileContent: { content_concise: '1->ok' } });
  assert.equal(events.summarize(grokEnv), '1->ok');
});

// ============================================================================
// 3. Extension reliability & race tests
// ============================================================================

test('reliability: close handler unlocks UI immediately even if .gitignore toast stays open, and late dismissal cannot clobber Turn 2 stop', async () => {
  let resolveToast;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-gi-ws-'));
  fs.mkdirSync(path.join(tmpDir, '.git'));

  const h = loadExtensionHarness({
    tmpDir,
    showInformationMessage: () => new Promise((r) => { resolveToast = r; }),
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Turn 1' });
    const t1 = h.spawned.find((s) => s.args.includes('-p'));

    view.msgs.length = 0;
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-gi', result: 'ok' }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);

    // UI must unlock IMMEDIATELY without waiting for the .gitignore toast!
    const unlocked = view.msgs.find((m) => m.type === 'state' && m.state.busy === false);
    assert.ok(unlocked, 'close handler must unlock UI synchronously before awaiting disk/toast');

    // Wait for toast to be opened in the background
    await waitFor(() => typeof resolveToast === 'function');

    // Start Turn 2 and press Stop while Turn 1's .gitignore toast is still open
    await view.send({ type: 'send', text: 'Turn 2' });
    const t2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    await view.send({ type: 'stop' });

    // Dismiss Turn 1's toast now — must NOT clobber Turn 2's killedByUser flag!
    resolveToast('Not now');
    await new Promise((r) => setImmediate(r));

    view.msgs.length = 0;
    t2.proc.exitCode = null;
    t2.proc.signalCode = 'SIGTERM';
    t2.proc.emit('close', null, 'SIGTERM');

    const turnEnd = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_end');
    assert.ok(turnEnd && turnEnd.event.cancelled === true, 'Turn 2 stop must remain cancelled even after Turn 1 toast resolves');
    assert.ok(!view.msgs.some((m) => m.type === 'event' && m.event.kind === 'turn_error'), 'cancelled Turn 2 must not emit turn_error');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: streamPartial=false omits --include-partial-messages, Turn 2 refreshes context tokens, and stale --resume clears session', async () => {
  const h = loadExtensionHarness({ config: { streamPartial: false } });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Turn 1' });

    const t1 = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(!t1.args.includes('--include-partial-messages'), 'streamPartial=false must omit --include-partial-messages');

    t1.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-np', model: 'grok-4.7' }) + '\n');
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Whole reply' }], usage: { input_tokens: 1000, output_tokens: 200 } } }) + '\n');
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-np', result: 'Whole reply', usage: { input_tokens: 1000, output_tokens: 200 }, modelUsage: { 'grok-4.7': { contextWindow: 100000 } } }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history'));

    // Turn 2: no usage_update event, only result.usage with HIGHER context tokens -> must NOT stay stuck on Turn 1's 1200!
    await view.send({ type: 'send', text: 'Turn 2' });
    const t2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    assert.ok(t2.args.includes('--resume') && t2.args.includes('sid-np'));
    t2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-np', result: 'Reply 2', usage: { input_tokens: 9000, output_tokens: 500 }, modelUsage: { 'grok-4.7': { contextWindow: 100000 } } }) + '\n');
    t2.proc.exitCode = 0;
    t2.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history' && m.entries[0] && m.entries[0].turnCount === 2));

    view.msgs.length = 0;
    await view.send({ type: 'getStats' });
    const stats = view.msgs.find((m) => m.type === 'stats').stats;
    assert.equal(stats.lastContextTokens, 9500, 'Turn 2 must update lastContextTokens from result.usage instead of staying stuck on Turn 1');

    // Turn 3: stale session error clears SESSION_KEY and reports Retry hint
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Turn 3' });
    const t3 = h.spawned.filter((s) => s.args.includes('-p'))[2];
    t3.proc.stderr.emit('data', 'Error: Failed to resume session sid-np (session not found)\n');
    t3.proc.exitCode = 1;
    t3.proc.emit('close', 1, null);
    await waitFor(() => h.workspaceStateStore['grokBuild.sessionId'] === null);

    const errEv = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_error');
    assert.ok(errEv && /Stale session ID cleared/.test(errEv.event.message));
  } finally {
    h.cleanup();
  }
});

test('reliability: /usage <other-sid> does not clobber active sessionStats, reports errors, and signal exits do not say "code null"', async () => {
  let usageResponder = null;
  const h = loadExtensionHarness({
    manualUsage: true,
    customSpawn: (bin, args, opts, mk) => {
      if (args[0] === 'usage') {
        const p = mk();
        setImmediate(() => usageResponder && usageResponder(args[1], p));
        return p;
      }
      return null;
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Complete Turn 1 with session sid-active
    usageResponder = (sid, p) => {
      p.stdout.emit('data', JSON.stringify({ sessionId: sid, session: { inputTokens: 500, outputTokens: 100, costUsdTicks: 1e8, turnCount: 1 } }));
      p.exitCode = 0;
      p.emit('close', 0, null);
    };
    await view.send({ type: 'send', text: 'Hello' });
    const t1 = h.spawned.find((s) => s.args.includes('-p'));
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-active', result: 'hi', usage: { input_tokens: 500, output_tokens: 100 } }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history'));

    // Query /usage for a DIFFERENT session
    usageResponder = (sid, p) => {
      p.stdout.emit('data', JSON.stringify({ sessionId: sid, session: { inputTokens: 999999, outputTokens: 88888, costUsdTicks: 5e10, turnCount: 99 } }));
      p.exitCode = 0;
      p.emit('close', 0, null);
    };
    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/usage sid-other' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event.kind === 'addNotice' && /999,999/.test(m.event.text)));

    // Active sessionStats MUST remain sid-active, NOT sid-other!
    view.msgs.length = 0;
    await view.send({ type: 'getStats' });
    const activeStats = view.msgs.find((m) => m.type === 'stats').stats;
    assert.equal(activeStats.sessionId, 'sid-active');
    assert.equal(activeStats.inputTokens, 500);

    // Query /usage when CLI fails -> must report error clearly
    usageResponder = (_sid, p) => {
      p.stderr.emit('data', 'session not found');
      p.exitCode = 1;
      p.emit('close', 1, null);
    };
    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/usage sid-missing' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event.kind === 'addNotice' && /Could not load usage/i.test(m.event.text)));

    // Crash by signal -> must report signal, NEVER "code null"!
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Crash me' });
    const t2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    t2.proc.exitCode = null;
    t2.proc.signalCode = 'SIGKILL';
    t2.proc.emit('close', null, 'SIGKILL');
    const errMsg = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_error');
    assert.ok(errMsg);
    assert.match(errMsg.event.message, /SIGKILL/);
    assert.ok(!/code null/i.test(errMsg.event.message), 'must never say "code null"');
  } finally {
    h.cleanup();
  }
});

test('reliability: /compact checks res.ok, resets context bar, guards conversation switch, and keeps compactSeed until seeded turn succeeds', async () => {
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Complete Turn 1
    await view.send({ type: 'send', text: 'Build feature X' });
    const t1 = h.spawned.find((s) => s.args.includes('-p'));
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-c1', result: 'Built X', usage: { input_tokens: 50000, output_tokens: 1000 }, modelUsage: { 'grok-4.7': { contextWindow: 100000 } } }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history'));

    // Start /compact -> summary process fails with exitCode=1 (even with stdout) -> must reject!
    view.msgs.length = 0;
    const compactFailPromise = view.send({ type: 'send', text: '/compact' });
    const sumFail = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    sumFail.proc.stdout.emit('data', 'Error printed to stdout');
    sumFail.proc.exitCode = 1;
    sumFail.proc.emit('close', 1, null);
    await compactFailPromise;
    assert.ok(view.msgs.some((m) => m.type === 'event' && /Compaction failed/.test(m.event.text)));

    // Start /compact again -> succeeds -> resets context bar & sets compactSeed
    view.msgs.length = 0;
    const compactOkPromise = view.send({ type: 'send', text: '/compact' });
    const sumOk = await waitFor(() => h.spawned.filter((s) => s.args.includes('--max-turns'))[1]);
    sumOk.proc.stdout.emit('data', 'Dense summary of feature X');
    sumOk.proc.exitCode = 0;
    sumOk.proc.emit('close', 0, null);
    await compactOkPromise;

    const postCompactState = view.msgs.filter((m) => m.type === 'state').pop().state;
    assert.equal(postCompactState.hasCompactSeed, true);
    assert.equal(postCompactState.sessionStats.lastContextTokens, 0, '/compact must reset pre-compaction context bar');

    // Seeded turn FAILS -> compactSeed MUST be preserved for Retry!
    await view.send({ type: 'send', text: 'Continue X' });
    const seededFail = h.spawned.filter((s) => s.args.includes('streaming-messages-json'))[1];
    assert.ok(seededFail.proc.stdin.written.includes('Dense summary of feature X'));
    seededFail.proc.stderr.emit('data', 'transient network failure');
    seededFail.proc.exitCode = 1;
    seededFail.proc.emit('close', 1, null);

    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    assert.equal(view.msgs.find((m) => m.type === 'state').state.hasCompactSeed, true, 'compactSeed must be preserved when seeded turn fails');

    // Retry seeded turn SUCCEEDS -> compactSeed is cleared
    await view.send({ type: 'send', text: 'Continue X' });
    const seededOk = h.spawned.filter((s) => s.args.includes('streaming-messages-json'))[2];
    assert.ok(seededOk.proc.stdin.written.includes('Dense summary of feature X'));
    seededOk.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-c2', result: 'Continued' }) + '\n');
    seededOk.proc.exitCode = 0;
    seededOk.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'state' && m.state.hasCompactSeed === false));
  } finally {
    h.cleanup();
  }
});

test('reliability: history eviction moves updated entry to front, maxHistory trim persists & broadcasts, startup merge picks newer disk entry, and fork keeps "(fork)" title', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hist-rel-'));
  const histDir = path.join(tmpDir, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });

  // Disk has a NEWER version of conv-1 than workspaceState
  const oldIso = '2026-01-01T00:00:00.000Z';
  const newIso = '2026-06-01T00:00:00.000Z';
  fs.writeFileSync(path.join(histDir, 'conv-1.json'), JSON.stringify({
    id: 'conv-1',
    title: 'Updated On Disk',
    preview: 'Newer preview',
    createdAt: oldIso,
    updatedAt: newIso,
    sessionId: 'sid-1',
    transcript: [{ kind: 'turn_start', prompt: 'Updated On Disk' }, { kind: 'text_delta', text: 'Newer preview' }],
  }));

  const initialConvs = [{
    id: 'conv-1',
    title: 'Stale In WorkspaceState',
    preview: 'Old preview',
    createdAt: oldIso,
    updatedAt: oldIso,
    sessionId: 'sid-1',
  }];
  // Seed 11 older entries so maxHistory=10 trimming is exercised
  for (let i = 2; i <= 12; i++) {
    const iso = new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 1000).toISOString();
    const id = `conv-${i}`;
    fs.writeFileSync(path.join(histDir, `${id}.json`), JSON.stringify({
      id, title: `Old ${i}`, preview: '', createdAt: iso, updatedAt: iso, transcript: [{ kind: 'turn_start', prompt: `Old ${i}` }],
    }));
    initialConvs.push({ id, title: `Old ${i}`, preview: '', createdAt: iso, updatedAt: iso });
  }

  const h = loadExtensionHarness({
    tmpDir,
    config: { maxHistory: 20 },
    initialWorkspaceState: { 'grokBuild.conversations': initialConvs },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Startup merge MUST pick newer disk version of conv-1 and migrate to v2 key (clearing legacy key)
    await waitFor(() => {
      const store = h.workspaceStateStore['grokBuild.conversations.v2'] || [];
      const c1 = store.find((c) => c.id === 'conv-1');
      return c1 && c1.title === 'Updated On Disk';
    });
    assert.equal(h.workspaceStateStore['grokBuild.conversations'], undefined, 'legacy conversations key must be cleared after v2 migration');

    // currentState() must NEVER embed `conversations`
    const st = view.msgs.find((m) => m.type === 'state').state;
    assert.equal('conversations' in st, false, 'currentState() must not serialize full conversations array');

    // Reducing maxHistory to 10 via settings must trim, persist to workspaceState, AND broadcast history
    const settingsPanel = await h.openSettingsPanel();
    view.msgs.length = 0;
    await settingsPanel.emitMessage({ type: 'updateSetting', key: 'maxHistory', value: 10 });
    assert.equal(h.workspaceStateStore['grokBuild.conversations.v2'].length, 10, 'maxHistory trim must persist to workspaceState');
    const trimHist = view.msgs.find((m) => m.type === 'history');
    assert.ok(trimHist && trimHist.entries.length === 10, 'maxHistory trim must broadcast updated history');

    // Fork conv-1 and verify follow-up turn preserves "(fork)" in title
    const forkPromise = view.send({ type: 'forkHistory', id: 'conv-1' });
    const forkSum = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    forkSum.proc.stdout.emit('data', 'Fork summary');
    forkSum.proc.exitCode = 0;
    forkSum.proc.emit('close', 0, null);
    await forkPromise;

    await view.send({ type: 'send', text: 'Follow-up on fork' });
    const forkTurn = h.spawned.find((s) => s.args.includes('streaming-messages-json'));
    forkTurn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-fork', result: 'Forked answer' }) + '\n');
    forkTurn.proc.exitCode = 0;
    forkTurn.proc.emit('close', 0, null);
    await waitFor(() => {
      const list = h.workspaceStateStore['grokBuild.conversations.v2'] || [];
      return list.some((c) => c.sessionId === 'sid-fork');
    });
    const forkedMeta = h.workspaceStateStore['grokBuild.conversations.v2'].find((c) => c.sessionId === 'sid-fork');
    assert.ok(forkedMeta.title.endsWith(' (fork)'), `fork title must be preserved on follow-up turns, got: ${forkedMeta.title}`);
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: updateSettings suppresses refresh storm, useTerminalContext verifies clipboard + takes tail, ENOENT includes binary path, startSignIn quotes binary', async () => {
  let clipCmdCalls = 0;
  let terminalOutputToCopy = '';
  const h = loadExtensionHarness({
    config: { executablePath: '/opt/my tools/grok' },
    initialClipboard: 'USER_ORIGINAL_CLIPBOARD',
    onExecuteCommand: async (id) => {
      if (id === 'workbench.action.terminal.copySelection') {
        clipCmdCalls++;
        if (terminalOutputToCopy) h.setClipboard(terminalOutputToCopy);
        return true;
      }
      if (id === 'workbench.action.terminal.copyAllOutput') {
        clipCmdCalls++;
        return true;
      }
      return undefined;
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    const settingsPanel = await h.openSettingsPanel();

    // 1. Batch updateSettings must emit ONE state broadcast, not 6+
    view.msgs.length = 0;
    await settingsPanel.emitMessage({
      type: 'updateSettings',
      values: {
        defaultModel: 'grok-4.7',
        permissionMode: 'plan',
        showThinking: false,
        streamPartial: true,
        reasoningEffort: 'medium',
        timestamps: 'minimal',
      },
    });
    const stateMsgs = view.msgs.filter((m) => m.type === 'state');
    assert.equal(stateMsgs.length, 1, `updateSettings should emit 1 coalesced state update, got ${stateMsgs.length}`);

    // 2. useTerminalContext when terminal copies nothing -> must NOT paste USER_ORIGINAL_CLIPBOARD, and must restore it!
    view.msgs.length = 0;
    await h.vscodeStub.commands.executeCommand('grokBuild.useTerminalContext');
    assert.equal(h.getClipboard(), 'USER_ORIGINAL_CLIPBOARD', 'must restore user clipboard');
    assert.ok(!view.msgs.some((m) => m.type === 'prefill'), 'must not prefill stale clipboard when terminal copied nothing');

    // 3. useTerminalContext with long output -> takes TAIL (not head!)
    terminalOutputToCopy = 'HEAD_OLD_LINES\n' + 'A'.repeat(7000) + '\nTAIL_ERROR_STACK';
    await h.vscodeStub.commands.executeCommand('grokBuild.useTerminalContext');
    const prefillMsg = view.msgs.find((m) => m.type === 'prefill');
    assert.ok(prefillMsg && prefillMsg.text.includes('TAIL_ERROR_STACK'), 'must capture tail of long terminal output');
    assert.ok(!prefillMsg.text.includes('HEAD_OLD_LINES'), 'must truncate head, not tail');
    assert.equal(h.getClipboard(), 'USER_ORIGINAL_CLIPBOARD');

    // 4. startSignIn passes resolved binary safely via sh -c "$@" (no interactive sendText), sets UTF-8 env, and deduplicates open terminal
    await h.vscodeStub.commands.executeCommand('grokBuild.signIn');
    assert.equal(h.createdTerminals.length, 1);
    const term0 = h.createdTerminals[0];
    if (process.platform === 'win32') {
      assert.equal(term0.shellPath, '/opt/my tools/grok');
      assert.deepEqual(term0.shellArgs, ['login', '--device-auth']);
    } else {
      assert.equal(term0.shellPath, 'sh');
      assert.equal(term0.shellArgs[0], '-c');
      assert.ok(term0.shellArgs[1].includes('"$@"') && term0.shellArgs[1].includes('read'), 'must keep terminal open on non-zero exit');
      assert.deepEqual(term0.shellArgs.slice(3), ['/opt/my tools/grok', 'login', '--device-auth']);
    }
    assert.ok(term0.env && /UTF-8/i.test(term0.env.LANG || ''), 'startSignIn must pass UTF-8 terminalEnv');
    assert.equal(term0.sent.length, 0);

    // Calling signIn again while terminal is open shows existing terminal without spawning a duplicate
    await h.vscodeStub.commands.executeCommand('grokBuild.signIn');
    assert.equal(h.createdTerminals.length, 1, 'duplicate signIn call must reuse open Sign In terminal');
    assert.equal(term0.shown, 2);

    // Closing terminal allows a fresh Sign In terminal next time
    h.triggerTerminalClose(term0);
    await h.vscodeStub.commands.executeCommand('grokBuild.signIn');
    assert.equal(h.createdTerminals.length, 2, 'closed signIn terminal must allow reopening');

    // 5. ENOENT includes attempted binary path
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Trigger enoent' });
    const t = h.spawned.find((s) => s.args.includes('-p'));
    const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    t.proc.emit('error', enoent);
    const errCard = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_error');
    assert.ok(errCard && errCard.event.message.includes('/opt/my tools/grok'), `ENOENT must include attempted path, got: ${errCard && errCard.event.message}`);
  } finally {
    h.cleanup();
  }
});

test('reliability: real OS process SIGTERM->SIGKILL escalation and grandchild-held stdio fallback', async () => {
  const { spawn } = require('node:child_process');

  // 1. Real child that ignores SIGTERM -> terminateProcess must kill it via SIGKILL!
  const stubborn = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 10000);'],
    { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let ready = false;
  stubborn.stdout.setEncoding('utf8');
  stubborn.stdout.on('data', (d) => { if (d.includes('READY')) ready = true; });
  await waitFor(() => ready, 2000);

  let exitedSig = null;
  let exited = false;
  stubborn.once('exit', (_c, sig) => { exited = true; exitedSig = sig; });

  cli.terminateProcess(stubborn, { graceMs: 120, detached: process.platform !== 'win32' });
  await waitFor(() => exited, 2500);
  assert.equal(exitedSig, 'SIGKILL', 'real process ignoring SIGTERM must be escalated to SIGKILL');

  // 2. Real child that spawns a backgrounded grandchild holding stdout open, then exits immediately (clean up grandchild in finally!)
  const gcPidFile = path.join(os.tmpdir(), `grok-test-gc-${process.pid}-${Date.now()}.pid`);
  try {
    const res = await cli.runCliCommand(
      spawn,
      process.execPath,
      ['-e', `
        const fs = require('fs');
        const { spawn } = require('child_process');
        const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
        fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(g.pid));
        g.unref();
        process.stdout.write('PARENT_DONE');
        process.exit(0);
      `],
      { postExitGraceMs: 80, timeoutMs: 3000, detached: process.platform !== 'win32' }
    );
    assert.equal(res.ok, true, 'parent exit 0 must settle cleanly even when grandchild holds stdout');
    assert.equal(res.out, 'PARENT_DONE');
  } finally {
    try {
      const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
      if (gcPid > 0) process.kill(gcPid, 'SIGKILL');
    } catch (_) { /* already exited */ }
    try { fs.unlinkSync(gcPidFile); } catch (_) { /* ignore */ }
  }
});

test('reliability: writeHistoryFile failure never leaves UI stuck busy, ~ expands in executablePath, /compact & usage races abort on newChat, and updating oldest history entry saves it from eviction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-edge-ws-'));
  // Create a regular file at .grok-build-history so mkdir/write fails on disk!
  fs.writeFileSync(path.join(tmpDir, '.grok-build-history'), 'not-a-directory');

  let pendingUsageProc = null;
  const h = loadExtensionHarness({
    tmpDir,
    config: { executablePath: '~/custom-bin/grok' },
    manualUsage: true,
    customSpawn: (bin, args, opts, mk) => {
      if (args[0] === 'usage') {
        pendingUsageProc = mk();
        return pendingUsageProc;
      }
      return null;
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Test disk failure & tilde' });

    const t1 = h.spawned.find((s) => s.args.includes('-p'));
    assert.equal(t1.bin, path.join(h.tmpHome, 'custom-bin', 'grok'), '~ in executablePath must expand to homedir');

    view.msgs.length = 0;
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-race', result: 'ok' }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);

    // UI must immediately unlock even though .grok-build-history write fails
    assert.ok(view.msgs.some((m) => m.type === 'state' && m.state.busy === false));
    await waitFor(() => pendingUsageProc !== null);

    // Start /compact AND switch to newChat while both `usage` and `/compact` summary are in flight!
    const compactPromise = view.send({ type: 'send', text: '/compact' });
    const sumProc = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    await view.send({ type: 'newChat' });

    // Stale usage + stale compact summary resolve AFTER newChat -> MUST NOT pollute new chat!
    pendingUsageProc.stdout.emit('data', JSON.stringify({ sessionId: 'sid-race', session: { inputTokens: 7777, outputTokens: 111, costUsdTicks: 1e9, turnCount: 1 } }));
    pendingUsageProc.exitCode = 0;
    pendingUsageProc.emit('close', 0, null);

    sumProc.proc.stdout.emit('data', 'STALE COMPACT SUMMARY');
    sumProc.proc.exitCode = 0;
    sumProc.proc.emit('close', 0, null);
    await compactPromise;
    await new Promise((r) => setImmediate(r));

    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    const st = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(st.sessionStats, null, 'stale usage response must not clobber new chat sessionStats');
    assert.equal(st.hasCompactSeed, false, 'stale /compact summary must not leak into new chat');

    // Actually invoke deserializeWebviewPanel serializers for both chat and settings panels!
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    const restoredChatPanel = h.vscodeStub.window.createWebviewPanel('grokBuild.chat', 'Grok Build');
    await h.vscodeStub.__serializers['grokBuild.chat'].deserializeWebviewPanel(restoredChatPanel);
    assert.ok(restoredChatPanel.webview.html.includes('id="transcript"'), 'chat serializer must attach chat HTML');

    const restoredSettingsPanel = h.vscodeStub.window.createWebviewPanel('grokBuild.settings', 'Grok Settings');
    await h.vscodeStub.__serializers['grokBuild.settings'].deserializeWebviewPanel(restoredSettingsPanel);
    assert.ok(restoredSettingsPanel.webview.html.includes(`Version ${pkgVersion}`), 'About tab must reflect package.json version dynamically');
    assert.ok(restoredSettingsPanel.webview.html.includes('role="tablist"'), 'Settings HTML must have ARIA tablist');
    assert.ok(restoredSettingsPanel.webview.html.includes('role="tabpanel"'), 'Settings HTML must have ARIA tabpanel');
    assert.ok(restoredSettingsPanel.webview.html.includes('id="setting-timestamps"'), 'Settings HTML must include timestamps control');
    assert.ok(restoredSettingsPanel.webview.html.includes('extra-args.js'), 'Settings HTML must load media/extra-args.js');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: updating an older conversation moves it to front before maxHistory eviction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-evict-ws-'));
  const histDir = path.join(tmpDir, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });
  const initialConvs = [];
  for (let i = 1; i <= 10; i++) {
    const iso = new Date(Date.parse('2026-03-01T00:00:00.000Z') + i * 60000).toISOString();
    const id = `entry-${i}`;
    const doc = {
      id,
      title: `Entry ${i}`,
      preview: `Preview ${i}`,
      createdAt: iso,
      updatedAt: iso,
      sessionId: `sid-${i}`,
      transcript: [{ kind: 'turn_start', prompt: `Entry ${i}` }],
    };
    fs.writeFileSync(path.join(histDir, `${id}.json`), JSON.stringify(doc));
    initialConvs.push({ id, title: doc.title, preview: doc.preview, createdAt: iso, updatedAt: iso, sessionId: doc.sessionId });
  }

  const h = loadExtensionHarness({
    tmpDir,
    config: { maxHistory: 10 },
    initialWorkspaceState: { 'grokBuild.conversations': initialConvs },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Load the OLDEST conversation (entry-1) and continue it -> moves to front with newest updatedAt
    await view.send({ type: 'loadHistory', id: 'entry-1' });
    await view.send({ type: 'send', text: 'Revive entry 1' });
    const t1 = h.spawned.find((s) => s.args.includes('-p'));
    t1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1', result: 'Revived' }) + '\n');
    t1.proc.exitCode = 0;
    t1.proc.emit('close', 0, null);
    await waitFor(() => {
      const list = h.workspaceStateStore['grokBuild.conversations.v2'] || [];
      return list[0] && list[0].id === 'entry-1';
    });

    // Now start a brand-new 11th conversation -> entry-2 (oldest) should be evicted, NOT entry-1!
    await view.send({ type: 'newChat' });
    await view.send({ type: 'send', text: 'Brand new 11th' });
    const t2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    t2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-11', result: 'New 11' }) + '\n');
    t2.proc.exitCode = 0;
    t2.proc.emit('close', 0, null);
    await waitFor(() => (h.workspaceStateStore['grokBuild.conversations.v2'] || []).some((c) => c.sessionId === 'sid-11'));

    const ids = h.workspaceStateStore['grokBuild.conversations.v2'].map((c) => c.id);
    assert.equal(ids.length, 10);
    assert.ok(ids.includes('entry-1'), 'recently updated entry-1 must survive maxHistory eviction');
    assert.ok(!ids.includes('entry-2'), 'truly oldest unpinned entry-2 should be evicted');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: split UTF-8 Buffers, nuanced signed-out text, and real detached grandchild ignoring SIGTERM killed via process group SIGKILL', async () => {
  const { spawn } = require('node:child_process');

  // 1. Nuanced signed-out phrasing
  assert.equal(cli.parseAuthFromLine('User is not currently logged in.'), 'signed-out');
  assert.equal(cli.parseAuthFromLine('You are no longer signed in.'), 'signed-out');
  assert.equal(cli.parseAuthFromLine("You aren't logged in."), 'signed-out');

  // 2. Real split multi-byte UTF-8 Buffer chunks (no mojibake even when setEncoding is a no-op)
  const emojiBuf = Buffer.from('Hello 🌍!', 'utf8');
  const utfRes = await cli.runCliCommand(
    () => {
      const p = makeFakeProc();
      setImmediate(() => {
        p.stdout.emit('data', emojiBuf.subarray(0, 8)); // splits 4-byte 🌍 mid-codepoint!
        p.stdout.emit('data', emojiBuf.subarray(8));
        p.exitCode = 0;
        p.emit('close', 0, null);
      });
      return p;
    },
    '/fake/grok',
    ['--version']
  );
  assert.equal(utfRes.out, 'Hello 🌍!', 'split UTF-8 Buffer chunks must decode cleanly via StringDecoder');

  // 3. Detached parent spawning a grandchild that ignores SIGTERM -> terminateProcess must still SIGKILL the grandchild!
  if (process.platform !== 'win32') {
    const parent = spawn(process.execPath, ['-e', `
      const { spawn } = require('child_process');
      const g = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("GC_PID:" + process.pid); setInterval(() => {}, 10000);'], { stdio: ['ignore', 'inherit', 'inherit'] });
      g.unref();
      setInterval(() => {}, 10000);
    `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

    let gcPid = 0;
    parent.stdout.setEncoding('utf8');
    parent.stdout.on('data', (d) => {
      const m = d.match(/GC_PID:(\d+)/);
      if (m) gcPid = Number(m[1]);
    });
    await waitFor(() => gcPid > 0, 2000);

    cli.terminateProcess(parent, { graceMs: 120, detached: true });
    try {
      await waitFor(() => {
        try { process.kill(gcPid, 0); return false; } catch (_) { return true; }
      }, 2000);
    } finally {
      try { process.kill(gcPid, 'SIGKILL'); } catch (_) { /* already dead */ }
    }
  }
});

test('reliability: events streamPartial=false multi-step tool turn updates usage on every assistant message, message_delta zero does not clobber message_start, and assistant.message.usage fills missing output_tokens', () => {
  // 1. streamPartial=false multi-step tool-use turn
  const m1 = events.createStreamMapper();
  const s1 = m1.map({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.txt' } }], usage: { input_tokens: 5000, output_tokens: 100 } } });
  const s2 = m1.map({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'big file' }] } });
  const s3 = m1.map({ type: 'assistant', message: { content: [{ type: 'text', text: 'All done' }], usage: { input_tokens: 25000, output_tokens: 300 } } });
  assert.equal(s1.find((e) => e.kind === 'usage_update').contextTokens, 5100);
  assert.equal(s2.length, 1);
  const uStep2 = s3.find((e) => e.kind === 'usage_update');
  assert.ok(uStep2, 'second assistant message in streamPartial=false turn must emit usage_update');
  assert.equal(uStep2.contextTokens, 25300);

  // 2. message_delta with input_tokens: 0 must preserve message_start input_tokens
  const m2 = events.createStreamMapper();
  m2.map({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 10000, cache_read_input_tokens: 2000, output_tokens: 1 } } } });
  const d2 = m2.map({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 0, output_tokens: 500 } } });
  assert.equal(d2.find((e) => e.kind === 'usage_update').contextTokens, 12500);

  // 3. message_start without message_delta still captures final assistant.message.usage output_tokens
  const m3 = events.createStreamMapper();
  m3.map({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 8000, output_tokens: 0 } } } });
  const a3 = m3.map({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 8000, output_tokens: 450 } } });
  const u3 = a3.find((e) => e.kind === 'usage_update');
  assert.ok(u3);
  assert.equal(u3.contextTokens, 8450);
});

test('reliability: legacy >32 workspaceState transcripts migrate to disk without loss, v0.5.0 stats backfill works, contextWindowTokens resets to auto-detect, exit-0 result error keeps compactSeed, and concurrent turn aborts /compact', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-mig-ws-'));
  const legacyConvs = [];
  for (let i = 1; i <= 36; i++) {
    const iso = new Date(Date.parse('2026-04-01T00:00:00.000Z') + i * 1000).toISOString();
    legacyConvs.push({
      id: `legacy-${i}`,
      title: `Legacy ${i}`,
      preview: `Answer ${i}`,
      createdAt: iso,
      updatedAt: iso,
      transcript: [
        { kind: 'turn_start', prompt: `Legacy ${i}` },
        { kind: 'text', text: `Answer ${i}` },
      ],
    });
  }

  const h = loadExtensionHarness({
    tmpDir,
    initialWorkspaceState: {
      'grokBuild.conversations': legacyConvs,
      'grokBuild.sessionId': 'sid-v05',
      'grokBuild.sessionStats': { sessionId: 'sid-v05', inputTokens: 12000, outputTokens: 400, turnCount: 1, contextWindow: 256000 },
      'grokBuild.transcript': [
        { kind: 'turn_start', prompt: 'Legacy v0.5 prompt' },
        { kind: 'result', ok: true, usage: { input_tokens: 12000, output_tokens: 400 } },
      ],
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // 1. All 36 legacy entries (>32 cache cap) migrated to .grok-build-history/*.json on disk!
    await waitFor(() => fs.existsSync(path.join(tmpDir, '.grok-build-history', 'legacy-36.json')) && fs.existsSync(path.join(tmpDir, '.grok-build-history', 'legacy-1.json')));
    const migrated36 = JSON.parse(fs.readFileSync(path.join(tmpDir, '.grok-build-history', 'legacy-36.json'), 'utf8'));
    assert.equal(migrated36.transcript.length, 2, 'entry #36 past 32-entry cache must be migrated intact to disk');
    // And workspaceState now holds metadata only under v2 key (legacy key cleared after disk migration)
    await waitFor(() => Array.isArray(h.workspaceStateStore['grokBuild.conversations.v2'])
      && h.workspaceStateStore['grokBuild.conversations.v2'].every((c) => c.transcript === undefined));
    assert.equal(h.workspaceStateStore['grokBuild.conversations'], undefined);

    // 2. v0.5.0 stats backfilled lastContextTokens from ev.usage (12000 + 400 = 12400)
    const initState = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(initState.sessionStats.lastContextTokens, 12400, 'v0.5.0 backfill must compute lastContextTokens from result.usage');

    // 3. Setting contextWindowTokens to 50000 and resetting back to 0 restores auto-detected 256000
    const sp = await h.openSettingsPanel();
    await sp.emitMessage({ type: 'updateSetting', key: 'contextWindowTokens', value: 50000 });
    assert.equal(h.workspaceStateStore['grokBuild.sessionStats'].contextWindow, 50000);
    await sp.emitMessage({ type: 'updateSetting', key: 'contextWindowTokens', value: 0 });
    assert.equal(h.workspaceStateStore['grokBuild.sessionStats'].contextWindow, 256000, 'resetting contextWindowTokens to 0 must restore detected 256000');

    // 4. Invalid setting in updateSettings sends settingsResult(ok: false, rejected: [...])
    sp.messages.length = 0;
    await sp.emitMessage({ type: 'updateSettings', values: { compactModel: '--bad-flag' } });
    const resMsg = sp.messages.find((m) => m.type === 'settingsResult');
    assert.ok(resMsg && resMsg.ok === false && resMsg.rejected.includes('compactModel'), 'rejected setting must notify Settings panel');

    // 5. Concurrent turn during /compact discards stale summary!
    const compactPromise = view.send({ type: 'send', text: '/compact' });
    const sumProc1 = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    // Duplicate /compact while in-flight is rejected
    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/compact' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && /already in progress/i.test(m.event.text)));
    // Start a real turn while /compact is awaiting summary
    await view.send({ type: 'send', text: 'Concurrent turn while compacting' });
    const concurrentTurn = h.spawned.find((s) => s.args.includes('streaming-messages-json'));
    sumProc1.proc.stdout.emit('data', 'STALE SUMMARY');
    sumProc1.proc.exitCode = 0;
    sumProc1.proc.emit('close', 0, null);
    await compactPromise;
    concurrentTurn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-v05', result: 'ok' }) + '\n');
    concurrentTurn.proc.exitCode = 0;
    concurrentTurn.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'state' && m.state.busy === false));
    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    assert.equal(view.msgs.find((m) => m.type === 'state').state.hasCompactSeed, false, 'stale /compact summary must be discarded when a turn ran concurrently');

    // 6. Real /compact succeeds, then seeded turn exits code 0 with result.ok=false ("Not logged in") -> preserves compactSeed AND marks signed-out!
    const compact2 = view.send({ type: 'send', text: '/compact' });
    const sumProc2 = await waitFor(() => h.spawned.filter((s) => s.args.includes('--max-turns'))[1]);
    sumProc2.proc.stdout.emit('data', 'VALID SUMMARY');
    sumProc2.proc.exitCode = 0;
    sumProc2.proc.emit('close', 0, null);
    await compact2;

    await view.send({ type: 'send', text: 'Seeded turn failing with exit 0' });
    const failZeroTurn = h.spawned.filter((s) => s.args.includes('streaming-messages-json'))[1];
    failZeroTurn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['Not logged in'] }) + '\n');
    failZeroTurn.proc.exitCode = 0;
    failZeroTurn.proc.emit('close', 0, null);

    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    const afterFailState = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(afterFailState.hasCompactSeed, true, 'exit-0 result.ok=false must preserve compactSeed');
    assert.equal(afterFailState.auth, 'signed-out', 'exit-0 result.ok=false with signed-out error must set auth=signed-out');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: v0.8.0 lib/cli, lib/events, lib/session, and lib/history regressions', async () => {
  const sessionMod = require(path.join(ROOT, 'lib/session.js'));
  const historyMod = require(path.join(ROOT, 'lib/history.js'));

  // 1. runCliCommand normal SIGTERM timeout appends timeout message AND returns outTruncated/errTruncated
  const sigtermRes = await cli.runCliCommand(
    () => {
      const p = makeFakeProc();
      const origKill = p.kill;
      p.kill = (sig) => {
        origKill(sig);
        if (sig === 'SIGTERM') {
          setImmediate(() => { p.signalCode = 'SIGTERM'; p.emit('close', null, 'SIGTERM'); });
        }
        return true;
      };
      setImmediate(() => { p.stdout.emit('data', 'x'.repeat(200)); });
      return p;
    },
    '/fake/grok',
    ['models'],
    { timeoutMs: 25, maxStdoutChars: 50 }
  );
  assert.equal(sigtermRes.ok, false);
  assert.equal(sigtermRes.timedOut, true);
  assert.equal(sigtermRes.outTruncated, true);
  assert.equal(sigtermRes.errTruncated, false);
  assert.match(sigtermRes.err, /CLI command timed out after 25ms/);

  // 2. lib/events.js v0.8.0 schema fixes
  const mNoPartial = events.createStreamMapper();
  const r1 = mNoPartial.map({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
  const r2 = mNoPartial.map({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
  assert.equal(r1.filter((e) => e.kind === 'text_delta').length, 1);
  assert.equal(r2.filter((e) => e.kind === 'text_delta').length, 1, 'identical non-partial assistant replies without timestamp_ms must not be dropped');

  const mSchema = events.createStreamMapper();
  const failCall = mSchema.map({ type: 'tool_call', subtype: 'completed', call_id: 'c-fail', tool_call: { shellToolCall: { result: { failure: 'command failed' } } } });
  assert.equal(failCall[0].ok, false);
  assert.equal(failCall[0].result, 'command failed');
  const spawnCall = mSchema.map({ type: 'tool_call', subtype: 'completed', call_id: 'c-spawn', tool_call: { shellToolCall: { result: { spawnError: 'ENOENT' } } } });
  assert.equal(spawnCall[0].ok, false);
  assert.equal(spawnCall[0].result, 'ENOENT');

  // image block summarized cleanly (no base64 dump!)
  const imgSummary = events.summarize([
    { type: 'text', text: 'Screenshot:' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA'.repeat(2000) } },
  ]);
  assert.equal(imgSummary, 'Screenshot:\n[image: image/png]');

  // streaming-json text & thought events + unknown event tracker
  const sj = [
    { type: 'thought', text: 'thinking...' },
    { type: 'thought', subtype: 'completed' },
    { type: 'text', text: 'hello' },
    { type: 'future_unknown_event', foo: 1 },
  ].flatMap((ev) => mSchema.map(ev));
  assert.deepEqual(sj.map((e) => e.kind), ['thinking_delta', 'thinking_done', 'text_delta']);
  assert.equal(mSchema.getUnknownEvents().total, 1);
  assert.equal(mSchema.getUnknownEvents().types.future_unknown_event, 1);

  // 3. lib/session.js: extractInputTokens + computeSessionStats scoped to current sessionId
  assert.equal(sessionMod.extractInputTokens({ input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 }), 6200);
  assert.equal(sessionMod.extractInputTokens({ inputTokens: 8000, cachedReadTokens: 4000 }), 8000);
  const preAndPostCompact = [
    { kind: 'system', sessionId: 'old-sid' },
    { kind: 'result', ok: true, sessionId: 'old-sid', lastContextTokens: 90000, usage: { input_tokens: 90000, output_tokens: 500 } },
    { kind: 'system', sessionId: 'new-sid' },
    { kind: 'result', ok: true, sessionId: 'new-sid' }, // omits usage
  ];
  const scopedStats = sessionMod.computeSessionStats(preAndPostCompact, 'new-sid');
  assert.equal(scopedStats.lastContextTokens, 0, 'pre-compaction turns from old-sid must NOT resurrect lastContextTokens');
  assert.equal(scopedStats.turnCount, 1);

  // 4. spawnTurnProcess: 8 MB line buffer cap (tested with 128B cap), unified signedOut, destroyStdio on detach, post-kill fallback
  let overflowCount = 0;
  const received = [];
  let settledInfo = null;
  const warnings = [];
  const pCap = makeFakeProc();
  const hCap = sessionMod.spawnTurnProcess({
    spawnFn: () => pCap,
    binary: '/fake/grok',
    args: ['-p'],
    maxLineBytes: 128,
    logger: { warn: (m) => warnings.push(m) },
    onBufferOverflow: () => { overflowCount++; },
    onEvent: (ev) => received.push(ev),
    onSettle: (info) => { settledInfo = info; },
  });
  assert.ok(hCap);
  // Emit a 300-byte line exceeding 128-byte cap, followed by a valid JSON line and a malformed line
  pCap.stdout.emit('data', '{"huge":"' + 'A'.repeat(300) + '"}\n');
  pCap.stdout.emit('data', 'not-valid-json\n');
  pCap.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['Not logged in'] }) + '\n');
  pCap.exitCode = 1;
  pCap.emit('close', 1, null);
  assert.equal(overflowCount, 1, 'oversized line must trigger buffer overflow warning once');
  assert.ok(received.some((e) => e.kind === 'result'), 'stream must recover cleanly after oversized line newline');
  assert.equal(settledInfo.signedOut, true, 'unified failed + turnResultFailed must detect signedOut from result error even on exit 1 with empty stderr');
  assert.equal(settledInfo.malformedLines, 1);
  assert.equal(settledInfo.oversizedLines, 1);
  assert.ok(warnings.some((w) => /malformedLines=1/.test(w)));

  // Detach calls destroyStdio(); stop(false) post-kill fallback settles wedged child
  const pDetach = makeFakeProc();
  const hDetach = sessionMod.spawnTurnProcess({ spawnFn: () => pDetach, binary: '/fake/grok', args: ['-p'] });
  hDetach.stop(true);
  assert.equal(pDetach.stdout.destroyed, true, 'stop(true) detach must call destroyStdio');

  const pWedge = makeFakeProc();
  let wedgeSettled = null;
  const hWedge = sessionMod.spawnTurnProcess({
    spawnFn: () => pWedge,
    binary: '/fake/grok',
    args: ['-p'],
    killGraceMs: 25,
    onSettle: (info) => { wedgeSettled = info; },
  });
  hWedge.stop(false);
  await waitFor(() => wedgeSettled !== null, 1500);
  assert.equal(wedgeSettled.cancelled, true, 'post-kill fallback must settle wedged child as cancelled');

  // 5. lib/history.js: sanitization, tool_start.args truncation, 5 MB cap refusal, and compact budget
  const tmpHistWs = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hist-cap-'));
  try {
    const hugeArg = 'Z'.repeat(50000);
    const polluted = JSON.parse('{"kind":"tool_start","id":"t1","name":"Edit","args":{"content":"' + hugeArg + '","__proto__":{"polluted":true}}}');
    const sanitized = historyMod.sanitizeTranscriptEvents([
      polluted,
      { kind: 'turn_error', message: 'boom', retryPrompt: 'should-be-stripped' },
      { kind: 'unknown_evil_kind', payload: 123 },
    ]);
    assert.equal(sanitized.length, 2, 'unknown event kind must be dropped');
    assert.ok(sanitized[0].args.content.length < 20000, 'oversized string in tool_start.args must be truncated');
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized[0].args, '__proto__'), false);
    assert.equal('retryPrompt' in sanitized[1], false, 'retryPrompt must be stripped on persist/load');

    // Write succeeds under budget even with many large events
    const bigEntry = {
      id: 'big-conv',
      title: 'Big',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      transcript: Array.from({ length: 40 }, (_, i) => ({ kind: 'text_delta', text: `chunk-${i}-` + 'Q'.repeat(10000) })),
    };
    const okWrite = await historyMod.writeHistoryFile({ entry: bigEntry, cwd: tmpHistWs, trusted: true, byteBudget: 64 * 1024 });
    assert.equal(okWrite, true);
    const writtenPath = path.join(tmpHistWs, '.grok-build-history', 'big-conv.json');
    assert.ok(fs.statSync(writtenPath).size <= 64 * 1024, 'written file must fit within byte budget');

    // Single oversized turn_error.message and wide tool_start.args MUST STILL fit strictly under byteBudget!
    const singleHugeErr = {
      id: 'huge-err',
      title: 'HugeErr',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      transcript: [{ kind: 'turn_error', message: 'E'.repeat(100000) }],
    };
    const errJson = historyMod.serializeHistoryWithinBudget(singleHugeErr, tmpHistWs, 16 * 1024);
    assert.ok(Buffer.byteLength(errJson, 'utf8') <= 16 * 1024, 'single oversized turn_error must stay within byteBudget');

    const singleHugeArgs = {
      id: 'huge-args',
      title: 'HugeArgs',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      transcript: [{ kind: 'tool_start', id: 't-wide', name: 'Edit', args: Array.from({ length: 100 }, () => 'A'.repeat(1024)) }],
    };
    const argsJson = historyMod.serializeHistoryWithinBudget(singleHugeArgs, tmpHistWs, 16 * 1024);
    assert.ok(Buffer.byteLength(argsJson, 'utf8') <= 16 * 1024, 'single wide tool_start.args must stay within byteBudget');

    // Detached stop(true) on a real OS process destroys stdio AND still escalates SIGKILL to the process group!
    if (process.platform !== 'win32') {
      const { spawn } = require('node:child_process');
      let gcPid = 0;
      const hReal = sessionMod.spawnTurnProcess({
        spawnFn: spawn,
        binary: process.execPath,
        args: ['-e', `
          const { spawn } = require('child_process');
          const g = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log(JSON.stringify({type:"text",text:"GC:" + process.pid})); setInterval(() => {}, 10000);'], { stdio: ['ignore', 'inherit', 'inherit'] });
          g.unref();
          setInterval(() => {}, 10000);
        `],
        detached: true,
        killGraceMs: 120,
        onEvent(ev) {
          if (ev.text && ev.text.startsWith('GC:')) gcPid = Number(ev.text.slice(3));
        },
      });
      try {
        await waitFor(() => gcPid > 0, 2000);
        hReal.stop(true);
        assert.equal(hReal.proc.stdout.destroyed, true, 'detach must destroy stdio immediately');
        await waitFor(() => {
          try { process.kill(gcPid, 0); return false; } catch (_) { return true; }
        }, 2000);
      } finally {
        if (gcPid > 0) {
          try { process.kill(gcPid, 'SIGKILL'); } catch (_) { /* already dead */ }
        }
      }
    }

    // Oversized existing file (> 5 MB) must be REFUSED to overwrite with warning!
    const oversizedPath = path.join(tmpHistWs, '.grok-build-history', 'huge-existing.json');
    fs.writeFileSync(oversizedPath, Buffer.alloc(historyMod.MAX_HISTORY_FILE_BYTES + 1024, 0x20));
    const histWarnings = [];
    const overwriteOk = await historyMod.writeHistoryFile({
      entry: { id: 'huge-existing', title: 'X', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), transcript: [] },
      cwd: tmpHistWs,
      trusted: true,
      logger: { warn: (m) => histWarnings.push(m) },
    });
    assert.equal(overwriteOk, false, 'must refuse to overwrite oversized (>5MB) history file');
    assert.ok(histWarnings.some((w) => /oversized/i.test(w)));
  } finally {
    fs.rmSync(tmpHistWs, { recursive: true, force: true });
  }
});

test('reliability: v0.8.0 extension fixes — untrusted->trusted >32 migration, trim pass 2 preserves active, fork clears context bar + duplicate guard, useTerminalContext fallbacks, refreshCliInfo authEpoch, and deactivate flush', async () => {
  // 1. Untrusted -> trusted >32 legacy migration + deferred startup scan + trim pass 2 protecting activeConversationId
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v08-ext-'));
  const legacyConvs = Array.from({ length: 34 }, (_, idx) => {
    const i = idx + 1;
    const iso = new Date(Date.parse('2026-05-01T00:00:00.000Z') + i * 1000).toISOString();
    return {
      id: `ut-leg-${i}`,
      title: `Legacy ${i}`,
      createdAt: iso,
      updatedAt: iso,
      pinned: i <= 10, // first 10 are pinned
      transcript: [{ kind: 'turn_start', prompt: `Legacy ${i}` }, { kind: 'text_delta', text: `Reply ${i}` }],
    };
  });

  let termFallbackStage = 'lastCmd';
  const executedCmds = [];
  const h = loadExtensionHarness({
    tmpDir,
    isTrusted: false,
    config: { maxHistory: 10 },
    initialClipboard: 'ORIG_CLIP',
    initialWorkspaceState: { 'grokBuild.conversations': legacyConvs },
    onExecuteCommand: async (id) => {
      executedCmds.push(id);
      if (id === 'workbench.action.terminal.copyLastCommandOutput' && termFallbackStage === 'lastCmd') {
        h.setClipboard('LAST_CMD_OUT');
        return true;
      }
      if (id === 'workbench.action.terminal.copySelection' && termFallbackStage === 'selectAll' && executedCmds.includes('workbench.action.terminal.selectAll')) {
        h.setClipboard('SELECT_ALL_OUT');
        return true;
      }
      return undefined;
    },
  });

  try {
    // Untrusted: no disk writes yet!
    assert.equal(fs.existsSync(path.join(tmpDir, '.grok-build-history')), false);

    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Grant trust -> migrates all 34 entries then trims to maxHistory=10 and clears legacy key!
    h.triggerGrantTrust();
    await waitFor(() => h.workspaceStateStore['grokBuild.conversations'] === undefined
      && Array.isArray(h.workspaceStateStore['grokBuild.conversations.v2']));
    assert.equal(h.workspaceStateStore['grokBuild.conversations.v2'].length, 10);

    // All 10 kept entries are pinned; create a brand-new conversation (activeConversationId) -> pass 2 MUST NOT evict active!
    await view.send({ type: 'send', text: 'Active conversation when all others pinned' });
    const tAct = h.spawned.find((s) => s.args.includes('-p'));
    tAct.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-act', result: 'Kept!', usage: { input_tokens: 5000, output_tokens: 100 }, modelUsage: { 'grok-4.7': { contextWindow: 100000 } } }) + '\n');
    tAct.proc.exitCode = 0;
    tAct.proc.emit('close', 0, null);
    await waitFor(() => (h.workspaceStateStore['grokBuild.conversations.v2'] || []).some((c) => c.sessionId === 'sid-act'));
    const v2List = h.workspaceStateStore['grokBuild.conversations.v2'];
    assert.equal(v2List.length, 10);
    assert.ok(v2List.some((c) => c.sessionId === 'sid-act'), 'trim pass 2 must preserve activeConversationId even when all other entries are pinned');
    assert.equal(h.workspaceStateStore['grokBuild.activeConversationId'], v2List.find((c) => c.sessionId === 'sid-act').id);

    // Fork clears forked context bar AND blocks duplicate concurrent fork!
    const actId = v2List.find((c) => c.sessionId === 'sid-act').id;
    const fork1 = view.send({ type: 'forkHistory', id: actId });
    const forkSum = await waitFor(() => h.spawned.find((s) => s.args.includes('--max-turns')));
    assert.equal(h.workspaceStateStore['grokBuild.sessionStats'], null, 'forkConversation must clear forked context bar');
    view.msgs.length = 0;
    await view.send({ type: 'forkHistory', id: actId });
    assert.ok(view.msgs.some((m) => m.type === 'event' && /already in progress/i.test(m.event.text)), 'duplicate fork must be guarded while summarizing');
    forkSum.proc.stdout.emit('data', 'Fork summary ok');
    forkSum.proc.exitCode = 0;
    forkSum.proc.emit('close', 0, null);
    await fork1;

    // useTerminalContext: copyLastCommandOutput works
    view.msgs.length = 0;
    await h.vscodeStub.commands.executeCommand('grokBuild.useTerminalContext');
    assert.ok(view.msgs.some((m) => m.type === 'prefill' && m.text.includes('LAST_CMD_OUT')));
    assert.equal(h.getClipboard(), 'ORIG_CLIP');

    // useTerminalContext: fallback selectAll -> copySelection -> clearSelection works
    termFallbackStage = 'selectAll';
    executedCmds.length = 0;
    view.msgs.length = 0;
    await h.vscodeStub.commands.executeCommand('grokBuild.useTerminalContext');
    assert.ok(executedCmds.includes('workbench.action.terminal.selectAll'));
    assert.ok(executedCmds.includes('workbench.action.terminal.clearSelection'));
    assert.ok(view.msgs.some((m) => m.type === 'prefill' && m.text.includes('SELECT_ALL_OUT')));

    // deactivate() flushes pending persistTimer transcript cleanly!
    const pendingBefore = h.workspaceStateStore['grokBuild.transcript'];
    await view.send({ type: 'send', text: 'Unsaved pending transcript turn' });
    await h.ext.deactivate();
    const afterDeactivate = h.workspaceStateStore['grokBuild.transcript'];
    assert.ok(afterDeactivate && afterDeactivate.some((e) => e.kind === 'turn_start' && e.prompt === 'Unsaved pending transcript turn'), 'deactivate() must flush pending persistTimer transcript');
    assert.notEqual(afterDeactivate, pendingBefore);
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reliability: v0.8.0 deep edge cases — refreshCliInfo coalescing + authEpoch, bad-resume SESSION_KEY before refreshUi, updateSessionStatsFromCli null-sessionId guard, deferred merge + disk-wins cache eviction, and external onDidChangeConfiguration sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v08-deep-'));
  const histDir = path.join(tmpDir, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });

  const oldIso = '2026-01-01T00:00:00.000Z';
  const newIso = '2026-06-15T00:00:00.000Z';
  // Disk has OLDER version of leg-newer, NEWER version of disk-newer
  fs.writeFileSync(path.join(histDir, 'leg-newer.json'), JSON.stringify({
    id: 'leg-newer', title: 'Old Disk', createdAt: oldIso, updatedAt: oldIso,
    transcript: [{ kind: 'turn_start', prompt: 'Old Disk' }],
  }));
  fs.writeFileSync(path.join(histDir, 'disk-newer.json'), JSON.stringify({
    id: 'disk-newer', title: 'Fresh Disk', createdAt: oldIso, updatedAt: newIso,
    transcript: [{ kind: 'turn_start', prompt: 'Fresh Disk' }, { kind: 'text_delta', text: 'FROM_DISK_WIN' }],
  }));

  let holdModelsProc = null;
  let modelsSpawns = 0;
  let holdUsageProc = null;
  const h = loadExtensionHarness({
    tmpDir,
    initialWorkspaceState: {
      'grokBuild.conversations': [
        { id: 'leg-newer', title: 'Newer Legacy', createdAt: oldIso, updatedAt: newIso, transcript: [{ kind: 'turn_start', prompt: 'Newer Legacy' }, { kind: 'text_delta', text: 'FROM_LEGACY_WIN' }] },
        { id: 'disk-newer', title: 'Stale Cached Legacy', createdAt: oldIso, updatedAt: oldIso, transcript: [{ kind: 'turn_start', prompt: 'Stale Cached Legacy' }, { kind: 'text_delta', text: 'STALE_CACHE' }] },
      ],
    },
    customSpawn: (bin, args, opts, mk) => {
      if (args[0] === 'models') {
        modelsSpawns++;
        const p = mk();
        holdModelsProc = p;
        return p;
      }
      if (args[0] === 'logout') {
        const p = mk();
        setImmediate(() => { p.exitCode = 0; p.emit('close', 0, null); });
        return p;
      }
      if (args[0] === 'usage') {
        holdUsageProc = mk();
        return holdUsageProc;
      }
      return null;
    },
  });

  try {
    // 1. Deferred startup scan: BEFORE mounting chat view or accessing history, disk file has NOT been overwritten/merged!
    assert.equal(JSON.parse(fs.readFileSync(path.join(histDir, 'leg-newer.json'), 'utf8')).title, 'Old Disk', 'startup activate() must defer eager history disk scan');

    // 2. Concurrent refreshCliInfo() calls coalesce into a single spawn, and signOutReal() authEpoch prevents stale pre-logout models response from faking signed-in!
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    const spawnsBefore = modelsSpawns;
    const p1 = view.send({ type: 'refreshAuth' });
    const p2 = view.send({ type: 'refreshAuth' });
    assert.equal(modelsSpawns, spawnsBefore, 'concurrent refreshAuth must coalesce onto already in-flight refreshCliInfo');
    // Sign out while initial models check is STILL in flight!
    await view.send({ type: 'signOut' });
    // Now stale pre-logout models process resolves claiming "You are logged in" -> MUST be ignored by authEpoch!
    holdModelsProc.stdout.emit('data', 'You are logged in with grok.com.\n  * grok-4.7 (default)\n');
    holdModelsProc.exitCode = 0;
    holdModelsProc.emit('close', 0, null);
    await Promise.all([p1, p2]);
    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    assert.equal(view.msgs.find((m) => m.type === 'state').state.auth, 'signed-out', 'authEpoch must prevent stale pre-logout models output from overwriting signed-out');

    // 3. Deferred merge: legacy-newer overwrote older disk file; disk-newer evicted stale transcriptCache so loadHistory replays FROM_DISK_WIN!
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(histDir, 'leg-newer.json'), 'utf8')).title === 'Newer Legacy');
    view.msgs.length = 0;
    await view.send({ type: 'loadHistory', id: 'disk-newer' });
    const trMsg = view.msgs.find((m) => m.type === 'transcript');
    assert.ok(trMsg && trMsg.entries.some((e) => e.text === 'FROM_DISK_WIN'), 'disk-wins merge must evict stale transcriptCache');

    // 4. Bad-resume clears SESSION_KEY BEFORE refreshUi() AND resets lastContextTokens so next fresh session never resurrects stale usage!
    await view.send({ type: 'send', text: 'Establish session' });
    const tEst = h.spawned.find((s) => s.args.includes('-p'));
    tEst.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 45000, output_tokens: 500 } } }) + '\n');
    tEst.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-badres', result: 'ok', usage: { input_tokens: 45000, output_tokens: 500 } }) + '\n');
    tEst.proc.exitCode = 0;
    tEst.proc.emit('close', 0, null);
    await waitFor(() => holdUsageProc !== null);

    // Trigger bad resume while usage from Turn 1 is STILL pending -> lastSessionId becomes null!
    const staleUsageProc = holdUsageProc;
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Trigger bad resume' });
    const tBad = h.spawned.filter((s) => s.args.includes('-p'))[1];
    view.msgs.length = 0;
    tBad.proc.stderr.emit('data', 'Error: session not found\n');
    tBad.proc.exitCode = 1;
    tBad.proc.emit('close', 1, null);
    const firstStateAfterFail = view.msgs.find((m) => m.type === 'state');
    assert.equal(firstStateAfterFail.state.sessionId, null, 'SESSION_KEY must be cleared BEFORE refreshUi() on bad resume');
    assert.equal(h.workspaceStateStore['grokBuild.sessionId'], null);

    // Subsequent fresh session omitting stream usage must NOT inherit 45500 from sid-badres!
    await view.send({ type: 'send', text: 'Fresh session without usage' });
    const tFresh = h.spawned.filter((s) => s.args.includes('-p'))[2];
    tFresh.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-fresh-2', result: 'ok' }) + '\n');
    tFresh.proc.exitCode = 0;
    tFresh.proc.emit('close', 0, null);
    view.msgs.length = 0;
    await view.send({ type: 'getStats' });
    assert.equal(view.msgs.find((m) => m.type === 'stats').stats.lastContextTokens, 0, 'fresh session after badResume must not inherit old lastContextTokens');

    // Now stale usage from sid-badres resolves while active session is sid-fresh-2 -> must NOT overwrite sessionStats!
    staleUsageProc.stdout.emit('data', JSON.stringify({ sessionId: 'sid-badres', session: { inputTokens: 88888, outputTokens: 999, costUsdTicks: 1e10, turnCount: 5 } }));
    staleUsageProc.exitCode = 0;
    staleUsageProc.emit('close', 0, null);
    await new Promise((r) => setImmediate(r));
    view.msgs.length = 0;
    await view.send({ type: 'getStats' });
    const statsAfterStale = view.msgs.find((m) => m.type === 'stats').stats;
    assert.notEqual(statsAfterStale && statsAfterStale.inputTokens, 88888, 'updateSessionStatsFromCli must reject stale response when session changed');

    // 5. External onDidChangeConfiguration syncs executablePath refresh AND refreshCliInfo happy path populates version, models, defaultModel, and auth!
    const modelsBeforeCfg = modelsSpawns;
    await h.vscodeStub.workspace.getConfiguration('grokBuild').update('executablePath', '/new/grok');
    assert.equal(modelsSpawns, modelsBeforeCfg + 1, 'external executablePath config change must trigger refreshCliInfo()');
    if (holdModelsProc) {
      holdModelsProc.stdout.emit('data', 'You are logged in with grok.com.\n  * grok-4.7 (default)\n  - grok-4.6\n');
      holdModelsProc.exitCode = 0;
      holdModelsProc.emit('close', 0, null);
    }
    await waitFor(() => {
      view.msgs.length = 0;
      return true;
    });
    await new Promise((r) => setTimeout(r, 30));
    view.msgs.length = 0;
    await view.send({ type: 'ready' });
    const refreshedState = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(refreshedState.auth, 'signed-in', 'refreshCliInfo happy path must parse models output and set signed-in');
    assert.deepEqual(refreshedState.models, ['grok-4.7', 'grok-4.6'], 'refreshCliInfo happy path must populate models list');
    assert.equal(refreshedState.cliChecked, true);

    // 6. Untrusted signOutReal() still calls refreshUi() so Settings panel never sticks on "signing out…"
    h.vscodeStub.workspace.isTrusted = false;
    const spUntrusted = await h.openSettingsPanel();
    spUntrusted.messages.length = 0;
    await spUntrusted.emitMessage({ type: 'signOut' });
    assert.ok(spUntrusted.messages.some((m) => m.type === 'state'), 'signOut in untrusted workspace must still broadcast state to Settings panel');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cli & container parity: buildChildEnv/terminalEnv strip relative PATH and normalize C/POSIX/unset locale; getSetting gates MACHINE_SETTINGS on isRemoteHost()', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-env-home-'));
  try {
    // 1. POSIX PATH stripping (., .., ./rel, rel/path, empty) + locale normalization
    const linuxEnv = cli.buildChildEnv(tmpHome, {
      PATH: `.:..:./bin:rel/dir::/usr/local/bin:/usr/bin`,
      LANG: 'C',
      LC_ALL: 'POSIX',
      LC_CTYPE: '',
    }, 'linux');
    assert.equal(
      linuxEnv.PATH,
      `${path.join(tmpHome, '.local', 'bin')}${path.delimiter}${path.join(tmpHome, '.grok', 'bin')}${path.delimiter}/usr/local/bin${path.delimiter}/usr/bin`
    );
    assert.equal(linuxEnv.LANG, 'C.UTF-8');
    assert.equal(linuxEnv.LC_ALL, 'C.UTF-8');
    assert.equal(linuxEnv.LC_CTYPE, 'C.UTF-8');
    assert.equal(linuxEnv.NO_COLOR, '1');
    assert.equal(linuxEnv.TERM, 'dumb');

    // 2. Darwin normalizes unset/C/POSIX to en_US.UTF-8; existing UTF-8 locale is preserved
    const darwinEnv = cli.buildChildEnv(tmpHome, { PATH: '/usr/bin' }, 'darwin');
    assert.equal(darwinEnv.LANG, 'en_US.UTF-8');
    assert.equal(darwinEnv.LC_CTYPE, 'en_US.UTF-8');

    const preservedLocale = cli.buildChildEnv(tmpHome, { PATH: '/usr/bin', LANG: 'ja_JP.UTF-8' }, 'linux');
    assert.equal(preservedLocale.LANG, 'ja_JP.UTF-8');
    assert.equal(preservedLocale.LC_ALL, undefined);

    // 3. terminalEnv normalizes PATH + UTF-8 without NO_COLOR / TERM=dumb
    const termEnv = cli.terminalEnv(tmpHome, { PATH: '.:/usr/bin', LANG: 'POSIX' }, 'linux');
    assert.equal(termEnv.LANG, 'C.UTF-8');
    assert.equal(termEnv.PATH, `${path.join(tmpHome, '.local', 'bin')}${path.delimiter}${path.join(tmpHome, '.grok', 'bin')}${path.delimiter}/usr/bin`);
    assert.equal(termEnv.NO_COLOR, undefined);
    assert.equal(termEnv.TERM, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 4. Remote Dev Container parity: local host globalValue must NOT leak into Remote host when globalRemoteValue is unset!
  const hRemote = loadExtensionHarness({
    remoteName: 'dev-container',
    config: {
      executablePath: '/Users/local/.local/bin/grok',
      extraArgs: ['--local-only'],
      defaultModel: 'grok-4.7',
    },
    defaultConfig: {
      executablePath: '',
      extraArgs: [],
      defaultModel: '',
    },
  });
  try {
    const view = hRemote.mountChatView();
    await view.send({ type: 'ready' });
    const st = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(st.executablePath, '', 'local host executablePath globalValue must not leak into remote host');
    assert.deepEqual(st.extraArgs, [], 'local host extraArgs globalValue must not leak into remote host');
    assert.equal(st.configuredModel, 'grok-4.7', 'non-machine settings still sync across remote hosts');
  } finally {
    hRemote.cleanup();
  }

  // 5. Remote host WITH globalRemoteValue set uses globalRemoteValue
  const hRemoteOverride = loadExtensionHarness({
    remoteName: 'dev-container',
    config: {
      executablePath: '/Users/local/.local/bin/grok',
      extraArgs: ['--local-only'],
    },
    remoteConfig: {
      executablePath: '/home/vscode/.local/bin/grok',
      extraArgs: ['--container-only'],
    },
    defaultConfig: {
      executablePath: '',
      extraArgs: [],
    },
  });
  try {
    const view = hRemoteOverride.mountChatView();
    await view.send({ type: 'ready' });
    const st = view.msgs.find((m) => m.type === 'state').state;
    assert.equal(st.executablePath, '/home/vscode/.local/bin/grok');
    assert.deepEqual(st.extraArgs, ['--container-only']);
  } finally {
    hRemoteOverride.cleanup();
  }
});
