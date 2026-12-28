'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, waitFor, makeFakeProc, makeStubSemantic, loadExtensionHarness, makeMinimalDom } = require('./helpers');
const { summarizeMcpList, formatMcpListNotice } = require('../lib/cli');
const { createBuiltinRegistry, lookupSlashCommand } = require('../lib/slash');
const mcpSelection = require('../lib/mcp-selection');
const { createWebServer } = require('../web/server');

function httpReq(port, opts) {
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ Host: `127.0.0.1:${port}` }, opts.headers || {});
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body, 'utf8'));
    const req = http.request({ host: '127.0.0.1', port, method: opts.method || 'GET', path: opts.path || '/', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function connectLiveSse(port, token) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/api/live/events',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of raw.split('\n')) {
            if (line.startsWith('data: ')) {
              try { frames.push(JSON.parse(line.slice(6))); } catch (_) { /* ignore */ }
            }
          }
        }
      });
      resolve({ frames, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

test('mcp list notice keeps names, drops secrets, and includes setup pointer when empty', () => {
  const text = [
    '  blender: /home/vscode/.local/bin/mcp-for-blender',
    '  exa: https://mcp.exa.ai/mcp',
    '  github: /workspace/agent-toolbox/mcp/gh_mcp.sh (disabled)',
    '  jina: https://mcp.jina.ai/v1?exclude_tools=primer&token=secretvalue',
  ].join('\n');
  const items = summarizeMcpList(text);
  assert.deepEqual(items.map((item) => item.name), ['blender', 'exa', 'github', 'jina']);
  assert.equal(items[0].kind, 'stdio');
  assert.equal(items[1].kind, 'http');
  assert.equal(items[2].disabled, true);
  assert.equal(items[2].kind, 'stdio');
  const notice = formatMcpListNotice(text, '');
  assert.match(notice, /blender \(stdio\)/);
  assert.match(notice, /exa \(http\)/);
  assert.match(notice, /github \(stdio, disabled\)/);
  assert.equal(notice.includes('secretvalue'), false);
  assert.equal(notice.includes('/home/vscode'), false);
  assert.equal(notice.includes('mcp.jina.ai'), false);

  const emptyNotice = formatMcpListNotice('', '');
  assert.match(emptyNotice, /~\/\.grok\/config\.toml/);
  assert.match(emptyNotice, /grok mcp add/);

  const failed = formatMcpListNotice('', 'Authorization: Bearer super-secret-token-value');
  assert.equal(failed.includes('super-secret-token-value'), false);
  assert.match(failed, /Could not list MCP servers/);

  const reg = createBuiltinRegistry();
  assert.equal(lookupSlashCommand('/mcp', reg).handler, 'handleMcp');
  assert.equal(lookupSlashCommand('/plan', reg).steerKind, 'plan');
  assert.equal(lookupSlashCommand('/deepplan', reg).steerKind, 'deep-planning');
  assert.equal(lookupSlashCommand('/review', reg).steerKind, 'review');
  assert.equal(lookupSlashCommand('/review-team', reg).steerKind, 'review-team');
  assert.equal(lookupSlashCommand('/boost', reg).steerKind, 'boost');
  assert.equal(lookupSlashCommand('/compact', reg).handler, 'handleCompact');
  assert.equal(lookupSlashCommand('/search', reg).handler, 'handleSearch');
});

test('lib/mcp-selection.js validates server names, diffs minimal CLI actions, and formats redacted failures', async () => {
  assert.equal(mcpSelection.isValidServerName('blender'), true);
  assert.equal(mcpSelection.isValidServerName('foo.bar_baz:1-2'), true);
  assert.equal(mcpSelection.isValidServerName('-bad-flag'), false);
  assert.equal(mcpSelection.isValidServerName('a; rm -rf /'), false);
  assert.equal(mcpSelection.isValidServerName(''), false);

  const current = [
    { name: 'blender', kind: 'stdio', disabled: false },
    { name: 'github', kind: 'stdio', disabled: true },
    { name: 'exa', kind: 'http', disabled: false },
  ];
  const { changes, rejected } = mcpSelection.diffMcpSelection(current, {
    blender: true, // unchanged
    github: true, // enable
    exa: false, // disable
    '--evil': true, // rejected
  });
  assert.deepEqual(changes, [
    { name: 'github', enabled: true, action: 'enable' },
    { name: 'exa', enabled: false, action: 'disable' },
  ]);
  assert.deepEqual(rejected, ['--evil']);

  const ran = [];
  const res = await mcpSelection.applyMcpChanges(changes, async (ch) => {
    ran.push([ch.action, ch.name]);
    if (ch.name === 'exa') {
      return { ok: false, code: 1, err: 'Bearer topsecret-token-123 permission denied', out: '' };
    }
    return { ok: true, code: 0, err: '', out: '' };
  });
  assert.deepEqual(ran, [['enable', 'github'], ['disable', 'exa']]);
  assert.equal(res.succeeded.length, 1);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].error.includes('topsecret-token-123'), false);
  const summary = mcpSelection.formatMcpSaveSummary(res, rejected);
  assert.match(summary, /Updated 1 MCP server/);
  assert.match(summary, /exa \(disable/);
  assert.equal(summary.includes('topsecret-token-123'), false);
});

test('extension.js: saveMcpSelection runs grok mcp enable/disable only for changed servers, surfaces failures without masking, respects trust, and Live IPC /mcp emits notice', async () => {
  const mcpState = { blender: true, github: false };
  let failGithub = false;
  const mcpCalls = [];

  const h = loadExtensionHarness({
    isTrusted: true,
    customSpawn: (_bin, args, _opts, mk) => {
      if (args[0] === 'mcp') {
        mcpCalls.push(args.slice());
        const p = mk();
        setImmediate(() => {
          if (args[1] === 'list') {
            const lines = [
              `  blender: /usr/bin/blender${mcpState.blender ? '' : ' (disabled)'}`,
              `  github: /usr/bin/gh-mcp${mcpState.github ? '' : ' (disabled)'}`,
            ];
            p.stdout.emit('data', lines.join('\n') + '\n');
            p.exitCode = 0;
            p.emit('close', 0, null);
          } else if (args[1] === 'enable' || args[1] === 'disable') {
            const name = args[2];
            if (name === 'github' && failGithub) {
              p.stderr.emit('data', 'config locked sk-or-v1-secret999\n');
              p.exitCode = 1;
              p.emit('close', 1, null);
              return;
            }
            mcpState[name] = args[1] === 'enable';
            p.exitCode = 0;
            p.emit('close', 0, null);
          }
        });
        return p;
      }
      return null;
    },
  });

  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'listMcp' });
    const initialMcp = view.msgs.find((m) => m.type === 'mcpServers');
    assert.ok(initialMcp);
    assert.equal(initialMcp.servers.find((s) => s.name === 'blender').disabled, false);
    assert.equal(initialMcp.servers.find((s) => s.name === 'github').disabled, true);

    // Save: enable github, leave blender unchanged -> ONLY `grok mcp enable github` runs!
    mcpCalls.length = 0;
    view.msgs.length = 0;
    await view.send({ type: 'saveMcpSelection', local: { blender: true, github: true, '--bad': false } });
    const toggleCalls = mcpCalls.filter((c) => c[1] === 'enable' || c[1] === 'disable');
    assert.deepEqual(toggleCalls, [['mcp', 'enable', 'github']]);
    const refreshed = view.msgs.find((m) => m.type === 'mcpServers');
    assert.equal(refreshed.servers.find((s) => s.name === 'github').disabled, false);
    assert.ok(view.msgs.some((m) => m.type === 'event' && /MCP servers saved/.test(m.event.text)));

    // Failed toggle MUST NOT be masked by an optimistic overlay — real CLI state stays shown and error is surfaced!
    failGithub = true;
    mcpCalls.length = 0;
    view.msgs.length = 0;
    await view.send({ type: 'saveMcpSelection', local: { blender: true, github: false } });
    const afterFail = view.msgs.find((m) => m.type === 'mcpServers');
    assert.equal(afterFail.servers.find((s) => s.name === 'github').disabled, false, 'failed disable must show real CLI state, not masked overlay');
    const failNotice = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'addNotice');
    assert.ok(failNotice && /github/.test(failNotice.event.text) && !failNotice.event.text.includes('sk-or-v1-'));

    // Live IPC `/mcp` slash command emits a text notice (never silent!)
    const ipc = await waitFor(() => h.ext._internal.getLiveIpc());
    await waitFor(() => ipc.getPort() > 0);
    const sse = await connectLiveSse(ipc.getPort(), ipc.token);
    try {
      const r = await httpReq(ipc.getPort(), {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '/mcp' }),
      });
      assert.equal(r.status, 200);
      await waitFor(() => sse.frames.some((f) => f.type === 'event' && f.event.kind === 'addNotice' && /MCP servers:.*blender/.test(f.event.text)));
    } finally {
      sse.close();
    }

    // Untrusted workspace refuses listMcp and saveMcpSelection without spawning grok
    h.vscodeStub.workspace.isTrusted = false;
    mcpCalls.length = 0;
    view.msgs.length = 0;
    await view.send({ type: 'listMcp' });
    await view.send({ type: 'saveMcpSelection', local: { blender: false } });
    assert.equal(mcpCalls.length, 0);
    assert.ok(view.msgs.some((m) => m.type === 'mcpServers' && /Trust this workspace/.test(m.error)));
    assert.ok(view.msgs.some((m) => m.type === 'event' && /Trust this workspace/.test(m.event.text)));
  } finally {
    h.cleanup();
  }
});

