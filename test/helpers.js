'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const finalVal = predicate();
  if (finalVal) return finalVal;
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.pid = 0; // avoids process.kill(-pid) on fake procs
  proc.stdout = new EventEmitter();
  proc.stdout.setEncoding = () => {};
  proc.stdout.destroyed = false;
  proc.stdout.destroy = () => { proc.stdout.destroyed = true; };
  proc.stderr = new EventEmitter();
  proc.stderr.setEncoding = () => {};
  proc.stderr.destroyed = false;
  proc.stderr.destroy = () => { proc.stderr.destroyed = true; };
  proc.stdin = new EventEmitter();
  proc.stdin.written = '';
  proc.stdin.write = (s) => { proc.stdin.written += String(s); };
  proc.stdin.end = (s) => { if (s) proc.stdin.written += String(s); };
  proc.stdin.destroy = () => {};
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killSigs = [];
  proc.kill = (sig) => {
    proc.killed = true;
    proc.killSig = sig;
    proc.killSigs.push(sig);
    return true;
  };
  return proc;
}

function makeStubSemantic(overrides = {}) {
  const root = overrides.root || '';
  return {
    async describeTarget(absPath, _wsRoot, _deps) {
      return Object.assign({
        ok: true,
        proxyUp: false,
        ready: false,
        name: 'workspace',
        root: root || absPath || '',
        scope: 'folder',
        blocks: 0,
        indexedAt: '',
        source: '',
        foundDim: 0,
        detail: '',
        summary: 'Embedding proxy is down. Search is unavailable.',
        hint: '',
      }, overrides);
    },
    async queryIndex() {
      return { ok: false, notice: 'Embedding proxy is down. Search is unavailable.' };
    },
    async beginIndex() {
      return { ok: false, notice: 'Embedding proxy is down. Search is unavailable.', promise: null };
    },
    isIndexing() { return Boolean(overrides.indexing); },
    dispose() {},
  };
}

