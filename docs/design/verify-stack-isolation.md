# Verify stack isolation — plan, 2026-11-29

Two lanes' live verify stacks must never touch each other. On 2026-11-29 the
`quota-wait-fallback` lane drove a stack on the fixed default port 8791 and wrote
a test key, providers, projects and session rules into `instant-first-reply`'s
stack. Fixed defaults and port pins are the cause: a script that cannot find its
own record silently reaches for another lane's server.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `launch.mjs` allocates a free server and web port for the worktree, records `stackId`, `worktree`, ports and run dir in `<worktree>/.claude/verify-run/ports.json`, and exports `CAIRN_VERIFY_STACK_ID` to the stack processes | Choosing ports by slot, `VERIFY_PORT` / `VERIFY_WEB_PORT` overrides, product runtime behaviour | `.claude/skills/verify-cairn/scripts/stack-record.mjs`, `.claude/skills/verify-cairn/scripts/launch.mjs`, `scripts/heavy-slots.mjs` | `scripts/verify-stack-isolation.test.mjs` |
| 2 | `doctor`, `cleanup`, `vp`, seed and drive scripts resolve ports only from the record of the worktree whose scripts they run from; a missing, foreign or replaced stack fails loudly | `drive-1259-mea-live` (host-bound remote stack) and historical changelog text | `.claude/skills/verify-cairn/scripts/*.mjs`, `.cursor/skills/verify-cairn/scripts/glass.mjs` | `scripts/verify-stack-isolation.test.mjs`, `.claude/skills/verify-cairn/scripts/vp-selftest.mjs` |
| 3 | Every living doc and registry usage string describes the per-worktree free-port record instead of 8791/5273 | Historical research, changelog and spec records | `.claude/skills/verify-cairn/RUNBOOK.md`, `.claude/skills/verify-cairn/features/*.md`, `.claude/skills/verify-cairn/vp-registry.json`, `docs/ops/worktrees-and-ports.md`, `docs/design/machine-wide-heavy-gate.md`, `docs/spec/06-open-source-and-divergence.md`, `docs/spec/19-test-layering-and-blast-radius.md`, `docs/spec/28-bootstrap-closed-loop-self-authored-self-merged.md` | `scripts/verify-stack-isolation.test.mjs` |

## User scenario

A developer or agent starts a live verify stack from a worktree. Two lanes do
this at the same time on one Mac. Each launch asks the operating system for two
free ports and writes them into its own worktree, so the second stack cannot
land on the first one's port even when both launch in the same second. Every
drive script reads the record next to itself and checks the live listener's
stack id before it sends a request; a script pointed at another worktree's stack
stops with the two worktree paths named instead of writing into that stack's
database. A forgotten stack still expires; its record disappears with it.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Two launches from two worktrees at the same time | two records with different ports; both doctor runs pass | `scripts/verify-stack-isolation.test.mjs` | this change |
| A drive script pointed at another worktree's record | exit 1 naming both worktrees; no request sent | `scripts/verify-stack-isolation.test.mjs` | this change |
| `VERIFY_PORT` / `VERIFY_WEB_PORT` pinned by hand | exit 1 explaining ports come from the launch record | `scripts/verify-stack-isolation.test.mjs` | this change |
| A stale record whose port was taken by another process | exit 1 naming the recorded stack id and the listener's id | `scripts/verify-stack-isolation.test.mjs` | this change |
| A record from before this change (no stack id) | exit 1 asking for `vp.mjs cleanup` then `vp.mjs launch` | `scripts/verify-stack-isolation.test.mjs` | this change |
| `vp.mjs cleanup` with no live stack | removes the run dir, no error | `.claude/skills/verify-cairn/scripts/vp-selftest.mjs` | this change |
