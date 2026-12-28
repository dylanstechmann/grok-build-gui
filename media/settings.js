// Grok Build settings webview client. Handles tab switching, form binding,
// sign-in/sign-out, history management, and about info.
// Depends on media/extra-args.js (`globalThis.GrokExtraArgs`).
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const extraArgsMod = (typeof globalThis !== 'undefined' && globalThis.GrokExtraArgs)
  || (typeof window !== 'undefined' && window.GrokExtraArgs)
  || null;
if (!extraArgsMod || typeof extraArgsMod.parseExtraArgs !== 'function' || typeof extraArgsMod.formatExtraArgs !== 'function') {
  throw new Error('GrokExtraArgs (media/extra-args.js) must be loaded before media/settings.js');
}
const { parseExtraArgs, formatExtraArgs } = extraArgsMod;

const dateTimeFmt = typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
  ? new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })
  : null;

let state = {};
let generalDirty = false;
let extraArgsEdited = false;
let maxHistoryDirty = false;
let lastSaveAnchor = null;
let lastSaveTarget = null;
let pendingHistoryFocus = null;

const tabs = ['general', 'auth', 'history', 'about'];

function post(msg) { vscode.postMessage(msg); }

function setGeneralDirty(dirty) {
  generalDirty = !!dirty;
  const badge = $('setting-dirty');
  if (badge) badge.classList.toggle('hidden', !generalDirty);
}

function clearValidationError() {
  const errEl = $('setting-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  const stray = document.querySelector('.form-error-inline');
  if (stray) stray.remove();
}

function showValidationError(anchorEl, text) {
  const errEl = $('setting-error');
  if (errEl) {
    errEl.className = 'form-error save-flash';
    errEl.setAttribute('role', 'alert');
    errEl.textContent = text;
    errEl.classList.remove('hidden');
    return;
  }
  if (!anchorEl) return;
  clearValidationError();
  const note = document.createElement('div');
  note.className = 'form-error form-error-inline save-flash';
  note.setAttribute('role', 'alert');
  note.textContent = text;
  anchorEl.after(note);
}

function showTab(tab, moveFocus) {
  tabs.forEach((t) => {
    const btn = document.querySelector(`[data-tab="${t}"]`);
    const content = $(`tab-${t}`);
    if (!btn || !content) return;
    const isActive = t === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    btn.setAttribute('tabindex', isActive ? '0' : '-1');
    content.classList.toggle('hidden', !isActive);
    if (isActive && moveFocus && typeof btn.focus === 'function') btn.focus();
  });
  if (tab === 'auth') post({ type: 'getStats' });
  if (tab === 'history') post({ type: 'listHistory' });
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab, false));
  btn.addEventListener('keydown', (e) => {
    const idx = tabs.indexOf(btn.dataset.tab);
    if (idx < 0) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      showTab(tabs[nextIdx], true);
    }
  });
});

const confirmUnsavedDialog = $('confirm-unsaved-dialog');
if (confirmUnsavedDialog) {
  confirmUnsavedDialog.addEventListener('close', () => {
    const choice = confirmUnsavedDialog.returnValue;
    confirmUnsavedDialog.returnValue = '';
    if (choice === 'discard') {
      setGeneralDirty(false);
      maxHistoryDirty = false;
      post({ type: 'closeSettingsPanel' });
    } else {
      const backBtn = $('back');
      if (backBtn && typeof backBtn.focus === 'function') backBtn.focus();
    }
  });
}

if ($('back')) {
  $('back').addEventListener('click', () => {
    if ((generalDirty || maxHistoryDirty) && confirmUnsavedDialog && typeof confirmUnsavedDialog.showModal === 'function') {
      confirmUnsavedDialog.returnValue = '';
      confirmUnsavedDialog.showModal();
      return;
    }
    post({ type: 'closeSettingsPanel' });
  });
}

// Track unsaved edits on General tab & maxHistory so background state broadcasts never clobber user input.
[
  'setting-model', 'setting-mode', 'setting-showthinking', 'setting-exepath',
  'setting-extraargs', 'setting-includefile', 'setting-ctxwindow',
  'setting-compactmodel', 'setting-streampartial', 'setting-effort', 'setting-timestamps',
  'setting-emb-source', 'setting-emb-kilodb', 'setting-emb-autohint',
  'setting-emb-limit', 'setting-emb-minscore',
].forEach((id) => {
  const el = $(id);
  if (!el) return;
  const mark = () => {
    setGeneralDirty(true);
    clearValidationError();
    if (id === 'setting-extraargs') extraArgsEdited = true;
  };
  el.addEventListener('input', mark);
  el.addEventListener('change', mark);
});

