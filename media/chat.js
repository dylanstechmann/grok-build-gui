// Grok Build chat webview client. Plain JS, no dependencies.
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const transcriptEl = $('transcript');
const srStatusEl = $('srStatus');
const inputEl = $('input');
const sendBtn = $('send');
const stopBtn = $('stop');
const modelSel = $('modelSelect');
const modeSel = $('modeSelect');
const sessionLabel = $('sessionLabel');
const cwdLabel = $('cwdLabel');
const statsLabel = $('statsLabel');
const authDot = $('authDot');
const hint = $('hint');
const fileCtx = $('fileCtx');
const ctxbar = $('ctxbar');
const ctxbarfill = $('ctxbarfill');
const ctxbarlabel = $('ctxbarlabel');
const nowBar = $('nowBar');
let currentToolName = '';
const untrustedBanner = $('untrustedBanner');
const manageTrustBtn = $('manageTrustBtn');

const SIGNED_OUT_RE = /\b(?:(?:not(?:\s+currently|\s+yet)?|no\s+longer|never|isn't|aren't)\s+(?:logged|signed)\s+in|not\s+authenticated|unauthenticated|logged\s+out|signed\s+out|auth(?:entication)?\s+(?:required|expired|failed))\b/i;

const timeMinFmt = typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
  ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
  : null;
const timeFullFmt = typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
  ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  : null;
const dateFmt = typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
  ? new Intl.DateTimeFormat(undefined)
  : null;

let state = {
  model: '',
  configuredModel: undefined,
  models: [],
  mode: 'bypassPermissions',
  busy: false,
  summarizing: false,
  trusted: true,
  sessionId: null,
  auth: 'unknown',
  cwd: '',
  showThinking: true,
  timestamps: 'off',
  contextWindowTokens: 0,
  capabilities: { openFile: true, history: true, settingsPanel: true, fileContext: true },
};
let turn = null;
let stick = true;
let lastPrompt = '';
let historyCache = [];
let historyQuery = '';
let historyOpen = false;
let historySearchTimer = null;
let pendingHistoryFocus = null;
let previousFocusEl = null;
let queuedPrompts = [];
let wasBusy = false;
let sendPending = false;
let sendPendingTimer = null;
let lastTurnFailedOrCancelled = false;
let lastConversationEpoch = null;
let replayingTranscript = false;
let announceRaf = 0;

function post(msg) { vscode.postMessage(msg); }

function clearSendPending() {
  sendPending = false;
  if (sendPendingTimer) {
    clearTimeout(sendPendingTimer);
    sendPendingTimer = null;
  }
}

function announce(text) {
  if (!srStatusEl || replayingTranscript) return;
  if (announceRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(announceRaf);
    announceRaf = 0;
  }
  srStatusEl.textContent = '';
  if (!text) return;
  const msg = String(text);
  if (typeof requestAnimationFrame === 'function') {
    announceRaf = requestAnimationFrame(() => {
      announceRaf = 0;
      if (srStatusEl) srStatusEl.textContent = msg;
    });
  } else {
    srStatusEl.textContent = msg;
  }
}

function nearBottom() {
  return transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 80;
}
function scrollDown(force) {
  if (replayingTranscript) return;
  if (force || stick) transcriptEl.scrollTop = transcriptEl.scrollHeight;
}
transcriptEl.addEventListener('scroll', () => { stick = nearBottom(); });

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function updateWelcomeAuthCta(root) {
  const container = root || transcriptEl;
  if (!container || typeof container.querySelector !== 'function') return;
  const box = container.querySelector('.welcome-signin');
  if (!box) return;
  box.classList.toggle('hidden', state.auth !== 'signed-out');
  const isWebMode = Boolean(state.capabilities && state.capabilities.settingsPanel === false);
  const signInBtn = box.querySelector('.welcome-signin-btn');
  if (signInBtn) {
    signInBtn.textContent = isWebMode ? 'Copy sign-in command' : 'Sign in with Grok';
  }
  const refreshBtn = box.querySelector('.welcome-refresh-btn');
  if (refreshBtn) {
    refreshBtn.classList.toggle('hidden', !isWebMode);
  }
}

function showWelcome() {
  transcriptEl.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'welcome';

  const h2 = document.createElement('h2');
  h2.textContent = 'Grok Build';

  const p = document.createElement('p');
  p.innerHTML = 'Chatting as your grok.com subscription. Each turn runs the local <code>grok</code> CLI in this workspace.';

  const signInBox = document.createElement('div');
  signInBox.className = 'welcome-signin';
  signInBox.classList.toggle('hidden', state.auth !== 'signed-out');
  signInBox.setAttribute('role', 'region');
  signInBox.setAttribute('aria-label', 'Sign in required');

  const signInMsg = document.createElement('p');
  signInMsg.className = 'welcome-signin-msg';
  signInMsg.textContent = 'Not signed in to Grok CLI. Sign in to start chatting.';

  const signInActions = document.createElement('div');
  signInActions.className = 'welcome-signin-actions';

  const signInBtn = document.createElement('button');
  signInBtn.id = 'welcomeSignInBtn';
  signInBtn.type = 'button';
  signInBtn.className = 'welcome-signin-btn';
  signInBtn.textContent = 'Sign in with Grok';
  signInBtn.addEventListener('click', () => {
    const isWebMode = Boolean(state.capabilities && state.capabilities.settingsPanel === false);
    if (isWebMode) {
      const cmd = 'grok login --device-auth';
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(cmd).then(() => {
          signInBtn.textContent = 'Copied!';
          addNotice('Copied `grok login --device-auth` — run it in a terminal, then click Refresh status.');
          setTimeout(() => updateWelcomeAuthCta(), 1500);
        }).catch(() => post({ type: 'signIn' }));
      } else {
        post({ type: 'signIn' });
      }
      return;
    }
    post({ type: 'signIn' });
  });

  const refreshAuthBtn = document.createElement('button');
  refreshAuthBtn.id = 'welcomeRefreshAuthBtn';
  refreshAuthBtn.type = 'button';
  refreshAuthBtn.className = 'welcome-refresh-btn hidden';
  refreshAuthBtn.textContent = 'Refresh status';
  refreshAuthBtn.addEventListener('click', () => {
    post({ type: 'refreshAuth' });
    addNotice('Refreshing Grok CLI sign-in status…');
  });

  const signInHint = document.createElement('span');
  signInHint.className = 'welcome-signin-hint muted';
  const signInPrefix = document.createElement('span');
  signInPrefix.textContent = 'Container / CLI: ';
  const signInCode = document.createElement('code');
  signInCode.textContent = 'grok login --device-auth';
  signInHint.append(signInPrefix, signInCode);

  signInActions.append(signInBtn, refreshAuthBtn, signInHint);
  signInBox.append(signInMsg, signInActions);

  const keys = document.createElement('div');
  keys.className = 'keys';
  keys.innerHTML = '<div><kbd>Enter</kbd> send · <kbd>Shift</kbd>+<kbd>Enter</kbd> newline · <kbd>Esc</kbd> stop · <kbd>/</kbd> commands (↑↓ · Tab completes)</div>'
    + '<div>Tools mode runs commands and edits; switch to <b>plan</b> for read-only questions.</div>';

  wrap.append(h2, p, signInBox, keys);
  transcriptEl.appendChild(wrap);
  updateWelcomeAuthCta(wrap);
}

function clearWelcome() {
  const welcome = transcriptEl.querySelector('.welcome');
  if (welcome) welcome.remove();
}

function effectiveContextInfo(stats) {
  const cwSetting = typeof state.contextWindowTokens === 'number' ? state.contextWindowTokens : 0;
  if (cwSetting < 0) return { cw: 0, tok: 0, pct: null };
  const cw = (cwSetting > 0 ? cwSetting : 0) || (stats && stats.contextWindow) || 0;
  const tok = (stats && stats.lastContextTokens) || 0;
  const pct = cw > 0 && tok > 0 ? (tok / cw) * 100 : null;
  return { cw, tok, pct };
}

function paintNowBar() {
  if (!nowBar) return;
  if (state.summarizing) {
    nowBar.classList.remove('hidden');
    nowBar.textContent = 'Summarizing';
    return;
  }
  if (state.busy && currentToolName) {
    nowBar.classList.remove('hidden');
    nowBar.textContent = `Running · ${currentToolName}`;
    return;
  }
  if (state.busy) {
    nowBar.classList.remove('hidden');
    nowBar.textContent = 'Running';
    return;
  }
  nowBar.classList.add('hidden');
  nowBar.textContent = '';
}

function formatStats(stats) {
  if (!stats) return '';
  const bits = [];
  if (stats.turnCount) bits.push(`${stats.turnCount} turn${stats.turnCount === 1 ? '' : 's'}`);
  if (stats.inputTokens || stats.outputTokens) bits.push(`${stats.inputTokens.toLocaleString()}+${stats.outputTokens.toLocaleString()} tok`);
  if (stats.costUsd) bits.push(`$${stats.costUsd.toFixed(4)}`);
  const { cw, pct } = effectiveContextInfo(stats);
  if (cw > 0 && pct != null) {
    bits.push(`ctx ${pct.toFixed(0)}%`);
  }
  return bits.join(' · ');
}

