# Cairn Development Rules

- **UI (`apps/web/src`)**: read `apps/web/DESIGN.md` and run `node scripts/design-rules-for.mjs <paths>` before editing (`/design.html` is the living style guide); check `CONTEXT.md` for copy register.
- **Features**: benchmark [OpenBot](https://github.com/nightly-labs/openbot) (`docs/research/openbot-feature-audit-2026-12-02.md`) before Tier-1 design changes; currently under **scope freeze** (land only bug fixes and deletions until Phase 3 of `docs/design/self-use-convergence.md` passes).

## Safety & Landing

- Never force push, use `--no-verify`, bypass `core.hooksPath`, run `git reset --hard`, `git clean`, `git stash`, or `git checkout .`, kill another lane's processes, or commit verification evidence or secrets. Stage explicit paths only.
- Commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>` from a worktree (`docs/ops/worktrees-and-ports.md`). Skip postinstall scripts unless authorized.
- Ship on `main` (`green-main` ruleset): rebase onto `origin/main`, run `node scripts/ops/preflight.mjs --wait`, land via `node scripts/ops/push-queue.mjs --wait` (`docs/design/tested-sha-landing.md`), watch CI, and verify production read-only via `node scripts/ops/agent-passage.mjs health --target prod --expect-sha <sha> --wait-deploy` (`docs/ops/production-checks.md`). Edits to `scripts/ops/{push-queue,main-guard,rebase-equivalence}.mjs` or `.github/workflows/{ci,main-guard}.yml` must pass `scripts/ops/merge-queue-invariants.test.mjs`.

## Judgment

- Judge design from any Cairn user's seat (keep owner preferences out).
- Read before editing; check all consumers before renaming/deleting; fix the whole bug class across touched paths; product-fix regression tests must fail on parent source.
- Run one test file locally (`CAIRN_LOCAL_HEAVY=1` for full suites; never run lane tests on the owner's Mac mini) and run `pnpm exec biome check <paths>` before committing.
- Follow `docs/ops/plan-gate.md` for Tier-1 changes; ask the owner if real model access is missing for LLM-facing verification.
- Reply to the owner in Chinese via concrete scenarios.
