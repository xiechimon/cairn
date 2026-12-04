# Cairn Development Rules

- **UI (`apps/web/src`)**: read `apps/web/DESIGN.md`, invoke `design-cairn`, and run `node scripts/design-rules-for.mjs <paths>` before reading or editing (`/design.html` is the living style guide).
- **Features & behavior**: benchmark [OpenBot](https://github.com/nightly-labs/openbot) ([architecture](https://github.com/nightly-labs/openbot/blob/main/docs/ARCHITECTURE.md) and source) before designing or changing user-facing features, starting from `docs/research/openbot-feature-audit-2026-12-02.md`; keep `apps/web/DESIGN.md` for visual craft.

## Safety

- Public repo: never commit secrets, personal info, or quota details. Rotate leaked secrets first, then purge history (`scripts/ops/secret-scan.mjs`, false positives in `.gitleaksignore`).
- Never force push, use `--no-verify`, bypass `core.hooksPath`, run `git reset --hard`, `git clean`, `git stash`, or `git checkout .`, or overwrite others' work. Stage explicit paths only.
- Commit identity (`docs/ops/agent-bot-identity.md`): `xiechimon <157263579+xiechimon@users.noreply.github.com>`. Skip postinstall scripts unless authorized.
- Seams (`biome.json`): keep GitOps, MCP, and LLM providers behind `apps/daemon/src/backend/` (except `apps/server/src/coordinator/runtime/` and `apps/server/src/services/mcp-servers.ts`).
- Worktrees, ports, and slots: `docs/ops/worktrees-and-ports.md`. Never kill another lane's processes.
- No change may edit what judges it (`eval/**` reads from merge-base).

## Ship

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

## How to work

- **Scope freeze** (owner, 2026-12-04, until Phase 3 of `docs/design/self-use-convergence.md` meets its exit bar): land only bug fixes and deletions; new features, tools, settings and pages wait.
- **Design**: judge from any Cairn user's seat; keep owner preferences out of the product. Register new `CAIRN_*` env vars, settings keys, and runner fields in `scripts/product-surface-registry.json`; helper text and permanently disabled controls only ratchet down.
- **Code & tests**: read before editing; check consumers before renaming/deleting; no code comments except public APIs or non-obvious external behavior; top-level imports; no unexplained `any`; inline single-use 1-line helpers; use established SDKs. Run one test file locally (`CAIRN_LOCAL_HEAVY=1` for full suites; never run lane tests on the owner's Mac mini). Fix the whole bug class across touched paths; product-fix regression tests must fail on the parent source. Never add all-mock closed-loop tests, HTML copy-scraping unit tests, tautological assertions, or new scripted `eval/tasks/runtime/` replays (`scripts/test-integrity-gate.mjs`). Never treat mock/stub SSE end-to-end runs as live verification for LLM-facing features: Tier-1 changes touching `apps/server/src/coordinator/**`, `apps/daemon/src/backend/**`, provider/chief/cache/compaction paths must be verified against a real model with `Real-Model-Verify: <provider>/<model> | <evidence>` (`scripts/plan-gate.mjs`), or stop and ask the owner if real model access is missing.
- **Plans & docs**: Plan gate (`docs/ops/plan-gate.md`, enforced by `scripts/plan-gate.mjs`): follow documented tiers, boundaries, and proving tests; user-facing plans open with a newcomer scenario table. Retiring a mechanism updates or deletes living docs (`docs/README.md`) and adds `scripts/doc-retired-terms/<id>.json`. Never commit verification evidence.
- **Communication**: repo content is English (`t()`, fixtures, agent prompts, `README.zh.md` may be Chinese); reply to the owner in Chinese via concrete scenarios.

## Where to look

- Vocabulary & living docs: `CONTEXT.md`, `docs/README.md`, `docs/research/openbot-feature-audit-2026-12-02.md`
- Feature map & verify: `.claude/skills/verify-cairn/feature-map.json` (`node scripts/generate-feature-map.mjs`), `.claude/skills/verify-cairn/SKILL.md`
- Dispatch & retro: `docs/agent-dispatch-prompts.md`, `.claude/skills/retro-cairn/SKILL.md`
- Tests, telemetry & daemons: `docs/spec/19-test-layering-and-blast-radius.md`, `docs/ops/langfuse.md`, `node scripts/owned-process.mjs`
