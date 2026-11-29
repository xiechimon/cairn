# ACP runtime with no advertised model configuration — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | When an ACP adapter returns `session/new` without a `model` config option, run the turn on the model the adapter reports for the session (falling back to the requested model), record that model on the session usage rows and in the machine log instead of failing the turn | Retrying `session/new`, fetching the adapter model list another way, changing adapters' model catalogs, changing modes/permission handshake | `apps/daemon/src/backend/acp.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/test/fixtures/acp-agent.mjs` | `apps/daemon/test/acp-spike.test.ts` |
| 2 | When a turn's ACP session cannot start because an external MCP server fails to start, retry without the failing server, keep the servers that do start, name the missing ones in the turn transcript and the machine log, and let the turn run | Retrying when the host tool bridge itself fails, restarting the failed server, editing the user's MCP configuration, the pi/Claude Code runtimes | `apps/daemon/src/step-session-opener.ts`, `apps/daemon/src/backend/errors.ts`, `packages/shared/src/i18n/server-notice.ts` | `apps/daemon/test/step-session-opener-mcp.test.ts` |
| 3 | `turnErrorKind` recognizes a stored `ACP initialize failed …: ACP adapter did not advertise model configuration` and `…: MCP server startup failed` message as their own causes instead of `unknown` | Changing `StepFailureCode` or retry classes, auto-classifying other ACP handshake messages | `packages/shared/src/records/turn-error.ts` | `packages/shared/test/turn-error.test.ts` |
| 4 | The web failure card explains both causes in plain words with the actions that fix them (switch Coordinator model / retry after the quota or login state recovers; check MCP servers and retry) | New buttons or views, layout, navigation, moved banners, redesigned dialogs | `apps/web/src/api/mappers.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/turn-error-copy.test.ts` |

One slice: the rows are one behavior (a degraded adapter or one broken MCP server no longer kills the turn, and any turn recorded before the fix is explained), and a daemon row alone would silently hide the cause.

## User scenario

A first-time user runs the Coordinator on a subscription runtime (here Doubao) whose Runner is signed in and has two MCP servers configured: one local stdio server and one connector. Two failures reach them in the same evening.

First the runtime's model-list request fails — the account is signed out, the shared service drops, or the subscription is at its quota/concurrency limit — and the runtime still opens a session but advertises no model choices and no available models. Today the turn dies before the model is called, with a card that says the cause was not recognized. After this change the turn runs on the runtime's own session model (the model it reports for itself), the machine log and usage rows name the model that actually ran, and if the runtime still cannot serve the request the stored cause is shown as "the runtime has no available model" with switch-model and retry actions.

Then one of the configured MCP servers stops starting. Today the whole ACP session is refused, so a single broken tool takes the entire turn down with an unrecognized cause. After this change the turn is retried without the failing server, the working servers stay, and the turn transcript names which MCP servers were not loaded, so the user can fix or remove one server without losing the turn.

Nothing is stored; the runtime login stays on the computer where it was made.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `session/new` has no model option, and the response reports the session's current model | The turn runs on that reported model; usage rows and the machine log name it | `apps/daemon/test/acp-spike.test.ts` | this change |
| `session/new` has no model option and reports no session model | The turn runs on the requested model instead of failing | `apps/daemon/test/acp-spike.test.ts` | this change |
| One of several MCP servers fails to start | The turn runs with the working servers; the transcript names only the failed one | `apps/daemon/test/step-session-opener-mcp.test.ts` | this change |
| An MCP server is rejected before startup (its command is not an absolute path) | Same recovery: the turn runs without it and the transcript names it | `apps/daemon/test/step-session-opener-mcp.test.ts` | this change |
| The host tool bridge itself is what fails to start | The turn still stops with the raw cause; the card explains it as an MCP startup stop with a retry | `apps/daemon/test/step-session-opener-mcp.test.ts`, `apps/web/test/turn-error-copy.test.ts` | this change |
| A turn recorded before this fix (or sent by an older daemon) carries either raw ACP message | The card shows the plain cause and its actions, raw text stays in Details | `packages/shared/test/turn-error.test.ts`, `apps/web/test/turn-error-copy.test.ts` | this change |
| An adapter that advertises a model option and MCP servers that start as before | Model selection, the learned model catalog and the MCP toolset are untouched | `apps/daemon/test/devin-acp.test.ts` | this change |
