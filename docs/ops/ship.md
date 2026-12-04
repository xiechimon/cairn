# Ship a lane

This is the landing procedure for maintainers and agents. Read it before landing, resolving a landing conflict, cleaning up a lane, or verifying a landed SHA in production.

Work lands on `main` via `node scripts/ops/push-queue.mjs`, enforced by GitHub's `green-main` ruleset (`check`, `pack-smoke`, `e2e-gate`). `push-queue.mjs` fast-forwards `main` to `HEAD` itself (exact-SHA green or a clean rebase marked green by reuse on its new SHA); there are no PRs. `main-guard` (`scripts/ops/main-guard.mjs`) reruns a red `main` run's failed jobs once, then reverts new failures naming the `Lane: <machine id>/<worktree>` trailer. The Mac app is published by the `desktop-release` workflow, a level-triggered poller (`docs/design/tested-sha-landing.md`).

1. Branch from `origin/main` in a worktree (never commit in the primary checkout).
2. Commit cleanly (`<scope>(<ticket>): <subject>`, with `Closes #N` / `Part of #N`).
3. Rebase onto `origin/main` (`git fetch --quiet --unshallow origin main` first if shallow).
4. Verify on GitHub runners: `node scripts/ops/preflight.mjs --wait` (`docs/design/preflight-ci-verification.md`). Add `Desktop-Smoke: run` trailer only for tray/updater/packaging changes. Web e2e runs on Linux CI (`node scripts/ops/render-visual-baselines.mjs --spec <spec>`). Walk user-facing changes on a `verify-cairn` live stack first and attach evidence.
5. Push without force via `node scripts/ops/push-queue.mjs --wait` (for whatever tool made the commits (Amp, Claude Code, a Cairn task, shell); never `git push origin HEAD:main`).
6. On rebase conflict, resolve it so both sides' intent survives, rerun step 4, and push without asking — a conflict is the only reason to re-run pre-flight.
7. Before pushing, judge the latest completed `ci` run on `origin/main`; after landing, watch CI on your commit (`main-guard` reverts new reds; report inherited ones).
8. Verify the landed SHA before reporting done (`done = verified in production`). Production is read-only: confirm `cairn-server` on the `tw-dev` host deployed it (`git merge-base --is-ancestor <landed-sha> <deployed-sha>` or `node scripts/ops/agent-passage.mjs health --target prod --expect-sha <landed-sha> --wait-deploy`, whose exit code is the verdict) and read via `node scripts/ops/agent-passage.mjs api --target prod GET <path>` (never read tokens; `docs/ops/production-checks.md`). Walk touched journeys on CI: `gh workflow run verify-journey.yml -f sha=<landed-sha> -f page=<route> [-f script=<journey module>]`, and keep the verification evidence.
9. Delete remote branches you pushed, then remove your worktree and local branch.
10. Changes to `scripts/ops/{push-queue,main-guard,rebase-equivalence}.mjs` or `.github/workflows/{ci,main-guard}.yml` must pass `scripts/ops/merge-queue-invariants.test.mjs`.
