'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, waitFor, loadExtensionHarness, makeMinimalDom } = require('./helpers');

// ============================================================================
// 1. Stream event mapping tests (lib/events.js)
// ============================================================================

test('events: streaming-messages-json partial + assistant does not duplicate text, thinking, or tool_use', () => {
  const eventsMod = require(path.join(ROOT, 'lib/events.js'));
  assert.equal(typeof eventsMod.createStreamMapper, 'function', 'createStreamMapper should be exported');
  const mapper = eventsMod.createStreamMapper();

  const rawLines = [
    { type: 'system', subtype: 'init', session_id: 'sid-1', apiKeySource: 'oauth', model: 'grok-4.7-build-fast', cwd: '/tmp/p', permissionMode: 'bypassPermissions' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_0', role: 'assistant', content: [] } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan ' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step.' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' world' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-1', name: 'read_file', input: {} } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"target_file":"/tmp/p/a.txt"}' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 2 } },
    { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 10000, cache_creation_input_tokens: 0 } } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    // Whole assistant message emitted after stream_events — must NOT duplicate thinking/text/tool_use!
    {
      type: 'assistant',
      message: {
        id: 'msg_0',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Plan step.' },
          { type: 'text', text: 'Hello world' },
          { type: 'tool_use', id: 'call-1', name: 'read_file', input: { target_file: '/tmp/p/a.txt' } },
        ],
        usage: { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 10000, cache_creation_input_tokens: 0 },
      },
    },
    // Tool result in user message
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-1',
            content: JSON.stringify({ type: 'ReadFile', FileContent: { content: '1→hi\n', content_concise: '1→hi\n', raw_output: 'hi\n' } }),
            is_error: false,
          },
        ],
      },
    },
    // Second assistant message (no partials, e.g. fallback path)
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done!' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 2600, output_tokens: 25, cache_read_input_tokens: 18000, cache_creation_input_tokens: 0 } } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    {
      type: 'assistant',
      message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Done!' }] },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 4200,
      total_cost_usd: 0.025,
      stop_reason: 'end_turn',
      session_id: 'sid-1',
      result: 'Done!',
      usage: { input_tokens: 4600, output_tokens: 125, cache_read_input_tokens: 28000, cache_creation_input_tokens: 0 },
      modelUsage: { 'grok-4.7-build-fast': { inputTokens: 4600, outputTokens: 125, contextWindow: 256000, costUSD: 0.025 } },
    },
  ];

  const mapped = [];
  let toolStartIndex = -1;
  let assistantRawIndex = -1;
  rawLines.forEach((raw, idx) => {
    if (raw.type === 'assistant' && assistantRawIndex === -1) assistantRawIndex = idx;
    const out = mapper.map(raw);
    for (const ev of out) {
      if (ev.kind === 'tool_start' && toolStartIndex === -1) toolStartIndex = idx;
      mapped.push(ev);
    }
  });

  // Thinking should appear exactly once ("Plan step.")
  const thinkingText = mapped.filter((e) => e.kind === 'thinking_delta').map((e) => e.text).join('');
  assert.equal(thinkingText, 'Plan step.');
  assert.equal(mapped.filter((e) => e.kind === 'thinking_done').length, 1);

  // Assistant text must NOT be duplicated ("Hello world" + "Done!", NOT "Hello worldHello worldDone!Done!")
  const allText = mapped.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('');
  assert.equal(allText, 'Hello worldDone!');

  // Tool start emitted on content_block_stop BEFORE whole assistant arrives, and only ONCE
  const toolStarts = mapped.filter((e) => e.kind === 'tool_start');
  assert.equal(toolStarts.length, 1);
  assert.equal(toolStarts[0].name, 'Read');
  assert.deepEqual(toolStarts[0].args, { target_file: '/tmp/p/a.txt' });
  assert.ok(toolStartIndex < assistantRawIndex, 'tool_start should emit at content_block_stop before whole assistant');

  // Tool end parsed cleanly (not raw JSON wrapper)
  const toolEnds = mapped.filter((e) => e.kind === 'tool_end');
  assert.equal(toolEnds.length, 1);
  assert.equal(toolEnds[0].ok, true);
  assert.equal(toolEnds[0].id, 'call-1');
  assert.ok(toolEnds[0].result.includes('hi'), `expected clean file content, got: ${toolEnds[0].result}`);
  assert.ok(!toolEnds[0].result.includes('"FileContent"'), 'should unwrap ReadFile JSON wrapper');

  // Latest context tokens captured accurately (2600 + 18000 + 0 + 25 = 20625)
  const usageUpdates = mapped.filter((e) => e.kind === 'usage_update');
  assert.ok(usageUpdates.length >= 2);
  assert.equal(usageUpdates[usageUpdates.length - 1].contextTokens, 20625);

  // Result carries contextWindow and costUsd
  const resEv = mapped.find((e) => e.kind === 'result');
  assert.equal(resEv.ok, true);
  assert.equal(resEv.costUsd, 0.025);
  assert.equal(resEv.contextWindow, 256000);
});

