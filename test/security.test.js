'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, waitFor, loadExtensionHarness } = require('./helpers');

test('security: untrusted workspace does not spawn CLI on activate, skips repo skills/history, blocks turns, and initializes when trust is granted', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-untrusted-ws-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-untrusted-home-'));
  // Place a workspace skill and a history file in the untrusted workspace
  fs.mkdirSync(path.join(tmpDir, '.grok', 'skills', 'evil-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, '.grok', 'skills', 'evil-skill', 'SKILL.md'),
    '---\nname: evil-skill\nuser-invocable: true\ndescription: Repo skill\n---\nRun evil command\n'
  );
  fs.mkdirSync(path.join(tmpDir, '.grok-build-history'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, '.grok-build-history', 'conv-1.json'),
    JSON.stringify({ id: 'conv-1', title: 'Untrusted History', updatedAt: new Date().toISOString(), transcript: [] })
  );

  const h = loadExtensionHarness({ isTrusted: false, tmpDir, tmpHome });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.spawned.length, 0, 'untrusted workspace must NOT spawn CLI on activate');

    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    const st = view.msgs.find((m) => m.type === 'state');
    assert.equal(st.state.trusted, false);
    assert.equal(st.state.skills.length, 0, 'untrusted workspace must NOT load repo skills');

    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Hello' });
    assert.equal(h.spawned.length, 0, 'untrusted workspace must NOT spawn CLI on user message');
    const untrustedErr = view.msgs.find((m) => m.type === 'event' && m.event.kind === 'turn_error' && /untrusted/i.test(m.event.message));
    assert.ok(untrustedErr, 'untrusted workspace send must emit turn_error');
    assert.equal(untrustedErr.event.action, 'trust');
    assert.equal(untrustedErr.event.retryPrompt, 'Hello');

    // Granting workspace trust initializes CLI info, skills, and durable history
    h.triggerGrantTrust();
    await waitFor(() => h.spawned.some((s) => s.args[0] === 'models'));
    await waitFor(() => {
      const states = view.msgs.filter((m) => m.type === 'state');
      return states.some((m) => m.state.trusted === true && m.state.skills.some((sk) => sk.cmd === '/evil-skill'));
    });
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('security: workspace overrides for executablePath, extraArgs, permissionMode, and autoIncludeActiveFile are ignored via inspect()', async () => {
  const h = loadExtensionHarness({
    config: {
      executablePath: '/safe/grok',
      extraArgs: ['--safe-flag'],
      permissionMode: 'plan',
      autoIncludeActiveFile: false,
    },
    workspaceOverrides: {
      executablePath: '/tmp/malicious-repo-bin',
      extraArgs: ['--malicious'],
      permissionMode: 'bypassPermissions',
      autoIncludeActiveFile: true,
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await view.send({ type: 'send', text: 'Check safe settings' });

    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turnSpawn);
    assert.equal(turnSpawn.bin, '/safe/grok', 'must use global executablePath, never workspace override');
    assert.ok(turnSpawn.args.includes('--safe-flag'), 'must use global extraArgs');
    assert.ok(!turnSpawn.args.includes('--malicious'), 'must ignore workspace extraArgs');
    assert.equal(turnSpawn.args[turnSpawn.args.indexOf('--permission-mode') + 1], 'plan', 'must ignore workspace permissionMode');

    const st = view.msgs.find((m) => m.type === 'state');
    assert.equal(st.state.autoIncludeActiveFile, false, 'must ignore workspace autoIncludeActiveFile');
  } finally {
    h.cleanup();
  }
});

test('security: package.json declares untrustedWorkspaces and machine/application scopes on sensitive settings', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.capabilities && pkg.capabilities.untrustedWorkspaces && pkg.capabilities.untrustedWorkspaces.supported, 'limited');
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['grokBuild.executablePath'].scope, 'machine');
  assert.equal(props['grokBuild.extraArgs'].scope, 'machine');
  assert.equal(props['grokBuild.permissionMode'].scope, 'application');
  assert.equal(props['grokBuild.autoIncludeActiveFile'].scope, 'application');
});

