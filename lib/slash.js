'use strict';

/**
 * Shared built-in slash command definitions and lookup logic for both
 * the VS Code extension and the standalone local web GUI.
 */

const BUILTIN_SLASH_COMMANDS = [
  { command: '/plan', aliases: [], description: 'Plan the work, then carry it out in this turn', handler: 'handlePlan', steerKind: 'plan', argsHint: '[task]', needsArg: false, webSupported: true },
  { command: '/deep-planning', aliases: ['/deepplan'], description: 'Inspect carefully, then finish the work in this turn', handler: 'handleDeepPlanning', steerKind: 'deep-planning', argsHint: '[task]', needsArg: false, webSupported: true },
  { command: '/review', aliases: [], description: 'Review the current work and fix the problems found', handler: 'handleReview', steerKind: 'review', argsHint: '[target]', needsArg: false, webSupported: true },
  { command: '/review-team', aliases: [], description: 'Review correctness, security, and tests, then fix clear problems', handler: 'handleReviewTeam', steerKind: 'review-team', argsHint: '[target]', needsArg: false, webSupported: true },
  { command: '/boost', aliases: [], description: 'Keep working until the task is done or truly blocked', handler: 'handleBoost', steerKind: 'boost', argsHint: '[task]', needsArg: false, webSupported: true },
  { command: '/search', aliases: [], description: 'Search the workspace in the local code index', handler: 'handleSearch', argsHint: '<question>', needsArg: true, webSupported: true },
  { command: '/mcp', aliases: [], description: 'List MCP servers configured for Grok', handler: 'handleMcp', argsHint: null, needsArg: false, webSupported: true },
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

// Security and control built-in commands can never be shadowed by skills.
// Non-security steering shortcuts (entries with `steerKind`) may be overridden
// by a user or trusted-workspace SKILL.md skill of the same name.
const RESERVED_BUILTIN_NAMES = new Set();
for (const entry of BUILTIN_SLASH_COMMANDS) {
  if (entry.steerKind) continue;
  RESERVED_BUILTIN_NAMES.add(entry.command.toLowerCase());
  for (const a of entry.aliases || []) {
    RESERVED_BUILTIN_NAMES.add(a.toLowerCase());
  }
}

const SAFE_SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_DESC_LIMIT = 220;

function clipSkillText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, SKILL_DESC_LIMIT);
}

function skillMenuDescription(text) {
  const clean = clipSkillText(text);
  return clean ? `Skill: ${clean}` : 'User skill';
}

function steerEffortOverride(current) {
  const value = String(current || '').trim();
  if (!value || value === 'low' || value === 'medium') return 'high';
  return '';
}

function buildSteerPrompt(kind, task) {
  const text = String(task || '').trim();
  const builders = {
    plan: (item) => [
      'Plan the work, then carry it out in this same turn.',
      'Inspect the workspace first. Use other projects in the workspace when the task needs them.',
      'Write a short plan, then implement it. Do not stop for confirmation unless you are blocked by a missing secret or a destructive action.',
      'When one step finishes, start the next. Verify the result before you stop.',
      item ? `Task: ${item}` : 'Task: continue the current work to a finished result.',
    ].join('\n'),
    'deep-planning': (item) => [
      'Do a deep pass before editing, then carry the work through in this same turn.',
      'Inspect the workspace and any other projects the task depends on.',
      'Cover the goal, the steps, the risks, and how you will check the result. Then implement every step.',
      'Do not stop for optional questions. Continue until the work is done or you are blocked by a missing secret or a destructive action.',
      item ? `Task: ${item}` : 'Task: finish the current work.',
    ].join('\n'),
    review: (item) => [
      'Review the current changes and fix the problems you find in this same turn.',
      'Look for bugs, missing checks, and regressions. Apply the fixes instead of only listing them.',
      'Use other workspace projects when the change reaches them. Verify the result before you stop.',
      item ? `Review target: ${item}` : 'Review target: the work in this conversation.',
    ].join('\n'),
    'review-team': (item) => [
      'Review this work from several angles in one turn: correctness, security, missing tests, and whether it matches the request.',
      'Fix clear problems as you find them. End with a short verdict of what changed and what remains.',
      'Do not stop between angles to ask whether to continue.',
      item ? `Review target: ${item}` : 'Review target: the work in this conversation.',
    ].join('\n'),
    boost: (item) => [
      'Work autonomously until the task is done or you are truly blocked.',
      'Use other workspace projects when the task needs them.',
      'Do not pause for status checks or optional questions. Verify the result before you stop.',
      item ? `Task: ${item}` : 'Task: continue until the current work is finished.',
    ].join('\n'),
  };
  const build = builders[kind];
  return build ? build(text) : '';
}

function splitSlashInput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return { cmd: '', rest: '', arg1: '' };
  const wsIdx = trimmed.search(/\s/);
  if (wsIdx === -1) return { cmd: trimmed.toLowerCase(), rest: '', arg1: '' };
  const cmd = trimmed.slice(0, wsIdx).toLowerCase();
  const after = trimmed.slice(wsIdx);
  // Strip only the horizontal space(s) or single leading newline right after `/cmd`,
  // preserving subsequent newlines, code fences, and indentation verbatim.
  const rest = after.replace(/^[ \t]+/, '').replace(/^\r?\n/, '').replace(/\s+$/, '');
  const arg1Match = rest.match(/^\S+/);
  const arg1 = arg1Match ? arg1Match[0] : '';
  return { cmd, rest, arg1 };
}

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
 * Security/control built-ins and their aliases always take precedence over skills;
 * user/repo SKILL.md skills take precedence over non-security steering shortcuts.
 */
function lookupSlashCommand(cmdToken, registry) {
  const cmd = String(cmdToken || '').toLowerCase();
  if (!cmd.startsWith('/')) return null;

  // 1. Security/control built-in primary command or alias always wins.
  for (const entry of registry.values()) {
    if (!entry.builtin || entry.steerKind) continue;
    if (entry.command === cmd || (entry.aliases && entry.aliases.includes(cmd))) {
      return entry;
    }
  }
  // 2. User/workspace skills (may override steering shortcuts, never control built-ins).
  const direct = registry.get(cmd);
  if (direct && !direct.builtin) return direct;
  // 3. Steering shortcut primary command or alias.
  for (const entry of registry.values()) {
    if (!entry.builtin || !entry.steerKind) continue;
    if (entry.command === cmd || (entry.aliases && entry.aliases.includes(cmd))) {
      return entry;
    }
  }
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
      argsHint: entry.argsHint ? String(entry.argsHint) : '',
      needsArg: Boolean(entry.needsArg),
      builtin: entry.builtin !== false,
      steerKind: entry.steerKind || '',
    });
  }
  return out;
}

module.exports = {
  BUILTIN_SLASH_COMMANDS,
  RESERVED_BUILTIN_NAMES,
  SKILL_DESC_LIMIT,
  isReservedBuiltinCommand,
  isValidSkillName,
  clipSkillText,
  skillMenuDescription,
  steerEffortOverride,
  buildSteerPrompt,
  splitSlashInput,
  createBuiltinRegistry,
  lookupSlashCommand,
  serializeSlashCommandsForUi,
};
