# Multi-machine dispatch — plan, 2026-11-29

Dogfood goal: the owner talks to the Coordinator from the MacBook, tasks run on whichever of his computers has room, a task can name a computer or a platform, and a started task can be moved to another computer.

Baseline on `origin/main` (`28b28adc7`): a team default Runner exists, load overflow exists (`machineStrain` + `poolResolution`), a spoken pin and a platform requirement exist. Missing: a started task cannot move between computers (`runnerOverrideFor` refuses once a session exists), and calm backups are ranked only by running-step count, not by their reported load.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Rank calm backup Runners by reported load (lower CPU utilization, then lower memory pressure, then fewer running steps) instead of running steps alone; the default Runner still wins while calm and all-under-load still stays on the default | Changing the strain thresholds, the offline grace, or the "all Runners under load" rule | `apps/server/src/services/machine-routing.ts` | `apps/server/test/machine-load-placement.test.ts` |
| 2 | Move a started task to another computer: `POST /api/todos/:id/runner` accepts a started task, records the target on the task, stops the running step keeping its changes, and continues the build on the target with a fresh session; an explicit task pick outranks prior-session affinity | A live process migration, snapshotting, a new UI control, platform changes mid-task | `apps/server/src/services/task-move.ts`, `apps/server/src/services/runner-offline.ts`, `apps/server/src/services/machine-claim.ts`, `apps/server/src/services/machine-routing.ts`, `apps/server/src/routes-todos.ts` | `apps/server/test/machine-move.test.ts` |
| 3 | The Coordinator can move a started task when the owner says so in words: a `move_task` tool that takes a task and a computer and reports the result | Any composer control, any automatic move the owner did not ask for | `packages/shared/src/protocol/chief-tools.ts`, `apps/server/src/services/chief-tools.ts` | `apps/server/test/chief-move-task.test.ts` |

## User scenario

A user starts a task from the MacBook by telling the Coordinator "move this task to the Mac mini" or "run it on whichever machine is free". With two computers online, an ordinary task starts on the default computer; when that computer reports CPU ≥ 90% and another online computer is calm, the next task starts on the calm one and the task row records why. A task that needs macOS (for example a desktop-app build) goes to a Mac and waits for one instead of running on Linux. A started task can be moved: the running step stops, keeps its changes, pushes its branch, and the next step starts on the target computer with a fresh session that reads the same branch and plan. Nothing is lost and nothing asks the user to re-create the task.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The target computer is offline | The move is refused with a plain message naming the computer; the task keeps running where it is | `apps/server/test/machine-move.test.ts` | this change |
| Two calm backups, one busier but with fewer running tasks | The calmer backup claims the task | `apps/server/test/machine-load-placement.test.ts` | this change |
| The move happens mid-turn | The running step is stopped without discarding changes; the branch is pushed; a new step starts on the target | `apps/server/test/machine-move.test.ts` | this change |
| Uncommitted changes in the running workspace | They are committed and pushed by the stop wrap-up before the step ends | `apps/server/test/machine-move.test.ts` | this change |
| The task is only queued (no session yet) | The pick is recorded and the pending step is claimed by the target; no stop is requested | `apps/server/test/machine-move.test.ts` | this change |
| The target cannot run the task's runtime or platform | The move is refused before the running step is touched | `apps/server/test/machine-move.test.ts` | this change |
| A local-path project | The move is refused because the code exists only on one computer | `apps/server/test/machine-move.test.ts` | this change |
| The task is done or closed | The move is refused; nothing is restarted | `apps/server/test/machine-move.test.ts` | this change |
| The owner repeats the move | The last named computer wins; only one continuation is queued | `apps/server/test/machine-move.test.ts` | this change |
| The move target cannot resume the old session | The target starts a fresh session from the task text, confirmed plan and work branch | `apps/server/test/machine-move.test.ts` | this change |
| The Coordinator is asked to move a task | It calls `move_task` and reports the target; an offline target is reported instead of silently kept | `apps/server/test/chief-move-task.test.ts` | this change |
| A macOS task with no Mac online | It waits and says macOS is missing; no Linux computer takes it | `apps/server/test/machine-load-placement.test.ts` | later: existing `machine-pool-claim.test.ts` platform tests |
