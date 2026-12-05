# Direct xterm.js PTY terminal in SidePanel — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Web API client (`useHcTaskBinding`, `mintHcTerminalTicket`, `hcTerminalWsUrl`) and embedded `@xterm/xterm` PTY component (`HcTerminalPane`) wired directly into `ReadyThread` when a task has an `hc` terminal binding (no summary or tab barrier in front of PTY) | Removing `SidePanelTabBar` switcher chrome across panes (`later: hc-slice-2b2`), Coordinator runtime tools, and server changes | `apps/web/package.json`, `pnpm-lock.yaml`, `apps/web/src/api/hc.ts`, `apps/web/src/board/hc-terminal-pane.tsx`, `apps/web/src/board/side-chat.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/hc-terminal-pane.test.ts`, `apps/web/e2e/hc-terminal.spec.ts` |
| 2 | Remove `SidePanelTabBar` multi-tab/dropdown chrome from `home-c.tsx` in favor of plain single-pane title + close | Server `hc` substrate | `apps/web/src/board/home-c.tsx`, `apps/web/src/board/side-panel-tab-bar.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/side-panel-head.test.ts`, `apps/web/e2e/unified-side-panel.spec.ts` |

## User scenario

When a user opens a task whose execution is bound to a `herdr-core` (`hc`) terminal, Cairn opens the live `@xterm/xterm` PTY stream immediately inside the right SidePanel without forcing the user through a static summary screen or nested terminal tabs. Typing goes straight to the remote CLI over WebSocket, container resizes trigger fit + `resize` frames, OSC 7501 status displays cleanly in the compact top strip, and closing the SidePanel immediately terminates the WebSocket connection so no orphan PTY sessions remain.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Task has an `hc` binding vs legacy non-`hc` task | `hc`-bound task opens `<HcTerminalPane>` directly under `<Head>`; unbound tasks keep existing `<ThreadBody>` unchanged | `apps/web/e2e/hc-terminal.spec.ts` | later: landed in slice 1 (f09e17f87) |
| Single-use ticket minting & WS URL scheme resolution (`http:` -> `ws:`, `https:` -> `wss:`, encoded target) | Properly encoded WS URL matching page origin and clean fallback to `null` when unbound | `apps/web/test/hc-terminal-pane.test.ts` | later: landed in slice 1 (f09e17f87) |
| Terminal stream exits, errors, or SidePanel closes | Status strip shows exited/error state with `重新连接`; closing the SidePanel closes the WebSocket and disposes xterm cleanly | `apps/web/e2e/hc-terminal.spec.ts` | later: landed in slice 1 (f09e17f87) |
| Remove `SidePanelTabBar` switcher chrome (`file N`, pane icon buttons, `+`, dropdown title) | Opening Tasks or a file shows clean single title + maximize + close without multi-tab bar | `apps/web/test/side-panel-head.test.ts`, `apps/web/e2e/unified-side-panel.spec.ts` | this change |
