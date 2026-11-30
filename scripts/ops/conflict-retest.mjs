import { execFileSync, spawnSync } from 'node:child_process';

export const RETEST_CONTEXT = 'conflict-retest';
const TESTED_PREFIX = 'tested ';

function gitOut(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

function lines(text) {
  return text.split('\n').filter(Boolean);
}

function filePatchId(cwd, from, to, file) {
  const patch = execFileSync('git', ['diff', '--binary', '--no-renames', from, to, '--', file], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (patch === '') return '';
  const result = spawnSync('git', ['patch-id', '--verbatim'], {
    cwd,
    input: patch,
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git patch-id failed for ${file}: ${result.stderr}`);
  return result.stdout.trim().split(/\s+/)[0] ?? '';
}

function subjects(cwd, base, tip) {
  return lines(gitOut(cwd, ['log', '--reverse', '--format=%s', `${base}..${tip}`]));
}

export function confinedDrift({ cwd, baseRef, testedSha, headSha }) {
  let testedBase;
  let headBase;
  try {
    testedBase = gitOut(cwd, ['merge-base', baseRef, testedSha]);
    headBase = gitOut(cwd, ['merge-base', baseRef, headSha]);
  } catch {
    return { ok: false, reason: 'the tested and the queued commits share no base with main' };
  }
  if (spawnSync('git', ['merge-base', '--is-ancestor', testedBase, headBase], { cwd }).status !== 0)
    return { ok: false, reason: 'the queued commits sit on an older main than the tested ones' };
  if (lines(gitOut(cwd, ['rev-list', '--merges', `${headBase}..${headSha}`])).length > 0)
    return { ok: false, reason: 'the queued commits contain a merge' };
  const testedSubjects = subjects(cwd, testedBase, testedSha);
  const headSubjects = subjects(cwd, headBase, headSha);
  if (testedSubjects.join('\n') !== headSubjects.join('\n'))
    return { ok: false, reason: 'the commits differ from the tested ones, not only their files' };
  const touched = new Set([
    ...lines(gitOut(cwd, ['diff', '--no-renames', '--name-only', testedBase, testedSha])),
    ...lines(gitOut(cwd, ['diff', '--no-renames', '--name-only', headBase, headSha])),
  ]);
  const drift = [...touched]
    .filter(
      (file) =>
        filePatchId(cwd, testedBase, testedSha, file) !== filePatchId(cwd, headBase, headSha, file),
    )
    .sort();
  const mainTouched = new Set(
    lines(gitOut(cwd, ['diff', '--no-renames', '--name-only', testedBase, headBase])),
  );
  const outside = drift.filter((file) => !mainTouched.has(file));
  if (outside.length > 0)
    return {
      ok: false,
      drift,
      outside,
      reason: `${outside.join(', ')} changed since the tested commit but main never touched it`,
    };
  return { ok: true, drift };
}

export function retestDescription(testedSha) {
  return `${TESTED_PREFIX}${testedSha}`;
}

export function testedShaOf(description) {
  return description?.startsWith(TESTED_PREFIX)
    ? description.slice(TESTED_PREFIX.length).trim()
    : null;
}

export function retestStatusArgs(repo, sha, testedSha) {
  return [
    'api',
    '--method',
    'POST',
    `repos/${repo}/statuses/${sha}`,
    '-f',
    'state=success',
    '-f',
    `context=${RETEST_CONTEXT}`,
    '-f',
    `description=${retestDescription(testedSha)}`,
  ];
}

export function retestedFrom(statuses) {
  const latest = (statuses ?? []).find((status) => status.context === RETEST_CONTEXT);
  return latest?.state === 'success' ? testedShaOf(latest.description) : null;
}

export function ejectedForConflict(note) {
  return /^Removed from merge queue: rebase conflict\b/.test(note ?? '');
}
