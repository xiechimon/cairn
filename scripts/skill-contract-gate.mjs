#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listTrackedFiles, parseSkillFrontmatter } from './agent-text-inventory.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const MAX_DESCRIPTION_CHARS = 240;
const SKILL_ROOT_RE = /^\.(claude|cursor)\/skills\/([^/]+)\/SKILL\.md$/;
const ANY_SKILL_MD_RE = /^\.(claude|cursor)\/skills\/(.+\/)?SKILL\.md$/;
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g;

export function checkSkillContracts(rootDir = REPO_ROOT, trackedFiles = null) {
  const files = trackedFiles ?? listTrackedFiles(rootDir);
  const violations = [];
  const seenNames = new Map();

  for (const relPath of files.filter((p) => ANY_SKILL_MD_RE.test(p)).sort()) {
    const match = SKILL_ROOT_RE.exec(relPath);
    if (!match) {
      violations.push({
        file: relPath,
        reason: 'nested SKILL.md inside a skill subdirectory must be named README.md or RUNBOOK.md',
      });
      continue;
    }

    const absPath = resolve(rootDir, relPath);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, 'utf8');
    const meta = parseSkillFrontmatter(text);
    if (!meta.ok) {
      violations.push({
        file: relPath,
        reason: 'missing valid YAML frontmatter with non-empty name and description',
      });
      continue;
    }

    if (meta.description.length > MAX_DESCRIPTION_CHARS) {
      violations.push({
        file: relPath,
        reason: `description length ${meta.description.length} exceeds ${MAX_DESCRIPTION_CHARS} chars`,
      });
    }

    const prev = seenNames.get(meta.name);
    if (prev) {
      violations.push({
        file: relPath,
        reason: `duplicate skill name "${meta.name}" (already declared in ${prev})`,
      });
    } else {
      seenNames.set(meta.name, relPath);
    }

    const skillDir = dirname(absPath);
    let inFence = false;
    for (const line of text.split('\n')) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const link of line.matchAll(MD_LINK_RE)) {
        const target = link[1];
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const resolved = target.startsWith('/')
          ? resolve(rootDir, target.slice(1))
          : resolve(skillDir, target);
        if (!existsSync(resolved)) {
          violations.push({
            file: relPath,
            reason: `broken local link target "${target}"`,
          });
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function main() {
  const result = checkSkillContracts(REPO_ROOT);
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(`[skill-contract-gate] FAIL ${v.file}: ${v.reason}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log('[skill-contract-gate] PASS');
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  main();
}
