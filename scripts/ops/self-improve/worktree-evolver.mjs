import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeAtomic } from './promoter.mjs';

export const IMMUTABLE_KERNEL_PREFIXES = [
  'eval/',
  'scripts/ops/self-improve/',
  '.github/',
  'scripts/test-integrity-gate',
  'scripts/plan-gate',
  'scripts/regression-inversion-gate',
];

export const HARNESS_EVOLUTION_WHITELIST = [
  'apps/server/src/coordinator/prompt',
  'apps/server/src/coordinator/runtime/tool-args-repair.ts',
  'apps/server/src/coordinator/runtime/tool-steer-yield.ts',
  'apps/server/src/services/routing-rules.ts',
  'apps/daemon/src/step-prompt.ts',
  'apps/daemon/src/step-tooling.ts',
];

const TEST_PATH_RE = /(?:^|\/)(?:test|tests|e2e)\/|\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/;

function normalizeRelPath(raw) {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function validateHarnessChangedPaths(paths = []) {
  const allowed = [];
  const forbidden = [];
  for (const raw of paths) {
    const path = normalizeRelPath(raw);
    if (path === '') continue;
    if (IMMUTABLE_KERNEL_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      forbidden.push({ path, reason: 'immutable-kernel' });
      continue;
    }
    if (TEST_PATH_RE.test(path)) {
      forbidden.push({ path, reason: 'test-file' });
      continue;
    }
    if (!HARNESS_EVOLUTION_WHITELIST.some((entry) => path === entry || path.startsWith(entry))) {
      forbidden.push({ path, reason: 'outside-whitelist' });
      continue;
    }
    allowed.push(path);
  }
  return { ok: forbidden.length === 0, allowed, forbidden };
}

export function evaluateActivationAttribution(events = [], changedFiles = []) {
  const hitsByFile = new Map();
  for (const event of events ?? []) {
    const file = normalizeRelPath(event?.file);
    hitsByFile.set(file, (hitsByFile.get(file) ?? 0) + Math.max(0, Number(event?.hitCount) || 0));
  }
  const normalized = (changedFiles ?? []).map(normalizeRelPath).filter((p) => p !== '');
  if (normalized.length === 0) {
    return {
      attributed: false,
      activatedFiles: [],
      dormantFiles: [],
      reason: 'no changed files to attribute',
    };
  }
  const activatedFiles = normalized.filter((file) => (hitsByFile.get(file) ?? 0) > 0);
  const dormantFiles = normalized.filter((file) => (hitsByFile.get(file) ?? 0) <= 0);
  const attributed = activatedFiles.length > 0 && dormantFiles.length === 0;
  return {
    attributed,
    activatedFiles,
    dormantFiles,
    reason: attributed
      ? `all ${activatedFiles.length} modified file(s) fired during passing trials`
      : `unactivated modification(s): ${dormantFiles.join(', ')}`,
  };
}

export function createEvolutionWorktree({ repoRoot, baseRef = 'HEAD', worktreeDir }) {
  const resolvedRoot = resolve(repoRoot);
  const resolvedDir = resolve(worktreeDir);
  mkdirSync(resolve(resolvedDir, '..'), { recursive: true });
  git(resolvedRoot, ['worktree', 'add', '--detach', resolvedDir, baseRef]);
  const baseSha = git(resolvedDir, ['rev-parse', 'HEAD']).trim();
  return { worktreeDir: resolvedDir, baseSha };
}

export function removeEvolutionWorktree({ repoRoot, worktreeDir }) {
  const resolvedRoot = resolve(repoRoot);
  const resolvedDir = resolve(worktreeDir);
  try {
    git(resolvedRoot, ['worktree', 'remove', '--force', resolvedDir]);
  } catch {
    if (existsSync(resolvedDir)) {
      rmSync(resolvedDir, { recursive: true, force: true });
    }
  }
}

export function listWorktreeChangedPaths(worktreeDir, baseRef = 'HEAD') {
  const tracked = git(worktreeDir, ['diff', '--name-only', '-z', baseRef])
    .split('\0')
    .filter(Boolean);
  const untracked = git(worktreeDir, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean);
  return [...new Set([...tracked, ...untracked].map(normalizeRelPath))].sort();
}

export function guardWorktreeCandidate({ worktreeDir, baseRef = 'HEAD' }) {
  const changed = listWorktreeChangedPaths(worktreeDir, baseRef);
  const validation = validateHarnessChangedPaths(changed);
  if (validation.forbidden.length === 0) {
    return {
      ok: validation.allowed.length > 0,
      reverted: false,
      allowed: validation.allowed,
      forbidden: [],
    };
  }

  for (const violation of validation.forbidden) {
    const abs = join(worktreeDir, violation.path);
    try {
      git(worktreeDir, ['checkout', baseRef, '--', violation.path]);
    } catch {
      if (existsSync(abs)) {
        rmSync(abs, { recursive: true, force: true });
      }
    }
  }
  return {
    ok: false,
    reverted: true,
    allowed: validation.allowed,
    forbidden: validation.forbidden,
  };
}

export function exportReviewableDiff({
  worktreeDir,
  baseRef = 'HEAD',
  outDir,
  candidateId = 'candidate',
  activationEvents = [],
}) {
  const guard = guardWorktreeCandidate({ worktreeDir, baseRef });
  if (!guard.ok) {
    return {
      accepted: false,
      reason:
        guard.forbidden.length > 0
          ? `forbidden edit(s) reverted: ${guard.forbidden.map((f) => `${f.path} (${f.reason})`).join(', ')}`
          : 'no whitelisted changes in worktree',
      guard,
    };
  }

  const attribution = evaluateActivationAttribution(activationEvents, guard.allowed);
  if (!attribution.attributed) {
    return {
      accepted: false,
      reason: `activation attribution failed: ${attribution.reason}`,
      guard,
      attribution,
    };
  }

  const diff = git(worktreeDir, ['diff', '--no-color', baseRef, '--', ...guard.allowed]);
  if (!diff.trim()) {
    return {
      accepted: false,
      reason: 'empty diff for whitelisted files',
      guard,
      attribution,
    };
  }

  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });
  const digest = createHash('sha256').update(diff).digest('hex');
  const diffPath = join(resolvedOut, `${candidateId}.patch`);
  const metaPath = join(resolvedOut, `${candidateId}.meta.json`);
  writeAtomic(diffPath, diff, 0o600);
  writeAtomic(
    metaPath,
    `${JSON.stringify(
      {
        version: 1,
        candidateId,
        baseRef,
        digest,
        changedFiles: guard.allowed,
        attribution,
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    0o600,
  );
  return {
    accepted: true,
    digest,
    diffPath,
    metaPath,
    changedFiles: guard.allowed,
    attribution,
  };
}
