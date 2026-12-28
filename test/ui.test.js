'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, makeMinimalDom } = require('./helpers');

function loadChatDom(opts = {}) {
  const dom = makeMinimalDom([
    'transcript', 'srStatus', 'untrustedBanner', ['manageTrustBtn', 'button'],
    ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', ['fileCtx', 'button'], 'ctxbar', 'ctxbarfill', 'ctxbarlabel',
    'nowBar',
    ['newChat', 'button'], ['history', 'button'], ['settings', 'button'], 'queueRow',
    'mcpList', 'mcpSummary',
  ], opts);
  const src = fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8');
  vm.runInNewContext(src, dom.sandbox, { filename: 'media/chat.js' });
  return dom;
}

function loadSettingsDom() {
  const dom = makeMinimalDom([
    ['back', 'button'],
    ['tabbtn-general', 'button'], ['tabbtn-auth', 'button'], ['tabbtn-history', 'button'], ['tabbtn-about', 'button'],
    'tab-general', 'tab-auth', 'tab-history', 'tab-about',
    ['setting-model', 'select'], ['setting-mode', 'select'], ['setting-showthinking', 'input'],
    ['setting-exepath', 'input'], ['setting-extraargs', 'input'], ['setting-includefile', 'input'],
    ['setting-ctxwindow', 'input'], ['setting-compactmodel', 'input'], ['setting-streampartial', 'input'],
    ['setting-effort', 'select'], ['setting-timestamps', 'select'], ['setting-maxhistory', 'input'],
    ['setting-save', 'button'], 'setting-dirty', 'setting-error', ['history-save-max', 'button'],
    'auth-status', ['auth-signin', 'button'], ['auth-signout', 'button'], ['auth-refresh', 'button'],
    ['history-list', 'button'], ['history-clear', 'button'], 'history-list-out', 'cli-version',
    ['confirm-clear-dialog', 'dialog'],
  ]);
  for (const t of ['general', 'auth', 'history', 'about']) {
    const b = dom.byId.get('tabbtn-' + t);
    b.className = 'tab';
    b.dataset.tab = t;
  }
  const extraArgsSrc = fs.readFileSync(path.join(ROOT, 'media/extra-args.js'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'media/settings.js'), 'utf8');
  vm.runInNewContext(extraArgsSrc, dom.sandbox, { filename: 'media/extra-args.js' });
  vm.runInNewContext(src, dom.sandbox, { filename: 'media/settings.js' });
  return dom;
}

test('chat.js: batches thinking_delta and text_delta via rAF, skips scrollDown during replay, shows waiting indicator', () => {
  const dom = loadChatDom({ deferredRaf: true });

  // 1. Live turn shows waiting indicator, batches thinking_delta & text_delta via rAF
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'Hello' } });
  assert.ok(dom.byId.get('transcript').querySelector('.waiting'), 'live turn should show waiting indicator');

  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_delta', text: 'Part 1 ' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'thinking_delta', text: 'Part 2' } });
  assert.equal(dom.byId.get('transcript').querySelector('.waiting'), null, 'waiting indicator clears on first event');
  const trace = dom.byId.get('transcript').querySelector('.trace');
  assert.equal(trace.textContent, '', 'thinking_delta must wait for rAF instead of synchronous DOM thrashing');
  assert.equal(dom.pendingRafCount(), 1, 'multiple thinking_deltas coalesce into a single rAF');

  dom.flushRaf();
  assert.equal(trace.textContent, 'Part 1 Part 2');

  dom.win.dispatchMessage({ type: 'event', event: { kind: 'text_delta', text: 'Hello ' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'text_delta', text: '**world**' } });
  const textEl = dom.byId.get('transcript').querySelector('.text');
  assert.equal(textEl.innerHTML, '', 'text_delta must wait for rAF');
  dom.flushRaf();
  assert.ok(textEl.innerHTML.includes('<strong>world</strong>'));

  // 2. Replay of 200 events must NOT call scrollDown on every event (only once at end)
  const bigReplay = [{ kind: 'turn_start', prompt: 'Big' }];
  for (let i = 0; i < 100; i++) {
    bigReplay.push({ kind: 'thinking_delta', text: 't' });
    bigReplay.push({ kind: 'text_delta', text: 'a' });
  }
  dom.resetScrollWrites();
  dom.win.dispatchMessage({ type: 'transcript', entries: bigReplay });
  assert.equal(dom.getScrollWrites(), 1, `replay must scroll ONCE at the end, got ${dom.getScrollWrites()}`);
});

test('chat.js: switching conversations mid-turn clears queuedPrompts, and paused queue exposes Send next / edit / Clear controls', () => {
  const dom = loadChatDom();
  dom.posted.length = 0;

  // Busy in conversation epoch 1 -> user queues a prompt
  dom.win.dispatchMessage({ type: 'state', state: { busy: true, conversationEpoch: 1 } });
  dom.byId.get('input').value = 'Prompt for conv A';
  dom.byId.get('send').dispatch('click');

  // User switches to conversation epoch 2 (which stops conv A and sends busy: false)
  dom.posted.length = 0;
  dom.win.dispatchMessage({ type: 'state', state: { busy: false, conversationEpoch: 2 } });
  assert.ok(!dom.posted.some((m) => m.type === 'send'), 'switching conversations mid-turn must NEVER auto-send old queued prompt into new conversation');
  assert.ok(dom.byId.get('queueRow').classList.contains('hidden'), 'queueRow must be cleared on conversation switch');

  // Now simulate Stop in epoch 2 -> queue pauses and exposes Send next / edit / Clear!
  dom.win.dispatchMessage({ type: 'state', state: { busy: true, conversationEpoch: 2 } });
  dom.byId.get('input').value = 'Queued first';
  dom.byId.get('send').dispatch('click');
  dom.byId.get('input').value = 'Queued second';
  dom.byId.get('send').dispatch('click');

  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: true, code: 143 } });
  dom.win.dispatchMessage({ type: 'state', state: { busy: false, conversationEpoch: 2 } });
  assert.ok(!dom.posted.some((m) => m.type === 'send'), 'cancelled turn must not auto-send');

  const qRow = dom.byId.get('queueRow');
  assert.ok(!qRow.classList.contains('hidden'), 'paused queue should remain visible');
  const buttons = qRow.querySelectorAll('button');
  const sendNextBtn = buttons.find((b) => b.textContent === 'Send next');
  const clearBtn = buttons.find((b) => b.textContent === 'Clear');
  const editFirstBtn = buttons.find((b) => b.className === 'queue-edit');
  assert.ok(sendNextBtn, 'paused queue must show Send next button');
  assert.ok(clearBtn, 'paused queue must show Clear button');
  assert.ok(editFirstBtn, 'queued chip must allow click-to-edit');

  // Clicking Send next sends "Queued first"
  sendNextBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === 'Queued first'), 'Send next should send first queued item');

  // Clicking Clear empties the remaining queue
  const clearBtn2 = qRow.querySelectorAll('button').find((b) => b.textContent === 'Clear');
  clearBtn2.dispatch('click');
  assert.ok(qRow.classList.contains('hidden'), 'Clear button must empty paused queue');
});

