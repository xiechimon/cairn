# An event-turn reply the owner never sees is caught before the turn ends — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One server rule, `eventReplyUnseen` (`apps/server/src/services/chief/steps.ts`), says when the owner sees none of an event turn's plain text while `notify_user` and `ask_user` still reach them: a `[wake:…]` turn that is not an IM turn, not a settle turn (its text is promoted to a notice), not the owner's (`isOwnerTurn`), on a normal conversation (not memory, digest or background), and not a mail, untrusted action-proposal, memory-edit or IM-bound task wake. The in-server runtime gets it with the claimed turn. When such a turn ends with text, no `notify_user` or `ask_user` has succeeded in it and no owner message has joined it, the runtime continues the turn once with a reminder: the reply was not shown, only those calls reach the owner, and nothing may be claimed as told unless one succeeded. The model then sends the notice or ends without text | Coordinators that run on a runner (the daemon's MCP path); the system prompt; what the owner sees (event-turn text stays hidden, no new kind of notice, no promotion of the text); a second reminder when the model writes text again after the first | `apps/server/src/services/chief/steps.ts`, `apps/server/src/coordinator/index.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/runtime/turn.ts`, `apps/server/src/coordinator/runtime/responsiveness.ts` | `apps/server/test/coordinator/unseen-reply.test.ts` |
| 2 | A message the runtime itself appends to continue a turn (the cut-off retry and the reminder of row 1) belongs to the run that appended it: it gets no interjection reminder, does not make the turn the owner's, and the input replay after the mirror attributes it to that run's step instead of failing the turn with "Coordinator replay has unknown ownership" (which every in-server cut-off retry did before) | Owner messages that join a turn, which keep their reminder and their receipt-based ownership | `apps/server/src/coordinator/runtime/responsiveness.ts`, `apps/server/src/coordinator/runtime/input-replay.ts` | `apps/server/test/coordinator/unseen-reply.test.ts` |

## User scenario

Someone installs Cairn today, asks the Coordinator for three prototype directions of a screen, and goes on with their day. The task asks which direction to take and wakes the Coordinator, which looks at the work and ends its turn with "the question card is already in the conversation; pick one". That turn was started by an event, and the conversation does not show an event turn's text, so nothing arrives and the task waits for a choice nobody was asked. After this change the runtime catches that ending, tells the model its reply was not shown and that only `notify_user` or `ask_user` reach the person, and the model sends the notice or question (or, when the person does not need to know, ends without text). The person gets one notice with the three directions, as if the model had called the tool the first time. Nothing changes for them when the model already sent a notice, when they joined the turn with a message of their own, or for a finished task's result, whose text Cairn already turns into a notice. Failures stay as they were: a notice that fails shows its error to the model, and if the model still ends with text after the reminder, that text stays hidden.

## Measured before the fix

Production, 2026-11-27 to 2026-12-04, read through `agent-passage api --target prod GET`. 60 task-watch wakes (`[wake:wake] provenance=watch:`) and 30 gate wakes ran; 26 and 10 of them sent no notice or question. Of those 36:

| Class | Turns | What happened |
|---|---|---|
| Shown after all | 3 | An owner message joined the turn, so its text was shown |
| Failed before replying | 2 | The runner exited or the provider returned 401 |
| Correctly silent | 27 | 9 gate turns on probe tasks or tasks already archived; 18 task-watch turns that answered the worker's question themselves and closed with a line of narration nobody needed |
| Meant to tell, wrote plain text | 3 | `5hgIGmqRMoFwGySyts-vr` (12-01, in-server): prototype images and a line saying they had been sent, with no call; `322CuITYdauEt-YHo4TRP`; `6Q9ZjoVTIu8uY6Ts79szM` |
| Tried the notice path and failed | 1 | `UDlGklRH5N8Weqd7PolA9` (11-29, runner): `notify_user` timed out in the runner relay ("may already have taken effect"), the model did not retry and ended with an unseen restatement |

The same shape shows outside these two kinds: four failed-task wakes on 12-02 (`vMeD0g9w--unsxtziT9XE`, `XxixPqe9JGesxuO_VCvYW`, `P28gs9WScUcRg6x2rCnYH`, `llcLR2mBaWRbaO9p8ZPIf`) archived or restarted the owner's tasks and said so only in hidden text.

Causes: the conversation hides event-turn text by design; the model writes its closing reply to the owner anyway; the system prompt says it in one sentence (`[wake:…] turns are unseen by the user`) and nothing at the end of the turn checks it, except the settle promotion added on 12-03. Most of the window ran on runner Coordinators and on the needs-input wake that Phase 2 removed; since 12-01 the in-server runtime runs these turns.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A gate wake ends with text and no notice | The runtime continues the turn once with the reminder; the notice the model then sends reaches the owner and the turn ends done | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |
| `notify_user` fails (its result is an error) and the turn ends with text | The error is in the tool result the model reads, the notice does not count as sent, and the reminder fires | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |
| A notice reached the owner earlier in the turn, then the model writes text | No reminder; one notice, as before | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |
| A settle wake ends with text only | No reminder; the text is promoted to a notice, as before | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |
| An owner message joins the event turn and the model answers it in text | No reminder; the answer is shown under the owner's message | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |
| The model's reply is cut off at the length limit in an event turn | The retry message is not read as a new owner message (no interjection reminder, the turn stays an event turn), and the turn ends done instead of failing on replay | `apps/server/test/coordinator/unseen-reply.test.ts` | this change |

## Real-model verification

Checked with the self-use harness (`eval/self-use/harness.ts`: a real Cairn server and the in-server Coordinator on Anthropic `claude-sonnet-5-5`) and a scratch probe that seeds one task directly and enqueues its wake through the real code: a confirm-gate wake with three prototype directions to choose from (`wakeFacts('gate', …)`), a worker hand-back that needs the owner to pick a payment provider (`enqueueWorkerHandBackWake`), a failed task whose provider rejected image input (`enqueueOwnershipWake(…, 'failed')`), the needs-input relay wake that Phase 2 retired (its prompt text sent again, since it is the wake behind `5hgIGmqRMoFwGySyts-vr`), and a gate whose task has already moved on to building, where silence is right. 48 trials ran on the parent (`44cb1d1f5`; the owner-turn change that landed since only touches turns an owner message joined) and 48 with this change, about 1.4 USD in all.

| Wake | Parent: reached the owner | This change: reached the owner | Reminder fired |
|---|---|---|---|
| Gate, three directions | 7 of 7 | 7 of 7 | 0 |
| Hand-back, pick a provider | 7 of 7 | 7 of 7 | 0 |
| Failed task | 3 of 7 | 7 of 7 | 4, and all 4 then sent the notice |
| Needs-input relay (retired wake) | 14 of 20 | 19 of 20 | 6, and 5 then sent the notice or question |
| Gate already moved on (silence is right) | 0 of 7 notices | 0 of 7 notices | 7, and all 7 then ended without a notice |

On the parent the turns that missed ended with text such as "the question card is already in the conversation" or a full failure report that asked the owner to act if it happened again, and none of it was shown. With this change every turn ended done, and the one miss ended without text after the reminder. A first run of this change without row 2 failed every reminded turn with "Coordinator replay has unknown ownership"; it is not counted above.
