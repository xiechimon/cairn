# Coordinator card liveness and truthful memory writes — plan, 2026-11-29

## User scenario

A first-time Cairn user writes to the Coordinator in a project channel. When the request is ambiguous, the Coordinator asks a question card and waits for the answer. The user steps away for a minute. Today the wait (70 s) outlives the Doubao runtime's tool-call timeout (60.0 s, measured on production `chief-01a223e2`, card `ask-be9adc94`, 2026-11-29 04:3x), so the runtime cancels the tool call, the turn ends unfinished, the card is marked skipped, and every later message in that channel fails at once (`session is history-only`). After this change the card parks inside the runtime's real tool budget, the turn ends saying it is waiting, and the card stays answerable; answering it starts a new turn. If any runtime still reports a session that cannot continue, the next turn opens a fresh session once instead of failing every message.

The same user tells the Coordinator to remember a correction while the server is restarting. The daemon's relay gives up after 10 s even though the server committed the write, so the Coordinator says the memory was not saved and the user repeats it. After this change memory writes carry a durable request receipt written in the same transaction: a timed-out relay retries the exact call, the receipt returns the saved result, and the Coordinator never reports a saved memory as lost. Other tools that time out now report that the outcome is unknown instead of a bare failure.

No new accounts, keys or settings. Everything stays in the existing SQLite database and the existing machine wire. Failure of the new session fallback surfaces as the normal turn error; failure of a memory retry keeps the existing 409 when the document genuinely differs.

## Scope

1. Each ACP runtime carries its real tool-call budget in shared: Doubao 60 s (measured in production, above), Devin 60 s (conservative until measured), Antigravity 180 s (documented default), Gemini 600 s (documented default), Claude Code no per-call limit for stdio tools (28 h wall clock / 30 min idle), Codex runs in-process on pi. The daemon derives its ask park budget as `min(70 s, runtime limit − 15 s)`, and sends it as `parkMs` on the existing ask request.
2. The server uses `parkMs` (clamped 5 s…70 s, default 70 s) for both Coordinator and worker question parking. The in-server Coordinator keeps 70 s because no runtime tool timeout applies.
3. A session failure whose runtime message says the session can no longer continue (`history-only`, unknown/expired/not-found session) reuses `fallBackToNewSession` once in the same turn when nothing was produced. That path rebuilds the worker prompt from the task, keeps the Coordinator history, updates the journal and drops the dead session id; later turns use the new session id. Only `lastModelError` (runtime/model error events) can trigger it, never a tool result.
4. Memory `save_memory`, `update_memory` and `delete_memory` write a durable receipt keyed by owner + tool + exact params in the same transaction as the document write. A replay of the exact request returns the stored result; a genuinely different request still checks `baseVersion` and returns 409/400.
5. Memory write tools are marked `replaySafe`, so the daemon retries after a transport timeout and returns the retry's truthful result. A non-replay-safe relay timeout, or a replay-safe call whose retries all time out (3 attempts, 10 s each, 0.5 s + 2 s backoff ≈ 32.5 s), reports that the call may already have taken effect instead of a bare failure.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Doubao card left unanswered past 45 s | Card stays answerable; the turn ends waiting; a later message works; answering starts a new turn | `apps/server/test/chief-questions.test.ts` | this change |
| Worker question left unanswered past its runtime park budget | Question parks instead of the tool call timing out | `apps/server/test/worker-ask.test.ts` | this change |
| Runtime budget table and the 70 s default | Doubao/Devin park under 60 s; Gemini/Antigravity/Claude/pi keep 70 s | `packages/shared/test/ask-park.test.ts` | this change |
| Daemon sends its park budget | Ask request carries `parkMs` | `apps/daemon/test/ask-channel.test.ts` | this change |
| Card answered before the park budget | The answer stays in the asking turn, unchanged | `apps/server/test/chief-questions.test.ts` | later: unchanged answer-before-park behavior |
| Runtime cancels a tool call mid-wait | Today the card is skipped and the session dies; this change does not repair that path | `apps/server/test/chief-questions.test.ts` | later: root cause follow-up (any >60 s Doubao tool call) |
| A resumed session answers `session is history-only` | One fresh session is opened through the existing fallback; the turn finishes | `apps/daemon/test/step-pass-loop.test.ts` | this change |
| Same failure on the opener, worker step | New session prompt still carries the original task title, spec and instruction | `apps/daemon/test/step-session-opener-history.test.ts` | this change |
| A tool error text mentions a missing session | No session reset; the turn continues/fails normally | `apps/daemon/test/step-pass-loop.test.ts` | this change |
| A memory write committed but the relay timed out | Retry returns the saved document from its receipt | `apps/server/test/memory-callers-documents.test.ts` | this change |
| Append-style edit (`new_str` contains `old_str`) replayed | Receipt returns the saved document | `apps/server/test/memory-callers-documents.test.ts` | this change |
| Another writer changed the text between base read and retry | Not reported as saved; the edit is rejected as stale | `apps/server/test/memory-callers-documents.test.ts` | this change |
| Memory tools are retryable | `save_memory` / `update_memory` / `delete_memory` declare `replaySafe` | `apps/server/test/chief-tools.test.ts` | this change |
| A non-replay-safe tool times out, or a replay-safe retry window is exhausted | Tool result says the call may already have taken effect | `apps/daemon/test/relay-tool.test.ts` | this change |
| Deleting an already-deleted file without a receipt | Still `409 memory file is already deleted`, unchanged | `apps/server/test/memory-callers-documents.test.ts` | later: unchanged delete guard |
| New daemon with an old server during a rolling deploy | The old server ignores `parkMs` and keeps 70 s; the old failure lasts only until the server update | `apps/server/test/chief-questions.test.ts` | later: release order — server before daemon |
| Old daemon without `parkMs` | Server default 70 s, unchanged | `apps/server/test/chief-questions.test.ts` | later: unchanged default |

## Out of scope

- The Doubao root cause: once a tool call is cancelled at its 60 s limit, that session stays history-only. This change keeps the card wait inside the budget and replaces a dead session, but any other >60 s Doubao tool call can still kill the session; a follow-up must keep long tools inside the runtime budget or make the provider keep the session.
- A durable receipt for every relayed tool: only tools that declare `replaySafe` retry. Other mutating tools get the truthful "outcome unknown" text, not an automatic replay.
- Measuring each runtime's timeout live; the table records the documented defaults and the production measurement, with Devin held conservatively at 60 s until measured.
- Changing the in-server Coordinator's 70 s park window.
- Any UI change to the card.

## Review

- Verdict: CONCERNS
- Plan-SHA256: d73bee7e451a54e4dbc3fd295ae27e4ac418c287add07a3d58b34666f6ef7c8d
- Author-Model: deepseek-v4.1-flash
- Reviewer: pi-review plan pass (fresh context)
- Reviewer-Model: anthropic/claude-opus-5-5
- Findings: 1 worker fresh-session prompt rebuild; 2 memory replay fingerprint vs heuristic; 3 new-daemon/old-server row; 4 narrow session error source; 5 retry-window row and message; plus notes 6 deleted-file guard, 7 evidence line, 8 root cause out-of-scope, 9 review section
- Fix-check: PASS
- Fix-check-Plan-SHA256: d73bee7e451a54e4dbc3fd295ae27e4ac418c287add07a3d58b34666f6ef7c8d