if ($('setting-maxhistory')) {
  const markMax = () => { maxHistoryDirty = true; };
  $('setting-maxhistory').addEventListener('input', markMax);
  $('setting-maxhistory').addEventListener('change', markMax);
}

function flashSaved(anchorEl, text) {
  if (!anchorEl) return;
  const note = document.createElement('div');
  note.className = 'save-flash';
  note.setAttribute('role', 'status');
  note.textContent = text || 'Saved.';
  anchorEl.after(note);
  setTimeout(() => note.remove(), 2200);
}

if ($('setting-save')) {
  $('setting-save').addEventListener('click', () => {
    const rawArgs = $('setting-extraargs') ? $('setting-extraargs').value.trim() : '';
    const extraArgs = extraArgsEdited
      ? parseExtraArgs(rawArgs)
      : (Array.isArray(state.extraArgs) ? state.extraArgs.slice() : parseExtraArgs(rawArgs));
    const values = {
      defaultModel: $('setting-model') ? $('setting-model').value : '',
      permissionMode: $('setting-mode') ? $('setting-mode').value : 'bypassPermissions',
      showThinking: $('setting-showthinking') ? $('setting-showthinking').checked : true,
      executablePath: $('setting-exepath') ? $('setting-exepath').value.trim() : '',
      extraArgs,
    };
    if ($('setting-includefile')) values.autoIncludeActiveFile = $('setting-includefile').checked;
    if ($('setting-ctxwindow')) {
      const n = Number($('setting-ctxwindow').value);
      values.contextWindowTokens = Number.isFinite(n) ? (n < 0 ? -1 : Math.floor(n)) : 0;
    }
    if ($('setting-compactmodel')) values.compactModel = $('setting-compactmodel').value.trim();
    if ($('setting-streampartial')) values.streamPartial = $('setting-streampartial').checked;
    if ($('setting-effort')) values.reasoningEffort = $('setting-effort').value;
    if ($('setting-timestamps')) values.timestamps = $('setting-timestamps').value;
    if ($('setting-emb-source')) values['embeddings.source'] = $('setting-emb-source').value;
    if ($('setting-emb-kilodb')) values['embeddings.kiloDb'] = $('setting-emb-kilodb').value;
    if ($('setting-emb-autohint')) values['embeddings.autoHint'] = $('setting-emb-autohint').value;
    if ($('setting-emb-limit')) {
      const n = Number($('setting-emb-limit').value);
      values['embeddings.searchLimit'] = Number.isFinite(n) ? Math.max(1, Math.min(50, Math.floor(n))) : 8;
    }
    if ($('setting-emb-minscore')) {
      const n = Number($('setting-emb-minscore').value);
      values['embeddings.searchMinScore'] = Number.isFinite(n) ? Math.max(0, Math.min(1, Math.round(n * 1000) / 1000)) : 0.35;
    }
    // Keep generalDirty true until settingsResult({ ok: true }) confirms persistence.
    lastSaveAnchor = $('setting-save');
    lastSaveTarget = 'general';
    post({ type: 'updateSettings', values });
  });
}

if ($('auth-signin')) $('auth-signin').addEventListener('click', () => post({ type: 'signIn' }));
if ($('auth-signout')) {
  $('auth-signout').addEventListener('click', () => {
    const status = $('auth-status');
    if (status) status.textContent = 'Auth status: signing out…';
    $('auth-signout').disabled = true;
    post({ type: 'signOut' });
  });
}
if ($('auth-refresh')) {
  $('auth-refresh').addEventListener('click', () => {
    const status = $('auth-status');
    if (status) status.textContent = 'Auth status: checking…';
    post({ type: 'refreshAuth' });
  });
}

if ($('history-list')) $('history-list').addEventListener('click', () => post({ type: 'listHistory' }));

if ($('history-save-max')) {
  $('history-save-max').addEventListener('click', () => {
    const raw = Number($('setting-maxhistory') ? $('setting-maxhistory').value : 200);
    const clamped = Math.max(10, Math.min(1000, Math.floor(Number.isFinite(raw) ? raw : 200)));
    if ($('setting-maxhistory')) $('setting-maxhistory').value = String(clamped);
    lastSaveAnchor = $('history-save-max');
    lastSaveTarget = 'maxHistory';
    post({ type: 'updateSetting', key: 'maxHistory', value: clamped });
  });
}

