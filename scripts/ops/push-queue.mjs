#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { selectTests } from '../test-changed.mjs';
import { confinedDrift, ejectedForConflict, retestStatusArgs } from './conflict-retest.mjs';
import { ownerOf, RELEASE_MARKER } from './promote-queue.mjs';
import { isCleanRebaseOf, rebaseOwnerLane } from './rebase-equivalence.mjs';
import { scanBranch } from './secret-scan.mjs';
import { ENQUEUE_PREFIX, makeEnqueueId, sortEnqueueEntries } from './speculative-queue.mjs';

export const DEFAULT_POLL_SECONDS = 15;
const MAX_REASON_LENGTH = 120;

export function parsePreflightArgs(argv) {
  let wait = false;
  let stampOnly = false;
  let reason = null;
  const normalize = (value) => value.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--wait') {
      wait = true;
    } else if (arg === '--stamp-only') {
      stampOnly = true;
    } else if (arg === '--reason') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
      i += 1;
      reason = normalize(next);
      if (!reason) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
    } else if (arg.startsWith('--reason=')) {
      reason = normalize(arg.slice('--reason='.length));
      if (!reason) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
    }
  }
  return { ok: true, wait, stampOnly, reason };
}

export function commitCommentsApiArgs(repo, sha) {
  return ['api', `repos/${repo}/commits/${sha}/comments?per_page=20`];
}

export function classifyWaitStatus({
  stillQueued,
  onMain,
  cherryHasUnapplied,
  ejectedByComment = false,
  matchedOnMainBySignature = false,
}) {
  if (ejectedByComment) return { state: 'ejected' };
  if (onMain || cherryHasUnapplied === false || matchedOnMainBySignature)
    return { state: 'landed' };
  if (stillQueued) return { state: 'queued' };
  return { state: 'ejected' };
}

const TRANSIENT_NET_ERROR_RE =
  /SSL_ERROR_SYSCALL|LibreSSL|Could not resolve host|Connection reset|unexpected EOF|ETIMEDOUT|ECONNRESET|EAI_AGAIN|HTTP (?:403|429|500|502|503|504)|Failed to connect to github\.com|Transferred a partial file|expected flush after ref listing|cannot lock ref 'refs\/remotes\/[^']+': (?:is at [0-9a-f]+ but expected [0-9a-f]+|Unable to create '[^']+\.lock': File exists)/i;

export function isTransientGitNetworkError(error) {
  const message = `${error?.stderr ?? ''}\n${error?.message ?? error ?? ''}`;
  return TRANSIENT_NET_ERROR_RE.test(message);
}

export function pollWaitStep({
  fetchMain,
  listQueue,
  isOnMain,
  hasUnappliedCherry,
  matchedOnMainBySignature = () => false,
  readRemovalNote,
  sleep,
  enqueueRef,
}) {
  try {
    fetchMain();
    let latest = listQueue();
    let stillQueued = latest.entries.some((item) => item.ref === enqueueRef);
    let onMain = isOnMain();
    let cherryHasUnapplied = hasUnappliedCherry();
    let removalNote = null;
    let matched = false;
    if (!stillQueued && !onMain && cherryHasUnapplied) {
      sleep(2);
      fetchMain();
      latest = listQueue();
      stillQueued = latest.entries.some((item) => item.ref === enqueueRef);
      onMain = isOnMain();
      cherryHasUnapplied = hasUnappliedCherry();
      removalNote = readRemovalNote();
      if (!stillQueued && !onMain && cherryHasUnapplied && removalNote === null) {
        matched = matchedOnMainBySignature(latest.mainSha);
      }
    }
    const status = classifyWaitStatus({
      stillQueued,
      onMain,
      cherryHasUnapplied,
      ejectedByComment: removalNote !== null,
      matchedOnMainBySignature: matched,
    });
    return { ...status, mainSha: latest.mainSha, removalNote };
  } catch (error) {
    if (!isTransientGitNetworkError(error)) throw error;
    return { state: 'retry', reason: String(error.message ?? error).split('\n')[0] };
  }
}

export function laneName(machine, worktree) {
  return `${machine}/${worktree}`.replace(/[^A-Za-z0-9._/-]/g, '-');
}