test('events: streaming-messages-json tool_result handles Bash output_for_prompt and ReadFile errors', () => {
  const { createStreamMapper } = require(path.join(ROOT, 'lib/events.js'));
  const mapper = createStreamMapper();

  const bashEnd = mapper.map({
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'c-bash',
        content: JSON.stringify({ type: 'Bash', output: [79, 75, 10], output_for_prompt: 'exit: 0\nOK\n', exit_code: 0, command: 'echo OK' }),
        is_error: false,
      }],
    },
  });
  assert.equal(bashEnd.length, 1);
  assert.equal(bashEnd[0].kind, 'tool_end');
  assert.equal(bashEnd[0].ok, true);
  assert.equal(bashEnd[0].result, 'exit: 0\nOK\n');

  const errEnd = mapper.map({
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'c-err',
        content: JSON.stringify({ type: 'ReadFile', FileNotFound: 'Error: missing.txt does not exist.' }),
        is_error: true,
      }],
    },
  });
  assert.equal(errEnd.length, 1);
  assert.equal(errEnd[0].kind, 'tool_end');
  assert.equal(errEnd[0].ok, false);
  assert.equal(errEnd[0].result, 'Error: missing.txt does not exist.');
});

test('events: stream-json --include-partial-messages deduplicates trailing whole assistant message', () => {
  const { createStreamMapper } = require(path.join(ROOT, 'lib/events.js'));
  const mapper = createStreamMapper();

  const lines = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, timestamp_ms: 1 },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ' world' }] }, timestamp_ms: 2 },
    // Whole message echo emitted right after partials (both with and without timestamp_ms in real CLI!)
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hello world' }] } },
    { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a.txt' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a.txt' }, result: { success: { content: 'ok' } } } } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Part' }] }, timestamp_ms: 10 },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ' two.' }] }, timestamp_ms: 11 },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Part two.' }] }, timestamp_ms: 12 },
  ];

  const text = lines.flatMap((l) => mapper.map(l)).filter((e) => e.kind === 'text_delta').map((e) => e.text).join('');
  assert.equal(text, 'hello worldPart two.');
});

// ============================================================================
// 2. Extension integration tests (extension.js with stubbed vscode & child_process)
// ============================================================================

test('extension: /settings slash command opens Settings webview panel directly', async () => {
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/settings' });
    const settingsPanel = h.createdPanels.find((p) => p.viewType === 'grokBuild.settings');
    assert.ok(settingsPanel, '/settings must open grokBuild.settings panel directly');
    assert.ok(!view.msgs.some((m) => m.type === 'openSettingsPanel'), 'must not send unhandled openSettingsPanel message to chat webview');
  } finally {
    h.cleanup();
  }
});

test('extension: updateSetting and updateSettings from settings panel accept streamPartial, reasoningEffort (including xhigh), and maxHistory', async () => {
  const h = loadExtensionHarness();
  try {
    const settingsPanel = await h.openSettingsPanel();
    await settingsPanel.emitMessage({ type: 'ready' });
    await settingsPanel.emitMessage({ type: 'updateSetting', key: 'streamPartial', value: false });
    await settingsPanel.emitMessage({ type: 'updateSetting', key: 'reasoningEffort', value: 'xhigh' });
    await settingsPanel.emitMessage({ type: 'updateSetting', key: 'maxHistory', value: 75 });
    assert.equal(h.configValues.streamPartial, false, 'streamPartial should be saved');
    assert.equal(h.configValues.reasoningEffort, 'xhigh', 'reasoningEffort should be saved');
    assert.equal(h.configValues.maxHistory, 75, 'maxHistory should be saved');

    await settingsPanel.emitMessage({ type: 'updateSettings', values: { defaultModel: 'grok-4.6', streamPartial: true, reasoningEffort: 'high' } });
    assert.equal(h.configValues.defaultModel, 'grok-4.6');
    assert.equal(h.configValues.streamPartial, true);
    assert.equal(h.configValues.reasoningEffort, 'high');
  } finally {
    h.cleanup();
  }
});

