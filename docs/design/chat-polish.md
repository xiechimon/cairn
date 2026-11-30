# Chat polish, direction 2 `收紧` — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Reply bubble text, the typing dots and composer text start 16px inside their surface; bubbles pad `8px 16px` | Bubble fills, radius, widths | `apps/web/src/components/chat/message-bubble.tsx`, `apps/web/src/components/chat/live-row.tsx` | `apps/web/e2e/chat-text-column.spec.ts` |
| 2 | Owner tail tip lands on the column edge and the rounded bottom-right corner stays round under it | Tail size, colours | `apps/web/src/components/chat/message-bubble.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/detail/transcript.tsx` | `apps/web/e2e/chat-text-column.spec.ts` |
| 3 | Chat text in bubbles and both composers runs on a 22px line | Font face and size | `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/detail/composer.tsx`, `apps/web/src/chief/chief-message-rows.tsx` | `apps/web/e2e/chat-text-column.spec.ts` |
| 4 | Bubble lists indent 20px (24px with two-digit numbers) and hang; composer list markers lose their chip and wrapped draft lines hang at the marker | Markdown parsing, list continuation keys | `apps/web/src/detail/chat-markdown.tsx`, `apps/web/src/overlay/mention-highlight.tsx` | `apps/web/e2e/chat-text-column.spec.ts`, `apps/web/test/mention-highlight.test.ts` |
| 5 | The typing bubble is a one-line reply's size on the reply fill and joins the reply above it 2px below with joined corners; multi-bubble replies keep the joined corner on the correct side | Status mark, queue and quota notices | `apps/web/src/components/chat/live-row.tsx`, `apps/web/src/chief/bubble-runs.ts`, `apps/web/src/detail/chat-markdown.tsx` | `apps/web/test/bubble-runs.test.ts`, `apps/web/e2e/chat-text-column.spec.ts` |
| 6 | Stop and send weigh the same (one 28px box, 10px stop square, 18px send glyph) and centre on the last line of text, in both composers and on narrow widths | Composer shadow, ring, padding, radius | `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/detail/composer.tsx` | `apps/web/e2e/chat-text-column.spec.ts` |

## Newcomer

Someone who installed Cairn today meets this in the Coordinator conversation and the task thread: the bubbles, the typing bubble and the composer they type into. Nothing asks them for an account, key or payment, and nothing is stored. They need to know nothing new; the text simply lines up, a numbered list they type keeps its numbers clear, and the stop and send buttons look like one pair. Failure looks like today: a misaligned line, never a lost draft.

## Why

The owner's audit of the conversation (17 findings, `chat-ui-review/audit.md`) showed three text starts (14, 16 and 12px), two line heights (20 and 22), list numbers sitting over wrapped text, a typing pill smaller and greyer than a reply, the tail pushing past the column, and a heavy stop next to a light send. He picked direction 2 `收紧` and added `1. 序号底下是空的` and `停止和发送两个按钮一样重，并和最后一行字对齐`; the composer frame stays as it is (`输入框这边我觉得没毛病，不用改，里面的东西可以改`).

## User scenario

When you ask the Coordinator two numbered questions and it answers with a numbered list while it is still working, every line of its reply, the typing bubble under it and the text you type next all start on one line; a long item wraps under its own text, never under its number, both in the bubble and in your draft; and the stop and send buttons beside your draft sit on its last line at the same weight.

| Situation | What you see | System | Wait and cost |
|---|---|---|---|
| A reply then the Coordinator keeps working | Typing bubble 2px under the reply, corners joined | Typing row joins the reply run | None |
| A queue or quota wait | The blocked notice stands on its own | Blocked typing never joins | None |
| You type `1. ` and a long line | Wrapped lines start under the text after `1. ` | Hanging text indent measured from the mirror | None |
| A three-line draft | Stop and send centre on the third line | Buttons align to the row end | None |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Typing after a reply in the same turn | Joins at 2px with the small corner | `apps/web/test/bubble-runs.test.ts` | this change |
| Typing that carries a blocked notice | Does not join the run | `apps/web/test/bubble-runs.test.ts` | this change |
| Typing straight after the owner's message | Stands alone with full corners | `apps/web/test/bubble-runs.test.ts` | this change |
| Long unbroken string in a list item | Wraps inside the item's text column | `apps/web/e2e/chat-text-column.spec.ts` | this change |
| Composer list with nested and top-level markers | Hangs at the widest marker, nested included, so no wrapped line sits under any marker | `apps/web/e2e/chat-text-column.spec.ts` | this change |
| Composer marker styling | Plain secondary ink, no fill or radius | `apps/web/e2e/chief-composer-list.spec.ts`, `apps/web/test/mention-highlight.test.ts` | this change |
| Stop and send in light and dark at 1440 and 390 | Same box, centred on the last line | `apps/web/e2e/chat-text-column.spec.ts` | this change |
| A spec brief card list, which shares the bubble list | 20px indent like a reply list | `apps/web/e2e/spec-brief-card.spec.ts` | this change |
