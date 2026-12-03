# Pre-flight CI verification

Problem: every lane runs `pnpm prepush` and `pnpm test:changed` on its own
host before pushing, so on a shared Mac every landing is bought with tens of minutes of 8-core load per lane. The same checks already
run on GitHub runners for free (the repo is public); local verification should
become the fast, optional preview, not the gate.

## Model

A lane verifies on GitHub before it lands on `main`:

- `refs/heads/preflight/<lane>` is a scratch ref per lane
  (`<lane>` = `localLane(worktreeRoot)`, the same name stamped into `Lane:`
  trailers: a random per-machine id kept in
  `~/.config/cairn-dev/lane-machine-id`, then the worktree name; it carries no
  host name). `node scripts/ops/preflight.mjs` first fetches `origin/main`, so
  every base-relative check (migration numbering, revert guard, secret scan)
  compares the head with the main that exists now; when the fetch fails it
  judges nothing and exits `255`. When a migration the branch adds uses a
  number or `when` that `origin/main` has since reached, it rebases onto
  `origin/main` (taking main's side of any conflict under
  `apps/server/drizzle/`), restores main's migration files, regenerates one
  migration with `drizzle-kit generate` under the next number, writes the
  branch's own SQL into it and commits that, so a migration collision never
  costs a round; a conflict outside the migrations aborts the rebase and stops
  before judging. On a clean tree it then runs `biome check --write` with the
  linter off (formatting and import sorting) over the branch's changed files
  and restores the migration journal's final newline, folding any change into
  `HEAD`, so a formatting or import-order slip never costs a round. Before the
  fast gate it lists the other lanes' `preflight/*` heads
  committed in the last day whose commits are not on `origin/main` yet, and
  prints one warning per head that changes a file this head changes, so two
  lanes in the same files find out before either lands; it never blocks. It then stamps any unowned commits in
  `origin/main..HEAD` with `Lane: <lane>` first, then pushes that `HEAD` SHA
  there with `--force-with-lease` and, with `--wait`, follows the `ci` run to a
  conclusion. It pushes the SHA it handed to the fast gate and no tags, and its
  exit 0 covers the current `HEAD`: a `HEAD` found to have moved after the gate
  or after the wait for a CI slot pushes nothing, and one found to have moved
  when pre-flight is about to report success makes it exit 1. The lane runs it
  again.
- `ci.yml` triggers on `preflight/**` pushes and the `changes` job classifies
  them by the merge base: base is `git merge-base origin/main HEAD` on every
  push, never `github.event.before` (which would make a second push to the
  same ref compare only the newest commits and could greenlight an untested
  diff). On a `preflight/*` push with code changes, `changes` sets
  `verification-tier=preflight-light`: the `3` light vitest shards run only
  the test files that change reaches (`scripts/vitest-select.mjs`, from Vitest's
  own module graph, plus every test that reads the repository or spawns
  processes); a change to a dependency, a config, `ci.yml`, the selector, a
  deleted module or a non-module file inside `apps/`, `packages/`,
  `integration/` or `eval/` runs the whole suite. A shard the selection
  empties is green. Under `preflight-light`, heavy Playwright `e2e` /
  `e2e-affected` runs are deferred to post-merge `main` unless the diff touches
  `apps/web/e2e/`, `apps/web/playwright.config*`, or
  `.github/actions/playwright-chromium/`, or `HEAD` carries an `E2E-Test: run`
  trailer (in which case `e2e-tier=full` downgrades to `affected`, sharded
  dynamically across `1`–`3` runners with `E2E_AFFECTED_FALLBACK_CORE=1`
  running `board-shell.spec.ts` when `N == 0`),
  while `pack-smoke` and `journeys` still run on `preflight/*`. `main`, pull
  requests and any run without a merge base run `verification-tier=full`
  (including the 4-shard full `e2e` suite), so every landed tree is fully tested
  after landing.
- `desktop-smoke` packages the Mac app and is the slowest job; on a
  `preflight/*` push it runs only when `HEAD` carries a `Desktop-Smoke: run`
  trailer. `main` runs it whenever desktop paths changed.
