# Tested-SHA landing

Problem: pushes landed on `main` before CI finished, so red commits arrived first
and were diagnosed later. Prior art is in
`docs/research/2026-11-18-green-main-landing.md`; this describes the mechanism
as it runs today.

`xiechimon/cairn` lands without pull requests, so GitHub's native Merge Queue
does not apply. Each lane proves its head green on `preflight/<lane>`, and
`push-queue.mjs` fast-forwards `main` to it directly. A lane that fell behind
`main` rebases; when the rebase is clean and every patch is identical, the
preflight verdict carries over to the rebased SHA instead of a new run. The
safety net after landing is the full `ci` suite on `main` and `main-guard`.

## What GitHub enforces

The `green-main` ruleset covers `refs/heads/main`: required status checks
`check`, `pack-smoke` and `e2e-gate`, no deletion, no non-fast-forward push, no
bypass actor. The ruleset names no integration for those checks, so a commit
status with the same context satisfies it as a check run does. Both bind to a
SHA, so pushing a green commit is accepted and pushing an untested one is
rejected.

## Landing (`scripts/ops/push-queue.mjs`)

1. Fetch `origin/main`; stamp `Lane: <machine id>/<worktree>` on commits in
   `origin/main..HEAD` that have no `Amp-Thread-ID` or `Lane` trailer.
2. If `HEAD` is behind `origin/main`, `git rebase origin/main`. A conflict
   aborts the rebase, leaves `HEAD` and the tree as they were, and exits 1: the
   lane resolves, reruns `preflight.mjs --wait`, and runs `push-queue.mjs`
   again. A conflict is the only case that needs a new pre-flight run.
3. Run the English-only gate, then read the check runs on `HEAD`.
   - Green `check` + `pack-smoke` + `e2e-gate` on the exact SHA: land.
   - Otherwise find a green tested SHA (the pre-rebase head, the
     `preflight/<lane>` tip, or a green run on that branch) of which `HEAD` is a
     clean rebase with identical per-commit patch-ids, subjects and authors
     (`isCleanRebaseOf` in `scripts/ops/rebase-equivalence.mjs`). With one, run
     the secret scan, push `HEAD` to `refs/heads/land/<sha>` so GitHub knows the
     commit (`ci.yml` does not run on `land/*`), and post `success` statuses
     for the three contexts on it, each naming the tested SHA and linking its
     checks.
   - No evidence: refuse; with `--wait`, wait for pending checks or run
     `preflight.mjs --wait` and start over.
4. `git push origin HEAD:refs/heads/main`, then delete `land/<sha>`. A
   non-fast-forward refusal means another lane landed first: go back to step 1
   (at most 5 times, bounded by `PUSH_QUEUE_WAIT_MINUTES`, default 120).

Transient network errors, and a fetch that lost a race with another worktree
updating the shared `origin/main` ref, are retried. The ruleset can lag the
check-runs API and refuse a green push with `GH013 … required status check`;
the push is retried up to 8 times with exponential backoff (10s doubling,
capped at 120s), re-checking `main` before each retry. Any other push failure
stops with git's exit status.

Pushes use the lane's own GitHub credentials, so GitHub's `Closes #N` keywords
close issues on landing.

## After landing: `ci` on `main` and `main-guard`

`ci` on `main` runs `verification-tier=full` (3-shard `vitest-light`, 4-shard
full `e2e`, `pack-smoke`, `journeys`, and `desktop-smoke` when desktop paths
changed); in preflight, `verification-tier=preflight-light` downgrades
`e2e-tier=full` to dynamic 1–3 shard `e2e-affected` (keeping `pack-smoke` and
`journeys` active) and `desktop-smoke` runs only when `HEAD` carries
`Desktop-Smoke: run`. `desktop-release` publishes only from a green `main` SHA
whose packaged checks pass.

`.github/workflows/main-guard.yml` runs on every completed `ci` run on `main`
that failed (`concurrency: main-guard`, never cancelled), using
`scripts/ops/main-guard.mjs`:

| Situation | Behaviour |
|---|---|
| First attempt failed | Rerun the failed jobs once; flakes such as a desktop-smoke menu timeout clear here |
| Rerun still failed, every failed job also failed on the previous completed `main` run | Inherited: nothing reverted |
| A later `main` SHA already has a green run | Fixed: nothing reverted |
| Rerun still failed with a job the previous run passed | Revert every non-merge commit since that run in one commit on current `main` (`Lane: main-guard`), comment on each reverted commit naming its owner lane, preflight the revert and land it with `push-queue.mjs --wait` |
| The only new commits are `main-guard` reverts | Comment and stop; a person fixes it |
| The revert conflicts with current `main` | Comment on each commit with the conflicting files and stop |
| Current `main` already undoes the commits | Nothing to land |
| No earlier completed `main` run | The red SHA alone is the suspect |

The guard pushes with the `cairn-release` App token from the
`desktop-release` environment, which only `main` may use; its API calls use
the workflow token with `actions`, `statuses` and `contents` write.

## Desktop release

Each completed CI run on `main` wakes the level-triggered poller; the
fifteen-minute schedule and manual dispatch to `main` are backstops, not
a latency bound. The poller scans current `main` history newest first,
excluding ancestors of the highest-version published stable desktop
release. A candidate needs its own completed push-to-main CI attempt
with green `check`, `pack-smoke` and `e2e-gate`, and changed shipped
sources. Pending or red tip CI does not block an older eligible SHA.

