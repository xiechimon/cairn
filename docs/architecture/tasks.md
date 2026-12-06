# Tasks and execution flow

A task is the unit of delegated work. It carries intent, project context, assignment/routing information, execution state and user-visible results. The Coordinator can create tasks, but execution belongs to runners.

## Lifecycle

The exact status names live in shared/server schema and UI selectors; keep them synchronized. Conceptually a task moves through:

1. created/triaged,
2. waiting for an eligible machine/runtime,
3. running on a runner,
4. waiting on the owner for a question/approval when needed,
5. completed, failed, stopped or blocked,
6. review/merge/follow-up where applicable.

Do not represent waiting states by overloading running. The UI and notification system depend on knowing who is blocking progress.

## Assignment

A task has a project/repository context and may prefer or require a machine/runtime. Routing should use registered machine capabilities and current availability. If no suitable machine exists, say so explicitly.

## Workspace and git outcome

Code tasks normally use isolated runner workspaces/worktrees. Completion may produce commits, diffs, files, reports or external actions. The result must be inspectable before merge unless the user explicitly chose an automatic path. Local merge helpers and push/PR behavior are part of the product, not incidental shell commands.

## Review and merge

Review outcomes belong in product state. When a task is part of a landing flow, use the repository's real merge queue/preflight contracts rather than a task-local shortcut. A failed merge or test is a first-class state that can trigger repair/follow-up work.

## Follow-up and retries

Retries should be explicit and bounded. Preserve the relationship between an original run and its retry/follow-up so the user can understand why work restarted. Do not silently loop failed workers.

## Future DAG execution

The dependency-stacked multi-node execution model is an active direction, not yet the whole current system. The current target and migration rules are documented in `oar-vnext.md`; avoid adding another parallel task-orchestration model outside that path.
