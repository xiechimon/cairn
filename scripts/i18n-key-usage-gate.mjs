#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const EN_DICT_REL = 'apps/web/src/i18n/en.ts';
const WEB_SRC_REL = 'apps/web/src';

const EN_KEY_RE =
  /^ {2}(?:'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|([\p{L}\p{N}_$]+)):/gmu;
const T_CALL_RE =
  /(?<![\w$.])t\(\s*(?:'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|"([^"\\\n]*(?:\\.[^"\\\n]*)*)")\s*[,)]/g;

function unescapeLiteral(raw) {
  return raw.replace(/\\(?:u([0-9a-fA-F]{4})|(['"\\nt]))/g, (_, hex, ch) => {
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    return ch;
  });
}

export function extractEnKeys(enSource) {
  const keys = new Set();
  for (const match of enSource.matchAll(EN_KEY_RE)) {
    keys.add(unescapeLiteral(match[1] ?? match[2] ?? match[3]));
  }
  return keys;
}

export function stripCommentsPreservingLines(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function scanTranslationCalls(source, rel) {
  const cleaned = stripCommentsPreservingLines(source);
  const calls = [];
  let line = 1;
  let lastIndex = 0;
  for (const match of cleaned.matchAll(T_CALL_RE)) {
    const idx = match.index ?? 0;
    for (let i = lastIndex; i < idx; i += 1) {
      if (cleaned[i] === '\n') line += 1;
    }
    lastIndex = idx;
    const key = unescapeLiteral(match[1] ?? match[2]);
    calls.push({ rel, line, key });
  }
  return calls;
}

function walkTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function checkI18nKeyUsage(root = REPO_ROOT) {
  const srcDir = join(root, WEB_SRC_REL);
  if (!existsSync(srcDir)) {
    return { ok: true, keyCount: 0, callCount: 0, violations: [] };
  }
  const enPath = join(root, EN_DICT_REL);
  if (!existsSync(enPath)) {
    return {
      ok: false,
      keyCount: 0,
      callCount: 0,
      violations: [{ rel: EN_DICT_REL, line: 1, key: '<missing en.ts>' }],
    };
  }
  const enKeys = extractEnKeys(readFileSync(enPath, 'utf8'));
  const violations = [];
  let callCount = 0;
  for (const file of walkTsFiles(srcDir)) {
    const rel = relative(root, file).replaceAll('\\', '/');
    if (rel === EN_DICT_REL) continue;
    const calls = scanTranslationCalls(readFileSync(file, 'utf8'), rel);
    callCount += calls.length;
    for (const call of calls) {
      if (!enKeys.has(call.key)) violations.push(call);
    }
  }
  return { ok: violations.length === 0, keyCount: enKeys.size, callCount, violations };
}

function main() {
  const args = process.argv.slice(2);
  const root = resolve(args.includes('--root') ? args[args.indexOf('--root') + 1] : REPO_ROOT);
  const result = checkI18nKeyUsage(root);
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(
        `[i18n-key-usage-gate] FAIL ${v.rel}:${v.line}: missing EN key ${JSON.stringify(v.key)}`,
      );
    }
    console.error(
      `[i18n-key-usage-gate] ${result.violations.length} missing key(s) across ${result.callCount} t() call(s). Keep shared EN keys when renaming a single call site.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `[i18n-key-usage-gate] PASS (${result.callCount} t() calls verified against ${result.keyCount} EN keys)`,
  );
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  main();
}
