# Instant first reply from the model itself — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Delete the request-path parroted line and its ack row, schema, web rendering and tests; rewrite the responsiveness plan and retire the name | `<talking>`/`<responsiveness>` prompt text, greeting behaviour, `notify_user`/`ask_user`, IM receipts | `apps/server/src/services/first-feedback.ts`, `apps/server/src/services/chief.ts`, `apps/server/src/services/chief-turns.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/coordinator/runtime/turn.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `packages/shared/src/records/message.ts`, `apps/web/src/api/mappers.ts`, `docs/design/coordinator-responsiveness.md`, `scripts/doc-retired-terms.json` | `apps/server/test/coordinator/no-first-echo.test.ts`, `apps/web/test/chief-ack-retired.test.ts` |
| 2 | Reuse a parked ACP session across Coordinator turns for Doubao and Devin; keep model/auth/cwd compatibility and cwd locking | Antigravity behaviour beyond the shared code path, Claude Code's own backend, model routing, tool lists, one-shot steps, `freshSession` turns | `apps/daemon/src/backend/acp.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/acp-warm-coordinator.test.ts` |
| 3 | Send the Coordinator system prompt only when an ACP session is new, not on continuations | Worker/build system prompts, Antigravity, prompt content | `apps/daemon/src/step-session-opts.ts`, `apps/daemon/src/backend/acp.ts`, `packages/shared/src/agent-backend.ts` | `apps/daemon/test/acp-warm-coordinator.test.ts` |
| 4 | Record per-turn phase timings and keep the production `chat-latency` probe; prove p50 before/after per model | Any UI change, new setting, or latency-hiding tunable | `apps/daemon/src/runner.ts`, `apps/daemon/src/step-pass-loop.ts`, `apps/daemon/src/step-pass-events.ts`, `scripts/ops/agent-passage.mjs` | `apps/daemon/test/step-phases.test.ts` |

## User scenario

Someone who installed Cairn today opens a project channel, types a question and presses Enter. Their own message appears at once, then they watch an empty thread. On the Doubao DeepSeek route the first real text currently arrives after 11–15 s: about 5 s pass before the ACP session is even open, and the model's first text comes 3–5 s after that. The earlier request-path line (`我先核对「…」`) fired at ~1.2 s but only parroted the user's own words, and the owner rejected it. This change removes that line end to end and makes the real first text arrive sooner by reusing a warm ACP session and not re-sending the whole Coordinator preamble on every continuation. It asks for no new account, key or payment, stores nothing new, and changes no layout. When the model is slow the existing status/progress rows still show work; when it fails the failure notice still appears.

## Why

Measured on production (`agent-passage chat-latency`, sandbox project `instant-first-reply-1795933`, Doubao `person-deepseek-v4-1-flash-261017`, default thinking), three turns on one channel:

| turn | POST→step | step→runner claim | runner claim→session open | session open→first model text | first model text on screen |
|---|---:|---:|---:|---:|---:|
| 1 | 0.44 s | 4.0 s (cold connector hydration) | 5 s | 3.3 s | 12.5 s |
| 2 | 0.28 s | 1.2 s | 5 s | 4.9 s | 11.1 s |
| 3 | 0.43 s | 0.5 s | 5 s | 4.9 s | 15.2 s |

The 5 s before "continue session" is the daemon's ACP open path (process spawn + initialize + `session/load`), paid on every Doubao turn because only Antigravity is warm-eligible today (`apps/daemon/src/backend/acp.ts`). The next block is provider prefill + thinking: a resumed session is re-sent the whole Coordinator system prompt at the head of every user prompt (`sessionPrompt = combinedSystemPrompt + prompt` for every non-Antigravity ACP harness). Neither number is redeemable by prompt wording; both are in our control.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Second turn in the same channel | No 5 s spawn; first text starts as soon as the model answers | `apps/daemon/test/acp-warm-coordinator.test.ts` | this change |
| Different project/model/thinking level or credential in the same cwd | Fresh process; no cross-account reuse | `apps/daemon/test/acp-warm-coordinator.test.ts` | this change |
| User stops the turn or a late tool notification arrives while parked | Parked process terminates; next turn spawns clean | `apps/daemon/test/acp-warm-coordinator.test.ts` | this change |
| First turn of a thread (nothing parked yet) | Cold spawn as today; the preamble is sent once | `apps/daemon/test/acp-warm-coordinator.test.ts` | this change |
| Session resume fails and the runner falls back to a fresh session | Preamble is sent again with the replayed history | `apps/daemon/test/acp-warm-coordinator.test.ts` | this change |
| Legacy `chief_ack` row already in a thread (production history) | Renders nothing; no new rows are written | `apps/web/test/chief-ack-retired.test.ts` | this change |
| Composer message while a turn is running (steer) | No ack row; steered model text streams as today | `apps/server/test/coordinator/no-first-echo.test.ts` | this change |
| IM/MCP/event turn | Unchanged; the request-path line was never armed there | `apps/server/test/coordinator/no-first-echo.test.ts` | this change |
| Model is slow or the provider queues | Existing status/progress rows remain; no invented text | `apps/daemon/test/step-phases.test.ts` | this change |

## Out of scope

- A second model call, a fast-model ack, a fake typing indicator, or any tunable that only hides latency.
- Changing the Coordinator prompt, tool schema, model routing or thinking defaults.
- Visible UI changes: none. The existing progress/status rows stay as they are.
- Worker-step session behaviour beyond the shared warm-session mechanism.
- `eval/**`.

## Verification

Production sandbox project, `chat-latency --turns 3`, same message before and after; waterfall page at `~/Pictures/cairn-review/instant-first-reply/index.html`; p50 time-to-first-model-text per model; echo-line screenshot; landed SHAs in the mini deploy.