const confirmClearDialog = $('confirm-clear-dialog');
if (confirmClearDialog) {
  confirmClearDialog.addEventListener('close', () => {
    const choice = confirmClearDialog.returnValue;
    confirmClearDialog.returnValue = '';
    if (choice === 'confirm') {
      post({ type: 'clearAllHistory' });
      const out = $('history-list-out');
      if (out) out.innerHTML = '<div class="history-empty">No conversations yet.</div>';
    }
    const trigger = $('history-clear');
    if (trigger && typeof trigger.focus === 'function') trigger.focus();
  });
}

if ($('history-clear')) {
  $('history-clear').addEventListener('click', () => {
    if (confirmClearDialog && typeof confirmClearDialog.showModal === 'function') {
      confirmClearDialog.returnValue = '';
      confirmClearDialog.showModal();
    } else {
      post({ type: 'clearAllHistory' });
    }
  });
}

function renderAuth(auth) {
  const status = $('auth-status');
  const signinBtn = $('auth-signin');
  const signoutBtn = $('auth-signout');
  if (!status) return;
  if (signoutBtn) signoutBtn.disabled = false;
  if (auth === 'signed-in') {
    status.textContent = 'Auth status: Signed in';
    if (signinBtn) signinBtn.style.display = 'none';
    if (signoutBtn) signoutBtn.style.display = 'inline-block';
  } else if (auth === 'signed-out') {
    status.textContent = 'Auth status: Not signed in';
    if (signinBtn) signinBtn.style.display = 'inline-block';
    if (signoutBtn) signoutBtn.style.display = 'none';
  } else {
    status.textContent = 'Auth status: Unknown';
    if (signinBtn) signinBtn.style.display = 'inline-block';
    if (signoutBtn) signoutBtn.style.display = 'none';
  }
}

function renderStats(stats) {
  if (!stats || typeof stats !== 'object') return;
  const status = $('auth-status');
  if (!status) return;
  let extra = '';
  if (stats.sessionId) {
    extra = ` · Session: ${String(stats.sessionId).slice(0, 8)}`;
    if (stats.contextWindow) {
      const ctxTok = stats.lastContextTokens || 0;
      const pct = stats.contextUsedPercent != null ? `${stats.contextUsedPercent.toFixed(1)}%` : '?';
      extra += ` · Context: ${pct} (${ctxTok.toLocaleString()}/${stats.contextWindow.toLocaleString()})`;
    }
    if (typeof stats.turnCount === 'number') {
      extra += ` · Turns: ${stats.turnCount}`;
    }
  }
  const base = status.textContent.replace(/ · .*$/, '');
  status.textContent = base + extra;
}