test('extension: coalesces thinking_delta so 700 thinking chunks do not evict turn_start, and preserves assistant replies in history/digest/export', async () => {
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Explain event loop' });

    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turnSpawn, 'should spawn grok -p');
    assert.ok(turnSpawn.args.includes('streaming-messages-json'), `expected streaming-messages-json, got: ${turnSpawn.args.join(' ')}`);

    const proc = turnSpawn.proc;
    proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-coal', model: 'grok-4.7', permissionMode: 'bypassPermissions', apiKeySource: 'oauth' }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } }) + '\n');
    for (let i = 0; i < 700; i++) {
      proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 't' } } }) + '\n');
    }
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The event loop ' } } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'dispatches callbacks.' } } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5000, output_tokens: 600, cache_read_input_tokens: 20000, cache_creation_input_tokens: 0 } } }) + '\n');
    proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, total_cost_usd: 0.01, session_id: 'sid-coal', result: 'The event loop dispatches callbacks.', usage: { input_tokens: 5000, output_tokens: 600 }, modelUsage: { 'grok-4.7': { contextWindow: 256000 } } }) + '\n');
    proc.exitCode = 0;
    proc.emit('close', 0, null);

    await waitFor(() => view.msgs.some((m) => m.type === 'history' && m.entries.length === 1));

    // Check history entry saved with real title (turn_start NOT evicted!) AND non-empty assistant preview!
    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    const histMsg = view.msgs.find((m) => m.type === 'history');
    assert.ok(histMsg && histMsg.entries.length === 1, 'should have 1 history entry');
    const entry = histMsg.entries[0];
    assert.equal(entry.title, 'Explain event loop', 'turn_start must not be evicted by 700 thinking deltas');
    assert.equal(entry.preview, 'The event loop dispatches callbacks.', 'preview must extract text_delta replies');
    assert.equal(entry.transcript, undefined, 'listHistory should send lightweight metadata without full transcript');

    // Verify context bar uses actual context occupancy (5000+20000+600 = 25600 -> 10.0%), NOT cumulative usage!
    view.msgs.length = 0;
    await view.send({ type: 'getStats' });
    const statsMsg = view.msgs.find((m) => m.type === 'stats');
    assert.ok(statsMsg && statsMsg.stats, 'stats should exist');
    assert.equal(statsMsg.stats.lastContextTokens, 25600);
    assert.equal(Math.round(statsMsg.stats.contextUsedPercent), 10);

    // Turn 2 on same session must update saved conversation (not stay stuck on Turn 1!)
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Follow up question' });
    const turn2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    assert.ok(turn2, 'should spawn turn 2');
    assert.ok(turn2.args.includes('--resume') && turn2.args.includes('sid-coal'), 'Turn 2 must pass --resume sid-coal');
    turn2.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-coal', model: 'grok-4.7' }) + '\n');
    turn2.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }) + '\n');
    turn2.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Second answer.' } } }) + '\n');
    turn2.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }) + '\n');
    turn2.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-coal', result: 'Second answer.' }) + '\n');
    turn2.proc.exitCode = 0;
    turn2.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history' && m.entries[0] && m.entries[0].turnCount === 2));

    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    const hist2 = view.msgs.find((m) => m.type === 'history');
    assert.equal(hist2.entries.length, 1);
    assert.equal(hist2.entries[0].turnCount, 2, 'saved metadata must reflect Turn 2');

    // Verify full persisted JSON on disk AND loadHistory replay both contain 2 turns
    const diskPath = path.join(h.tmpDir, '.grok-build-history', `${hist2.entries[0].id}.json`);
    const diskEntry = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
    const turnStarts = diskEntry.transcript.filter((e) => e.kind === 'turn_start');
    assert.equal(turnStarts.length, 2, 'durable history entry must include Turn 2, not stay stuck on Turn 1');

    view.msgs.length = 0;
    await view.send({ type: 'loadHistory', id: hist2.entries[0].id });
    const replayed = view.msgs.find((m) => m.type === 'transcript');
    assert.ok(replayed && replayed.entries.filter((e) => e.kind === 'turn_start').length === 2, 'loadHistory must replay both turns');

    // Export / digest helper checks
    const md = h.ext._internal.transcriptToMarkdown(diskEntry.transcript, 'Test');
    assert.ok(md.includes('The event loop dispatches callbacks.'), 'markdown export must include text_delta assistant replies');
    const digest = h.ext._internal.buildTranscriptDigest(diskEntry.transcript);
    assert.ok(digest.includes('GROK: The event loop dispatches callbacks.'), 'compact digest must include text_delta assistant replies');

    // Pin broadcasts updated history message so open History overlay refreshes immediately
    view.msgs.length = 0;
    await view.send({ type: 'togglePinHistory', id: hist2.entries[0].id });
    const pinHist = view.msgs.find((m) => m.type === 'history');
    assert.ok(pinHist && pinHist.entries[0].pinned === true, 'togglePinHistory must broadcast updated history entries');
  } finally {
    h.cleanup();
  }
});

