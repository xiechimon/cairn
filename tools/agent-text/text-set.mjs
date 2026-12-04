import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { isUnstructuredTextPath } from '../../scripts/agent-text-inventory.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', 'coverage']);

export function collectTextFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const absolute = join(dir, entry.name);
      const rel = relative(root, absolute).split('\\').join('/');
      if (entry.isDirectory()) {
        walk(absolute);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && isUnstructuredTextPath(rel)) {
        out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

function removeFile(root, rel) {
  rmSync(join(root, rel), { force: true, recursive: false });
}

function copyTextFile(srcRoot, dstRoot, rel) {
  const src = join(srcRoot, rel);
  const dst = join(dstRoot, rel);
  mkdirSync(dirname(dst), { recursive: true });
  rmSync(dst, { force: true });
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst);
  } else {
    copyFileSync(src, dst);
  }
}

export function replaceTextSet(workDir, canonicalDir) {
  for (const rel of collectTextFiles(workDir)) removeFile(workDir, rel);
  const copied = [];
  for (const rel of collectTextFiles(canonicalDir)) {
    copyTextFile(canonicalDir, workDir, rel);
    copied.push(rel);
  }
  return copied;
}

export function removeSkillText(workDir) {
  const removed = [];
  for (const rel of collectTextFiles(workDir)) {
    if (!rel.endsWith('.md')) continue;
    if (!rel.startsWith('.claude/skills/') && !rel.startsWith('.cursor/skills/')) continue;
    removeFile(workDir, rel);
    removed.push(rel);
  }
  return removed;
}

export function domainRootText(fullText) {
  let text = fullText;
  const replacements = [
    [
      'read `apps/web/DESIGN.md`, invoke `design-cairn`, and run `node scripts/design-rules-for.mjs <paths>`',
      'read `apps/web/DESIGN.md` and run `node scripts/design-rules-for.mjs <paths>`',
    ],
    [
      'Walk user-facing changes on a `verify-cairn` live stack first and attach evidence.',
      'Walk user-facing changes on a live stack first and attach evidence.',
    ],
    [
      '`.claude/skills/verify-cairn/feature-map.json` (`node scripts/generate-feature-map.mjs`), `.claude/skills/verify-cairn/SKILL.md`',
      '`.claude/skills/verify-cairn/feature-map.json` (`node scripts/generate-feature-map.mjs`)',
    ],
    [
      '`docs/agent-dispatch-prompts.md`, `.claude/skills/retro-cairn/SKILL.md`',
      '`docs/agent-dispatch-prompts.md`',
    ],
  ];
  for (const [before, after] of replacements) {
    if (!text.includes(before)) throw new Error(`domain root rewrite missed: ${before}`);
    text = text.replace(before, after);
  }
  return text;
}

export function rewriteDomainRoot(workDir) {
  const path = join(workDir, 'AGENTS.md');
  writeFileSync(path, domainRootText(readFileSync(path, 'utf8')));
}

export function writeMinimalRoot(workDir) {
  writeFileSync(join(workDir, 'AGENTS.md'), '# Cairn Development Rules\n');
  const claude = join(workDir, 'CLAUDE.md');
  rmSync(claude, { force: true });
  symlinkSync('AGENTS.md', claude);
}

export function applyTextArm(workDir, canonicalDir, arm) {
  replaceTextSet(workDir, canonicalDir);
  if (arm === 'A') return;
  if (arm === 'B') {
    removeSkillText(workDir);
    rewriteDomainRoot(workDir);
    return;
  }
  if (arm === 'C') {
    for (const rel of collectTextFiles(workDir)) removeFile(workDir, rel);
    writeMinimalRoot(workDir);
    return;
  }
  throw new Error(`unknown text arm ${arm}`);
}

export function armHasSkillBodies(workDir) {
  return collectTextFiles(workDir).some(
    (rel) =>
      (rel.startsWith('.claude/skills/') || rel.startsWith('.cursor/skills/')) &&
      rel.endsWith('SKILL.md'),
  );
}

export function canonicalTextPresent(workDir, rel) {
  return existsSync(join(workDir, rel));
}
