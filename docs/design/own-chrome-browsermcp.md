# The user's own Chrome through Browser MCP — plan, 2026-12-02

Owner decision (2026-12-02), translated from his message: "when the user wants to use their own browser, use this by default if it is there, and guide the install if it is not." Replaces the own-computer guidance from [`desktop-text-entry-and-own-chrome.md`](desktop-text-entry-and-own-chrome.md) row 2, which steered the Coordinator to drive the app Google Chrome through the desktop tools; on 12-02 that path ran `osascript` through `user_computer_shell` with the foreground allowed and took the owner's screen.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every Runner (Mac, Linux, Windows) ships `@browsermcp/mcp` 2.5.0 pinned by version and sha256, starts its stdio server per conversation behind the backend seam, and reports `ownBrowser` when own-computer access is on, the install verifies and Google Chrome or Chromium is installed | Installing the Chrome extension for the user; detecting Chrome installed after the Runner started (a restart picks it up) | `apps/daemon/src/backend/browsermcp.ts`, `apps/daemon/src/computer/own-browser.ts`, `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/machine-loop/runtime-and-capabilities.ts`, `apps/daemon/src/machine-loop/types-and-constants.ts`, `apps/daemon/package.json` | `apps/daemon/test/own-browser.test.ts` |
| 2 | Browser MCP answers become a done result, a failure that says whether a step ran, or a setup state (not connected, waiting for Allow with its code, paused) that reaches the model as a not-delivered error with a Cairn marker | Rewording Browser MCP's own step output | `apps/daemon/src/computer/own-browser.ts`, `packages/shared/src/protocol/own-browser.ts` | `apps/daemon/test/own-browser.test.ts` |
| 3 | The server offers `user_computer_browser` only on the owner's conversation with a connected Mac reporting `ownBrowser`, routes it without the Accessibility grant, keeps one session per conversation and refuses empty or oversized commands before dispatch | The agent browser tools, which stay the default for every other web task | `apps/server/src/services/own-computer.ts`, `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/coordinator-tool-defs.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/index.ts`, `apps/server/src/services/coordinator-diagnostics.ts` | `apps/server/test/own-browser.test.ts` |
| 4 | The own-computer tool texts stop sending web pages to the app Google Chrome or the shell and name `user_computer_browser` as the only path to the user's signed-in Chrome | Shell command filtering (owner: a restriction treats the symptom) | `packages/shared/src/protocol/own-computer.ts`, `packages/shared/src/protocol/chief-tools.ts`, `packages/shared/src/protocol/computer.ts`, `packages/shared/src/protocol/subagent.ts` | `packages/shared/test/own-computer.test.ts` |
| 5 | The conversation shows one setup card for the latest setup state: install button to the Chrome Web Store, the six-digit code while waiting for Allow, Resume while paused; a later call that reaches Chrome removes it | A settings page for the extension | `apps/web/src/api/mappers.ts`, `apps/web/src/chief/own-browser-setup-card.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/chief/chief-row-kinds.ts`, `apps/web/src/fixtures/records.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/chief-own-browser-setup.test.ts` |

## User scenario

Someone installed Cairn today and asks the Coordinator "open example.com in my Chrome on my MacBook". They have never heard of Browser MCP. The Coordinator calls `user_computer_browser`; the Runner on their computer starts the bundled Browser MCP server, which finds no extension, so nothing runs and the conversation shows a card "Connect your Chrome" with one button, Install extension, opening the Chrome Web Store page. No account, key or payment is involved; the extension and Browser MCP keep their pairing in `~/.browsermcp` on that computer, and pages stay in the user's Chrome profile. After installing they reply "done"; the extension asks them to click Allow and the card shows the same six-digit code so they can match it. Once allowed, the Coordinator opens the page in a background tab group of their own Chrome without taking the keyboard or the front window, and the card disappears. When Chrome is closed or the extension is off, they see the same Connect card again. Requests that do not ask for their own browser keep using the agent browser.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Extension not installed or Chrome not running | Connect card with Install extension; nothing ran | `apps/daemon/test/own-browser.test.ts` | this change |
| Extension installed but disabled or outdated | The same Connect card | `apps/daemon/test/own-browser.test.ts` | this change |
| Waiting for Allow, with or without a labelled browser | Card shows the six-digit code; nothing ran | `apps/daemon/test/own-browser.test.ts` | this change |
| Extension paused | Card asks to click Resume | `apps/daemon/test/own-browser.test.ts` | this change |
| Chrome closed in the middle of a batch | An error that says earlier steps ran, so the Coordinator does not repeat them blindly | `apps/daemon/test/own-browser.test.ts` | this change |
| Tampered or different Browser MCP package | The Runner does not report the capability; the tool is not offered | `apps/daemon/test/own-browser.test.ts` | this change |
| Many conversations at once | One session per conversation, at most four open, the oldest closed | `apps/daemon/test/own-browser.test.ts` | this change |
| Runner older than this change, or a computer without Chrome | Tool not offered; a stray call is refused before dispatch | `apps/server/test/own-browser.test.ts` | this change |
| Mac without Accessibility permission | The browser tool still runs | `apps/server/test/own-browser.test.ts` | this change |
| Empty or oversized commands | Refused before anything is sent to the Mac | `apps/server/test/own-browser.test.ts` | this change |
| Owner already runs Browser MCP for another client (newer or older daemon) | The bundled thin client shares that daemon; a newer bundled client replaces an older daemon | `apps/daemon/test/own-browser.test.ts` | later: live check on the owner's MacBook after the desktop release |
| Successive setup states, then success | Only the latest card shows; it goes away after a call reaches Chrome | `apps/web/test/chief-own-browser-setup.test.ts` | this change |
| Linux, Windows or Mac computer with Chrome installed, or without it | Offered exactly where Chrome is found | `apps/daemon/test/own-browser.test.ts` | this change |
| Tool texts | No app Google Chrome or osascript route for web pages; the browser tool named instead | `packages/shared/test/own-computer.test.ts` | this change |
