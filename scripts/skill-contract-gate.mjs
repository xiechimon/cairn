#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE_REL = 'scripts/skill-contract-baseline.json';
const ALLOWED_KEYS = new Set([
  'name',
  'description',
  'disable-model-invocation',
  'argument-hint',
  'model',
  'subagent',
  'agent',
  'allowed-tools',
  'permissions',
  'triggers',
]);
const SKILL_FILE = /^(?:\.claude|\.cursor)\/skills\/[^/]+\/SKILL\.md$/;

export function skillFiles(root = ROOT) {
  const out = [];
  for (const top of ['.claude/skills', '.cursor/skills']) {
    const dir = join(root, top);
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = `${top}/${entry.name}/SKILL.md`;
      try {
        readFileSync(join(root, rel), 'utf8');
        out.push(rel);
      } catch {}
    }
  }
  return out.sort();
}

export function parseSkill(path, text) {
  const errors = [];
  if (!text.startsWith('---\n')) return { errors: [`${path}: missing opening frontmatter`] };
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return { errors: [`${path}: missing closing frontmatter`] };
  const data = {};
  let invalid = null;
  for (const line of text.slice(4, end).split('\n')) {
    if (line.trim() === '' || /^\s/.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line);
    if (!match) {
      invalid = line;
      break;
    }
    let value = match[2] ?? '';
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value === 'true' ? true : value === 'false' ? false : value;
  }
  if (invalid !== null) {
    return { errors: [`${path}: invalid frontmatter line: ${invalid}`] };
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`${path}: unknown frontmatter key ${key}`);
  }
  const dirName = path.split('/').at(-2);
  if (data.name !== dirName) errors.push(`${path}: name must match directory ${dirName}`);
  if (typeof data.description !== 'string' || data.description.trim() === '') {
    errors.push(`${path}: description must be a non-empty string`);
  } else {
    if (data.description.includes('\n')) errors.push(`${path}: description must be one line`);
    if (Buffer.byteLength(data.description, 'utf8') > 1024) {
      errors.push(`${path}: description exceeds 1024 bytes`);
    }
  }
  const body = text.slice(end + 5);
  if (body.trim() === '') errors.push(`${path}: body is empty`);
  if (body.split('\n').length > 500) errors.push(`${path}: body exceeds 500 lines`);
  return {
    errors,
    descriptionBytes: Buffer.byteLength(String(data.description ?? ''), 'utf8'),
    bodyBytes: Buffer.byteLength(body, 'utf8'),
    totalBytes: Buffer.byteLength(text, 'utf8'),
  };
}

export function scanSkills(root = ROOT) {
  const metrics = {};
  const errors = [];
  for (const path of skillFiles(root)) {
    if (!SKILL_FILE.test(path)) {
      errors.push(`${path}: outside the supported skill roots`);
      continue;
    }
    const parsed = parseSkill(path, readFileSync(join(root, path), 'utf8'));
    errors.push(...parsed.errors);
    metrics[path] = {
      bodyBytes: parsed.bodyBytes ?? 0,
      descriptionBytes: parsed.descriptionBytes ?? 0,
      totalBytes: parsed.totalBytes ?? 0,
    };
  }
  return { errors, metrics };
}

export function budgetViolations(metrics, baseline) {
  const violations = [];
  for (const [path, row] of Object.entries(metrics)) {
    const allowed = baseline.skills?.[path];
    if (!allowed) {
      violations.push(
        `${path}: new skill has no byte baseline; run scripts/skill-contract-gate.mjs --write`,
      );
      continue;
    }
    for (const key of ['bodyBytes', 'descriptionBytes', 'totalBytes']) {
      if (row[key] > allowed[key]) {
        violations.push(`${path}: ${key} ${row[key]} exceeds baseline ${allowed[key]}`);
      }
    }
  }
  for (const path of Object.keys(baseline.skills ?? {})) {
    if (path in metrics) continue;
    const root = `${path.split('/').slice(0, 2).join('/')}`;
    try {
      readdirSync(join(ROOT, root));
    } catch {
      continue;
    }
    violations.push(`${path}: baseline entry remains after skill removal; run --write`);
  }
  return violations;
}

function main() {
  const write = process.argv.includes('--write');
  const { errors, metrics } = scanSkills(ROOT);
  const baselinePath = join(ROOT, BASELINE_REL);
  if (write) {
    writeFileSync(baselinePath, `${JSON.stringify({ version: 1, skills: metrics }, null, 2)}\n`);
    console.log(`[skill-contract] wrote ${BASELINE_REL}`);
    return 0;
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const violations = [...errors, ...budgetViolations(metrics, baseline)];
  if (violations.length > 0) {
    for (const violation of violations) console.error(`[skill-contract] FAIL ${violation}`);
    return 1;
  }
  console.log(`[skill-contract] PASS ${Object.keys(metrics).length} skills within byte baseline`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main());