export function machineLaneId(home = homedir()) {
  const path = join(home, '.config', 'cairn-dev', 'lane-machine-id');
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const draft = `${path}.${process.pid}`;
    writeFileSync(draft, `m-${randomBytes(4).toString('hex')}\n`);
    try {
      linkSync(draft, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      rmSync(draft, { force: true });
    }
  }
  const id = readFileSync(path, 'utf8').trim();
  if (!/^m-[0-9a-f]{8}$/.test(id)) {
    throw new Error(`${path} does not hold a lane machine id; delete it and run again`);
  }
  return id;
}

export function localLane(worktreeRoot, home) {
  return laneName(machineLaneId(home), basename(worktreeRoot));
}

export const GREEN_CONTEXTS = ['check', 'pack-smoke', 'e2e-gate'];

export function missingGreenContexts(checkRuns) {
  const green = new Set(
    checkRuns
      .filter((run) => ['success', 'skipped'].includes(run.conclusion))
      .map((run) => run.name),
  );
  return GREEN_CONTEXTS.filter((name) => !green.has(name));
}

export function fetchCheckRuns({ repo, sha, gh }) {
  try {
    return gh([
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    ]).flatMap((page) => page?.check_runs ?? []);
  } catch (error) {
    if (/No commit found|HTTP (404|422)/.test(error.message)) return null;
    throw error;
  }
}

export function preflightEvidence({ shas, pushedTree, treeOf, checkRunsOf }) {
  for (const sha of shas) {
    if (treeOf(sha) !== pushedTree) continue;
    const runs = checkRunsOf(sha) ?? [];
    if (missingGreenContexts(runs).length === 0) return { ok: true, sha };
  }
  return { ok: false };
}

export function resolveRebaseOnlyEvidence({
  pushedSha,
  candidateShas,
  isCleanRebase,
  checkRunsOf,
}) {
  for (const sha of candidateShas) {
    if (!sha || sha === pushedSha) continue;
    if (!isCleanRebase(sha, pushedSha)) continue;
    const runs = checkRunsOf(sha) ?? [];
    if (missingGreenContexts(runs).length === 0) {
      return { ok: true, sha, mode: 'rebase-only' };
    }
  }
  return { ok: false };
}

const VITEST_FILE = /^(apps|packages)\/[^/]+\/test\/.+\.test\.(ts|tsx|mts|mjs)$/;

