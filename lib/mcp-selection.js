'use strict';

/**
 * Pure helpers for validating and diffing Grok MCP server enable/disable
 * selections. State changes are applied exclusively via the official
 * `grok mcp enable <name>` and `grok mcp disable <name>` CLI subcommands —
 * never by patching `~/.grok/config.toml` or cross-tool config files directly.
 */

const { redactSecrets } = require('./cli');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;

function isValidServerName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

function sanitizeSelectionMap(value) {
  const out = {};
  const rejected = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { map: out, rejected };
  }
  for (const [name, on] of Object.entries(value)) {
    if (!isValidServerName(name)) {
      rejected.push(String(name));
      continue;
    }
    out[name] = Boolean(on);
  }
  return { map: out, rejected };
}

/**
 * Computes the minimal list of `enable` / `disable` CLI actions required to
 * move `currentServers` (from `grok mcp list`) to `desiredLocal`.
 * Only known servers whose enabled state actually changed are returned.
 */
function diffMcpSelection(currentServers, desiredLocal) {
  const { map, rejected } = sanitizeSelectionMap(desiredLocal);
  const changes = [];
  const list = Array.isArray(currentServers) ? currentServers : [];
  for (const item of list) {
    if (!item || !isValidServerName(item.name)) continue;
    if (!Object.prototype.hasOwnProperty.call(map, item.name)) continue;
    const currentlyEnabled = !item.disabled;
    const desiredEnabled = Boolean(map[item.name]);
    if (currentlyEnabled === desiredEnabled) continue;
    changes.push({
      name: item.name,
      enabled: desiredEnabled,
      action: desiredEnabled ? 'enable' : 'disable',
    });
  }
  return { changes, rejected };
}

/**
 * Applies a list of validated MCP toggle actions sequentially via `runToggle`.
 * `runToggle(change)` must resolve to `{ ok, err, out, code, signal }`.
 */
async function applyMcpChanges(changes, runToggle) {
  const succeeded = [];
  const failed = [];
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change || !isValidServerName(change.name) || (change.action !== 'enable' && change.action !== 'disable')) {
      continue;
    }
    try {
      const res = await runToggle(change);
      if (res && res.ok) {
        succeeded.push(change);
      } else {
        const rawErr = (res && (res.err || res.out)) || `exit ${res ? res.code : 'error'}`;
        failed.push({
          name: change.name,
          action: change.action,
          error: redactSecrets(String(rawErr)).replace(/\s+/g, ' ').trim().slice(0, 200),
        });
      }
    } catch (err) {
      failed.push({
        name: change.name,
        action: change.action,
        error: redactSecrets(String((err && err.message) || err)).replace(/\s+/g, ' ').trim().slice(0, 200),
      });
    }
  }
  return { succeeded, failed };
}

function formatMcpSaveSummary(result, rejected) {
  const r = result || { succeeded: [], failed: [] };
  const badNames = Array.isArray(rejected) ? rejected : [];
  if (!r.succeeded.length && !r.failed.length) {
    if (badNames.length) return 'Ignored invalid MCP server names. No changes saved.';
    return 'No MCP server changes to save.';
  }
  if (!r.failed.length) {
    return 'MCP servers saved. The next turn uses this set.';
  }
  const failDetails = r.failed
    .map((f) => `${f.name} (${f.action}${f.error ? `: ${f.error}` : ''})`)
    .join('; ');
  if (r.succeeded.length) {
    return `Updated ${r.succeeded.length} MCP server(s), but failed to update: ${failDetails}.`;
  }
  return `Could not save MCP servers: ${failDetails}.`;
}

module.exports = {
  NAME_RE,
  isValidServerName,
  sanitizeSelectionMap,
  diffMcpSelection,
  applyMcpChanges,
  formatMcpSaveSummary,
};
