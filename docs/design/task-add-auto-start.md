# Tasks panel add-task auto-start — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Optional `start` flag on `createTodoBodySchema` and immediate `orchestrateTodo` execution in `POST /api/projects/:id/todos` when `start === true` | Existing callers omitting `start` keep saving to backlog (`todo` phase) unchanged | `packages/shared/src/records/todo.ts`, `packages/shared/test/__snapshots__/snapshot.test.ts.snap`, `apps/server/src/routes-todos.ts` | `apps/server/test/todo-create-start.test.ts` |
| 2 | `TasksAddInput` defaults to starting immediately (`start: true`), offers an unchecked-by-default `"先放待开始"` `Checkbox` (`tasks-add-defer`) that resets on submit, passes `start` through `createTodo` / `onAddTask`, and switches `TasksPanel` to `'active'` when started or `'next'` when deferred | Changing Coordinator composer submission, task thread detail view, or multi-project `自动` routing to Coordinator chat | `apps/web/src/board/tasks-add-input.tsx`, `apps/web/src/board/tasks-panel.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/api/hooks.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/tasks-add-auto-start.test.ts` |
| 3 | Update E2E specs, `verify-cairn` `new-task` probe, and living surface docs for the new default-start + defer checkbox behavior | Desktop release workflow YAML and unrelated panels | `apps/web/e2e/chief-home-add-task.spec.ts`, `apps/web/e2e/chief-home-tasks-panel-restore.spec.ts`, `docs/design/surfaces/tasks.md`, `.claude/skills/verify-cairn/features/board-new-task.md`, `.claude/skills/verify-cairn/scripts/drive.mjs` | `apps/web/e2e/chief-home-add-task.spec.ts` |

## User scenario

Someone who installed Cairn today opens the right-hand `任务` panel on the home screen and clicks `+` (or `添加任务` in the empty state). Without needing to learn a two-step "save to backlog, then open and start" flow, typing a task in `添加任务…` and pressing Enter (or clicking the submit arrow `添加并开始`) creates the task in the active project and immediately asks the Coordinator to start it, closing the inline field and showing the `进行中` tab. No extra account, key, or storage is introduced: it reuses the team's existing Coordinator model routing rule and stores the task in SQLite (`todo` + `chief` step). If the user wants to queue a task for later instead, they tick the compact `"先放待开始"` checkbox directly below the input row (tooltip updates to `添加到待开始`); submitting then saves the task in `待开始` without waking the Coordinator, resets the checkbox for the next entry, switches to `接下来`, and keeps the input open. If no Coordinator model is configured when `start: true` is sent, the server rejects before creating the task (`COORDINATOR_NOT_READY`), keeps the user's text in the field, and surfaces the error toast so the user can either configure a model or tick `"先放待开始"` and retry without creating duplicate tasks.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `POST /api/projects/:id/todos` with `start: true` vs omitted/`false` | With `start: true`, Coordinator step (`kind: 'chief'`) is enqueued and fresh `TodoRecord` is returned (`201`); omitting `start` or `start: false` saves to `todo` backlog with no Coordinator step | `apps/server/test/todo-create-start.test.ts` | this change |
| `POST /api/projects/:id/todos` with `start: true` when Coordinator model is not configured | Returns `409` (`COORDINATOR_NOT_READY`) before inserting any `todo` row, preventing orphan/duplicate backlog tasks on retry | `apps/server/test/todo-create-start.test.ts` | this change |
| Default submit vs `"先放待开始"` checked in `TasksAddInput` and `TasksPanel` | Default submit sends `start: true`, closes input, switches to `'active'` tab; checking `tasks-add-defer` updates tooltip to `添加到待开始`, sends `start: false`, resets `defer` to `false`, switches to `'next'` tab, keeps input open | `apps/web/test/tasks-add-auto-start.test.ts` | this change |
| E2E flow, error retry keeping text & defer state, tab chosen mid-flight, and 390px touch targets | Failed submit keeps text and `"先放待开始"` state; mid-flight tab pick is respected; 390px coarse pointer target `>= 44px` with no horizontal overflow | `apps/web/e2e/chief-home-add-task.spec.ts` | this change |
| Offline / slow network duplicate-submit guard | Input becomes `readOnly` and submit + `tasks-add-defer` are disabled while request is in flight | `apps/web/e2e/chief-home-add-task.spec.ts` | this change |