function formatTurnTimestamp(iso, mode) {
  if (!iso || mode === 'off') return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  if (mode === 'minimal') {
    return timeMinFmt ? timeMinFmt.format(d) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return timeFullFmt ? timeFullFmt.format(d) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function reconcileTurnTimestamps(mode) {
  if (!transcriptEl || typeof transcriptEl.querySelectorAll !== 'function') return;
  const turns = transcriptEl.querySelectorAll('.turn');
  for (const el of turns) {
    const iso = el.dataset && el.dataset.timestamp;
    const existing = el.querySelector('.turn-time');
    const formatted = formatTurnTimestamp(iso, mode || 'off');
    if (formatted) {
      if (existing) {
        existing.textContent = formatted;
      } else {
        const tsEl = document.createElement('div');
        tsEl.className = 'turn-time';
        tsEl.textContent = formatted;
        if (typeof el.insertBefore === 'function' && el.firstChild) {
          el.insertBefore(tsEl, el.firstChild);
        } else if (Array.isArray(el.children)) {
          tsEl.parentNode = el;
          el.children.unshift(tsEl);
        } else {
          el.appendChild(tsEl);
        }
      }
    } else if (existing) {
      existing.remove();
    }
  }
}

function formatRelativeTime(iso) {
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  if (diff < 60e3) return 'just now';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)}m ago`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)}h ago`;
  if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)}d ago`;
  return dateFmt ? dateFmt.format(d) : d.toLocaleDateString();
}

let historyOverlay = null;

function dateGroupLabel(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return 'Earlier';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startOfToday) return 'Today';
  if (t >= startOfToday - 86400e3) return 'Yesterday';
  if (t >= startOfToday - 7 * 86400e3) return 'This week';
  if (t >= startOfToday - 30 * 86400e3) return 'This month';
  return 'Earlier';
}

function openHistoryOverlay() {
  const overlay = ensureHistoryOverlay();
  if (historyOpen) return;
  previousFocusEl = document.activeElement || $('history') || inputEl;
  historyOpen = true;
  if (typeof overlay.showModal === 'function') {
    overlay.classList.remove('hidden');
    if (!overlay.open) {
      try { overlay.showModal(); } catch (_) { overlay.classList.remove('hidden'); }
    }
  } else {
    overlay.classList.remove('hidden');
  }
  const search = overlay.querySelector('.history-search');
  if (search && typeof search.focus === 'function') search.focus();
}

function restoreHistoryFocus() {
  const target = previousFocusEl;
  previousFocusEl = null;
  if (target && typeof target.focus === 'function') {
    target.focus();
  }
}

function closeHistoryOverlay() {
  historyOpen = false;
  pendingHistoryFocus = null;
  if (historySearchTimer) { clearTimeout(historySearchTimer); historySearchTimer = null; }
  if (historyOverlay) {
    if (typeof historyOverlay.close === 'function' && historyOverlay.open) {
      try { historyOverlay.close(); } catch (_) { /* ignore */ }
    }
    historyOverlay.classList.add('hidden');
  }
  restoreHistoryFocus();
}

function ensureHistoryOverlay() {
  if (historyOverlay) return historyOverlay;
  historyOverlay = document.createElement('dialog');
  historyOverlay.className = 'history-panel hidden';
  historyOverlay.setAttribute('aria-labelledby', 'history-dialog-title');
  if (typeof historyOverlay.showModal !== 'function') {
    historyOverlay.setAttribute('role', 'dialog');
    historyOverlay.setAttribute('aria-modal', 'true');
  }
  historyOverlay.innerHTML = `
    <div class="history-head">
      <h2 id="history-dialog-title" class="history-title-main">Conversations</h2>
      <button class="history-close icon" type="button" title="Close" aria-label="Close conversations">✕</button>
    </div>
    <input class="history-search" type="text" placeholder="Search conversations…" aria-label="Search conversations" autofocus />
    <div class="history-list"></div>`;
  document.body.appendChild(historyOverlay);
  const closeBtn = historyOverlay.querySelector('.history-close');
  if (closeBtn) closeBtn.addEventListener('click', closeHistoryOverlay);
  historyOverlay.addEventListener('close', () => {
    historyOpen = false;
    pendingHistoryFocus = null;
    if (historySearchTimer) { clearTimeout(historySearchTimer); historySearchTimer = null; }
    historyOverlay.classList.add('hidden');
    restoreHistoryFocus();
  });
  const search = historyOverlay.querySelector('.history-search');
  if (search) {
    search.addEventListener('input', () => {
      historyQuery = search.value.trim().toLowerCase();
      if (historySearchTimer) clearTimeout(historySearchTimer);
      historySearchTimer = setTimeout(() => {
        historySearchTimer = null;
        if (!historyOpen) return;
        renderHistoryEntries(historyCache);
      }, 120);
    });
  }
  return historyOverlay;
}

function renderHistoryEntries(entries) {
  historyCache = entries || [];
  const overlay = ensureHistoryOverlay();
  if (!historyOpen) openHistoryOverlay();
  const list = overlay.querySelector('.history-list');
  if (!list) return;
  list.innerHTML = '';
  let filtered = historyCache;
  if (historyQuery) {
    filtered = historyCache.filter((e) =>
      `${e.title || ''} ${e.preview || ''}`.toLowerCase().includes(historyQuery));
  }
  if (!filtered.length) {
    list.innerHTML = '<div class="history-empty">No matching conversations.</div>';
    if (pendingHistoryFocus) {
      pendingHistoryFocus = null;
      const search = overlay.querySelector('.history-search');
      if (search && typeof search.focus === 'function') search.focus();
    }
    return;
  }

  const frag = typeof document.createDocumentFragment === 'function'
    ? document.createDocumentFragment()
    : list;
  let currentGroup = null;
  const rowButtons = [];

  for (let rowIdx = 0; rowIdx < filtered.length; rowIdx++) {
    const e = filtered[rowIdx];
    const entryTitle = e.title || 'Untitled';
    const group = e.pinned ? '📌 Pinned' : dateGroupLabel(e.updatedAt);
    if (group !== currentGroup) {
      currentGroup = group;
      const head = document.createElement('div');
      head.className = 'history-group';
      head.textContent = group;
      frag.appendChild(head);
    }
    const row = document.createElement('div');
    row.className = 'history-row' + (e.pinned ? ' pinned' : '');
    row.dataset.id = e.id;
    const title = document.createElement('div');
    title.className = 'history-title';
    title.textContent = entryTitle;
    title.title = entryTitle;
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const metaText = `${formatRelativeTime(e.updatedAt)}${e.preview ? ' · ' + e.preview : ''}`;
    meta.textContent = metaText;
    meta.title = metaText;
    const actions = document.createElement('div');
    actions.className = 'history-actions';

    const mk = (label, cls, titleAttr, ariaLabel, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = label;
      b.title = titleAttr;
      b.setAttribute('aria-label', ariaLabel);
      b.dataset.id = e.id;
      b.addEventListener('click', fn);
      return b;
    };

    const openBtn = mk('Open', 'history-load', 'Load this conversation', `Open ${entryTitle}`, () => {
      post({ type: 'loadHistory', id: e.id });
      closeHistoryOverlay();
    });
    const forkBtn = mk('Fork', 'history-fork', 'Duplicate into a new seeded session', `Fork ${entryTitle}`, () => {
      post({ type: 'forkHistory', id: e.id });
      closeHistoryOverlay();
    });
    const exportBtn = mk('Export', 'history-export', 'Export as Markdown', `Export ${entryTitle}`, () => {
      post({ type: 'exportHistory', id: e.id });
    });
    const pinLabel = e.pinned ? 'Unpin' : 'Pin';
    const pinBtn = mk(pinLabel, 'history-pin', e.pinned ? 'Unpin conversation' : 'Pin conversation', `${pinLabel} ${entryTitle}`, () => {
      pendingHistoryFocus = { id: e.id, cls: 'history-pin', fallbackIdx: rowIdx };
      post({ type: 'togglePinHistory', id: e.id });
    });

    const delBtn = mk('Delete', 'history-del', 'Delete conversation', `Delete ${entryTitle}`, () => {
      // Inline two-step confirmation so accidental clicks never wipe history.
      actions.innerHTML = '';
      const confirmBtn = mk('Confirm delete', 'history-del history-confirm', 'Confirm deletion', `Confirm delete ${entryTitle}`, () => {
        pendingHistoryFocus = { id: null, cls: 'history-load', fallbackIdx: rowIdx };
        post({ type: 'deleteHistory', id: e.id });
        historyCache = historyCache.filter((x) => x.id !== e.id);
        renderHistoryEntries(historyCache);
      });
      const cancelBtn = mk('Cancel', 'history-cancel', 'Cancel deletion', `Cancel delete ${entryTitle}`, () => {
        actions.innerHTML = '';
        actions.append(openBtn, forkBtn, exportBtn, pinBtn, delBtn);
        if (typeof delBtn.focus === 'function') delBtn.focus();
      });
      actions.append(confirmBtn, cancelBtn);
      if (typeof confirmBtn.focus === 'function') confirmBtn.focus();
    });

    actions.append(openBtn, forkBtn, exportBtn, pinBtn, delBtn);
    rowButtons.push({ id: e.id, openBtn, pinBtn, delBtn });

    const text = document.createElement('div');
    text.className = 'history-text';
    text.append(title, meta);
    row.append(text, actions);
    frag.appendChild(row);
  }

  if (frag !== list) list.appendChild(frag);

  if (pendingHistoryFocus) {
    const req = pendingHistoryFocus;
    pendingHistoryFocus = null;
    let targetBtn = null;
    if (req.id) {
      const match = rowButtons.find((r) => r.id === req.id);
      if (match) targetBtn = req.cls === 'history-pin' ? match.pinBtn : match.openBtn;
    }
    if (!targetBtn && rowButtons.length) {
      const idx = Math.min(Math.max(0, req.fallbackIdx || 0), rowButtons.length - 1);
      targetBtn = rowButtons[idx].openBtn;
    }
    if (targetBtn && typeof targetBtn.focus === 'function') {
      targetBtn.focus();
    } else {
      const search = overlay.querySelector('.history-search');
      if (search && typeof search.focus === 'function') search.focus();
    }
  }
}

function flushMarkdown() {
  if (!turn) return;
  if (turn.mdRaf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(turn.mdRaf);
    turn.mdRaf = 0;
  }
  if (turn.mdThrottleTimer) {
    clearTimeout(turn.mdThrottleTimer);
    turn.mdThrottleTimer = null;
  }
  if (turn.mdDirty && turn.textEl) {
    turn.mdDirty = false;
    turn.lastRenderedLen = turn.textBuf.length;
    turn.lastMdRenderAt = Date.now();
    turn.textEl.innerHTML = md(turn.textBuf);
    scrollDown();
  }
}

function scheduleMarkdownRender() {
  if (!turn || !turn.textEl) return;
  turn.mdDirty = true;
  // During transcript/delta replay, defer md() until block/replay flush (avoids O(N^2) re-parsing).
  if (replayingTranscript) return;
  if (typeof requestAnimationFrame !== 'function') {
    flushMarkdown();
    return;
  }
  // Throttle full-buffer re-renders on large streaming outputs.
  const len = turn.textBuf.length;
  const throttleMs = len > 20000 ? 160 : (len > 4000 ? 80 : 0);
  if (throttleMs > 0) {
    const elapsed = Date.now() - (turn.lastMdRenderAt || 0);
    if (elapsed < throttleMs) {
      if (!turn.mdThrottleTimer) {
        turn.mdThrottleTimer = setTimeout(() => {
          if (!turn) return;
          turn.mdThrottleTimer = null;
          flushMarkdown();
        }, throttleMs - elapsed);
      }
      return;
    }
  }
  if (!turn.mdRaf) {
    turn.mdRaf = requestAnimationFrame(() => {
      if (!turn) return;
      turn.mdRaf = 0;
      if (turn.mdDirty && turn.textEl) {
        turn.mdDirty = false;
        if (turn.lastRenderedLen !== turn.textBuf.length) {
          turn.lastRenderedLen = turn.textBuf.length;
          turn.lastMdRenderAt = Date.now();
          turn.textEl.innerHTML = md(turn.textBuf);
        }
        scrollDown();
      }
    });
  }
}

function flushThinking() {
  if (!turn) return;
  if (turn.thinkingRaf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(turn.thinkingRaf);
    turn.thinkingRaf = 0;
  }
  if (turn.thinkingDirty && turn.traceEl) {
    turn.thinkingDirty = false;
    turn.traceEl.textContent = turn.thinkingBuf;
    scrollDown();
  }
}

function scheduleThinkingRender() {
  if (!turn || !turn.traceEl) return;
  turn.thinkingDirty = true;
  if (replayingTranscript) return;
  if (typeof requestAnimationFrame !== 'function') {
    flushThinking();
    return;
  }
  if (!turn.thinkingRaf) {
    turn.thinkingRaf = requestAnimationFrame(() => {
      if (!turn) return;
      turn.thinkingRaf = 0;
      if (turn.thinkingDirty && turn.traceEl) {
        turn.thinkingDirty = false;
        turn.traceEl.textContent = turn.thinkingBuf;
        scrollDown();
      }
    });
  }
}

function clearWaiting() {
  if (turn && turn.waitingEl) {
    turn.waitingEl.remove();
    turn.waitingEl = null;
  }
}

function settleInFlightTools(statusLabel) {
  if (!turn || !turn.tools) return;
  for (const card of turn.tools.values()) {
    const isFinished = card.classList.contains('ok') || card.classList.contains('fail');
    const head = card.querySelector('.toolhead');
    const spinner = head && head.querySelector('.spinner');
    if (spinner) spinner.remove();
    if (!isFinished) {
      card.classList.add('fail');
      const stateEl = head && head.querySelector('.toolstate');
      if (stateEl) stateEl.textContent = statusLabel || 'interrupted';
    }
  }
}

function closeTurn() {
  flushMarkdown();
  flushThinking();
  clearWaiting();
  settleInFlightTools('interrupted');
  turn = null;
}

function beginTurn(ev) {
  closeTurn();
  clearWelcome();
  clearSendPending();
  lastTurnFailedOrCancelled = false;
  stick = true;
  const el = document.createElement('div');
  el.className = 'turn';
  el.dataset.timestamp = ev.timestamp || '';
  const bubble = document.createElement('div');
  bubble.className = 'bubble user';
  const promptText = ev.prompt || '';
  if (promptText) {
    lastPrompt = promptText;
    const speaker = document.createElement('span');
    speaker.className = 'visually-hidden';
    speaker.textContent = 'You: ';
    const promptBody = document.createElement('span');
    promptBody.className = 'prompt-text';
    promptBody.textContent = promptText;
    bubble.append(speaker, promptBody);
    const ts = formatTurnTimestamp(ev.timestamp, state.timestamps || 'off');
    if (ts) {
      const tsEl = document.createElement('div');
      tsEl.className = 'turn-time';
      tsEl.textContent = ts;
      el.appendChild(tsEl);
    }
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'edit-prompt';
    editBtn.title = 'Copy this prompt to the composer to edit and resend';
    editBtn.setAttribute('aria-label', 'Edit and resend prompt');
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', () => {
      inputEl.value = promptText;
      autosize();
      vscode.setState({ draft: inputEl.value });
      inputEl.focus();
    });
    bubble.appendChild(editBtn);
  } else bubble.classList.add('hidden');
  const assistant = document.createElement('div');
  assistant.className = 'assistant';
  const assistantSpeaker = document.createElement('span');
  assistantSpeaker.className = 'visually-hidden';
  assistantSpeaker.textContent = 'Grok: ';
  assistant.appendChild(assistantSpeaker);
  let waitingEl = null;
  if (!replayingTranscript) {
    waitingEl = document.createElement('div');
    waitingEl.className = 'waiting';
    waitingEl.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Waiting for Grok…</span>';
    assistant.appendChild(waitingEl);
  }
  el.append(bubble, assistant);
  transcriptEl.appendChild(el);
  turn = {
    el,
    assistant,
    prompt: promptText,
    waitingEl,
    textEl: null,
    textBuf: '',
    lastRenderedLen: -1,
    lastMdRenderAt: 0,
    mdDirty: false,
    mdRaf: 0,
    mdThrottleTimer: null,
    thinkingEl: null,
    traceEl: null,
    thinkingBuf: '',
    thinkingDirty: false,
    thinkingRaf: 0,
    tools: new Map(),
    seq: 0,
  };
  scrollDown(true);
}

function ensureText() {
  if (!turn) beginTurn({ prompt: '' });
  clearWaiting();
  if (!turn.textEl) {
    turn.textEl = document.createElement('div');
    turn.textEl.className = 'text';
    turn.assistant.appendChild(turn.textEl);
  }
  return turn.textEl;
}

function finishActiveThinking() {
  if (turn && turn.thinkingEl) {
    flushThinking();
    const sum = turn.thinkingEl.querySelector('summary');
    if (sum) sum.textContent = 'Thought process';
    turn.thinkingEl.open = false;
    turn.thinkingEl = null;
    turn.traceEl = null;
    turn.thinkingBuf = '';
  }
}

function ensureThinking() {
  if (!turn) beginTurn({ prompt: '' });
  clearWaiting();
  if (!turn.thinkingEl) {
    flushMarkdown();
    turn.textEl = null;
    turn.textBuf = '';
    turn.lastRenderedLen = -1;
    const details = document.createElement('details');
    details.className = 'thinking';
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = 'Thinking…';
    const trace = document.createElement('div');
    trace.className = 'trace';
    details.append(summary, trace);
    turn.assistant.appendChild(details);
    turn.thinkingEl = details;
    turn.traceEl = trace;
    turn.thinkingBuf = '';
  }
  return turn.traceEl;
}

function extractFilePath(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of ['file_path', 'target_file', 'path']) {
    if (typeof args[key] === 'string' && args[key]) return args[key];
  }
  return null;
}

function formatArgs(args) {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return args;
  const priority = ['command', 'path', 'file_path', 'target_file', 'query', 'pattern', 'url'];
  for (const key of priority) {
    if (typeof args[key] === 'string') {
      const extra = Object.keys(args).filter((k) => k !== key);
      const rest = extra.length ? '\n' + JSON.stringify(Object.fromEntries(extra.map((k) => [k, args[k]])), null, 1) : '';
      return args[key] + rest;
    }
  }
  try { return JSON.stringify(args, null, 1); } catch (_) { return String(args); }
}

function diffInfo(name, args) {
  if (!args || typeof args !== 'object') return null;
  const file = extractFilePath(args);
  const lower = String(name || '').toLowerCase();
  if (lower === 'edit') {
    const oldS = args.old_string ?? args.oldText ?? args.old_str;
    const newS = args.new_string ?? args.newText ?? args.new_str;
    if (oldS != null || newS != null) return { file, oldS: String(oldS ?? ''), newS: String(newS ?? '') };
  }
  if (lower === 'write') {
    const content = args.content ?? args.new_content ?? args.contents;
    if (content != null) return { file, content: String(content) };
  }
  return null;
}

function makeOpenFileButton(filePath, extraClass, lineNum) {
  const canOpen = !(state.capabilities && state.capabilities.openFile === false);
  const labelTarget = lineNum ? `${filePath}:${lineNum}` : filePath;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = extraClass ? `diffopen ${extraClass}` : 'diffopen';
  btn.textContent = canOpen ? 'Open file' : 'Copy path';
  btn.title = canOpen ? `Open ${labelTarget}` : `Copy path ${labelTarget}`;
  btn.setAttribute('aria-label', canOpen ? `Open file ${labelTarget}` : `Copy path ${labelTarget}`);
  btn.addEventListener('click', () => {
    if (canOpen) {
      post({ type: 'openFile', path: filePath, ...(lineNum ? { line: lineNum } : {}) });
    } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(labelTarget).then(() => {
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy path'; }, 1200);
      }).catch(() => post({ type: 'openFile', path: filePath, ...(lineNum ? { line: lineNum } : {}) }));
    } else {
      post({ type: 'openFile', path: filePath, ...(lineNum ? { line: lineNum } : {}) });
    }
  });
  return btn;
}

function toolCard(id, name, args) {
  if (!turn) beginTurn({ prompt: '' });
  clearWaiting();
  flushMarkdown();
  finishActiveThinking();
  const card = document.createElement('div');
  card.className = 'tool';
  card.innerHTML = `
    <div class="toolhead"><span class="spinner" aria-hidden="true"></span><span class="toolname">${esc(name)}</span><span class="toolstate">running</span></div>
    <div class="toolargs"></div>`;
  const d = diffInfo(name, args);
  if (d) {
    const argsEl = card.querySelector('.toolargs');
    if (argsEl) argsEl.remove();
    const wrap = document.createElement('div');
    wrap.className = 'diff';
    const head = document.createElement('div');
    head.className = 'diffhead';
    const pathEl = document.createElement('span');
    pathEl.className = 'diffpath';
    pathEl.textContent = d.file || '(unknown file)';
    if (d.file) pathEl.title = d.file;
    head.appendChild(pathEl);
    if (d.file) head.appendChild(makeOpenFileButton(d.file));
    wrap.appendChild(head);
    const body = document.createElement('div');
    body.className = 'diffbody';
    body.setAttribute('tabindex', '0');
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', d.file ? `File diff for ${d.file}` : 'File diff');
    const oldLines = (d.oldS != null && d.oldS !== '') ? d.oldS.split('\n') : [];
    const contentLines = d.content != null ? d.content.split('\n') : null;
    const newLines = (contentLines == null && d.newS != null) ? d.newS.split('\n') : [];
    const isTruncated = oldLines.length > 20
      || (contentLines && contentLines.length > 15)
      || newLines.length > 20;
    const totalHidden = Math.max(0, oldLines.length - 20)
      + (contentLines ? Math.max(0, contentLines.length - 15) : Math.max(0, newLines.length - 20));
    let expanded = false;

    const addLine = (text, cls) => {
      const l = document.createElement('div');
      l.className = cls;
      l.textContent = text;
      body.appendChild(l);
    };
    const renderDiffLines = () => {
      body.textContent = '';
      if (oldLines.length) {
        const shown = expanded ? oldLines : oldLines.slice(0, 20);
        for (const line of shown) addLine('- ' + line, 'del');
        if (!expanded && oldLines.length > 20) addLine('- … ' + (oldLines.length - 20) + ' more lines', 'del muted');
      }
      if (contentLines != null) {
        const shown = expanded ? contentLines : contentLines.slice(0, 15);
        for (const line of shown) addLine('+ ' + line, 'add');
        if (!expanded && contentLines.length > 15) addLine('+ … ' + (contentLines.length - 15) + ' more lines', 'add muted');
      } else if (newLines.length) {
        const shown = expanded ? newLines : newLines.slice(0, 20);
        for (const line of shown) addLine('+ ' + line, 'add');
        if (!expanded && newLines.length > 20) addLine('+ … ' + (newLines.length - 20) + ' more lines', 'add muted');
      }
    };
    renderDiffLines();
    wrap.appendChild(body);
    if (isTruncated) {
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'diff-expand';
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.textContent = `Show ${totalHidden} more line${totalHidden === 1 ? '' : 's'}`;
      expandBtn.addEventListener('click', () => {
        expanded = !expanded;
        expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        expandBtn.textContent = expanded
          ? 'Show fewer lines'
          : `Show ${totalHidden} more line${totalHidden === 1 ? '' : 's'}`;
        renderDiffLines();
      });
      wrap.appendChild(expandBtn);
    }
    card.appendChild(wrap);
  } else {
    const argsEl = card.querySelector('.toolargs');
    if (argsEl) argsEl.textContent = formatArgs(args);
    const file = extractFilePath(args);
    if (file && String(name || '').toLowerCase() === 'read') {
      const head = card.querySelector('.toolhead');
      if (head) head.appendChild(makeOpenFileButton(file, 'tool-open'));
    }
  }
  turn.assistant.appendChild(card);
  const key = id || `tool-${++turn.seq}`;
  turn.tools.set(key, card);
  turn.textEl = null;
  turn.textBuf = '';
  turn.lastRenderedLen = -1;
  scrollDown();
  return card;
}

function finishTool(ev) {
  let card = turn && ev.id && turn.tools.get(ev.id);
  if (!card) card = toolCard(ev.id, ev.name || 'Tool', {});
  const head = card.querySelector('.toolhead');
  const spinner = head && head.querySelector('.spinner');
  if (spinner) spinner.remove();
  const stateEl = head && head.querySelector('.toolstate');
  const ok = ev.ok === true;
  const failed = ev.ok === false;
  card.classList.toggle('ok', ok);
  card.classList.toggle('fail', failed);
  if (stateEl) stateEl.textContent = ok ? 'done' : failed ? 'failed' : 'completed';
  if (ev.result) {
    const details = document.createElement('details');
    details.className = 'toolresult';
    const summary = document.createElement('summary');
    summary.textContent = failed ? 'error output' : 'output';
    const pre = document.createElement('pre');
    pre.setAttribute('tabindex', '0');
    pre.setAttribute('role', 'region');
    pre.setAttribute('aria-label', failed ? 'Tool error output' : 'Tool output');
    pre.textContent = ev.result;
    details.append(summary, pre);
    card.appendChild(details);
  }
  scrollDown();
}

function addMeta(ev) {
  if (!turn) return;
  const meta = document.createElement('div');
  meta.className = 'meta';
  const bits = [];
  if (typeof ev.durationMs === 'number') bits.push(`${(ev.durationMs / 1000).toFixed(1)}s`);
  if (typeof ev.costUsd === 'number') bits.push(`$${ev.costUsd.toFixed(4)}`);
  if (ev.usage) {
    const inp = ev.usage.input_tokens ?? ev.usage.inputTokens;
    const out = ev.usage.output_tokens ?? ev.usage.outputTokens;
    if (inp !== undefined || out !== undefined) bits.push(`tokens ${(inp ?? '?').toLocaleString()} in / ${(out ?? '?').toLocaleString()} out`);
  }
  if (ev.stopReason) bits.push(String(ev.stopReason));
  if (!bits.length) return;
  meta.textContent = bits.join(' · ');
  turn.assistant.appendChild(meta);
  scrollDown();
}

function addError(message, action, retryPrompt) {
  if (!turn) beginTurn({ prompt: '' });
  clearWaiting();
  flushMarkdown();
  const promptToRetry = retryPrompt || (turn && turn.prompt) || lastPrompt;
  const box = document.createElement('div');
  box.className = 'errorcard';
  // Only set role="alert" on live errors (never during transcript/delta replay),
  // and do NOT duplicate into #srStatus (avoids double live announcements).
  if (!replayingTranscript) {
    box.setAttribute('role', 'alert');
  }
  const msgEl = document.createElement('div');
  msgEl.className = 'errortext';
  msgEl.textContent = message || 'Unknown error';
  box.appendChild(msgEl);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (action === 'signIn') {
      btn.textContent = 'Sign in';
      btn.addEventListener('click', () => post({ type: 'signIn' }));
    } else if (action === 'trust') {
      btn.textContent = 'Manage Trust';
      btn.addEventListener('click', () => post({ type: 'manageTrust' }));
    } else {
      btn.textContent = 'Open settings';
      btn.addEventListener('click', () => post({ type: 'openSettings' }));
    }
    box.appendChild(btn);
  }
  if (promptToRetry) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'retrybtn';
    retry.textContent = 'Retry';
    retry.title = 'Put this prompt back in the composer to edit and resend';
    retry.addEventListener('click', () => {
      inputEl.value = promptToRetry;
      autosize();
      vscode.setState({ draft: inputEl.value });
      inputEl.focus();
    });
    box.appendChild(retry);
  }
  turn.assistant.appendChild(box);
  scrollDown();
}

function parseSearchLinesClient(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(-?\d+(?:\.\d+)?)\s+(.+?):(\d+)(?:-(\d+))?\s*$/);
    if (!m) continue;
    const score = Number(m[1]);
    const file = String(m[2] || '').trim();
    const startLine = Math.max(1, Number(m[3]) || 1);
    const endLine = Math.max(startLine, Number(m[4]) || startLine);
    let preview = '';
    if (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !/^-?\d+(?:\.\d+)?\s+.+?:\d+/.test(lines[i + 1])) {
      preview = lines[i + 1].trim();
      i += 1;
    }
    items.push({ score: Number.isFinite(score) ? score : 0, file, startLine, endLine, preview });
  }
  return items;
}

function buildSearchResultRow(item) {
  const row = document.createElement('div');
  row.className = 'code-result-item';
  const head = document.createElement('div');
  head.className = 'code-result-head';
  const scoreEl = document.createElement('span');
  scoreEl.className = 'code-result-score';
  scoreEl.textContent = Number.isFinite(Number(item.score)) ? Number(item.score).toFixed(3) : '0.000';
  const loc = item.endLine && item.endLine !== item.startLine
    ? `${item.file}:${item.startLine}-${item.endLine}`
    : `${item.file}:${item.startLine || 1}`;
  const canOpen = !(state.capabilities && state.capabilities.openFile === false);
  const pathBtn = document.createElement('button');
  pathBtn.type = 'button';
  pathBtn.className = 'code-result-path';
  pathBtn.textContent = loc;
  pathBtn.title = canOpen ? `Open ${loc}` : `Copy ${loc}`;
  pathBtn.setAttribute('aria-label', canOpen ? `Open ${loc}` : `Copy path ${loc}`);
  pathBtn.addEventListener('click', () => {
    if (canOpen) {
      post({ type: 'openFile', path: item.file, line: item.startLine || 1 });
    } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(`${item.file}:${item.startLine || 1}`).then(() => {
        pathBtn.textContent = `Copied ${loc}`;
        setTimeout(() => { pathBtn.textContent = loc; }, 1200);
      }).catch(() => post({ type: 'openFile', path: item.file, line: item.startLine || 1 }));
    } else {
      post({ type: 'openFile', path: item.file, line: item.startLine || 1 });
    }
  });
  head.append(scoreEl, pathBtn);
  row.appendChild(head);
  if (item.preview) {
    const prev = document.createElement('div');
    prev.className = 'code-result-preview';
    prev.textContent = item.preview;
    row.appendChild(prev);
  }
  return row;
}

function addNotice(text, opts) {
  const note = document.createElement('div');
  const parsed = (opts && Array.isArray(opts.results) && opts.results.length)
    ? opts.results
    : ((opts && opts.isSearch) ? parseSearchLinesClient(text) : []);
  if (parsed.length > 0) {
    note.className = 'notice notice-search';
    for (const item of parsed) {
      note.appendChild(buildSearchResultRow(item));
    }
  } else {
    note.className = (opts && opts.isSearch) ? 'notice notice-search' : 'notice';
    note.textContent = text;
  }
  if (!turn) {
    transcriptEl.appendChild(note);
  } else {
    turn.assistant.appendChild(note);
  }
  if (text) announce(text);
  scrollDown();
}

function renderEvent(ev) {
  if (!ev || !ev.kind) return;
  switch (ev.kind) {
    case 'turn_start':
      beginTurn(ev);
      break;
    case 'system':
      if (ev.sessionId && sessionLabel) {
        sessionLabel.textContent = `session ${String(ev.sessionId).slice(0, 8)}`;
        sessionLabel.title = `Session ${ev.sessionId}`;
      }
      break;
    case 'thinking_delta': {
      if (!state.showThinking) break;
      ensureThinking();
      turn.thinkingBuf += ev.text;
      scheduleThinkingRender();
      break;
    }
    case 'thinking_done':
      finishActiveThinking();
      break;
    case 'text': {
      finishActiveThinking();
      ensureText();
      turn.textBuf += (turn.textBuf ? '\n\n' : '') + ev.text;
      scheduleMarkdownRender();
      break;
    }
    case 'text_delta': {
      finishActiveThinking();
      ensureText();
      turn.textBuf += ev.text;
      scheduleMarkdownRender();
      break;
    }
    case 'tool_start':
      currentToolName = String(ev.name || 'tool').replace(/\s+/g, ' ').trim().slice(0, 80) || 'tool';
      paintNowBar();
      toolCard(ev.id, ev.name, ev.args);
      break;
    case 'tool_end':
      currentToolName = '';
      finishTool(ev);
      paintNowBar();
      break;
    case 'result':
      clearWaiting();
      flushMarkdown();
      finishActiveThinking();
      if (ev.ok === false) {
        lastTurnFailedOrCancelled = true;
        const errDetail = String(ev.text || (Array.isArray(ev.errors) && ev.errors.join('\n')) || 'Turn failed.');
        const action = ev.action || (SIGNED_OUT_RE.test(errDetail) ? 'signIn' : null);
        addError(errDetail, action);
      }
      addMeta(ev);
      break;
    case 'turn_error':
      currentToolName = '';
      clearSendPending();
      lastTurnFailedOrCancelled = true;
      settleInFlightTools('interrupted');
      addError(ev.message, ev.action, ev.retryPrompt);
      paintNowBar();
      break;
    case 'turn_end':
      currentToolName = '';
      clearSendPending();
      clearWaiting();
      flushMarkdown();
      finishActiveThinking();
      if (ev.cancelled) {
        lastTurnFailedOrCancelled = true;
        settleInFlightTools('cancelled');
        addNotice('stopped');
        announce('Turn stopped.');
      } else if ((typeof ev.code === 'number' && ev.code !== 0) || ev.signal) {
        lastTurnFailedOrCancelled = true;
        settleInFlightTools('interrupted');
      } else {
        settleInFlightTools('interrupted');
        if (!lastTurnFailedOrCancelled) announce('Response finished.');
      }
      paintNowBar();
      break;
    case 'addNotice':
      clearSendPending();
      addNotice(ev.text || '', ev);
      break;
    default:
      break;
  }
}

// ---- minimal markdown (inline-code safe, linear link regex) ----
function inline(s) {
  const codeSpans = [];
  let t = esc(s).replace(/`([^`\n]+)`/g, (_, c) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${c}</code>`);
    return `\x00C${idx}\x00`;
  });
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  t = t.replace(/\[([^\]\[\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" data-href="$2" title="$2" rel="noopener noreferrer">$1</a>');
  t = t.replace(/\x00C(\d+)\x00/g, (_, i) => codeSpans[Number(i)] || '');
  return t;
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function mdBlocks(text) {
  const lines = String(text).split(/\r?\n/);
  let html = '';
  let para = [];
  let list = null;
  let quote = [];
  const flushPara = () => { if (para.length) { html += `<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`; para = []; } };
  const flushList = () => { if (list) { html += `<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`; list = null; } };
  const flushQuote = () => { if (quote.length) { html += `<blockquote>${inline(quote.join(' '))}</blockquote>`; quote = []; } };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim()) { flushPara(); flushList(); flushQuote(); continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flushPara(); flushList(); flushQuote(); html += '<hr>'; continue; }
    if (line.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) {
      flushPara(); flushList(); flushQuote();
      const headers = splitTableRow(line);
      idx += 2;
      const rows = [];
      while (idx < lines.length && lines[idx].trim() && lines[idx].includes('|')) {
        rows.push(splitTableRow(lines[idx]));
        idx++;
      }
      idx--;
      html += '<div class="tablewrap" tabindex="0" role="region" aria-label="Data table"><table><thead><tr>'
        + headers.map((h) => `<th scope="col">${inline(h)}</th>`).join('')
        + '</tr></thead><tbody>'
        + rows.map((r) => '<tr>' + headers.map((_, ci) => `<td>${inline(r[ci] || '')}</td>`).join('') + '</tr>').join('')
        + '</tbody></table></div>';
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const bq = line.match(/^>\s?(.*)$/);
    if (h) { flushPara(); flushList(); flushQuote(); const lvl = Math.min(h[1].length + 1, 4); html += `<h${lvl}>${inline(h[2])}</h${lvl}>`; continue; }
    if (ul) { flushPara(); flushQuote(); if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(ul[1]); continue; }
    if (ol) { flushPara(); flushQuote(); if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(ol[1]); continue; }
    if (bq) { flushPara(); flushList(); quote.push(bq[1]); continue; }
    flushList(); flushQuote(); para.push(line);
  }
  flushPara(); flushList(); flushQuote();
  return html;
}

function codeBlock(raw) {
  const m = raw.match(/^([\w.+#-]*)\r?\n([\s\S]*)$/);
  const lang = m ? m[1] : '';
  const code = (m ? m[2] : raw).replace(/\n$/, '');
  const label = lang ? `Code block (${lang})` : 'Code block';
  return `<div class="code"><div class="codehead"><span>${esc(lang || 'text')}</span><button type="button" class="copy">Copy</button></div><pre tabindex="0" role="region" aria-label="${esc(label)}"><code>${esc(code)}</code></pre></div>`;
}

function md(src) {
  const segs = String(src).split(/```/);
  let out = '';
  for (let i = 0; i < segs.length; i += 1) {
    out += i % 2 === 1 ? codeBlock(segs[i]) : mdBlocks(segs[i]);
  }
  return out;
}

