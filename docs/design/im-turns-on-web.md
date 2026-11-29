# IM turns in the Coordinator chat — record, 2026-11-29

## Boundaries

In:

1. A paired inbound IM message (WeChat, Telegram, Slack, iMessage) becomes the owner's own transcript row in the Coordinator thread, linked to the turn it opened, so the chat shows the question.
2. That row carries the sender's words and its inbound files as attachment tiles.
3. An IM turn's reply is no longer treated as a silent event turn, so the answer shows in the chat, in search and in the run trace.
4. Existing IM turns are backfilled once from `step.ownerSaid` and the attachment lines in `step.prompt`.
5. The channel is named in one small marker above the bubble (`来自微信` / `via WeChat`); the run trace labels the row the same way.

Out:

- Outbound IM replies, dedupe and pairing are unchanged.
- No new IM platform; the settings page is unchanged.
- Task and thread transcripts are unchanged: IM turns exist only in the Coordinator thread.
- No live iMessage check; the production round trip uses the connected WeChat channel.
- The prompt echo rows that feed the model stay in the transcript and stay hidden from readers.

Areas: `apps/server/src/services/im/`, `apps/server/src/services/im-transcript-backfill.ts`, `apps/server/src/services/{search,run-trace,memory-corrections}.ts`, `apps/server/src/coordinator/runtime/seed.ts`, `apps/web/src/api/mappers.ts`, `apps/web/src/chief/`, `apps/web/src/fixtures/records.ts`, `apps/web/src/runs/run-trace.tsx`, `packages/shared/src/{im,chief-message-text,run-trace}.ts`.

## User scenario

Someone who talks to Cairn over WeChat asks a question from the phone and gets an answer there. Later they open Cairn on a laptop or phone: the same question sits in the Coordinator thread as their own message, with `来自微信` above it and any photo they sent as a tile, and the answer sits below it. Nothing about pairing, the phone or the channel has to be configured again; the row is read from the thread they already have. If the channel is disconnected, the past rows stay readable.

## Scope

1. Each paired inbound message writes one transcript row `im-<platform>-<stepId>[-n]` with origin `user`, the sender's words and `![file](attachment:<storage key>)` lines for files.
2. The row is added to the turn's `ownerMessageIds`, so a turn that also receives a web message is still mixed and IM stops replying to that turn.
3. A wake prompt whose provenance starts `im:` is not a silent event turn; other wakes keep their silence.
4. A one-time data migration backfills one row per past IM turn and links it to its step; the Coordinator seed ignores `im-` rows because the inbound prompt already carries the message.
5. The chat, search and the run trace read the same rows; the marker and the trace verb come from the row id, not from a new column.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Paired text message | Their words as an owner bubble with the channel marker | `apps/server/test/im-core.test.ts`, `apps/web/test/chief-im-turns.test.ts` | this change |
| Two messages before the turn starts (coalesced) | Two bubbles, one turn, both linked | `apps/server/test/im-core.test.ts` | this change |
| Photo or file with no text | One attachment tile, no empty bubble | `apps/server/test/im-core.test.ts`, `apps/web/test/chief-im-turns.test.ts` | this change |
| Failed download (`dataBase64: null`) | Row with only the text; dropped count stays in the prompt | `apps/server/test/im-core.test.ts` | this change |
| Image-only turn from before this change | Backfilled tile from the stored attachment | `apps/server/test/im-transcript-backfill.test.ts` | this change |
| Turn from before `ownerSaid` existed | Backfilled words read from the prompt without its scaffolding | `apps/server/test/im-transcript-backfill.test.ts` | this change |
| Backfill runs twice or over a non-IM turn | Nothing new is written | `apps/server/test/im-transcript-backfill.test.ts` | this change |
| Turn also received a web message | IM reply is suppressed (mixed), both bubbles show | `apps/server/test/im-core.test.ts` | this change |
| Scheduled or watch wake | Assistant narration stays hidden as before | `apps/web/test/chief-im-turns.test.ts`, `apps/server/test/search-messages.test.ts` | this change |
| Search query matches the question or the answer | Both rows are found | `apps/server/test/search-messages.test.ts` | this change |
| Old thread is seeded into a fresh runtime | The `im-` row is not duplicated into the model context | `apps/server/test/coordinator/seed.test.ts` | this change |
| Run trace opens the IM turn | Input row is named `来自微信` with the owner's text | `apps/server/test/im-core.test.ts`, `apps/web/e2e/chief-im-turns.spec.ts` | this change |
| 1440px and 390px, light and dark | Marker and both turns visible, no horizontal scroll | `apps/web/e2e/chief-im-turns.spec.ts` | this change |

## Out of scope

- Historical turns whose prompt predates the `provenance=im:` shape stay as they are.
- Group-chat sender names are not shown; the marker names the platform only.
- Rewind, withdraw and reply-to-message on an IM row keep the behaviour every owner row has.
