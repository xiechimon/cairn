# Coordinator task dispatch and live thread state through herdr-core (hc) — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Plumb `hcService` through `MachineDeps` -> `machine-relay.ts` -> `ChiefToolDeps`, route Coordinator `open_thread` and `create_todo` (`start: true`) to `startHcThreadBuild` when `CAIRN_HC_DISPATCH=1`, surface `hc` OSC 7501 status & `blocked` state in `threads` and `needs_you`, and support positional `initialPrompt` in `buildHarnessCommand` | Retiring legacy `apps/daemon` runner code (`later: hc-phase4-retire-daemon`) and Web UI changes | `apps/server/src/services/hc-harness.ts`, `apps/server/src/services/hc-task-dispatch.ts`, `apps/server/src/services/machine-deps.ts`, `apps/server/src/index.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/services/machine-relay.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/chief-router-tools.ts`, `scripts/product-surface-registry.json` | `apps/server/test/hc-coordinator-dispatch.test.ts` |
| 2 | Remove legacy `apps/daemon` build/step dispatchers once `hc` path is default | Coordinator router plumbing (covered by row 1) | `apps/daemon/src/runner.ts` | `apps/server/test/hc-coordinator-dispatch.test.ts` |

## User scenario

When `CAIRN_HC_DISPATCH=1` is enabled on `cairn-server`, a user asking the Coordinator to start work (`create_todo` with auto-start or `open_thread`) launches the chosen coding harness (`claude`, `codex --no-daemon`, `pi`, `devin`, or `agy`) straight inside an isolated `herdr-core` (`hc`) terminal with `keep: true` and the task prompt passed on launch. Checking `threads` shows the live `hc` terminal target, harness, and OSC 7501 status; when a terminal blocks for permission or a question via OSC 7501, `needs_you` surfaces it with its prompt and terminal target; and `message_thread` / `stop_thread` talk directly to that `hc` terminal.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `CAIRN_HC_DISPATCH=1` on `open_thread` and `create_todo` (`start: true`) | Creates a `build` row, sets `todo.phase` to `building` with zero legacy `step` rows, launches `hc` terminal with `keep: true`, `cairn_task_id`/`cairn_team_id` labels, and positional `initialPrompt` | `apps/server/test/hc-coordinator-dispatch.test.ts` | this change |
| `CAIRN_HC_DISPATCH` unset on `open_thread` | Keeps existing `startThreadBuild` queued build + step pipeline untouched | `apps/server/test/hc-coordinator-dispatch.test.ts` | this change |
| `threads` and `needs_you` for `hc`-bound tasks | `threads` includes `hc` (`terminalTarget`, `harness`, `oscStatus`, `humanIntervened`) and `line` fallback; `needs_you` appends OSC 7501 `blocked` tasks (`permission`/`question`) | `apps/server/test/hc-coordinator-dispatch.test.ts` | this change |
| `message_thread` and `stop_thread` through `executeRouterTool` | Follow-ups steer the live `hc` terminal cleanly and `stop_thread` kills the terminal cleanly | `apps/server/test/hc-coordinator-dispatch.test.ts` | this change |
| Full retirement of `apps/daemon` | Legacy runner files removed in Phase 4 | `apps/server/test/hc-coordinator-dispatch.test.ts` | later: hc-phase4-retire-daemon |

## Real-model verification

Verified live with `CAIRN_HC_DISPATCH=1` against `pi 1.5.2` running `gemini-web2api/gemini-3.5-flash-lite` inside `herdr-core` (`hc 0.1.23`): `executeRouterTool('open_thread')` spawned terminal `t1m` with `keep=true` and `cairn_task_id`/`cairn_team_id`/`cairn_harness` labels, `threads` exposed the live `hc` binding, `hc` reported OSC 7501 status `{app: "pi", state: "working"}`, the model computed `17 * 23` and replied with `391_HC_LIVE` inside the PTY, and `executeRouterTool('stop_thread')` terminated the session cleanly.