// ---- wiring ----
transcriptEl.addEventListener('click', (e) => {
  const copyBtn = e.target.closest('.copy');
  if (copyBtn) {
    const code = copyBtn.closest('.code').querySelector('pre code');
    navigator.clipboard.writeText(code ? code.textContent : '').then(() => {
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    }).catch(() => {});
    return;
  }
  const link = e.target.closest('a[data-href]');
  if (link) {
    e.preventDefault();
    post({ type: 'openExternal', href: link.getAttribute('data-href') });
  }
});

function autosize() {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + 'px';
}

// ---- slash-command suggestions (ARIA combobox + listbox) ----
const DEFAULT_SLASH_COMMANDS = [
  { cmd: '/plan', aliases: [], desc: 'Plan the work, then carry it out in this turn', argsHint: '[task]', needsArg: false, builtin: true, steerKind: 'plan' },
  { cmd: '/deep-planning', aliases: ['/deepplan'], desc: 'Inspect carefully, then finish the work in this turn', argsHint: '[task]', needsArg: false, builtin: true, steerKind: 'deep-planning' },
  { cmd: '/review', aliases: [], desc: 'Review the current work and fix the problems found', argsHint: '[target]', needsArg: false, builtin: true, steerKind: 'review' },
  { cmd: '/review-team', aliases: [], desc: 'Review correctness, security, and tests, then fix clear problems', argsHint: '[target]', needsArg: false, builtin: true, steerKind: 'review-team' },
  { cmd: '/boost', aliases: [], desc: 'Keep working until the task is done or truly blocked', argsHint: '[task]', needsArg: false, builtin: true, steerKind: 'boost' },
  { cmd: '/search', aliases: [], desc: 'Search the workspace in the local code index', argsHint: '<question>', needsArg: true, builtin: true },
  { cmd: '/mcp', aliases: [], desc: 'List MCP servers configured for Grok', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/context-window', aliases: [], desc: 'Show context window size and usage', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/usage', aliases: ['/cost'], desc: 'Show session token and cost totals', argsHint: '[session-id]', needsArg: false, builtin: true },
  { cmd: '/settings', aliases: ['/config', '/preferences', '/prefs'], desc: 'Open settings panel', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/history', aliases: [], desc: 'Open conversation history list', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/login', aliases: [], desc: 'Log in or re-authenticate', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/logout', aliases: [], desc: 'Log out', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/privacy', aliases: [], desc: 'Show privacy and data retention info', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/timestamps', aliases: [], desc: 'Set timestamp display (off|minimal|on)', argsHint: '<off|minimal|on>', needsArg: true, builtin: true },
  { cmd: '/always-approve', aliases: ['/yolo'], desc: 'Auto-approve all tool executions', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/auto-review', aliases: ['/auto'], desc: 'Auto-review safe tools', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/multiline', aliases: ['/ml'], desc: 'Show multiline input hint', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/compact', aliases: [], desc: 'Summarize and continue in a fresh session', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/model', aliases: ['/m'], desc: 'Switch model (no arg = list)', argsHint: '[model-id]', needsArg: false, builtin: true },
  { cmd: '/new', aliases: [], desc: 'Start a new chat', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/export', aliases: ['/md'], desc: 'Export conversation as Markdown', argsHint: '', needsArg: false, builtin: true },
  { cmd: '/effort', aliases: [], desc: 'Set reasoning effort (low|medium|high|xhigh)', argsHint: '<low|medium|high|xhigh>', needsArg: true, builtin: true },
  { cmd: '/skills', aliases: [], desc: 'List discovered user-invocable skills', argsHint: '', needsArg: false, builtin: true },
];

let slashMenu = null;
let slashMatches = [];
let slashIndex = -1;
let slashMenuPointerActive = false;
let slashPointerResetTimer = null;
let slashBlurTimer = null;
let cmdPinned = false;

function markSlashPointerActive() {
  slashMenuPointerActive = true;
  if (slashPointerResetTimer) clearTimeout(slashPointerResetTimer);
  slashPointerResetTimer = setTimeout(() => {
    slashPointerResetTimer = null;
    slashMenuPointerActive = false;
  }, 500);
}

function findSlashEntry(cmd) {
  const low = String(cmd || '').trim().toLowerCase();
  if (!low) return null;
  return allSlashCommands().find((c) => c.cmd === low || (Array.isArray(c.aliases) && c.aliases.includes(low))) || null;
}

function commandAcceptsArgs(entryOrCmd) {
  const entry = typeof entryOrCmd === 'string' ? findSlashEntry(entryOrCmd) : entryOrCmd;
  if (!entry) return false;
  return Boolean(entry.needsArg || (typeof entry.argsHint === 'string' && entry.argsHint.trim()));
}

function selectSlashCommand(cmd) {
  slashMenuPointerActive = false;
  if (slashPointerResetTimer) { clearTimeout(slashPointerResetTimer); slashPointerResetTimer = null; }
  if (slashBlurTimer) { clearTimeout(slashBlurTimer); slashBlurTimer = null; }
  const suffix = commandAcceptsArgs(cmd) ? ' ' : '';
  inputEl.value = cmd + suffix;
  if (cmdPinned) updateSlashMenu();
  else hideSlashMenu({ force: true });
  vscode.setState({ draft: inputEl.value });
  inputEl.focus();
  autosize();
}

if (inputEl && typeof inputEl.setAttribute === 'function') {
  inputEl.setAttribute('role', 'combobox');
  inputEl.setAttribute('aria-autocomplete', 'list');
  inputEl.setAttribute('aria-expanded', 'false');
  inputEl.setAttribute('aria-haspopup', 'listbox');
  inputEl.setAttribute('aria-controls', 'slash-menu');
}

function markSlashActive() {
  if (!slashMenu) return;
  const filtering = isFilteringSlashInput(inputEl ? inputEl.value : '');
  let activeId = '';
  slashMenu.querySelectorAll('.slash-item').forEach((el, idx) => {
    const active = filtering && idx === slashIndex;
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active) {
      activeId = el.id || `slash-opt-${idx}`;
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
    }
  });
  if (inputEl && typeof inputEl.setAttribute === 'function') {
    if (filtering && activeId) inputEl.setAttribute('aria-activedescendant', activeId);
    else if (typeof inputEl.removeAttribute === 'function') inputEl.removeAttribute('aria-activedescendant');
  }
}

function ensureSlashMenu() {
  if (slashMenu && slashMenu.isConnected !== false) return slashMenu;
  const existing = typeof document.getElementById === 'function' ? document.getElementById('slash-menu') : null;
  if (existing) {
    slashMenu = existing;
  } else {
    slashMenu = document.createElement('div');
    slashMenu.id = 'slash-menu';
    slashMenu.className = 'slash-menu hidden';
    slashMenu.setAttribute('role', 'listbox');
    slashMenu.setAttribute('aria-label', 'Commands and skills');
    const host = typeof document.getElementById === 'function' ? document.getElementById('workbench') : null;
    (host || document.body).appendChild(slashMenu);
  }
  if (!slashMenu.dataset.wired) {
    slashMenu.dataset.wired = '1';
    slashMenu.addEventListener('pointerdown', markSlashPointerActive);
    slashMenu.addEventListener('mousedown', markSlashPointerActive);
    slashMenu.addEventListener('touchstart', markSlashPointerActive);
  }
  return slashMenu;
}

const CMD_SIZES = ['short', 'fit', 'tall'];
const STEER_CHIPS = new Set(['/plan', '/deep-planning', '/deepplan', '/review', '/review-team', '/boost']);
const READ_ONLY_SLASH_RE = /^\/(?:search|usage|cost|context-window)(?:\s|$)/i;
const ELEVATED_MODES = new Set(['bypassPermissions', 'acceptEdits', 'auto']);
const PROXY_HEALTH_URL = 'http://127.0.0.1:8311/healthz';
const PROXY_START_CMD = '(set -m; python3 /workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py > /tmp/embedding-proxy.log 2>&1 &)';

function syncToggleCue(toggleEl, open) {
  if (!toggleEl || typeof toggleEl.querySelector !== 'function') return;
  const cue = toggleEl.querySelector('.mcp-cue');
  if (cue) cue.textContent = open ? 'Hide' : 'Show';
}

function isTurnLaunchingSlash(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return true;
  if (READ_ONLY_SLASH_RE.test(trimmed)) return false;
  const firstWs = trimmed.search(/\s/);
  const cmd = (firstWs === -1 ? trimmed : trimmed.slice(0, firstWs)).toLowerCase();
  if (STEER_CHIPS.has(cmd)) return true;
  const entry = findSlashEntry(cmd);
  if (!entry) return true; // unknown slash falls through to CLI as a turn prompt
  if (entry.builtin === false || entry.steerKind) return true;
  return false;
}

function isNarrowViewport() {
  return typeof window !== 'undefined' && (window.innerWidth || 0) <= 640;
}

function isFilteringSlashInput(val) {
  return /^\/\S*$/.test(String(val || ''));
}

function setCmdControl(el, hidden, disabled) {
  if (!el) return;
  if (hidden) el.setAttribute('hidden', '');
  else if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
  el.disabled = Boolean(disabled);
}

let activeCmdDragCleanup = null;

function cmdHeightBounds() {
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const minH = vh <= 540 ? 68 : 100;
  const maxH = Math.max(minH + 40, Math.min(500, Math.floor(vh * 0.65)));
  return { minH, maxH };
}

function syncResizeHandleAria(heightPx) {
  const handle = $('cmdResizeHandle');
  if (!handle) return;
  const { minH, maxH } = cmdHeightBounds();
  handle.setAttribute('aria-valuemin', String(minH));
  handle.setAttribute('aria-valuemax', String(maxH));
  if (typeof heightPx === 'number' && Number.isFinite(heightPx)) {
    handle.setAttribute('aria-valuenow', String(Math.max(minH, Math.min(maxH, Math.round(heightPx)))));
  }
}

function applyCustomCmdHeight(nextPx) {
  const menu = ensureSlashMenu();
  const { minH, maxH } = cmdHeightBounds();
  const clamped = Math.max(minH, Math.min(maxH, Math.round(nextPx)));
  menu.dataset.customHeight = '1';
  menu.style.height = `${clamped}px`;
  syncResizeHandleAria(clamped);
  setCmdControl($('cmdShorter'), false, false);
  setCmdControl($('cmdTaller'), false, false);
  syncCmdChrome(true, slashMatches.length);
  return clamped;
}

function applyCmdSize(size) {
  const menu = slashMenu || (typeof document.getElementById === 'function' ? document.getElementById('slash-menu') : null);
  if (!menu) return 'fit';
  const next = CMD_SIZES.includes(size) ? size : 'fit';
  menu.dataset.size = next;
  delete menu.dataset.customHeight;
  if (menu.style) menu.style.height = '';
  syncResizeHandleAria(next === 'short' ? 160 : next === 'tall' ? 500 : 260);
  const open = menu.classList && !menu.classList.contains('hidden');
  if (open && next === 'tall') {
    setMcpOpen(false);
    setCodeOpen(false);
  }
  const shorter = $('cmdShorter');
  const taller = $('cmdTaller');
  const activeBefore = typeof document !== 'undefined' ? document.activeElement : null;
  setCmdControl(shorter, !open, !open || next === 'short');
  setCmdControl(taller, !open, !open || next === 'tall');
  if (open && activeBefore === shorter && shorter && shorter.disabled) {
    if (taller && !taller.disabled && typeof taller.focus === 'function') taller.focus();
    else if ($('cmdToggle') && typeof $('cmdToggle').focus === 'function') $('cmdToggle').focus();
  } else if (open && activeBefore === taller && taller && taller.disabled) {
    if (shorter && !shorter.disabled && typeof shorter.focus === 'function') shorter.focus();
    else if ($('cmdToggle') && typeof $('cmdToggle').focus === 'function') $('cmdToggle').focus();
  }
  return next;
}

function stepCmdSize(dir) {
  const menu = ensureSlashMenu();
  const current = CMD_SIZES.includes(menu.dataset.size) ? menu.dataset.size : 'fit';
  const idx = CMD_SIZES.indexOf(current);
  const next = CMD_SIZES[Math.max(0, Math.min(CMD_SIZES.length - 1, idx + dir))];
  applyCmdSize(next);
  syncCmdChrome(true, slashMatches.length);
}

function syncCmdChrome(open, matchCount) {
  const block = $('cmdBlock') || (typeof document.querySelector === 'function' ? document.querySelector('.cmd-block') : null);
  if (block && block.classList) block.classList.toggle('is-collapsed', !open);
  const toggle = $('cmdToggle');
  if (toggle) {
    const label = open ? 'Hide commands and skills' : 'Show commands and skills';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.title = label;
    syncToggleCue(toggle, open);
  }
  const handle = $('cmdResizeHandle');
  if (handle) {
    if (open) handle.removeAttribute('hidden');
    else handle.setAttribute('hidden', '');
  }
  const summary = $('cmdSummary');
  if (summary) {
    const total = allSlashCommands().length;
    if (!open) {
      summary.textContent = 'Type / to filter, or click to browse.';
    } else if (typeof matchCount === 'number' && matchCount !== total) {
      summary.textContent = `${matchCount} of ${total} commands`;
    } else {
      const curSize = slashMenu && slashMenu.dataset.customHeight
        ? 'custom'
        : ((slashMenu && slashMenu.dataset.size) || 'fit');
      summary.textContent = `${total} commands · ${curSize}`;
    }
  }
  if (!open) {
    setCmdControl($('cmdShorter'), true, true);
    setCmdControl($('cmdTaller'), true, true);
  } else if (slashMenu && !slashMenu.dataset.customHeight) {
    applyCmdSize(slashMenu.dataset.size || 'fit');
  } else if (slashMenu) {
    setCmdControl($('cmdShorter'), false, false);
    setCmdControl($('cmdTaller'), false, false);
  }
}

function hideSlashMenu(opts) {
  const force = Boolean(opts && opts.force);
  if (cmdPinned && !force) return;
  if (force) cmdPinned = false;
  if (slashMenu) {
    slashMenu.classList.add('hidden');
    slashMenu.setAttribute('hidden', '');
  }
  slashMatches = [];
  slashIndex = -1;
  if (inputEl && typeof inputEl.setAttribute === 'function') {
    inputEl.setAttribute('aria-expanded', 'false');
    if (typeof inputEl.removeAttribute === 'function') inputEl.removeAttribute('aria-activedescendant');
  }
  syncCmdChrome(false);
}

function allSlashCommands() {
  const all = (Array.isArray(state.slashCommands) && state.slashCommands.length)
    ? state.slashCommands.slice()
    : DEFAULT_SLASH_COMMANDS.slice();
  if (state.skills && state.skills.length) {
    for (const sk of state.skills) {
      if (sk && sk.cmd && !all.some((c) => c.cmd === sk.cmd)) {
        all.push({ cmd: sk.cmd, aliases: [], desc: sk.desc || 'Skill', needsArg: false });
      }
    }
  }
  return all;
}

function updateSlashMenu() {
  const val = String(inputEl.value || '');
  const filtering = isFilteringSlashInput(val);
  if (!filtering && !cmdPinned) {
    hideSlashMenu({ force: true });
    return;
  }
  const q = filtering ? val.toLowerCase() : '';
  const rankMatch = (c) => {
    if (c.cmd === q) return 0;
    if (Array.isArray(c.aliases) && c.aliases.includes(q)) return 1;
    if (c.cmd.startsWith(q)) return 2;
    return 3;
  };
  const matches = filtering
    ? allSlashCommands()
      .filter((c) => c.cmd.startsWith(q) || (c.aliases && c.aliases.some((a) => a.startsWith(q))))
      .sort((a, b) => rankMatch(a) - rankMatch(b))
    : allSlashCommands();
  if (!matches.length && !cmdPinned) {
    hideSlashMenu({ force: true });
    return;
  }
  if (slashBlurTimer) { clearTimeout(slashBlurTimer); slashBlurTimer = null; }
  const menu = ensureSlashMenu();
  const wasHidden = menu.classList.contains('hidden');
  if (wasHidden && isNarrowViewport()) {
    setMcpOpen(false);
    setCodeOpen(false);
  }
  menu.style.left = '';
  menu.style.bottom = '';
  menu.style.top = '';
  menu.style.right = '';
  menu.style.position = '';
  menu.style.width = '';
  menu.style.maxHeight = '';
  if (!matches.length) {
    menu.innerHTML = '<div class="slash-empty">No matching commands.</div>';
  } else {
    menu.innerHTML = matches.map((c, idx) => {
      const aliases = Array.isArray(c.aliases) ? c.aliases.filter(Boolean) : [];
      const argsHtml = c.argsHint ? `<span class="slash-args">${esc(c.argsHint)}</span>` : '';
      const aliasHtml = aliases.length ? `<span class="slash-alias">${esc(aliases.join('  '))}</span>` : '';
      return `<button type="button" id="slash-opt-${idx}" class="slash-item" role="option" aria-selected="false" data-cmd="${esc(c.cmd)}"><span class="slash-title"><span class="slash-cmd">${esc(c.cmd)}</span>${argsHtml}${aliasHtml}</span><span class="slash-desc">${esc(c.desc)}</span></button>`;
    }).join('');
  }
  menu.classList.remove('hidden');
  menu.removeAttribute('hidden');
  if (inputEl && typeof inputEl.setAttribute === 'function') {
    inputEl.setAttribute('aria-expanded', filtering ? 'true' : 'false');
    if (!filtering && typeof inputEl.removeAttribute === 'function') {
      inputEl.removeAttribute('aria-activedescendant');
    }
  }
  slashMatches = matches;
  slashIndex = filtering && matches.length ? 0 : -1;
  markSlashActive();
  syncCmdChrome(true, matches.length);
  menu.querySelectorAll('.slash-item').forEach((el) => {
    el.addEventListener('pointerdown', markSlashPointerActive);
    el.addEventListener('mousedown', (e) => {
      markSlashPointerActive();
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
    });
    el.addEventListener('click', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (slashMenu && !slashMenu.classList.contains('hidden')) {
        selectSlashCommand(el.dataset.cmd);
      }
    });
  });
}

