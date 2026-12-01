# Coordinator turn: task lines inside the turn, and a working row that says what it is doing — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A task the Coordinator creates is shown inside the message of its own turn — the reply, the working row, or (when the turn stopped to ask a question) the question card — never as a bare row above the reply it belongs to; a card only keeps a row of its own when its turn has no message at all | Which task count or wording a task line shows; the task's own thread; report placement when the turn has a reply | `apps/web/src/chief/chief-task-refs.ts`, `apps/web/src/chief/chief-message-rows.tsx` | `apps/web/test/chief-task-refs.test.ts` |
| 2 | An owner message renders its markdown from the first paint, including while it is still being sent, so a numbered or bulleted draft never flips from plain text to a list | The composer's own list markers and mirror; editing or rewind of a sent message | `apps/web/src/chief/outbox.ts` | `apps/web/test/chief-outbox.test.ts` |
| 3 | The working row says what the Coordinator is doing and for how long next to the typing dots instead of hiding that line in a hover tooltip | Reply text streaming; the status mark beside the header; the step count or trace control | `apps/web/src/components/chat/live-row.tsx`, `apps/web/src/chief/chief-message-rows.tsx` | `apps/web/test/chief-live-row.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator to fix two things and watches the chat while it works. Before this change, a task line could appear on its own above a reply that had not arrived yet, and a question the Coordinator asked was followed by a task line that looked like it belonged to nothing; once the answer arrived the line jumped into the reply. A message that began with `1.` and `2.` first showed as one run-on line and only turned into a list after the server echoed it back. The waiting state was three pulsing dots with no words. Now the task lines sit inside the Coordinator's message for that turn, a sent message is a list from the first frame, and the dots carry the current activity and elapsed seconds. Nothing here needs a setting, an account or a key, and a failed turn keeps showing the same failure row as before.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A turn creates a task and then asks a question, so no reply and no working row exist yet | The task line sits inside the question card, not as a row between the card and the input | `apps/web/test/chief-task-refs.test.ts` | this change |
| A task is created before its reply text lands | The line hangs on the working row and moves into the reply, never shown twice | `apps/web/test/chief-task-refs.test.ts` | this change |
| A wake turn creates a task and has no message of its own | The card keeps a row of its own, as before | `apps/web/test/chief-task-refs.test.ts` | this change |
| A task the page cannot describe yet (no title or phase loaded) | The card folds into the turn's message and appears when the task read lands, instead of flashing a bare row | `apps/web/test/chief-task-refs.test.ts` | this change |
| A message is sent with `1.` `2.` lines and the server echo is slow | The bubble is a list immediately and stays one when the echo lands | `apps/web/test/chief-outbox.test.ts` | this change |
| A turn runs longer than a minute | The working row shows the activity and `1m 5s`, updating each second | `apps/web/test/chief-live-row.test.ts` | this change |
| A blocked or waiting turn | The existing blocked text still replaces the dots and no elapsed line is shown | `apps/web/test/chief-live-row.test.ts` | this change |
| Reduced motion, 390px and dark | The line stays one row and the label truncates; no growth animation | `apps/web/e2e/chat-text-column.spec.ts` | later: visual pass on the same change |
