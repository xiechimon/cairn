# Default-on hc dispatch, dynamic CAIRN_REPORT_URL & unarchive routing — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Record `hc` probe availability & dynamic listening `reportUrl` on `HcService`, enable `hc` dispatch by default when `hc` is available (`CAIRN_HC_DISPATCH=0` opt-out; legacy test suites remain isolated under `VITEST`/`NODE_ENV=test`), and route `unarchive_todos` through `startHcThreadBuild` | Retiring legacy `apps/daemon` (`later: hc-phase4-retire-daemon`) and UI redesigns | `apps/server/src/index.ts`, `apps/server/src/services/hc-client.ts`, `apps/server/src/services/hc-event-watcher.ts`, `apps/server/src/services/hc-task-dispatch.ts`, `apps/server/src/routes-hc.ts`, `apps/server/src/routes-builds.ts`, `apps/server/src/services/scheduler.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/build-restart.ts`, `apps/server/src/services/build-step-action.ts`, `apps/server/src/services/chief-router-tools.ts`, `apps/server/src/services/chief-tools.ts`, `scripts/product-surface-registry.json` | `apps/server/test/hc-default-on-dispatch.test.ts` |
| 2 | Remove legacy `apps/daemon` runner once `hc` path is sole runtime | Server availability & report URL wiring (covered by row 1) | `apps/daemon/src/runner.ts` | `apps/server/test/hc-default-on-dispatch.test.ts` |

## User scenario

When `cairn-server` starts on a host with `hc` installed (such as `tw-dev` or local macOS), `startHcEventWatcher` marks `hcService` available and binds `CAIRN_REPORT_URL` to the actual listening HTTP port. Tasks started from the UI, Coordinator (`open_thread`, `create_todo`, `unarchive_todos`), schedules, follow-up restarts, or failed/confirm actions automatically run inside persistent `@xterm/xterm` + `hc` PTYs without setting `CAIRN_HC_DISPATCH=1`, while setting `CAIRN_HC_DISPATCH=0` reverts cleanly to the legacy daemon queue and tasks clicked in the Web UI open straight into live PTY terminals that report progress, update OSC 7501 status, and survive page reloads (OSC 7577).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `isHcDispatchEnabled` with explicit `CAIRN_HC_DISPATCH` overrides vs `VITEST`/`NODE_ENV=test` vs live `hcService.isAvailable()` | Unset in production defaults to `true` when `hc` is available (`false` if missing); `CAIRN_HC_DISPATCH=0` opts out cleanly | `apps/server/test/hc-default-on-dispatch.test.ts` | this change |
| Server listening on dynamic/ephemeral port sets `hcService.setReportUrl` | Both `dispatchTaskViaHc` and `POST /api/teams/:teamId/hc/terminals` inject matching `CAIRN_REPORT_URL` instead of hardcoded `8787` | `apps/server/test/hc-default-on-dispatch.test.ts` | this change |
| `startHcEventWatcher` probe success vs missing `hc` binary | Sets `hcService.isAvailable()` accurately on boot | `apps/server/test/hc-default-on-dispatch.test.ts` | this change |
| `unarchive_todos` reopens a `closed` todo with `hc` enabled | Spawns an `hc` terminal (`phase: 'building'`) with zero legacy `step` rows | `apps/server/test/hc-default-on-dispatch.test.ts` | this change |
| Retire legacy `apps/daemon` | Legacy runner deleted in Phase 4 | `apps/server/test/hc-default-on-dispatch.test.ts` | later: hc-phase4-retire-daemon |

## Real-model verification

Verified live with `CAIRN_HC_DISPATCH`, `VITEST`, and `NODE_ENV` unset (`hcService.isAvailable() === true` via `startHcEventWatcher` probing `/home/xmon/.local/bin/hc`) against `pi` running `gemini-web2api/gemini-3.5-flash-lite` inside `herdr-core` (`hc 0.1.23`): default-on `executeRouterTool('open_thread')` spawned terminal `t1x` with `keep=true` (`cairn_harness=pi`), exposed live OSC 7501 status `{"app":"pi","state":"working"}` in `threads`, the model returned `391_HC_LIVE` (`FOUND_391_HC_LIVE: true`), and `stop_thread` cleanly stopped the terminal (`stopped: "released"`).
