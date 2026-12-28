'use strict';

/**
 * Optional read-only real-CLI contract tests against the installed `grok` binary.
 * Never spawns paid/mutating turns (`-p`) or modifies `~/.grok` config.
 * Skips cleanly when `grok` is not installed on this machine.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const os = require('node:os');

const {
  resolveBinary,
  buildChildEnv,
  parseVersionOutput,
  parseModelsOutput,
  summarizeMcpList,
  runCliCommand,
} = require('../lib/cli');

async function probeRealGrok() {
  const bin = resolveBinary('', os.homedir(), process.env);
  const env = buildChildEnv(os.homedir(), process.env);
  const res = await runCliCommand(spawn, bin, ['--version'], {
    cwd: os.homedir(),
    env,
    timeoutMs: 10000,
  });
  if (!res.ok && res.errorCode === 'ENOENT') {
    return { available: false, bin, env, versionRes: res };
  }
  return { available: Boolean(res.ok || res.out || res.err), bin, env, versionRes: res };
}

test('real-cli (read-only): grok --version, --help, models, and mcp list match parser contracts', async (t) => {
  const probe = await probeRealGrok();
  if (!probe.available) {
    t.skip(`grok binary not found (${probe.bin}); skipping read-only real CLI contract check`);
    return;
  }

  // 1. --version parses a semver string
  const verOut = `${probe.versionRes.out || ''}\n${probe.versionRes.err || ''}`;
  const parsedVer = parseVersionOutput(verOut);
  assert.ok(parsedVer, `expected semver from grok --version, got: ${verOut.trim()}`);

  // 2. --help documents flags used by buildTurnArgs()
  const helpRes = await runCliCommand(spawn, probe.bin, ['--help'], {
    cwd: os.homedir(),
    env: probe.env,
    timeoutMs: 10000,
  });
  assert.equal(helpRes.ok, true, `grok --help exited ${helpRes.code}`);
  const helpText = `${helpRes.out || ''}\n${helpRes.err || ''}`;
  for (const flag of ['--output-format', '--permission-mode', '--resume']) {
    assert.ok(helpText.includes(flag), `grok --help should document ${flag}`);
  }

  // 3. `grok models` parses without throwing (signed-in OR signed-out are both valid read-only outcomes)
  const modelsRes = await runCliCommand(spawn, probe.bin, ['models'], {
    cwd: os.homedir(),
    env: probe.env,
    timeoutMs: 15000,
  });
  const parsedModels = parseModelsOutput(`${modelsRes.out || ''}\n${modelsRes.err || ''}`);
  assert.ok(Array.isArray(parsedModels.models), 'parseModelsOutput must return models array');
  assert.ok(parsedModels.auth === null || parsedModels.auth === 'signed-in' || parsedModels.auth === 'signed-out');

  // 4. `grok mcp list` parses cleanly with summarizeMcpList (read-only)
  const mcpRes = await runCliCommand(spawn, probe.bin, ['mcp', 'list'], {
    cwd: os.homedir(),
    env: probe.env,
    timeoutMs: 15000,
  });
  const items = summarizeMcpList(mcpRes.out || '');
  assert.ok(Array.isArray(items), 'summarizeMcpList must return an array');
  for (const item of items) {
    assert.ok(typeof item.name === 'string' && item.name.length > 0);
    assert.ok(item.kind === 'stdio' || item.kind === 'http');
    assert.equal(typeof item.disabled, 'boolean');
  }
});

test('real-cli (read-only): semantic.listKiloDatabases parses full kilo-query.js --list output (>4KB)', async (t) => {
  const fs = require('node:fs');
  const semantic = require('../lib/semantic');
  if (!fs.existsSync(semantic.KILO_QUERY)) {
    t.skip(`kilo-query.js not present at ${semantic.KILO_QUERY}`);
    return;
  }
  const client = semantic.createSemanticClient();
  const res = await client.listKiloDatabases('', { fresh: true });
  assert.equal(res.ok, true, `listKiloDatabases failed: ${res.error || 'unknown'}`);
  assert.ok(Array.isArray(res.databases), 'databases must be an array');
});
