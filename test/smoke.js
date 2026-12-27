'use strict';

// Smoke test: loads the extension against the shared stubbed `vscode` and
// `child_process` harness from `test/helpers.js` (0 live CLI calls) and makes
// real assertions across activation, slash commands, and event mapping.
const assert = require('node:assert/strict');
const path = require('node:path');
const { ROOT, loadExtensionHarness } = require('./helpers');

async function run() {
  const h = loadExtensionHarness({ config: { defaultModel: '' } });
  try {
    const commands = h.vscodeStub.commands.__handlers;
    assert.ok(commands.has('grokBuild.open'), 'grokBuild.open registered');
    assert.ok(commands.has('grokBuild.openSettings'), 'grokBuild.openSettings registered');
    assert.ok(h.vscodeStub.__viewProvider, 'chat view provider registered');
    assert.ok(h.vscodeStub.__serializers && h.vscodeStub.__serializers['grokBuild.chat'], 'chat serializer registered');
    assert.ok(h.vscodeStub.__serializers && h.vscodeStub.__serializers['grokBuild.settings'], 'settings serializer registered');
    assert.equal(h.createdPanels.length, 0, 'createWebviewPanel must not run during activate');

    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    assert.match(view.webview.html, /id="modelSelect"/, 'view HTML includes modelSelect');
    assert.ok(view.msgs.some((m) => m.type === 'state'), 'ready emits state');
    assert.ok(view.msgs.some((m) => m.type === 'transcript'), 'ready emits transcript');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/settings' });
    assert.ok(h.createdPanels.some((p) => p.viewType === 'grokBuild.settings'), '/settings opens settings panel');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/history' });
    assert.ok(view.msgs.some((m) => m.type === 'showHistory'), '/history posts showHistory');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/context-window' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event && m.event.kind === 'addNotice'), '/context-window emits notice');

    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    const histMsg = view.msgs.find((m) => m.type === 'history');
    assert.ok(histMsg && Array.isArray(histMsg.entries), 'listHistory returns entries array');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/model' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event && /Current model/.test(m.event.text)), '/model emits current model notice');

    view.msgs.length = 0;
    const beforePlan = h.spawned.length;
    await view.send({ type: 'send', text: '/plan ship the panel' });
    assert.equal(h.spawned.length, beforePlan + 1, '/plan spawns one turn');
    const planSpawn = h.spawned[h.spawned.length - 1];
    assert.ok(planSpawn.args.includes('--reasoning-effort'), '/plan sets reasoning effort for that turn');
    assert.ok(planSpawn.args.includes('high'), '/plan raises an empty effort to high');
    assert.ok(planSpawn.proc.stdin.written.includes('Plan the work'), '/plan sends the steer prompt');
    assert.ok(planSpawn.proc.stdin.written.includes('Task: ship the panel'), '/plan includes the task');
    assert.equal(h.configValues.reasoningEffort, '', '/plan does not persist the effort override');
    const planStart = view.msgs.find((m) => m.type === 'event' && m.event && m.event.kind === 'turn_start');
    assert.ok(planStart && planStart.event.prompt === '/plan ship the panel', '/plan shows the command, not the wrapped prompt');
    planSpawn.proc.exitCode = 0;
    planSpawn.proc.emit('close', 0, null);

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/review' });
    const reviewSpawn = h.spawned[h.spawned.length - 1];
    assert.ok(reviewSpawn.proc.stdin.written.includes('Review the current changes'), '/review sends the steer prompt');
    reviewSpawn.proc.exitCode = 0;
    reviewSpawn.proc.emit('close', 0, null);

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/effort high' });
    assert.equal(h.configValues.reasoningEffort, 'high', '/effort updates reasoningEffort');
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event && /effort set to high/.test(m.event.text)), '/effort emits confirmation');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: '/new' });
    assert.ok(view.msgs.some((m) => m.type === 'clear'), '/new clears chat');

    // Unknown slash falls through to stubbed CLI turn (never real grok!).
    view.msgs.length = 0;
    const beforeSpawns = h.spawned.length;
    await view.send({ type: 'send', text: '/unknown-slash xyz' });
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event && m.event.kind === 'turn_start'), 'unknown slash starts a turn');
    assert.equal(h.spawned.length, beforeSpawns + 1, 'unknown slash spawns stubbed CLI once');
    const lastProc = h.spawned[h.spawned.length - 1].proc;
    lastProc.exitCode = 0;
    lastProc.emit('close', 0, null);

    // Exercise lib/events.js mapper directly.
    const { createStreamMapper } = require(path.join(ROOT, 'lib/events.js'));
    const mapper = createStreamMapper();
    const mapped = [
      { type: 'system', subtype: 'init', session_id: 'smoke-sid', model: 'grok-4.7' },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 'smoke-sid', result: 'ok' },
    ].flatMap((l) => mapper.map(l));
    assert.deepEqual(mapped.map((e) => e.kind), ['system', 'text_delta', 'result']);

    console.log('smoke test passed (all assertions green, 0 live CLI calls)');
  } finally {
    h.cleanup();
  }
}

run().catch((err) => {
  console.error('smoke test failed:', err);
  process.exit(1);
});