function loadExtensionHarness(opts = {}) {
  const tmpDir = opts.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'grok-gui-ws-'));
  const tmpHome = opts.tmpHome || fs.mkdtempSync(path.join(os.tmpdir(), 'grok-gui-home-'));
  const origHomedir = os.homedir;
  os.homedir = () => tmpHome;

  const configValues = Object.assign({
    executablePath: '/fake/grok',
    defaultModel: 'grok-4.7',
    permissionMode: 'bypassPermissions',
    showThinking: true,
    extraArgs: [],
    autoIncludeActiveFile: false,
    contextWindowTokens: 0,
    compactModel: '',
    streamPartial: true,
    reasoningEffort: '',
    maxHistory: 200,
    timestamps: 'off',
  }, opts.config || {});
  const workspaceOverrides = Object.assign({}, opts.workspaceOverrides || {});
  const remoteConfig = Object.assign({}, opts.remoteConfig || {});
  const defaultConfig = opts.defaultConfig || null;
  const configUpdates = [];
  const createdPanels = [];
  const createdTerminals = [];
  const openedDocs = [];
  const spawned = [];
  const logs = [];
  const workspaceStateStore = Object.assign({}, opts.initialWorkspaceState || {});
  const configChangeListeners = [];
  const terminalCloseListeners = [];
  const editorChangeListeners = [];
  const docCloseListeners = [];
  const trustGrantListeners = [];
  const workspaceFoldersChangeListeners = [];

  let clipboardText = opts.initialClipboard || '';

  const vscodeStub = {
    ViewColumn: { Beside: 2 },
    StatusBarAlignment: { Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    Uri: {
      joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts), path: '/' + parts.join('/') }),
      parse: (s) => ({ toString: () => s }),
      file: (s) => ({ fsPath: s, scheme: 'file' }),
    },
    workspace: {
      isTrusted: opts.isTrusted !== undefined ? opts.isTrusted : true,
      workspaceFolders: [{ uri: { fsPath: tmpDir } }],
      getConfiguration: () => ({
        get: (key, dflt) => {
          if (key in workspaceOverrides) return workspaceOverrides[key];
          return key in configValues ? configValues[key] : dflt;
        },
        inspect: (key) => ({
          key: `grokBuild.${key}`,
          defaultValue: defaultConfig && key in defaultConfig ? defaultConfig[key] : configValues[key],
          globalValue: configValues[key],
          globalRemoteValue: key in remoteConfig ? remoteConfig[key] : undefined,
          workspaceValue: key in workspaceOverrides ? workspaceOverrides[key] : undefined,
          workspaceFolderValue: undefined,
        }),
        update: async (key, value) => {
          configValues[key] = value;
          configUpdates.push({ key, value });
          const ev = { affectsConfiguration: (section) => section === 'grokBuild' || section === `grokBuild.${key}` };
          for (const fn of configChangeListeners) fn(ev);
        },
      }),
      onDidChangeConfiguration: (fn) => { configChangeListeners.push(fn); return { dispose() {} }; },
      onDidCloseTextDocument: (fn) => { docCloseListeners.push(fn); return { dispose() {} }; },
      onDidGrantWorkspaceTrust: (fn) => { trustGrantListeners.push(fn); return { dispose() {} }; },
      onDidChangeWorkspaceFolders: (fn) => { workspaceFoldersChangeListeners.push(fn); return { dispose() {} }; },
      asRelativePath: (u) => path.relative(tmpDir, (u && u.fsPath) || String(u)),
    },
    window: {
      createOutputChannel: () => ({
        info: (m) => logs.push({ level: 'info', msg: m }),
        warn: (m) => logs.push({ level: 'warn', msg: m }),
        error: (m) => logs.push({ level: 'error', msg: m }),
        dispose() {},
      }),
      createStatusBarItem: () => ({ show() {}, text: '', tooltip: '', command: '', name: '' }),
      registerWebviewPanelSerializer: (type, ser) => {
        vscodeStub.__serializers = vscodeStub.__serializers || {};
        vscodeStub.__serializers[type] = ser;
        return { dispose() {} };
      },
      registerWebviewViewProvider: (id, provider) => { vscodeStub.__viewProvider = provider; return { dispose() {} }; },
      createWebviewPanel: (viewType, title) => {
        const messages = [];
        let onMsg = null;
        let onDispose = null;
        const p = {
          viewType,
          title,
          revealed: 0,
          disposed: false,
          messages,
          webview: {
            options: {},
            html: '',
            cspSource: 'vscode-resource:',
            asWebviewUri: (u) => (u && u.path) || String(u),
            postMessage: (m) => { messages.push(m); return Promise.resolve(true); },
            onDidReceiveMessage: (fn) => { onMsg = fn; return { dispose() {} }; },
          },
          reveal() { this.revealed++; },
          dispose() { this.disposed = true; if (onDispose) onDispose(); },
          onDidDispose: (fn) => { onDispose = fn; return { dispose() {} }; },
          emitMessage: (m) => onMsg && onMsg(m),
        };
        createdPanels.push(p);
        return p;
      },
      createTerminal: (o) => {
        const t = {
          name: o && o.name,
          shellPath: o && o.shellPath,
          shellArgs: o && o.shellArgs,
          env: o && o.env,
          exitStatus: undefined,
          sent: [],
          shown: 0,
          show() { this.shown++; },
          sendText(s) { this.sent.push(s); },
        };
        createdTerminals.push(t);
        return t;
      },
      onDidCloseTerminal: (fn) => { terminalCloseListeners.push(fn); return { dispose() {} }; },
      onDidChangeActiveTextEditor: (fn) => { editorChangeListeners.push(fn); return { dispose() {} }; },
      showInformationMessage: opts.showInformationMessage || (async () => undefined),
      showWarningMessage: opts.showWarningMessage || (async () => undefined),
      showQuickPick: opts.showQuickPick || (async () => undefined),
      showOpenDialog: async () => undefined,
      showTextDocument: async (uri, docOpts) => { openedDocs.push({ uri, opts: docOpts }); },
      activeTextEditor: opts.activeTextEditor || undefined,
    },
    commands: {
      __handlers: new Map(),
      registerCommand: (id, fn) => { vscodeStub.commands.__handlers.set(id, fn); return { dispose() {} }; },
      executeCommand: async (id, ...args) => {
        if (opts.onExecuteCommand) {
          const handled = await opts.onExecuteCommand(id, ...args);
          if (handled !== undefined) return handled;
        }
        const fn = vscodeStub.commands.__handlers.get(id);
        if (fn) return fn(...args);
        return undefined;
      },
    },
    env: {
      remoteName: opts.remoteName || undefined,
      openExternal: async () => true,
      clipboard: {
        readText: async () => clipboardText,
        writeText: async (s) => { clipboardText = String(s); },
      },
    },
  };

  const cpStub = {
    spawn: (bin, args, spawnOpts) => {
      if (opts.customSpawn) {
        const res = opts.customSpawn(bin, args, spawnOpts, makeFakeProc);
        if (res) {
          spawned.push({ bin, args, opts: spawnOpts, proc: res });
          return res;
        }
      }
      const proc = makeFakeProc();
      spawned.push({ bin, args, opts: spawnOpts, proc });
      if (args[0] === '--version') {
        setImmediate(() => {
          proc.stdout.emit('data', opts.versionOut !== undefined ? opts.versionOut : 'grok 1.0.106\n');
          proc.exitCode = opts.versionCode !== undefined ? opts.versionCode : 0;
          proc.emit('close', proc.exitCode, null);
        });
      } else if (args[0] === 'models') {
        setImmediate(() => {
          proc.stdout.emit('data', opts.modelsOut !== undefined ? opts.modelsOut : 'You are logged in with grok.com.\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n');
          proc.exitCode = opts.modelsCode !== undefined ? opts.modelsCode : 0;
          proc.emit('close', proc.exitCode, null);
        });
      } else if (args[0] === 'usage') {
        if (opts.manualUsage) return proc;
        setImmediate(() => {
          if (opts.usageError) {
            proc.stderr.emit('data', opts.usageError);
            proc.exitCode = 1;
            proc.emit('close', 1, null);
            return;
          }
          const payload = typeof opts.usagePayload === 'function'
            ? opts.usagePayload(args[1])
            : (opts.usagePayload || {
              sessionId: args[1],
              session: { inputTokens: 110783, outputTokens: 7406, costUsdTicks: 521213200, turnCount: 2, primaryModelId: 'grok-4.7-build' },
              turns: [
                { turnNumber: 1, inputTokens: 18253, outputTokens: 40, cachedReadTokens: 10112, modelCalls: 1 },
                { turnNumber: 2, inputTokens: 92530, outputTokens: 7366, cachedReadTokens: 65024, modelCalls: 3 },
              ],
            });
          proc.stdout.emit('data', typeof payload === 'string' ? payload : JSON.stringify(payload));
          proc.exitCode = 0;
          proc.emit('close', 0, null);
        });
      }
      return proc;
    },
  };

  const extPath = path.join(ROOT, 'extension.js');
  const semanticStub = opts.useRealSemantic ? null : (opts.semantic || makeStubSemantic({ root: tmpDir }));
  delete require.cache[require.resolve(extPath)];
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'vscode') return vscodeStub;
    if (req === 'child_process') return cpStub;
    if (semanticStub && req === './lib/semantic' && parent && parent.filename === extPath) {
      return semanticStub;
    }
    return origLoad.call(this, req, parent, isMain);
  };
  let ext;
  try {
    ext = require(extPath);
  } finally {
    Module._load = origLoad;
  }

  const context = {
    subscriptions: [],
    extensionUri: { fsPath: ROOT },
    workspaceState: {
      get: (k, d) => (k in workspaceStateStore ? workspaceStateStore[k] : d),
      update: async (k, v) => { workspaceStateStore[k] = v; },
    },
  };
  ext.activate(context);

  function mountChatView() {
    const msgs = [];
    let onMsg = null;
    const webview = {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u) => (u && u.path) || String(u),
      postMessage: (m) => { msgs.push(m); return Promise.resolve(true); },
      onDidReceiveMessage: (fn) => { onMsg = fn; return { dispose() {} }; },
    };
    vscodeStub.__viewProvider.resolveWebviewView({
      webview,
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} }),
    });
    return { webview, msgs, send: (m) => onMsg(m) };
  }

  async function openSettingsPanel() {
    await vscodeStub.commands.executeCommand('grokBuild.openSettings');
    return createdPanels.find((p) => p.viewType === 'grokBuild.settings');
  }

  return {
    ext,
    tmpDir,
    tmpHome,
    configValues,
    configUpdates,
    createdPanels,
    createdTerminals,
    openedDocs,
    spawned,
    logs,
    workspaceStateStore,
    vscodeStub,
    setClipboard: (s) => { clipboardText = String(s); },
    getClipboard: () => clipboardText,
    triggerEditorChange: (ed) => editorChangeListeners.forEach((fn) => fn(ed)),
    triggerDocClose: (doc) => docCloseListeners.forEach((fn) => fn(doc)),
    triggerGrantTrust: () => {
      vscodeStub.workspace.isTrusted = true;
      trustGrantListeners.forEach((fn) => fn());
    },
    triggerWorkspaceFoldersChange: (folders) => {
      if (folders !== undefined) vscodeStub.workspace.workspaceFolders = folders;
      workspaceFoldersChangeListeners.forEach((fn) => fn({ added: [], removed: [] }));
    },
    triggerTerminalClose: (term) => {
      if (term) term.exitStatus = { code: 0 };
      terminalCloseListeners.forEach((fn) => fn(term));
    },
    mountChatView,
    openSettingsPanel,
    cleanup: () => {
      try { ext.deactivate(); } catch (_) { /* ignore */ }
      os.homedir = origHomedir;
      if (!opts.tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      if (!opts.tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
    },
  };
}

function makeMinimalDom(ids, opts = {}) {
  const deferredRaf = Boolean(opts.deferredRaf);
  let rafSeq = 0;
  const rafQueue = new Map();
  let scrollTopWrites = 0;

  class El {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.className = '';
      this.dataset = {};
      this.style = {};
      this._attrs = {};
      this._text = '';
      this._html = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.returnValue = '';
      this.scrollHeight = 100;
      this._scrollTop = 0;
      this.clientHeight = 100;
      this._listeners = {};
      this.classList = {
        _set: new Set(),
        add: (...cs) => cs.forEach((c) => this.classList._set.add(c)),
        remove: (...cs) => cs.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classList._set.has(c) : !!force;
          if (on) this.classList._set.add(c); else this.classList._set.delete(c);
          return on;
        },
        contains: (c) => this.classList._set.has(c),
      };
    }
    set scrollTop(v) { this._scrollTop = v; scrollTopWrites++; }
    get scrollTop() { return this._scrollTop; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() {
      if (this.children.length) return this._text + this.children.map((c) => c.textContent).join('');
      return this._text;
    }
    set innerHTML(v) {
      this._html = String(v);
      this.children = [];
      this._text = '';
      // Parse minimal descendant structure for key interactive templates used by chat.js/settings.js
      if (this._html.includes('toolhead')) {
        const head = new El('div');
        head.className = 'toolhead';
        const sp = new El('span'); sp.className = 'spinner';
        const nm = new El('span'); nm.className = 'toolname';
        const st = new El('span'); st.className = 'toolstate'; st.textContent = 'running';
        head.append(sp, nm, st);
        const ta = new El('div'); ta.className = 'toolargs';
        this.append(head, ta);
      } else if (this._html.includes('history-head')) {
        const closeBtn = new El('button'); closeBtn.className = 'history-close icon';
        const search = new El('input'); search.className = 'history-search';
        const list = new El('div'); list.className = 'history-list';
        this.append(closeBtn, search, list);
      } else if (this._html.includes('slash-item')) {
        const re = /<(button|div)\b[^>]*id="([^"]+)"[^>]*class="slash-item"[^>]*data-cmd="([^"]+)"/g;
        let m;
        while ((m = re.exec(this._html)) !== null) {
          const item = new El(m[1], m[2]);
          item.className = 'slash-item';
          item.dataset.cmd = m[3];
          item.setAttribute('role', 'option');
          this.append(item);
        }
      }
    }
    get innerHTML() { return this._html; }
    appendChild(c) {
      if (c && c.tagName === 'FRAGMENT') {
        const kids = c.children.slice();
        c.children = [];
        for (const k of kids) {
          this.children.push(k);
          k.parentNode = this;
        }
        return c;
      }
      this.children.push(c);
      c.parentNode = this;
      return c;
    }
    append(...cs) { cs.forEach((c) => this.appendChild(c)); }
    get firstChild() { return this.children.length ? this.children[0] : null; }
    insertBefore(node, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      node.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    after(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n.parentNode = this.parentNode;
        this.parentNode.children.splice(idx + 1 + i, 0, n);
      }
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    }
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      return this.children.some((c) => c === node || (typeof c.contains === 'function' && c.contains(node)));
    }
    addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); }
    dispatch(ev, obj = {}) {
      const eventObj = Object.assign({ preventDefault() {}, target: this }, obj);
      (this._listeners[ev] || []).forEach((fn) => fn(eventObj));
      return eventObj;
    }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
    setPointerCapture() {}
    releasePointerCapture() {}
    setAttribute(k, v) { this._attrs[k] = String(v); this[k] = String(v); }
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : this[k]; }
    removeAttribute(k) { delete this._attrs[k]; delete this[k]; }
    getBoundingClientRect() { return { left: 10, top: 200, right: 200, bottom: 240, width: 190, height: 40 }; }
    showModal() { this.open = true; }
    close(val) { this.open = false; if (val !== undefined) this.returnValue = val; this.dispatch('close'); }
    querySelector(sel) {
      if (sel === 'dialog[open]') {
        for (const c of this.children) {
          if (c.tagName === 'DIALOG' && c.open) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of this.children) {
          if (c.className.split(/\s+/).includes(cls) || c.classList.contains(cls)) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
      } else if (sel === 'summary' || sel === 'pre' || sel === 'button') {
        for (const c of this.children) {
          if (c.tagName === sel.toUpperCase()) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (sel.startsWith('.') && (c.className.split(/\s+/).includes(sel.slice(1)) || c.classList.contains(sel.slice(1)))) out.push(c);
          else if (sel === '[data-send]' && typeof c.getAttribute === 'function' && c.getAttribute('data-send') != null) out.push(c);
          else if (sel.startsWith('[data-tab=') && c.dataset.tab && sel.includes(c.dataset.tab)) out.push(c);
          else if (c.tagName === sel.toUpperCase()) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const byId = new Map();
  const body = new El('body');
  for (const spec of ids) {
    const [id, tag = 'div'] = Array.isArray(spec) ? spec : [spec, 'div'];
    const el = new El(tag, id);
    byId.set(id, el);
    body.appendChild(el);
  }

  const winListeners = {};
  const docListeners = {};
  const posted = [];
  const doc = {
    body,
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    createDocumentFragment: () => new El('fragment'),
    addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    dispatch: (ev, obj = {}) => {
      const eventObj = Object.assign({ preventDefault() {} }, obj);
      (docListeners[ev] || []).forEach((fn) => fn(eventObj));
      return eventObj;
    },
    querySelector: (sel) => {
      if (sel.startsWith('[data-tab="')) {
        const m = sel.match(/\[data-tab="([^"]+)"\]/);
        return m ? byId.get('tabbtn-' + m[1]) || null : null;
      }
      return body.querySelector(sel);
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };
  const win = {
    innerHeight: 600,
    innerWidth: 320,
    addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
    removeEventListener: (ev, fn) => {
      if (!winListeners[ev]) return;
      winListeners[ev] = winListeners[ev].filter((f) => f !== fn);
    },
    dispatch: (ev, obj = {}) => {
      const eventObj = Object.assign({ preventDefault() {} }, obj);
      (winListeners[ev] || []).slice().forEach((fn) => fn(eventObj));
      return eventObj;
    },
    dispatchMessage: (data, extra) => {
      const evObj = Object.assign({ data }, extra || {});
      (winListeners.message || []).slice().forEach((fn) => fn(evObj));
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => {
      const id = ++rafSeq;
      if (deferredRaf) {
        rafQueue.set(id, fn);
      } else {
        fn();
      }
      return id;
    },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    console,
    acquireVsCodeApi: () => ({
      postMessage: (m) => posted.push(m),
      getState: () => null,
      setState: () => {},
    }),
  };
  if (opts.location) {
    sandbox.location = opts.location;
    win.location = opts.location;
  }

  function flushRaf() {
    const callbacks = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of callbacks) fn();
  }

  return {
    sandbox,
    byId,
    body,
    doc,
    win,
    posted,
    El,
    flushRaf,
    pendingRafCount: () => rafQueue.size,
    getScrollWrites: () => scrollTopWrites,
    resetScrollWrites: () => { scrollTopWrites = 0; },
  };
}

module.exports = {
  ROOT,
  waitFor,
  makeFakeProc,
  makeStubSemantic,
  loadExtensionHarness,
  makeMinimalDom,
};
