#!/usr/bin/env node
// Print the design-rule rows that apply to the given repo paths.
// Usage: node scripts/design-rules-for.mjs <path…>
//        node scripts/design-rules-for.mjs --ids          (id → owning file)
//        node scripts/design-rules-for.mjs C14 V3         (look up ids)
//        node scripts/design-rules-for.mjs padding gap    (look up vocabulary terms)
//        node scripts/design-rules-for.mjs --terms        (term → status and rules)
// A rule row lives in the `## Rules` section of `apps/web/DESIGN.md` or one
// `apps/web/design/surfaces/*.md`; the section's `Scope:` line lists the
// repo-relative path prefixes that load it. Terms live in
// `apps/web/design/vocabulary.json`. Paste the output into UI briefs.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const ENTRY = 'apps/web/DESIGN.md';
const SURFACES_DIR = 'apps/web/design/surfaces';
const RULE_HEADING = '## Rules';
const VOCABULARY = 'apps/web/design/vocabulary.json';
const ROW = /^\| ([A-Z]+\d+) \|/;
const RULE_ID = /^[A-Z]+\d+$/;

export function ruleFiles(root = ROOT) {
  return [
    ENTRY,
    ...readdirSync(join(root, SURFACES_DIR))
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => `${SURFACES_DIR}/${name}`),
  ];
}

export function parseRuleSection(text) {
  const after =
    text.split(`\n${RULE_HEADING}\n`)[1] ?? (text.startsWith(`${RULE_HEADING}\n`) ? text : null);
  if (after === null || after === undefined) return null;
  const section = after.split('\n## ')[0] ?? '';
  const scopeLine = section.split('\n').find((line) => line.startsWith('Scope:'));
  const scope = [...(scopeLine ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const rows = section
    .split('\n')
    .filter((line) => ROW.test(line))
    .map((line) => ({ id: ROW.exec(line)[1], line: line.trimEnd() }));
  return { scope, rows };
}

export function loadBlocks(root = ROOT) {
  return ruleFiles(root)
    .map((file) => ({ file, ...(parseRuleSection(readFileSync(join(root, file), 'utf8')) ?? {}) }))
    .filter((block) => block.rows !== undefined && block.rows.length > 0);
}

export function normalizePath(arg) {
  let path = arg.replace(/\\/g, '/');
  if (path.startsWith(ROOT)) path = relative(ROOT, path).split(sep).join('/');
  return path.replace(/^\.\//, '');
}

export function selectBlocks(paths, root = ROOT) {
  const inputs = paths.map(normalizePath);
  return loadBlocks(root).filter((block) =>
    block.scope.some((prefix) => inputs.some((path) => path.startsWith(prefix))),
  );
}

export function loadVocabulary(root = ROOT) {
  return JSON.parse(readFileSync(join(root, VOCABULARY), 'utf8')).terms;
}

export function termsByRule(terms) {
  const byRule = new Map();
  for (const term of terms)
    for (const id of term.rules) byRule.set(id, [...(byRule.get(id) ?? []), term.id]);
  return byRule;
}

function prefixIsLive(prefix) {
  const base = join(ROOT, prefix);
  if (existsSync(base)) return true;
  const dir = join(ROOT, prefix.slice(0, Math.max(0, prefix.lastIndexOf('/'))));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  const leaf = prefix.slice(prefix.lastIndexOf('/') + 1);
  return readdirSync(dir).some((name) => name.startsWith(leaf));
}

export function deadScopePrefixes(root = ROOT) {
  return loadBlocks(root).flatMap((block) =>
    block.scope
      .filter((prefix) => !prefixIsLive(prefix))
      .map((prefix) => `${block.file}: ${prefix}`),
  );
}

function printBlocks(blocks, byRule) {
  for (const block of blocks) {
    console.log(`\n${block.file}:`);
    console.log('| Id | Rule | Check |');
    console.log('|---|---|---|');
    for (const row of block.rows) console.log(row.line);
    const cited = block.rows
      .filter((row) => byRule.has(row.id))
      .map((row) => `${row.id} ${byRule.get(row.id).join(', ')}`);
    if (cited.length > 0) console.log(`Terms: ${cited.join('; ')}`);
  }
}

function printTerm(term) {
  console.log(`\n${term.term} (${term.id}, ${term.category}): ${term.definition}`);
  if (term.status === 'na') console.log(`Not applicable: ${term.reason}`);
  else console.log(`Say: ${term.say}`);
  if (term.spec !== undefined) console.log(`Spec: ${term.spec}`);
}

const isMain =
  process.argv[1] !== undefined &&
  normalizePath(process.argv[1]) === normalizePath(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const terms = loadVocabulary();
  const byRule = termsByRule(terms);
  const termOf = new Map(terms.map((term) => [term.id, term]));
  if (args.includes('--terms')) {
    for (const term of terms)
      console.log(`${term.id}\t${term.term}\t${term.status}\t${term.rules.join(',')}`);
  } else if (args.includes('--ids')) {
    for (const block of loadBlocks())
      for (const row of block.rows) console.log(`${row.id}\t${block.file}`);
  } else if (args.length === 0) {
    console.error(
      'usage: node scripts/design-rules-for.mjs <repo-path…> | <rule-id|term…> | --ids | --terms',
    );
    process.exit(1);
  } else if (args.every((arg) => RULE_ID.test(arg) || termOf.has(arg))) {
    const asked = args.filter((arg) => termOf.has(arg)).map((arg) => termOf.get(arg));
    for (const term of asked) printTerm(term);
    const wanted = new Set([
      ...args.filter((arg) => RULE_ID.test(arg)),
      ...asked.flatMap((t) => t.rules),
    ]);
    for (const block of loadBlocks()) {
      const rows = block.rows.filter((row) => wanted.has(row.id));
      if (rows.length > 0) printBlocks([{ ...block, rows }], byRule);
    }
  } else {
    const blocks = selectBlocks(args);
    const count = blocks.reduce((sum, block) => sum + block.rows.length, 0);
    if (count === 0) {
      console.log(`No design rules scoped to: ${args.map(normalizePath).join(', ')}`);
    } else {
      console.log(`${count} design rules apply to: ${args.map(normalizePath).join(', ')}`);
      printBlocks(blocks, byRule);
    }
  }
}
