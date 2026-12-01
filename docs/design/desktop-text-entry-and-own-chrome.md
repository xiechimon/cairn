# Web text entry and the user's own Chrome through the desktop tools — plan, 2026-12-01

Follows [`built-in-desktop-control.md`](built-in-desktop-control.md). Measured on the Mac mini's real Chrome with agent-desktop 1.4.0: background `type` into a web input fails and leaves the value empty, background `set-value` works and reads back, `press return` submits only after an explicit `focus` on the field, and `--headed type` works but steals focus.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Text entry tries background `type`, then background `set-value`, then one headed `type`; Return after a set-value fill, or a key action carrying an element, focuses the field first | The headed route for key chords and double-click, which stays as it is | `apps/daemon/src/computer/host-screen.ts` | `apps/daemon/test/computer-host-screen.test.ts` |
| 2 | The Coordinator's own-computer tool text says the user's own Chrome is reachable as Google Chrome only on an explicit request, that agent-browser stays the default, and that actions never take the keyboard or pointer unless the user agreed (allowForeground) | A new tool or a browser-specific driver | `packages/shared/src/protocol/own-computer.ts` | `packages/shared/test/own-computer-browser-note.test.ts` |

## User scenario

Someone tells the Coordinator to sign in to a site in their own Chrome because their logins live there. The Coordinator fills the form fields without touching the pointer or taking the keyboard. If Chrome refuses background typing, the field value is set directly and the result says it replaced what was there; if that is refused too, the call stops with nothing typed and tells the Coordinator the field needs Chrome in the front, so it asks the user and repeats with allowForeground true only after a yes. Pressing Return submits the form because the field is focused first. Without that explicit request the Coordinator keeps using agent-browser.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Web input refuses background typing | The field is filled with set-value and the result says it replaced the field content; no focus change | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Return after the set-value fill | The field is focused first, then Return is pressed | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| A key action carrying an element | That field is focused before the key is pressed | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| set-value is refused as well | Nothing is typed; the result says the app needs the front and the Coordinator asks the user first (allowForeground true after a yes: one headed type) | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Typing works in the background | Neither set-value nor focus runs | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| A type failure that is not a background refusal | The typed error stops the call; set-value never runs | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Observe or act tool description | Names Google Chrome, the explicit-request condition, the agent-browser default and the focus warning | `packages/shared/test/own-computer-browser-note.test.ts` | this change |
