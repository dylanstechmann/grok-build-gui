'use strict';

/**
 * Quote-aware CLI extra-args tokenizer shared by Node (`lib/cli.js`) and the
 * Settings webview (`media/settings.js`). UMD/IIFE with zero dependencies.
 */
(function (root, factory) {
  const exportsObj = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = exportsObj;
  }
  if (root) {
    root.GrokExtraArgs = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  function parseExtraArgs(input) {
    const s = String(input || '');
    const args = [];
    let cur = '';
    let inToken = false;
    let quote = null;

    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote === "'") {
        if (ch === "'") { quote = null; }
        else { cur += ch; }
        inToken = true;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') { quote = null; }
        else if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
          cur += s[++i];
        } else {
          cur += ch;
        }
        inToken = true;
        continue;
      }
      if (/\s/.test(ch)) {
        if (inToken) { args.push(cur); cur = ''; inToken = false; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        continue;
      }
      if (ch === '\\' && i + 1 < s.length) {
        cur += s[++i];
        inToken = true;
        continue;
      }
      cur += ch;
      inToken = true;
    }
    if (inToken) args.push(cur);
    return args;
  }

  function formatExtraArgs(arr) {
    if (!Array.isArray(arr) || !arr.length) return '';
    return arr.map((raw) => {
      const s = String(raw);
      if (!s) return '""';
      if (!/[\s"'\\]/.test(s)) return s;
      if (!s.includes("'")) return `'${s}'`;
      return `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
    }).join(' ');
  }

  return { parseExtraArgs, formatExtraArgs };
});
