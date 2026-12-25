'use strict';

/**
 * Shared built-in slash command definitions and lookup logic for both
 * the VS Code extension and the standalone local web GUI.
 */

const BUILTIN_SLASH_COMMANDS = [
  { command: '/context-window', aliases: [], description: 'Show context window size and usage', handler: 'handleContextWindow', argsHint: null, needsArg: false, webSupported: true },
  { command: '/usage', aliases: ['/cost'], description: 'Show session token and cost totals', handler: 'handleUsage', argsHint: '[session-id]', needsArg: false, webSupported: true },
  { command: '/settings', aliases: ['/config', '/preferences', '/prefs'], description: 'Open settings panel', handler: 'handleSettings', argsHint: null, needsArg: false, webSupported: true },
  { command: '/history', aliases: [], description: 'Open conversation history list', handler: 'handleHistory', argsHint: null, needsArg: false, webSupported: true },
  { command: '/login', aliases: [], description: 'Log in or re-authenticate', handler: 'handleLogin', argsHint: null, needsArg: false, webSupported: true },
  { command: '/logout', aliases: [], description: 'Log out', handler: 'handleLogout', argsHint: null, needsArg: false, webSupported: true },
  { command: '/privacy', aliases: [], description: 'Show privacy and data retention info', handler: 'handlePrivacy', argsHint: null, needsArg: false, webSupported: true },
  { command: '/timestamps', aliases: [], description: 'Set timestamp display (off|minimal|on)', handler: 'handleTimestamps', argsHint: '<off|minimal|on>', needsArg: true, webSupported: true },
  { command: '/always-approve', aliases: ['/yolo'], description: 'Auto-approve all tool executions', handler: 'handleAlwaysApprove', argsHint: null, needsArg: false, webSupported: true },
  { command: '/auto-review', aliases: ['/auto'], description: 'Auto-review safe tools', handler: 'handleAutoReview', argsHint: null, needsArg: false, webSupported: true },
  { command: '/multiline', aliases: ['/ml'], description: 'Show multiline input hint', handler: 'handleMultiline', argsHint: null, needsArg: false, webSupported: true },
  { command: '/compact', aliases: [], description: 'Summarize so far and continue in a fresh session (uses your subscription)', handler: 'handleCompact', argsHint: null, needsArg: false, webSupported: true },
  { command: '/model', aliases: ['/m'], description: 'Switch model, or list models with no argument', handler: 'handleModel', argsHint: '[model-id]', needsArg: false, webSupported: true },
  { command: '/new', aliases: [], description: 'Start a new chat', handler: 'handleNew', argsHint: null, needsArg: false, webSupported: true },
  { command: '/export', aliases: ['/md'], description: 'Export the current conversation as Markdown', handler: 'handleExport', argsHint: null, needsArg: false, webSupported: true },
  { command: '/effort', aliases: [], description: 'Set reasoning effort (low|medium|high|xhigh)', handler: 'handleEffort', argsHint: '<low|medium|high|xhigh>', needsArg: true, webSupported: true },
  { command: '/skills', aliases: [], description: 'List discovered user-invocable skills', handler: 'handleSkillsList', argsHint: null, needsArg: false, webSupported: true },
];

const RESERVED_BUILTIN_NAMES = new Set();
for (const entry of BUILTIN_SLASH_COMMANDS) {
  RESERVED_BUILTIN_NAMES.add(entry.command.toLowerCase());
  for (const a of entry.aliases || []) {
    RESERVED_BUILTIN_NAMES.add(a.toLowerCase());
  }
}

const SAFE_SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isReservedBuiltinCommand(cmd) {
  return RESERVED_BUILTIN_NAMES.has(String(cmd || '').toLowerCase());
}

function isValidSkillName(name) {
  return SAFE_SKILL_NAME_RE.test(String(name || ''));
}

function createBuiltinRegistry() {
  const map = new Map();
  for (const entry of BUILTIN_SLASH_COMMANDS) {
    map.set(entry.command, { ...entry, aliases: (entry.aliases || []).slice(), builtin: true });
  }
  return map;
}

/**
 * Resolves a slash command string against a registry map.
 * Built-in primary commands and built-in aliases always take precedence over skills.
 */
function lookupSlashCommand(cmdToken, registry) {
  const cmd = String(cmdToken || '').toLowerCase();
  if (!cmd.startsWith('/')) return null;

  // 1. Built-in primary command or built-in alias always wins.
  for (const entry of registry.values()) {
    if (!entry.builtin) continue;
    if (entry.command === cmd || (entry.aliases && entry.aliases.includes(cmd))) {
      return entry;
    }
  }
  // 2. User skills (cannot shadow built-ins or their aliases).
  const direct = registry.get(cmd);
  if (direct && !direct.builtin) return direct;
  return null;
}

function serializeSlashCommandsForUi(registry, opts) {
  const webOnly = Boolean(opts && opts.webOnly);
  const out = [];
  for (const entry of registry.values()) {
    if (webOnly && !entry.webSupported) continue;
    out.push({
      cmd: entry.command,
      aliases: (entry.aliases || []).slice(),
      desc: entry.description,
      needsArg: Boolean(entry.needsArg),
    });
  }
  return out;
}

module.exports = {
  BUILTIN_SLASH_COMMANDS,
  RESERVED_BUILTIN_NAMES,
  isReservedBuiltinCommand,
  isValidSkillName,
  createBuiltinRegistry,
  lookupSlashCommand,
  serializeSlashCommandsForUi,
};