test('chat.js: settles in-flight tool spinners on Stop, Retry captures failed turn prompt, renders result.errors, adds href+title to links, handles global Escape, respects contextWindowTokens override/-1', () => {
  const dom = loadChatDom();

  // Turn 1 fails with an in-flight tool spinner
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'First failed prompt' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 'tool-inflight', name: 'Shell', args: { command: 'sleep 99' } } });
  const now = dom.byId.get('nowBar');
  assert.equal(now.textContent, 'Running · Shell');
  assert.equal(now.textContent.includes('sleep'), false);
  assert.equal(now.textContent.includes('99'), false);
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'result', ok: false, errors: ['Rate limit hit'] } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: true, code: 143 } });

  const toolCard = dom.byId.get('transcript').querySelector('.tool');
  assert.equal(toolCard.querySelector('.spinner'), null, 'in-flight tool spinner must be removed on Stop');
  assert.equal(toolCard.querySelector('.toolstate').textContent, 'cancelled');
  assert.ok(dom.byId.get('transcript').textContent.includes('Rate limit hit'), 'result.errors must be rendered in error card');

  // Turn 2 succeeds with a DIFFERENT prompt
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'Second newer prompt' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'text_delta', text: 'See [Docs](https://x.ai/docs)' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: false, code: 0 } });

  // Clicking Retry on Turn 1's error card MUST fill "First failed prompt", NOT "Second newer prompt"!
  const retryBtn = dom.byId.get('transcript').querySelector('.retrybtn');
  assert.ok(retryBtn);
  retryBtn.dispatch('click');
  assert.equal(dom.byId.get('input').value, 'First failed prompt', 'Retry must capture the failed turn prompt, not global lastPrompt');

  // Markdown links have real href and title
  const linkHtml = vm.runInNewContext('md("[Docs](https://x.ai/docs)")', dom.sandbox);
  assert.ok(linkHtml.includes('href="https://x.ai/docs"'), `link missing href: ${linkHtml}`);
  assert.ok(linkHtml.includes('title="https://x.ai/docs"'), `link missing title: ${linkHtml}`);

  // Global Escape stops a busy turn even when dispatched on document (focus outside #input)
  dom.posted.length = 0;
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  dom.doc.dispatch('keydown', { key: 'Escape' });
  assert.ok(dom.posted.some((m) => m.type === 'stop'), 'global Escape on document must stop running turn');

  // contextWindowTokens > 0 overrides cached sessionStats.contextWindow; -1 hides bar
  dom.win.dispatchMessage({
    type: 'state',
    state: {
      busy: false,
      contextWindowTokens: 50000,
      sessionStats: { lastContextTokens: 25000, contextWindow: 256000 },
    },
  });
  assert.ok(!dom.byId.get('ctxbar').classList.contains('hidden'));
  assert.equal(dom.byId.get('ctxbar').getAttribute('aria-valuenow'), '50', 'positive contextWindowTokens override must beat cached sessionStats.contextWindow');

  dom.win.dispatchMessage({
    type: 'state',
    state: {
      contextWindowTokens: -1,
      sessionStats: { lastContextTokens: 25000, contextWindow: 256000 },
    },
  });
  assert.ok(dom.byId.get('ctxbar').classList.contains('hidden'), 'contextWindowTokens=-1 must hide ctxbar');

  dom.win.dispatchMessage({
    type: 'state',
    state: { contextWindowTokens: 0, sessionStats: null, busy: false },
  });
  assert.ok(dom.byId.get('ctxbar').classList.contains('hidden'), 'empty context bar must stay hidden until token stats arrive');
  assert.equal(dom.byId.get('nowBar').textContent.includes('Shell'), false);

  // #fileCtx updates aria-pressed and shows active filename
  dom.win.dispatchMessage({ type: 'state', state: { autoIncludeActiveFile: true, activeFileName: 'server.js' } });
  assert.equal(dom.byId.get('fileCtx').getAttribute('aria-pressed'), 'true');
  assert.ok(dom.byId.get('fileCtx').textContent.includes('server.js'));
});

test('settings.js: tests dialog cancel/esc vs confirm outcomes, dirty-form protection, quote-aware extraArgs, CLI default option, unavailable cliVersion, and ARIA tab keyboard nav', () => {
  const dom = loadSettingsDom();
  dom.posted.length = 0;

  // Initial state broadcast populates form and keeps CLI default option
  dom.win.dispatchMessage({
    type: 'state',
    state: {
      auth: 'signed-in',
      models: ['grok-4.7', 'grok-4.6'],
      model: 'grok-4.7',
      configuredModel: '',
      mode: 'bypassPermissions',
      executablePath: '/usr/local/bin/grok',
      extraArgs: ['--system-prompt', 'be concise'],
      timestamps: 'minimal',
      maxHistory: 150,
      cliVersion: '',
      cliChecked: true,
    },
  });

  assert.ok(dom.byId.get('setting-model').innerHTML.includes('value=""'), 'model select must always keep CLI default option');
  assert.equal(dom.byId.get('setting-model').value, '', 'empty configuredModel selects CLI default');
  assert.match(dom.byId.get('cli-version').textContent, /unavailable/i, 'cliChecked with empty version must not stay stuck on checking…');
  assert.equal(dom.byId.get('setting-timestamps').value, 'minimal');

  // User edits executablePath and extraArgs (marking form dirty)
  dom.byId.get('setting-exepath').value = '~/custom/grok';
  dom.byId.get('setting-exepath').dispatch('input');
  dom.byId.get('setting-extraargs').value = '--prompt "hello world" --fast';
  dom.byId.get('setting-extraargs').dispatch('input');

  // Background state broadcast arrives while user has unsaved edits -> MUST NOT clobber edits!
  dom.win.dispatchMessage({
    type: 'state',
    state: {
      auth: 'signed-in',
      models: ['grok-4.7', 'grok-4.6'],
      executablePath: '/usr/local/bin/grok',
      extraArgs: [],
      timestamps: 'off',
    },
  });
  assert.equal(dom.byId.get('setting-exepath').value, '~/custom/grok', 'background state must NOT overwrite unsaved executablePath edit');
  assert.equal(dom.byId.get('setting-extraargs').value, '--prompt "hello world" --fast', 'background state must NOT overwrite unsaved extraArgs edit');

  // Clicking Save sends quote-parsed extraArgs + timestamps and clears dirty flag
  dom.posted.length = 0;
  dom.byId.get('setting-save').dispatch('click');
  const saveMsg = dom.posted.find((m) => m.type === 'updateSettings');
  assert.ok(saveMsg);
  assert.equal(saveMsg.values.executablePath, '~/custom/grok');
  assert.deepEqual(Array.from(saveMsg.values.extraArgs), ['--prompt', 'hello world', '--fast'], 'quote-aware extraArgs must preserve space-containing arguments');
  assert.equal(saveMsg.values.timestamps, 'minimal');

  // Dirty protection for maxHistory input too
  dom.byId.get('setting-maxhistory').value = '42';
  dom.byId.get('setting-maxhistory').dispatch('input');
  dom.win.dispatchMessage({ type: 'state', state: { maxHistory: 200 } });
  assert.equal(dom.byId.get('setting-maxhistory').value, '42', 'background state must NOT clobber unsaved maxHistory edit');
  dom.posted.length = 0;
  dom.byId.get('history-save-max').dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'updateSetting' && m.key === 'maxHistory' && m.value === 42));

  // Dialog outcomes: Cancel & Esc ('') must NOT post clearAllHistory; Confirm MUST post clearAllHistory!
  dom.posted.length = 0;
  const dlg = dom.byId.get('confirm-clear-dialog');
  dom.byId.get('history-clear').dispatch('click');
  assert.equal(dlg.open, true);
  dlg.close('cancel');
  assert.ok(!dom.posted.some((m) => m.type === 'clearAllHistory'), 'dialog cancel must NOT clear history');

  dom.byId.get('history-clear').dispatch('click');
  dlg.close(''); // Esc dismissal
  assert.ok(!dom.posted.some((m) => m.type === 'clearAllHistory'), 'dialog Esc dismissal must NOT clear history');

  dom.byId.get('history-clear').dispatch('click');
  dlg.close('confirm');
  assert.ok(dom.posted.some((m) => m.type === 'clearAllHistory'), 'dialog confirm MUST post clearAllHistory');
  assert.equal(dlg.returnValue, '', 'dialog returnValue must be reset after close');

  // ARIA tablist keyboard navigation (ArrowRight moves from general -> auth, End -> about, Home -> general)
  const tabGeneral = dom.byId.get('tabbtn-general');
  const tabAuth = dom.byId.get('tabbtn-auth');
  const tabAbout = dom.byId.get('tabbtn-about');
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');
  assert.equal(tabGeneral.getAttribute('tabindex'), '0');
  assert.equal(tabAuth.getAttribute('tabindex'), '-1');

  tabGeneral.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(tabAuth.getAttribute('aria-selected'), 'true');
  assert.equal(tabAuth.getAttribute('tabindex'), '0');
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'false');

  tabAuth.dispatch('keydown', { key: 'End' });
  assert.equal(tabAbout.getAttribute('aria-selected'), 'true');
  tabAbout.dispatch('keydown', { key: 'Home' });
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');
});

