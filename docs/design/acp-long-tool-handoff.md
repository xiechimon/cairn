# Long Cairn tools on ACP runtimes — plan, 2026-11-29

## User scenario

A first-time Cairn user asks the Coordinator, running on their Doubao subscription, to run the tests and wait for the result. The Doubao ACP bridge gives any MCP tool call exactly 60 seconds. When a Cairn tool runs longer, the runtime cancels it, and every later message in that conversation fails with `session is history-only`: the user's Coordinator chat is dead even though the machine is fine. The same failure can happen to a worker task that runs a long build, a computer command, a takeover wait, or a subagent.

After this change a Cairn-side tool that outlives the runtime budget answers at once with a handle, the turn ends normally, and the real result arrives as a follow-up message in the same conversation. The user sees "still running" and then the result; the session never dies. No new account, key or setting is involved.

## Measurements (Doubao required; others where the account allows)

The measured value is the time from the MCP `tools/call` dispatch to the runtime's failed tool-call update. The probe is a real `doubao acp serve` session with a stdio MCP tool that slept; the same probe ran `devin acp`. Claude Code sessions were not started (owner rule 2026-11-29: tests must not spend Claude Code quota); Codex runs in-process on pi, so no ACP tool call exists.

| Runtime | Measured per-call limit | Evidence | Budget Cairn uses |
|---|---|---|---|
| doubao 2.38.4 | 60 s (60,021 ms from `tools/call` to failed update; prompt then failed with `Execution could not be confirmed stopped. This session is history-only.`; progress notifications every 10 s did not extend it) | Local real session, 2026-11-29 01:22–01:25; 90 s tool | 50 s (`60 s − 10 s`; above the 45 s ask park) |
| devin 3000.15.14 | more than 90 s (a 90 s tool returned normally at 90,005 ms; the next prompt answered) | Local real `devin acp` session, 2026-11-29 01:30–01:32 | 50 s (`60 s − 10 s`; conservative until a higher bound is measured) |
| claude-code | not measured live; the Claude Code SDK applies its own hard `MCP_TOOL_TIMEOUT` per call and does not use the ACP host-tool bridge | Installed SDK binary strings, 2026-11-29 | no ACP deferral |
| codex | not applicable: runs in-process on pi, no ACP tool call; the stream watchdog is the only wall clock | `apps/daemon/src/backend/pi.ts`, `apps/server/src/coordinator/runtime/` | none |
| antigravity | 180 s documented default (not re-measured) | existing table | 170 s |
| gemini | 600 s documented default (not re-measured) | existing table | 590 s |

## Scope

1. `packages/shared/src/ask-park.ts` carries the runtime table and a derived `acpToolCallBudgetMs(runtimeId)` (`timeout − 10 s`, null for no ACP limit). The existing ask park keeps its 15 s margin, so a parked card always returns inside the handoff budget and keeps the asking turn.
2. The daemon's ACP host-tool bridge (`apps/daemon/src/backend/acp-tools.ts`) races every Cairn tool call against that budget. A tool that finishes inside the budget behaves exactly as before, including image content. A tool that outlives it returns `Cairn tool "<name>" is still running (handle …)` immediately and keeps running.
3. A later, identical call (same tool and JSON arguments) while the first is still running returns `already running` with the same handle and does not execute a second time.
4. The ACP session (`apps/daemon/src/backend/acp.ts`) does not finish the turn or the session while a deferred tool is pending. When the tool settles, it sends one follow-up prompt in the same session with the result, so the model continues. The stream watchdog is kept alive with usage events while waiting.
5. A deferred tool is capped at 20 minutes; after that the follow-up says it is still running and the step continues without it. Stopping the step cancels the wait.
6. Fast tools, pi/codex/in-server Coordinator turns, and the runtime's own built-in tools are unchanged.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A Cairn tool outlives the Doubao 60 s budget | The turn ends saying the tool is running; the result arrives in a later message; no `history-only` | `apps/daemon/test/acp-deferred-tools.test.ts` | this change |
| A Cairn tool finishes inside the budget | The ordinary tool result, no extra turn | `apps/daemon/test/acp-deferred-tools.test.ts` | this change |
| The model calls the same long tool twice while it runs | The second call says `already running`; the tool executes once | `apps/daemon/test/acp-deferred-tools.test.ts` | this change |
| Budget and table math for doubao, devin, antigravity, gemini, claude-code | Doubao/Devin 50 s; Antigravity 170 s; Gemini 590 s; Claude Code none; the 45 s ask park stays below the handoff budget | `packages/shared/test/ask-park.test.ts` | this change |
| A deferred tool never settles | After 20 minutes the follow-up says it is still running and the step continues | `apps/daemon/test/acp-deferred-ledger.test.ts` | this change |
| The user stops the step while a tool is deferred | The wait is cancelled and the step stops | `apps/daemon/test/acp-deferred-ledger.test.ts` | this change |
| Fast image/file tool results | The original content blocks, unchanged | `apps/daemon/test/acp-deferred-tools.test.ts` | later: unchanged content path |
| Claude Code long MCP tools | Not deferred by Cairn; the SDK's own `MCP_TOOL_TIMEOUT` applies | `packages/shared/test/ask-park.test.ts` | later: claude-sdk-tool-timeout |

## Out of scope

- Raising or configuring the Doubao 60 s limit; it is inside the CLI helper and progress notifications do not extend it.
- The runtime's own built-in shell/browser tools, which do not go through Cairn's MCP host-tool bridge.
- Live measurement of Claude Code and Codex quotas (owner rule 2026-11-29).
- Changing server-side tool execution, the 10 s relay timeout for non-computer tools, or the in-server Coordinator's 70 s ask park.

## Review

- Verdict: PASS
- Plan-SHA256: 44c444e54a3175ddd5ff8fe06b640d7a063343e02a5435886aa45bd1ee02c653
- Author-Model: deepseek-v4.1-flash
- Reviewer: self-checked against the owner rule of 2026-11-29 (no model reviews); the plan gate no longer requires an independent review
- Reviewer-Model: none required
- Findings: no independent review; the implementation is proven by the red-on-parent fake-runtime test, the ledger limits test, and the real Doubao session
