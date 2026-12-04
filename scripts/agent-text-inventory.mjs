#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLivingDoc, isRecordDoc } from './living-docs.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const GENERATED_DOCS = new Set([
  'docs/CANON.md',
  'docs/feature-map.md',
  '.claude/skills/verify-cairn/feature-map.md',
  '.claude/skills/verify-cairn/feature-map.json',
  'scripts/test-tmpdir-inventory.md',
]);

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

export function parseSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match)
    return { name: '', description: '', disableModelInvocation: false, rawBytes: 0, ok: false };
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!keyMatch) continue;
    const [, key, rawVal] = keyMatch;
    if (rawVal === '|' || rawVal === '>') {
      const blockLines = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) {
        i += 1;
        blockLines.push(lines[i].trim());
      }
      fields[key] = blockLines.join(rawVal === '>' ? ' ' : '\n').trim();
    } else {
      fields[key] = unquoteYamlScalar(rawVal);
    }
  }
  const name = (fields.name ?? '').trim();
  const description = (fields.description ?? '').trim();
  const disableModelInvocation = fields['disable-model-invocation'] === 'true';
  const rawBytes = Buffer.byteLength([name, description].filter(Boolean).join(': '), 'utf8');
  return {
    name,
    description,
    disableModelInvocation,
    rawBytes,
    ok: Boolean(name && description),
  };
}