function wireCmdResizeHandle() {
  const handle = $('cmdResizeHandle');
  if (!handle || handle.dataset.wired) return;
  handle.dataset.wired = '1';

  const finishActiveDrag = () => {
    if (activeCmdDragCleanup) {
      const fn = activeCmdDragCleanup;
      activeCmdDragCleanup = null;
      fn();
    }
  };

  const startDrag = (e) => {
    finishActiveDrag();
    const menu = ensureSlashMenu();
    const rectH = typeof menu.getBoundingClientRect === 'function' ? menu.getBoundingClientRect().height : 0;
    const parsedH = parseInt(menu.style && menu.style.height, 10) || 0;
    const startH = parsedH || rectH || 260;
    const startY = e && typeof e.clientY === 'number' ? e.clientY : 0;
    const pointerId = e && e.pointerId;
    if (pointerId !== undefined && typeof handle.setPointerCapture === 'function') {
      try { handle.setPointerCapture(pointerId); } catch (_) { /* ignore */ }
    }
    handle.classList.add('dragging');
    const onMove = (ev) => {
      const y = ev && ev.touches && ev.touches[0]
        ? ev.touches[0].clientY
        : (ev && typeof ev.clientY === 'number' ? ev.clientY : startY);
      // Handle sits at the top of #cmdBlock: dragging upward (smaller Y) grows the drawer.
      applyCustomCmdHeight(startH + (startY - y));
    };
    const onEnd = () => {
      finishActiveDrag();
    };
    activeCmdDragCleanup = () => {
      handle.classList.remove('dragging');
      if (pointerId !== undefined && typeof handle.releasePointerCapture === 'function') {
        try { handle.releasePointerCapture(pointerId); } catch (_) { /* ignore */ }
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onEnd);
        window.removeEventListener('blur', onEnd);
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onEnd);
      window.addEventListener('blur', onEnd);
    }
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    startDrag(e);
  });
  handle.addEventListener('keydown', (e) => {
    if (!e) return;
    const menu = ensureSlashMenu();
    if (menu.classList.contains('hidden')) return;
    const rectH = typeof menu.getBoundingClientRect === 'function' ? menu.getBoundingClientRect().height : 0;
    const parsedH = parseInt(menu.style && menu.style.height, 10) || 0;
    const curH = parsedH || rectH || 260;
    if (e.key === 'ArrowUp') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      applyCustomCmdHeight(curH + 24);
    } else if (e.key === 'ArrowDown') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      applyCustomCmdHeight(curH - 24);
    } else if (e.key === 'Home') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      applyCmdSize('short');
      syncCmdChrome(true, slashMatches.length);
    } else if (e.key === 'End') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      applyCmdSize('tall');
      syncCmdChrome(true, slashMatches.length);
    }
  });
}
wireCmdResizeHandle();

