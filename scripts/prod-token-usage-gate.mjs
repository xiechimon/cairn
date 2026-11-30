#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TOKEN_PATH = '.cairn-server/token';
const TEXT_FILE = /\.(?:md|mdx|mjs|cjs|js|ts|tsx|mts|sh|bash|zsh|py|json|ya?ml|txt)$/;
const ALLOWED = new Set(['scripts/ops/agent-passage.mjs']);
const AGENT_SURFACE =
  /^(?:AGENTS\.md|CLAUDE\.md|README\.md|docs\/|\.claude\/skills\/|scripts\/|ops\/)/;
const NEGATION =
  /\b(?:never|do not|don't|must not)\s+(?:read|open|cat|copy|scp)\b|without (?:reading|opening|copying)|从不(?:读取|读出|复制)|不要(?:读取|读出|复制)|禁止(?:读取|读出)|严禁(?:读取|读出)|不得(?:读取|读出)/i;

const READER =
  /(?:^|[^\w-])(cat|less|more|head|tail|sed|awk|gawk|grep|egrep|fgrep|rg|cut|tr|xxd|od|strings|base64|openssl|cp|scp|rsync|source)\b[^\n]{0,160}\.cairn-server\/token/i;
const READER_AFTER =
  /\.cairn-server\/token[^\n]{0,160}(?:^|[^\w-])(?:cat|grep|egrep|fgrep|sed|awk|cut|head|tail|scp|cp|rsync|readFileSync|readFile|open)\b/i;
const SUBSTITUTION = /\$\([^)\n]{0,200}\.cairn-server\/token/;
const REDIRECT = /<[^\n]{0,80}\.cairn-server\/token/;
const PROGRAM =
  /\b(?:readFileSync|readFile|createReadStream|openSync|open|fopen|read_text)\s*\([^\n]{0,200}\.cairn-server\/token|\bPath\s*\([^\n]{0,120}\.cairn-server\/token[^\n]{0,120}\)\s*\.\s*read_text/;
const INSTRUCTION =
  /\b(?:Bearer|Authorization|parse the value)\b|等号后|取等号|读取|读出|粘贴|贴入/i;
const ASSIGNMENT = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^\n]{0,100}\.cairn-server\/token/;

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function snippetOf(text, index) {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text
    .slice(start, end === -1 ? text.length : end)
    .trim()
    .slice(0, 200);
}

export function scanText(text, path = '<memory>') {
  const findings = [];
  const source = String(text ?? '');
  const seen = new Set();
  for (const [index, line] of source.split('\n').entries()) {
    if (NEGATION.test(line)) continue;
    const reasons = [];
    if (READER.test(line)) reasons.push('reads the owner token file with a shell command');
    if (READER_AFTER.test(line))
      reasons.push('reads the owner token file with a shell command after naming the path');
    if (SUBSTITUTION.test(line)) reasons.push('captures the owner token in a command substitution');
    if (REDIRECT.test(line)) reasons.push('redirects the owner token file into a command');
    if (PROGRAM.test(line)) reasons.push('reads the owner token file in program code');
    if (reasons.length === 0) continue;
    seen.add(index + 1);
    findings.push({
      path,
      line: index + 1,
      reason: reasons.join('; '),
      snippet: line.trim().slice(0, 200),
    });
  }
  for (const match of source.matchAll(new RegExp(ASSIGNMENT.source, 'g'))) {
    const name = match[1];
    const use = new RegExp(
      `(?:^|[^\\w-])(?:cat|sed|awk|grep|egrep|fgrep|head|tail|cut|source|open)\\b[^\\n]{0,80}\\$\\{?${name}\\b`,
    );
    const rest = source.slice(match.index + match[0].length);
    if (!use.test(rest)) continue;
    const line = lineOf(source, match.index);
    if (seen.has(line)) continue;
    seen.add(line);
    findings.push({
      path,
      line,
      reason: `reads the owner token file through $${name}`,
      snippet: snippetOf(source, match.index),
    });
  }
  if (extname(path) !== '.md' || !source.includes(TOKEN_PATH) || !INSTRUCTION.test(source)) {
    return findings;
  }
  for (const [index, line] of source.split('\n').entries()) {
    if (!line.includes(TOKEN_PATH) || NEGATION.test(line)) continue;
    if (seen.has(index + 1)) continue;
    if (!INSTRUCTION.test(line)) continue;
    findings.push({
      path,
      line: index + 1,
      reason: 'tells the reader to use the owner token file as a bearer credential',
      snippet: line.trim().slice(0, 200),
    });
  }
  return findings;
}

export function scanFiles(paths) {
  const findings = [];
  for (const path of paths) {
    if (!TEXT_FILE.test(path)) continue;
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      continue;
    }
    if (size === 0 || size > 512 * 1024) continue;
    let text = '';
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes(TOKEN_PATH)) continue;
    findings.push(...scanText(text, path));
  }
  return findings;
}

export function trackedTextFiles(repoRoot) {
  const raw = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return raw
    .split('\0')
    .filter(Boolean)
    .filter((path) => AGENT_SURFACE.test(path))
    .filter((path) => TEXT_FILE.test(path))
    .filter((path) => !ALLOWED.has(path));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const repoRoot = process.cwd();
  const explicit = process.argv.slice(2);
  const paths = explicit.length > 0 ? explicit : trackedTextFiles(repoRoot);
  const findings = scanFiles(paths);
  if (findings.length === 0) {
    console.log(
      `[prod-token-usage-gate] PASS: ${paths.length} file(s) carry no direct owner-token read`,
    );
    process.exit(0);
  }
  for (const finding of findings) {
    console.error(
      `[prod-token-usage-gate] FAIL ${finding.path}:${finding.line}: ${finding.reason}`,
    );
    console.error(`  ${finding.snippet}`);
    console.error(
      '  use node scripts/ops/agent-passage.mjs api --target prod GET <path>, or the verify-journey workflow for a journey',
    );
  }
  process.exit(1);
}
