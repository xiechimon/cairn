# Coordinator reply shape: short answers, block content outside the bubble — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The `<talking>` section of the Coordinator system prompt asks for the answer first in one to three sentences, a task link instead of a retold walkthrough, no report dressing around short answers, and the fitting structured form (list, table, code block, mermaid diagram) when the content really has that shape; it never restates what is already on screen | First-reply latency and the acknowledgement echo, wake prompts, tool descriptions, per-runtime prompt placement | `apps/server/src/services/chief.ts` | `apps/server/test/coordinator-reply-shape-prompt.test.ts` |
| 2 | Prose, headings and lists of any length (ordered, unordered, nested, multi-line items, bold titles) stay in the one grey reply bubble, so an intro, a list and a summary read as one bubble; only top-level code, tables, attachments, task lists and rules leave it | Quotes, owner bubbles, task side chat | `apps/web/src/lib/markdown.ts` | `apps/web/test/chat-markdown-parser.test.ts` |
| 3 | Only bubble groups are painted with the grey reply surface: tables, mermaid diagrams, code, attachments, task lists and rules stand below it unpainted at their current widths, and text after such a block continues in a new grey bubble | Bubble colours, radius, typography, table and code styling, mermaid rendering itself | `apps/web/src/detail/chat-markdown.tsx`, `docs/design/surfaces/conversation.md` | `apps/web/e2e/chief-reply-bubbles.spec.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator "how did you do it?" or "what are your steps?". Today the answer comes back as a four-step report with bold headings, all inside one grey chat bubble, and a comparison table or a flow diagram is painted grey as if it were chat text. After this change the Coordinator answers in a few plain sentences and links the task whose record holds every step; when the content really is a comparison, a flow or code, it still uses a table, a mermaid diagram or a code block, and those stand on their own surface below the grey bubble at reply width. A numbered list, however long its items, stays inside the grey bubble with the sentences around it, so a reply never splits into a bubble, a bare list and a second bubble. Nothing new to learn, no setting, key, payment or storage; bubbles look exactly as before.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The user asks how something was done | A short answer with the outcome and a task link, not a numbered essay | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |
| The user asks for a comparison, a flow or a command | A table, a mermaid diagram or a code block is still allowed by the prompt | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |
| A reply is an intro, a six-step numbered list with a bold title and a two-line description per step, and a one-sentence summary | One grey bubble holds the intro, the whole list and the summary | `apps/web/test/chat-markdown-parser.test.ts`, `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| A reply carries a nested list, a heading, or a short one-line list | They stay in the same grey bubble as the sentences around them | `apps/web/test/chat-markdown-parser.test.ts`, `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| A list is followed directly by a code block or a mermaid diagram | The list stays in the grey bubble; the code or diagram stands below it on its own surface, and text after it continues in a new bubble | `apps/web/test/chat-markdown-parser.test.ts`, `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| A reply carries a table or a mermaid flowchart, light, dark and 390 px | The table and the drawn diagram have no grey bubble around them; the page does not scroll sideways | `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| Wide table at 390 px | The table scrolls sideways inside its own bordered surface | `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| Answer quality under the shorter prompt | Replayed real production questions keep their key facts; evidence lives on the owner's review page, not in CI | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |

## Out of scope

- First-reply latency and the "checking first" acknowledgement belong to another lane.
- No restyle of bubbles, tables, code blocks or diagrams; no change to owner bubbles or the task side chat.
- No protocol, schema, setting or storage change.
