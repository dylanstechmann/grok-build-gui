'use strict';

// Shared code-index & embeddings orchestration controller used by both
// `extension.js` (VS Code) and `web/server.js` (standalone Web / PWA).
// Zero VS Code dependencies.

const semanticDefaults = require('./semantic');

function normalizeEmbeddingsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kiloDbRaw = typeof src.kiloDb === 'string' ? src.kiloDb.trim() : '';
  return {
    source: semanticDefaults.normalizeEmbeddingSource(src.source),
    kiloDb: kiloDbRaw && semanticDefaults.isValidKiloDbName(kiloDbRaw) ? kiloDbRaw : '',
    autoHint: semanticDefaults.normalizeAutoHint(src.autoHint),
    searchLimit: semanticDefaults.clampLimit(src.searchLimit),
    searchMinScore: semanticDefaults.clampMinScore(src.searchMinScore),
  };
}

function createCodeIndexController(opts) {
  const options = opts || {};
  const getSemantic = typeof options.getSemantic === 'function'
    ? options.getSemantic
    : () => options.semantic;
  const getCwd = typeof options.getCwd === 'function' ? options.getCwd : () => '';
  const getWorkspaceRoot = typeof options.getWorkspaceRoot === 'function'
    ? options.getWorkspaceRoot
    : getCwd;
  const isTrusted = typeof options.isTrusted === 'function' ? options.isTrusted : () => false;
  const getConfig = typeof options.getConfig === 'function'
    ? options.getConfig
    : () => normalizeEmbeddingsConfig({});
  const postCodeStatus = typeof options.postCodeStatus === 'function' ? options.postCodeStatus : () => {};
  const postSearchResult = typeof options.postSearchResult === 'function' ? options.postSearchResult : () => {};
  const postNotice = typeof options.postNotice === 'function' ? options.postNotice : () => {};
  const logger = options.logger || null;
  const untrustedStatusText = options.untrustedStatusText || 'Trust this workspace to search code.';
  const untrustedSearchText = options.untrustedSearchText || 'Trust this workspace before searching code.';
  const untrustedBuildText = options.untrustedBuildText || 'Trust this workspace before building a code index.';
  const untrustedProxyText = options.untrustedProxyText || 'Trust this workspace before controlling the embedding proxy.';
  const untrustedClearText = options.untrustedClearText || 'Trust this workspace before clearing a local index.';

  let statusSeq = 0;
  let lastStatus = null;
  let probed = false;
  let lastDatabases = [];
  let lastProgress = null;
  let disposed = false;
  let activeProbeAbort = null;
  let activeProbeFresh = false;

  function lookupKiloDbWorkspacePath(dbName, dbList) {
    if (!dbName) return '';
    const list = Array.isArray(dbList) ? dbList : lastDatabases;
    const hit = list.find((d) => d && d.dbName === dbName);
    return (hit && typeof hit.workspacePath === 'string') ? hit.workspacePath : '';
  }

  function logWarn(msg) {
    if (logger && typeof logger.warn === 'function') {
      try { logger.warn(semanticDefaults.redact(msg, 1000)); } catch (_) { /* ignore */ }
    }
  }

  function currentConfig() {
    return normalizeEmbeddingsConfig(getConfig());
  }

  function proxyStartCmd() {
    const sem = getSemantic();
    return (sem && (sem.PROXY_START_CMD || sem.PROXY_START_HINT)) || semanticDefaults.PROXY_START_CMD;
  }

  function buildPayload(overrides) {
    const cfg = currentConfig();
    const sem = getSemantic();
    const cwd = getCwd();
    return Object.assign({
      type: 'codeStatus',
      trusted: Boolean(isTrusted()),
      summary: 'Code search',
      detail: '',
      root: cwd,
      localName: '',
      source: '',
      requestedSource: cfg.source,
      scope: 'folder',
      dbName: '',
      explicitKiloDb: false,
      prefix: '',
      foundDim: 0,
      reason: '',
      blocks: 0,
      indexedAt: '',
      indexing: Boolean(sem && typeof sem.isIndexing === 'function' && sem.isIndexing()),
      progress: lastProgress,
      proxyUp: false,
      proxyHealth: {
        up: false,
        ok: false,
        model: '',
        dim: 0,
        cached: 0,
        cacheBackend: '',
        pid: 0,
        uptimeSec: 0,
        migrating: false,
      },
      ready: false,
      hasLocalIndex: false,
      kiloDb: cfg.kiloDb,
      databases: lastDatabases.slice(),
      autoHint: cfg.autoHint,
      searchLimit: cfg.searchLimit,
      searchMinScore: cfg.searchMinScore,
      proxyStartCmd: proxyStartCmd(),
      canBuildLocal: false,
      canClearLocal: false,
    }, overrides || {});
  }

  function rankDatabasesForTarget(dbs, cwd, wsRoot) {
    if (!Array.isArray(dbs) || !dbs.length) return [];
    const cwdHash = cwd ? semanticDefaults.pathHash(cwd) : '';
    const wsHash = wsRoot ? semanticDefaults.pathHash(wsRoot) : '';
    const norm = (p) => String(p || '').replace(/\/+$/, '');
    const nCwd = norm(cwd);
    const nWs = norm(wsRoot);
    const scoreOf = (db) => {
      const name = String((db && db.dbName) || '');
      const wp = norm(db && db.workspacePath);
      if ((nCwd && wp === nCwd) || (cwdHash && (name.includes(`-${cwdHash}-`) || name.endsWith(`-${cwdHash}`)))) {
        return db.ready ? 0 : 1;
      }
      if ((nWs && wp === nWs) || (wsHash && (name.includes(`-${wsHash}-`) || name.endsWith(`-${wsHash}`)))) {
        return db.ready ? 2 : 3;
      }
      if (db && db.ready) return 4;
      if (db && db.compatible) return 5;
      return 6;
    };
    return dbs.slice().sort((a, b) => scoreOf(a) - scoreOf(b));
  }

  async function publishStatus(pubOpts) {
    if (disposed) return null;
    const pOpts = pubOpts || {};
    let fresh = Boolean(pOpts.fresh);
    const target = pOpts.target;
    const seq = ++statusSeq;
    const expectedCwd = getCwd();
    const expectedWsRoot = getWorkspaceRoot();

    if (!isTrusted()) {
      probed = true;
      lastDatabases = [];
      lastProgress = null;
      const payload = buildPayload({
        trusted: false,
        summary: untrustedStatusText,
        root: expectedCwd,
        databases: [],
      });
      lastStatus = payload;
      postCodeStatus(payload, target);
      return payload;
    }

    if (activeProbeAbort) {
      if (activeProbeFresh) fresh = true;
      try { activeProbeAbort.abort(); } catch (_) { /* ignore */ }
    }
    const probeAc = new AbortController();
    activeProbeAbort = probeAc;
    activeProbeFresh = fresh;

    const sem = getSemantic();
    const cfg = currentConfig();
    try {
      const listP = typeof sem.listKiloDatabases === 'function'
        ? sem.listKiloDatabases('', { fresh, signal: probeAc.signal }).catch(() => ({ ok: false, databases: [] }))
        : Promise.resolve({ ok: false, databases: [] });

      let kiloDbWsPath = lookupKiloDbWorkspacePath(cfg.kiloDb);
      let listRes = null;
      if (cfg.kiloDb && !kiloDbWsPath) {
        listRes = await listP;
        if (disposed || seq !== statusSeq || getCwd() !== expectedCwd) return null;
        if (listRes && Array.isArray(listRes.databases)) {
          kiloDbWsPath = lookupKiloDbWorkspacePath(cfg.kiloDb, listRes.databases);
        }
      }

      const describeP = sem.describeTarget(expectedCwd, expectedWsRoot, {
        logger,
        source: cfg.source,
        kiloDb: cfg.kiloDb,
        kiloDbWorkspacePath: kiloDbWsPath || undefined,
        limit: cfg.searchLimit,
        minScore: cfg.searchMinScore,
        freshProxy: fresh,
        freshKilo: fresh,
        signal: probeAc.signal,
      });

      const [st, resolvedList] = listRes
        ? [await describeP, listRes]
        : await Promise.all([describeP, listP]);
      if (activeProbeAbort === probeAc) {
        activeProbeAbort = null;
        activeProbeFresh = false;
      }
      if (disposed || seq !== statusSeq || getCwd() !== expectedCwd) return null;

      if (resolvedList && Array.isArray(resolvedList.databases)) {
        lastDatabases = rankDatabasesForTarget(resolvedList.databases, expectedCwd, expectedWsRoot);
      }
      const indexing = Boolean(typeof sem.isIndexing === 'function' && sem.isIndexing());
      if (!indexing) lastProgress = null;
      else if (typeof sem.getProgress === 'function' && sem.getProgress()) {
        lastProgress = sem.getProgress();
      }

      const proxyUp = Boolean(st && st.proxyUp);
      const source = (st && st.source) || '';
      const hasLocalIndex = Boolean((st && st.hasLocalIndex) || source === 'local');
      const hasDedicatedReadyKilo = Boolean(
        source === 'kilo'
        && Boolean(st && st.ready)
        && ((st && st.scope === 'folder') || Boolean(st && st.explicitKiloDb))
      );
      const canBuildLocal = Boolean(
        proxyUp
        && !indexing
        && cfg.source !== 'off'
        && cfg.source !== 'kilo'
        && (cfg.source === 'local' || !hasDedicatedReadyKilo)
      );
      const canClearLocal = Boolean(hasLocalIndex && !indexing);
      const progressText = indexing && lastProgress && lastProgress.text
        ? `Indexing… ${lastProgress.text}`
        : 'Indexing… this spends embedding money.';

      const payload = buildPayload({
        trusted: true,
        summary: indexing ? progressText : ((st && st.summary) || 'Code search'),
        detail: (st && st.detail) || '',
        root: (st && st.root) || expectedCwd,
        localName: (st && st.localName) || (st && st.name) || '',
        source,
        requestedSource: cfg.source,
        scope: (st && st.scope) || 'folder',
        dbName: (st && st.dbName) || '',
        explicitKiloDb: Boolean(st && st.explicitKiloDb),
        prefix: (st && st.prefix) || '',
        foundDim: Number(st && st.foundDim) || 0,
        reason: (st && st.reason) || '',
        blocks: Number(st && st.blocks) || 0,
        indexedAt: (st && st.indexedAt) || '',
        indexing,
        progress: lastProgress,
        proxyUp,
        proxyHealth: (st && st.proxyHealth) || {
          up: proxyUp,
          ok: proxyUp,
          model: '',
          dim: 0,
          cached: 0,
          cacheBackend: '',
          pid: 0,
          uptimeSec: 0,
          migrating: false,
        },
        ready: Boolean(st && st.ready),
        hasLocalIndex,
        databases: lastDatabases.slice(),
        canBuildLocal,
        canClearLocal,
      });
      probed = true;
      lastStatus = payload;
      postCodeStatus(payload, target);
      return payload;
    } catch (err) {
      if (activeProbeAbort === probeAc) {
        activeProbeAbort = null;
        activeProbeFresh = false;
      }
      if (disposed || seq !== statusSeq || getCwd() !== expectedCwd) return null;
      logWarn(`Code status check failed: ${(err && err.message) || String(err)}`);
      probed = true;
      const payload = buildPayload({
        trusted: true,
        summary: 'Code search is unavailable.',
        root: expectedCwd,
      });
      lastStatus = payload;
      postCodeStatus(payload, target);
      return payload;
    }
  }

  async function refresh(refreshOpts) {
    if (disposed) return;
    const rOpts = refreshOpts || {};
    const target = rOpts.target;
    if (!isTrusted()) {
      postNotice(untrustedBuildText, target);
      await publishStatus({ fresh: true, target });
      return;
    }
    const sem = getSemantic();
    const cfg = currentConfig();
    const cwd = getCwd();
    const wsRoot = getWorkspaceRoot();
    let lastProgressPushAt = 0;

    let started;
    try {
      started = await sem.beginIndex(cwd, wsRoot, {
        logger,
        source: cfg.source,
        kiloDb: cfg.kiloDb,
        forceLocal: Boolean(rOpts.forceLocal || cfg.source === 'local'),
        onProgress: (prog) => {
          if (disposed) return;
          lastProgress = prog;
          const now = Date.now();
          if (now - lastProgressPushAt < 250 && prog.phase !== 'done') return;
          lastProgressPushAt = now;
          if (lastStatus) {
            const updated = Object.assign({}, lastStatus, {
              indexing: true,
              progress: prog,
              summary: prog && prog.text ? `Indexing… ${prog.text}` : 'Indexing… this spends embedding money.',
            });
            lastStatus = updated;
            postCodeStatus(updated);
          }
        },
      });
    } catch (err) {
      if (disposed) return;
      logWarn(`Code index start failed: ${(err && err.message) || String(err)}`);
      postNotice('Code index failed.', target);
      await publishStatus({ fresh: true, target });
      return;
    }

    if (disposed) return;
    postNotice((started && started.notice) || 'Code index did not start.', target);
    await publishStatus({ fresh: false, target });

    if (started && started.promise) {
      started.promise.then((res) => {
        if (disposed) return;
        lastProgress = null;
        const msg = (res && res.notice) || (res && res.ok
          ? `Code index finished for ${started.name}.`
          : 'Code index failed.');
        postNotice(msg);
        return publishStatus({ fresh: true });
      }).catch((err) => {
        if (disposed) return;
        lastProgress = null;
        logWarn(`Code index promise rejected: ${(err && err.message) || String(err)}`);
        postNotice('Code index failed.');
        return publishStatus({ fresh: true });
      });
    }
  }

  async function cancel(cancelOpts) {
    if (disposed) return;
    const target = cancelOpts && cancelOpts.target;
    if (!isTrusted()) {
      postNotice(untrustedBuildText, target);
      return;
    }
    const sem = getSemantic();
    if (!sem || typeof sem.cancelIndex !== 'function') {
      postNotice('Cancel is not supported by this semantic client.', target);
      return;
    }
    const res = sem.cancelIndex();
    postNotice((res && res.notice) || 'Cancelling code index…', target);
    await publishStatus({ fresh: false, target });
  }

  async function clearLocal(clearOpts) {
    if (disposed) return;
    const target = clearOpts && clearOpts.target;
    if (!isTrusted()) {
      postNotice(untrustedClearText, target);
      return;
    }
    const sem = getSemantic();
    if (!sem || typeof sem.clearLocalIndex !== 'function') {
      postNotice('Clearing local index is not supported by this semantic client.', target);
      return;
    }
    try {
      const res = await sem.clearLocalIndex(getCwd(), getWorkspaceRoot(), { logger });
      if (disposed) return;
      postNotice((res && res.notice) || 'Could not clear local index.', target);
    } catch (err) {
      if (disposed) return;
      logWarn(`Clear local index failed: ${(err && err.message) || String(err)}`);
      postNotice('Could not clear local index.', target);
    }
    if (!disposed) await publishStatus({ fresh: true, target });
  }

  async function search(question, searchOpts) {
    if (disposed) return { ok: false, notice: 'Code search unavailable.', results: [] };
    const sOpts = searchOpts || {};
    const inline = Boolean(sOpts.inline);
    const target = sOpts.target;
    if (!isTrusted()) {
      const msg = untrustedSearchText;
      if (inline) postSearchResult({ type: 'codeSearchResults', ok: false, question: String(question || ''), notice: msg, results: [] }, target);
      else postNotice(msg, target);
      return { ok: false, notice: msg, results: [] };
    }
    const sem = getSemantic();
    const cfg = currentConfig();
    let found = null;
    try {
      let kiloDbWsPath = lookupKiloDbWorkspacePath(cfg.kiloDb);
      if (cfg.kiloDb && !kiloDbWsPath && typeof sem.listKiloDatabases === 'function') {
        const listRes = await sem.listKiloDatabases('', { fresh: false }).catch(() => ({ ok: false, databases: [] }));
        if (listRes && Array.isArray(listRes.databases)) {
          lastDatabases = rankDatabasesForTarget(listRes.databases, getCwd(), getWorkspaceRoot());
          kiloDbWsPath = lookupKiloDbWorkspacePath(cfg.kiloDb, listRes.databases);
        }
      }
      found = await sem.queryIndex(getCwd(), getWorkspaceRoot(), question, {
        logger,
        source: cfg.source,
        kiloDb: cfg.kiloDb,
        kiloDbWorkspacePath: kiloDbWsPath || undefined,
        limit: cfg.searchLimit,
        minScore: cfg.searchMinScore,
      });
    } catch (err) {
      logWarn(`Code search failed: ${(err && err.message) || String(err)}`);
      found = null;
    }
    if (disposed) return { ok: false, notice: 'Search cancelled.', results: [] };
    const noticeText = (found && found.notice) || 'Search failed.';
    const results = (found && Array.isArray(found.results))
      ? found.results
      : semanticDefaults.parseSearchResults(noticeText);
    const out = {
      ok: Boolean(found && found.ok),
      notice: noticeText,
      results,
      source: (found && found.source) || '',
      dbName: (found && found.dbName) || '',
      prefix: (found && found.prefix) || '',
    };
    if (inline) {
      postSearchResult({
        type: 'codeSearchResults',
        ok: out.ok,
        question: String(question || '').trim(),
        notice: out.notice,
        results: out.results,
        source: out.source,
        dbName: out.dbName,
        prefix: out.prefix,
      }, target);
    } else {
      postNotice(out.notice, target, { isSearch: true, results: out.results });
    }
    return out;
  }

  async function startProxy(proxyOpts) {
    if (disposed) return;
    const target = proxyOpts && proxyOpts.target;
    if (!isTrusted()) {
      postNotice(untrustedProxyText, target);
      return;
    }
    const sem = getSemantic();
    if (!sem || typeof sem.startProxy !== 'function') {
      postNotice(`Start proxy manually: ${proxyStartCmd()}`, target);
      return;
    }
    try {
      const res = await sem.startProxy({ logger });
      if (disposed) return;
      postNotice((res && res.notice) || 'Could not start embedding proxy.', target);
    } catch (err) {
      if (disposed) return;
      logWarn(`startProxy failed: ${(err && err.message) || String(err)}`);
      postNotice('Could not start embedding proxy.', target);
    }
    if (!disposed) await publishStatus({ fresh: true, target });
  }

  async function stopProxy(proxyOpts) {
    if (disposed) return;
    const target = proxyOpts && proxyOpts.target;
    if (!isTrusted()) {
      postNotice(untrustedProxyText, target);
      return;
    }
    const sem = getSemantic();
    if (!sem || typeof sem.stopProxy !== 'function') {
      postNotice('Stop proxy is not supported by this semantic client.', target);
      return;
    }
    try {
      const res = await sem.stopProxy({ logger });
      if (disposed) return;
      postNotice((res && res.notice) || 'Could not stop embedding proxy.', target);
    } catch (err) {
      if (disposed) return;
      logWarn(`stopProxy failed: ${(err && err.message) || String(err)}`);
      postNotice('Could not stop embedding proxy.', target);
    }
    if (!disposed) await publishStatus({ fresh: true, target });
  }

  async function getTurnHint(hintOpts) {
    if (disposed || !isTrusted()) return '';
    const hOpts = hintOpts || {};
    const cfg = currentConfig();
    if (cfg.source === 'off' || cfg.autoHint === 'off') return '';
    if (cfg.autoHint === 'first-turn' && hOpts.isFirstTurn === false) return '';
    const sem = getSemantic();
    try {
      const kiloDbWsPath = lookupKiloDbWorkspacePath(cfg.kiloDb);
      const st = await sem.describeTarget(getCwd(), getWorkspaceRoot(), {
        hintOnly: true,
        logger,
        source: cfg.source,
        kiloDb: cfg.kiloDb,
        kiloDbWorkspacePath: kiloDbWsPath || undefined,
        limit: cfg.searchLimit,
        minScore: cfg.searchMinScore,
        signal: hOpts.signal,
      });
      return (st && st.hint) || '';
    } catch (err) {
      logWarn(`Code search hint check failed: ${(err && err.message) || String(err)}`);
      return '';
    }
  }

  function dispose() {
    disposed = true;
    statusSeq += 1;
    lastProgress = null;
    if (activeProbeAbort) {
      try { activeProbeAbort.abort(); } catch (_) { /* ignore */ }
      activeProbeAbort = null;
      activeProbeFresh = false;
    }
    const sem = getSemantic();
    if (sem && typeof sem.dispose === 'function') {
      return Promise.resolve(sem.dispose()).catch(() => {});
    }
    return Promise.resolve();
  }

  return {
    publishStatus,
    refresh,
    cancel,
    clearLocal,
    search,
    startProxy,
    stopProxy,
    getTurnHint,
    getLastStatus: () => lastStatus,
    getLastDatabases: () => lastDatabases.slice(),
    isProbed: () => probed,
    dispose,
  };
}

module.exports = {
  normalizeEmbeddingsConfig,
  createCodeIndexController,
};
