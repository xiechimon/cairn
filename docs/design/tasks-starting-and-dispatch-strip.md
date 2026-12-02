# Tasks starting state and dispatch wrapper strip — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Classify `phase === 'todo'` tasks with an active non-failed Coordinator orchestration step into `working` (In progress / Starting) on server reads, SSE publishes, and client cache/view projections while keeping `start: false` tasks in `up_next` | Changing `ChiefThread.orchestration` schema, altering `TasksEmpty` copy, or adding new polling | `apps/server/src/services/owner-state.ts`, `apps/server/src/services/owner.ts`, `apps/server/src/services/todo-read.ts`, `apps/server/src/services/tasks.ts`, `apps/server/src/services/orchestrate.ts`, `apps/server/src/services/todos.ts`, `apps/server/src/services/chief/status.ts`, `apps/server/src/services/chief-turns.ts`, `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/im/core.ts`, `apps/server/src/routes-todos.ts`, `apps/web/src/chief/orchestration-inflight.ts`, `apps/web/src/api/hooks.ts`, `apps/web/src/api/team-stream-cache.ts`, `apps/web/src/board/use-tasks-view.ts`, `apps/web/src/board/tasks-sections.ts`, `apps/web/src/board/thread-copy.ts` | `apps/server/test/tasks.test.ts`, `apps/web/test/tasks-sections.test.ts`, `apps/web/e2e/chief-home-add-task.spec.ts` |
| 2 | Conservatively strip leading single-clause model/machine/task-creation dispatch wrappers from owner segments in `createRequestTodo`, preserving read-only safety qualifiers when absent from the suffix and leaving model/machine-subject work intact | Changing `TaskSegment` schema, modifying `quoteSegments` API, or rewriting multi-clause project setup instructions | `apps/server/src/services/coordinator-request.ts` | `apps/server/test/coordinator-verbatim.test.ts` |

## User scenario

A newcomer opens the Cairn tasks panel to add and immediately start a task ("Add & start"), or asks the Coordinator in chat to run a small check on a specific model/subscription and machine. They only need to type what they want done; Cairn uses their existing team account, configured model providers, and enrolled runners stored in the local SQLite database. Without this change, a newly started task flashes the empty-state banner ("No tasks in progress / N tasks queued up next") for 2-3 seconds while the Coordinator prepares the run, and a chat request that opens with a model/machine dispatch wrapper leaves that meta-instruction inside the worker task spec even though routing already placed it in `routeOverride`. When orchestration fails or stops without starting a build, the task returns to `up_next` or shows its failure state.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Task created with `start: true` while Coordinator orchestration step is pending or claimed | Task appears immediately under In progress (`working`) with Starting status and never flashes the queued-up-next banner | `apps/server/test/tasks.test.ts` | this change |
| Task returned with `section: 'up_next'` while `chiefThreads` reports an active non-failed orchestration | Client projects the `phase === 'todo'` task into `working` and formats row copy as Starting; failed orchestration or open blockers stay in `up_next` | `apps/web/test/tasks-sections.test.ts` | this change |
| Task created with `start: false` (Save for later) | Task lands directly in Up next (`up_next`) | `apps/web/e2e/chief-home-add-task.spec.ts` | this change |
| Owner message has leading dispatch wrapper with read-only qualifier and suffix lacks read-only constraint | Wrapper is stripped and a read-only prefix is prepended to `todo.spec` and worker prompt; if suffix already contains a no-edit/read-only constraint, no duplicate prefix is added | `apps/server/test/coordinator-verbatim.test.ts` | this change |
| Owner message names a model or machine as the subject of work or actionable suffix has `< 4` chars | Text is kept verbatim without stripping | `apps/server/test/coordinator-verbatim.test.ts` | this change |
| Existing live task already covers the stripped request on the same message | Duplicate creation is still rejected with 409 | `apps/server/test/coordinator-verbatim.test.ts` | this change |
