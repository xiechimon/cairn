# IM approval buttons in the reader's language — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every server-built approval option carries a stable `decision` (`allow-once` / `always` / `refuse`) and a label rendered in `user.locale`; no card builder imports a Chinese label constant | Agent-authored question cards, which have no decision and keep their own labels | `packages/shared/src/records/message.ts`, `packages/shared/src/records/approval-choice.ts`, `apps/server/src/services/action-registry.ts`, `apps/server/src/services/host-shell-escalation.ts`, `apps/server/src/services/machine-computer.ts` | `apps/server/test/card-i18n.test.ts` |
| 2 | Web, every chat-app adapter and the answer route decide allow / always / refuse from the option's `decision` only; a legacy card without decisions still resolves from its stored Chinese label | Push-notification quick actions (no server-side action buttons exist today) | `apps/server/src/routes-chief.ts`, `apps/server/src/services/im/core.ts`, `apps/web/src/chief/question-drafts.ts`, `apps/web/src/chief/question-card.tsx`, `apps/web/src/chief/question-answered-line.tsx`, `apps/web/src/chief/approval-card-model.ts` | `apps/server/test/im-core.test.ts`, `apps/web/test/question-drafts.test.ts` |
| 3 | The settled answer line and history render a decision key or a legacy label in the viewer's language | Rewriting cards already stored in the database | `apps/web/src/chief/approval-card-model.ts`, `apps/web/src/chief/question-answered-line.tsx` | `apps/web/test/approval-card.test.ts` |

## User scenario

Someone who installed Cairn today sets the language to English, starts a task from chat, and the Coordinator asks to delete a sandbox project. The approval card reaches them in Telegram, Slack or WeChat. Today the card's prose is English but its two buttons still carry the Chinese approve and decline labels, because the server picks allow / refuse by matching that Chinese text. After this change the buttons say Approve and Decline in every channel, and the press carries a stable decision key, so the server never guesses from a translated label. A card sent before the update, still holding the Chinese labels, keeps working: its press is mapped from the stored legacy label to the same decision.

No account, key or payment is involved. The language comes from the existing `user.locale` setting. When the card cannot be read, it falls back to the stored legacy labels rather than silently refusing.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| English user, approval card in a chat app | Buttons read Approve / Decline (or Send / Don't send) and the first press allows the action | `apps/server/test/im-core.test.ts` | this change |
| Card sent before the update with Chinese labels | The old Chinese label press still allows or refuses | `apps/server/test/action-proposals.test.ts` | this change |
| English user answers on the web | The client submits the decision key, and history shows the localized choice | `apps/web/test/question-drafts.test.ts`, `apps/web/test/approval-card.test.ts` | this change |
| A non-approval question with ordinary options | Its answer is still the option label, byte-identical | `apps/web/test/question-drafts.test.ts` | this change |
| Standing grant card | The Always allow button carries `always`, the other two carry `allow-once` / `refuse` | `apps/server/test/card-i18n.test.ts` | this change |
| Unknown free-text answer to a pending approval | Treated as refuse, exactly as today | `apps/server/test/action-proposals.test.ts` | this change |

## Out of scope

- Translating stored rows: cards already written keep their stored label; the answer resolver maps them.
- iOS and any other client that still answers by label: the server accepts their label and resolves it through the option's decision or the legacy map.
- Push-notification quick actions: the server has no action buttons in its push payloads today.
