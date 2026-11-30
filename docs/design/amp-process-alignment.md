# Cairn stops imposing process and second-guessing the Coordinator — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Delete the worker `SESSION_BRIEF` process (plan, edge-case list, tests first, thread_report) and the long-term maintainer/refactor guidance; keep only facts the agent cannot read for itself (work branch, base branch, attachment tool). | Repository rules stay in each repo's own `AGENTS.md`; rework brief and task text are unchanged. | `packages/shared/src/records/prompts.ts`, `apps/server/src/services/build-start.ts`, `apps/server/src/services/build-restart.ts`, `apps/server/src/services/transcript-origin-backfill.ts`, `apps/daemon/src/step-prompt.ts`, `apps/daemon/src/runner.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |
| 2 | Delete the server rewrite of the Coordinator's prose about merged, pushed, released or passing-tests outcomes, including the prompt sentence that describes it. | The Coordinator may still state recorded facts in its own words. | `packages/shared/src/records/terminal-claims.ts`, `apps/server/src/services/terminal-claims.ts`, `apps/server/src/services/chief.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/agent-turn-kernel.ts`, `apps/server/src/coordinator/server-api.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |
| 3 | Delete the forced "propose a check task" `ask_user` card after a correction; keeping the correction in memory stays. | No automatic follow-up work is proposed. | `apps/server/src/services/chief.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |
| 4 | Delete the dead plan confirm path and plan auto-approve: old plan tasks rework in the same session, and the project setting plus its pause endpoint leave the API. | Historical plan rows and the manual confirm/approve action for an already-waiting task stay readable. | `apps/server/src/services/plan-auto-confirm.ts`, `apps/server/src/services/build-step-action.ts`, `apps/server/src/services/build-restart.ts`, `apps/server/src/services/build-confirm.ts`, `apps/server/src/services/build-step-complete.ts`, `apps/server/src/services/owner.ts`, `apps/server/src/services/scheduler.ts`, `apps/server/src/services/builds.ts`, `apps/server/src/routes-builds.ts`, `apps/server/src/db/schema.ts`, `packages/shared/src/records/project.ts`, `packages/shared/src/records/plan.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |
| 5 | Delete the worker `close_as_duplicate` tool, its relay handler, and its prompt rule; a worker can no longer close the user's task on its own. | The user and the Coordinator can still close a task normally. | `packages/shared/src/protocol/chief-tools.ts`, `packages/shared/src/records/prompts.ts`, `apps/server/src/services/machine-claim-payload.ts`, `apps/server/src/services/machines.ts`, `apps/server/src/services/machine-relay.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |
| 6 | Delete the unused autonomy brakes: the daily autonomous-merge cap, the `autonomy-paused` GitHub label/pause machinery, and `splitPolicy`, with a migration dropping their columns and table and stripping the plan auto-approve key. | Explicit user merges and the merge admission record are unchanged. | `apps/server/src/db/schema.ts`, `apps/server/drizzle/0282_unusual_retro_girl.sql`, `apps/server/src/services/autonomous-merge.ts`, `apps/server/src/routes-core.ts`, `apps/server/src/services/projects.ts`, `packages/shared/src/records/team.ts`, `packages/shared/src/records/project.ts`, `apps/server/src/services/github-recovery.ts`, `apps/server/src/services/ci-loop.ts` | `apps/server/test/process-prompts-cleanup.test.ts` |

## Scenarios

| Item | What the user does | What they see | Proving test |
|---|---|---|---|
| 1 | Starts a code task from a project | The task page shows the request; the agent is not told to plan, list edge cases or write tests first | `apps/server/test/process-prompts-cleanup.test.ts` |
| 2 | Asks the Coordinator about a merge or a push | The Coordinator's own sentence appears; no substituted wording and no "not grounded" refusal | `apps/server/test/process-prompts-cleanup.test.ts` |
| 3 | Corrects the Coordinator | The correction can be saved to memory; no extra "create a check task?" card appears | `apps/server/test/process-prompts-cleanup.test.ts` |
| 4 | Sends feedback on an older task that was waiting for a plan | The same session continues with the feedback; no new plan step and no auto-approve countdown | `apps/server/test/process-prompts-cleanup.test.ts` |
| 5 | A worker looks for a way to close the task as a duplicate | The tool is not offered; the task stays open for the user | `apps/server/test/process-prompts-cleanup.test.ts` |
| 6 | Opens team and project settings after the upgrade | No merge cap, pause switch or split-policy field; removed-field writes answer 404 | `apps/server/test/drop-autonomy-knobs-migration.test.ts` |

## User scenario

A newcomer installs Cairn, connects a repository project, and asks for a two-line fix. The task's agent receives the request and the repository's own `AGENTS.md`, with no Cairn checklist, edge-case list, tests-first order or self-refactor instruction. When the newcomer corrects the Coordinator, the reply is shown as the model wrote it, and no extra "create a check task?" card appears. Old tasks that were waiting for a plan confirmation can still be approved, but new rework continues in the same session instead of asking for a plan. No task can close itself as a duplicate, and the team settings no longer offer a merge cap, pause switch or split policy that never changed behaviour. Nothing here asks for an account, payment or key beyond the ones the existing task flow already needs; if a project setting write for a removed field arrives, the API answers 404 and the page waits for a reload, which is the same failure a removed route always shows.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A new code task starts | The agent sees the user request and the work branch only; no plan/edge-case brief | `apps/server/test/process-prompts-cleanup.test.ts` | this change |
| An old plan task gets rework feedback | The same session continues instead of a new plan step | `apps/server/test/process-prompts-cleanup.test.ts` | this change |
| The Coordinator answers about a merge or push | Its own words appear; no server rewrite or 409 refusal | `apps/server/test/process-prompts-cleanup.test.ts` | this change |
| A worker looks for the duplicate-close tool | The tool is not offered and the relay does not route it | `apps/server/test/process-prompts-cleanup.test.ts` | this change |
| A team or project row still stores a removed setting | The migration drops the column/table and strips the JSON key; the record has no such field | `apps/server/test/drop-autonomy-knobs-migration.test.ts` | this change |
| An old stored prompt still contains a retired brief | Transcript backfill still marks it synthetic, so it stays out of the user's history | `apps/server/test/transcript-origin-backfill.test.ts` | this change |
