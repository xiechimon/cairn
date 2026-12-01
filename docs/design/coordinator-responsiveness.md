# Coordinator first reply comes from the model, not from the request — plan, 2026-11-29

## User scenario

Someone opens a project channel, types a question and presses Enter. Their own message appears at once; what they watch for next is the Coordinator's first real words. On the Doubao DeepSeek route a fresh channel answered after 11–15 s, about 5 s of which passed before the ACP session was even open. The 2026-11-28 change (`d685b06e3`) filled that silence with one line derived from the user's own text (`我先核对「…」`). It was rejected: it parrots the request instead of answering it, and the user reads it as filler. This change removes that line end to end and shortens the real gap: the Coordinator's ACP session is reused while it is warm, and the system prompt is sent once per session instead of at the head of every user prompt. It asks for no new account, key or payment, stores nothing new, and changes no layout. Until the model speaks, the existing status row and progress notices are the only feedback; that is the honest state.

## What runs now

1. **Admission and claim.** A composer message becomes one `chief` step and wakes the server and the runner. The step records `createdAt`, `claimedAt` and `finishedAt`; `claimedAt - createdAt` is claim latency. A cold connector hydration is the only known multi-second part of this step, and it runs once per process.
2. **ACP session.** Doubao, Devin, Claude Code and Antigravity Coordinator turns run over ACP on the runner. A session-resumable adapter with `warmSessionIdleMs > 0` parks its process after a clean turn and the next turn reuses it when cwd, model, thinking level, policy, tool digest, MCP digest and credential key all match. A mismatch, a stray MCP call, a late notification or an unfinished tool at `end_turn` terminates the parked process instead. Antigravity was the first harness on this path; the warm pool is now shared by all four.
3. **Prompt.** A new ACP session receives the combined system prompt at the head of its first prompt. A continuation (warm or `session/load`) receives only the user instruction, because the system prompt is already in that session's history. Coordinator turns set this one-shot rule; worker steps keep their old behaviour because their system prompt can carry new per-step metadata. A resume failure falls back to a new session, which sends the prompt again.
4. **First text.** A reply is shown when its message row lands, complete. The page ignores assistant text deltas: while the model writes, the status row (`处理中…` or the current tool verb) is the only live row. A turn's `phase` log line records `prepareMs`, `openMs`, `promptChars`, `firstThinkingMs` and `firstTextMs`, so the next measurement separates our overhead from provider time instead of guessing.
5. **No request-path line.** `apps/server/src/services/first-feedback.ts`, the `chief_ack` row kind, the web mapper branch and their tests are gone. A legacy `chief_ack` row already in a production thread renders nothing, and no new one is written. The prompt's acknowledgement wording is another lane's work and is not touched here.

## Measured gap (production, 2026-11-29 before this change)

Sandbox project `instant-first-reply-1795933`, Doubao `person-deepseek-v4-1-flash-261017`, default thinking, three turns on one channel, `agent-passage chat-latency`:

| turn | POST→step | step→runner claim | runner claim→session open | session open→first model text | first model text on screen |
|---|---:|---:|---:|---:|---:|
| 1 | 0.44 s | 4.0 s (cold connector hydration) | 5 s | 3.3 s | 12.5 s |
| 2 | 0.28 s | 1.2 s | 5 s | 4.9 s | 11.1 s |
| 3 | 0.43 s | 0.5 s | 5 s | 4.9 s | 15.2 s |

The 5 s is process spawn + initialize + `session/load` on every turn. The block after it is provider prefill and thinking; a resumed session was also re-sent the whole Coordinator preamble before each user prompt, so that block carried a repeated multi-thousand-character prefix. Neither is fixed by prompt wording.

## What stays provider-bound

Thinking tokens and the provider's own first-token latency are not ours to move. The after-change measurement reports them separately (thinking first, then text), and the p50 time-to-first-model-text per model is stated with the provider named. Do not add a fake typing indicator, a second fast-model call, or a lower thinking default to hide them; those are not fixes and are out of scope.

## Previous work kept as reference

- 2026-11-27 (`f53c60389`): ack-first prompt wording, generalised `notify_user`, responsiveness middleware.
- 2026-11-28 (`d685b06e3`): the request-path line. Retired by this plan; its measurements remain above.

## Interjections reach the model with the answer-first instruction on every harness

A message sent while a turn runs is absorbed without stopping the turn. The in-server pi Coordinator appends `REMINDER_INTERJECTION` to the newest user message at the next model request (`coordinator/runtime/responsiveness.ts`). Runner-hosted harnesses (Devin, Claude Code, Antigravity, Doubao) take the same text: `fetchSteer` in `services/machines.ts` appends it to the steer content the runner delivers, so the model is told to answer a side question first and then continue. Both paths import the text from `coordinator/interjection-reminder.ts`. A harness without mid-turn steering keeps the message queued until the turn ends and answers it in the next turn.

Research note for the mechanism comparison: `docs/research/coordinator-responsiveness-2026-11-27.md` §3 and §4.