test('chat.js: statsLabel matches contextWindowTokens override, native dialog close restores focus, paused queue hides on busy=true, result.ok=false preserves srStatus error, retryPrompt overrides lastPrompt, and replay settles crashed tool spinners', () => {
  const dom = loadChatDom();

  // 1. statsLabel and ctxbar agree under contextWindowTokens override (50k vs stale 256k -> both 50%)
  dom.win.dispatchMessage({
    type: 'state',
    state: {
      busy: false,
      contextWindowTokens: 50000,
      sessionStats: { turnCount: 1, inputTokens: 1000, outputTokens: 100, lastContextTokens: 25000, contextWindow: 256000, contextUsedPercent: 9.8 },
    },
  });
  assert.ok(dom.byId.get('statsLabel').textContent.includes('ctx 50%'), `statsLabel must reflect override 50%, got: ${dom.byId.get('statsLabel').textContent}`);

  // 2. Native <dialog class="history-panel"> close event restores focus to trigger button
  const histBtn = dom.byId.get('history');
  histBtn.focus();
  histBtn.dispatch('click');
  const histDialog = dom.body.querySelector('.history-panel');
  assert.ok(histDialog && histDialog.open);
  dom.doc.activeElement = histDialog.querySelector('.history-search');
  histDialog.close(''); // simulates browser native Esc dismissal
  assert.equal(dom.doc.activeElement, histBtn, 'native dialog close must restore focus to previousFocusEl');

  // 3. Paused queue hides paused controls when a new turn starts (busy: false -> true)
  dom.win.dispatchMessage({ type: 'state', state: { busy: true, conversationEpoch: 1 } });
  dom.byId.get('input').value = 'Queued msg';
  dom.byId.get('send').dispatch('click');
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: true, code: 143 } });
  dom.win.dispatchMessage({ type: 'state', state: { busy: false, conversationEpoch: 1 } });
  assert.ok(dom.byId.get('queueRow').textContent.includes('Queue paused:'));
  // Manual turn starts -> busy becomes true -> Queue paused controls must disappear!
  dom.win.dispatchMessage({ type: 'state', state: { busy: true, conversationEpoch: 1 } });
  assert.ok(!dom.byId.get('queueRow').textContent.includes('Queue paused:'), 'Queue paused label must disappear once a turn is running again');

  // 4. result.ok=false uses role="alert" on live error card (no double live alert in #srStatus),
  //    and turn_end(code:0) after result.ok=false must NOT announce "Response finished."
  dom.byId.get('srStatus').textContent = '';
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'Previous ok prompt' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'result', ok: false, errors: ['Quota exceeded'] } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_end', cancelled: false, code: 0 } });
  const liveErrCards = dom.byId.get('transcript').querySelectorAll('.errorcard');
  const quotaCard = liveErrCards[liveErrCards.length - 1];
  assert.ok(quotaCard && quotaCard.getAttribute('role') === 'alert' && quotaCard.textContent.includes('Quota exceeded'), 'live error card must have role=alert');
  assert.equal(dom.byId.get('srStatus').textContent, '', 'must not duplicate live error into #srStatus or falsely announce Response finished.');

  // 5. turn_error with explicit retryPrompt restores the failed prompt (not previous turn prompt!)
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_error', message: 'HTTP 500', retryPrompt: 'Unsent new prompt' } });
  const retryBtns = dom.byId.get('transcript').querySelectorAll('.retrybtn');
  retryBtns[retryBtns.length - 1].dispatch('click');
  assert.equal(dom.byId.get('input').value, 'Unsent new prompt', 'retryPrompt must override previous turn prompt');

  // 6. Replaying a transcript with an orphaned in-flight tool when !state.busy settles spinner
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  dom.win.dispatchMessage({
    type: 'transcript',
    entries: [
      { kind: 'turn_start', prompt: 'Crashed turn' },
      { kind: 'tool_start', id: 'orphan-tool', name: 'Shell', args: { command: 'ls' } },
    ],
  });
  const orphanCard = dom.byId.get('transcript').querySelector('.tool');
  assert.equal(orphanCard.querySelector('.spinner'), null, 'replayed orphaned tool must settle spinner when not busy');
  assert.equal(orphanCard.querySelector('.toolstate').textContent, 'interrupted');
});

test('settings.js: unchanged state broadcasts preserve select DOM (do not close dropdowns) and settingsResult surfaces validation rejections', () => {
  const dom = loadSettingsDom();
  const modelSel = dom.byId.get('setting-model');
  const modeSel = dom.byId.get('setting-mode');

  dom.win.dispatchMessage({
    type: 'state',
    state: { models: ['grok-4.7'], model: 'grok-4.7', configuredModel: '', mode: 'plan' },
  });
  let modelHtmlWrites = 0;
  let modeHtmlWrites = 0;
  const origModelDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(modelSel), 'innerHTML');
  Object.defineProperty(modelSel, 'innerHTML', {
    get() { return origModelDesc.get.call(this); },
    set(v) { modelHtmlWrites++; origModelDesc.set.call(this, v); },
  });
  Object.defineProperty(modeSel, 'innerHTML', {
    get() { return origModelDesc.get.call(this); },
    set(v) { modeHtmlWrites++; origModelDesc.set.call(this, v); },
  });

  // Repeated background state with same models/mode must NOT overwrite select innerHTML
  dom.win.dispatchMessage({
    type: 'state',
    state: { models: ['grok-4.7'], model: 'grok-4.7', configuredModel: '', mode: 'plan', busy: true },
  });
  assert.equal(modelHtmlWrites, 0, 'unchanged models must not rebuild #setting-model innerHTML');
  assert.equal(modeHtmlWrites, 0, 'unchanged mode must not rebuild #setting-mode innerHTML');

  // settingsResult(ok: false) shows persistent role="alert" rejection notice and keeps generalDirty true until ok: true!
  dom.byId.get('setting-exepath').value = '/bad\npath';
  dom.byId.get('setting-exepath').dispatch('input');
  dom.byId.get('setting-save').dispatch('click');
  dom.win.dispatchMessage({ type: 'settingsResult', ok: false, rejected: ['compactModel'] });
  const errEl = dom.byId.get('setting-error');
  assert.equal(errEl.getAttribute('role'), 'alert');
  assert.ok(!errEl.classList.contains('hidden') && /Rejected invalid value.*compactModel/.test(errEl.textContent));
  // Background state must STILL not clobber edits because generalDirty remained true on failure!
  dom.win.dispatchMessage({ type: 'state', state: { executablePath: '/old/grok' } });
  assert.equal(dom.byId.get('setting-exepath').value, '/bad\npath', 'generalDirty must remain true after settingsResult(ok:false)');

  // Now ok: true clears dirty flag and hides error
  dom.win.dispatchMessage({ type: 'settingsResult', ok: true, rejected: [] });
  assert.ok(errEl.classList.contains('hidden'));
  assert.ok(dom.byId.get('setting-dirty').classList.contains('hidden'));

  // Auth Sign out shows immediate feedback before server round-trip
  dom.byId.get('auth-signout').dispatch('click');
  assert.match(dom.byId.get('auth-status').textContent, /signing out/i);
});