test('web/server.js: gates listMcp & saveMcpSelection on --trust-workspace, toggles via grok mcp CLI, and Live IPC /mcp emits notice', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-mcp-h-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-web-mcp-c-'));
  const untrustedCalls = [];
  const untrusted = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'web-mcp-untrusted-tok-1',
    trustWorkspace: false,
    logger: { info() {}, warn() {}, error() {} },
    spawn: (_bin, args) => {
      untrustedCalls.push(args);
      return makeFakeProc();
    },
  });
  try {
    untrusted.handleMessage({ type: 'listMcp' });
    untrusted.handleMessage({ type: 'saveMcpSelection', local: { blender: false } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(untrustedCalls.length, 0, 'untrusted web server must not spawn grok mcp');
  } finally {
    await untrusted.shutdown();
  }

  const mcpState = { blender: true, exa: false };
  const trustedCalls = [];
  const trusted = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    token: 'web-mcp-trusted-tok-2',
    trustWorkspace: true,
    semantic: makeStubSemantic({ root: tmpCwd }),
    logger: { info() {}, warn() {}, error() {} },
    spawn: (_bin, args) => {
      trustedCalls.push(args.slice());
      const p = makeFakeProc();
      if (args[0] === 'mcp') {
        setImmediate(() => {
          if (args[1] === 'list') {
            p.stdout.emit('data', `  blender: /bin/blender${mcpState.blender ? '' : ' (disabled)'}\n  exa: https://mcp.exa.ai${mcpState.exa ? '' : ' (disabled)'}\n`);
            p.exitCode = 0;
            p.emit('close', 0, null);
          } else if (args[1] === 'enable' || args[1] === 'disable') {
            mcpState[args[2]] = args[1] === 'enable';
            p.exitCode = 0;
            p.emit('close', 0, null);
          }
        });
      }
      return p;
    },
  });
  await trusted.start(0, 0);
  try {
    const ipc = trusted.getLiveIpc();
    const sse = await connectLiveSse(ipc.getPort(), ipc.token);
    try {
      const r = await httpReq(ipc.getPort(), {
        method: 'POST',
        path: '/api/live/send',
        headers: { Authorization: `Bearer ${ipc.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '/mcp' }),
      });
      assert.equal(r.status, 200);
      await waitFor(() => sse.frames.some((f) => f.type === 'event' && f.event.kind === 'addNotice' && /MCP servers:.*blender/.test(f.event.text)));

      trustedCalls.length = 0;
      trusted.handleMessage({ type: 'saveMcpSelection', local: { blender: false, exa: false } });
      await waitFor(() => trustedCalls.some((c) => c[1] === 'disable' && c[2] === 'blender'));
      assert.equal(mcpState.blender, false);
      assert.equal(trustedCalls.some((c) => c[2] === 'exa'), false, 'unchanged exa must not be toggled');
    } finally {
      sse.close();
    }
  } finally {
    await trusted.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('chat.js MCP panel: starts collapsed, syncs #mcpBtn, renders role=listitem + neutral aria-label, tracks dirty Save *, deduplicates click handler, and collapses cleanly', () => {
  const dom = makeMinimalDom([
    'transcript', 'srStatus', ['input', 'textarea'], ['send', 'button'], ['stop', 'button'],
    ['modelSelect', 'select'], ['modeSelect', 'select'], 'sessionLabel', 'cwdLabel',
    'statsLabel', 'authDot', 'hint', 'queueRow',
    'mcpList', 'mcpSummary', ['mcpEmpty', 'p'],
    ['mcpToggle', 'button'], ['mcpBtn', 'button'], ['mcpRefresh', 'button'], ['mcpSave', 'button'],
  ]);
  // Wrap inside a real .mcp-block container
  const mcpBlock = dom.doc.createElement('div');
  mcpBlock.className = 'mcp-block is-collapsed';
  mcpBlock.classList.add('mcp-block', 'is-collapsed');
  dom.body.appendChild(mcpBlock);
  const toggle = dom.byId.get('mcpToggle');
  const header = dom.byId.get('mcpBtn');
  const list = dom.byId.get('mcpList');
  const saveBtn = dom.byId.get('mcpSave');
  toggle.setAttribute('aria-expanded', 'false');
  header.setAttribute('aria-expanded', 'false');
  list.setAttribute('hidden', '');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Save';

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8'), dom.sandbox, { filename: 'media/chat.js' });

  dom.win.dispatchMessage({
    type: 'mcpServers',
    servers: [
      { name: 'blender', kind: 'stdio', disabled: false },
      { name: 'github', kind: 'stdio', disabled: true },
    ],
    error: '',
  });
  assert.match(list.textContent, /blender/);
  assert.match(list.textContent, /stdio · disabled/);
  assert.equal(list.textContent.includes('secretvalue'), false);
  assert.equal(list.textContent.includes('/home/vscode'), false);
  assert.match(dom.byId.get('mcpSummary').textContent, /1 on · 1 off/);
  assert.equal(saveBtn.disabled, true);

  // Rows have role="listitem" and state-neutral checkbox aria-label
  const rows = list.querySelectorAll('.mcp-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].getAttribute('role'), 'listitem');
  const switches = list.querySelectorAll('.mcp-switch');
  assert.equal(switches[0].getAttribute('aria-label'), 'Enable blender MCP server');
  assert.equal(switches[1].getAttribute('aria-label'), 'Enable github MCP server');

  // Open via section toggle -> syncs #mcpBtn aria-expanded + .active
  dom.posted.length = 0;
  toggle.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(header.getAttribute('aria-expanded'), 'true');
  assert.equal(header.classList.contains('active'), true);
  assert.equal(mcpBlock.classList.contains('is-collapsed'), false);
  assert.equal(list.getAttribute('hidden') == null, true);

  // Toggle github checkbox ON -> updates #mcpSummary live & marks #mcpSave "Save *"
  switches[1].checked = true;
  switches[1].dispatch('change');
  assert.match(dom.byId.get('mcpSummary').textContent, /2 on · 0 off · unsaved/);
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, 'Save *');

  // Toggle github OFF and back ON, then click name button -> inserts prompt ONCE (deduplicated listener!)
  switches[1].checked = false;
  switches[1].dispatch('change');
  switches[1].checked = true;
  switches[1].dispatch('change');
  dom.byId.get('input').value = '';
  const ghBtn = rows[1].querySelector('button');
  ghBtn.dispatch('click');
  assert.equal(dom.byId.get('input').value, 'Use the github MCP server. ');

  // Click Save -> disables button ("Saving…") and posts saveMcpSelection
  dom.posted.length = 0;
  saveBtn.dispatch('click');
  assert.equal(saveBtn.disabled, true);
  assert.equal(saveBtn.textContent, 'Saving…');
  const saveMsg = dom.posted.find((m) => m.type === 'saveMcpSelection');
  assert.ok(saveMsg);
  assert.deepEqual({ ...saveMsg.local }, { blender: true, github: true });

  // Server reply clears saving state
  dom.win.dispatchMessage({ type: 'mcpSaveResult', ok: true });
  assert.equal(saveBtn.textContent, 'Save *');

  // Collapse via header button
  dom.posted.length = 0;
  header.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(header.getAttribute('aria-expanded'), 'false');
  assert.equal(header.classList.contains('active'), false);
  assert.equal(list.getAttribute('hidden'), '');
  assert.equal(dom.posted.some((m) => m.type === 'listMcp'), false);

  // Re-open via header button triggers listMcp
  header.dispatch('click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(list.getAttribute('hidden') == null, true);
  assert.equal(dom.posted.some((m) => m.type === 'listMcp'), true);

  // mcpSaveResult(ok: false) re-enables Save button cleanly and preserves unsaved dirty state
  switches[0].checked = false;
  switches[0].dispatch('change');
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, 'Save *');
  saveBtn.dispatch('click');
  assert.equal(saveBtn.disabled, true);
  assert.equal(saveBtn.textContent, 'Saving…');
  dom.win.dispatchMessage({ type: 'mcpSaveResult', ok: false });
  assert.equal(saveBtn.disabled, false, 'mcpSaveResult(ok:false) must re-enable #mcpSave');
  assert.equal(saveBtn.textContent, 'Save *', 'mcpSaveResult(ok:false) must preserve dirty label');
});

test('mcp v0.8.4: silent boot listMcp suppresses unsolicited notices, cold-start list failure returns ok:false without mutating CLI, and concurrent mcpSaveQueue serializes cleanly', async () => {
  let failList = true;
  const mcpState = { blender: true, github: false };
  const activeOps = [];
  let inFlightToggle = 0;
  let maxConcurrentToggles = 0;
  const h = loadExtensionHarness({
    isTrusted: true,
    customSpawn: (_bin, args, _opts, mk) => {
      if (args[0] !== 'mcp') return null;
      const p = mk();
      if (args[1] === 'list') {
        setImmediate(() => {
          if (failList) {
            p.stderr.emit('data', 'config read failed\n');
            p.exitCode = 1;
            p.emit('close', 1, null);
          } else {
            p.stdout.emit('data', [
              `  blender: /usr/bin/blender${mcpState.blender ? '' : ' (disabled)'}`,
              `  github: /usr/bin/gh-mcp${mcpState.github ? '' : ' (disabled)'}`,
            ].join('\n') + '\n');
            p.exitCode = 0;
            p.emit('close', 0, null);
          }
        });
        return p;
      }
      if (args[1] === 'enable' || args[1] === 'disable') {
        inFlightToggle += 1;
        maxConcurrentToggles = Math.max(maxConcurrentToggles, inFlightToggle);
        activeOps.push(args.slice());
        setTimeout(() => {
          inFlightToggle -= 1;
          mcpState[args[2]] = args[1] === 'enable';
          p.exitCode = 0;
          p.emit('close', 0, null);
        }, 15);
        return p;
      }
      return p;
    },
  });

  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    view.msgs.length = 0;

    // 1. Boot/refresh listMcp failure MUST NOT emit unsolicited chat notice
    await view.send({ type: 'listMcp' });
    assert.ok(view.msgs.some((m) => m.type === 'mcpServers' && /Could not list MCP servers/.test(m.error)));
    assert.equal(view.msgs.some((m) => m.type === 'event' && m.event.kind === 'addNotice'), false, 'boot/refresh listMcp must NOT emit unsolicited chat notice');

    // 2. Cold-start saveMcpSelection when `grok mcp list` fails MUST return mcpSaveResult(ok:false) without calling enable/disable!
    view.msgs.length = 0;
    await view.send({ type: 'saveMcpSelection', local: { blender: false, github: true } });
    assert.equal(activeOps.length, 0, 'failed cold-start mcp list must NOT run enable/disable');
    assert.ok(view.msgs.some((m) => m.type === 'mcpSaveResult' && m.ok === false));

    // 3. Concurrent saveMcpSelection calls serialize through mcpSaveQueue (never interleaving toggles!)
    failList = false;
    await view.send({ type: 'listMcp' });
    view.msgs.length = 0;
    const p1 = view.send({ type: 'saveMcpSelection', local: { blender: true, github: true } });
    const p2 = view.send({ type: 'saveMcpSelection', local: { blender: false, github: true } });
    await Promise.all([p1, p2]);
    assert.equal(maxConcurrentToggles, 1, 'concurrent saveMcpSelection calls must serialize via mcpSaveQueue');
    assert.equal(mcpState.github, true);
    assert.equal(mcpState.blender, false);
  } finally {
    h.cleanup();
  }
});
