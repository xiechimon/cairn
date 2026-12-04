# Worker routing follows the default Runner unless the task explicitly names one — plan, 2026-12-04

Prior art: skipped because this is a user-reported routing bug/behavior correction in Cairn's existing multi-runner model. The standing OpenBot audit (`docs/research/openbot-feature-audit-2026-12-02.md`) says OpenBot does not have Cairn's distributed multi-runner routing model to copy here.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Worker steps route to the team default Runner; when it is offline or busy, they wait for that Runner instead of overflowing to another online Runner | Coordinator control-plane turns, model/provider fallback, and hard task constraints such as local workspace or OS requirements | `apps/server/src/services/machine-routing.ts` | `apps/server/test/machine-load-placement.test.ts` |
| 2 | An explicit per-task machine override still pins the task to that machine | Changing how users create or clear overrides | `apps/server/src/services/machine-routing.ts` | `apps/server/test/machine-pool-claim.test.ts` |
| 3 | A continuation step stays pinned to its live session machine because the session state is machine-local; if that machine is offline the step waits rather than silently losing the session | Migrating existing sessions across machines or changing resume semantics | `apps/server/src/services/machine-routing.ts` | `apps/server/test/machine-pool-claim.test.ts` |
| 4 | The board says the task is waiting for the default Runner instead of claiming it is actively working | Machine-specific board copy or a new waiting design | `apps/server/src/services/step-queue.ts`, `apps/web/src/board/thread-copy.ts` | `apps/server/test/machine-load-placement.test.ts`, `apps/web/test/thread-copy.test.ts` |

## User scenario

A user sets their Mac mini as the default Runner and starts two tasks while a laptop is also online. Before this fix Cairn could move a task to the laptop because the mini was busy or briefly offline, so work happened somewhere the user did not choose. After this fix an ordinary task is claimable only by the mini. If the mini is offline the task remains pending and the existing queue projection names the mini, which the board renders as “Waiting for the default Runner”; when it reconnects, that runner claims the waiting step. If the user explicitly moves a task to the laptop, the laptop remains allowed. Hard constraints still win: a local-folder task stays on the machine that owns the folder, and a live session continuation does not jump away from the machine that owns that session.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Default Runner offline, another Runner online | Task waits for the default; no routed-offline failover is recorded | `apps/server/test/machine-load-placement.test.ts` | this change |
| Default Runner under load, another Runner calm | Default remains the only claimable target; no busy overflow | `apps/server/test/machine-load-placement.test.ts` | this change |
| Routing rule names a non-default Runner | Default still wins for ordinary tasks | `apps/server/test/machine-load-placement.test.ts` | this change |
| Task explicitly moved to another Runner | That Runner is the only target | `apps/server/test/machine-pool-claim.test.ts` | this change |
| Continuing session lives on a non-default Runner | Continuation waits for/uses the session machine rather than losing its session | `apps/server/test/machine-pool-claim.test.ts` | this change |
| Default Runner online but lacks a hard capability the step needs (GitHub push login, Claude Code, OS) | The step is not held for it; another online Runner that has the capability claims it | `apps/server/test/github-push-capability.test.ts` | this change |
| Board while the default Runner is offline | The task reads "Waiting for the default Runner", judged against the default Runner, not a routing-rule machine | `apps/server/test/machine-load-placement.test.ts` | this change |
| Local-folder or local-merge task | Home machine constraint still wins | `apps/server/test/machine-pool-claim.test.ts` | this change |
| No default Runner configured | Existing fallback discovery behavior is unchanged | `apps/server/test/machine-pool-claim.test.ts` | this change |
