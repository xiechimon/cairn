# Cairn Development Rules


## Safety

- Public repo: never commit secrets, personal info, or quota details. Rotate leaked secrets first, then purge history (`scripts/ops/secret-scan.mjs`, false positives in `.gitleaksignore`).
- Never force push, use `--no-verify`, bypass `core.hooksPath`, run `git reset --hard`, `git clean`, `git stash`, or `git checkout .`, or overwrite others' work. Stage explicit paths only.
- Commit identity (`docs/ops/agent-bot-identity.md`): `xiechimon <157263579+xiechimon@users.noreply.github.com>`. Skip postinstall scripts unless authorized.
- Worktrees, ports, and slots: `docs/ops/worktrees-and-ports.md`. Never kill another lane's processes.
- No change may edit what judges it (`eval/**` reads from merge-base).

## Ship

- Start from `origin/main` in a worktree; never commit in the primary checkout. Land with `node scripts/ops/preflight.mjs --wait` followed by `node scripts/ops/push-queue.mjs --wait`; never `git push origin HEAD:main`.
- Before landing, resolving a landing conflict, lane cleanup, or production verification, read `docs/ops/ship.md` and follow it exactly.

## How to work

- **Scope freeze** (owner, 2026-12-04, until Phase 3 of `docs/design/self-use-convergence.md` meets its exit bar): land only bug fixes and deletions; new features, tools, settings and pages wait.
- **Design**: judge from any Cairn user's seat. Register new `CAIRN_*` env vars, settings keys, and runner fields in `scripts/product-surface-registry.json`; UI debt only ratchets down.
- **Code & tests**: read before editing; fix the whole bug class, with a regression test that fails on the parent source. Run focused tests locally; never run lane suites on the owner's Mac mini. Comment, test-integrity, and Tier-1 real-model rules are enforced by `scripts/comment-discipline-gate.mjs`, `scripts/test-integrity-gate.mjs`, and `scripts/plan-gate.mjs`.
- **Plans & docs**: `scripts/plan-gate.mjs` governs plan shape and proof. Retiring a mechanism updates living docs (`docs/README.md`) and `scripts/doc-retired-terms/<id>.json`. Keep verification evidence out of git.
- **Communication**: repo content is English; reply to the owner in Chinese via concrete scenarios.
