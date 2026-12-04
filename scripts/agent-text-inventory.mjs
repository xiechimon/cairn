#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLivingDoc, isRecordDoc } from './living-docs.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const FRONTMATTER = /^---\s*$/;
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const BULLET = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
const TABLE = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const HTML = /^\s*<!--|^\s*<[^>]+>\s*$/;
const MECHANICAL =
  /\b(?:never|always|must|required?|shall|only|exactly|reject(?:s|ed)?|refuse(?:s|d)?|fail(?:s|ed)?|pass(?:es|ed)?|delete(?:s|d)?|update(?:s|d)?|register(?:s|ed)?|run(?:s)?|use(?:s)?|keep(?:s)?|add(?:s)?|remove(?:s|d)?|do not|don't|no\s+\w+|at most|at least|under|within|before|after|exit(?:s)?|cap(?:s|ped)?|ratchet(?:s)?|enforce(?:s|d)?)\b/i;
const JUDGMENT =
  /\b(?:judge|judgment|decide|decision|owner|user|scenario|evidence|verify|verification|prove|walk|review|taste|concise|newcomer|intent|visible|visual|benchmark|research|design|ask|approval|choose|quality|careful|realistic|representative)\b/i;
const RESTATE =
  /\b(?:generated from|do not hand-edit|is generated|lives in|entry(?:point)?|defined in|implemented in|source of truth|canonical|see|reads?|writes?|contains?|includes?|exports?|imports?|defaults? to)\b/i;
const SCRIPT_REF =
  /(?:scripts|eval|tools)\/[\w./-]+\.(?:mjs|mts|ts|js|sh|json)|biome\.json|package\.json|\.github\/workflows\/[\w.-]+\.yml/;
const TEST_REF = /[\w./-]+\.test\.(?:mjs|mts|ts|js)/;
const PATH_TOKEN = /(?:^|\s|`)(?:\.?[A-Za-z0-9_-]+\/)+[\w.*{}-]+(?:\.[\w]+)?(?::\d+)?/g;

export function isAgentTextPath(path) {
  const basename = path.split('/').pop();
  if (basename === 'AGENTS.md' || basename === 'CLAUDE.md' || path === 'CONTEXT.md') return true;
  if (/^(README(?:\.zh)?|CONTRIBUTING|SECURITY|CHANGELOG)\.md$/.test(path)) return true;
  if (path === 'apps/web/DESIGN.md') return true;
  if (path.startsWith('.agents/')) return true;
  if (/^\.(?:claude|cursor|devin|windsurf)\//.test(path) && path.endsWith('.md')) return true;
  if (/^\.(?:cursor|claude|devin|windsurf)\/rules\//.test(path)) return true;
  return path.startsWith('docs/') && path.endsWith('.md');
}

export function isUnstructuredTextPath(path) {
  return isAgentTextPath(path) && !path.startsWith('.agents/');
}

export function inventoryPaths(root = ROOT) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  return files.filter(isAgentTextPath);
}

export function surfaceFor(path) {
  if (path === 'AGENTS.md') return 'always-loaded-root';
  if (path === 'CLAUDE.md') return 'alias-root';
  if (path.endsWith('/AGENTS.md') || path.endsWith('/CLAUDE.md')) return 'path-scoped-root';
  if (path === 'CONTEXT.md') return 'domain-reference';
  if (path === 'apps/web/DESIGN.md') return 'path-scoped-design';
  if (/^\.claude\/skills\/[^/]+\/SKILL\.md$/.test(path)) return 'skill-body';
  if (/^\.(?:claude|cursor)\/skills\/[^/]+\/RUNBOOK\.md$/.test(path)) return 'demoted-runbook';
  if (/^\.cursor\/skills\/[^/]+\/SKILL\.md$/.test(path)) return 'skill-body-cursor';
  if (/^\.claude\/skills\/.+\/(?:upstream|references?|vendor|archive|changelog)\//.test(path))
    return 'skill-vendored-reference';
  if (/^\.claude\/skills\//.test(path)) return 'skill-support';
  if (/^\.cursor\/skills\//.test(path)) return 'skill-support-cursor';
  if (/^\.(?:cursor|claude|devin|windsurf)\/rules\//.test(path)) return 'scoped-rule';
  if (/^\.claude\/epics\//.test(path)) return 'planner-doc';
  if (path.startsWith('.agents/')) return 'agent-executable';
  if (isLivingDoc(path)) return 'living-doc';
  if (isRecordDoc(path)) return 'record-doc';
  if (path.startsWith('docs/spec/')) return 'spec-doc';
  if (path.startsWith('docs/ops/')) return 'ops-doc';
  if (path.startsWith('docs/')) return 'repo-doc';
  return 'repo-guide';
}

function flushParagraph(claims, paragraph, file, line) {
  if (paragraph.length === 0) return;
  const text = paragraph.join(' ').replace(/\s+/g, ' ').trim();
  if (text.length > 0) claims.push({ file, line, text });
  paragraph.length = 0;
}

export function extractClaims(file, text) {
  const claims = [];
  const lines = text.split('\n');
  const paragraph = [];
  let paragraphStart = 0;
  let fence = null;
  let frontmatter = lines[0] !== undefined && FRONTMATTER.test(lines[0]);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const line = lines[index];
    if (frontmatter) {
      if (lineNo > 1 && FRONTMATTER.test(line)) {
        frontmatter = false;
        continue;
      }
      const match = /^(name|description):\s*(.+)$/.exec(line);
      if (match) claims.push({ file, line: lineNo, text: `${match[1]}: ${match[2]}` });
      continue;
    }
    const fenceMark = FENCE.exec(line)?.[1];
    if (fenceMark) {
      flushParagraph(claims, paragraph, file, paragraphStart);
      fence = fence === null ? fenceMark : fence === fenceMark ? null : fence;
      continue;
    }
    if (fence !== null) continue;
    const trimmed = line.trim();
    if (trimmed === '' || HEADING.test(line) || TABLE_SEP.test(line) || HTML.test(line)) {
      flushParagraph(claims, paragraph, file, paragraphStart);
      continue;
    }
    if (BULLET.test(line) || TABLE.test(line)) {
      flushParagraph(claims, paragraph, file, paragraphStart);
      const isTableHeader = TABLE.test(line) && TABLE_SEP.test(lines[index + 1] ?? '');
      const text = trimmed.replace(/\s+/g, ' ');
      if (text.length > 1 && !isTableHeader) claims.push({ file, line: lineNo, text });
      continue;
    }
    if (paragraph.length === 0) paragraphStart = lineNo;
    paragraph.push(trimmed);
  }
  flushParagraph(claims, paragraph, file, paragraphStart);
  return claims.filter((claim) => claim.text.length >= 8);
}

function pathDensity(text) {
  const withoutPaths = text.replace(PATH_TOKEN, '').replace(/`[^`]*`/g, '');
  return text.length === 0 ? 0 : 1 - withoutPaths.length / text.length;
}

export function enforcementFor(text) {
  const explicit = /enforced by `([^`]+)`/.exec(text);
  if (explicit) return { kind: 'named', target: explicit[1] };
  const test = TEST_REF.exec(text);
  if (test) return { kind: 'named', target: test[0] };
  const script = SCRIPT_REF.exec(text);
  if (script) return { kind: 'named', target: script[0] };
  if (/\bCI\b|prepush|pre-flight|workflow|ruleset/.test(text))
    return { kind: 'implicit-ci', target: null };
  return { kind: 'none', target: null };
}

export function classifyClaim(text) {
  const lower = text.toLowerCase();
  if (/^description:\s*/.test(lower)) {
    return { classification: 'irreducible-judgment', rationale: 'skill routing metadata' };
  }
  if (/generated from|do not hand-edit|living style guide/.test(lower)) {
    return { classification: 'restates-code', rationale: 'generated or source-derived fact' };
  }
  if (MECHANICAL.test(text) && !JUDGMENT.test(text)) {
    return { classification: 'mechanically-enforceable', rationale: 'objective modal or command' };
  }
  if (MECHANICAL.test(text) && JUDGMENT.test(text)) {
    return {
      classification: 'irreducible-judgment',
      rationale: 'objective words depend on product judgment',
    };
  }
  if (RESTATE.test(text) || pathDensity(text) > 0.38) {
    return { classification: 'restates-code', rationale: 'descriptive source lookup' };
  }
  return { classification: 'irreducible-judgment', rationale: 'non-derivable fact or judgment' };
}

export function buildInventory(root = ROOT) {
  const files = [];
  const claims = [];
  for (const path of inventoryPaths(root)) {
    const absolute = resolve(root, path);
    let text = '';
    let executable = false;
    try {
      const stat = statSync(absolute);
      executable = (stat.mode & 0o111) !== 0 && !path.endsWith('.md');
      text = readFileSync(absolute, 'utf8');
    } catch {
      continue;
    }
    const extracted = executable ? [] : extractClaims(path, text);
    const rows = extracted.map((claim) => {
      const verdict = classifyClaim(claim.text);
      return {
        id: `${path}:${claim.line}`,
        ...claim,
        ...verdict,
        enforcement: enforcementFor(claim.text),
      };
    });
    claims.push(...rows);
    const counts = { 'restates-code': 0, 'mechanically-enforceable': 0, 'irreducible-judgment': 0 };
    for (const row of rows) counts[row.classification] += 1;
    files.push({
      path,
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: text.split('\n').length,
      sha256: createHash('sha256').update(text).digest('hex'),
      surface: surfaceFor(path),
      executable,
      claims: rows.length,
      counts,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const totals = { files: files.length, bytes: 0, claims: claims.length };
  const bySurface = {};
  for (const file of files) {
    totals.bytes += file.bytes;
    const row = bySurface[file.surface] ?? { files: 0, bytes: 0, claims: 0 };
    bySurface[file.surface] = row;
    row.files += 1;
    row.bytes += file.bytes;
    row.claims += file.claims;
  }
  return { version: 1, root, totals, bySurface, files, claims };
}

export function markdownReport(inventory) {
  const lines = [
    '# Agent-facing text inventory',
    '',
    `Files: ${inventory.totals.files}; bytes: ${inventory.totals.bytes}; extracted claims: ${inventory.totals.claims}.`,
    '',
    '| Surface | Files | Bytes | Claims |',
    '|---|---:|---:|---:|',
  ];
  for (const [surface, row] of Object.entries(inventory.bySurface).sort()) {
    lines.push(`| ${surface} | ${row.files} | ${row.bytes} | ${row.claims} |`);
  }
  lines.push(
    '',
    '| File | Bytes | Surface | Claims | restates | enforceable | judgment |',
    '|---|---:|---|---:|---:|---:|---:|',
  );
  for (const file of inventory.files) {
    lines.push(
      `| ${file.path} | ${file.bytes} | ${file.surface} | ${file.claims} | ${file.counts['restates-code']} | ${file.counts['mechanically-enforceable']} | ${file.counts['irreducible-judgment']} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const args = process.argv.slice(2);
  const inventory = buildInventory(ROOT);
  const outIndex = args.indexOf('--out');
  if (outIndex !== -1) {
    const target = resolve(args[outIndex + 1]);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(inventory, null, 2)}\n`);
  }
  const mdIndex = args.indexOf('--markdown');
  if (mdIndex !== -1) {
    const target = resolve(args[mdIndex + 1]);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, markdownReport(inventory));
  }
  if (outIndex === -1 && mdIndex === -1) {
    console.log(
      JSON.stringify({ totals: inventory.totals, bySurface: inventory.bySurface }, null, 2),
    );
  } else {
    console.log(
      `[agent-text-inventory] files=${inventory.totals.files} bytes=${inventory.totals.bytes} claims=${inventory.totals.claims}`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