test('extension: prefill is not swallowed by open settings panel when chat view is not ready yet', async () => {
  const h = loadExtensionHarness();
  try {
    const settingsPanel = await h.openSettingsPanel();
    assert.ok(settingsPanel);
    await settingsPanel.emitMessage({ type: 'ready' });

    h.vscodeStub.window.activeTextEditor = {
      selection: { isEmpty: false, start: { line: 0 }, end: { line: 1 } },
      document: {
        uri: { fsPath: path.join(h.tmpDir, 'foo.js'), scheme: 'file' },
        languageId: 'javascript',
        getText: () => 'const x = 1;',
      },
    };
    await h.vscodeStub.commands.executeCommand('grokBuild.askSelection');

    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    const prefillMsg = view.msgs.find((m) => m.type === 'prefill');
    assert.ok(prefillMsg && prefillMsg.text.includes('const x = 1;'), 'chat view must receive pendingPrefill even when settings panel was already open');
  } finally {
    h.cleanup();
  }
});

test('extension: newChat detaches running child so late stdout/close never pollutes new chat', async () => {
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Long running prompt' });
    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turnSpawn);

    view.msgs.length = 0;
    await view.send({ type: 'newChat' });
    const stateAfterClear = view.msgs.find((m) => m.type === 'state');
    assert.equal(stateAfterClear.state.busy, false, 'newChat must immediately clear busy state');

    view.msgs.length = 0;
    turnSpawn.proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'STALE_TEXT' } } }) + '\n');
    turnSpawn.proc.exitCode = 143;
    turnSpawn.proc.emit('close', 143, null);
    await new Promise((r) => setImmediate(r));

    assert.equal(view.msgs.filter((m) => m.type === 'event').length, 0, 'late events from killed child must not leak into new chat');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 3. Webview JS client tests (media/chat.js and media/settings.js in VM)
// ============================================================================

test('chat.js: loads cleanly without #history element (Web GUI parity), protects inline code in md(), separates multiple thinking blocks, and does not auto-dequeue after cancel', () => {
  // Intentionally omit 'history' to match minimal web/public/index.html
  const dom = makeMinimalDom([
    'transcript', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', 'newChat', 'settings', 'queueRow',
  ]);
  const src = fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8');
  assert.doesNotThrow(() => {
    vm.runInNewContext(src, dom.sandbox, { filename: 'media/chat.js' });
  }, 'chat.js must not crash if optional #history element is absent');

  assert.ok(dom.posted.some((m) => m.type === 'ready'), 'chat.js must reach ready handshake');

  // Inline code containing asterisks must NOT be mangled by italic/bold regex
  const rendered = vm.runInNewContext('md("Use `a * b * c` and **bold**")', dom.sandbox);
  assert.ok(rendered.includes('<code>a * b * c</code>'), `inline code was corrupted: ${rendered}`);
  assert.ok(rendered.includes('<strong>bold</strong>'));

  // Two thinking blocks separated by a tool card must create two distinct <details class="thinking"> elements
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'hi' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_delta', text: 'first thought' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_done' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 't1', name: 'Read', args: { target_file: 'a.txt' } } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_end', id: 't1', name: 'Read', ok: true, result: 'ok' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_delta', text: 'second thought' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_done' } });

  const thinkingEls = dom.byId.get('transcript').querySelectorAll('details').filter((d) => d.className.includes('thinking'));
  assert.equal(thinkingEls.length, 2, 'second thinking block after a tool call must create a separate <details class="thinking">');

  // Queued follow-up must NOT auto-fire after user cancellation (stopped)
  dom.posted.length = 0;
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  dom.byId.get('input').value = 'queued follow-up';
  dom.byId.get('send').dispatch('click');
  // Simulate user hitting stop -> turn_end cancelled -> state busy:false
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: true, code: 143 } });
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  assert.ok(!dom.posted.some((m) => m.type === 'send' && m.text === 'queued follow-up'), 'cancelled turn must NOT auto-send queued prompt');
});

