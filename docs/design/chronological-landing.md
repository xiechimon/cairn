# Messages land in the order they happened — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A Coordinator reply's text row and the tool-call rows of the same model call are stamped with the time the model finished writing it (`timestamp + durationMs`), the text first, so a message the owner sent while it was being written sits above both | Thinking and model-call rows (they keep the call's start time); a tool call's own `startedAt`; task-run transcripts | `apps/server/src/coordinator/runtime/mirror.ts` | `apps/server/test/coordinator/mirror-store-identity.test.ts` |
| 2 | An owner message keeps the time it was sent: a message queued behind a running turn is no longer restamped to the next turn's claim time, and a steered message is no longer restamped to when the model read it | The steer acknowledgement protocol (`steerSentAt` still fences the pending steer) | `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/chief-turns.ts`, `apps/server/src/services/coordinator-inputs.ts`, `apps/server/src/coordinator/runtime/input-receipts.ts`, `apps/server/src/services/im/core.ts` | `apps/server/test/chief-queue-steer-stop.test.ts`, `apps/server/test/im-core.test.ts` |
| 3 | On the web, a message that waits for its own turn no longer ends the turn it was sent during. The running turn keeps its lookup tags, machine marks, task cards, quiet-turn hiding and notice-restatement hiding until the first row of the message's own turn, where the restamp used to put the message. A message with no turn of its own that sits between two rows of one turn keeps that turn's tags, machine marks and cards | A steered message still ends the notice and quiet-turn state where it sits, so its reply is never hidden; thinking of a turn that fails after such a message (`dropThinkingOfFailedTurns` still splits at the message); rows without native step ids, which behave as before | `apps/web/src/api/mappers.ts`, `packages/shared/src/coordinator-identity.ts` | `apps/web/test/mappers-chief.test.ts` |

## User scenario

The owner sends "what tasks are running?" from WeChat and, a second later, "and what time is it?". WeChat shows both questions, then both answers, in the order they happened. Before this change the web showed question 1, answer 1, question 2, answer 2: the second question was restamped to the second turn's start, and the first answer carried the time the model started writing it, 18 ms before the second question arrived even though it finished 18 s later. After this change the web shows the same order as WeChat. A message typed on the web while a reply is being written behaves the same way.

Newcomer first: nothing to set up; the order is visible the first time two messages are sent close together.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A second message sent while the first reply is being written | Question 1, question 2, answer 1, answer 2 | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| A reply that says what it will do and calls a tool in the same model call | The text sorts before its tool call, so the tool chip stays with the answer that follows, as before | `apps/server/test/coordinator/mirror-store-identity.test.ts` | this change |
| A message sent while a reply that calls tools is streaming | The message sits above that call's text and its tool calls, so the chips stay with that reply | `apps/server/test/coordinator/mirror-store-identity.test.ts` | this change |
| A reply's model call has no recorded duration | The reply keeps the start time, as before | `apps/server/test/coordinator/mirror-store-identity.test.ts` | this change |
| A steered message the model reads mid-turn | It stays where it was sent; the text the model wrote before reading it stays above it when that text finished first | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| A steered message consumed by the native runtime | Keeps its send time; consuming it changes no timestamp | `apps/server/test/coordinator-inputs.test.ts` | this change |
| Streaming text is still committed against the model call it belongs to | Live deltas reset only when a new model call starts | `apps/server/test/coordinator/mirror.test.ts` | this change |
| A second message sent after a lookup finished and before the first reply is written | The message sits above the reply, and the reply keeps its lookup tags | `apps/web/test/mappers-chief.test.ts` | this change |
| A web message whose own turn has started but has written nothing yet | The earlier reply keeps its lookup tags; they do not flicker off until the new turn writes | `apps/web/test/mappers-chief.test.ts` | this change |
| A message sent while a quiet event turn runs | The rest of the quiet turn stays hidden; the message's own reply shows | `apps/web/test/mappers-chief.test.ts` | this change |
| A web message queued behind a quiet event turn that runs first | Its own reply shows | `apps/web/test/mappers-chief.test.ts` | this change |
| A message sent between a notice and the closing restatement of the same answer | The restatement stays hidden, as it does without the message | `apps/web/test/mappers-chief.test.ts` | this change |
| A message steered into a quiet event turn | The reply written after it shows | `apps/web/test/mappers-chief.test.ts` | this change |
| A WeChat turn claimed in the same millisecond the previous turn finished, and the new turn writes nothing | The previous answer (and its chart or diff) is not sent to the chat again: when an earlier turn of the thread ended at the claim, only rows stamped after the claim count as this turn's | `apps/server/test/im-core.test.ts` | this change |
| Text, thinking and model-call rows of a native turn | Each names the step that wrote it; tool rows and rows from other runtimes name none | `packages/shared/test/coordinator-identity.test.ts` | this change |

## Real-model verification

`eval/im-delivery/run.ts --cases burst,single` (since replaced by `eval/self-use/wechat.ts`) on `opencode-go/iceman-contributor-free` (the model the production Coordinator uses), three trials each, 2026-12-03. The burst case sends a second WeChat message while the first turn runs and checks that, in the order the web shows, the second message sits above the first turn's final answer. The single case sends one message and expects one reply.

| Code | Burst | Single |
|---|---|---|
| Parent | 0/3 (the second message was shown below the first answer every time) | 3/3 |
| This change | 3/3 (both messages answered, second message above the first answer) | 3/3 |
