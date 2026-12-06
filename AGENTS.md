# Cairn Development Rules

## Read before editing

- UI (`apps/web/src`): read `apps/web/DESIGN.md`, then run `node scripts/design-rules-for.mjs <paths>`; check `CONTEXT.md` for copy register.
- Server data shape: read `docs/architecture/data.md` before schema, migration, backup or memory changes.
- Runner/runtime behavior: read `docs/architecture/machines.md` and `docs/architecture/runtimes.md` before machine, daemon or execution changes.
- Task/channel behavior: read `docs/architecture/tasks.md` or `docs/architecture/channels.md` before changing the matching flow.
- OAR migration work: follow `docs/architecture/oar-vnext.md`; do not create a parallel orchestration path.

## Safety and landing

- Never force push, use `--no-verify`, bypass hooks, run `git reset --hard`, `git clean`, `git stash`, or `git checkout .`, kill another lane's processes, or commit verification evidence or secrets. Stage explicit paths only.
- Commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>` from an isolated worktree. Skip postinstall scripts unless authorized.
- Ship on `main` through the tested-SHA path in `docs/ops/landing.md`: rebase onto `origin/main`, run `node scripts/ops/preflight.mjs --wait`, land with `node scripts/ops/push-queue.mjs --wait`, watch CI, then verify production read-only with `node scripts/ops/agent-passage.mjs health --target prod --expect-sha <sha> --wait-deploy` (`docs/ops/production-checks.md`).
- Edits to `scripts/ops/{push-queue,main-guard,rebase-equivalence}.mjs` or `.github/workflows/{ci,main-guard}.yml` must pass `node --test scripts/ops/merge-queue-invariants.test.mjs`.

## Judgment

- Judge design from any Cairn user's seat; keep owner preferences out.
- Read before editing; check all consumers before renaming or deleting; fix the whole bug class across touched paths; regression tests must fail on the parent source.
- Run one focused test file locally (`CAIRN_LOCAL_HEAVY=1` for full suites) and `pnpm exec biome check <paths>` before committing.
- Ask the owner when real model access is required but missing.
- Reply to the owner in Chinese through concrete before/after scenarios.