test('chat.js: v0.8.0 security, perf, a11y, history confirmation/focus, live timestamps, and delta replay', () => {
  // 1. Cross-origin postMessage rejected in http/https web mode
  const webDom = loadChatDom({
    location: { protocol: 'https:', origin: 'https://myhost.ts.net' },
  });
  webDom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'legit' } }, { origin: 'https://myhost.ts.net', source: webDom.win });
  assert.ok(webDom.byId.get('transcript').textContent.includes('legit'));
  webDom.win.dispatchMessage({ type: 'clear' }, { origin: 'https://evil.example', source: {} });
  assert.ok(webDom.byId.get('transcript').textContent.includes('legit'), 'cross-origin MessageEvent must be rejected in web mode');

  // 2. sendPending prevents double-send drops; untrusted workspace preserves draft
  const dom = loadChatDom({ deferredRaf: true });
  dom.posted.length = 0;
  dom.byId.get('input').value = 'First message';
  dom.byId.get('send').dispatch('click');
  dom.byId.get('input').value = 'Rapid second message';
  dom.byId.get('send').dispatch('click');
  assert.equal(dom.posted.filter((m) => m.type === 'send').length, 1, 'second rapid click before busy=true must queue instead of double-sending');
  assert.ok(!dom.byId.get('queueRow').classList.contains('hidden'), 'rapid second prompt must appear in queue');

  dom.win.dispatchMessage({ type: 'state', state: { trusted: false, busy: false } });
  assert.ok(!dom.byId.get('untrustedBanner').classList.contains('hidden'));
  dom.byId.get('input').value = 'Keep my draft';
  dom.byId.get('send').dispatch('click');
  assert.equal(dom.byId.get('input').value, 'Keep my draft', 'untrusted send must NOT wipe composer draft');

  // 3. Linear link regex handles 5000 `[` chars without backtracking stall
  const t0 = Date.now();
  vm.runInNewContext('md("[".repeat(5000))', dom.sandbox);
  assert.ok(Date.now() - t0 < 200, 'inline() link regex must be linear on pathological `[` input');

  // 4. Replay defers md(), never sets role="alert" on replayed errors, and renders visually-hidden You:/Grok: labels
  dom.win.dispatchMessage({ type: 'state', state: { trusted: true, busy: false, timestamps: 'off' } });
  const replayEntries = [
    { kind: 'turn_start', prompt: 'Replay prompt', timestamp: '2026-06-01T12:34:56.000Z' },
    { kind: 'text_delta', text: 'Part A ' },
    { kind: 'text_delta', text: 'Part B' },
    { kind: 'turn_error', message: 'Historical error' },
    { kind: 'result', ok: false, errors: ['Not logged in'] },
  ];
  dom.win.dispatchMessage({ type: 'transcript', entries: replayEntries });
  const tText = dom.byId.get('transcript').textContent;
  assert.ok(tText.includes('You: '), 'user bubble must include visually-hidden You: speaker label');
  assert.ok(tText.includes('Grok: '), 'assistant block must include visually-hidden Grok: speaker label');
  for (const ec of dom.byId.get('transcript').querySelectorAll('.errorcard')) {
    assert.equal(ec.getAttribute('role'), undefined, 'replayed errors must NOT have role="alert"');
  }

  // Signed-out result.ok=false renders Sign in button
  const signInBtn = dom.byId.get('transcript').querySelectorAll('button').find((b) => b.textContent === 'Sign in');
  assert.ok(signInBtn, 'signed-out result.ok=false must offer Sign in action button');

  // 5. Live /timestamps reconciliation updates already-rendered turns
  assert.equal(dom.byId.get('transcript').querySelector('.turn-time'), null);
  dom.win.dispatchMessage({ type: 'state', state: { timestamps: 'on' } });
  assert.ok(dom.byId.get('transcript').querySelector('.turn-time'), 'switching timestamps to on must reconcile existing turns live');
  dom.win.dispatchMessage({ type: 'state', state: { timestamps: 'off' } });
  assert.equal(dom.byId.get('transcript').querySelector('.turn-time'), null, 'switching timestamps to off must remove .turn-time');

  // 6. Combobox ARIA + slash item IDs
  const input = dom.byId.get('input');
  assert.equal(input.getAttribute('role'), 'combobox');
  input.value = '/mo';
  input.dispatch('input');
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'slash-opt-0');
  input.value = '';
  input.dispatch('input');
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  // 7. addNotice announces via rAF-delayed srStatus so repeated notices re-announce
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'addNotice', text: 'Same notice' } });
  assert.equal(dom.byId.get('srStatus').textContent, '', 'announce must clear srStatus synchronously before rAF');
  dom.flushRaf();
  assert.equal(dom.byId.get('srStatus').textContent, 'Same notice');

  // 8. History: conversation-specific aria-labels, inline Delete confirmation, and focus restoration
  dom.byId.get('history').dispatch('click');
  dom.win.dispatchMessage({
    type: 'history',
    entries: [
      { id: 'c1', title: 'Alpha Chat', preview: 'hello', updatedAt: new Date().toISOString(), pinned: false },
      { id: 'c2', title: 'Beta Chat', preview: 'world', updatedAt: new Date().toISOString(), pinned: false },
    ],
  });
  const histDialog = dom.body.querySelector('.history-panel');
  const openAlpha = histDialog.querySelectorAll('.history-load')[0];
  assert.equal(openAlpha.getAttribute('aria-label'), 'Open Alpha Chat');
  const delAlpha = histDialog.querySelectorAll('.history-del')[0];
  assert.equal(delAlpha.getAttribute('aria-label'), 'Delete Alpha Chat');
  dom.posted.length = 0;
  delAlpha.dispatch('click');
  // First click MUST NOT immediately post deleteHistory — must show Confirm delete + Cancel!
  assert.ok(!dom.posted.some((m) => m.type === 'deleteHistory'), 'first Delete click must require confirmation');
  const confirmDel = histDialog.querySelector('.history-confirm');
  assert.ok(confirmDel && confirmDel.textContent === 'Confirm delete');
  confirmDel.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'deleteHistory' && m.id === 'c1'), 'Confirm delete must post deleteHistory');
  assert.equal(dom.doc.activeElement && dom.doc.activeElement.getAttribute('aria-label'), 'Open Beta Chat', 'focus must restore to next row after delete');

  // 9. Delta message appends without clearing existing transcript, and 50-delta replay calls md() ONCE (not 50 times!)
  const beforeTurns = dom.byId.get('transcript').querySelectorAll('.turn').length;
  dom.win.dispatchMessage({
    type: 'delta',
    events: [
      { kind: 'turn_start', prompt: 'Delta appended turn' },
      { kind: 'text_delta', text: 'Delta answer' },
    ],
  });
  assert.equal(dom.byId.get('transcript').querySelectorAll('.turn').length, beforeTurns + 1);
  const textEls = dom.byId.get('transcript').querySelectorAll('.text');
  assert.ok(textEls.some((el) => el.innerHTML.includes('Delta answer')));

  // Verify deferred md() during transcript replay (50 deltas -> 1 md() call, not 50)
  vm.runInNewContext('var __origMd = md; var __mdCalls = 0; md = function (s) { __mdCalls++; return __origMd(s); };', dom.sandbox);
  const fiftyDeltas = [{ kind: 'turn_start', prompt: 'Perf test' }]
    .concat(Array.from({ length: 50 }, (_, i) => ({ kind: 'text_delta', text: `w${i} ` })));
  dom.win.dispatchMessage({ type: 'transcript', entries: fiftyDeltas });
  assert.equal(vm.runInNewContext('__mdCalls', dom.sandbox), 1, '50 text_delta replay must call md() ONCE on flush, not per delta');

  // 10. Closing History <dialog> via native close clears search debounce timer so it never re-opens 120ms later!
  dom.byId.get('history').dispatch('click');
  const searchEl = histDialog.querySelector('.history-search');
  searchEl.value = 'alpha';
  searchEl.dispatch('input');
  histDialog.close(''); // native Escape before 120ms debounce fires
  assert.equal(histDialog.open, false);
});

test('chat.js: native history dialog close cancels search debounce timer without reopening', async () => {
  const dom = loadChatDom();
  dom.byId.get('history').dispatch('click');
  dom.win.dispatchMessage({
    type: 'history',
    entries: [{ id: 'c1', title: 'Alpha', preview: 'hi', updatedAt: new Date().toISOString() }],
  });
  const histDialog = dom.body.querySelector('.history-panel');
  const searchEl = histDialog.querySelector('.history-search');
  searchEl.value = 'alp';
  searchEl.dispatch('input');
  histDialog.close('');
  assert.equal(histDialog.open, false);
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(histDialog.open, false, 'debounced search timer must not reopen closed history dialog');
});