function renderQueue() {
  const row = $('queueRow');
  if (!row) return;
  if (!queuedPrompts.length) { row.classList.add('hidden'); row.innerHTML = ''; return; }
  row.classList.remove('hidden');
  row.innerHTML = '';

  const paused = !state.busy && !sendPending;
  if (paused) {
    const tag = document.createElement('span');
    tag.className = 'queue-paused-label';
    tag.textContent = 'Queue paused:';
    row.appendChild(tag);
  }

  queuedPrompts.forEach((text, i) => {
    const chip = document.createElement('span');
    chip.className = 'queue-chip';
    const labelBtn = document.createElement('button');
    labelBtn.type = 'button';
    labelBtn.className = 'queue-edit';
    labelBtn.textContent = text.length > 60 ? text.slice(0, 60) + '…' : text;
    labelBtn.title = 'Click to move back to composer for editing';
    labelBtn.addEventListener('click', () => {
      const [item] = queuedPrompts.splice(i, 1);
      renderQueue();
      inputEl.value = item + (inputEl.value ? '\n' + inputEl.value : '');
      autosize();
      vscode.setState({ draft: inputEl.value });
      inputEl.focus();
    });
    chip.appendChild(labelBtn);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'queue-x';
    x.textContent = '✕';
    x.title = 'Remove from queue';
    x.setAttribute('aria-label', 'Remove queued message');
    x.addEventListener('click', () => { queuedPrompts.splice(i, 1); renderQueue(); });
    chip.appendChild(x);
    row.appendChild(chip);
  });

  if (paused) {
    const sendNext = document.createElement('button');
    sendNext.type = 'button';
    sendNext.className = 'queue-action';
    sendNext.textContent = 'Send next';
    sendNext.addEventListener('click', () => {
      if (!queuedPrompts.length || state.busy || sendPending) return;
      const nextPrompt = queuedPrompts.shift();
      lastTurnFailedOrCancelled = false;
      renderQueue();
      sendPending = true;
      sendPendingTimer = setTimeout(clearSendPending, 2000);
      post({ type: 'send', text: nextPrompt });
    });
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'queue-action queue-clear';
    clearBtn.textContent = 'Clear';
    clearBtn.addEventListener('click', () => {
      queuedPrompts = [];
      lastTurnFailedOrCancelled = false;
      renderQueue();
    });
    row.append(sendNext, clearBtn);
  }
}

function sendPrompt() {
  const text = inputEl.value.trim();
  if (!text) return;
  if (state.trusted === false && !text.startsWith('/')) {
    // Preserve draft without wiping when workspace is untrusted.
    addError('Workspace is untrusted. Trust this workspace in VS Code before running Grok Build CLI.', 'trust', text);
    return;
  }
  if (READ_ONLY_SLASH_RE.test(text)) {
    inputEl.value = '';
    autosize();
    vscode.setState({ draft: '' });
    post({ type: 'send', text });
    return;
  }
  if (state.busy || sendPending) {
    queuedPrompts.push(text);
    renderQueue();
    inputEl.value = '';
    autosize();
    vscode.setState({ draft: '' });
    return;
  }
  inputEl.value = '';
  autosize();
  vscode.setState({ draft: '' });
  if (isTurnLaunchingSlash(text)) {
    sendPending = true;
    sendPendingTimer = setTimeout(clearSendPending, 2000);
  }
  post({ type: 'send', text });
}

function hasOpenModalDialog() {
  if (historyOpen) return true;
  const pairDlg = $('pairDialog');
  if (pairDlg && pairDlg.open) return true;
  if (typeof document !== 'undefined' && document && typeof document.querySelector === 'function') {
    if (document.querySelector('dialog[open]')) return true;
  }
  return false;
}

function handleEscapeKey(e) {
  if (!e || e.key !== 'Escape' || e._escapeHandled) return;
  const pairDlg = $('pairDialog');
  if (pairDlg && pairDlg.open) return;
  if (historyOpen) {
    e._escapeHandled = true;
    e.preventDefault();
    closeHistoryOverlay();
  } else if (slashMenu && !slashMenu.classList.contains('hidden')) {
    e._escapeHandled = true;
    e.preventDefault();
    hideSlashMenu({ force: true });
  } else if (state.busy || state.summarizing) {
    e._escapeHandled = true;
    e.preventDefault();
    post({ type: 'stop' });
  }
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', handleEscapeKey);
}

sendBtn.addEventListener('click', sendPrompt);
stopBtn.addEventListener('click', () => post({ type: 'stop' }));
function safeMcpName(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/.test(String(name || '')) ? String(name) : '';
}

function mcpIsOpen() {
  const toggle = $('mcpToggle');
  if (toggle) return toggle.getAttribute('aria-expanded') === 'true';
  const list = $('mcpList');
  return Boolean(list && list.getAttribute('hidden') == null);
}

function releaseTallList() {
  if (slashMenu && !slashMenu.classList.contains('hidden') && slashMenu.dataset.size === 'tall') {
    applyCmdSize('fit');
    syncCmdChrome(true, slashMatches.length);
  }
}

let mcpHasItems = false;
let mcpSavedSnapshot = '';
let mcpSaving = false;

function syncMcpListVisibility(open) {
  const list = $('mcpList');
  const empty = $('mcpEmpty');
  if (empty) {
    if (open && !mcpHasItems && empty.textContent) empty.removeAttribute('hidden');
    else empty.setAttribute('hidden', '');
  }
  if (list) {
    if (open && (mcpHasItems || !empty)) list.removeAttribute('hidden');
    else list.setAttribute('hidden', '');
  }
}

function setMcpOpen(open) {
  if (open) {
    if (isNarrowViewport()) {
      hideSlashMenu({ force: true });
      setCodeOpen(false);
    } else {
      releaseTallList();
    }
  }
  const block = typeof document.querySelector === 'function' ? document.querySelector('.mcp-block') : null;
  if (block && block.classList) block.classList.toggle('is-collapsed', !open);
  const toggle = $('mcpToggle');
  if (toggle) {
    const label = open ? 'Hide MCP servers' : 'Show MCP servers';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.title = label;
    syncToggleCue(toggle, open);
  }
  const btn = $('mcpBtn');
  if (btn) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-controls', 'mcpList');
    if (btn.classList) btn.classList.toggle('active', Boolean(open));
  }
  syncMcpListVisibility(Boolean(open));
}

function mcpSelectionFromDom() {
  const local = {};
  const box = $('mcpList');
  if (!box || typeof box.querySelectorAll !== 'function') return local;
  box.querySelectorAll('.mcp-switch').forEach((toggle) => {
    const name = toggle.getAttribute('data-server');
    if (!safeMcpName(name) || toggle.disabled) return;
    local[name] = Boolean(toggle.checked);
  });
  return local;
}

function updateMcpSummaryFromDom(dirty) {
  const summary = $('mcpSummary');
  const box = $('mcpList');
  if (!summary || !box || typeof box.querySelectorAll !== 'function') return;
  const toggles = Array.from(box.querySelectorAll('.mcp-switch'));
  if (!toggles.length) return;
  const enabled = toggles.filter((t) => Boolean(t.checked)).length;
  const off = toggles.length - enabled;
  summary.textContent = dirty ? `${enabled} on · ${off} off · unsaved` : `${enabled} on · ${off} off`;
}

function markMcpDirty() {
  const btn = $('mcpSave');
  const dirty = JSON.stringify(mcpSelectionFromDom()) !== mcpSavedSnapshot;
  if (mcpHasItems) updateMcpSummaryFromDom(dirty);
  if (!btn) return;
  btn.disabled = mcpSaving || !dirty;
  btn.textContent = mcpSaving ? 'Saving…' : (dirty ? 'Save *' : 'Save');
}