export function isAgentTextPath(relPath) {
  if (/^(AGENTS|CLAUDE|CONTEXT|CONTRIBUTING|README|README\.zh|SECURITY)\.md$/.test(relPath)) {
    return true;
  }
  if (relPath === 'apps/web/DESIGN.md' || relPath === 'apps/web/AGENTS.md') return true;
  if (/\/AGENTS\.md$/.test(relPath)) return true;
  if (/^\.(claude|cursor)\/skills\/.+\.(md|mdc)$/.test(relPath)) return true;
  if (/^\.agents\//.test(relPath)) return true;
  if (/^\.github\/.+\.md$/.test(relPath)) return true;
  if (/^docs\/.+\.md$/.test(relPath)) return true;
  if (/\.mdc$/.test(relPath)) return true;
  return false;
}

export function classifyAgentTextPath(relPath) {
  if (relPath === 'AGENTS.md' || relPath === 'CLAUDE.md') return 'always-loaded-root';
  if (relPath === 'apps/web/AGENTS.md' || /\/AGENTS\.md$/.test(relPath)) {
    return 'nested-agent-instructions';
  }
  if (/^\.(claude|cursor)\/skills\/[^/]+\/SKILL\.md$/.test(relPath)) {
    return 'skill-entrypoint';
  }
  if (/^\.(claude|cursor)\/skills\/.+\/SKILL\.md$/.test(relPath)) {
    return 'nested-skill-entrypoint';
  }
  if (/^\.(claude|cursor)\/skills\/.+\.(md|mdc)$/.test(relPath)) {
    return 'skill-supporting';
  }
  if (GENERATED_DOCS.has(relPath)) return 'generated-doc';
  if (/^docs\/spec\/.+\.md$/.test(relPath)) return 'living-spec';
  if (/^docs\/ops\/.+\.md$/.test(relPath)) return 'living-ops';
  if (relPath === 'apps/web/DESIGN.md' || /^docs\/design\/surfaces\/[^/]+\.md$/.test(relPath)) {
    return 'living-design-rules';
  }
  if (/^docs\/design\/(?:tested-sha-landing|preflight-ci-verification)\.md$/.test(relPath)) {
    return 'living-design-rules';
  }
  if (relPath === 'CONTEXT.md' || /^docs\/[^/]+\.md$/.test(relPath)) return 'living-root-doc';
  if (/^docs\/research\/.+\.md$/.test(relPath)) return 'record-research';
  if (/^docs\/lessons\/.+\.md$/.test(relPath)) return 'record-lessons';
  if (/^docs\/design\/.+\.md$/.test(relPath)) return 'record-design';
  if (/^\.agents\//.test(relPath)) return 'agent-hook-or-config';
  if (/^\.github\/.+\.md$/.test(relPath)) return 'github-template';
  if (isLivingDoc(relPath)) return 'living-root-doc';
  if (isRecordDoc(relPath)) return 'record-design';
  return 'other-doc';
}

export function listTrackedFiles(rootDir = REPO_ROOT) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

export function collectAgentTextInventory(rootDir = REPO_ROOT, trackedFiles = null) {
  const files = (trackedFiles ?? listTrackedFiles(rootDir)).filter(isAgentTextPath).sort();
  const seenCanonical = new Set();
  const entries = [];
  const byCategory = {};

  let alwaysLoadedRootBytes = 0;
  let alwaysLoadedNestedBytes = 0;
  let alwaysLoadedSkillMetaBytes = 0;
  let totalLivingBytes = 0;
  let totalBytes = 0;

  for (const relPath of files) {
    const absPath = resolve(rootDir, relPath);
    let lstat;
    try {
      lstat = lstatSync(absPath);
    } catch {
      continue;
    }
    const isSymlink = lstat.isSymbolicLink();
    let canonicalRel = relPath;
    let bytes = lstat.size;
    let lines = 0;
    let content = '';
    try {
      const real = realpathSync(absPath);
      canonicalRel = relative(realpathSync(rootDir), real).replaceAll('\\', '/');
      const st = statSync(real);
      if (st.isFile()) {
        bytes = st.size;
        content = readFileSync(real, 'utf8');
        lines = content === '' ? 0 : content.split('\n').length;
      }
    } catch {
      continue;
    }

    const duplicateOf = seenCanonical.has(canonicalRel) ? canonicalRel : null;
    seenCanonical.add(canonicalRel);

    const category = classifyAgentTextPath(relPath);
    const skillMeta =
      category === 'skill-entrypoint' || category === 'nested-skill-entrypoint'
        ? parseSkillFrontmatter(content)
        : null;

    const effectiveBytes = duplicateOf ? 0 : bytes;
    totalBytes += effectiveBytes;

    if (!duplicateOf) {
      if (category === 'always-loaded-root') alwaysLoadedRootBytes += bytes;
      else if (category === 'nested-agent-instructions') alwaysLoadedNestedBytes += bytes;
      else if (category === 'skill-entrypoint' && skillMeta) {
        alwaysLoadedSkillMetaBytes += skillMeta.rawBytes;
      }
      if (
        category === 'always-loaded-root' ||
        category === 'nested-agent-instructions' ||
        category === 'skill-entrypoint' ||
        category === 'living-spec' ||
        category === 'living-ops' ||
        category === 'living-design-rules' ||
        category === 'living-root-doc'
      ) {
        totalLivingBytes += bytes;
      }
    }

    if (!byCategory[category]) {
      byCategory[category] = { files: 0, bytes: 0, lines: 0 };
    }
    const bucket = byCategory[category];
    bucket.files += 1;
    bucket.bytes += effectiveBytes;
    bucket.lines += duplicateOf ? 0 : lines;

    entries.push({
      path: relPath,
      category,
      bytes,
      effectiveBytes,
      lines,
      isSymlink,
      duplicateOf,
      ...(skillMeta ? { skillMeta } : {}),
    });
  }

  return {
    summary: {
      totalFiles: entries.length,
      totalBytes,
      totalLivingBytes,
      alwaysLoadedRootBytes,
      alwaysLoadedNestedBytes,
      alwaysLoadedSkillMetaBytes,
      alwaysLoadedTotalBytes:
        alwaysLoadedRootBytes + alwaysLoadedNestedBytes + alwaysLoadedSkillMetaBytes,
    },
    byCategory,
    entries,
  };
}

function main() {
  const report = collectAgentTextInventory(REPO_ROOT);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('=== Agent-Facing Text Inventory ===');
  console.log(JSON.stringify(report.summary, null, 2));
  console.log('\n=== By Category ===');
  for (const [cat, stats] of Object.entries(report.byCategory).sort(
    (a, b) => b[1].bytes - a[1].bytes,
  )) {
    console.log(
      `${cat.padEnd(28)} ${String(stats.files).padStart(4)} files  ${String(stats.bytes).padStart(9)} bytes  ${String(stats.lines).padStart(7)} lines`,
    );
  }
  if (process.argv.includes('--all')) {
    console.log('\n=== Files ===');
    for (const item of report.entries) {
      const dup = item.duplicateOf ? ` (symlink -> ${item.duplicateOf})` : '';
      console.log(
        `${String(item.bytes).padStart(8)}  ${item.category.padEnd(26)}  ${item.path}${dup}`,
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