test('HTML contract: getWebviewHtml, getSettingsHtml, and web/public/index.html expose expected IDs, dialogs, headings, and PWA meta', () => {
  const { loadExtensionHarness } = require('./helpers');
  const h = loadExtensionHarness();
  try {
    const fakeWebview = { cspSource: 'vscode-resource:', asWebviewUri: (u) => u.path || String(u) };
    const chatHtml = h.ext._internal.getWebviewHtml(fakeWebview);
    const settingsHtml = h.ext._internal.getSettingsHtml(fakeWebview);
    const webHtml = fs.readFileSync(path.join(ROOT, 'web/public/index.html'), 'utf8');

    for (const id of ['authDot', 'modelSelect', 'modeSelect', 'newChat', 'history', 'settings', 'transcript', 'srStatus', 'cwdLabel', 'statsLabel', 'sessionLabel', 'fileCtx', 'ctxbar', 'ctxbarfill', 'ctxbarlabel', 'queueRow', 'input', 'send', 'stop', 'hint', 'untrustedBanner', 'manageTrustBtn']) {
      assert.ok(chatHtml.includes(`id="${id}"`), `getWebviewHtml missing id="${id}"`);
    }
    assert.ok(chatHtml.includes('<h1 class="title">Grok Build</h1>'));
    assert.ok(chatHtml.includes('role="img"'));
    assert.ok(chatHtml.includes('role="combobox"'));
    assert.ok(chatHtml.includes('viewport-fit=cover'));
    assert.ok(chatHtml.includes('<meta name="color-scheme" content="light dark" />'), 'getWebviewHtml must declare color-scheme meta');
    assert.ok(chatHtml.includes('role="log" aria-label="Conversation"'), '#transcript must have role="log"');
    assert.ok(chatHtml.includes('id="cmdDock" class="cmd-dock" role="group"'), '#cmdDock must use role="group"');
    assert.equal(chatHtml.includes('data-send="/skills"'), false, 'redundant Skills chip must be removed from #cmdDock');
    assert.ok(chatHtml.includes('id="cmdResizeHandle"'), 'command list needs vertical drag resize handle');
    assert.ok(chatHtml.indexOf('id="cmdResizeHandle"') < chatHtml.indexOf('id="cmdToggle"'), '#cmdResizeHandle must be placed at the top of #cmdBlock');
    assert.doesNotMatch(chatHtml, /id="(?:cmdToggle|codeToggle|mcpToggle)"[^>]*aria-label=/, 'drawer toggle buttons must not override live summary counts with aria-label');
    assert.ok(chatHtml.includes('class="mcp-block is-collapsed"'), 'MCP section must start collapsed by default');
    assert.ok(chatHtml.includes('Opening this view does not index.'), 'code search copy must be view-neutral');
    assert.equal(chatHtml.includes('0.8.2-mcp10'), false, 'webview asset cache-buster must not hardcode 0.8.2-mcp10');
    assert.ok(chatHtml.includes('id="cmdToggle"'), 'command list needs a labeled toggle');
    assert.ok(chatHtml.includes('id="cmdTaller"') && chatHtml.includes('id="cmdShorter"'), 'command list needs taller and shorter controls');
    assert.ok(chatHtml.includes('id="slash-menu"'), 'command list lives in the page');
    assert.ok(chatHtml.includes('id="codeToggle"') && chatHtml.includes('id="codeSearch"') && chatHtml.includes('id="codeBody"'));
    assert.ok(chatHtml.includes('class="code-search is-collapsed"'));
    assert.ok(chatHtml.includes('data-send="/plan"') && chatHtml.includes('data-send="/review-team"') && chatHtml.includes('data-send="/boost"'));
    assert.ok(webHtml.includes('<meta name="color-scheme" content="light dark" />'), 'web/public/index.html must declare color-scheme meta');
    assert.ok(webHtml.includes('role="log" aria-label="Conversation"'), 'web #transcript must have role="log"');
    assert.ok(webHtml.includes('id="cmdDock" class="cmd-dock" role="group"'), 'web #cmdDock must use role="group"');
    assert.equal(webHtml.includes('data-send="/skills"'), false, 'web #cmdDock must omit redundant Skills chip');
    assert.ok(webHtml.includes('class="mcp-block is-collapsed"'), 'web MCP section must start collapsed');
    assert.ok(webHtml.includes('id="cmdToggle"') && webHtml.includes('id="cmdTaller"') && webHtml.includes('id="slash-menu"') && webHtml.includes('id="cmdResizeHandle"'));
    assert.ok(webHtml.indexOf('id="cmdResizeHandle"') < webHtml.indexOf('id="cmdToggle"'), 'web #cmdResizeHandle must be placed at the top of #cmdBlock');
    assert.doesNotMatch(webHtml, /id="(?:cmdToggle|codeToggle|mcpToggle)"[^>]*aria-label=/, 'web drawer toggle buttons must not override live summary counts with aria-label');
    assert.ok(webHtml.includes('id="codeToggle"') && webHtml.includes('id="codeSearch"') && webHtml.includes('class="code-search is-collapsed"'));
    assert.ok(webHtml.includes('data-send="/plan"') && webHtml.includes('data-send="/review"') && webHtml.includes('data-send="/boost"'));

    for (const id of ['back', 'tabbtn-general', 'tabbtn-auth', 'tabbtn-history', 'tabbtn-about', 'tab-general', 'tab-auth', 'tab-history', 'tab-about', 'setting-model', 'setting-mode', 'setting-showthinking', 'setting-exepath', 'setting-extraargs', 'setting-includefile', 'setting-ctxwindow', 'setting-compactmodel', 'setting-streampartial', 'setting-effort', 'setting-timestamps', 'setting-save', 'setting-dirty', 'setting-error', 'auth-status', 'auth-signin', 'auth-signout', 'auth-refresh', 'setting-maxhistory', 'history-save-max', 'history-list', 'history-clear', 'history-list-out', 'confirm-clear-dialog', 'cli-version']) {
      assert.ok(settingsHtml.includes(`id="${id}"`), `getSettingsHtml missing id="${id}"`);
    }
    assert.ok(settingsHtml.includes('<h1 class="title">Grok Settings</h1>'));
    assert.ok(settingsHtml.includes('<h2>General</h2>') && !settingsHtml.includes('<h3>'));
    assert.ok(settingsHtml.includes('extra-args.js'));

    for (const id of ['authDot', 'modelSelect', 'modeSelect', 'newChat', 'history', 'alertsBtn', 'signIn', 'settings', 'transcript', 'srStatus', 'cwdLabel', 'statsLabel', 'sessionLabel', 'ctxbar', 'queueRow', 'input', 'send', 'stop', 'hint', 'pairDialog', 'pairTokenInput', 'pairSubmit', 'pairError']) {
      assert.ok(webHtml.includes(`id="${id}"`), `web/public/index.html missing id="${id}"`);
    }
    assert.ok(webHtml.includes('viewport-fit=cover'));
    assert.ok(webHtml.includes('rel="manifest" href="/manifest.json"'));
    assert.ok(webHtml.includes('rel="apple-touch-icon"'));
    assert.ok(webHtml.includes('apple-mobile-web-app-capable'));
    assert.ok(webHtml.includes('closedby="none"'), 'pairDialog must declare closedby="none"');
    assert.ok(webHtml.includes('>🔑</button>'), 'web #signIn icon must be 🔑');
    assert.ok(webHtml.includes('media="(prefers-color-scheme: light)"'), 'index.html must include light-mode theme-color');
    assert.ok(webHtml.includes('media="(prefers-color-scheme: dark)"'), 'index.html must include dark-mode theme-color');
  } finally {
    h.cleanup();
  }
});

test('chat.js & chat.css: signed-out welcome Sign In CTA and coarse-pointer 44px / narrow container CSS guards', () => {
  const dom = loadChatDom();
  dom.posted.length = 0;

  // Initially unknown auth -> welcome CTA hidden
  const cta = dom.byId.get('transcript').querySelector('.welcome-signin');
  assert.ok(cta, 'welcome card must render .welcome-signin container');
  assert.ok(cta.classList.contains('hidden'), 'welcome Sign In CTA must stay hidden until state.auth === signed-out');

  // state.auth = 'signed-out' reveals Sign In CTA with grok login --device-auth hint
  dom.win.dispatchMessage({ type: 'state', state: { auth: 'signed-out' } });
  assert.equal(cta.classList.contains('hidden'), false, 'signed-out state must show welcome Sign In CTA');
  assert.ok(cta.textContent.includes('grok login --device-auth'));

  const signInBtn = dom.byId.get('transcript').querySelector('.welcome-signin-btn');
  assert.ok(signInBtn);
  signInBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'signIn'), 'clicking welcome Sign In CTA must post signIn');

  // state.auth = 'signed-in' hides CTA again
  dom.win.dispatchMessage({ type: 'state', state: { auth: 'signed-in' } });
  assert.equal(cta.classList.contains('hidden'), true, 'signed-in state must hide welcome Sign In CTA');

  // Verify chat.css contains container-type: inline-size on .topbar and >=44px coarse-pointer rules
  const css = fs.readFileSync(path.join(ROOT, 'media/chat.css'), 'utf8');
  assert.match(css, /\.topbar\s*\{[^}]*container-type:\s*inline-size/s);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*44px/);
  assert.match(css, /details\.thinking\s+summary,\s*\.toolresult\s+summary\s*\{[^}]*min-block-size:\s*44px/s);
  assert.match(css, /\.slash-item\s*\{[^}]*min-block-size:\s*44px/s);
  assert.doesNotMatch(css, /\.slash-menu\s*\{[^}]*resize:\s*vertical/s, 'native resize: vertical must be removed to avoid dual handles');
  assert.match(css, /\.slash-menu\s*\{[^}]*min-height:\s*100px/s);
  assert.doesNotMatch(css, /\.slash-menu\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /\.history-row\s+\.history-actions\s+button/);
  assert.match(css, /\.queue-chip/);
  assert.match(css, /\.copy/);
});