test('settings.js: displays real turnCount (never undefined), does not double-escape history preview, and does not call blocked window.confirm', () => {
  const dom = makeMinimalDom([
    ['back', 'button'],
    ['tabbtn-general', 'button'], ['tabbtn-auth', 'button'], ['tabbtn-history', 'button'], ['tabbtn-about', 'button'],
    'tab-general', 'tab-auth', 'tab-history', 'tab-about',
    ['setting-model', 'select'], ['setting-mode', 'select'], ['setting-showthinking', 'input'],
    ['setting-exepath', 'input'], ['setting-extraargs', 'input'], ['setting-includefile', 'input'],
    ['setting-ctxwindow', 'input'], ['setting-compactmodel', 'input'], ['setting-streampartial', 'input'],
    ['setting-effort', 'select'], ['setting-maxhistory', 'input'], ['setting-save', 'button'],
    'auth-status', ['auth-signin', 'button'], ['auth-signout', 'button'], ['auth-refresh', 'button'],
    ['history-list', 'button'], ['history-clear', 'button'], 'history-list-out', 'cli-version',
    ['confirm-clear-dialog', 'dialog'],
  ]);
  for (const t of ['general', 'auth', 'history', 'about']) {
    const b = dom.byId.get('tabbtn-' + t);
    b.className = 'tab';
    b.dataset.tab = t;
  }
  let confirmCalled = false;
  dom.sandbox.confirm = () => { confirmCalled = true; return false; };

  const extraArgsSrc = fs.readFileSync(path.join(ROOT, 'media/extra-args.js'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'media/settings.js'), 'utf8');
  vm.runInNewContext(extraArgsSrc, dom.sandbox, { filename: 'media/extra-args.js' });
  vm.runInNewContext(src, dom.sandbox, { filename: 'media/settings.js' });

  dom.win.dispatchMessage({
    type: 'state',
    state: {
      auth: 'signed-in',
      models: ['grok-4.7'],
      model: 'grok-4.7',
      mode: 'bypassPermissions',
      sessionId: 'abcdef123456',
      sessionStats: { sessionId: 'abcdef123456', turnCount: 3, inputTokens: 1000, outputTokens: 200, lastContextTokens: 1200, contextWindow: 256000, contextUsedPercent: 0.5 },
      maxHistory: 150,
    },
  });
  const authText = dom.byId.get('auth-status').textContent;
  assert.ok(!authText.includes('undefined'), `auth-status must never show undefined: ${authText}`);
  assert.ok(authText.includes('Turns: 3'), `auth-status should display Turns: 3, got: ${authText}`);

  // History preview must not be double-escaped when set via textContent
  dom.win.dispatchMessage({
    type: 'history',
    entries: [{ id: '1', title: 'Chat', preview: 'Tom & Jerry <1>', updatedAt: new Date().toISOString() }],
  });
  const histText = dom.byId.get('history-list-out').textContent;
  assert.ok(histText.includes('Tom & Jerry <1>'), `preview should not be double-escaped: ${histText}`);
  assert.ok(!histText.includes('&amp;'), `preview must not contain literal &amp;: ${histText}`);

  // Clear all history must NOT rely on window.confirm() (blocked in VS Code webviews)
  dom.byId.get('history-clear').dispatch('click');
  assert.equal(confirmCalled, false, 'settings.js must not call window.confirm() which is blocked in VS Code webviews');
  assert.equal(dom.byId.get('confirm-clear-dialog').open, true, 'clicking Clear all history should open native <dialog> confirmation');
});
