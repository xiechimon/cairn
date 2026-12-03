# Close a question card when the owner writes past it — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | An ordinary owner message that picks no option closes every pending choice card in the same thread and project (status `cancelled`, closed-by-message reason); the next turn's prompt names the closed questions and tells the Coordinator to judge whether the message answered them | Approval cards and proposal cards stay open; exact option labels still answer as before; messages from other projects leave the card alone | `apps/server/src/services/chief-question-store.ts`, `apps/server/src/services/chief-questions.ts`, `apps/server/src/services/chief/messages.ts`, `packages/shared/src/agent-text.ts` | `apps/server/test/coordinator-parked-question.test.ts` |
| 2 | A one-time boot cleanup closes pending choice cards that a later owner message already wrote past | Cards with no later owner message; approvals and proposals | `apps/server/src/services/chief-question-store.ts`, `apps/server/src/index.ts` | `apps/server/test/coordinator-parked-question.test.ts` |
| 3 | The closed card leaves the composer and shows a "Replied in chat" receipt instead of "Skipped" | Receipt layout and skipped-card wording | `apps/web/src/chief/question-answered-line.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/chief-home-questions.spec.ts` |

## User scenario

A newcomer asks the Coordinator for a board hint; it asks "which style?" with three option cards. Instead of clicking, they type "just use the badge next to the title". Before: the card stays pending above the composer forever. After: the card closes with a "Replied in chat" receipt, and the Coordinator reads the typed reply as the answer, or handles it as a new request and asks again only if it still needs the answer. No accounts or keys are involved; if the turn fails, the card is still closed and the reply stays in the thread.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Owner types a reply while the turn still waits on the card | Card closes; the waiting turn resumes with the closed-by-message reason | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| Owner types after the card was parked | Card closes; the next turn's prompt names the question and says the card was closed | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| A late click on the closed card | 409, the card stays closed | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| Message in another project of the same thread | That project's card stays open | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| Two open cards in one thread | Both close | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| Cards left pending by older versions | Boot cleanup closes them once | `apps/server/test/coordinator-parked-question.test.ts` | this change |
| Reload after the card closed | No card in the composer; "Replied in chat" receipt in the transcript | `apps/web/e2e/chief-home-questions.spec.ts` | this change |

## Real-model verification

Run on 2026-12-03 against `opencode-go/iceman-contributor-free` through the real Coordinator runtime, with a parked three-option style card:

- Own-words reply (Chinese for "just use the badge next to the title, it is visible at a glance"): the card closed with the closed-by-message reason, the turn finished, and the model took it as the answer (it replied that it noted the badge-next-to-the-task-title style).
- Unrelated reply (Chinese for "never mind that, show me which tasks failed today"): the card closed, the turn finished, and the model handled the new request (`todos` with `phase=failed`) without forcing the old question.