test('chat.js: Web mode welcome CTA copies command + refreshes auth without clearing welcome on pre-turn notices, skips focus when pairDialog is open, and guards slash-item blur', async () => {
  // 1. Web mode welcome CTA: Copy sign-in command + Refresh status + pre-turn addNotice preserves .welcome!
  const copied = [];
  const dom = loadChatDom();
  dom.sandbox.navigator.clipboard.writeText = async (txt) => { copied.push(txt); };
  dom.posted.length = 0;

  dom.win.dispatchMessage({
    type: 'state',
    state: { auth: 'signed-out', capabilities: { openFile: false, history: true, settingsPanel: false, fileContext: false } },
  });
  const signInBtn = dom.byId.get('transcript').querySelector('.welcome-signin-btn');
  const refreshBtn = dom.byId.get('transcript').querySelector('.welcome-refresh-btn');
  assert.ok(signInBtn && /Copy sign-in command/i.test(signInBtn.textContent));
  assert.ok(refreshBtn && !refreshBtn.classList.contains('hidden'), 'Web mode must reveal Refresh status button');

  signInBtn.dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(copied, ['grok login --device-auth']);
  assert.ok(dom.byId.get('transcript').querySelector('.welcome'), 'pre-turn notice after copy must NOT clear welcome card');

  refreshBtn.dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'refreshAuth'), 'clicking Refresh status must post refreshAuth');
  assert.ok(dom.byId.get('transcript').querySelector('.welcome'), 'pre-turn notice from Refresh status must NOT clear welcome card');

  // 2. Skip inputEl.focus() on load when #pairDialog is already open
  const domPair = makeMinimalDom([
    'transcript', 'srStatus', 'untrustedBanner', ['manageTrustBtn', 'button'],
    ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', ['fileCtx', 'button'], 'ctxbar', 'ctxbarfill', 'ctxbarlabel',
    ['newChat', 'button'], ['history', 'button'], ['settings', 'button'], 'queueRow',
    ['pairDialog', 'dialog'], ['pairTokenInput', 'input'],
  ]);
  domPair.byId.get('pairDialog').open = true;
  domPair.byId.get('pairTokenInput').focus();
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8'), domPair.sandbox, { filename: 'media/chat.js' });
  assert.equal(domPair.doc.activeElement, domPair.byId.get('pairTokenInput'), 'chat.js must not steal focus from open #pairDialog');

  // 3. Slash menu pointerdown guards against input blur closing menu before click completes
  const input = dom.byId.get('input');
  input.value = '/mo';
  input.dispatch('input');
  const slashMenu = dom.body.querySelector('.slash-menu');
  const firstItem = slashMenu.querySelector('.slash-item');
  assert.ok(firstItem && !slashMenu.classList.contains('hidden'));
  firstItem.dispatch('pointerdown');
  input.dispatch('blur');
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(slashMenu.classList.contains('hidden'), false, 'pointerdown on slash-item must prevent blur timer from closing slash menu before click');
  firstItem.dispatch('click');
  assert.equal(input.value, firstItem.dataset.cmd + ' ');
  assert.equal(slashMenu.classList.contains('hidden'), true);
});

test('chat.js: workbench drawers (Commands/Code/MCP), pinned Enter safety, Taller/Shorter focus preservation, draft-preserving chips, and #nowBar tool clearing', async () => {
  const dom = makeMinimalDom([
    'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', 'queueRow', 'nowBar',
    'workbench', 'cmdDock', 'cmdBlock', 'cmdSummary', 'slash-menu', 'cmdResizeHandle',
    ['cmdToggle', 'button'], ['cmdShorter', 'button'], ['cmdTaller', 'button'],
    'codeBlock', 'codeSummary', 'codeBody', ['codeToggle', 'button'], ['codeRefresh', 'button'], ['codeSearch', 'button'],
    'mcpList', 'mcpSummary', ['mcpEmpty', 'p'], ['mcpToggle', 'button'], ['mcpBtn', 'button'], ['mcpRefresh', 'button'], ['mcpSave', 'button'],
    ['planChip', 'button'], ['usageChip', 'button'], ['skillsChip', 'button'],
  ]);
  // Nest real workbench hierarchy
  const wb = dom.byId.get('workbench');
  const cmdBlock = dom.byId.get('cmdBlock');
  cmdBlock.className = 'cmd-block is-collapsed';
  cmdBlock.classList.add('cmd-block', 'is-collapsed');
  const slashEl = dom.byId.get('slash-menu');
  slashEl.className = 'slash-menu hidden';
  slashEl.classList.add('slash-menu', 'hidden');
  slashEl.setAttribute('hidden', '');
  cmdBlock.append(slashEl, dom.byId.get('cmdResizeHandle'));
  const mcpBlock = dom.doc.createElement('div');
  mcpBlock.className = 'mcp-block is-collapsed';
  mcpBlock.classList.add('mcp-block', 'is-collapsed');
  mcpBlock.append(dom.byId.get('mcpList'), dom.byId.get('mcpEmpty'));
  const codeBlock = dom.byId.get('codeBlock');
  codeBlock.className = 'code-search is-collapsed';
  codeBlock.classList.add('code-search', 'is-collapsed');
  codeBlock.append(dom.byId.get('codeBody'));
  wb.append(dom.byId.get('cmdDock'), cmdBlock, codeBlock, mcpBlock);

  dom.byId.get('planChip').setAttribute('data-send', '/plan');
  dom.byId.get('usageChip').setAttribute('data-send', '/usage');
  dom.byId.get('skillsChip').setAttribute('data-send', '/skills');
  dom.byId.get('cmdToggle').setAttribute('aria-expanded', 'false');
  dom.byId.get('mcpToggle').setAttribute('aria-expanded', 'false');
  dom.byId.get('codeToggle').setAttribute('aria-expanded', 'false');
  dom.byId.get('mcpList').setAttribute('hidden', '');
  dom.byId.get('codeBody').setAttribute('hidden', '');

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8'), dom.sandbox, { filename: 'media/chat.js' });
  const input = dom.byId.get('input');
  const toggle = dom.byId.get('cmdToggle');
  const taller = dom.byId.get('cmdTaller');
  const shorter = dom.byId.get('cmdShorter');
  const menu = dom.byId.get('slash-menu');

  // 1. Open Commands: keeps focus on #cmdToggle, renders <button role="option"> rows, does NOT set aria-activedescendant while not filtering /, and preserves focus when Shorter/Taller disables!
  dom.posted.length = 0;
  toggle.focus();
  toggle.dispatch('click');
  assert.equal(menu.classList.contains('hidden'), false, 'Commands header opens the list');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(dom.doc.activeElement, toggle, 'clicking #cmdToggle must keep focus on #cmdToggle (not steal to #input)');
  assert.equal(input.getAttribute('aria-expanded'), 'false', 'pinned Commands with non-slash input must not set aria-expanded=true on #input');
  assert.equal(input.getAttribute('aria-activedescendant'), undefined, 'pinned Commands with non-slash input must not set aria-activedescendant on #input');
  const renderedOpts = menu.querySelectorAll('.slash-item');
  assert.ok(renderedOpts.length > 0 && renderedOpts[0].tagName === 'BUTTON' && renderedOpts[0].getAttribute('role') === 'option', '.slash-item rows must render as native <button role="option">');
  assert.match(dom.byId.get('cmdSummary').textContent, /commands/);

  // 1b. Exact alias sorting: typing `/m` puts `/model` (alias `/m`) at index 0 ahead of `/mcp`!
  input.value = '/m';
  input.dispatch('input');
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'slash-opt-0');
  const mItems = menu.querySelectorAll('.slash-item');
  assert.equal(mItems[0].dataset.cmd, '/model', 'exact alias /m must rank /model at index 0 ahead of /mcp');
  input.value = '';
  input.dispatch('input');

  // 1c. Top #cmdResizeHandle pointer drag (upward grows height) + ArrowUp/ArrowDown keyboard resize + #cmdSummary sync!
  const handle = dom.byId.get('cmdResizeHandle');
  menu.getBoundingClientRect = () => ({ left: 0, top: 200, right: 300, bottom: 460, width: 300, height: 260 });
  handle.dispatch('pointerdown', { clientY: 300, pointerId: 1 });
  dom.win.dispatch('pointermove', { clientY: 240 }); // drag UP 60px -> grows 260 + 60 = 320px
  assert.equal(menu.style.height, '320px', 'top resize handle upward drag must grow #slash-menu');
  assert.equal(handle.getAttribute('aria-valuenow'), '320');
  assert.match(dom.byId.get('cmdSummary').textContent, /custom/);
  dom.win.dispatch('pointerup');
  handle.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(menu.style.height, '344px', 'ArrowUp on resize handle must grow #slash-menu by 24px');
  handle.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(menu.style.height, '320px', 'ArrowDown on resize handle must shrink #slash-menu by 24px');
  assert.equal(handle.getAttribute('aria-valuenow'), '320');

  taller.focus();
  taller.dispatch('click');
  assert.equal(menu.dataset.size, 'tall', 'Taller grows the open command list');
  assert.equal(taller.disabled, true);
  assert.equal(dom.doc.activeElement, shorter, 'disabling focused Taller must move focus to enabled Shorter');

  shorter.focus();
  shorter.dispatch('click');
  assert.equal(menu.dataset.size, 'fit');
  shorter.focus();
  shorter.dispatch('click');
  assert.equal(menu.dataset.size, 'short');
  assert.equal(shorter.disabled, true);
  assert.equal(dom.doc.activeElement, taller, 'disabling focused Shorter must move focus to enabled Taller');
  assert.equal(menu.style.maxHeight, '', 'the list must not get a tiny inline max-height');

  // 1d. Narrow-pane accordion: opening Code collapses Commands, opening MCP collapses Code, opening Commands collapses MCP!
  dom.win.innerWidth = 360;
  dom.byId.get('codeToggle').dispatch('click');
  assert.equal(dom.byId.get('codeToggle').getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'opening Code on narrow pane must collapse Commands');
  assert.equal(menu.classList.contains('hidden'), true);
  dom.byId.get('mcpToggle').dispatch('click');
  assert.equal(dom.byId.get('mcpToggle').getAttribute('aria-expanded'), 'true');
  assert.equal(dom.byId.get('codeToggle').getAttribute('aria-expanded'), 'false', 'opening MCP on narrow pane must collapse Code');
  toggle.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(dom.byId.get('mcpToggle').getAttribute('aria-expanded'), 'false', 'opening Commands on narrow pane must collapse MCP');

  // 2. Pinned Commands stays open on blur, AND Enter submits normal text & `/search auth` without overwriting with `/plan`!
  input.dispatch('blur');
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(menu.classList.contains('hidden'), false, 'a pinned command list stays open when the composer blurs');

  dom.posted.length = 0;
  input.value = 'fix login bug';
  input.dispatch('keydown', { key: 'Enter', shiftKey: false });
  assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === 'fix login bug'), 'pinned Commands Enter must submit normal text verbatim, never overwrite with /plan');
  assert.equal(menu.classList.contains('hidden'), true, 'submitting closes pinned Commands');

  // Clear sendPending via state update, re-pin Commands, and test `/search auth` + Enter
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  toggle.dispatch('click');
  assert.equal(menu.classList.contains('hidden'), false);
  dom.posted.length = 0;
  input.value = '/search auth';
  input.dispatch('keydown', { key: 'Enter', shiftKey: false });
  assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === '/search auth'), 'pinned Commands Enter must submit /search auth verbatim');
  assert.equal(menu.classList.contains('hidden'), true);

  // 3. Same header opens & closes Commands; fallback /skills chip opens without sending
  toggle.dispatch('click');
  assert.equal(menu.classList.contains('hidden'), false);
  toggle.dispatch('click');
  assert.equal(menu.classList.contains('hidden'), true, 'the same header closes the list');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  dom.posted.length = 0;
  dom.byId.get('skillsChip').dispatch('click');
  assert.equal(menu.classList.contains('hidden'), false, 'Skills opens the command list');
  assert.equal(dom.posted.some((m) => m.type === 'send'), false, 'Skills chip must not send /skills');
  toggle.dispatch('click');

  // 4. Quick-action chips preserve composer drafts!
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  dom.posted.length = 0;
  input.value = 'my draft notes';
  dom.byId.get('usageChip').dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === '/usage'), 'utility chip dispatches directly');
  assert.equal(input.value, 'my draft notes', 'utility chip must NEVER wipe composer draft');

  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  dom.posted.length = 0;
  input.value = 'refactor auth';
  dom.byId.get('planChip').dispatch('click');
  assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === '/plan refactor auth'), 'steering chip must prepend command to existing draft');

  // 5. #nowBar clears currentToolName on tool_end, turn_error, AND applyState({ busy: false })!
  const now = dom.byId.get('nowBar');
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 't1', name: 'Read', args: {} } });
  assert.equal(now.textContent, 'Running · Read');
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_end', id: 't1', name: 'Read', ok: true, result: 'ok' } });
  assert.equal(now.textContent, 'Running', 'tool_end must clear currentToolName from #nowBar');

  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 't2', name: 'Bash', args: {} } });
  assert.equal(now.textContent, 'Running · Bash');
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_error', message: 'boom' } });
  assert.equal(now.textContent, 'Running', 'turn_error must clear currentToolName from #nowBar');

  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 't3', name: 'Grep', args: {} } });
  assert.equal(now.textContent, 'Running · Grep');
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  assert.equal(now.classList.contains('hidden'), true, 'applyState({ busy: false }) must clear currentToolName and hide #nowBar');
  assert.equal(now.textContent, '');
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  assert.equal(now.textContent, 'Running', 'stale tool name must not reappear when next turn starts');
});

