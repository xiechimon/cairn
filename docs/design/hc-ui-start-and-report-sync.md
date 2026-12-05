# UI build start via hc, worker report DB/phase sync & live TeamStream cache updates — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Route `POST /api/projects/:id/builds` via `startHcThreadBuild` when `CAIRN_HC_DISPATCH=1` (with cross-machine target resolution), sync `POST /api/hc/report` via `applyHcWorkerReport` to SQLite `build` & `todo.phase`, and handle `hc_task`/`hc_report` frames in Web `applyTeamStreamEvent` | Retiring legacy `apps/daemon` (`later: hc-phase4-retire-daemon`) and Coordinator prompt rewrites | `apps/server/src/services/hc-task-dispatch.ts`, `apps/server/src/routes-builds.ts`, `apps/server/src/routes-hc.ts`, `apps/web/src/api/hc.ts`, `apps/web/src/api/team-stream-cache.ts` | `apps/server/test/hc-ui-start-and-report.test.ts`, `apps/web/test/team-stream-cache.test.ts` |
| 2 | Retire legacy `apps/daemon` runner once `hc` path is default | UI build & report sync (covered by row 1) | `apps/daemon/src/runner.ts` | `apps/server/test/hc-ui-start-and-report.test.ts` |

## User scenario

When a user clicks Start on a task in the Web UI (`POST /api/projects/:id/builds`) with `CAIRN_HC_DISPATCH=1`, Cairn launches the configured `hc` terminal directly (targeting a matching `hc` machine when `routeOverride.machineId` names one), pushes the live `hc_task` binding over TeamStream into the browser query cache so `<HcTerminalPane>` opens immediately without reloading, and syncs structured callbacks from `POST /api/hc/report` (`progress`, `ask`, `done`, `failed`) straight into the SQLite `build` record, task phase, and TeamStream.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `POST /api/projects/:id/builds` with `CAIRN_HC_DISPATCH=1` vs unset, plus `routeOverride.machineId` matching `hc` machine | Returns `201 { builds }`, resolves matching `hc` machine target, creates zero legacy `step` rows when enabled, and preserves legacy `startBuilds` when unset | `apps/server/test/hc-ui-start-and-report.test.ts` | this change |
| `POST /api/hc/report` with `ask`, `progress`, `done`, `failed` | Updates `build.reportLine`/`prUrl`/`errorMessage` and transitions `todo.phase` (`needs_input`, `building`, `done`, `failed`) in SQLite | `apps/server/test/hc-ui-start-and-report.test.ts` | this change |
| Web `applyTeamStreamEvent` receives `hc_task` or `hc_report` | Writes valid binding directly to `['hc-task-binding', teamId, taskId]` query cache and ignores malformed frames | `apps/web/test/team-stream-cache.test.ts` | this change |
| Retire legacy `apps/daemon` | Legacy runner deleted in Phase 4 | `apps/server/test/hc-ui-start-and-report.test.ts` | later: hc-phase4-retire-daemon |
