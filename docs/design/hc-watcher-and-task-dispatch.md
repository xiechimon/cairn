# herdr-core (hc) persistent watcher, OSC 7577 reconciliation & task dispatch bridge — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Server startup `startHcEventWatcher` (`events.subscribe` for OSC 7501 phase transitions & `restarted` recovery + reconnect backoff), `HcService.reconcileTerminals` (`cairn_task_id` / `cairn_team_id` label recovery), `codex --no-daemon` harness support, `terminal.get` / `terminal.interrupt` RPC helpers, and `hc-task-dispatch.ts` wired into `routes-hc.ts`, `thread-message.ts`, `build-stop.ts`, and `index.ts` | Coordinator system prompts, router tool changes (`apps/server/src/coordinator/**`, `apps/server/src/services/chief/**`), and deleting `apps/daemon` (`later: hc-slice-2d`) | `apps/server/src/services/hc-harness.ts`, `apps/server/src/services/hc-client.ts`, `apps/server/src/services/hc-event-watcher.ts`, `apps/server/src/services/hc-task-dispatch.ts`, `apps/server/src/services/build-core.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/build-stop.ts`, `apps/server/src/routes-helpers.ts`, `apps/server/src/routes-hc.ts`, `apps/server/src/index.ts` | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` |
| 2 | Coordinator prompt & tool migration from legacy ACP runners to `hc` dispatch | Server `hc` substrate (covered by row 1) | `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/chief-router-tools.ts` | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` |

## User scenario

When `cairn-server` boots, it probes `hc` once; if available, `startHcEventWatcher` subscribes to `events.subscribe`, reconciles any surviving OSC 7577 `keep: true` terminals back to their Cairn task bindings via `cairn_task_id` and `cairn_team_id` labels, and streams live OSC 7501 status updates (`working` -> `building`, `blocked` -> `needs_input`, `done`/`finished` -> `done`, `error` -> `failed`, `restarted` -> `idle`) into SQLite task phases and TeamStream without polling. Tasks dispatched through `hc` support interactive `claude`, `codex --no-daemon`, `devin`, `agy`, and `pi`, while follow-up messages via `messageThreadAsUser` and cancellations via `cancelBuild` route directly to the live `hc` terminal.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| OSC 7501 status events (`working`, `blocked`, `done`, `error`, `finished`, `restarted`) arrive on bound terminals | Task phase transitions cleanly in SQLite (`queued -> building -> needs_input -> building -> done` / `failed`), `hc_task` publishes to `TeamStreamHub`, and `restarted` clears stale `oscStatus` to `idle` | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` | this change |
| Server restarts while `hc` terminals survive with `keep: true` (OSC 7577) | `HcService.reconcileTerminals` rehydrates `taskId <-> terminalTarget` bindings and OSC 7501 status from `cairn_task_id` and `cairn_team_id` labels | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` | this change |
| Task dispatched with `codex`, messaged via `messageThreadAsUser`, or stopped via `cancelBuild` | `codex` runs with `--no-daemon`; follow-ups route to `terminal.send` (blocking unforced sends with `409` while `blocked` or `finished`); cancel kills the terminal and marks it finished | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` | this change |
| Host has no `hc` binary installed (`ENOENT` / unavailable) | `startHcEventWatcher` exits quietly with a no-op stop handle and never breaks server startup | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` | this change |
| Migrate Coordinator prompts and router tools off ACP onto `hc` | Coordinator natively dispatches, steers, and collects tasks via `hc` end to end | `apps/server/test/hc-phase2-watcher-dispatch.test.ts` | later: hc-slice-2d |
