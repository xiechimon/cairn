# Coordinator owner-browser routing visibility and run inspection — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Decouple `user_computer_browser` (`OWN_BROWSER_TOOL_DEF`) from `ownComputer` in `coordinatorToolDefs`, guide Coordinator prompt to prefer `user_computer_browser` for owner Chrome / explain fallback, surface offline owner-browser machines in `<turn_state>`, and add `turns[].browserPath` in `inspectRun` | Enrolling Browser MCP on Linux hosts or changing `selectedOwnComputerHost` host selection precedence | `apps/server/src/services/coordinator-tool-defs.ts`, `apps/server/src/services/chief/prompts.ts`, `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/inspect-run.ts` | `apps/server/test/own-browser.test.ts`, `apps/server/test/inspect-run.test.ts` |

## User scenario

When a user with a paired Mac running Browser MCP asks the Coordinator to read a logged-in web page (such as an X post) while their Coordinator turn is claimed on a Linux host without a local browser, Cairn must expose `user_computer_browser` whenever `ownBrowser` is true (even without `ownComputer` shell/act), tell the Coordinator to use it (or explain why before falling back to `webfetch`/`web_search` when the Mac is offline), show offline owner-browser machines in `<turn_state>`, and record `browserPath` in `inspect_run` so operators can distinguish own-browser, agent-browser, and direct-web fallbacks.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `ownBrowser: true` offered when `ownComputer: false` (and no duplicate def when both true) | `coordinatorToolDefs` offers `user_computer_browser` cleanly without duplicating it | `apps/server/test/own-browser.test.ts` | this change |
| Owner thread when registered `ownBrowser` Mac is offline (`machineHub` disconnected) vs connected | `<turn_state>` explicitly lists `Owner browser (user_computer_browser): offline (users-mac)` while offline, and omits it when connected | `apps/server/test/own-browser.test.ts` | this change |
| Coordinator turn on Linux falls back to `webfetch`/`web_search` while owner `ownBrowser` Mac is online vs runs `user_computer_browser` | `inspect_run` reports `browserPath.used` (`direct_web` vs `own_browser`), `directWebFallback`, `tools`, and online/offline `ownBrowser` machine lists | `apps/server/test/inspect-run.test.ts` | this change |