function renderMcpServers(servers, errorText) {
  mcpSaving = false;
  const box = $('mcpList');
  const emptyEl = $('mcpEmpty');
  const summary = $('mcpSummary');
  if (!box) return;
  box.textContent = '';
  const items = Array.isArray(servers) ? servers : [];
  mcpHasItems = items.length > 0;
  const enabled = items.filter((item) => item && !item.disabled).length;
  if (summary) {
    summary.textContent = items.length
      ? `${enabled} on · ${items.length - enabled} off`
      : (errorText || 'No servers');
  }
  if (!items.length) {
    const msg = errorText || 'No MCP servers are configured.';
    if (emptyEl) {
      emptyEl.textContent = msg;
    } else {
      const empty = document.createElement('p');
      empty.className = 'muted mcp-empty';
      empty.textContent = msg;
      box.appendChild(empty);
    }
    syncMcpListVisibility(mcpIsOpen());
    mcpSavedSnapshot = JSON.stringify(mcpSelectionFromDom());
    markMcpDirty();
    return;
  }
  if (emptyEl) emptyEl.textContent = '';
  items.forEach((item) => {
    const name = String(item.name || 'server');
    const safe = safeMcpName(name);
    const disabled = Boolean(item.disabled) || !safe;
    const kind = item.kind === 'http' ? 'http' : 'stdio';
    const row = document.createElement('div');
    row.className = 'mcp-row';
    row.setAttribute('role', 'listitem');
    const switchWrap = document.createElement('label');
    switchWrap.className = 'mcp-switch-wrap';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'mcp-switch';
    toggle.checked = Boolean(safe) && !item.disabled;
    toggle.disabled = !safe;
    toggle.setAttribute('data-server', safe || name);
    toggle.setAttribute('aria-label', `Enable ${name} MCP server`);
    switchWrap.appendChild(toggle);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `mcp-namebtn${disabled ? ' is-off' : ''}`;
    button.disabled = disabled;
    if (safe) button.title = `Ask Grok to use ${safe}`;
    button.addEventListener('click', () => {
      if (button.disabled || !toggle.checked || !safe) return;
      const draft = `Use the ${safe} MCP server. `;
      const cur = String(inputEl.value || '');
      inputEl.value = cur.trim() ? `${cur.replace(/\s*$/, '')}\n${draft}` : draft;
      autosize();
      vscode.setState({ draft: inputEl.value });
      if (!hasOpenModalDialog()) inputEl.focus();
    });
    const dot = document.createElement('span');
    dot.className = `mcp-dot${disabled ? ' off' : ' on'}`;
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'mcp-name';
    label.textContent = name;
    const meta = document.createElement('span');
    meta.className = 'mcp-kind';
    meta.textContent = item.disabled ? `${kind} · disabled` : kind;
    toggle.addEventListener('change', () => {
      const on = Boolean(toggle.checked);
      button.disabled = !on || !safe;
      button.classList.toggle('is-off', !on);
      dot.className = `mcp-dot${on ? ' on' : ' off'}`;
      meta.textContent = on ? kind : `${kind} · disabled`;
      markMcpDirty();
    });
    button.appendChild(dot);
    button.appendChild(label);
    row.appendChild(switchWrap);
    row.appendChild(button);
    row.appendChild(meta);
    box.appendChild(row);
  });
  syncMcpListVisibility(mcpIsOpen());
  mcpSavedSnapshot = JSON.stringify(mcpSelectionFromDom());
  markMcpDirty();
}

function sendDirectCommand(text) {
  if (!text) return;
  if (READ_ONLY_SLASH_RE.test(text)) {
    post({ type: 'send', text });
    return;
  }
  if (state.busy || sendPending) {
    queuedPrompts.push(text);
    renderQueue();
    return;
  }
  if (isTurnLaunchingSlash(text)) {
    sendPending = true;
    sendPendingTimer = setTimeout(clearSendPending, 2000);
  }
  post({ type: 'send', text });
}

function sendChipCommand(cmd) {
  if (!cmd) return;
  if (cmd === '/skills') {
    cmdPinned = true;
    updateSlashMenu();
    if (inputEl && typeof inputEl.focus === 'function') inputEl.focus();
    return;
  }
  if (STEER_CHIPS.has(cmd)) {
    const draft = inputEl ? String(inputEl.value || '').trim() : '';
    const full = draft ? `${cmd} ${draft}` : cmd;
    if (state.trusted === false) {
      addError('Workspace is untrusted. Trust this workspace in VS Code before running Grok Build CLI.', 'trust', full);
      return;
    }
    if (inputEl) {
      inputEl.value = full;
      sendPrompt();
    } else {
      sendDirectCommand(full);
    }
    return;
  }
  // Utility commands (/compact, /usage, /context-window) dispatch directly
  // without wiping or mutating the user's in-progress composer draft.
  sendDirectCommand(cmd);
}

let lastCodeStatus = null;
let codeBuildArmed = false;
let codeBuildArmTimer = null;
let codeClearArmed = false;
let codeClearArmTimer = null;
let codeSearchInFlight = false;
let codeSearchTimer = null;

function clearCodeSearchInFlight() {
  codeSearchInFlight = false;
  if (codeSearchTimer) {
    clearTimeout(codeSearchTimer);
    codeSearchTimer = null;
  }
  const submitBtn = $('codeSearchSubmit');
  if (submitBtn) {
    const readyAndUp = Boolean(lastCodeStatus && lastCodeStatus.ready && lastCodeStatus.proxyUp && !lastCodeStatus.indexing && lastCodeStatus.trusted !== false);
    submitBtn.disabled = !readyAndUp;
    submitBtn.textContent = 'Search';
  }
}

function disarmCodeBuild() {
  codeBuildArmed = false;
  if (codeBuildArmTimer) {
    clearTimeout(codeBuildArmTimer);
    codeBuildArmTimer = null;
  }
}

function disarmCodeClear() {
  codeClearArmed = false;
  if (codeClearArmTimer) {
    clearTimeout(codeClearArmTimer);
    codeClearArmTimer = null;
  }
}

function formatCodeSourceLabel(data) {
  if (!data || !data.source) return '';
  switch (data.source) {
    case 'kilo':
      if (data.scope === 'workspace') return 'Shared Kilo (workspace)';
      if (data.scope === 'custom') return 'Shared Kilo (selected DB)';
      return 'Shared Kilo';
    case 'kilo-skip':
      return data.foundDim ? `Shared Kilo (incompatible ${data.foundDim}-dim)` : 'Shared Kilo (incompatible)';
    case 'kilo-unreadable':
      return 'Shared Kilo (unreadable)';
    case 'kilo-empty':
      return 'Shared Kilo (empty · 0 blocks)';
    case 'local':
      return 'Local folder index';
    case 'off':
      return 'Off';
    default:
      return '';
  }
}

function populateKiloDbSelect(sel, databases, selectedDb) {
  if (!sel) return;
  const list = Array.isArray(databases) ? databases : [];
  const chosen = String(selectedDb || '');
  const sig = list.map((d) => `${d.dbName}:${d.blocks}:${d.ready ? 1 : 0}:${d.compatible ? 1 : 0}`).join('|') + '||' + chosen;
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    let html = '<option value="">Auto (folder / workspace)</option>';
    const hasChosen = !chosen || list.some((d) => d.dbName === chosen);
    if (!hasChosen) {
      html += `<option value="${esc(chosen)}">${esc(chosen)} (configured)</option>`;
    }
    for (const db of list) {
      const tag = !db.compatible
        ? ` [${db.reason || `${db.dim || '?'}-dim`}]`
        : (db.blocks <= 0 ? ' [0 blocks]' : ` (${Number(db.blocks).toLocaleString()} blocks)`);
      const label = db.collectionName ? `${db.collectionName} — ${db.dbName}` : db.dbName;
      html += `<option value="${esc(db.dbName)}">${esc(label + tag)}</option>`;
    }
    sel.innerHTML = html;
  }
  if (sel.value !== chosen) sel.value = chosen;
}

function setCodeOpen(open) {
  if (open) {
    if (isNarrowViewport()) {
      hideSlashMenu({ force: true });
      setMcpOpen(false);
    } else {
      releaseTallList();
    }
  }
  const block = $('codeBlock');
  if (block && block.classList) block.classList.toggle('is-collapsed', !open);
  const toggle = $('codeToggle');
  if (toggle) {
    const label = open ? 'Hide code search' : 'Show code search';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.title = label;
    syncToggleCue(toggle, open);
  }
  const body = $('codeBody');
  if (body) {
    if (open) body.removeAttribute('hidden');
    else body.setAttribute('hidden', '');
  }
  if (open) {
    post({ type: 'codeStatus', fresh: true });
  }
}

function applyCodeStatus(msg) {
  const data = msg || {};
  lastCodeStatus = data;
  const summary = $('codeSummary');
  const text = String(data.summary || 'Code search');
  if (summary) {
    summary.textContent = text;
    summary.title = text;
  }
  const proxyUp = Boolean(data.proxyUp);
  const ready = Boolean(data.ready);
  const indexing = Boolean(data.indexing);
  const trusted = data.trusted !== false;
  const requestedSource = data.requestedSource || (state.embeddings && state.embeddings.source) || 'auto';
  const isKilo = data.source === 'kilo'
    || data.source === 'kilo-skip'
    || data.source === 'kilo-unreadable'
    || data.source === 'kilo-empty';
  const hasDedicatedReadyKilo = data.source === 'kilo' && data.scope !== 'workspace' && ready;
  const canBuildLocal = ('canBuildLocal' in data)
    ? Boolean(data.canBuildLocal)
    : Boolean(
      trusted
      && proxyUp
      && !indexing
      && requestedSource !== 'off'
      && requestedSource !== 'kilo'
      && data.source !== 'off'
      && (requestedSource === 'local' || !hasDedicatedReadyKilo)
    );
  const hasLocalIndex = Boolean(data.hasLocalIndex || (data.source === 'local' && ready));
  const canClearLocal = ('canClearLocal' in data)
    ? Boolean(data.canClearLocal)
    : Boolean(trusted && hasLocalIndex && !indexing);

  const srcLabel = formatCodeSourceLabel(data);
  const metaBits = [];
  if (data.root) metaBits.push(`Folder: ${data.root}`);
  if (srcLabel) metaBits.push(`Source: ${srcLabel}`);
  if (data.dbName && isKilo) metaBits.push(`DB: ${data.dbName}`);
  if (data.prefix) metaBits.push(`Scope: ${data.prefix}`);

  const proxyCmd = data.proxyStartCmd || PROXY_START_CMD;
  const detailText = data.detail
    ? String(data.detail)
    : (!proxyUp
      ? `Proxy health: ${PROXY_HEALTH_URL} · Start: ${proxyCmd}`
      : (!ready && requestedSource !== 'off'
        ? 'Build Index creates a local index for this folder. Opening this view does not index.'
        : ''));

  const statusTextEl = $('codeStatusText');
  const metaLineEl = $('codeMetaLine');
  const detailLineEl = $('codeDetailLine');
  const progressLineEl = $('codeProgressLine');
  if (statusTextEl) {
    statusTextEl.textContent = text;
    if (metaLineEl) {
      metaLineEl.textContent = metaBits.join(' · ');
      metaLineEl.classList.toggle('hidden', metaBits.length === 0);
    }
    if (detailLineEl) {
      detailLineEl.textContent = detailText;
      detailLineEl.classList.toggle('hidden', !detailText);
    }
    if (progressLineEl) {
      const progText = indexing && data.progress && data.progress.text ? data.progress.text : '';
      progressLineEl.textContent = progText;
      progressLineEl.classList.toggle('hidden', !progText);
    }
  } else {
    const body = $('codeBody');
    if (body) {
      body.textContent = '';
      const addLine = (str, cls) => {
        const line = document.createElement('div');
        line.className = cls ? `code-body-line ${cls}` : 'code-body-line';
        line.textContent = str;
        body.appendChild(line);
      };
      addLine(text);
      if (metaBits.length) addLine(metaBits.join(' · '), 'code-body-meta');
      if (detailText) addLine(detailText, 'code-body-meta');
    }
  }

  const proxyInfoEl = $('codeProxyInfo');
  if (proxyInfoEl) {
    const h = data.proxyHealth || {};
    if (proxyUp) {
      const bits = ['Proxy: up'];
      if (h.model) bits.push(h.model);
      if (h.dim) bits.push(`${h.dim}d`);
      if (Number.isFinite(Number(h.cached)) && Number(h.cached) > 0) bits.push(`${Number(h.cached).toLocaleString()} cached`);
      if (h.migrating) bits.push('migrating…');
      proxyInfoEl.textContent = bits.join(' · ');
    } else {
      proxyInfoEl.textContent = `Proxy: down (${PROXY_HEALTH_URL})`;
    }
  }
  if ($('codeStartProxy')) {
    $('codeStartProxy').disabled = !trusted || proxyUp;
    $('codeStartProxy').title = !trusted
      ? 'Trust this workspace before controlling the embedding proxy.'
      : (proxyUp ? 'Embedding proxy is already running.' : 'Start the local embedding proxy');
  }
  if ($('codeStopProxy')) {
    $('codeStopProxy').disabled = !trusted || !proxyUp;
    $('codeStopProxy').title = !trusted
      ? 'Trust this workspace before controlling the embedding proxy.'
      : (!proxyUp ? 'Embedding proxy is not running.' : 'Stop the local embedding proxy');
  }

  const srcSel = $('codeSourceSelect');
  if (srcSel && srcSel.value !== requestedSource) srcSel.value = requestedSource;
  populateKiloDbSelect($('codeKiloDbSelect'), data.databases, data.kiloDb !== undefined ? data.kiloDb : (state.embeddings && state.embeddings.kiloDb));
  populateKiloDbSelect($('prefEmbKiloDb'), data.databases, data.kiloDb !== undefined ? data.kiloDb : (state.embeddings && state.embeddings.kiloDb));
  const hintSel = $('codeAutoHintSelect');
  const autoHintVal = data.autoHint || (state.embeddings && state.embeddings.autoHint) || 'first-turn';
  if (hintSel && hintSel.value !== autoHintVal) hintSel.value = autoHintVal;
  const limitInp = $('codeLimitInput');
  if (limitInp && data.searchLimit !== undefined && document.activeElement !== limitInp) {
    limitInp.value = String(data.searchLimit);
  }
  const scoreInp = $('codeMinScoreInput');
  if (scoreInp && data.searchMinScore !== undefined && document.activeElement !== scoreInp) {
    scoreInp.value = String(data.searchMinScore);
  }

  const clearBtn = $('codeClearLocal');
  if (clearBtn) {
    if (!canClearLocal) disarmCodeClear();
    clearBtn.disabled = !canClearLocal;
    if (!codeClearArmed) clearBtn.textContent = 'Clear Local Index';
    clearBtn.title = canClearLocal
      ? 'Delete this folder\'s local semantic index (click twice to confirm)'
      : 'No local folder index to clear.';
  }

  const refresh = $('codeRefresh');
  if (refresh) {
    if (indexing) {
      disarmCodeBuild();
      refresh.disabled = false;
      refresh.textContent = 'Cancel';
      refresh.title = 'Cancel running code index build';
    } else {
      if (!canBuildLocal) disarmCodeBuild();
      refresh.disabled = !canBuildLocal;
      if (!codeBuildArmed) {
        refresh.textContent = hasLocalIndex ? 'Re-index' : 'Build Index';
      }
      refresh.title = !trusted
        ? 'Trust this workspace before building a code index.'
        : (requestedSource === 'off'
          ? 'Code search is turned off.'
          : (requestedSource === 'kilo'
            ? 'Source is set to Shared Kilo only. Switch Source to Auto or Local to build a local index.'
            : (hasDedicatedReadyKilo
              ? 'Using a dedicated shared Kilo index for this folder. Switch Source to Local to build a separate local index.'
              : (!proxyUp
                ? `Start the local embedding proxy (${PROXY_HEALTH_URL}) before indexing.`
                : 'Build or re-index this folder locally (click twice to confirm; spends embedding money).'))));
    }
  }

  const searchEnabled = Boolean(ready && proxyUp && !indexing && trusted);
  const search = $('codeSearch');
  if (search) {
    search.disabled = !searchEnabled;
    search.title = !trusted
      ? 'Trust this workspace before searching code.'
      : (indexing
        ? 'Wait for indexing to finish before searching.'
        : (!proxyUp
          ? `Start the local embedding proxy (${PROXY_HEALTH_URL}) to search.`
          : (!ready ? 'Build or connect an index before searching.' : 'Search the workspace code index')));
  }
  const inlineSubmit = $('codeSearchSubmit');
  if (!searchEnabled && codeSearchInFlight) {
    clearCodeSearchInFlight();
  } else if (inlineSubmit) {
    inlineSubmit.disabled = !searchEnabled || codeSearchInFlight;
    inlineSubmit.textContent = codeSearchInFlight ? 'Searching…' : 'Search';
  }
  const inlineInp = $('codeSearchInput');
  if (inlineInp) {
    inlineInp.disabled = !searchEnabled;
  }
}

