# herdr-core (hc) events.subscribe OSC 7501 sync & task bindings — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `HcClient.subscribeEvents` (`events.subscribe` for live OSC 7501 status updates), default `keep: true` on `spawnTerminal` (OSC 7577), non-PTY `machine.exec` / `file.read`, and `HcService` `taskId <-> hc terminal` bindings (`GET /api/teams/:teamId/hc/tasks[/:taskId]`) + TeamStream broadcasts on reports and human takeover close | Coordinator runtime changes (`apps/server/src/coordinator/**`), deleting `apps/daemon`, and Web SidePanel UI | `apps/server/src/services/hc-client.ts`, `apps/server/src/routes-hc.ts`, `apps/server/src/services/hc-terminal-socket.ts`, `apps/server/test/wire.test.ts` | `apps/server/test/hc-events.test.ts` |
| 2 | Web SidePanel direct `@xterm/xterm` PTY terminal & removal of `SidePanelTabBar` switcher bar | Server `hc` substrate (covered by row 1) | `apps/web/src/board/hc-terminal-pane.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/board/side-chat.tsx` | `apps/web/e2e/hc-terminal.spec.ts` |

## User scenario

When Cairn spawns an isolated task terminal through `hc`, `keep` defaults to `true` (OSC 7577 recovery), the task ID is bound to the terminal target with a `cairn_task_id` label, and Cairn tracks structured OSC 7501 status updates (`working`, `blocked`, `done`, `error`), Worker callbacks, and human terminal takeover tail output on the task binding and TeamStream without scraping PTY bytes. Cross-machine non-interactive checks run via `machine.exec` and `file.read`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Harness emits OSC 7501 `blocked`/`working` sequences and `keep` defaults to true (OSC 7577) | `subscribeEvents` delivers parsed `status` updates (`state`, `kind`, `msg`) cleanly; `spawnTerminal` defaults `keep: true`; `close()` exits `hc connect` with zero orphans | `apps/server/test/hc-events.test.ts` | this change |
| Non-PTY `machine.exec` and `file.read` invoked through `hc` | Executes command or reads sliced file lines and decodes UTF-8 stdout cleanly without creating a terminal | `apps/server/test/hc-events.test.ts` | this change |
| Bound vs unbound `taskId` queried via `GET /api/teams/:teamId/hc/tasks/:taskId` | Bound task returns `terminalTarget`, `harness`, `oscStatus`, `humanIntervened`, and `latestReport`; missing `taskId` returns `200` with `{ binding: null }` | `apps/server/test/hc-events.test.ts` | this change |
| Web SidePanel direct `@xterm/xterm` PTY terminal without switcher tabs or summary page | Clicking a task card opens the live PTY terminal directly | `apps/web/e2e/hc-terminal.spec.ts` | later: hc-slice-2b |