- `scripts/ops/preflight.mjs` runs `scripts/ops/preflight-fast-gate.mjs` on
  the exact committed `HEAD` tree before pushing `refs/heads/preflight/<lane>`
  (any test files extracted from the branch's previous red preflight CI run
  via `--last-failed`, Vitest and `node --test` files, then the secret scan,
  revert guard, CI's cheap checks, `pnpm lint`, the CI self-tests (the
  `selfTests` list in `scripts/prepush.mjs`) that are changed, whose script is
  changed or that name a changed file outside `apps/` and `packages/`,
  touched-package `typecheck`, and `pnpm test:changed`), and refuses to push if
  any fail. Web e2e runs only on Linux CI: a failed spec from the previous run
  is not rerun on the gate host; preflight prints
  `node scripts/ops/render-visual-baselines.mjs --spec <spec>`, which runs that
  one spec on a GitHub Linux runner and applies its rendered baselines. Every stage runs even after an earlier one fails
  (no stage reads another's output), so one pre-flight reports every failing
  stage instead of one per run; only a dirty worktree stops before the first
  stage. At the end it prints a summary with each failing stage's output tail
  and the exact command to rerun just that stage, and exits `1` when the
  failures are ordinary or `2` when a stage could not run (spawn error, missing
  interpreter, or the 30-minute per-stage timeout, which kills the stage and
  continues). Every test file named by a failing rerun step or by the
  `test:changed` JSON report is written back to the last-failed cache. The
  secret scan runs first, after the trailer stamping has fixed the
  SHAs: `scripts/ops/secret-scan.mjs` runs gitleaks, redacted, over the diffs
  and commit messages since `origin/main`, in a bare copy of the repository so
  local git configuration cannot hide text. It honours only committed
  `.gitleaksignore` entries that name a commit, and is red when gitleaks is
  missing (install with `node scripts/ops/install-gitleaks.mjs` for pinned
  SHA-256 verification, shared with CI, or `brew install gitleaks`), logs an
  error or has no merge-base. It runs where the gate runs, so that machine
  needs gitleaks; the `ci` run does not repeat the scan. The revert guard
  (`scripts/ops/revert-guard.mjs`) checks every path changed against
  `merge-base(origin/main, HEAD)` and refuses heads whose resulting file blob
  or absence matches a pre-change state from the last 50 first-parent
  `origin/main` commits unless declared by `git revert <sha>`
  (`This reverts commit <sha>`) or a `Revert-landed: <path> - <reason>` commit
  trailer (non-hollow multi-word reason, no wildcards); missing `origin/main`
  or unreadable history exits `2`. The cheap checks and
  their conditions are read from `.github/workflows/ci.yml` at that `HEAD`,
  with `pnpm prepush --ci` expanded to its own plan: a node script named
  `*-gate` or `*-ledger`, or run with `--check`, is run unless CI marks the step
  `continue-on-error` or the fast gate names why it skips it. This reading is
  best-effort and the `ci` run has the final word: it matches the text of each
  step, so some ways of writing a step are misread or missed without any
  message, and a local pass does not promise a green run. A step, command or
  condition it does notice it cannot classify, no merge-base with `origin/main`,
  or a check that cannot run is red. Inline shell is not reproduced. The fast
  gate also runs `regression-inversion-gate.mjs --mode static` on the commits
  since `origin/main`: a `fix` commit that changes product runtime files and
  adds or changes no counted test file (`*.test.ts`, `*.test.tsx` or
  `*.test.mts` under `apps/`, `packages/` or `integration/`, or
  `scripts/*.test.mjs`; a Playwright `*.spec.ts` or a deletion does not count)
  is red, no test is run, and CI still checks that the tests fail on the
  parent. `scripts/plan-gate.mjs` also runs in the cheap-checks step and
  `check-core`, refusing Tier 1 commits without a boundary list, a
  `"this change"` proving test file, or an added/modified runnable proving test
  (`docs/ops/plan-gate.md`), while
  `scripts/regression-inversion-gate.mjs` proves those tests fail against the
  parent product source. On a machine that refuses multi-file test runs
  (no `CI`, `CAIRN_MINI_TEST` or `CAIRN_LOCAL_HEAVY`), `pnpm test:changed`
  runs a single related file as it is. With two or more it runs, each in its
  own Vitest run, the related tests whose verdict depends on the tree alone:
  the source-scanning audits and contract tests it selects by path, plus
  `apps/server/test/schema.test.ts` (owner decision, ian 2026-12-03: run the
  source-scanning tests locally before the push, one file at a time). It is
  red when any of them fails or the run passes its 10-minute budget, and it
  lists the other related files and leaves them to the `ci` run. The
  last-failed rerun runs one file per Vitest run there as well. Setting
  `CAIRN_PREFLIGHT_GATE_WRAPPER`
  (whitespace-split command prefix) combines that plan into a single
  `<wrapper...> sh -c "..."` call so hosts can offload the gate to a dedicated
  test runner without hardcoding host-specific paths in the repository. That
  script runs every stage, streams output through `tee`, prints the same
  summary with output tails and rerun commands, and exits `1`/`2`; it does not
  stop at the first failure as an `&&` chain would. Exit `255` is reserved for
  the wrapper itself (ssh's transport code): it means the wrapper lost its test
  host and the gate judged nothing. `preflight.mjs` then runs the same fast
  gate on the local machine without the wrapper (one test file at a time) and
  continues on its verdict, so no lane depends on reaching one test host;
  GitHub CI runs everything the local gate skips.
- Preflight counts judged rounds per lane and task branch until one of the
  branch's heads lands: a red fast gate and a pushed `ci` run each count once
  per `HEAD`, an unchanged rerun does not. The third round
  stops before the gate with a message to report to whoever dispatched the
  lane; it runs only with `--reason "<why>"`, which is stamped into the head as
  a `Preflight-Reason:` trailer.
- `scripts/ops/preflight.mjs` waits for the run by reading its status once every 30s (`pollRunToCompletion`); `gh run watch` is not used because every refresh also fetches annotations for each check run, about 11 REST calls per tick on this workflow, which with a few watchers exhausted the owner's 5000/h quota. Agents that wait on a run by hand poll `gh run view <id> --json status,conclusion` instead.
- `scripts/ops/preflight.mjs` admits at most three active (`queued` or
  `in_progress`) preflight `ci` runs (`preflight-light` peak `<= 12` runners)
  and serializes local pushes on each machine
  in strict FIFO order through `withPreflightAdmission` (`PREFLIGHT_PUSH_POOL`,
  `preflight-queue` in `scripts/heavy-slots.mjs`). Only the head-of-line
  waiter polls GitHub every 20s with one cached list call (`gh api --cache 20s`), and it holds the local admission lock across
  the `git push` and initial workflow-run appearance check (`readRun`, polling
  every 5s for up to 5 minutes for a new `.github/workflows/ci.yml` run ID
  beyond pre-push runs on the same SHA even if local `HEAD` moves after the
  push, then printing the elapsed wait) so queued waiters cannot stampede past
  the three-run cap; local CPU saturation and `CAIRN_HEAVY_GATE_BYPASS` never block
  or skip this admission lock.
  `CAIRN_PREFLIGHT_CONCURRENCY_BYPASS=1` skips both the FIFO lock and the
  remote capacity wait (never the fast gate). If the GitHub run-count API is
  unreadable the script proceeds after the fast gate because capacity is an
  efficiency gate, while the safety evidence remains the required checks on the
  exact SHA.
- Still-active `ci` runs on this lane's own ref that test another SHA are being
  replaced: they do not count against that cap, and once the new head is pushed
  they are cancelled. Nothing is cancelled when the wait or the push fails.
  Other lanes' refs, completed runs and a run on the same SHA are left alone.
  A failed lookup or cancel never blocks the push.
- `scripts/ops/push-queue.mjs` refuses to land a head with no green
  pre-flight evidence; local `pnpm prepush` / `pnpm test:changed` stay
  recommended but are no longer the gate. It fast-forwards `main` to `HEAD`
  itself, so it is the single landing path.

## Gate predicate

`push-queue.mjs` admits `HEAD` with `conclusion: success` or `skipped` for
`check`, `pack-smoke` and `e2e-gate` in one of three states:

1. **`exact-green`**: exact `HEAD` SHA holds the three required green checks.
2. **`rebase-only-green`**: a tested SHA `S` (the head before `push-queue.mjs`
   rebased it, or the `preflight/<lane>` tip) holds the three required green
   checks, and `isCleanRebaseOf({ cwd, baseRef: 'origin/main', testedSha: S, headSha: HEAD })`
   holds (`testedBase = merge-base(origin/main, S)` is an ancestor of
   `headBase = merge-base(origin/main, HEAD)`, zero merge commits exist in either
   range, the commit ranges are non-empty, and every commit matches in order on
   `git patch-id --verbatim`, subject, author name and author email).
   `push-queue.mjs` posts `success` statuses for the three contexts on `HEAD`
   naming `S` and lands it without re-running `preflight`.
3. **`unverified`**: neither holds (including any conflict resolution, subject
   edit, added/dropped commit, backward rebase, merge commit, red `S`, or
   unreachable GitHub API -> fail closed); `push-queue` refuses (or runs
   `preflight` under `--wait`).

## States and failure behaviour

- **No pre-flight run for `S`**: push refused with the `preflight.mjs`
  command to run. Nothing lands. With `--wait`, `push-queue.mjs` pushes the
  pre-flight ref itself, and again each time `HEAD` becomes another SHA, even
  with the same tree.
- **Run still in progress**: without `--wait`, the same refusal.
- **Run red**: the failed jobs are the ones to fix. The lane fixes, re-pushes
  its preflight ref and waits again.
- **Green on `S`**: `S` lands on `main`, as described in
  `docs/design/tested-sha-landing.md`.
- **`gh` API unreachable**: the check-runs lookup fails and the push is
  refused with the API error; retry once connectivity is back. Failing closed
  is deliberate: the gate exists to prove the head was tested.
- **Repeated pushes to one preflight ref**: `--force-with-lease` moves the
  ref; classification still diffs against `origin/main`, so each run covers
  the full candidate diff rather than the delta since the last preflight
  push.
- **Docs-only heads**: classify reports `has-code=false`, the heavy jobs skip
  and the three contexts go green in about a minute.

## What it costs

Local verification stays available for fast iteration, but a lane that trusts
the runners skips ~10–20 minutes of host load per push. GitHub minutes are
free for this public repo; the marginal cost is one extra `ci` run per lane
attempt, plus one full run on `main` after landing.

See `docs/design/tested-sha-landing.md` for the landing and `main-guard`
mechanics this gate sits in front of.
