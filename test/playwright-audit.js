'use strict';

/**
 * Real-Chromium Playwright visual, layout, contrast, touch-target, and
 * interaction audit for `web/server.js` + `web/public/bridge.js` + `media/chat.js`.
 *
 * Run explicitly (NOT part of zero-dep `npm test`):
 *   node test/playwright-audit.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ROOT, makeFakeProc } = require('./helpers');
const { createWebServer } = require(path.join(ROOT, 'web/server.js'));

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (_) {
    const npxRoot = path.join(os.homedir(), '.npm', '_npx');
    if (fs.existsSync(npxRoot)) {
      for (const entry of fs.readdirSync(npxRoot)) {
        const candidate = path.join(npxRoot, entry, 'node_modules', 'playwright');
        if (fs.existsSync(candidate)) {
          return require(candidate);
        }
      }
    }
    throw new Error('Playwright not found. Set NODE_PATH to cached playwright node_modules.');
  }
}

function findChromiumExecutable(chromium) {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1247', 'chrome-linux64', 'chrome'),
    path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome'),
    chromium.executablePath(),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function parseRgbString(str) {
  const s = String(str || '').trim();
  const hex = s.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    return [
      parseInt(hex[1].slice(0, 2), 16),
      parseInt(hex[1].slice(2, 4), 16),
      parseInt(hex[1].slice(4, 6), 16),
    ];
  }
  const rgb = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function relativeLuminance([r, g, b]) {
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(colorA, colorB) {
  const a = parseRgbString(colorA);
  const b = parseRgbString(colorB);
  if (!a || !b) return 0;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function createMockSpawn(cliState) {
  return (_bin, args) => {
    const proc = makeFakeProc();
    if (args[0] === 'models') {
      setImmediate(() => {
        if (!cliState.signedIn) {
          proc.stdout.emit('data', 'Not logged in.\n');
        } else {
          proc.stdout.emit('data', 'You are logged in with grok.com.\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n');
        }
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc;
    }
    if (args.includes('-p')) {
      setImmediate(() => {
        const richMd = [
          '### Audit Summary',
          '',
          '1. Verified responsive layout across sidebar & mobile',
          '2. Verified touch targets and WCAG contrast',
          '',
          '```js',
          'const veryLongIdentifierNameForMobileOverflowChecking = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";',
          '```',
          '',
          '| Check | Result | Notes |',
          '| --- | --- | --- |',
          '| Contrast | Pass | WCAG AA >= 4.5:1 |',
          '| Overflow | Pass | Zero horizontal scroll |',
        ].join('\n');

        proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'pw-audit-sid-1', model: 'grok-4.7', apiKeySource: 'oauth' }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking layout constraints and responsive wrapping.' } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-edit-1', name: 'edit', input: {} } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 1,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                file_path: 'packages/very/long/nested/directory/name/for/narrow/sidebar/verification.js',
                old_string: 'const oldValue = false;',
                new_string: 'const ok = true;',
              }),
            },
          },
        }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tool-edit-1', content: 'Updated file successfully.', is_error: false }],
          },
        }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: richMd } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 2 } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 12000, output_tokens: 800, cache_read_input_tokens: 4000 } } }) + '\n');
        proc.stdout.emit('data', JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 900,
          total_cost_usd: 0.012,
          session_id: 'pw-audit-sid-1',
          result: richMd,
          usage: { input_tokens: 12000, output_tokens: 800 },
          modelUsage: { 'grok-4.7': { contextWindow: 256000 } },
        }) + '\n');
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc;
    }
    setImmediate(() => {
      proc.exitCode = 0;
      proc.emit('close', 0, null);
    });
    return proc;
  };
}

async function auditTouchTargets(page, label, selector) {
  const undersized = await page.evaluate((sel) => {
    const bad = [];
    const els = document.querySelectorAll(sel);
    for (const el of els) {
      if (el.closest('.hidden') || el.closest('dialog:not([open])')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.height < 43.5) {
        bad.push({ tag: el.tagName, id: el.id || '', cls: el.className || '', h: Math.round(r.height * 10) / 10 });
      }
    }
    return bad;
  }, selector);
  assert.deepEqual(undersized, [], `${label}: touch targets < 44px on coarse pointer: ${JSON.stringify(undersized)}`);
}

async function runProfileAudit(browser, profile) {
  const { name, viewport, colorScheme, isMobile, runInteractiveFlows } = profile;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `grok-pw-home-${name}-`));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), `grok-pw-cwd-${name}-`));
  const cliState = { signedIn: false };
  const token = `pw-audit-secret-token-${name}`;

  const app = createWebServer({
    homeDir: tmpHome,
    cwd: tmpCwd,
    port: 0,
    bind: '127.0.0.1',
    token,
    trustWorkspace: true,
    spawn: createMockSpawn(cliState),
    logger: { info() {}, warn() {}, error() {} },
  });

  const port = await app.start(0, 0);
  await app.refreshCliInfo();

  const context = await browser.newContext({
    viewport,
    colorScheme,
    isMobile,
    hasTouch: Boolean(isMobile),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String((err && err.stack) || err));
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}/`;
    if (profile.useHashToken) {
      await page.goto(`${baseUrl}#t=${encodeURIComponent(token)}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !String(window.location.hash || '').includes('t='));
    } else if (profile.useQueryToken) {
      await page.goto(`${baseUrl}?t=${encodeURIComponent(token)}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !new URL(window.location.href).searchParams.has('t'));
    } else {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#pairDialog[open]');

      // Verify #pairDialog cannot be dismissed with Escape while !authReady
      await page.keyboard.press('Escape');
      await page.waitForTimeout(80);
      const stillOpen = await page.locator('#pairDialog').evaluate((d) => Boolean(d.open));
      assert.equal(stillOpen, true, `${name}: Escape must not dismiss #pairDialog before pairing`);

      // Focus should be on #pairTokenInput (not stolen by #input)
      const activeId = await page.evaluate(() => document.activeElement && document.activeElement.id);
      assert.equal(activeId, 'pairTokenInput', `${name}: focus must remain on #pairTokenInput while #pairDialog is open`);

      // Submitting a valid token closes #pairDialog cleanly
      await page.fill('#pairTokenInput', token);
      await page.click('#pairSubmit');
      await page.waitForFunction(() => {
        const d = document.getElementById('pairDialog');
        return !d || !d.open;
      });
    }

    await page.waitForSelector('.welcome');

    // Theme-color meta tags, #signIn icon, contrast & initial overflow check
    const initialAudit = await page.evaluate(() => {
      const lightMeta = document.querySelector('meta[name="theme-color"][media*="light"]');
      const darkMeta = document.querySelector('meta[name="theme-color"][media*="dark"]');
      const signInText = (document.getElementById('signIn') || {}).textContent || '';
      const cs = getComputedStyle(document.documentElement);
      const sendCs = getComputedStyle(document.getElementById('send'));
      const bodyCs = getComputedStyle(document.body);
      return {
        hasLightMeta: Boolean(lightMeta && lightMeta.getAttribute('content')),
        hasDarkMeta: Boolean(darkMeta && darkMeta.getAttribute('content')),
        signInText: signInText.trim(),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyBg: bodyCs.backgroundColor,
        bodyFg: bodyCs.color,
        btnBg: sendCs.backgroundColor,
        btnFg: sendCs.color,
        editorBgVar: cs.getPropertyValue('--vscode-editor-background').trim(),
      };
    });

    assert.equal(initialAudit.hasLightMeta, true, `${name}: missing light-mode theme-color meta`);
    assert.equal(initialAudit.hasDarkMeta, true, `${name}: missing dark-mode theme-color meta`);
    assert.equal(initialAudit.signInText, '🔑', `${name}: #signIn must use 🔑 icon`);
    assert.ok(
      initialAudit.scrollWidth <= initialAudit.innerWidth,
      `${name}: initial horizontal overflow ${initialAudit.scrollWidth} > ${initialAudit.innerWidth}`
    );

    const textContrast = contrastRatio(initialAudit.bodyFg, initialAudit.bodyBg);
    const btnContrast = contrastRatio(initialAudit.btnFg, initialAudit.btnBg);
    assert.ok(textContrast >= 4.5, `${name}: body contrast ${textContrast.toFixed(2)} < 4.5 (${initialAudit.bodyFg} on ${initialAudit.bodyBg})`);
    assert.ok(btnContrast >= 4.5, `${name}: button contrast ${btnContrast.toFixed(2)} < 4.5 (${initialAudit.btnFg} on ${initialAudit.btnBg})`);

    if (runInteractiveFlows) {
      // 1. Signed-out Web welcome CTA: Copy command + Refresh status without clearing .welcome
      await page.waitForSelector('.welcome-signin:not(.hidden)');
      const welcomeBtns = await page.evaluate(() => ({
        signInText: (document.getElementById('welcomeSignInBtn') || {}).textContent || '',
        refreshVisible: !document.getElementById('welcomeRefreshAuthBtn').classList.contains('hidden'),
      }));
      assert.match(welcomeBtns.signInText, /Copy sign-in command/i, `${name}: Web #welcomeSignInBtn must offer Copy sign-in command`);
      assert.equal(welcomeBtns.refreshVisible, true, `${name}: Web #welcomeRefreshAuthBtn must be visible while signed out`);

      if (isMobile) {
        await auditTouchTargets(page, `${name} (welcome)`, 'button, select, input, textarea');
      }

      // Click Refresh status after flipping CLI state to signed-in -> welcome card stays intact, CTA hides!
      cliState.signedIn = true;
      await page.click('#welcomeRefreshAuthBtn');
      await page.waitForSelector('.welcome-signin', { state: 'hidden' });
      const welcomeStillPresent = await page.locator('.welcome').count();
      assert.equal(welcomeStillPresent, 1, `${name}: pre-turn notice from Refresh status must NOT clear .welcome`);

      // 2. Slash menu: open with `/mo`, check coarse-pointer 44px height on mobile, tap/click item cleanly
      await page.fill('#input', '/mo');
      await page.waitForSelector('#slash-menu:not(.hidden)');
      if (isMobile) {
        await auditTouchTargets(page, `${name} (slash-menu)`, '.slash-item');
        await page.tap('#slash-menu .slash-item[data-cmd="/model"]');
      } else {
        await page.click('#slash-menu .slash-item[data-cmd="/model"]');
      }
      const afterSlashVal = await page.inputValue('#input');
      assert.equal(afterSlashVal, '/model ', `${name}: selecting slash-item must populate composer without blur closing it prematurely`);

      // 3. Send a real mocked turn with rich markdown, diff tool, and thinking block
      await page.fill('#input', 'Run rich markdown & overflow audit');
      await page.click('#send');
      await page.waitForSelector('.text table');
      await page.waitForSelector('.code pre code');
      await page.waitForSelector('details.thinking');
      await page.waitForSelector('.tool .diff');

      const postTurnOverflow = await page.evaluate(() => {
        const sendRect = document.getElementById('send').getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          sendBottom: sendRect.bottom,
          innerHeight: window.innerHeight,
        };
      });
      assert.ok(
        postTurnOverflow.scrollWidth <= postTurnOverflow.innerWidth,
        `${name}: post-turn horizontal overflow ${postTurnOverflow.scrollWidth} > ${postTurnOverflow.innerWidth}`
      );
      assert.ok(
        postTurnOverflow.sendBottom <= postTurnOverflow.innerHeight + 1,
        `${name}: composer #send clipped vertically (${postTurnOverflow.sendBottom} > ${postTurnOverflow.innerHeight})`
      );

      if (isMobile) {
        await auditTouchTargets(page, `${name} (post-turn)`, 'button, select, input, textarea, summary');
      }

      // 4. History dialog opens, shows saved turn, has zero overflow & 44px mobile actions, and closes
      await page.click('#history');
      await page.waitForSelector('dialog.history-panel[open]');
      await page.waitForSelector('.history-row');
      const histOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        histOverflow.scrollWidth <= histOverflow.innerWidth,
        `${name}: history dialog horizontal overflow ${histOverflow.scrollWidth} > ${histOverflow.innerWidth}`
      );
      if (isMobile) {
        await auditTouchTargets(page, `${name} (history)`, 'dialog.history-panel button, dialog.history-panel input');
      }
      await page.click('dialog.history-panel .history-close');
      await page.waitForFunction(() => {
        const d = document.querySelector('dialog.history-panel');
        return !d || !d.open;
      });
    }

    // Ignore expected 401 fetch noise only on intentional unauthenticated cold-load check?
    // Wait: Chromium logs `Failed to load resource: 401` on the initial probeExistingSession() GET /api/auth/session
    // during cold unpaired loads — filter only that expected 401 resource message on cold unpaired profiles!
    const unexpectedConsoleErrors = profile.useHashToken || profile.useQueryToken
      ? consoleErrors
      : consoleErrors.filter((m) => !/status of 401/.test(m));

    assert.deepEqual(unexpectedConsoleErrors, [], `${name}: unexpected console errors: ${unexpectedConsoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `${name}: unexpected pageerrors: ${pageErrors.join('; ')}`);
    console.log(
      `PASS [${name}] (${viewport.width}x${viewport.height}, ${colorScheme}, overflow=${initialAudit.scrollWidth}/${initialAudit.innerWidth}, textCR=${textContrast.toFixed(2)}, btnCR=${btnContrast.toFixed(2)})`
    );
  } finally {
    await context.close();
    await app.shutdown();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
}

async function main() {
  const { chromium } = loadPlaywright();
  const executablePath = findChromiumExecutable(chromium);

  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });

    const profiles = [
      { name: 'desktop-light', viewport: { width: 1280, height: 800 }, colorScheme: 'light', isMobile: false, useHashToken: true, runInteractiveFlows: true },
      { name: 'desktop-dark-pair', viewport: { width: 1280, height: 800 }, colorScheme: 'dark', isMobile: false, useHashToken: false, runInteractiveFlows: false },
      { name: 'vscode-sidebar-300px', viewport: { width: 300, height: 700 }, colorScheme: 'dark', isMobile: false, useHashToken: true, runInteractiveFlows: true },
      { name: 'iphone-se-375x812-light', viewport: { width: 375, height: 812 }, colorScheme: 'light', isMobile: true, useQueryToken: true, runInteractiveFlows: true },
      { name: 'iphone-15-pro-max-430x932-dark', viewport: { width: 430, height: 932 }, colorScheme: 'dark', isMobile: true, useHashToken: true, runInteractiveFlows: true },
      { name: 'iphone-15-pro-max-430x932-light-pair', viewport: { width: 430, height: 932 }, colorScheme: 'light', isMobile: true, useHashToken: false, runInteractiveFlows: false },
      { name: 'iphone-15-pro-max-932x430-landscape', viewport: { width: 932, height: 430 }, colorScheme: 'dark', isMobile: true, useHashToken: true, runInteractiveFlows: true },
    ];

    for (const profile of profiles) {
      await runProfileAudit(browser, profile);
    }
    console.log(`Playwright real-Chromium audit PASSED (all ${profiles.length} desktop/300px-sidebar/iPhone portrait+landscape light/dark profiles green)`);
  } finally {
    if (browser) await browser.close();
  }
}

main().catch((err) => {
  console.error('Playwright audit FAILED:', err);
  process.exit(1);
});
