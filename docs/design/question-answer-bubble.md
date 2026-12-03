# Answered question as the owner's bubble — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Once a choice question is answered, each answer stays where the card was as the owner's own bubble, right-aligned with their other messages, under a quiet `回答 · <question>` line; a question left unanswered inside an answered request shows its skipped line in the same place; a request with no answer at all keeps the single separator receipt | Approval cards and their history lines, the pending card, how answers are sent, plain-text questions without options | `apps/web/src/chief/question-answered-line.tsx`, `apps/web/src/design/product-chief.tsx` | `apps/web/e2e/chief-home-questions.spec.ts` |

## User scenario

A newcomer asks the Coordinator to install a browser tool. The Coordinator asks which mailbox to use for the free key and offers three options. Instead of picking one, the newcomer types a long sentence in the card's own row: `我当前 mac 里有这个 key 我记得，或者你去邮箱里找找`. The card goes away, and in its place they see their sentence in their own sand bubble on the right, like any message they sent. Above it a quiet line reads `回答 · CloakBrowser 的免费 key 用哪个邮箱领？`, so later they can still tell which question it answered.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Multi-question request answered in one submit | One `回答 · question` line and one owner bubble per answer, aligned with the owner's other bubbles; no new Coordinator bubble | `apps/web/e2e/chief-home-questions.spec.ts` | this change |
| Request skipped or closed by a message | The single separator line with each question and `已跳过` or `已在对话里回复` | `apps/web/test/notice-line-convergence.test.ts` | this change |
| One answer with several choices | One owner bubble with the choices joined, under the `回答 ·` question line | `apps/web/test/question-card.test.ts` | this change |