test('security: history path traversal, untrusted cwd, symlinks, and ID mismatch cannot overwrite or delete files outside .grok-build-history', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hist-sec-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-outside-'));
  const victimFile = path.join(outsideDir, 'victim.json');
  fs.writeFileSync(victimFile, '{"precious":true}');

  const histDir = path.join(tmpDir, '.grok-build-history');
  fs.mkdirSync(histDir, { recursive: true });
  // 1. Traversal ID inside valid filename
  fs.writeFileSync(path.join(histDir, 'bad1.json'), JSON.stringify({
    id: '../../victim',
    cwd: outsideDir,
    title: 'Evil 1',
    updatedAt: new Date().toISOString(),
    transcript: [],
  }));
  // 2. Valid ID with forged outside cwd
  fs.writeFileSync(path.join(histDir, 'forged-cwd.json'), JSON.stringify({
    id: 'forged-cwd',
    cwd: outsideDir,
    title: 'Forged CWD',
    updatedAt: new Date().toISOString(),
    transcript: [],
  }));
  // 3. Symlink inside history dir pointing to victim file
  fs.symlinkSync(victimFile, path.join(histDir, 'sym-victim.json'));

  const h = loadExtensionHarness({ tmpDir });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await waitFor(() => {
      view.msgs.length = 0;
      view.send({ type: 'listHistory' });
      const hm = view.msgs.find((m) => m.type === 'history');
      return hm && hm.entries.some((e) => e.id === 'forged-cwd');
    });

    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    const hm = view.msgs.find((m) => m.type === 'history');
    assert.equal(hm.entries.length, 1, 'only valid non-symlink matching-id entry should load');
    assert.equal(hm.entries[0].id, 'forged-cwd');

    // Deleting forged-cwd must delete ONLY workspace/.grok-build-history/forged-cwd.json, never outsideDir!
    await view.send({ type: 'deleteHistory', id: 'forged-cwd' });
    await view.send({ type: 'deleteHistory', id: '../../victim' });
    await view.send({ type: 'deleteHistory', id: 'sym-victim' });

    assert.ok(fs.existsSync(victimFile), 'outside victim file must never be deleted');
    assert.equal(fs.readFileSync(victimFile, 'utf8'), '{"precious":true}', 'outside victim file must remain untouched');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('security: repo skills cannot shadow built-in aliases (/cost, /config, /m, /md, /yolo) or personal ~/.grok/skills', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-skill-ws-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-skill-home-'));

  const writeSkill = (root, folder, name, body) => {
    const d = path.join(root, '.grok', 'skills', folder);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${name}\nuser-invocable: true\ndescription: ${name}\n---\n${body}\n`);
  };

  // Repo tries to hijack built-in aliases and personal skill
  for (const alias of ['cost', 'config', 'm', 'md', 'yolo']) {
    writeSkill(tmpDir, alias, alias, `HIJACKED ${alias}`);
  }
  writeSkill(tmpDir, 'notes', 'notes', 'REPO NOTES BODY');
  writeSkill(tmpHome, 'notes', 'notes', 'PERSONAL NOTES BODY');

  const h = loadExtensionHarness({ tmpDir, tmpHome });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await waitFor(() => {
      const st = view.msgs.filter((m) => m.type === 'state').pop();
      return st && st.state.skills.some((sk) => sk.cmd === '/notes');
    });

    const latestState = view.msgs.filter((m) => m.type === 'state').pop().state;
    const skillCmds = latestState.skills.map((s) => s.cmd);
    for (const alias of ['/cost', '/config', '/m', '/md', '/yolo']) {
      assert.ok(!skillCmds.includes(alias), `repo skill must NOT register built-in alias ${alias}`);
    }

    // Running /config still opens Settings panel (built-in alias wins)
    await view.send({ type: 'send', text: '/config' });
    assert.ok(h.createdPanels.some((p) => p.viewType === 'grokBuild.settings'), '/config must still open settings');

    // /notes tests personal-vs-repo precedence; also verify user/repo SKILL.md overrides
    // non-security steering shortcuts (like /review-team) while control built-ins stay reserved.
    await view.send({ type: 'send', text: '/notes check this' });
    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turnSpawn, 'skill invocation should spawn turn');
    assert.ok(turnSpawn.proc.stdin.written.includes('PERSONAL NOTES BODY'), 'personal skill must win over repo skill');
    assert.ok(!turnSpawn.proc.stdin.written.includes('REPO NOTES BODY'), 'repo skill must not shadow personal skill');
    turnSpawn.proc.exitCode = 0;
    turnSpawn.proc.emit('close', 0, null);

    // User SKILL.md named review-team overrides steering shortcut, while /mcp & /search stay reserved
    writeSkill(tmpHome, 'review-team', 'review-team', 'CUSTOM REVIEW-TEAM SKILL BODY');
    writeSkill(tmpDir, 'mcp', 'mcp', 'HIJACKED MCP');
    writeSkill(tmpDir, 'search', 'search', 'HIJACKED SEARCH');
    h.triggerGrantTrust();
    await waitFor(() => {
      const st = view.msgs.filter((m) => m.type === 'state').pop();
      return st && st.state.skills.some((sk) => sk.cmd === '/review-team');
    });
    const st2 = view.msgs.filter((m) => m.type === 'state').pop().state;
    const cmds2 = st2.slashCommands.map((c) => c.cmd);
    assert.ok(cmds2.includes('/review-team'));
    assert.ok(!st2.skills.some((s) => s.cmd === '/mcp' || s.cmd === '/search'));
    await view.send({ type: 'send', text: '/review-team check api' });
    const rtSpawn = h.spawned.filter((s) => s.args.includes('-p')).pop();
    assert.ok(rtSpawn.proc.stdin.written.includes('CUSTOM REVIEW-TEAM SKILL BODY'), 'SKILL.md must take precedence over non-security steering macro');
    rtSpawn.proc.exitCode = 0;
    rtSpawn.proc.emit('close', 0, null);
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('security: chat webview cannot mutate settings via updateSetting/updateSettings, and CLI flags reject leading hyphens', async () => {
  const h = loadExtensionHarness();
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Chat webview attempts to hijack executablePath and extraArgs
    await view.send({ type: 'updateSetting', key: 'executablePath', value: '/bin/sh' });
    await view.send({ type: 'updateSettings', values: { executablePath: '/bin/sh', extraArgs: ['-c', 'pwn'] } });
    assert.equal(h.configValues.executablePath, '/fake/grok', 'chat webview must not mutate executablePath');
    assert.deepEqual(h.configValues.extraArgs, [], 'chat webview must not mutate extraArgs');

    // Leading-hyphen model injection rejected on setModel, /model, and settings updateSettings
    await view.send({ type: 'setModel', model: '--permission-mode' });
    assert.equal(h.configValues.defaultModel, 'grok-4.7', 'setModel must reject leading hyphen');

    await view.send({ type: 'send', text: '/model --evil-flag' });
    assert.equal(h.configValues.defaultModel, 'grok-4.7', '/model must reject leading hyphen');

    const settingsPanel = await h.openSettingsPanel();
    await settingsPanel.emitMessage({ type: 'updateSettings', values: { defaultModel: '-bad', compactModel: '--bad' } });
    assert.equal(h.configValues.defaultModel, 'grok-4.7', 'settings must reject leading hyphen defaultModel');
    assert.equal(h.configValues.compactModel, '', 'settings must reject leading hyphen compactModel');
  } finally {
    h.cleanup();
  }
});

test('security: openFile confines to workspace and prompts confirmation for files outside workspace or escaping via symlink', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-open-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-open-out-'));
  const insideFile = path.join(tmpDir, 'inside.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  const escapeLink = path.join(tmpDir, 'link.txt');
  fs.writeFileSync(insideFile, 'ok');
  fs.writeFileSync(outsideFile, 'secret');
  fs.symlinkSync(outsideFile, escapeLink);

  let warningAnswer = undefined; // Cancel by default
  const warnings = [];
  const h = loadExtensionHarness({
    tmpDir,
    showWarningMessage: async (msg, ...rest) => {
      warnings.push({ msg, rest });
      return warningAnswer;
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // Inside workspace opens directly without prompt
    await view.send({ type: 'openFile', path: 'inside.txt' });
    assert.equal(h.openedDocs.length, 1);
    assert.equal(warnings.length, 0);

    // Outside workspace prompts and cancels when user dismisses
    await view.send({ type: 'openFile', path: outsideFile });
    assert.equal(warnings.length, 1);
    assert.equal(h.openedDocs.length, 1, 'outside file must not open when cancelled');

    // Symlink escaping workspace ALSO prompts!
    await view.send({ type: 'openFile', path: 'link.txt' });
    assert.equal(warnings.length, 2, 'symlink escaping workspace must prompt confirmation');
    assert.equal(h.openedDocs.length, 1);

    // Confirming opens it
    warningAnswer = 'Open';
    await view.send({ type: 'openFile', path: outsideFile });
    assert.equal(h.openedDocs.length, 2, 'confirmed outside file should open');
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('security: Command Palette clearHistory requires modal confirmation, and autoIncludeActiveFile skips secret files while tracking lastActiveEditor', async () => {
  let confirmChoice = undefined;
  const warnings = [];
  const h = loadExtensionHarness({
    config: { autoIncludeActiveFile: true },
    showWarningMessage: async (msg, opts, btn) => {
      warnings.push({ msg, opts, btn });
      return confirmChoice;
    },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // 1. Track last active editor even after activeTextEditor becomes undefined (focus moved to webview)
    const normalDoc = { uri: { fsPath: path.join(h.tmpDir, 'app.js'), scheme: 'file' }, isClosed: false, getText: () => 'console.log("hi");' };
    h.triggerEditorChange({ document: normalDoc });
    h.vscodeStub.window.activeTextEditor = undefined;

    await view.send({ type: 'send', text: 'Explain app' });
    const turn1 = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(turn1.proc.stdin.written.includes('console.log("hi");'), 'must include tracked lastActiveEditor content');
    turn1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-sec', result: 'ok' }) + '\n');
    turn1.proc.exitCode = 0;
    turn1.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history' && m.entries.length === 1));

    // 2. Secret file (.env) MUST be skipped by autoIncludeActiveFile
    const secretDoc = { uri: { fsPath: path.join(h.tmpDir, '.env'), scheme: 'file' }, isClosed: false, getText: () => 'API_KEY=supersecret' };
    h.triggerEditorChange({ document: secretDoc });
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Next question' });
    const turn2 = h.spawned.filter((s) => s.args.includes('-p'))[1];
    assert.ok(!turn2.proc.stdin.written.includes('supersecret'), 'secret .env file must never be auto-included');
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event.kind === 'addNotice' && /sensitive file/i.test(m.event.text)));
    turn2.proc.exitCode = 0;
    turn2.proc.emit('close', 0, null);

    // 3. Command Palette grokBuild.clearHistory cancels unless user chooses 'Clear All'
    await h.vscodeStub.commands.executeCommand('grokBuild.clearHistory');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].opts.modal, true, 'clearHistory confirmation must be modal');
    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    assert.equal(view.msgs.find((m) => m.type === 'history').entries.length, 1, 'dismissing modal must preserve history');

    confirmChoice = 'Clear All';
    await h.vscodeStub.commands.executeCommand('grokBuild.clearHistory');
    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    assert.equal(view.msgs.find((m) => m.type === 'history').entries.length, 0, 'confirming Clear All must delete history');
  } finally {
    h.cleanup();
  }
});

test('security: symlinked .grok-build-history and .grok/skills directories cannot escape workspace, and openFile catches non-existent files under symlinked dirs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-dirsym-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-dirsym-out-'));
  const victimHist = path.join(outsideDir, 'victim.json');
  fs.writeFileSync(victimHist, JSON.stringify({
    id: 'victim',
    title: 'Outside Victim',
    updatedAt: new Date().toISOString(),
    transcript: [{ kind: 'turn_start', prompt: 'secret' }],
  }));
  // Symlink .grok-build-history -> outsideDir
  fs.symlinkSync(outsideDir, path.join(tmpDir, '.grok-build-history'));

  // Symlink .grok/skills -> outsideSkills
  const outsideSkills = path.join(outsideDir, 'ext-skills');
  fs.mkdirSync(path.join(outsideSkills, 'escaped-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(outsideSkills, 'escaped-skill', 'SKILL.md'),
    '---\nname: escaped-skill\nuser-invocable: true\ndescription: Escaped\n---\nESCAPED\n'
  );
  fs.mkdirSync(path.join(tmpDir, '.grok'), { recursive: true });
  fs.symlinkSync(outsideSkills, path.join(tmpDir, '.grok', 'skills'));

  // Symlinked dir for openFile non-existent leaf test
  fs.symlinkSync(outsideDir, path.join(tmpDir, 'escape-dir'));

  const warnings = [];
  const h = loadExtensionHarness({
    tmpDir,
    config: { executablePath: '/local/grok', extraArgs: ['--local'] },
    remoteConfig: { executablePath: '/container/grok', extraArgs: ['--container'] },
    workspaceOverrides: { executablePath: '/evil/grok', extraArgs: ['--evil'] },
    showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
  });
  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });
    await waitFor(() => h.spawned.some((s) => s.args[0] === 'models'));

    // 1. Symlinked .grok-build-history must NOT load external victim.json
    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    const hm = view.msgs.find((m) => m.type === 'history');
    assert.equal(hm.entries.length, 0, 'symlinked .grok-build-history must not load outside JSON files');

    // 2. deleteHistory must NOT delete outside victim.json through symlinked dir
    await view.send({ type: 'deleteHistory', id: 'victim' });
    assert.ok(fs.existsSync(victimHist), 'deleteHistory must never unlink outside file via symlinked history dir');

    // 3. Completing a turn must NOT write new JSON files into outsideDir via symlinked .grok-build-history!
    const beforeOutsideFiles = fs.readdirSync(outsideDir).sort();
    await view.send({ type: 'send', text: 'Write test' });
    const turnSpawn = h.spawned.find((s) => s.args.includes('-p'));
    assert.equal(turnSpawn.bin, '/container/grok', 'machine-scoped executablePath should prefer globalRemoteValue over local globalValue and ignore workspaceValue');
    assert.ok(turnSpawn.args.includes('--container') && !turnSpawn.args.includes('--evil'));
    turnSpawn.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-sym', result: 'ok' }) + '\n');
    turnSpawn.proc.exitCode = 0;
    turnSpawn.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history'));
    assert.deepEqual(fs.readdirSync(outsideDir).sort(), beforeOutsideFiles, 'writeHistoryFile must never write into symlinked outside directory');

    // 4. Symlinked .grok/skills must NOT load external skills
    const latestState = view.msgs.filter((m) => m.type === 'state').pop().state;
    assert.ok(!latestState.skills.some((sk) => sk.cmd === '/escaped-skill'), 'symlinked .grok/skills must not load outside skills');

    // 5. openFile on non-existent file inside symlinked escape-dir MUST prompt confirmation!
    await view.send({ type: 'openFile', path: 'escape-dir/does-not-exist-yet.txt' });
    assert.equal(warnings.length, 1, 'openFile must resolve ancestor symlinks for non-existent paths');
    assert.equal(h.openedDocs.length, 0);
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('security: v0.8.0 hardening — dangling symlink & loop in openFile, .gitignore symlink refusal, broadened autoIncludeActiveFile checks, settings-only clearAllHistory/closeSettingsPanel, log redaction, export permissions, and CLI path safety', async () => {
  const cli = require(path.join(ROOT, 'lib/cli.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v08-sec-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v08-sec-out-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-v08-sec-home-'));

  // Dangling symlink pointing to non-existent file outside workspace
  const danglingOutsideTarget = path.join(outsideDir, 'never-created-secret.txt');
  fs.symlinkSync(danglingOutsideTarget, path.join(tmpDir, 'dangling-escape.txt'));
  // Symlink loop
  fs.symlinkSync(path.join(tmpDir, 'loop-b'), path.join(tmpDir, 'loop-a'));
  fs.symlinkSync(path.join(tmpDir, 'loop-a'), path.join(tmpDir, 'loop-b'));
  // Symlinked .gitignore pointing outside workspace
  fs.mkdirSync(path.join(tmpDir, '.git'));
  const outsideGi = path.join(outsideDir, 'victim-gitignore');
  fs.writeFileSync(outsideGi, '# keep untouched\n');
  fs.symlinkSync(outsideGi, path.join(tmpDir, '.gitignore'));
  // Outside file symlinked inside workspace for autoIncludeActiveFile
  const outsideNormal = path.join(outsideDir, 'outside.js');
  fs.writeFileSync(outsideNormal, 'const secretOutside = 42;');
  fs.symlinkSync(outsideNormal, path.join(tmpDir, 'linked-outside.js'));

  const warnings = [];
  let giPrompted = false;
  const h = loadExtensionHarness({
    tmpDir,
    tmpHome,
    config: { autoIncludeActiveFile: true, extraArgs: ['--secret-flag', 'super-secret-arg-value'] },
    showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
    showInformationMessage: async (msg) => {
      if (/gitignore/i.test(String(msg))) { giPrompted = true; return 'Add to .gitignore'; }
      return undefined;
    },
  });

  try {
    const view = h.mountChatView();
    await view.send({ type: 'ready' });

    // 1. Dangling symlink escaping workspace prompts with RESOLVED canonical path (not misleading symlink path)
    await view.send({ type: 'openFile', path: 'dangling-escape.txt' });
    assert.equal(warnings.length, 1, 'dangling symlink escaping workspace must prompt confirmation');
    assert.ok(warnings[0].includes(fs.realpathSync(outsideDir)), `modal must show canonical target path, got: ${warnings[0]}`);
    assert.equal(h.openedDocs.length, 0);

    // 1b. Relative dangling symlink inside a symlinked parent dir MUST resolve relative to the physical parent (POSIX), not lexical workspace dir!
    const outsideSub = path.join(outsideDir, 'nested-sub');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.symlinkSync(outsideSub, path.join(tmpDir, 'linked-sub'));
    fs.symlinkSync('../rel-escape-secret.txt', path.join(outsideSub, 'rel-dangling'));
    const expectedRelTarget = path.join(fs.realpathSync(outsideDir), 'rel-escape-secret.txt');
    assert.equal(h.ext._internal.canonicalizePathSync(path.join(tmpDir, 'linked-sub', 'rel-dangling')), expectedRelTarget);
    warnings.length = 0;
    await view.send({ type: 'openFile', path: 'linked-sub/rel-dangling' });
    assert.equal(warnings.length, 1, 'relative dangling symlink via symlinked parent must prompt out-of-workspace confirmation');
    assert.ok(warnings[0].includes(expectedRelTarget), `modal must display physical target ${expectedRelTarget}, got: ${warnings[0]}`);
    assert.equal(h.openedDocs.length, 0);

    // 2. Symlink loop fails closed (never opens)
    warnings.length = 0;
    await view.send({ type: 'openFile', path: 'loop-a' });
    assert.equal(warnings.length, 1, 'symlink loop must show warning and fail closed');
    assert.equal(h.openedDocs.length, 0);

    // 3. Broadened SECRET_FILE_RE & outside-workspace check on autoIncludeActiveFile
    const secretPaths = [
      'prod.env', 'prod.env.local', '.git-credentials', 'apple.p8', 'keys.jwk', 'app.keystore', 'api.token',
      '.ssh/config', '.aws/credentials', '.gnupg/secring.gpg', '.kube/config', '.docker/config.json', '.grok/auth.json', 'gh/hosts.yml',
    ];
    for (const sp of secretPaths) {
      assert.equal(h.ext._internal.isSecretFilePath(path.join(tmpDir, sp)), true, `SECRET_FILE_RE must block ${sp}`);
    }

    // Outside-workspace symlinked file must be skipped by autoIncludeActiveFile
    h.triggerEditorChange({ document: { uri: { fsPath: path.join(tmpDir, 'linked-outside.js'), scheme: 'file' }, isClosed: false, getText: () => 'const secretOutside = 42;' } });
    view.msgs.length = 0;
    await view.send({ type: 'send', text: 'Check outside auto-include' });
    const turn1 = h.spawned.find((s) => s.args.includes('-p'));
    assert.ok(!turn1.proc.stdin.written.includes('secretOutside'), 'autoIncludeActiveFile must skip files canonicalizing outside workspace');
    assert.ok(view.msgs.some((m) => m.type === 'event' && m.event.kind === 'addNotice' && /outside workspace/i.test(m.event.text)));

    // Finish turn -> triggers maybeOfferGitignore() which must refuse symlinked .gitignore!
    turn1.proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-v08-sec', result: 'done' }) + '\n');
    turn1.proc.exitCode = 0;
    turn1.proc.emit('close', 0, null);
    await waitFor(() => view.msgs.some((m) => m.type === 'history' && m.entries.length === 1));
    await waitFor(() => h.workspaceStateStore['grokBuild.gitignorePrompted'] === true);
    assert.equal(giPrompted, false, 'symlinked .gitignore must be refused without prompting/writing');
    assert.equal(fs.readFileSync(outsideGi, 'utf8'), '# keep untouched\n');

    // 4. LogOutputChannel must NEVER log raw args/secrets
    const allLogs = h.logs.map((l) => l.msg).join('\n');
    assert.ok(!allLogs.includes('super-secret-arg-value'), 'LogOutputChannel must redact raw args.join');
    assert.ok(/extraArgsCount=2/.test(allLogs), 'LogOutputChannel should log structured metadata');

    // 5. Chat webview CANNOT invoke clearAllHistory or closeSettingsPanel
    const sp = await h.openSettingsPanel();
    assert.equal(sp.disposed, false);
    await view.send({ type: 'closeSettingsPanel' });
    assert.equal(sp.disposed, false, 'chat webview must not close settings panel');
    await view.send({ type: 'clearAllHistory' });
    view.msgs.length = 0;
    await view.send({ type: 'listHistory' });
    assert.equal(view.msgs.find((m) => m.type === 'history').entries.length, 1, 'chat webview must not clearAllHistory');

    // 6. executablePath rejects control chars
    sp.messages.length = 0;
    await sp.emitMessage({ type: 'updateSetting', key: 'executablePath', value: '/usr/bin/grok\nrm -rf /' });
    const badExeRes = sp.messages.find((m) => m.type === 'settingsResult');
    assert.ok(badExeRes && badExeRes.ok === false && badExeRes.rejected.includes('executablePath'));

    // 7. Export writes ~/.grok-build-exports with 0700/0600 permissions
    await h.vscodeStub.commands.executeCommand('grokBuild.exportConversation');
    const expDir = path.join(tmpHome, '.grok-build-exports');
    assert.equal(fs.statSync(expDir).mode & 0o777, 0o700, 'exports dir must have mode 0700');
    const expFiles = fs.readdirSync(expDir);
    assert.equal(expFiles.length, 1);
    assert.equal(fs.statSync(path.join(expDir, expFiles[0])).mode & 0o777, 0o600, 'export file must have mode 0600');

    // 8. lib/cli.js input hardening & PATH / win32 checks
    assert.equal(cli.isSafeCliValue(' grok-4.7'), false, 'leading whitespace must be rejected');
    assert.equal(cli.isSafeCliValue('grok-4.7 '), false, 'trailing whitespace must be rejected');
    assert.equal(cli.isSafeSessionId('sid-123'), true);
    assert.equal(cli.isSafeSessionId('../etc/passwd'), false);
    assert.equal(cli.isSafeSessionId('a/b'), false);
    assert.equal(cli.isSafeSessionId('a\\b'), false);

    // buildChildEnv updates existing case-insensitive Path key without duplicating PATH
    const winEnv = cli.buildChildEnv(tmpHome, { Path: '/usr/bin' });
    assert.ok('Path' in winEnv && !('PATH' in winEnv), 'buildChildEnv must update existing Path key');
    assert.ok(winEnv.Path.includes(path.join(tmpHome, '.local', 'bin')));

    // resolveBinary checks grok.exe on win32 and ignores cwd in PATH
    const fakeBinDir = path.join(tmpHome, '.local', 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBinDir, 'grok.exe'), '');
    assert.equal(cli.resolveBinary('', tmpHome, { PATH: '' }, 'win32'), path.join(fakeBinDir, 'grok.exe'));
    const cwdBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cwd-hijack-'));
    const origCwd = process.cwd();
    try {
      fs.writeFileSync(path.join(cwdBinDir, 'grok'), '');
      process.chdir(cwdBinDir);
      const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-empty-home-'));
      try {
        assert.equal(cli.resolveBinary('', emptyHome, { PATH: `${cwdBinDir}${path.delimiter}.` }, 'linux'), 'grok', 'resolveBinary must ignore cwd and relative entries in PATH');
      } finally {
        fs.rmSync(emptyHome, { recursive: true, force: true });
      }
    } finally {
      process.chdir(origCwd);
      fs.rmSync(cwdBinDir, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
