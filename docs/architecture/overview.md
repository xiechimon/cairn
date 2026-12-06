# Architecture overview

Cairn is a personal agent desktop environment: one always-on control plane coordinates work, and one or more runners execute that work close to the repositories, browsers, files and devices they need.

## Shape

| Layer | Code | Runs where | Owns |
|---|---|---|---|
| Presentation | `apps/web`, `apps/desktop` | Browser/PWA, desktop shell, tray | Rendering, interaction, notifications, computer screen viewing |
| Control plane | `apps/server` | The central Cairn host | Coordinator, tasks, schedules, memory, channels, machine registry, stored state, API and realtime fan-out |
| Execution plane | `apps/daemon` | Each enrolled computer/runner | Workspace preparation, runtime processes, git operations, computer/browser tools, upload of results |
| Shared contracts | `packages/*`, `workers/*` | Imported by server, daemon and web | Schemas, protocol types, utilities, edge workers |

The control plane is the only coordination point. Runners connect outward to it; runners do not coordinate directly with one another. A user may run the server and a runner on the same machine, but the code keeps those roles separate.

## Main flow

1. The owner talks to the Coordinator through chat, IM, mail, schedules, or a task surface.
2. The Coordinator either answers directly or creates/updates work in the task system.
3. A task is assigned to a project, runtime and machine. The server dispatches it to an online runner.
4. The runner prepares an isolated workspace, starts the selected coding-agent runtime, streams progress back, handles questions and control operations, and finishes with a result.
5. The server records state, forwards user-facing events, and drives review/merge or follow-up work.
6. Production landing uses the repository's explicit preflight, push queue, main guard and production checks; agents do not improvise a separate release path.

## Realtime and persistence

Low-frequency relational state lives in SQLite. High-frequency progress is streamed to clients and persisted well enough for resume/reconnect behavior; do not design new features around a second coordination database. Browser clients load a bootstrap snapshot, then keep fresh through realtime invalidation and focused queries.

## Repository map

- `apps/server/` — HTTP/WebSocket API, Coordinator, task orchestration, persistence, deployment hooks.
- `apps/daemon/` — runner daemon, runtime execution, machine enrollment, workspaces, local git/computer tooling.
- `apps/web/` — user interface shared by browser, PWA and desktop shell.
- `apps/desktop/` — desktop shell and native integration.
- `packages/shared/` — cross-package types and utilities.
- `workers/` — small edge/background workers used by the product.
- `integration/` — cross-process integration tests.
- `eval/` — evaluation harnesses; useful for behavior checks, not product runtime.
- `scripts/ops/` — production deployment, landing and operational tools.

## Rules of thumb

- Keep one path for one behavior. Retire the replaced implementation in the same change.
- Put user-visible state in the server API, not in runner-local guesses or duplicated client state.
- Put machine-specific capability behind the runner interface; the server should not assume every machine can do everything.
- Keep secrets on the server or in the approved secret channel; never write them into transcripts, docs, fixtures or git.
- Architecture docs describe the current system. Time-bound plans belong in `oar-vnext.md` only while they remain active.