function renderHistory(entries) {
  const out = $('history-list-out');
  if (!out) return;
  if (!entries || !entries.length) {
    out.innerHTML = '<div class="history-empty">No conversations yet.</div>';
    if (pendingHistoryFocus) {
      pendingHistoryFocus = null;
      const listBtn = $('history-list');
      if (listBtn && typeof listBtn.focus === 'function') listBtn.focus();
    }
    return;
  }
  const frag = document.createDocumentFragment();
  let currentGroup = null;
  const rowButtons = [];
  const groupOf = (e) => {
    if (e.pinned) return 'Pinned';
    const d = new Date(e.updatedAt);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = isNaN(d.getTime()) ? 0 : d.getTime();
    if (t >= startOfToday) return 'Today';
    if (t >= startOfToday - 86400e3) return 'Yesterday';
    if (t >= startOfToday - 7 * 86400e3) return 'This week';
    if (t >= startOfToday - 30 * 86400e3) return 'This month';
    return 'Earlier';
  };
  for (let rowIdx = 0; rowIdx < entries.length; rowIdx++) {
    const e = entries[rowIdx];
    const entryTitle = e.title || 'Untitled';
    const group = groupOf(e);
    if (group !== currentGroup) {
      currentGroup = group;
      const head = document.createElement('div');
      head.className = 'history-group';
      head.textContent = group;
      frag.appendChild(head);
    }
    const div = document.createElement('div');
    div.className = 'entry';
    const text = document.createElement('div');
    text.className = 'entry-text';
    const title = document.createElement('strong');
    title.textContent = entryTitle;
    title.title = entryTitle;
    const meta = document.createElement('span');
    meta.className = 'entry-meta';
    const d = new Date(e.updatedAt);
    const date = isNaN(d.getTime()) ? '' : (dateTimeFmt ? dateTimeFmt.format(d) : d.toLocaleString());
    const preview = e.preview ? ' — ' + String(e.preview) : '';
    const metaText = date + preview;
    meta.textContent = metaText;
    meta.title = metaText;
    text.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'entry-actions';

    const mkBtn = (label, cls, titleAttr, ariaLabel, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.className = cls;
      if (titleAttr) b.title = titleAttr;
      b.setAttribute('aria-label', ariaLabel);
      b.addEventListener('click', fn);
      return b;
    };

    const loadBtn = mkBtn('Open', 'history-load', 'Load this conversation', `Open ${entryTitle}`, () => {
      post({ type: 'loadHistory', id: e.id });
    });
    const forkBtn = mkBtn('Fork', 'history-load', 'Duplicate into a new seeded session', `Fork ${entryTitle}`, () => {
      post({ type: 'forkHistory', id: e.id });
    });
    const exportBtn = mkBtn('Export', 'history-load', 'Export as Markdown', `Export ${entryTitle}`, () => {
      post({ type: 'exportHistory', id: e.id });
    });
    const pinLabel = e.pinned ? 'Unpin' : 'Pin';
    const pinBtn = mkBtn(pinLabel, 'history-load', e.pinned ? 'Unpin' : 'Pin to top', `${pinLabel} ${entryTitle}`, () => {
      pendingHistoryFocus = { id: e.id, cls: 'pin', fallbackIdx: rowIdx };
      post({ type: 'togglePinHistory', id: e.id });
    });
    const delBtn = mkBtn('Delete', 'history-del', 'Delete conversation', `Delete ${entryTitle}`, () => {
      actions.innerHTML = '';
      const confirmBtn = mkBtn('Confirm delete', 'history-del history-confirm', 'Confirm deletion', `Confirm delete ${entryTitle}`, () => {
        pendingHistoryFocus = { id: null, cls: 'open', fallbackIdx: rowIdx };
        post({ type: 'deleteHistory', id: e.id });
        renderHistory(entries.filter((x) => x.id !== e.id));
      });
      const cancelBtn = mkBtn('Cancel', 'history-load', 'Cancel deletion', `Cancel delete ${entryTitle}`, () => {
        actions.innerHTML = '';
        actions.append(loadBtn, forkBtn, exportBtn, pinBtn, delBtn);
        if (typeof delBtn.focus === 'function') delBtn.focus();
      });
      actions.append(confirmBtn, cancelBtn);
      if (typeof confirmBtn.focus === 'function') confirmBtn.focus();
    });

    actions.append(loadBtn, forkBtn, exportBtn, pinBtn, delBtn);
    rowButtons.push({ id: e.id, loadBtn, pinBtn });
    div.append(text, actions);
    frag.appendChild(div);
  }
  out.innerHTML = '';
  out.appendChild(frag);

  if (pendingHistoryFocus) {
    const req = pendingHistoryFocus;
    pendingHistoryFocus = null;
    let targetBtn = null;
    if (req.id) {
      const match = rowButtons.find((r) => r.id === req.id);
      if (match) targetBtn = req.cls === 'pin' ? match.pinBtn : match.loadBtn;
    }
    if (!targetBtn && rowButtons.length) {
      const idx = Math.min(Math.max(0, req.fallbackIdx || 0), rowButtons.length - 1);
      targetBtn = rowButtons[idx].loadBtn;
    }
    if (targetBtn && typeof targetBtn.focus === 'function') targetBtn.focus();
  }
}

let knownKiloDbs = [];

