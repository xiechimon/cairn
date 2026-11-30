# Change the server address from the unreachable screen — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The desktop "cannot connect" screen of a remote connection offers "Change server address" (edit the active connection's address in place, same connection id) and "Use this computer" (switch to this computer), next to "Retry now" | The Settings connection list, adding or removing connections, the local-host offline page | `apps/desktop/src/offline-page.ts`, `apps/desktop/src/connections.ts`, `apps/desktop/src/main.ts`, `apps/desktop/src/preload.ts` | `apps/desktop/scripts/server-moved.test.ts` |
| 2 | A Runner whose server moved keeps its identity: the stored `machine.json` of the same connection is verified against the new address and reused, or retired into the new enrollment, so the Runners list keeps one row | Runner enrollment on a brand-new connection, the standalone Runner CLI | `apps/desktop/src/runner.ts` | `apps/desktop/scripts/server-moved.test.ts` |

## User scenario

The owner moved his Cairn server to a new address. The Mac app, still pointed at the old address, showed "Cannot connect to <server>" with only "Retry now", so he could neither give it the new address nor fall back to this computer. Now the screen offers three actions: "Retry now", "Change server address" and "Use this computer". "Change server address" opens an address field inside the same card, prefilled with the old address. Connect checks that the new address answers, rewrites the active connection in place (same connection, so its Runner keeps one row in the Runners list) and restarts onto it; the user lands signed in, or on the server's account sign-in. A wrong or silent address keeps the card open with one line saying so. "Use this computer" switches to this computer as the sign-in screen's "Switch back to this computer" does. No account, key or storage is involved beyond the app's existing `connections.json`. A local-host offline page (the app's own server down) shows only "Retry now" as before.

| Situation | What they see | What the system does | Wait and cost |
|---|---|---|---|
| Server moved, app offline | "Change server address" opens an address field | Probes the new address, rewrites the active connection, restarts onto it | A few seconds |
| New address does not answer | "This address does not answer; check it and try again." | Connection unchanged | None |
| Address is not http(s) | "Enter an address starting with http:// or https://." | Connection unchanged | None |
| Server gone for good | "Use this computer" | Switches to this computer and restarts | A restart |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Unreachable remote screen | "Retry now", "Change server address", "Use this computer" | `apps/desktop/scripts/server-moved.test.ts` | this change |
| Local-host offline page | Only "Retry now" | `apps/desktop/scripts/server-moved.test.ts` | this change |
| New address does not answer, then answers | Inline error, button re-enabled; second try proceeds | `apps/desktop/scripts/server-moved.test.ts` | this change |
| Address is not http or https | Refused; the connection is unchanged | `apps/desktop/scripts/server-moved.test.ts` | this change |
| Another entry already uses the new address | That entry is dropped; the moved connection keeps its id | `apps/desktop/scripts/server-moved.test.ts` | this change |
| Runner after the move, old machine token still valid at the new address | Reuses the machine and rewrites its address; no enrollment | `apps/desktop/scripts/server-moved.test.ts` | this change |
| Runner after the move, token unknown at the new address | Enrolls with the old token as `retireToken`, so the server retires the old row | `apps/desktop/scripts/server-moved.test.ts` | this change |