function applyCodeSearchResults(msg) {
  clearCodeSearchInFlight();
  const box = $('codeSearchResults');
  if (!box) return;
  box.textContent = '';
  box.classList.remove('hidden');
  const results = Array.isArray(msg && msg.results) ? msg.results : [];
  if (results.length > 0) {
    for (const item of results) {
      box.appendChild(buildSearchResultRow(item));
    }
    return;
  }
  const empty = document.createElement('div');
  empty.className = 'code-body-meta';
  empty.textContent = (msg && msg.notice) || 'No matches.';
  box.appendChild(empty);
}

function runInlineCodeSearch() {
  const submitBtn = $('codeSearchSubmit');
  const inp = $('codeSearchInput');
  if (!inp || (submitBtn && submitBtn.disabled) || codeSearchInFlight) return;
  const q = String(inp.value || '').trim();
  if (!q) {
    if (typeof inp.focus === 'function') inp.focus();
    return;
  }
  codeSearchInFlight = true;
  if (codeSearchTimer) clearTimeout(codeSearchTimer);
  codeSearchTimer = setTimeout(() => {
    if (!codeSearchInFlight) return;
    applyCodeSearchResults({ ok: false, question: q, notice: 'Code search timed out. Try again.', results: [] });
  }, 130000);
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Searching…';
  }
  post({ type: 'codeSearch', question: q });
}

function startCodeSearch() {
  const searchBtn = $('codeSearch');
  if (searchBtn && searchBtn.disabled) return;
  const inlineInp = $('codeSearchInput');
  if (inlineInp) {
    const block = $('codeBlock');
    if (block && block.classList && block.classList.contains('is-collapsed')) {
      setCodeOpen(true);
    }
    const q = String(inlineInp.value || '').trim();
    if (q) {
      runInlineCodeSearch();
      return;
    }
    if (!hasOpenModalDialog() && typeof inlineInp.focus === 'function') inlineInp.focus();
    return;
  }
  if (!inputEl) return;
  const draft = String(inputEl.value || '').trim();
  if (!draft) {
    inputEl.value = '/search ';
    autosize();
    if (!hasOpenModalDialog()) inputEl.focus();
    return;
  }
  const text = /^\/search\b/i.test(draft) ? draft : `/search ${draft}`;
  sendDirectCommand(text);
}

let webPrefsPrevFocus = null;

function openWebPreferencesDialog() {
  const dlg = $('webPrefsDialog');
  if (!dlg) {
    post({ type: 'openSettingsPanel' });
    return;
  }
  webPrefsPrevFocus = document.activeElement || $('settings') || inputEl;
  const emb = Object.assign({ source: 'auto', kiloDb: '', autoHint: 'first-turn', searchLimit: 8, searchMinScore: 0.35 }, state.embeddings || {});

  const prefModel = $('prefModel');
  if (prefModel) {
    const models = Array.isArray(state.models) ? state.models.slice() : [];
    const configured = state.configuredModel !== undefined ? state.configuredModel : (state.model || '');
    if (configured && !models.includes(configured)) models.unshift(configured);
    const defaultHint = state.model && !configured ? ` (${state.model})` : '';
    prefModel.innerHTML = `<option value="">CLI default${esc(defaultHint)}</option>`
      + models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    prefModel.value = configured || '';
  }
  const prefMode = $('prefMode');
  if (prefMode) {
    prefMode.value = state.mode || 'plan';
    prefMode.disabled = Boolean(state.modeLocked);
    if (typeof prefMode.querySelectorAll === 'function') {
      prefMode.querySelectorAll('option').forEach((opt) => {
        opt.disabled = Boolean(state.workspaceTrusted === false && ELEVATED_MODES.has(opt.value));
      });
    }
  }
  const modeNote = $('webPrefsModeNote');
  if (modeNote) {
    if (state.modeLocked) {
      modeNote.textContent = `Permission mode is locked to "${state.mode}" by --mode.`;
      modeNote.classList.remove('hidden');
    } else if (state.workspaceTrusted === false) {
      modeNote.textContent = 'Running without --trust-workspace: elevated modes, repo skills, MCP toggles, and code search are disabled.';
      modeNote.classList.remove('hidden');
    } else {
      modeNote.textContent = '';
      modeNote.classList.add('hidden');
    }
  }
  if ($('prefEffort')) $('prefEffort').value = state.reasoningEffort || '';
  if ($('prefTimestamps')) $('prefTimestamps').value = state.timestamps || 'off';
  if ($('prefShowThinking')) $('prefShowThinking').checked = state.showThinking !== false;
  if ($('prefStreamPartial')) $('prefStreamPartial').checked = state.streamPartial !== false;
  if ($('prefCompactModel')) $('prefCompactModel').value = state.compactModel || '';
  if ($('prefMaxHistory')) $('prefMaxHistory').value = String(state.maxHistory || 200);
  if ($('prefEmbSource')) $('prefEmbSource').value = emb.source || 'auto';
  populateKiloDbSelect($('prefEmbKiloDb'), lastCodeStatus && lastCodeStatus.databases, emb.kiloDb || '');
  if ($('prefEmbAutoHint')) $('prefEmbAutoHint').value = emb.autoHint || 'first-turn';
  if ($('prefEmbLimit')) $('prefEmbLimit').value = String(emb.searchLimit || 8);
  if ($('prefEmbMinScore')) $('prefEmbMinScore').value = String(emb.searchMinScore != null ? emb.searchMinScore : 0.35);

  if (typeof dlg.showModal === 'function' && !dlg.open) {
    try { dlg.showModal(); } catch (_) { dlg.open = true; }
  } else {
    dlg.open = true;
  }
  if (!lastCodeStatus && state.workspaceTrusted !== false && state.trusted !== false) {
    post({ type: 'codeStatus', fresh: false });
  }
}

function closeWebPreferencesDialog() {
  const dlg = $('webPrefsDialog');
  if (dlg) {
    if (typeof dlg.close === 'function' && dlg.open) {
      try { dlg.close(); } catch (_) { dlg.open = false; }
    } else {
      dlg.open = false;
    }
  }
  const prev = webPrefsPrevFocus;
  webPrefsPrevFocus = null;
  if (prev && typeof prev.focus === 'function') prev.focus();
}

if ($('webPrefsDialog')) {
  $('webPrefsDialog').addEventListener('close', () => {
    const prev = webPrefsPrevFocus;
    webPrefsPrevFocus = null;
    if (prev && typeof prev.focus === 'function') prev.focus();
  });
}
if ($('webPrefsClose')) $('webPrefsClose').addEventListener('click', closeWebPreferencesDialog);
if ($('webPrefsCancel')) $('webPrefsCancel').addEventListener('click', closeWebPreferencesDialog);
if ($('webPrefsSave')) {
  $('webPrefsSave').addEventListener('click', () => {
    const values = {};
    if ($('prefModel')) values.model = $('prefModel').value;
    if ($('prefMode') && !$('prefMode').disabled) values.mode = $('prefMode').value;
    if ($('prefEffort')) values.reasoningEffort = $('prefEffort').value;
    if ($('prefTimestamps')) values.timestamps = $('prefTimestamps').value;
    if ($('prefShowThinking')) values.showThinking = Boolean($('prefShowThinking').checked);
    if ($('prefStreamPartial')) values.streamPartial = Boolean($('prefStreamPartial').checked);
    if ($('prefCompactModel')) values.compactModel = $('prefCompactModel').value.trim();
    if ($('prefMaxHistory')) values.maxHistory = Number($('prefMaxHistory').value);
    if ($('prefEmbSource')) values['embeddings.source'] = $('prefEmbSource').value;
    if ($('prefEmbKiloDb')) values['embeddings.kiloDb'] = $('prefEmbKiloDb').value;
    if ($('prefEmbAutoHint')) values['embeddings.autoHint'] = $('prefEmbAutoHint').value;
    if ($('prefEmbLimit')) values['embeddings.searchLimit'] = Number($('prefEmbLimit').value);
    if ($('prefEmbMinScore')) values['embeddings.searchMinScore'] = Number($('prefEmbMinScore').value);
    post({ type: 'updateWebPreferences', values });
    closeWebPreferencesDialog();
  });
}

if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('[data-send]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = btn.getAttribute('data-send');
      if (text) sendChipCommand(text);
    });
  });
}
const refreshMcp = () => {
  setMcpOpen(true);
  post({ type: 'listMcp' });
};
if ($('mcpBtn')) {
  $('mcpBtn').addEventListener('click', () => {
    if (mcpIsOpen()) setMcpOpen(false);
    else refreshMcp();
  });
}
if ($('mcpRefresh')) $('mcpRefresh').addEventListener('click', refreshMcp);
if ($('mcpSave')) {
  $('mcpSave').addEventListener('click', () => {
    if (mcpSaving || $('mcpSave').disabled) return;
    mcpSaving = true;
    markMcpDirty();
    post({ type: 'saveMcpSelection', local: mcpSelectionFromDom() });
  });
}
if ($('mcpToggle')) {
  $('mcpToggle').addEventListener('click', () => {
    const open = $('mcpToggle').getAttribute('aria-expanded') !== 'true';
    setMcpOpen(open);
  });
}
if ($('codeToggle')) {
  $('codeToggle').addEventListener('click', () => {
    const open = $('codeToggle').getAttribute('aria-expanded') !== 'true';
    setCodeOpen(open);
  });
}
if ($('codeCheck')) {
  $('codeCheck').addEventListener('click', () => {
    post({ type: 'codeStatus', fresh: true });
  });
}
if ($('codeRefresh')) {
  $('codeRefresh').addEventListener('click', () => {
    const btn = $('codeRefresh');
    if (btn.disabled) return;
    if (lastCodeStatus && lastCodeStatus.indexing) {
      disarmCodeBuild();
      post({ type: 'codeCancel' });
      return;
    }
    if (!codeBuildArmed) {
      codeBuildArmed = true;
      const isReindex = Boolean(lastCodeStatus && (lastCodeStatus.hasLocalIndex || (lastCodeStatus.source === 'local' && lastCodeStatus.ready)));
      btn.textContent = isReindex ? 'Confirm re-index' : 'Confirm build';
      codeBuildArmTimer = setTimeout(() => {
        disarmCodeBuild();
        if (lastCodeStatus) applyCodeStatus(lastCodeStatus);
      }, 6000);
      return;
    }
    disarmCodeBuild();
    post({ type: 'codeRefresh', forceLocal: true });
  });
}
if ($('codeClearLocal')) {
  $('codeClearLocal').addEventListener('click', () => {
    const btn = $('codeClearLocal');
    if (btn.disabled) return;
    if (!codeClearArmed) {
      codeClearArmed = true;
      btn.textContent = 'Confirm clear';
      codeClearArmTimer = setTimeout(() => {
        disarmCodeClear();
        if (lastCodeStatus) applyCodeStatus(lastCodeStatus);
      }, 6000);
      return;
    }
    disarmCodeClear();
    post({ type: 'codeClearLocal' });
  });
}
if ($('codeStartProxy')) {
  $('codeStartProxy').addEventListener('click', () => {
    if ($('codeStartProxy').disabled) return;
    post({ type: 'codeStartProxy' });
  });
}
if ($('codeStopProxy')) {
  $('codeStopProxy').addEventListener('click', () => {
    if ($('codeStopProxy').disabled) return;
    post({ type: 'codeStopProxy' });
  });
}
if ($('codeCopyProxy')) {
  $('codeCopyProxy').addEventListener('click', () => {
    const cmd = (lastCodeStatus && lastCodeStatus.proxyStartCmd) || PROXY_START_CMD;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(cmd).then(() => {
        const btn = $('codeCopyProxy');
        if (btn) {
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy Cmd'; }, 1200);
        }
      }).catch(() => addNotice(`Proxy command: ${cmd}`));
    } else {
      addNotice(`Proxy command: ${cmd}`);
    }
  });
}
if ($('codeSourceSelect')) {
  $('codeSourceSelect').addEventListener('change', () => {
    post({ type: 'setEmbeddingsSettings', values: { 'embeddings.source': $('codeSourceSelect').value } });
  });
}
if ($('codeKiloDbSelect')) {
  $('codeKiloDbSelect').addEventListener('change', () => {
    post({ type: 'setEmbeddingsSettings', values: { 'embeddings.kiloDb': $('codeKiloDbSelect').value } });
  });
}
if ($('codeAutoHintSelect')) {
  $('codeAutoHintSelect').addEventListener('change', () => {
    post({ type: 'setEmbeddingsSettings', values: { 'embeddings.autoHint': $('codeAutoHintSelect').value } });
  });
}
if ($('codeLimitInput')) {
  $('codeLimitInput').addEventListener('change', () => {
    const n = Number($('codeLimitInput').value);
    if (!Number.isFinite(n)) return;
    const clamped = Math.max(1, Math.min(50, Math.floor(n)));
    $('codeLimitInput').value = String(clamped);
    post({ type: 'setEmbeddingsSettings', values: { 'embeddings.searchLimit': clamped } });
  });
}
if ($('codeMinScoreInput')) {
  $('codeMinScoreInput').addEventListener('change', () => {
    const n = Number($('codeMinScoreInput').value);
    if (!Number.isFinite(n)) return;
    const clamped = Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));
    $('codeMinScoreInput').value = String(clamped);
    post({ type: 'setEmbeddingsSettings', values: { 'embeddings.searchMinScore': clamped } });
  });
}
if ($('codeSearchSubmit')) $('codeSearchSubmit').addEventListener('click', runInlineCodeSearch);
if ($('codeSearchInput')) {
  $('codeSearchInput').addEventListener('keydown', (e) => {
    if (e && e.key === 'Enter') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      runInlineCodeSearch();
    }
  });
}
if ($('codeSearch')) $('codeSearch').addEventListener('click', startCodeSearch);
if ($('cmdToggle')) {
  $('cmdToggle').addEventListener('click', () => {
    const open = slashMenu && !slashMenu.classList.contains('hidden');
    if (open) hideSlashMenu({ force: true });
    else {
      cmdPinned = true;
      updateSlashMenu();
    }
  });
}
if ($('cmdTaller')) {
  $('cmdTaller').addEventListener('click', () => {
    cmdPinned = true;
    if (!slashMenu || slashMenu.classList.contains('hidden')) updateSlashMenu();
    stepCmdSize(1);
  });
}
if ($('cmdShorter')) {
  $('cmdShorter').addEventListener('click', () => {
    cmdPinned = true;
    if (!slashMenu || slashMenu.classList.contains('hidden')) updateSlashMenu();
    stepCmdSize(-1);
  });
}
if ($('newChat')) $('newChat').addEventListener('click', () => post({ type: 'newChat' }));
if ($('history')) {
  $('history').addEventListener('click', () => {
    openHistoryOverlay();
    post({ type: 'listHistory' });
  });
}
if ($('settings')) {
  $('settings').addEventListener('click', () => {
    if (state.capabilities && state.capabilities.settingsPanel === false && $('webPrefsDialog')) {
      openWebPreferencesDialog();
    } else {
      post({ type: 'openSettingsPanel' });
    }
  });
}
if ($('signIn')) $('signIn').addEventListener('click', () => post({ type: 'signIn' }));
if (manageTrustBtn) manageTrustBtn.addEventListener('click', () => post({ type: 'manageTrust' }));
modelSel.addEventListener('change', () => post({ type: 'setModel', model: modelSel.value }));
modeSel.addEventListener('change', () => post({ type: 'setMode', mode: modeSel.value }));
if (fileCtx) fileCtx.addEventListener('click', () => post({ type: 'toggleAutoInclude' }));

