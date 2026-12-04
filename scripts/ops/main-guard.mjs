#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { RETRY_GREEN_TITLE } from '../flake-ledger.mjs';
import { ownerOf } from './rebase-equivalence.mjs';

export const GUARD_LANE = 'main-guard';
const RED_JOB = new Set(['failure', 'timed_out']);
const IDENTITY = {
  GIT_AUTHOR_NAME: 'xiechimon',
  GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'xiechimon',
  GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
};

export function failedJobNames(jobs) {
  return [
    ...new Set(jobs.filter((job) => RED_JOB.has(job.conclusion)).map((job) => job.name)),
  ].sort();
}

export function retryGreenJobs(jobs, annotationsOf, workflowJobs = {}) {
  const ledgerOnly = [
    ...new Set(
      jobs
        .filter((job) => RED_JOB.has(job.conclusion))
        .filter(
          (job) => (job.steps ?? []).filter((step) => RED_JOB.has(step.conclusion)).length === 1,
        )
        .filter((job) => annotationsOf(job).some((note) => note.title === RETRY_GREEN_TITLE))
        .map((job) => job.name),
    ),
  ];
  const keyOf = (name) => name.replace(/ \(.*\)$/, '');
  const red = failedJobNames(jobs);
  const aggregates = red.filter((name) => {
    const definition = workflowJobs[keyOf(name)];
    if (ledgerOnly.includes(name) || !String(definition?.if ?? '').includes('always()'))
      return false;
    const needs = [definition.needs ?? []].flat();
    const redNeeds = red.filter((other) => other !== name && needs.includes(keyOf(other)));
    return redNeeds.length > 0 && redNeeds.every((other) => ledgerOnly.includes(other));
  });
  return [...ledgerOnly, ...aggregates].sort();
}

export function pickBaseline(runs, { redSha, isAncestor }) {
  return (
    [...runs]
      .filter(
        (run) =>
          run.head_sha !== redSha &&
          ['success', 'failure'].includes(run.conclusion) &&
          isAncestor(run.head_sha, redSha),
      )
      .sort((a, b) => b.id - a.id)[0] ?? null
  );
}

export function fixedSince(runs, { redSha, isAncestor }) {
  return runs.some(
    (run) =>
      run.head_sha !== redSha && run.conclusion === 'success' && isAncestor(redSha, run.head_sha),
  );
}

export function guardDecision({
  attempt,
  failed,
  baselineFailed,
  suspects,
  fixed = false,
  retryGreen = [],
}) {
  if (failed.length === 0) return { action: 'none' };
  if (attempt < 2) return { action: 'rerun' };
  if (fixed) return { action: 'fixed' };
  const flaky = new Set(retryGreen);
  const failing = failed.filter((name) => !flaky.has(name));
  if (failing.length === 0) return { action: 'retry-green', jobs: failed };
  const known = new Set(baselineFailed);
  const jobs = failing.filter((name) => !known.has(name));
  if (jobs.length === 0) return { action: 'inherited' };
  const owned = suspects.filter((commit) => ownerOf(commit.body)?.key !== `lane:${GUARD_LANE}`);
  if (owned.length === 0) return { action: 'guard-only', jobs };
  return { action: 'revert', jobs, suspects: owned };
}

export function revertMessage({ redSha, runUrl, jobs, baselineSha, suspects }) {
  const lines = suspects.map(
    (commit) =>
      `- ${commit.sha.slice(0, 9)} ${commit.subject} (${ownerOf(commit.body)?.label ?? 'no owner trailer'})`,
  );
  return [
    `revert(main): back out ${suspects.length === 1 ? 'the commit' : `${suspects.length} commits`} that turned main red at ${redSha.slice(0, 9)}`,
    '',
    `ci run ${runUrl} failed twice in ${jobs.join(', ')}, which ${baselineSha ? `passed on ${baselineSha.slice(0, 9)}` : 'had no earlier main run'}.`,
    'Reverted:',
    ...lines,
    '',
    ...suspects.map((commit) => `This reverts commit ${commit.sha}.`),
    '',
    `Lane: ${GUARD_LANE}`,
  ].join('\n');
}

export function repoIdentity(cwd) {
  const read = (key) =>
    (spawnSync('git', ['config', '--get', key], { cwd, encoding: 'utf8' }).stdout ?? '').trim();
  const name = read('user.name');
  const email = read('user.email');
  return name === '' || email === '' ? null : { name, email };
}

export function buildRevert({ cwd, suspects, message }) {
  const env = { ...process.env, ...IDENTITY };
  const run = (args) => spawnSync('git', args, { cwd, encoding: 'utf8', env });
  const newestFirst = suspects.map((commit) => commit.sha);
  const reverted = run(['revert', '--no-commit', ...newestFirst]);
  if (reverted.status !== 0) {
    const conflicts = run(['diff', '--name-only', '--diff-filter=U']).stdout.trim().split('\n');
    run(['revert', '--abort']);
    return { ok: false, conflicts: conflicts.filter(Boolean) };
  }
  if (run(['diff', '--cached', '--quiet']).status === 0) {
    run(['revert', '--abort']);
    return { ok: true, empty: true };
  }
  const committed = run(['commit', '--quiet', '-m', message]);
  if (committed.status !== 0) throw new Error(committed.stderr);
  return { ok: true, sha: run(['rev-parse', 'HEAD']).stdout.trim() };
}

