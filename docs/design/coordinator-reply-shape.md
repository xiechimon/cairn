# Coordinator reply shape: short answers, block content outside the bubble — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The `<talking>` section of the Coordinator system prompt asks for the answer first in one to three sentences, a task link instead of a retold walkthrough, no report dressing around short answers, and the fitting structured form (list, table, code block, mermaid diagram) when the content really has that shape; it never restates what is already on screen | First-reply latency and the acknowledgement echo, wake prompts, tool descriptions, per-runtime prompt placement | `apps/server/src/services/chief.ts` | `apps/server/test/coordinator-reply-shape-prompt.test.ts` |
| 2 | A top-level list whose items run onto several lines (a hard break or more than one block per item) leaves the grey reply bubble; one-line lists stay in it | Nested lists, headings, quotes, owner bubbles, task side chat | `apps/web/src/lib/markdown.ts` | `apps/web/test/chat-markdown-parser.test.ts` |
| 3 | Only prose groups are painted with the grey reply surface: tables, mermaid diagrams, code, attachments, task lists, rules and multi-line lists stand below it unpainted at their current widths; a multi-line list keeps the bubble's text inset so its text lines up with the prose | Bubble colours, radius, typography, table and code styling, mermaid rendering itself | `apps/web/src/detail/chat-markdown.tsx`, `docs/design/surfaces/conversation.md` | `apps/web/e2e/chief-reply-bubbles.spec.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator "how did you do it?" or "what are your steps?". Today the answer comes back as a four-step report with bold headings, all inside one grey chat bubble, and a comparison table or a flow diagram is painted grey as if it were chat text. After this change the Coordinator answers in a few plain sentences and links the task whose record holds every step; when the content really is a comparison, a flow or code, it still uses a table, a mermaid diagram or a code block, and those stand on their own surface below the grey bubble at reply width. Nothing new to learn, no setting, key, payment or storage; bubbles look exactly as before.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The user asks how something was done | A short answer with the outcome and a task link, not a numbered essay | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |
| The user asks for a comparison, a flow or a command | A table, a mermaid diagram or a code block is still allowed by the prompt | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |
| A reply carries a numbered list whose items each have a bold title and a body line | The list stands outside the grey bubble with its text aligned to the prose | `apps/web/test/chat-markdown-parser.test.ts`, `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| A reply carries a short one-line list under a sentence | The list stays in the same grey bubble as the sentence | `apps/web/test/chat-markdown-parser.test.ts` | this change |
| A reply carries a table or a mermaid flowchart, light, dark and 390 px | The table and the drawn diagram have no grey bubble around them; the page does not scroll sideways | `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| Wide table at 390 px | The table scrolls sideways inside its own bordered surface | `apps/web/e2e/chief-reply-bubbles.spec.ts` | this change |
| Answer quality under the shorter prompt | Replayed real production questions keep their key facts; evidence lives on the owner's review page, not in CI | `apps/server/test/coordinator-reply-shape-prompt.test.ts` | this change |

## Out of scope

- First-reply latency and the "checking first" acknowledgement belong to another lane.
- No restyle of bubbles, tables, code blocks or diagrams; no change to owner bubbles or the task side chat.
- No protocol, schema, setting or storage change.