export function retestSteps(drift, { cwd, tests = trackedTests(cwd) }) {
  const vitest = selectTests(drift, tests).filter((file) => VITEST_FILE.test(file));
  const nodeTests = drift
    .filter((file) => !/^(apps|packages)\//.test(file))
    .map((file) => (file.endsWith('.test.mjs') ? file : file.replace(/\.mjs$/, '.test.mjs')))
    .filter((file, index, all) => file.endsWith('.test.mjs') && all.indexOf(file) === index)
    .filter((file) => existsSync(join(cwd, file)))
    .sort();
  return [
    ...nodeTests.map((file) => ['node', '--test', file]),
    ...vitest.map((file) => ['pnpm', 'exec', 'vitest', 'run', file]),
  ];
}

function trackedTests(cwd) {
  return execFileSync('git', ['ls-files', 'apps', 'packages'], { cwd, encoding: 'utf8' })
    .split('\n')
    .filter((file) => VITEST_FILE.test(file));
}

export function resolveConflictRetestEvidence({
  pushedSha,
  candidateShas,
  checkRunsOf,
  drift,
  runSteps,
  log = console.log,
}) {
  for (const sha of candidateShas) {
    if (!sha || sha === pushedSha) continue;
    const runs = checkRunsOf(sha) ?? [];
    if (missingGreenContexts(runs).length !== 0) continue;
    const confined = drift(sha, pushedSha);
    if (!confined.ok) {
      log(`[push-queue] cannot reuse the verdict of ${sha.slice(0, 9)}: ${confined.reason}`);
      continue;
    }
    log(
      `[push-queue] ${pushedSha.slice(0, 9)} differs from the green ${sha.slice(0, 9)} only in files main also changed (${confined.drift.join(', ') || 'none'}); running the tests named after them`,
    );
    if (!runSteps(confined.drift)) {
      log('[push-queue] those tests failed; falling back to a full preflight');
      return { ok: false };
    }
    return { ok: true, sha, mode: 'conflict-retest', drift: confined.drift };
  }
  return { ok: false };
}

export function retestRef(sha) {
  return `refs/heads/conflict-retest/${sha}`;
}

export function publishConflictRetest({ repo, pushedSha, testedSha, run }) {
  if (
    run('git', ['push', '--no-follow-tags', 'origin', `${pushedSha}:${retestRef(pushedSha)}`]) !== 0
  )
    return false;
  return run('gh', retestStatusArgs(repo, pushedSha, testedSha)) === 0;
}

export const RED_CONCLUSIONS = ['failure', 'timed_out', 'cancelled'];

export function failedGreenContexts(checkRuns) {
  const byName = new Map(checkRuns.map((run) => [run.name, run.conclusion]));
  return GREEN_CONTEXTS.filter((name) => RED_CONCLUSIONS.includes(byName.get(name) ?? ''));
}

export function unownedCommits(commits) {
  return commits.filter((commit) => ownerOf(commit.body) === null).map((commit) => commit.sha);
}

export function stampCommand(lane) {
  return `git log -1 --format=%B | grep -Eq '^(Amp-Thread-ID|Lane):' || git commit -q --amend --allow-empty --no-edit --trailer 'Lane: ${lane}'`;
}

export function stampUnownedCommits({
  lane,
  upstream = 'origin/main',
  prefix = '[push-queue]',
  cwd,
} = {}) {
  const execOpts = cwd ? { encoding: 'utf8', cwd } : { encoding: 'utf8' };
  const spawnOpts = cwd ? { stdio: 'inherit', cwd } : { stdio: 'inherit' };
  const git = (args) => execFileSync('git', args, execOpts).trim();
  const commits = git(['log', '--reverse', '--format=%H%x1f%B%x1e', `${upstream}..HEAD`])
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, body] = entry.split('\x1f');
      return { sha, body };
    });
  if (unownedCommits(commits).length === 0) {
    return { ok: true, stamped: false, sha: git(['rev-parse', 'HEAD']) };
  }
  console.log(`${prefix} stamping the commits that have no owner trailer with Lane: ${lane}`);
  const stamp = spawnSync('git', ['rebase', '--exec', stampCommand(lane), upstream], spawnOpts);
  if (stamp.status !== 0) {
    spawnSync('git', ['rebase', '--abort'], spawnOpts);
    return { ok: false, stamped: false, sha: git(['rev-parse', 'HEAD']) };
  }
  return { ok: true, stamped: true, sha: git(['rev-parse', 'HEAD']) };
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const parsed = parsePreflightArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error.replace('[preflight]', '[push-queue]'));
    process.exit(1);
  }
  const repo = process.env.CAIRN_REPO ?? 'xiechimon/cairn';
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const { wait, reason } = parsed;
  const POLL_SECONDS = Number(process.env.PUSH_QUEUE_POLL_SECONDS ?? DEFAULT_POLL_SECONDS);
  const waitMinutes = Number(process.env.PUSH_QUEUE_WAIT_MINUTES ?? 120);
  const deadline = Date.now() + waitMinutes * 60_000;
  const ancestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status === 0;
  const listRemoteQueue = () => {
    const out = git(['ls-remote', 'origin', `${ENQUEUE_PREFIX}*`, 'refs/heads/main']);
    const enqueueRaw = [];
    let mainSha = null;
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [sha, ref] = line.split(/\s+/);
      if (ref === 'refs/heads/main') mainSha = sha;
      else if (ref.startsWith(ENQUEUE_PREFIX)) enqueueRaw.push({ ref, sha });
    }
    return { mainSha, entries: sortEnqueueEntries(enqueueRaw) };
  };
  const treeOf = (sha) => git(['rev-parse', `${sha}^{tree}`]);
  const ghJson = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }));
  const checkRunsOf = (sha) => fetchCheckRuns({ repo, sha, gh: ghJson });
  const sleep = (seconds) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
  const resolveRebaseCandidate = (headSha) => {
    const ownerLane = rebaseOwnerLane(git(['log', '-1', '--format=%B', headSha]));
    if (!ownerLane) return { ok: false };
    spawnSync('git', ['fetch', '--quiet', 'origin', 'main'], { stdio: 'ignore' });
    spawnSync(
      'git',
      [
        'fetch',
        '--quiet',
        'origin',
        `+refs/heads/preflight/${ownerLane}:refs/remotes/origin/preflight/${ownerLane}`,
      ],
      { stdio: 'ignore' },
    );
    const candidates = new Set();
    const remoteRef = spawnSync(
      'git',
      ['rev-parse', '--verify', `refs/remotes/origin/preflight/${ownerLane}`],
      { encoding: 'utf8' },
    );
    if (remoteRef.status === 0 && remoteRef.stdout.trim()) {
      candidates.add(remoteRef.stdout.trim());
    }
    try {
      const listed = ghJson([
        'api',
        `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(`preflight/${ownerLane}`)}&status=success&per_page=10`,
      ]);
      for (const run of listed?.workflow_runs ?? []) {
        if (!run?.head_sha) continue;
        if (spawnSync('git', ['cat-file', '-e', `${run.head_sha}^{commit}`]).status !== 0) {
          spawnSync('git', ['fetch', '--quiet', 'origin', run.head_sha], { stdio: 'ignore' });
        }
        candidates.add(run.head_sha);
      }
    } catch {}
    const rebaseOnly = resolveRebaseOnlyEvidence({
      pushedSha: headSha,
      candidateShas: [...candidates],
      isCleanRebase: (testedSha, targetSha) =>
        isCleanRebaseOf({
          cwd: process.cwd(),
          baseRef: 'origin/main',
          testedSha,
          headSha: targetSha,
        }),
      checkRunsOf: (sha) => {
        try {
          return checkRunsOf(sha);
        } catch {
          return null;
        }
      },
    });
    if (rebaseOnly.ok) return rebaseOnly;
    return resolveConflictRetestEvidence({
      pushedSha: headSha,
      candidateShas: [...candidates],
      checkRunsOf: (sha) => {
        try {
          return checkRunsOf(sha);
        } catch {
          return null;
        }
      },
      drift: (testedSha, targetSha) =>
        confinedDrift({
          cwd: process.cwd(),
          baseRef: 'origin/main',
          testedSha,
          headSha: targetSha,
        }),
      runSteps: (files) =>
        retestSteps(files, { cwd: process.cwd() }).every(([command, ...args]) => {
          console.log(`[push-queue] ${[command, ...args].join(' ')}`);
          return spawnSync(command, args, { stdio: 'inherit' }).status === 0;
        }),
    });
  };

  let cachedRebase = { head: null, result: { ok: false } };
  if (wait) {
    let armedSha = null;
    for (;;) {
      if (Date.now() > deadline) {
        console.error(
          `[push-queue] still waiting for preflight evidence after ${waitMinutes} minutes; rerun to keep waiting.`,
        );
        process.exit(2);
      }
      const head = git(['rev-parse', 'HEAD']);
      const headTree = treeOf(head);
      let runs;
      try {
        runs = checkRunsOf(head);
      } catch {
        console.error('[push-queue] could not read the check runs; retrying');
        sleep(POLL_SECONDS);
        continue;
      }
      const failed = failedGreenContexts(runs ?? []);
      if (failed.length > 0) {
        console.error(
          `[push-queue] not pushed: the preflight run for ${head.slice(0, 9)} went red in ${failed.join(', ')}. Fix the failures and push again.`,
        );
        process.exit(1);
      }
      const ev = preflightEvidence({
        shas: [head],
        pushedTree: headTree,
        treeOf,
        checkRunsOf: (sha) => (sha === head ? runs : null),
      });
      let rebaseOk = false;
      if (!ev.ok) {
        if (head !== cachedRebase.head) {
          cachedRebase = { head, result: resolveRebaseCandidate(head) };
        }
        rebaseOk = cachedRebase.result.ok;
      }
      if (ev.ok || rebaseOk) break;
      if (head !== armedSha) {
        const stamped = stampUnownedCommits({
          lane: localLane(git(['rev-parse', '--show-toplevel'])),
          prefix: '[push-queue]',
        });
        if (!stamped.ok) {
          console.error(
            '[push-queue] could not stamp the owner trailer (a dirty tree or a conflict); fix that and run it again. Nothing was pushed.',
          );
          process.exit(1);
        }
        const preflightArgs = [join(import.meta.dirname, 'preflight.mjs')];
        if (reason) preflightArgs.push('--reason', reason);
        const pushed = spawnSync(process.execPath, preflightArgs, {
          stdio: 'inherit',
        });
        if (pushed.status !== 0) {
          if (git(['rev-parse', 'HEAD']) !== stamped.sha) {
            armedSha = null;
            continue;
          }
          console.error('[push-queue] could not push the preflight ref; fix that and run again.');
          process.exit(1);
        }
        armedSha = git(['rev-parse', 'HEAD']);
        continue;
      }
      sleep(POLL_SECONDS);
    }
  }

  const preStampSha = git(['rev-parse', 'HEAD']);
  const lane = localLane(git(['rev-parse', '--show-toplevel']));
  const stamped = stampUnownedCommits({ lane, prefix: '[push-queue]' });
  if (!stamped.ok) {
    console.error(
      '[push-queue] could not stamp the owner trailer (a dirty tree or a conflict); fix that and run it again. Nothing was pushed.',
    );
    process.exit(1);
  }
  const english = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '..', 'english-only-gate.mjs')],
    { stdio: 'inherit' },
  );
  if (english.status !== 0) {
    console.error(
      '[push-queue] a commit message or added line has Chinese text, which fails ci; reword it and run again. Nothing was pushed.',
    );
    process.exit(1);
  }
  const pushedSha = git(['rev-parse', 'HEAD']);
  let evidence;
  try {
    evidence = preflightEvidence({
      shas: [...new Set([pushedSha, preStampSha])],
      pushedTree: git(['rev-parse', 'HEAD^{tree}']),
      treeOf,
      checkRunsOf,
    });
  } catch (error) {
    console.error(
      `[push-queue] not pushed: the check-runs lookup failed (${error.message}); retry when the GitHub API answers.`,
    );
    process.exit(1);
  }
  const exactEvidence = evidence.ok && evidence.sha === pushedSha;
  const rebaseEvidence = exactEvidence
    ? { ok: false }
    : pushedSha === cachedRebase.head && cachedRebase.result.ok
      ? cachedRebase.result
      : resolveRebaseCandidate(pushedSha);
  if (!exactEvidence && !rebaseEvidence.ok) {
    if (evidence.ok && evidence.sha !== pushedSha) {
      console.error(
        `[push-queue] not pushed: ${pushedSha.slice(0, 9)} lacks exact-SHA green evidence (e.g. Lane: trailer stamped a new SHA); run node scripts/ops/preflight.mjs --wait first.`,
      );
      process.exit(1);
    }
    console.error(
      `[push-queue] not pushed: ${pushedSha.slice(0, 9)} has no green ci evidence for ${GREEN_CONTEXTS.join(' + ')}.\n` +
        'Run node scripts/ops/preflight.mjs --wait — it pushes HEAD to refs/heads/preflight/<lane> and waits for the ci run.',
    );
    process.exit(1);
  }

  spawnSync('git', ['fetch', '--quiet', 'origin', 'main'], { stdio: 'inherit' });
  if (rebaseEvidence.ok) {
    console.log(
      `[push-queue] reusing green preflight verdict from ${rebaseEvidence.sha.slice(0, 9)} (${rebaseEvidence.mode}; queue/try will test merged tree)`,
    );
    const scanned = scanBranch(process.cwd());
    if (scanned.output) process.stdout.write(scanned.output);
    if (scanned.code !== 0) {
      console.error(`[push-queue] not pushed: ${scanned.message}`);
      process.exit(scanned.code);
    }
  }

  const refreshed = listRemoteQueue();
  const initialMainSha = refreshed.mainSha;
  const already = refreshed.entries.find((item) => item.sha === pushedSha);
  const enqueueRef = already?.ref ?? `${ENQUEUE_PREFIX}${makeEnqueueId(pushedSha)}`;
  const runQuiet = (command, args) => spawnSync(command, args, { stdio: 'inherit' }).status;
  if (
    !already &&
    rebaseEvidence.mode === 'conflict-retest' &&
    !publishConflictRetest({ repo, pushedSha, testedSha: rebaseEvidence.sha, run: runQuiet })
  ) {
    console.error(
      `[push-queue] not pushed: could not record the conflict retest of ${pushedSha.slice(0, 9)} on GitHub; run it again.`,
    );
    process.exit(1);
  }
  if (!already) {
    const pushEnq = spawnSync(
      'git',
      ['push', '--no-follow-tags', 'origin', `${pushedSha}:${enqueueRef}`],
      { stdio: 'inherit' },
    );
    if (pushEnq.status !== 0) {
      console.error(`[push-queue] failed to push ${enqueueRef}`);
      process.exit(pushEnq.status ?? 1);
    }
  }
  if (rebaseEvidence.mode === 'conflict-retest')
    runQuiet('git', ['push', '--quiet', 'origin', '--delete', retestRef(pushedSha)]);
  console.log(
    `[push-queue] enqueued ${pushedSha.slice(0, 9)} -> ${enqueueRef} (queue depth ${already ? refreshed.entries.length : refreshed.entries.length + 1})`,
  );

  const dispatch = spawnSync(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/actions/workflows/promote.yml/dispatches`,
      '-f',
      'ref=main',
    ],
    { encoding: 'utf8' },
  );
  if (dispatch.status !== 0) {
    console.log(
      '[push-queue] note: promote dispatch skipped (scheduled backstop will advance queue)',
    );
  }

  if (!wait) process.exit(0);

  const readRemovalComment = () => {
    try {
      const comments = ghJson(commitCommentsApiArgs(repo, pushedSha));
      const match = comments.findLast(
        (comment) =>
          comment.body.startsWith('Removed from merge queue:') ||
          comment.body.startsWith(RELEASE_MARKER),
      );
      return match?.body ?? null;
    } catch {
      return null;
    }
  };

  const fetchMain = () => {
    const fetch = spawnSync('git', ['fetch', '--quiet', 'origin', 'main'], { encoding: 'utf8' });
    if (fetch.stderr) process.stderr.write(fetch.stderr);
    if (fetch.status !== 0) {
      throw new Error(fetch.stderr || `git fetch origin main failed with status ${fetch.status}`);
    }
  };

  const matchedOnMainBySignature = (latestMainSha) => {
    if (!initialMainSha || !latestMainSha || latestMainSha === initialMainSha) return false;
    const unapplied = git(['cherry', 'origin/main', pushedSha])
      .split('\n')
      .filter((line) => line.startsWith('+ '))
      .map((line) => line.slice(2).trim().split(/\s+/)[0]);
    if (unapplied.length === 0) return true;
    const landedSigs = new Set(
      git(['log', '--format=%s%x00%an%x00%ae', `${initialMainSha}..origin/main`])
        .split('\n')
        .filter(Boolean),
    );
    return unapplied.every((sha) =>
      landedSigs.has(git(['show', '-s', '--format=%s%x00%an%x00%ae', sha])),
    );
  };

  const requeueAfterConflict = () => {
    for (;;) {
      if (Date.now() > deadline) return 2;
      const ahead = listRemoteQueue().entries.filter((item) => item.ref < enqueueRef);
      if (ahead.length === 0) break;
      console.log(
        `[push-queue] waiting for the ${ahead.length} change(s) queued ahead to land or leave before rebasing (${POLL_SECONDS}s)`,
      );
      sleep(POLL_SECONDS);
    }
    fetchMain();
    const rebased = spawnSync('git', ['rebase', 'origin/main'], { stdio: 'inherit' });
    if (rebased.status !== 0) {
      spawnSync('git', ['rebase', '--abort'], { stdio: 'inherit' });
      console.error(
        '[push-queue] main now conflicts with this change. Run git rebase origin/main, resolve the files, git rebase --continue, then node scripts/ops/push-queue.mjs --wait: when you changed only files main also changed, it runs just the tests named after them instead of a full preflight.',
      );
      return 1;
    }
    console.log('[push-queue] rebased onto origin/main; queueing again');
    return (
      spawnSync(process.execPath, [import.meta.filename, ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, PUSH_QUEUE_REQUEUED: '1' },
      }).status ?? 1
    );
  };

  for (;;) {
    if (Date.now() > deadline) {
      console.error(
        `[push-queue] still waiting on ${enqueueRef} after ${waitMinutes} minutes; rerun to keep waiting.`,
      );
      process.exit(2);
    }
    const status = pollWaitStep({
      fetchMain,
      listQueue: listRemoteQueue,
      isOnMain: () => ancestor(pushedSha, 'origin/main'),
      hasUnappliedCherry: () =>
        git(['cherry', 'origin/main', pushedSha])
          .split('\n')
          .some((line) => line.startsWith('+ ')),
      matchedOnMainBySignature,
      readRemovalNote: readRemovalComment,
      sleep,
      enqueueRef,
    });
    if (status.state === 'retry') {
      console.log(
        `[push-queue] transient git error while polling (${status.reason}); retrying in ${POLL_SECONDS}s`,
      );
      sleep(POLL_SECONDS);
      continue;
    }
    if (status.state === 'landed') {
      console.log(
        `[push-queue] landed ${pushedSha.slice(0, 9)} on origin/main (${status.mainSha?.slice(0, 9)})`,
      );
      process.exit(0);
    }
    if (status.state === 'ejected') {
      console.error(
        `[push-queue] ${pushedSha.slice(0, 9)} was ejected from the merge queue.\n${status.removalNote || 'Check the promote workflow run for details.'}`,
      );
      if (ejectedForConflict(status.removalNote) && process.env.PUSH_QUEUE_REQUEUED !== '1')
        process.exit(requeueAfterConflict());
      process.exit(1);
    }
    sleep(POLL_SECONDS);
  }
}