inputEl.addEventListener('input', () => {
  autosize();
  updateSlashMenu();
  vscode.setState({ draft: inputEl.value });
});
inputEl.addEventListener('keydown', (e) => {
  const menuOpen = slashMenu && !slashMenu.classList.contains('hidden');
  const slashFiltering = isFilteringSlashInput(inputEl.value);
  if (menuOpen && slashFiltering && slashMatches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab')) {
    e.preventDefault();
    if (e.key === 'Tab') {
      const picked = slashMatches[Math.max(0, slashIndex)];
      inputEl.value = picked.cmd + (commandAcceptsArgs(picked) ? ' ' : '');
      if (cmdPinned) updateSlashMenu();
      else hideSlashMenu({ force: true });
      autosize();
      vscode.setState({ draft: inputEl.value });
      inputEl.focus();
      return;
    }
    const dir = e.key === 'ArrowDown' ? 1 : -1;
    slashIndex = (slashIndex + dir + slashMatches.length) % slashMatches.length;
    markSlashActive();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    // IME-safe enter-to-submit (guard against Japanese/Chinese/Korean composition confirm).
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (menuOpen && slashFiltering && slashMatches.length) {
      const typed = inputEl.value.trim().toLowerCase();
      const exact = slashMatches.some((c) => c.cmd === typed || (c.aliases && c.aliases.includes(typed)));
      if (!exact) {
        const picked = slashMatches[Math.max(0, slashIndex)];
        if (picked.needsArg) {
          inputEl.value = picked.cmd + ' ';
          if (cmdPinned) updateSlashMenu();
          else hideSlashMenu({ force: true });
          autosize();
          vscode.setState({ draft: inputEl.value });
          inputEl.focus();
          return;
        }
        inputEl.value = picked.cmd;
      }
    }
    hideSlashMenu({ force: true });
    sendPrompt();
  } else if (e.key === 'Escape') {
    handleEscapeKey(e);
  }
});
inputEl.addEventListener('focus', () => {
  if (slashBlurTimer) { clearTimeout(slashBlurTimer); slashBlurTimer = null; }
});
inputEl.addEventListener('blur', () => {
  if (slashBlurTimer) clearTimeout(slashBlurTimer);
  slashBlurTimer = setTimeout(() => {
    slashBlurTimer = null;
    if (slashMenuPointerActive) return;
    const active = typeof document !== 'undefined' && document ? document.activeElement : null;
    if (active === inputEl) return;
    const cmdBlock = $('cmdBlock') || (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('.cmd-block') : null);
    if (cmdBlock && active && typeof cmdBlock.contains === 'function' && cmdBlock.contains(active)) return;
    if (slashMenu && active && typeof slashMenu.contains === 'function' && slashMenu.contains(active)) return;
    hideSlashMenu();
  }, 150);
});

function applyState(next) {
  const incoming = next || {};
  const prevTimestamps = state.timestamps || 'off';
  const switchedConversation =
    incoming.conversationEpoch !== undefined &&
    lastConversationEpoch !== null &&
    incoming.conversationEpoch !== lastConversationEpoch;

  if (incoming.conversationEpoch !== undefined) {
    lastConversationEpoch = incoming.conversationEpoch;
  }
  if (incoming.busy !== undefined) {
    clearSendPending();
  }
  if (switchedConversation || incoming.busy === false) currentToolName = '';
  if (switchedConversation && queuedPrompts.length) {
    queuedPrompts = [];
    lastTurnFailedOrCancelled = false;
    renderQueue();
  }

  state = Object.assign(state, incoming);
  if (untrustedBanner) {
    untrustedBanner.classList.toggle('hidden', state.trusted !== false);
  }
  if ((state.timestamps || 'off') !== prevTimestamps) {
    reconcileTurnTimestamps(state.timestamps || 'off');
  }

  const models = (state.models || []).slice();
  const explicitModel = state.configuredModel !== undefined ? state.configuredModel : state.model;
  if (explicitModel && !models.includes(explicitModel)) models.unshift(explicitModel);
  const defaultHint = state.model && !explicitModel ? ` (${state.model})` : '';
  const signature = models.join('|') + '||' + defaultHint;
  if (modelSel.dataset.sig !== signature) {
    modelSel.dataset.sig = signature;
    modelSel.innerHTML = `<option value="">CLI default${esc(defaultHint)}</option>`
      + models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
  }
  const desired = explicitModel || '';
  if (modelSel.value !== desired) modelSel.value = desired;
  if (state.mode) modeSel.value = state.mode;
  if (modeSel) {
    modeSel.disabled = Boolean(state.modeLocked);
    modeSel.title = state.modeLocked
      ? `Permission mode locked to "${state.mode}" by --mode`
      : (state.workspaceTrusted === false
        ? 'Permission mode (elevated modes require --trust-workspace)'
        : 'Permission mode');
    if (typeof modeSel.querySelectorAll === 'function') {
      modeSel.querySelectorAll('option').forEach((opt) => {
        opt.disabled = Boolean(state.workspaceTrusted === false && ELEVATED_MODES.has(opt.value));
      });
    }
  }

  if (incoming._disconnected && codeSearchInFlight) {
    clearCodeSearchInFlight();
  }
  if (incoming.embeddings && typeof incoming.embeddings === 'object') {
    const emb = incoming.embeddings;
    const srcSel = $('codeSourceSelect');
    if (srcSel && emb.source && srcSel.value !== emb.source) srcSel.value = emb.source;
    const hintSel = $('codeAutoHintSelect');
    if (hintSel && emb.autoHint && hintSel.value !== emb.autoHint) hintSel.value = emb.autoHint;
    const limitInp = $('codeLimitInput');
    if (limitInp && emb.searchLimit !== undefined && document.activeElement !== limitInp) {
      limitInp.value = String(emb.searchLimit);
    }
    const scoreInp = $('codeMinScoreInput');
    if (scoreInp && emb.searchMinScore !== undefined && document.activeElement !== scoreInp) {
      scoreInp.value = String(emb.searchMinScore);
    }
    if (emb.kiloDb !== undefined) {
      populateKiloDbSelect($('codeKiloDbSelect'), lastCodeStatus && lastCodeStatus.databases, emb.kiloDb);
    }
  }
  if (sessionLabel) {
    const labelText = (state.sessionId ? `session ${String(state.sessionId).slice(0, 8)}` : 'new session') + (state.hasCompactSeed ? ' · compacted' : '');
    sessionLabel.textContent = labelText;
    sessionLabel.title = state.sessionId ? `Session ${state.sessionId}` : 'New session';
  }
  if (fileCtx) {
    const active = !!state.autoIncludeActiveFile;
    fileCtx.classList.toggle('active', active);
    fileCtx.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (active && state.activeFileName) {
      const shortName = state.activeFileName.length > 20 ? state.activeFileName.slice(0, 19) + '…' : state.activeFileName;
      fileCtx.textContent = `📎 ${shortName}`;
      fileCtx.title = `Including active file: ${state.activeFileName} (click to disable)`;
    } else {
      fileCtx.textContent = '📎 file';
      fileCtx.title = 'Include the active editor file with every message';
    }
  }

  const hideContext = typeof state.contextWindowTokens === 'number' && state.contextWindowTokens < 0;
  const { cw, tok: ctxTok, pct: rawPct } = effectiveContextInfo(state.sessionStats);
  if (ctxbar && hideContext) {
    ctxbar.classList.add('hidden');
    ctxbar.setAttribute('aria-valuenow', '0');
  } else if (ctxbar && cw > 0 && state.sessionStats && ctxTok > 0 && rawPct != null) {
    const pct = Math.min(100, rawPct);
    ctxbar.classList.remove('hidden');
    ctxbar.title = `Context ~${ctxTok.toLocaleString()} / ${cw.toLocaleString()} tokens (${pct.toFixed(1)}%)`;
    ctxbar.setAttribute('aria-valuenow', String(Math.round(pct)));
    if (ctxbarfill) {
      ctxbarfill.style.width = pct.toFixed(1) + '%';
      ctxbarfill.classList.toggle('hot', pct > 80);
    }
    if (ctxbarlabel) ctxbarlabel.textContent = `ctx ~${pct.toFixed(0)}% of ${(cw / 1000).toFixed(0)}k`;
  } else if (ctxbar) {
    ctxbar.classList.add('hidden');
    ctxbar.setAttribute('aria-valuenow', '0');
    if (ctxbarfill) {
      ctxbarfill.style.width = '0%';
      ctxbarfill.classList.remove('hot');
    }
    if (ctxbarlabel) ctxbarlabel.textContent = '';
  }
  paintNowBar();
  if (cwdLabel) {
    cwdLabel.textContent = state.cwd ? `cwd ${state.cwd}` : '';
    cwdLabel.title = state.cwd || '';
  }
  if (statsLabel) {
    const formattedStats = formatStats(state.sessionStats);
    statsLabel.textContent = formattedStats;
    statsLabel.title = formattedStats;
  }
  if (authDot) {
    const authLabel = state.auth === 'signed-in' ? 'Signed in' : state.auth === 'signed-out' ? 'Not signed in' : 'Authentication status unknown';
    authDot.className = 'dot ' + (state.auth === 'signed-in' ? 'on' : state.auth === 'signed-out' ? 'off' : '');
    authDot.title = authLabel;
    authDot.setAttribute('role', 'img');
    authDot.setAttribute('aria-label', authLabel);
  }
  updateWelcomeAuthCta();

  sendBtn.disabled = false;
  sendBtn.textContent = state.busy ? 'Queue' : 'Send';
  sendBtn.title = state.busy ? 'Queue follow-up message' : 'Send';
  stopBtn.classList.toggle('hidden', !state.busy && !state.summarizing);

  const isDisconnectReset = Boolean(incoming._disconnected);
  if (wasBusy && !state.busy && !isDisconnectReset && queuedPrompts.length && !lastTurnFailedOrCancelled && !switchedConversation) {
    const nextPrompt = queuedPrompts.shift();
    renderQueue();
    sendPending = true;
    sendPendingTimer = setTimeout(clearSendPending, 2000);
    post({ type: 'send', text: nextPrompt });
  } else if (wasBusy !== !!state.busy && queuedPrompts.length) {
    renderQueue();
  }

  if (hint) {
    const activeHint = Boolean(state.summarizing || state.busy || queuedPrompts.length > 0);
    if (hint.classList) hint.classList.toggle('hint-active', activeHint);
    if (state.summarizing) {
      hint.textContent = 'Summarizing conversation… Esc or Stop to cancel';
    } else if (state.busy) {
      hint.textContent = queuedPrompts.length
        ? `${queuedPrompts.length} queued · Esc or Stop to cancel`
        : 'Running… type to queue a follow-up · Esc or Stop to cancel';
    } else if (queuedPrompts.length) {
      hint.textContent = 'Queue paused — click Send next, edit a chip, or Clear';
    } else {
      hint.textContent = 'Enter sends · Shift+Enter newline';
    }
  }
  wasBusy = !!state.busy;
}

function handleIncomingMessage(msg) {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'state':
      applyState(msg.state);
      break;
    case 'transcript':
      clearSendPending();
      closeTurn();
      if (!state.busy) {
        currentToolName = '';
        paintNowBar();
      }
      transcriptEl.innerHTML = '';
      if (!msg.entries || !msg.entries.length) showWelcome();
      else {
        replayingTranscript = true;
        try {
          msg.entries.forEach(renderEvent);
          flushMarkdown();
          flushThinking();
          if (!state.busy) {
            settleInFlightTools('interrupted');
            currentToolName = '';
            paintNowBar();
          }
        } finally {
          replayingTranscript = false;
        }
        scrollDown(true);
      }
      break;
    case 'delta': {
      clearSendPending();
      const deltaBusy = msg.busy !== undefined ? Boolean(msg.busy) : state.busy;
      if (Array.isArray(msg.events) && msg.events.length) {
        replayingTranscript = true;
        try {
          msg.events.forEach(renderEvent);
          flushMarkdown();
          flushThinking();
          if (!deltaBusy) {
            settleInFlightTools('interrupted');
            currentToolName = '';
            paintNowBar();
          }
        } finally {
          replayingTranscript = false;
        }
        scrollDown();
      } else if (msg.busy === false) {
        settleInFlightTools('interrupted');
        currentToolName = '';
        paintNowBar();
      }
      break;
    }
    case 'clear':
      clearSendPending();
      closeTurn();
      currentToolName = '';
      paintNowBar();
      transcriptEl.innerHTML = '';
      lastPrompt = '';
      queuedPrompts = [];
      lastTurnFailedOrCancelled = false;
      renderQueue();
      showWelcome();
      break;
    case 'event':
      renderEvent(msg.event);
      break;
    case 'mcpServers':
      renderMcpServers(msg.servers, msg.error);
      break;
    case 'mcpSaveResult':
      mcpSaving = false;
      markMcpDirty();
      break;
    case 'codeStatus':
      applyCodeStatus(msg);
      break;
    case 'codeSearchResults':
      applyCodeSearchResults(msg);
      break;
    case 'openWebPreferences':
      clearSendPending();
      openWebPreferencesDialog();
      break;
    case 'prefill':
      inputEl.value = String(msg.text || '') + (inputEl.value || '');
      autosize();
      if (!hasOpenModalDialog()) inputEl.focus();
      break;
    case 'showHistory':
      clearSendPending();
      openHistoryOverlay();
      post({ type: 'listHistory' });
      break;
    case 'history':
      historyCache = msg.entries || [];
      if (historyOpen) renderHistoryEntries(historyCache);
      break;
    default:
      break;
  }
}

const hasPrivateBridge = typeof vscode.onMessage === 'function';
if (hasPrivateBridge) {
  vscode.onMessage(handleIncomingMessage);
}

window.addEventListener('message', (event) => {
  // In web/PWA mode (`http:`/`https:`), reject unverified cross-origin or foreign-source postMessages.
  const isHttp = typeof location !== 'undefined' && location && /^https?:$/i.test(location.protocol || '');
  if (isHttp) {
    if (hasPrivateBridge) return;
    if (event.origin !== location.origin || event.source !== window) return;
  }
  handleIncomingMessage(event.data);
});

const saved = vscode.getState();
if (saved && typeof saved.draft === 'string') inputEl.value = saved.draft;
autosize();
showWelcome();
post({ type: 'ready' });
if ($('mcpList')) post({ type: 'listMcp' });
if (!hasOpenModalDialog()) inputEl.focus();
