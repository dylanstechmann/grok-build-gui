// Bridges the webview chat client (media/chat.js) onto the local / Tailscale
// web server & iPhone PWA shell:
// - Cookie-persistence probe (HttpOnly grok_sid + X-Grok-CSRF vs. per-tab
//   sessionStorage token fallback for cross-site VS Code Simple Browser)
// - Inline pairing dialog on cold PWA load (401)
// - Private in-page message delivery (no spoofable window.postMessage)
// - Delta SSE catch-up (`?after=<bootId>:<epoch>:<seq>`) + iOS foreground reconnect
// - Markdown Blob download + Service Worker + user-gesture Web Push opt-in
(function () {
  const rawSearch = typeof location !== 'undefined' ? (location.search || '') : '';
  const rawHash = typeof location !== 'undefined' ? (location.hash || '') : '';
  const params = new URLSearchParams(rawSearch);
  const hashStr = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const hashParams = new URLSearchParams(hashStr);
  const initialHashToken = hashParams.get('t') || '';
  const initialQueryToken = params.get('t') || '';
  const initialToken = initialHashToken || initialQueryToken;
  const initialAction = params.get('action') || '';
  const TAB_TOKEN_KEY = 'grokTabToken';

  let tabToken = initialToken;
  if (!tabToken) {
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage) {
        tabToken = sessionStorage.getItem(TAB_TOKEN_KEY) || '';
      }
    } catch (_) { /* ignore */ }
  }

  // Always strip `#t=` and `?t=` from the visible URL bar immediately.
  if ((initialHashToken || initialQueryToken) && typeof history !== 'undefined' && history && typeof history.replaceState === 'function') {
    try {
      const cleanParams = new URLSearchParams(rawSearch);
      cleanParams.delete('t');
      const qs = cleanParams.toString();
      let nextHash = rawHash;
      if (initialHashToken) {
        const cleanHash = new URLSearchParams(hashStr);
        cleanHash.delete('t');
        const hs = cleanHash.toString();
        nextHash = hs ? '#' + hs : '';
      }
      const nextUrl = (location.pathname || '/') + (qs ? '?' + qs : '') + nextHash;
      history.replaceState(null, '', nextUrl);
    } catch (_) { /* ignore */ }
  }

  let useCookieAuth = false;
  let csrfToken = '';
  let source = null;
  let lastEventId = '';
  let disconnectedNotified = false;
  let hadConnected = false;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let connectGen = 0;
  let lastReconnectAt = 0;
  const RECONNECT_DEBOUNCE_MS = 500;
  let authReady = false;
  let sseOpen = false;
  let bootPromise = null;
  let pendingNewChat = initialAction === 'new';
  const pendingOutbound = [];
  let swRegistration = null;
  let pushEnabled = false;
  let pushSubscribed = false;
  let pushBusy = false;
  let pushPublicKey = '';
  let alertsBtnWired = false;
  const privateListeners = new Set();

  function readCookie(name) {
    if (typeof document === 'undefined' || !document || typeof document.cookie !== 'string') return '';
    const prefix = name + '=';
    for (const part of document.cookie.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        try { return decodeURIComponent(trimmed.slice(prefix.length)); } catch (_) { return trimmed.slice(prefix.length); }
      }
    }
    return '';
  }

  function deliver(msg) {
    if (msg && msg.type === 'downloadMarkdown') {
      triggerMarkdownDownload(msg);
      return;
    }
    if (privateListeners.size > 0) {
      for (const fn of privateListeners) {
        try { fn(msg); } catch (_) { /* ignore */ }
      }
      return;
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof MessageEvent === 'function') {
      window.dispatchEvent(new MessageEvent('message', { data: msg }));
    }
  }

  function dispatchNotice(text) {
    deliver({ type: 'event', event: { kind: 'addNotice', text } });
  }

  function triggerMarkdownDownload(msg) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      dispatchNotice(`Export ready: ${msg.filename || 'conversation.md'}`);
      return;
    }
    try {
      const blob = new Blob([String(msg.content || '')], { type: 'text/markdown;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = msg.filename || 'conversation.md';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ } }, 5000);
      dispatchNotice(`Downloaded ${a.download}`);
    } catch (_) {
      dispatchNotice('Could not download Markdown export in this browser.');
    }
  }

  function buildAuthHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    if (useCookieAuth) {
      const csrf = csrfToken || readCookie('grok_csrf');
      if (csrf) headers['X-Grok-CSRF'] = csrf;
    } else if (tabToken) {
      headers['X-Grok-Token'] = tabToken;
    }
    return headers;
  }

  function isSafeExternalUrl(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
    if (typeof URL === 'function') {
      try {
        const u = new URL(trimmed);
        if (u.username || u.password) return false;
        if (u.protocol === 'https:') return true;
        if (u.protocol === 'http:') {
          const host = String(u.hostname || '').toLowerCase();
          return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
        }
        return false;
      } catch (_) {
        return false;
      }
    }
    if (/^https:\/\/[^\s/@?#]+(?::\d{1,5})?(?:[/?#].*)?$/i.test(trimmed)) return true;
    return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i.test(trimmed);
  }

  function authUrl(basePath, ticket) {
    const qs = [];
    if (ticket) {
      qs.push('ticket=' + encodeURIComponent(ticket));
    } else if (!useCookieAuth && tabToken) {
      qs.push('t=' + encodeURIComponent(tabToken));
    }
    if (basePath === '/api/events' && lastEventId) qs.push('after=' + encodeURIComponent(lastEventId));
    return qs.length ? `${basePath}?${qs.join('&')}` : basePath;
  }

  async function requestSseTicket() {
    if (useCookieAuth || !tabToken || typeof fetch !== 'function') return '';
    try {
      const res = await fetch('/api/events/ticket', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildAuthHeaders(),
      });
      if (!res || !res.ok || typeof res.json !== 'function') return '';
      const data = await res.json();
      if (data && data.ok === true && typeof data.ticket === 'string' && data.ticket.length >= 16) {
        return data.ticket;
      }
    } catch (_) { /* fall back to ?t= on minimal servers/stubs */ }
    return '';
  }

  function showPairDialog(errText) {
    if (typeof document === 'undefined' || !document) return;
    const dlg = document.getElementById('pairDialog');
    if (!dlg) return;
    const errEl = document.getElementById('pairError');
    if (errEl) {
      if (errText) {
        errEl.textContent = errText;
        errEl.classList.remove('hidden');
      } else {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
    }
    if (dlg.classList && typeof dlg.classList.remove === 'function') {
      dlg.classList.remove('hidden');
    }
    if (!dlg.open) {
      if (typeof dlg.showModal === 'function') {
        try { dlg.showModal(); } catch (_) { /* fallback uses visible element */ }
      }
    }
    const inp = document.getElementById('pairTokenInput');
    if (inp && typeof inp.focus === 'function') inp.focus();
  }

  function hidePairDialog() {
    if (typeof document === 'undefined' || !document) return;
    const dlg = document.getElementById('pairDialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function' && dlg.open) {
      try { dlg.close(); } catch (_) { /* ignore */ }
    }
    dlg.classList.add('hidden');
  }

  async function parseErrorDetail(res, fallback) {
    if (res && typeof res.json === 'function') {
      try {
        const body = await res.json();
        if (body && typeof body.error === 'string' && body.error.trim()) {
          return body.error.trim();
        }
      } catch (_) { /* ignore */ }
    }
    return fallback;
  }

  async function authenticateWithToken(candidateToken) {
    let authRes;
    try {
      authRes = await fetch('/api/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: candidateToken }),
      });
    } catch (_) {
      // Network error or test stub without /api/auth — fall back to token mode.
      useCookieAuth = false;
      tabToken = candidateToken;
      return { ok: true, fallback: true };
    }

    if (!authRes || !authRes.ok) {
      const status = authRes ? authRes.status : 0;
      if (status === 401 || status === 403 || status === 429) {
        const detail = await parseErrorDetail(authRes, status === 429 ? 'Too many attempts — wait a minute.' : 'Invalid access token.');
        return { ok: false, status, error: detail };
      }
      // Unexpected 5xx or minimal unit-test mock: keep token fallback.
      useCookieAuth = false;
      tabToken = candidateToken;
      return { ok: true, fallback: true };
    }

    let authJson = {};
    if (typeof authRes.json === 'function') {
      try { authJson = await authRes.json(); } catch (_) { authJson = {}; }
    }
    csrfToken = (authJson && authJson.csrfToken) || readCookie('grok_csrf') || '';

    // Cookie-persistence probe: verify whether HttpOnly grok_sid persisted
    // (fails inside cross-site VS Code Simple Browser iframes).
    try {
      const probe = await fetch('/api/auth/session', {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (probe && probe.ok) {
        useCookieAuth = true;
        tabToken = '';
        try {
          if (typeof sessionStorage !== 'undefined' && sessionStorage) {
            sessionStorage.removeItem(TAB_TOKEN_KEY);
          }
        } catch (_) { /* ignore */ }
        if (typeof probe.json === 'function') {
          try {
            const pJson = await probe.json();
            if (pJson && pJson.csrfToken) csrfToken = pJson.csrfToken;
          } catch (_) { /* ignore */ }
        }
        return { ok: true, mode: 'cookie' };
      }
    } catch (_) { /* fall through to token mode */ }

    // Cross-site iframe dropped SameSite=Strict cookie: retain per-tab token in sessionStorage.
    useCookieAuth = false;
    tabToken = candidateToken;
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage) {
        sessionStorage.setItem(TAB_TOKEN_KEY, candidateToken);
      }
    } catch (_) { /* ignore */ }
    return { ok: true, mode: 'token' };
  }

  async function probeExistingSession() {
    try {
      const res = await fetch('/api/auth/session', {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (res && res.ok) {
        useCookieAuth = true;
        if (typeof res.json === 'function') {
          try {
            const data = await res.json();
            if (data && data.csrfToken) csrfToken = data.csrfToken;
          } catch (_) { /* ignore */ }
        }
        if (!csrfToken) csrfToken = readCookie('grok_csrf');
        return true;
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  function closeSource() {
    sseOpen = false;
    if (source) {
      try { source.close(); } catch (_) { /* ignore */ }
      source = null;
    }
  }

  function flushPendingOutbound() {
    if (!authReady || !sseOpen || !pendingOutbound.length) return;
    const queued = pendingOutbound.splice(0, pendingOutbound.length);
    for (const msg of queued) {
      dispatchPostMessage(msg);
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(reconnectAttempt, 4)));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function openEventSource(myGen, ticket) {
    if (myGen !== connectGen || source) return;
    source = new EventSource(authUrl('/api/events', ticket));
    source.onopen = () => {
      if (myGen !== connectGen) return;
      sseOpen = true;
      reconnectAttempt = 0;
      if (hadConnected && disconnectedNotified) {
        dispatchNotice('Reconnected to local Grok web server.');
      }
      hadConnected = true;
      disconnectedNotified = false;
      if (pendingNewChat) {
        pendingNewChat = false;
        sendPostMessage({ type: 'newChat' });
      }
      flushPendingOutbound();
    };
    source.onerror = () => {
      if (myGen !== connectGen) return;
      // Reset stuck busy state on disconnect without triggering queued prompt auto-dequeue;
      // server will push authoritative state on reconnect.
      deliver({ type: 'state', state: { busy: false, _disconnected: true } });
      const closed = Boolean(source && typeof source.readyState === 'number' && source.readyState === 2);
      const usedTicket = Boolean(ticket);
      if (!disconnectedNotified) {
        disconnectedNotified = true;
        dispatchNotice((closed || usedTicket)
          ? 'Connection to local Grok web server closed — checking session and reconnecting…'
          : 'Disconnected from local Grok web server — attempting to reconnect…');
      }
      // Single-use SSE tickets cannot be replayed by browser EventSource auto-reconnect:
      // close immediately so connect() mints a fresh ticket instead of triggering 401/403 loops.
      if (closed || usedTicket) {
        closeSource();
        if (typeof fetch === 'function') {
          fetch('/api/auth/session', {
            method: 'GET',
            credentials: 'same-origin',
            headers: buildAuthHeaders(),
          }).then((res) => {
            if (myGen !== connectGen) return;
            if (res && (res.status === 401 || res.status === 403)) {
              authReady = false;
              sseOpen = false;
              showPairDialog('Session expired — enter your access token to reconnect.');
            } else {
              scheduleReconnect();
            }
          }).catch(() => {
            if (myGen !== connectGen) return;
            scheduleReconnect();
          });
        } else {
          scheduleReconnect();
        }
      }
    };
    source.onmessage = (e) => {
      if (myGen !== connectGen) return;
      if (!sseOpen) {
        sseOpen = true;
        flushPendingOutbound();
      }
      if (e && typeof e.lastEventId === 'string' && e.lastEventId) {
        lastEventId = e.lastEventId;
      }
      let msg;
      try { msg = JSON.parse(e.data); } catch (_) { return; }
      deliver(msg);
    };
    // In standards-compliant browsers EventSource starts CONNECTING (readyState === 0)
    // and fires onopen once subscribed. For lightweight unit-test stubs that construct
    // an already-open EventSource without firing onopen, mark open and flush queued calls.
    if (source.readyState !== 0) {
      sseOpen = true;
      Promise.resolve().then(() => {
        if (myGen === connectGen) flushPendingOutbound();
      });
    }
  }

  function connect() {
    if (source) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const myGen = ++connectGen;
    sseOpen = false;
    if (!useCookieAuth && tabToken) {
      requestSseTicket().then((ticket) => {
        openEventSource(myGen, ticket);
      }).catch(() => {
        openEventSource(myGen, '');
      });
      return;
    }
    openEventSource(myGen, '');
  }

  function reconnectNow() {
    if (!authReady) return;
    const now = Date.now();
    if (source && source.readyState !== 2 && (now - lastReconnectAt) < RECONNECT_DEBOUNCE_MS) {
      return;
    }
    lastReconnectAt = now;
    closeSource();
    reconnectAttempt = 0;
    connect();
  }

  async function dispatchPostMessage(msg) {
    try {
      const res = await fetch('/api/message', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(msg),
      });
      if (!res.ok) {
        const fallback = `Request failed (HTTP ${res.status}). Check your token or local server.`;
        let body = null;
        if (typeof res.json === 'function') {
          try { body = await res.json(); } catch (_) { body = null; }
        }
        const detail = (body && typeof body.error === 'string' && body.error.trim()) ? body.error.trim() : fallback;
        const isPolicyDenied = Boolean(res.status === 403 && body && typeof body.code === 'string' && body.code);
        if (res.status === 401 || (res.status === 403 && !isPolicyDenied)) {
          authReady = false;
          sseOpen = false;
          showPairDialog(detail);
        }
        if (msg && msg.type === 'codeSearch') {
          deliver({ type: 'codeSearchResults', ok: false, question: String(msg.question || ''), notice: detail, results: [] });
        } else if (isPolicyDenied && sseOpen) {
          // Server already broadcast the authoritative policy notice + state over SSE.
        } else if (msg && msg.type === 'send') {
          deliver({ type: 'event', event: { kind: 'turn_error', message: detail, retryPrompt: msg.text } });
        } else {
          dispatchNotice(detail);
        }
        return;
      }
      if (typeof res.json === 'function') {
        try {
          const data = await res.json();
          if (data && data.clientAction) {
            deliver(data.clientAction);
          }
        } catch (_) { /* ignore empty/non-json ok body */ }
      }
    } catch (_) {
      const detail = 'Could not reach the local Grok web server. Make sure `npm run web` is still running.';
      if (msg && msg.type === 'codeSearch') {
        deliver({ type: 'codeSearchResults', ok: false, question: String(msg.question || ''), notice: detail, results: [] });
      } else if (msg && msg.type === 'send') {
        deliver({ type: 'event', event: { kind: 'turn_error', message: detail, retryPrompt: msg.text } });
      } else {
        dispatchNotice(detail);
      }
    }
  }

  async function sendPostMessage(msg) {
    if (msg && msg.type === 'openExternal') {
      if (isSafeExternalUrl(msg.href)) {
        window.open(msg.href.trim(), '_blank', 'noopener,noreferrer');
      }
      return;
    }
    // SSE `/api/events` handles initial state + transcript sync; skip chat.js's
    // synchronous boot-time `ready` ping so it never races ahead of cookie/CSRF init.
    if (msg && msg.type === 'ready') return;
    // Queue outbound messages until authenticated AND subscribed to SSE so cold
    // unpaired loads fire zero unauthenticated POST /api/message calls (0 403s)
    // and post-pair probes (like listMcp) arrive after SSE is listening.
    if (!authReady || !sseOpen) {
      const type = msg && msg.type;
      if ((type === 'listMcp' || type === 'codeStatus') && pendingOutbound.some((m) => m && m.type === type)) {
        return;
      }
      if (pendingOutbound.length < 50) pendingOutbound.push(msg);
      return;
    }
    await dispatchPostMessage(msg);
  }

  // ---- Service Worker & Web Push ("Enable Alerts") ----
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function initPushUi() {
    if (typeof document === 'undefined' || typeof navigator === 'undefined') return;
    if ('serviceWorker' in navigator && typeof navigator.serviceWorker.register === 'function') {
      try {
        swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      } catch (_) { swRegistration = null; }
    }
    const btn = document.getElementById('alertsBtn');
    if (!btn || !swRegistration || !('PushManager' in window) || typeof Notification === 'undefined') return;
    try {
      const res = await fetch('/api/push/vapid-public-key', {
        credentials: 'same-origin',
        headers: buildAuthHeaders(),
      });
      if (!res || !res.ok) return;
      const data = await res.json();
      if (!data || !data.enabled || !data.publicKey) return;
      pushEnabled = true;
      pushPublicKey = data.publicKey;
      const existing = await swRegistration.pushManager.getSubscription();
      updateAlertsButton(btn, Boolean(existing));
      btn.classList.remove('hidden');
      if (!alertsBtnWired) {
        alertsBtnWired = true;
        btn.addEventListener('click', () => togglePushSubscription(btn));
      }
    } catch (_) { /* push optional */ }
  }

  function updateAlertsButton(btn, subscribed) {
    pushSubscribed = Boolean(subscribed);
    btn.title = pushSubscribed ? 'Alerts enabled (click to disable)' : 'Enable Alerts';
    btn.setAttribute('aria-label', pushSubscribed ? 'Disable Alerts' : 'Enable Alerts');
    btn.setAttribute('aria-pressed', pushSubscribed ? 'true' : 'false');
    btn.textContent = pushSubscribed ? '🔔' : '🔕';
  }

  async function togglePushSubscription(btn) {
    if (!pushEnabled || !swRegistration || pushBusy) return;
    pushBusy = true;
    if (btn) btn.disabled = true;
    try {
      if (!pushSubscribed) {
        // Call Notification.requestPermission() synchronously inside the click gesture
        // BEFORE awaiting pushManager APIs (required by iOS Safari / WebKit).
        const permPromise = Notification.permission === 'granted'
          ? Promise.resolve('granted')
          : Notification.requestPermission();
        const perm = await permPromise;
        if (perm !== 'granted') {
          dispatchNotice('Notification permission was not granted.');
          return;
        }
        const existing = await swRegistration.pushManager.getSubscription();
        const sub = existing || await swRegistration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(pushPublicKey),
        });
        const res = await fetch('/api/push/subscribe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(sub.toJSON ? sub.toJSON() : sub),
        });
        if (!res.ok) {
          const detail = await parseErrorDetail(res, `Failed to enable alerts (HTTP ${res.status}).`);
          dispatchNotice(detail);
          return;
        }
        updateAlertsButton(btn, true);
        dispatchNotice('Push alerts enabled for completed turns.');
        return;
      }
      const existing = await swRegistration.pushManager.getSubscription();
      if (existing) {
        const endpoint = existing.endpoint;
        await existing.unsubscribe();
        await fetch('/api/push/subscribe', {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ endpoint }),
        });
      }
      updateAlertsButton(btn, false);
      dispatchNotice('Push alerts disabled.');
    } catch (err) {
      dispatchNotice(`Could not update push alerts: ${(err && err.message) || String(err)}`);
    } finally {
      pushBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  function wirePairDialog() {
    if (typeof document === 'undefined' || !document) return;
    const dlg = document.getElementById('pairDialog');
    if (dlg && typeof dlg.addEventListener === 'function') {
      dlg.addEventListener('cancel', (e) => {
        if (!authReady && e && typeof e.preventDefault === 'function') {
          e.preventDefault();
        }
      });
    }
    const submitBtn = document.getElementById('pairSubmit');
    const tokenInput = document.getElementById('pairTokenInput');
    if (!submitBtn || !tokenInput) return;
    const doPair = async () => {
      const val = String(tokenInput.value || '').trim();
      if (!val) {
        showPairDialog('Please enter your access token.');
        return;
      }
      const res = await authenticateWithToken(val);
      if (!res.ok) {
        showPairDialog(res.error || 'Authentication failed.');
        return;
      }
      tokenInput.value = '';
      hidePairDialog();
      authReady = true;
      closeSource();
      connect();
      initPushUi().catch(() => {});
    };
    submitBtn.addEventListener('click', doPair);
    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doPair();
      }
    });
  }

  function wireForegroundReconnect() {
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reconnectNow();
      });
    }
    if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
      window.addEventListener('pageshow', (e) => {
        if (!e || e.persisted || !source || source.readyState === 2) reconnectNow();
      });
      window.addEventListener('online', () => reconnectNow());
    }
  }

  async function boot() {
    wirePairDialog();
    wireForegroundReconnect();
    if (tabToken) {
      const res = await authenticateWithToken(tabToken);
      if (!res.ok) {
        showPairDialog(res.error || 'Invalid access token.');
        return;
      }
      authReady = true;
      connect();
      initPushUi().catch(() => {});
      return;
    }
    if (readCookie('grok_csrf')) {
      const existingOk = await probeExistingSession();
      if (existingOk) {
        authReady = true;
        connect();
        initPushUi().catch(() => {});
        return;
      }
    }
    showPairDialog('');
  }

  let booted = false;
  window.acquireVsCodeApi = function () {
    if (!booted) {
      booted = true;
      bootPromise = boot().catch(() => {});
    }
    return {
      postMessage: sendPostMessage,
      onMessage(fn) {
        if (typeof fn === 'function') privateListeners.add(fn);
        return () => privateListeners.delete(fn);
      },
      getState() {
        try { return JSON.parse(localStorage.getItem('grokGuiState') || 'null'); } catch (_) { return null; }
      },
      setState(state) {
        try { localStorage.setItem('grokGuiState', JSON.stringify(state)); } catch (_) { /* quota */ }
      },
    };
  };
})();