function ghJson(args) {
  return JSON.parse(
    execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }),
  );
}

function jobsOf(repo, runId, attempt) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const batch =
      ghJson([
        `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      ]).jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100) return jobs;
  }
}

function comment(repo, sha, body) {
  const posted = spawnSync(
    'gh',
    ['api', '--method', 'POST', `repos/${repo}/commits/${sha}/comments`, '-f', `body=${body}`],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  if (posted.status !== 0) console.log(`::warning::could not comment on ${sha.slice(0, 9)}`);
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  const repo = process.env.GITHUB_REPOSITORY ?? 'xiechimon/cairn';
  const runId = process.env.RUN_ID;
  const attempt = Number(process.env.RUN_ATTEMPT ?? 1);
  const redSha = process.env.RED_SHA;
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const isAncestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status === 0;
  const output = (line) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
  };

  const attemptJobs = jobsOf(repo, runId, attempt);
  const failed = failedJobNames(attemptJobs);
  const annotations = new Map();
  const annotationsOf = (job) => {
    if (!annotations.has(job.id)) {
      try {
        annotations.set(
          job.id,
          ghJson([`repos/${repo}/check-runs/${job.id}/annotations?per_page=100`]),
        );
      } catch {
        annotations.set(job.id, []);
      }
    }
    return annotations.get(job.id);
  };
  const mainRuns =
    ghJson([
      `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=100`,
    ]).workflow_runs ?? [];
  const baseline = pickBaseline(mainRuns, { redSha, isAncestor });
  const baselineFailed =
    baseline && baseline.conclusion === 'failure'
      ? failedJobNames(jobsOf(repo, baseline.id, baseline.run_attempt ?? 1))
      : [];
  const suspects = git([
    'log',
    '--no-merges',
    '--format=%H%x1f%s%x1f%B%x1e',
    baseline ? `${baseline.head_sha}..${redSha}` : `${redSha}~1..${redSha}`,
  ])
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, subject, body] = entry.split('\x1f');
      return { sha, subject, body };
    });
  const decision = guardDecision({
    attempt,
    failed,
    baselineFailed,
    suspects,
    fixed: fixedSince(mainRuns, { redSha, isAncestor }),
    retryGreen:
      attempt < 2
        ? []
        : retryGreenJobs(
            attemptJobs,
            annotationsOf,
            parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs,
          ),
  });
  console.log(`[main-guard] ${redSha.slice(0, 9)} attempt ${attempt}: ${decision.action}`);

  if (decision.action === 'rerun') {
    const rerun = spawnSync(
      'gh',
      ['api', '--method', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`],
      { stdio: 'inherit' },
    );
    process.exit(rerun.status ?? 1);
  }
  if (decision.action === 'retry-green') {
    const notes = attemptJobs
      .filter((job) => decision.jobs.includes(job.name))
      .flatMap((job) => annotationsOf(job))
      .filter((note) => note.title === RETRY_GREEN_TITLE)
      .map((note) => note.message);
    console.log(
      `::warning::main-guard: ${decision.jobs.join(', ')} failed only the flake-ledger retry-green rule (${runUrl}); not reverting ${redSha.slice(0, 9)}. ${notes.join(' ')}`,
    );
    process.exit(0);
  }
  if (decision.action === 'guard-only') {
    comment(
      repo,
      redSha,
      `main is red in ${decision.jobs.join(', ')} (${runUrl}) and the only new commits are main-guard reverts; a person has to fix it.`,
    );
    process.exit(1);
  }
  if (decision.action !== 'revert') process.exit(0);

  if (repoIdentity(process.cwd()) === null) {
    console.error(
      '[main-guard] no git commit identity in this checkout: set user.name and user.email (git config user.name / user.email) before main-guard runs, or the revert cannot be committed and the landing step dies with an empty ident name',
    );
    process.exit(1);
  }

  const built = buildRevert({
    cwd: process.cwd(),
    suspects: decision.suspects,
    message: revertMessage({
      redSha,
      runUrl,
      jobs: decision.jobs,
      baselineSha: baseline?.head_sha ?? null,
      suspects: decision.suspects,
    }),
  });
  const owners = [
    ...new Set(
      decision.suspects.map((commit) => ownerOf(commit.body)?.label ?? 'no owner trailer'),
    ),
  ].join(', ');
  if (!built.ok) {
    for (const commit of decision.suspects)
      comment(
        repo,
        commit.sha,
        `main went red in ${decision.jobs.join(', ')} after this commit (${runUrl}). The automatic revert conflicts on current main (${built.conflicts.join(', ')}); owner ${owners}, fix or revert it by hand.`,
      );
    process.exit(1);
  }
  if (built.empty) {
    console.log('[main-guard] current main already undoes these commits');
    process.exit(0);
  }
  for (const commit of decision.suspects)
    comment(
      repo,
      commit.sha,
      `main went red in ${decision.jobs.join(', ')} after this commit (${runUrl}); those jobs passed on the run before it. main-guard is reverting it in ${built.sha.slice(0, 9)}, which lands once its own preflight is green. Owner: ${owners}. Fix the cause and land it again.`,
    );
  output('reverted=true');
  output(`revert-sha=${built.sha}`);
  console.log(
    `[main-guard] revert ${git(['rev-parse', '--short=9', 'HEAD'])} ready; owner ${owners}`,
  );
}