function populateKiloDbOptions(databases, selectedDb) {
  const sel = $('setting-emb-kilodb');
  if (!sel) return;
  const list = Array.isArray(databases) ? databases : knownKiloDbs;
  const chosen = generalDirty ? sel.value : String(selectedDb || '');
  const sig = list.map((d) => `${d.dbName}:${d.blocks}:${d.compatible ? 1 : 0}`).join('|') + '||' + chosen;
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    let html = '<option value="">Auto (folder / workspace)</option>';
    if (chosen && !list.some((d) => d.dbName === chosen)) {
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

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'codeStatus': {
      if (Array.isArray(msg.databases)) {
        knownKiloDbs = msg.databases.slice();
        const emb = state.embeddings || {};
        populateKiloDbOptions(knownKiloDbs, msg.kiloDb !== undefined ? msg.kiloDb : emb.kiloDb);
      }
      break;
    }
    case 'state': {
      const next = msg.state || {};
      state = Object.assign(state, next);
      renderAuth(state.auth);

      const modelSel = $('setting-model');
      if (modelSel) {
        const list = Array.isArray(next.models) ? next.models.slice() : [];
        const configured = next.configuredModel !== undefined ? next.configuredModel : (next.model || '');
        const currentSel = generalDirty ? modelSel.value : configured;
        if (currentSel && !list.includes(currentSel)) list.unshift(currentSel);
        const defaultHint = next.model && !configured ? ` (${next.model})` : '';
        const sig = list.join('|') + '||' + defaultHint;
        if (modelSel.dataset.sig !== sig) {
          modelSel.dataset.sig = sig;
          modelSel.innerHTML = `<option value="">CLI default${esc(defaultHint)}</option>`
            + list.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
        }
        if (modelSel.value !== (currentSel || '')) modelSel.value = currentSel || '';
      }

      if (!generalDirty) {
        const modeSel = $('setting-mode');
        if (modeSel && next.mode) {
          if (!modeSel.dataset.sig) {
            modeSel.dataset.sig = 'modes-v1';
            const modes = ['bypassPermissions', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'default'];
            const labels = {
              bypassPermissions: 'Tools: auto',
              acceptEdits: 'Edits: auto',
              auto: 'Auto-review',
              plan: 'Plan (read-only)',
              dontAsk: 'Strict',
              default: 'Ask',
            };
            modeSel.innerHTML = modes.map((m) => `<option value="${esc(m)}">${labels[m]}</option>`).join('');
          }
          if (modeSel.value !== next.mode) modeSel.value = next.mode;
        }
        if ($('setting-showthinking')) $('setting-showthinking').checked = next.showThinking !== false;
        if ($('setting-exepath')) $('setting-exepath').value = next.executablePath || '';
        if ($('setting-extraargs')) $('setting-extraargs').value = formatExtraArgs(next.extraArgs || []);
        if ($('setting-includefile')) $('setting-includefile').checked = next.autoIncludeActiveFile === true;
        if ($('setting-ctxwindow')) $('setting-ctxwindow').value = String(next.contextWindowTokens ?? 0);
        if ($('setting-compactmodel')) $('setting-compactmodel').value = next.compactModel || '';
        if ($('setting-streampartial')) $('setting-streampartial').checked = next.streamPartial !== false;
        if ($('setting-effort')) $('setting-effort').value = next.reasoningEffort || '';
        if ($('setting-timestamps')) $('setting-timestamps').value = next.timestamps || 'off';
        const emb = next.embeddings && typeof next.embeddings === 'object' ? next.embeddings : {};
        if ($('setting-emb-source')) $('setting-emb-source').value = emb.source || 'auto';
        populateKiloDbOptions(knownKiloDbs, emb.kiloDb || '');
        if ($('setting-emb-autohint')) $('setting-emb-autohint').value = emb.autoHint || 'first-turn';
        if ($('setting-emb-limit')) $('setting-emb-limit').value = String(emb.searchLimit != null ? emb.searchLimit : 8);
        if ($('setting-emb-minscore')) $('setting-emb-minscore').value = String(emb.searchMinScore != null ? emb.searchMinScore : 0.35);
      }

      if (!maxHistoryDirty && $('setting-maxhistory') && next.maxHistory) {
        $('setting-maxhistory').value = String(next.maxHistory);
      }

      if (next.sessionStats) renderStats(next.sessionStats);

      const cv = $('cli-version');
      if (cv) {
        if (next.cliVersion) cv.textContent = `CLI version: ${next.cliVersion}`;
        else if (next.trusted === false) cv.textContent = 'CLI version: workspace untrusted';
        else if (next.cliChecked) cv.textContent = 'CLI version: unavailable (check executable path)';
      }
      break;
    }
    case 'settingsResult': {
      const anchor = lastSaveAnchor || $('setting-save');
      const target = lastSaveTarget;
      lastSaveAnchor = null;
      lastSaveTarget = null;
      if (msg.ok) {
        if (target === 'maxHistory') {
          maxHistoryDirty = false;
        } else {
          setGeneralDirty(false);
          extraArgsEdited = false;
        }
        clearValidationError();
        flashSaved(anchor, 'Saved.');
      } else {
        const bad = Array.isArray(msg.rejected) && msg.rejected.length ? msg.rejected.join(', ') : 'unknown field';
        const detail = msg.error ? ` (${msg.error})` : '';
        showValidationError(anchor, `Rejected invalid value for: ${bad}${detail}`);
      }
      break;
    }
    case 'stats':
      renderStats(msg.stats);
      break;
    case 'history':
      renderHistory(msg.entries);
      break;
    default:
      break;
  }
});

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

showTab('general', false);
post({ type: 'ready' });
