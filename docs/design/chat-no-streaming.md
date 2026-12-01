# Coordinator replies appear whole, and interjections are answered first — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The web page stops rendering streamed Coordinator text: the live text store, the typing robot row and the open-fence code and diagram faces are deleted; a reply shows when its message row lands | The wire still carries `text_delta` for other clients; the thinking stream; tool and WorkTrace rows | `apps/web/src/api/mappers.ts`, `apps/web/src/api/sse.ts`, `apps/web/src/chief/use-chief-surface.ts`, `apps/web/src/board/use-thread-chat.ts` | `apps/web/e2e/chief-live-stability.spec.ts` |
| 2 | Runner-hosted harnesses receive the answer-first reminder with every steer, the same text the in-server pi Coordinator gets | Harnesses without mid-turn steering keep queueing the message until the turn ends | `apps/server/src/services/machines.ts`, `apps/server/src/coordinator/interjection-reminder.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator a question and watches the chat. Before this change the answer typed itself out word by word; now the status row shows that work is under way and the whole reply appears at once when it is ready. They need no setting and no account for this. If the reply fails they see the same error row as before.

The same person sends a second and third message while the first turn is still running, on a runner-hosted harness such as Devin. Before this change those messages were handed to the model as bare text with no instruction to answer them first, so nothing replied until the turn ended and one reply covered all three. Now each message arrives with the instruction to answer a side question briefly first and then continue, and the turn is not stopped.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Text deltas arrive while the turn runs | No reply bubble; the status row stays; the reply appears whole when its row lands | `apps/web/e2e/chief-live-stability.spec.ts` | this change |
| Deltas arrive while the reader has scrolled up | Position holds; the jump button marks the new reply when its row lands | `apps/web/e2e/chief-home-follow-send.spec.ts` | this change |
| Task side-panel or thread reply while running | Working row only; the full reply when it lands | `apps/web/e2e/chief-task-ref-grow.spec.ts` | this change |
| Reply with code or a diagram | Complete, highlighted and drawn when it lands | `apps/web/e2e/chat-code-highlight.spec.ts` | this change |
| Interjection to a runner-hosted harness mid-turn | The model receives the text plus the answer-first reminder | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| Interjection to a harness without mid-turn steering | The message waits for the turn to end | `apps/server/test/chief-queue-steer-stop.test.ts` | later: needs a per-harness decision from the owner |
