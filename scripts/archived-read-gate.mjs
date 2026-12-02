#!/usr/bin/env node
// Fails on server reads of projects, threads and tasks that can see archived rows.
//
// A read is compliant when its query chain:
//   - goes through an archive-aware accessor (`activeProjectRows`, `activeTodoScope`,
//     `activeThreadScope`, `includingArchived`) or carries an `archivedAt` filter;
//   - is a point read keyed by the row id (`eq(project.id, ...)`);
//   - sits in a module named below as an archive, restore, stop or cleanup path.
//
// Usage: node scripts/archived-read-gate.mjs [--root <dir>] [--json]

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const GUARD =
  /\b(activeProjectRows|activeTodoScope|activeThreadScope|includingArchived|outsideArchivedProject)\s*\(|(?:isNull|isNotNull)\s*\(\s*(?:project|todo|chiefThread)\.archivedAt\b/;
const DIRECTIVE = /\/\/\s*archived-read:\s*(\S+)/;
const CALL =
  /\.\s*(from|innerJoin|leftJoin|rightJoin|fullJoin)\s*\(\s*(project|todo|chiefThread)\b/g;

const ALLOWED_FILES = new Map([
  ['apps/server/src/services/active-records.ts', 'archive-scope implementation'],
  ['apps/server/src/services/project-visibility.ts', 'archive-scope implementation'],
  ['apps/server/src/services/projects.ts', 'project create, archive, restore and delete'],
  ['apps/server/src/services/action-registry.ts', 'archive and restore actions'],
  [
    'apps/server/src/services/action-proposals.ts',
    'approval binding refuses a change to an archived row',
  ],
  [
    'apps/server/src/services/chief/status.ts',
    'coordinator orchestration and outage counts across threads',
  ],
  [
    'apps/server/src/services/chief/steps.ts',
    'park-release checks coordinator overrides and threads across team',
  ],
  ['apps/server/src/services/build-stop.ts', 'stopping work whose parent was archived'],
  ['apps/server/src/services/build-abandoned-sweep.ts', 'cleanup of abandoned work'],
  ['apps/server/src/services/hosted-cleanup.ts', 'repository cleanup after delete'],
  ['apps/server/src/services/providers.ts', 'provider rename keeps archived rows intact'],
]);

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  return resolve(index === -1 ? process.cwd() : argv[index + 1]);
}

function sourceFiles(root) {
  const base = join(root, 'apps/server/src');
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith('.ts')) out.push(path);
    }
  };
  walk(base);
  return out;
}

function skipSpaceBack(text, index) {
  let i = index;
  while (i >= 0 && /\s/.test(text[i])) i--;
  return i;
}

function matchingOpen(text, closeIndex) {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function chainStart(text, dotIndex) {
  let i = dotIndex;
  for (;;) {
    const j = skipSpaceBack(text, i - 1);
    if (j < 0) return i;
    if (text[j] === ')') {
      const open = matchingOpen(text, j);
      if (open < 0) return i;
      let k = skipSpaceBack(text, open - 1);
      if (k >= 0 && /[\w$]/.test(text[k])) {
        while (k >= 0 && /[\w$]/.test(text[k])) k--;
        const before = skipSpaceBack(text, k);
        if (before >= 0 && text[before] === '.') {
          i = before;
          continue;
        }
        return k + 1;
      }
      return i;
    }
    if (/[\w$]/.test(text[j])) {
      let k = j;
      while (k >= 0 && /[\w$]/.test(text[k])) k--;
      const before = skipSpaceBack(text, k);
      if (before >= 0 && text[before] === '.') {
        i = before;
        continue;
      }
      return k + 1;
    }
    return i;
  }
}

function chainEnd(text, position) {
  let i = position;
  for (;;) {
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] !== '.') return i;
    let k = j + 1;
    while (k < text.length && /[\w$]/.test(text[k])) k++;
    while (k < text.length && /\s/.test(text[k])) k++;
    if (text[k] !== '(') return i;
    let depth = 0;
    for (; k < text.length; k++) {
      if (text[k] === '(') depth++;
      else if (text[k] === ')') {
        depth--;
        if (depth === 0) {
          k++;
          break;
        }
      }
    }
    i = k;
  }
}

function violationsForFile(root, path) {
  const text = readFileSync(path, 'utf8');
  const relativePath = relative(root, path);
  if (ALLOWED_FILES.has(relativePath)) return [];
  if (DIRECTIVE.test(text)) return [];
  const found = [];
  for (const match of text.matchAll(CALL)) {
    const dot = match.index;
    const table = match[2];
    const method = match[1];
    const open = text.indexOf('(', dot);
    let close = open;
    let depth = 0;
    for (; close < text.length; close++) {
      if (text[close] === '(') depth++;
      else if (text[close] === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    const query = text.slice(chainStart(text, dot), chainEnd(text, close + 1));
    const pointRead = new RegExp(`eq\\(\\s*${table}\\.id,`).test(query);
    if (pointRead || GUARD.test(query)) continue;
    const { line } = lineOf(text, dot);
    found.push({
      file: relativePath,
      line,
      table,
      method,
      snippet: query.replace(/\s+/g, ' ').slice(0, 140),
    });
  }
  return found;
}

function lineOf(text, index) {
  const before = text.slice(0, index);
  return { line: before.split('\n').length };
}

const root = parseRoot(process.argv.slice(2));
const violations = sourceFiles(root).flatMap((path) => violationsForFile(root, path));
const json = process.argv.includes('--json');

if (json) {
  process.stdout.write(`${JSON.stringify({ count: violations.length, violations }, null, 2)}\n`);
} else if (violations.length === 0) {
  process.stdout.write('archived-read gate: no unfiltered reads\n');
} else {
  for (const v of violations) {
    process.stdout.write(`${v.file}:${v.line} [${v.table}] ${v.method} ${v.snippet}\n`);
  }
  process.stdout.write(
    `archived-read gate: ${violations.length} unfiltered read(s); use activeProjectRows / activeTodoScope / activeThreadScope, or name an allowed archive path with "// archived-read: <reason>"\n`,
  );
}
process.exitCode = violations.length === 0 ? 0 : 1;