The short `desktop-release-reserve` job group serializes selection and
allocation. The trusted workflow revision reserves the first version not
held by a tag or release in a new empty draft at the selected SHA. Drafts
occupy names but do not raise the version base. Prereleases are not
migration or publication baselines. A draft whose owner is still active
suppresses only an identical candidate; its owner is the recorded
workflow run and workflow revision. Finished owners and their drafts
do not prevent a new attempt at that SHA using a fresh version.

Versions are built in, never renamed. Distinct candidates package in
parallel. Signed ARM64 smoke, both journey modes and migration verify
the same run's update ZIP independently. Publication requires all
platform packages, those verifiers and the isolated `live-verify`
new-task journey, which archives its evidence. Before landing, the
`journeys` job in `ci` walks the same registered journeys in a browser
against the candidate tree's server (`packaged-journey.mjs --mode
browser`, gated by `e2e-gate`), so a web or server change that breaks a
journey is red in pre-flight instead of in every later release. Every
journey lists `browser` and takes every step in every mode:
`scripts/packaged-journey-gate.mjs` refuses a walk that branches on `mode`.
A change that reaches the desktop app (`apps/desktop/`, `scripts/smoke/`)
also runs the `desktop-smoke` job: it packages the arm64 app with a
throwaway certificate and runs the release's Mac smoke and post-install
checks, each on its own unpacked copy (`scripts/desktop-smoke.sh`, gated by
`e2e-gate`). The Mac smoke's update check installs the published release
over the bundle it launched, so every packaged post-install run passes
`--expect-commit <sha>` and stops when the app's server reports another
commit.

The `desktop-release` group serializes finalization. Admission checks
exact-SHA CI and main ancestry and requires a newer version and a strict
descendant of the highest stable release. If the baseline moved since
migration passed, the finalizer replays that check against the new
baseline. Migration does not get the release App credentials. The
trusted workflow revision alone writes through the App token: it reads
the reserved draft by ID, confirms the owner, SHA and tag and that it is
empty, uploads assets to that numeric ID, then rechecks main ancestry,
existing stable coverage, stable version/ancestry and migration baseline,
the free tag, the draft and, last, exact-SHA CI. A single PATCH flips it
public and latest; the flip, not a separate tag write, creates the tag.
First-party finalizers cannot interleave; external API changes after the
last read can still race the flip.

Nothing deletes a release or a tag. An interrupted build or publish
can leave an occupied draft; a fresh trigger reserves a new draft,
never reusing partial assets. Operators can delete abandoned drafts
manually if needed. Use a fresh dispatch rather than a job rerun.
When changing the poller, cancel unfinished runs at older workflow
revisions and do not rerun one: GitHub reruns its original definition.

## Runner release

Standalone Cairn Runner (`cairn-daemon`) bundles publish through a
lightweight rolling prerelease channel (`runner-artifacts`) driven by
`.github/workflows/runner-release.yml`, decoupled from the 12-hour Electron
`desktop-release` cadence:

- Wakes on completed `ci` runs on `main` and manual `workflow_dispatch`
  (optional `sha` input).
- `scripts/ops/runner-release-decide.mjs` verifies green `check` +
  `pack-smoke` + `e2e-gate` on `main`, fetches `runner-latest.json` from
  `runner-artifacts` (if present) and all published `desktop-v*` releases, and
  allocates strictly monotonic `0.1.(maxPatch + 1)`. On `workflow_run`, it
  skips building when the target SHA matches the current `runner-artifacts`
  SHA or touches no Runner paths.
- Builds and smoke-tests `linux-x64`, `darwin-arm64`, `darwin-x64`, and
  `win-x64` staged Runner bundles (no Electron, no DMG signing), writes
  `runner-latest.json` (`{ version, tag: "runner-artifacts", sha, publishedAt, files }`)
  via `apps/desktop/scripts/release-manifest.mjs --runner-only`, uploads
  archives before `runner-latest.json` to `runner-artifacts`, and prunes old
  `cairn-runner-*` assets inside `runner-artifacts` keeping the last 2 versions
  without ever touching `desktop-v*` releases or tags.
- Server (`release-watcher.ts`, 5-minute poll) and Daemon (`self-update.ts`)
  read `download/runner-artifacts/runner-latest.json` and fall back once to
  `latest/download/runner-latest.json` only on HTTP `404`.

## Tests

- `push-queue.test.mjs`: owner stamping, direct landing of a green head, reuse
  statuses on a rebased head naming the tested SHA, conflict refusal leaving
  `main` and the tree untouched, `--wait` running pre-flight, the secret scan
  before reuse, and the push retry on ruleset check lag.
- `rebase-equivalence.test.mjs`: which rebases count as clean and patch-equal,
  and the owner trailer.
- `main-guard.test.mjs`: rerun first, inherited and fixed failures, the
  baseline run, the guard never reverting itself, and the revert commit and
  conflict path on a real repository.
- `ci-tiers.test.mjs`, `merge-queue-invariants.test.mjs`: tiers per ref,
  desktop-smoke opt-in on preflight, and the invariants a scheduling change
  must keep.
- `workflow-concurrency.test.mjs`: per-SHA push groups that never cancel, and
  the `main-guard` trigger.
- `release-gate.test.mjs` and `release-plan.test.mjs`: exact-SHA CI and
  stable coverage, allocation around occupied names, same-SHA reservation
  deduplication, wake triggers, and the verification and finalization DAG.
- `desktop-release.test.mjs`: packaged inputs, stable ancestry and migration
  baseline, draft and asset identity, final guard ordering, and no tag or
  release deletion.
- `runner-release-decide.test.mjs`: Runner path filtering, monotonic semver
  allocation above `runner-artifacts` and `desktop-v*`, `--runner-only`
  manifest output, and `runner-release.yml` workflow invariants.
