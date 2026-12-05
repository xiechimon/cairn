# Route scheduled wakes, thread restarts, failed restarts & confirmed splits via hc — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Route `scheduler` todo wakes, `messageThreadAsUser` restarts after finished/stopped terminals, `restartFailedBuild`, and confirmed plan/split execution (`applyBuildStepAction` `confirm`) through `hc` when `CAIRN_HC_DISPATCH=1` | Touching `apps/web`, rewriting Coordinator prompts, or retiring legacy `apps/daemon` (`later: hc-phase4-retire-daemon`) | `apps/server/src/index.ts`, `apps/server/src/services/hc-task-dispatch.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/scheduler.ts`, `apps/server/src/services/build-restart.ts`, `apps/server/src/services/build-step-action.ts` | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` |
| 2 | Retire legacy `apps/daemon` runner once `hc` dispatch becomes default | Remaining server `startBuilds` callers (covered by row 1) | `apps/daemon/src/runner.ts` | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` |

## User scenario

When `CAIRN_HC_DISPATCH=1` is active on `cairn-server`, every server-driven task wake — scheduled routines firing on a todo, user or coordinator follow-ups sent to a finished or stopped task, restarting a failed build (with optional model override), and confirming a plan or split parent task — routes directly into persistent `hc` terminals (steering live idle terminals with `sendInput` and spawning fresh `hc` terminals cleanly when none is live), while never auto-restarting a live `hc` terminal that is `blocked` waiting for user input and leaving legacy `startBuilds` untouched when the flag is unset.

## Design

- Extend `startHcThreadBuild` with `schedule` claiming (`claimScheduleWake`) and `'schedule'` / `'retry'` trigger origins, plus `isHcTerminalGoneError` and `dispatchSplitChildrenViaHc`.
- Keep synchronous `applyBuildConfirm` and `dispatchSplitChildren` intact for existing synchronous callers; handle async `hc` confirm and split child dispatch at the `applyBuildStepAction` boundary and async `restartFailedBuild` when `CAIRN_HC_DISPATCH=1`.
- Plumb `hcService: hcServiceOf(ctx)` into `createScheduler` in `apps/server/src/index.ts` and route `targetIsBusy` / `fireSchedule` through `hc` bindings when enabled.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Due schedule fires on cold `todo` vs live idle `hc` binding vs `working` `hc` binding | Cold todo spawns an `hc` terminal (`triggerSource: 'schedule'`), live idle receives `sendInput`, and `working` defers without spawning or interrupting | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` | this change |
| Legacy fallback when `CAIRN_HC_DISPATCH` is unset | Scheduled wake still enqueues a legacy `step` row | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` | this change |
| Follow-up message after `hc` terminal finishes vs while `blocked` | Finished terminal spawns a fresh `hc` terminal (`delivered: 'restart'`, idempotent on `clientMessageId`); `blocked` returns `409` without spawning | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` | this change |
| Failed build restart (`restart`) & plan/split confirmation (`confirm`) when `CAIRN_HC_DISPATCH=1` | Restart spawns fresh `hc` terminal with merged `routeOverride.model` and zero `step` rows; confirming a split parent moves it to `building` and dispatches all `todo` children via `hc` | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` | this change |
| Retire legacy `apps/daemon` | Legacy runner deleted in Phase 4 | `apps/server/test/hc-scheduler-restart-and-followup.test.ts` | later: hc-phase4-retire-daemon |
