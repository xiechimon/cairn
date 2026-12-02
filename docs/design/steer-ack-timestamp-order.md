# Steer acknowledgement delivery-time ordering — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Place acknowledged Coordinator mid-turn steers at delivery (`steerSentAt`) time rather than `ackSteer` completion (`nowMs()`) time, preserving `typedAt` | Worker steer ordering (`build-steer.ts`), harness-side ACP queue (`session.ts`), and Coordinator in-server `inputs` (`coordinator-inputs.ts`) | `apps/server/src/services/machines.ts`, `apps/server/src/services/chief-turns.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |

## User scenario

When a user sends an interjection while the Coordinator is running a turn on a harness whose ACP prompt only resolves at `end_turn` after streaming the merged answer (such as Devin CLI), the runner receives the steer before the final merged reply streams, but `POST /api/machine/steer/ack` arrives milliseconds after the final assistant message was stored. Previously `ackChiefSteer` overwrote the steer message's `createdAt` to `nowMs()` at ack time, causing the user's interjection bubble to render below the AI's answer on reload; with this fix the server places the steer at its `steerSentAt` delivery timestamp so the timeline reads chronologically: original prompt → pre-tool update → mid-turn steer → merged reply.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `ackSteer` arrives after merged assistant reply with `steerSentAt` in body | Mid-turn steer renders above the merged assistant reply and keeps original `typedAt` | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| Older runner omits `steerSentAt` in `ackSteer` body (`messageIds` only or empty body) | Server reads `steerPending.sentAt` before deleting the pending row so steer still renders above the merged reply | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| Stale `steerSentAt` earlier than message creation (`current.createdAt`) | `createdAt` clamps to `Math.min(now, Math.max(current.createdAt, steerSentAt))` and never moves backwards before typing time | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