test('chat.js v0.8.4: read-only slash runs immediately while busy, sendPending guards steering/skills, zero-arg slash skips trailing space + renders argsHint, keyboard-scrollable code/diff/tool pre, diff expand toggle, and history tooltips', () => {
  const dom = loadChatDom();
  const input = dom.byId.get('input');

  // 1. Read-only /search, /usage, /context-window execute immediately while busy (never queued!)
  dom.byId.get('queueRow').classList.add('hidden');
  dom.win.dispatchMessage({ type: 'state', state: { busy: true } });
  dom.posted.length = 0;
  for (const cmd of ['/search auth token', '/usage', '/context-window']) {
    input.value = cmd;
    dom.byId.get('send').dispatch('click');
    assert.ok(dom.posted.some((m) => m.type === 'send' && m.text === cmd), `${cmd} must execute immediately while busy`);
  }
  assert.equal(dom.byId.get('queueRow').classList.contains('hidden'), true, 'read-only commands must not enter queuedPrompts');

  // 2. Turn-launching steering command (/plan) sets sendPending to prevent double-submit race
  dom.win.dispatchMessage({ type: 'state', state: { busy: false } });
  dom.posted.length = 0;
  input.value = '/plan do thing 1';
  dom.byId.get('send').dispatch('click');
  input.value = 'rapid second follow-up';
  dom.byId.get('send').dispatch('click');
  assert.equal(dom.posted.filter((m) => m.type === 'send').length, 1, 'second click right after /plan must queue instead of double-sending');
  assert.equal(dom.byId.get('queueRow').classList.contains('hidden'), false);
  dom.win.dispatchMessage({ type: 'state', state: { busy: false, conversationEpoch: 2 } });

  // 3. Zero-arg slash commands (/new, /compact, /mcp) omit trailing space on click & Tab; arg-taking (/model) appends space; argsHint renders!
  input.value = '/ne';
  input.dispatch('input');
  const menu = dom.body.querySelector('.slash-menu');
  assert.ok(menu.innerHTML.includes('data-cmd="/new"'));
  input.dispatch('keydown', { key: 'Tab' });
  assert.equal(input.value, '/new', 'zero-arg /new must not append trailing space on Tab');

  input.value = '/com';
  input.dispatch('input');
  const compactItem = menu.querySelector('.slash-item');
  compactItem.dispatch('click');
  assert.equal(input.value, '/compact', 'zero-arg /compact must not append trailing space on click');

  input.value = '/sea';
  input.dispatch('input');
  assert.ok(menu.innerHTML.includes('slash-args') && menu.innerHTML.includes('&lt;question&gt;'), 'argsHint must render in slash menu');
  input.dispatch('keydown', { key: 'Tab' });
  assert.equal(input.value, '/search ', 'arg-taking /search must append trailing space on Tab');

  // 4. Keyboard-scrollable tabindex="0" role="region" on fenced code, .diffbody, .toolresult pre + diff expand button!
  const codeHtml = vm.runInNewContext('md("```js\\nconsole.log(1);\\n```")', dom.sandbox);
  assert.match(codeHtml, /<pre tabindex="0" role="region" aria-label="Code block \(js\)">/);

  const bigContent = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'turn_start', prompt: 'edit big file' } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_start', id: 'edit-big', name: 'Write', args: { file_path: 'big.txt', content: bigContent } } });
  dom.win.dispatchMessage({ type: 'event', event: { kind: 'tool_end', id: 'edit-big', name: 'Write', ok: true, result: 'wrote 30 lines' } });
  const diffBody = dom.byId.get('transcript').querySelector('.diffbody');
  assert.equal(diffBody.getAttribute('tabindex'), '0');
  assert.equal(diffBody.getAttribute('role'), 'region');
  const expandBtn = dom.byId.get('transcript').querySelector('.diff-expand');
  assert.ok(expandBtn && /Show 15 more lines/.test(expandBtn.textContent), 'truncated diff must offer inline expand toggle');
  expandBtn.dispatch('click');
  assert.equal(expandBtn.textContent, 'Show fewer lines');
  assert.ok(diffBody.textContent.includes('line 30'), 'expanding diff must show all lines');
  const toolPre = dom.byId.get('transcript').querySelector('pre');
  assert.equal(toolPre.getAttribute('tabindex'), '0');
  assert.equal(toolPre.getAttribute('role'), 'region');

  // 5. History rows set title tooltips on truncated .history-title and .history-meta
  dom.byId.get('history').dispatch('click');
  dom.win.dispatchMessage({
    type: 'history',
    entries: [{ id: 'h1', title: 'Very long conversation title for tooltip check', preview: 'Detailed preview text', updatedAt: new Date().toISOString() }],
  });
  const histDialog = dom.body.querySelector('.history-panel');
  assert.equal(histDialog.querySelector('.history-title').title, 'Very long conversation title for tooltip check');
  assert.ok(histDialog.querySelector('.history-meta').title.includes('Detailed preview text'));
});

