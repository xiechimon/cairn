# Worker questions reach the owner at once — plan, 2026-12-04

Owner decision 3 of `self-use-convergence.md` (2026-12-04, his reply: "agree with all"): a task's question appears directly in his own conversation and in Needs You. He answers with one click and the same task continues. The Coordinator can see the question but never answers on his behalf. Work started from an abandoned plan (a card forward only) and adds the ownership change, the retired Coordinator wake and the historical rule.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A worker `ask_user` writes one visible structured question card into the main Coordinator conversation at once, carrying the source task, build and request identity and the question text and options unchanged | Changing the worker `ask_user` tool schema | `apps/server/src/services/worker-question-forward.ts`, `apps/server/src/services/owner.ts`, `packages/shared/src/records/message.ts` | `apps/server/test/worker-ask.test.ts` |
| 2 | Attachments already posted by the same step are copied as visible context immediately before that card | Attachments produced after the question opens; copying ordinary assistant prose or tool output | `apps/server/src/services/worker-question-forward.ts` | `apps/server/test/worker-ask.test.ts` |
| 3 | Answering the forwarded card validates once, writes the answer to the original worker question, marks the card answered and resumes the same build; a repeat submit is refused; skipping the card is refused | Letting the Coordinator relay the answer by hand | `apps/server/src/services/thread-message.ts`, `apps/server/src/routes-chief.ts`, `apps/server/src/services/chief-questions.ts`, `apps/server/src/services/chief-question-store.ts` | `apps/server/test/worker-ask.test.ts` |
| 4 | An answer or cancel made in the task thread, a task close and a task stop settle the card too; an owner message typed in the conversation never closes it | Redesigning the task thread transcript | `apps/server/src/services/worker-question-store.ts`, `apps/server/src/services/chief-question-store.ts` | `apps/server/test/worker-ask.test.ts` |
| 5 | A forwarded question without options still renders as a card with the source task above it and no Skip button | Redesigning the card visuals | `apps/web/src/chief/question-item.ts`, `apps/web/src/chief/chief-question.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/api/mappers.ts` | `apps/web/test/chief-forwarded-question.test.ts` |
| 6 | A pending worker question makes the task the owner's at once: it is in Needs You immediately and the task row reads as waiting for him; Needs You shows the task row once, not also the card | Other owner reasons (confirm, review, failed) | `apps/server/src/services/owner-state.ts`, `apps/server/src/services/tasks.ts`, `apps/web/src/board/thread-copy.ts`, `apps/web/src/board/tasks-sections.ts` | `apps/server/test/thread-owner.test.ts`, `apps/web/test/thread-copy.test.ts` |
| 7 | No Coordinator wake for a worker question: the wake trigger and its prompt text are removed, the `needs_you` and `answer_question` tool text says the Coordinator answers only when the owner tells it the answer in chat | The failed and blocked wakes | `apps/server/src/services/owner.ts`, `apps/server/src/services/chief/wakes.ts`, `apps/server/src/services/chief/prompts.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/coordinator-prompts.test.ts` |
| 8 | Questions already pending at deploy follow the same path: the reconciler forwards a missing card on its next pass and cancels a stale unstarted Coordinator wake for it | A separate backfill job | `apps/server/src/services/owner.ts` | `apps/server/test/thread-owner.test.ts` |

## User scenario

A first-time user asks the Coordinator in the main conversation for a prototype. The task produces the prototype, attaches it in its own thread and calls `ask_user` with three options. Before this change the task row said the Coordinator was following up, the Coordinator was woken and could answer for him or relay, and the question reached Needs You only after that turn ended unresolved or after 30 minutes. After it, the main conversation immediately shows the prototype attachment and an answerable question card naming the task, and Needs You lists the task as waiting for him. He picks one option; the same build resumes with that answer. If he answers inside the task thread instead, the main card becomes answered. No account, key or setting is involved. If the answer cannot be delivered the card shows the existing answer error and stays pending.

## IM path

A task created from an IM chat has no separate question channel today: the question reached IM only through the Coordinator wake turn. With the wake gone, the question card reuses the existing card notification: when the owner is away, `announceQuestion` sends the card through the IM away notice, which renders option buttons; a click on a button goes through the IM card-answer handler, which now routes a forwarded card to the task answer path. Known limits, not hidden: the away notice goes to the first ready IM connection's paired chat, not necessarily the chat the task came from, and a question without options is plain text there; a typed reply goes to the Coordinator as a normal message and is relayed only when the owner says so. No new IM mechanism was added.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Question with options | One pending card in the main conversation with the original question and options | `apps/server/test/worker-ask.test.ts` | this change |
| Current-turn attachment before `ask_user` | The attachment is visible immediately above the card | `apps/server/test/worker-ask.test.ts` | this change |
| No current-turn attachment | Only the card; no empty context row | `apps/server/test/worker-ask.test.ts` | this change |
| Answer the card after the worker parked | Worker question answered, card answered, one continuation step pending for the same build | `apps/server/test/worker-ask.test.ts` | this change |
| Repeated click or duplicate submit | The second answer is refused and no second continuation is created | `apps/server/test/worker-ask.test.ts` | this change |
| Answer typed in the task thread first | The card becomes answered and cannot be answered again | `apps/server/test/worker-ask.test.ts` | this change |
| Task closes or stops while the question is pending | The card becomes cancelled instead of staying actionable | `apps/server/test/worker-ask.test.ts` | this change |
| Skip pressed on a forwarded card (stale tab) | Refused with a conflict; the card stays pending | `apps/server/test/worker-ask.test.ts` | this change |
| Owner types a message while the card is pending | The card stays pending; the message goes to the Coordinator | `apps/server/test/worker-ask.test.ts` | this change |
| Several questions in one `ask_user` | Answers reach the worker as labelled text | `apps/server/test/worker-ask.test.ts` | this change |
| Question without options | A card with the source task above it and no Skip | `apps/web/test/chief-forwarded-question.test.ts` | this change |
| Coordinator's own question without options | Still a plain Coordinator bubble | `apps/web/test/chief-forwarded-question.test.ts` | this change |
| Pending question at once | Task is the owner's before the phase flips; no Coordinator step is queued | `apps/server/test/worker-ask.test.ts` | this change |
| Second pending question on the same task | A second card; still no Coordinator step | `apps/server/test/thread-owner.test.ts` | this change |
| Task row while the worker still runs and asks | The row says it waits for the owner (the "Needs you" and "Answer" wording), not "Working on it" | `apps/web/test/thread-copy.test.ts` | this change |
| Needs You listing | The task appears once as waiting for the owner, with the question text | `apps/server/test/chief-router-tools.test.ts` | this change |
| Historical pending question at deploy | Gets its card on the next reconcile pass; the owner is not notified twice | `apps/server/test/thread-owner.test.ts` | this change |
| Coordinator prompt and tool text | No question-wake text; `answer_question` only on the owner's word in chat | `apps/server/test/coordinator-prompts.test.ts` | this change |
| IM button click on a forwarded card | The click answers the task once through the same path as the web card | `apps/server/test/im-core.test.ts` | later: needs a paired IM chat; only the owner can pair one, so this is reported as unwalked |

## Real-model verification

Run the isolated verify stack with a real session model configured (never the owner's production or his Coordinator chat), create a real task from the Coordinator main conversation, have the task attach an HTML prototype and call `ask_user`, then click an option on the card in the main conversation. Evidence is the screenshots of the pending card with its attachment, the task in Needs You and the resumed build, plus the live rows showing the answered worker question and one new session step for the same build. The commit trailer names the real provider and model and the evidence location.
