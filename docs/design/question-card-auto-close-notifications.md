# Question cards close on answer, and notifications stop repeating the visible chat — plan, 2026-12-04

Prior art: skipped because this is a pure bug fix in existing Cairn surfaces; no new mechanism or reference-product behavior is introduced.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Picking the last answer in a choice card submits it and hides the open card immediately, before the answer request finishes; multi-select still submits from its explicit submit control; a failed submit restores the card with its draft | Changing which answers are valid, the answer API, or the worker `ask_user` flow | `apps/web/src/chief/question-card.tsx`, `apps/web/src/chief/chief-question.tsx`, `apps/web/src/chief/question-state.ts`, `apps/web/src/chief/use-chief-surface.ts`, `apps/web/src/chief/chief-message-rows.tsx` | `apps/web/e2e/chief-inline-cards.spec.ts` |
| 2 | Once the answered receipt renders, the optimistic hidden state is released; approval receipts use the same path | Changing receipt copy or the owner-answer bubble design landed on main | `apps/web/src/chief/question-answered-line.tsx` | `apps/web/test/question-state.test.ts` |
| 3 | A notification for the conversation currently visible on screen is not shown as a second foreground alert; the same delivered notification id is not shown twice; a body identical to the title is omitted | Reordering server notification creation or changing notification permission/settings | `apps/web/src/api/sse.ts`, `apps/web/src/api/notification-display.ts` | `apps/web/test/notification-body-text.test.ts` |
| 4 | The extra red/focus box around a question option row is removed while keyboard focus still uses the row highlight | Reworking the card layout or focus system | `apps/web/src/chief/question-card.tsx` | `apps/web/e2e/chief-inline-cards.spec.ts` |

## User scenario

A first-time user is reading the Coordinator conversation when a question card asks which model to use. Before this fix they clicked an option, the row only stayed highlighted, and the card did not close until some later message or refresh; meanwhile a system notification could appear before the chat row and repeat the same text. After this fix the click submits immediately and the card leaves the screen while the request is in flight. If the request fails, the card comes back with the draft intact. While the user is already looking at that conversation, no duplicate foreground notification appears; notification text does not repeat its own title, and option rows do not draw a stray red box.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Single-choice, one question | Click submits and hides the card before the server responds | `apps/web/e2e/chief-inline-cards.spec.ts` | this change |
| Several questions in one card | Earlier answers advance; the last answer submits and closes | `apps/web/e2e/chief-inline-cards.spec.ts` | this change |
| Multi-select | Choices toggle locally; the explicit submit button closes the card | `apps/web/e2e/chief-inline-cards.spec.ts` | this change |
| Answer request fails | Card returns, draft is intact, inline error explains retry | `apps/web/e2e/chief-inline-cards.spec.ts` | later: covered by mutation error path and manual live check |
| Answer succeeds but the receipt arrives later | Card stays closed; answered receipt renders once and releases local commit state | `apps/web/test/question-state.test.ts` | this change |
| User is viewing the same conversation | No duplicate foreground notification | `apps/web/test/notification-body-text.test.ts` | this change |
| Same notification event is delivered twice | Second copy with the same id is ignored | `apps/web/test/notification-body-text.test.ts` | this change |
| Notification body equals its title | Body is empty rather than repeated | `apps/web/test/notification-body-text.test.ts` | this change |
| Keyboard focus on an option row | Row highlight remains, no separate red outline box | `apps/web/e2e/chief-inline-cards.spec.ts` | this change |