test('settings.js & extension.js v0.8.4: Embeddings fields, Back unsaved-changes confirmation, deferred startup, openExternal & workspaceCwd PATH hardening, and deactivate() awaiting dispose()', async () => {
  // 1. Settings Embeddings fields, Back unsaved confirm, and History title tooltips
  const sDom = makeMinimalDom([
    ['back', 'button'],
    ['tabbtn-general', 'button'], ['tabbtn-auth', 'button'], ['tabbtn-history', 'button'], ['tabbtn-about', 'button'],
    'tab-general', 'tab-auth', 'tab-history', 'tab-about',
    ['setting-model', 'select'], ['setting-mode', 'select'], ['setting-showthinking', 'input'],
    ['setting-exepath', 'input'], ['setting-extraargs', 'input'], ['setting-includefile', 'input'],
    ['setting-ctxwindow', 'input'], ['setting-compactmodel', 'input'], ['setting-streampartial', 'input'],
    ['setting-effort', 'select'], ['setting-timestamps', 'select'], ['setting-maxhistory', 'input'],
    ['setting-emb-source', 'select'], ['setting-emb-kilodb', 'select'], ['setting-emb-autohint', 'select'],
    ['setting-emb-limit', 'input'], ['setting-emb-minscore', 'input'],
    ['setting-save', 'button'], 'setting-dirty', 'setting-error', ['history-save-max', 'button'],
    'auth-status', ['auth-signin', 'button'], ['auth-signout', 'button'], ['auth-refresh', 'button'],
    ['history-list', 'button'], ['history-clear', 'button'], 'history-list-out', 'cli-version',
    ['confirm-clear-dialog', 'dialog'], ['confirm-unsaved-dialog', 'dialog'],
  ]);
  for (const t of ['general', 'auth', 'history', 'about']) {
    const b = sDom.byId.get('tabbtn-' + t);
    b.className = 'tab';
    b.dataset.tab = t;
  }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/extra-args.js'), 'utf8'), sDom.sandbox, { filename: 'media/extra-args.js' });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/settings.js'), 'utf8'), sDom.sandbox, { filename: 'media/settings.js' });

  sDom.win.dispatchMessage({
    type: 'codeStatus',
    databases: [{ dbName: 'proj-db-1', dim: 1024, blocks: 120, compatible: true, ready: true }],
    kiloDb: '',
  });
  sDom.win.dispatchMessage({
    type: 'state',
    state: { embeddings: { source: 'kilo', kiloDb: 'proj-db-1', autoHint: 'always', searchLimit: 12, searchMinScore: 0.4 } },
  });
  assert.equal(sDom.byId.get('setting-emb-source').value, 'kilo');
  assert.equal(sDom.byId.get('setting-emb-kilodb').value, 'proj-db-1');
  assert.equal(sDom.byId.get('setting-emb-autohint').value, 'always');
  assert.equal(sDom.byId.get('setting-emb-limit').value, '12');

  // Marking form dirty -> clicking Back opens #confirm-unsaved-dialog instead of closing immediately
  sDom.posted.length = 0;
  sDom.byId.get('setting-emb-source').value = 'local';
  sDom.byId.get('setting-emb-source').dispatch('change');
  sDom.byId.get('back').dispatch('click');
  const unsavedDlg = sDom.byId.get('confirm-unsaved-dialog');
  assert.equal(unsavedDlg.open, true, 'Back while dirty must open confirm-unsaved-dialog');
  assert.equal(sDom.posted.some((m) => m.type === 'closeSettingsPanel'), false);
  unsavedDlg.close('cancel');
  assert.equal(sDom.posted.some((m) => m.type === 'closeSettingsPanel'), false);
  sDom.byId.get('back').dispatch('click');
  unsavedDlg.close('discard');
  assert.equal(sDom.posted.some((m) => m.type === 'closeSettingsPanel'), true);

  // Settings History sets title tooltips on truncated .entry-meta
  sDom.win.dispatchMessage({
    type: 'history',
    entries: [{ id: 's1', title: 'Settings Hist', preview: 'Truncated preview tooltip', updatedAt: new Date().toISOString() }],
  });
  assert.ok(sDom.byId.get('history-list-out').querySelector('.entry-meta').title.includes('Truncated preview tooltip'));

  // 2. settings.css raises --target-size to 28px
  const settingsCss = fs.readFileSync(path.join(ROOT, 'media/settings.css'), 'utf8');
  assert.match(settingsCss, /--target-size:\s*28px/);

  // 3. lib/cli.js isSafeExternalUrl & resolveBinary excluding workspaceCwd
  const cli = require(path.join(ROOT, 'lib/cli.js'));
  assert.equal(cli.isSafeExternalUrl('https://x.ai/docs'), true);
  assert.equal(cli.isSafeExternalUrl('http://127.0.0.1:8311/healthz'), true);
  assert.equal(cli.isSafeExternalUrl('http://evil.example/phish'), false);
  assert.equal(cli.isSafeExternalUrl('https://user:pass@x.ai'), false);
  assert.equal(cli.isSafeExternalUrl('https://x.ai/\nfoo'), false);

  const os = require('node:os');
  const fakeWs = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-ws-path-'));
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-empty-home-'));
  try {
    fs.writeFileSync(path.join(fakeWs, 'grok'), '#!/bin/sh\n');
    assert.equal(
      cli.resolveBinary('', emptyHome, { PATH: fakeWs }, 'linux', fakeWs),
      'grok',
      'resolveBinary must exclude workspaceCwd from PATH search'
    );
  } finally {
    fs.rmSync(fakeWs, { recursive: true, force: true });
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }

  // 4. extension.js defers refreshCliInfo off activate() until first view open, and deactivate() awaits semantic.dispose()!
  const { loadExtensionHarness } = require('./helpers');
  let disposeResolved = false;
  let releaseDispose = null;
  let customDescribe = async () => ({ ok: true, proxyUp: false, ready: false, summary: 'Down' });
  const openedExternal = [];
  const h = loadExtensionHarness({
    isTrusted: true,
    semantic: {
      describeTarget: (...args) => customDescribe(...args),
      isIndexing: () => false,
      dispose: () => new Promise((r) => {
        releaseDispose = () => { disposeResolved = true; r(); };
      }),
    },
  });
  h.vscodeStub.env.openExternal = async (u) => { openedExternal.push(String(u)); return true; };
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(h.spawned.some((s) => s.args[0] === 'models'), false, 'activate() must defer refreshCliInfo() off onStartupFinished');
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    assert.equal(h.spawned.some((s) => s.args[0] === 'models'), true, 'opening chat view must trigger deferred refreshCliInfo()');

    // openExternal blocks http non-loopback and userinfo URLs
    await view.send({ type: 'openExternal', href: 'http://evil.example/a' });
    await view.send({ type: 'openExternal', href: 'https://user:pass@x.ai/' });
    await view.send({ type: 'openExternal', href: 'https://x.ai/cli' });
    assert.equal(openedExternal.length, 1);

    // openFile resolves workspace-wide Kilo DB relative path via codeIndex.root with line selection!
    const parentRoot = path.dirname(h.tmpDir);
    const subFolderName = path.basename(h.tmpDir);
    const targetFile = path.join(h.tmpDir, 'sample.js');
    fs.writeFileSync(targetFile, 'line1\nline2\nline3\n');
    const openedDocs = [];
    h.vscodeStub.Range = function Range(sl, sc, el, ec) { this.sl = sl; this.sc = sc; this.el = el; this.ec = ec; };
    h.vscodeStub.window.showTextDocument = async (uri, opts) => {
      openedDocs.push({ fsPath: uri.fsPath, selection: opts && opts.selection });
    };
    customDescribe = async () => ({
      ok: true, proxyUp: true, ready: true, source: 'kilo', scope: 'workspace', root: parentRoot, summary: 'Shared Kilo',
    });
    await view.send({ type: 'codeStatus', fresh: true });
    await view.send({ type: 'openFile', path: `${subFolderName}/sample.js`, line: 3 });
    assert.equal(openedDocs.length, 1);
    assert.equal(fs.realpathSync(openedDocs[0].fsPath), fs.realpathSync(targetFile));
    assert.equal(openedDocs[0].selection.sl, 2);

    // deactivate() awaits semantic.dispose() Promise!
    const deactP = h.ext.deactivate();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(disposeResolved, false, 'deactivate() must wait while semantic.dispose() is pending');
    releaseDispose();
    await deactP;
    assert.equal(disposeResolved, true);
  } finally {
    if (releaseDispose && !disposeResolved) releaseDispose();
    h.cleanup();
  }
});
