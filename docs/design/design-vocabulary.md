# Design vocabulary — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One entry per Topinspo design term (90) in `docs/design/vocabulary.json`, each covered by a rule id or spec file or marked not applicable with a reason; the gate keeps the missing list empty | Rewriting rule text into the vocabulary; rules stay only in `## Rules` tables | `docs/design/vocabulary.json`, `apps/web/test/design-vocabulary.test.ts` | `apps/web/test/design-vocabulary.test.ts` |
| 2 | `design-rules-for.mjs` looks up a term (`padding`), lists terms (`--terms`) and names the terms citing each printed rule | Path and id lookup behaviour | `scripts/design-rules-for.mjs`, `scripts/design-rules-for.d.mts` | `scripts/design-rules-for.test.mjs` |
| 3 | `/design.html#vocabulary`: term list per category and before-and-after specimens built from real components and tokens; one `DESIGN.md` pointer | Other gallery sections | `apps/web/src/design/vocabulary.tsx`, `apps/web/src/design/gallery-nav.ts`, `apps/web/src/design/gallery.tsx`, `apps/web/DESIGN.md` | `apps/web/test/design-vocabulary.test.ts` |
| 4 | V33 admits 6px as the `compact` step; the sidebar row menu takes 14px corners over 8px items (concentric with its 6px padding) and an 8px icon gap | Migrating the other 6px rows, the 10px tile and the 17px sheet | `apps/web/DESIGN.md`, `apps/web/src/design/design-doc.ts`, `apps/web/src/board/sidebar-project-menu.tsx`, `docs/design/surfaces/sidebar.md` | `apps/web/test/design-doc.test.ts` |
| 5 | Bold (`strong`, `b`) renders at 600; the body sets tabular figures | Other weights | `apps/web/src/styles/app.css` | `apps/web/test/design-vocabulary-rules.test.ts` |
| 6 | Inline code is one skin, `CODE_PILL_CLS`: JetBrains Mono at 13px, 6px corners; the system-mono and 0.9em keys are gone | Code blocks | `apps/web/src/components/code-pill.ts`, `apps/web/src/detail/segments.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/styles/app.css`, `apps/web/src/lib/cn.ts` | `apps/web/test/design-vocabulary-rules.test.ts` |
| 7 | Chat body 14px on a 22px line, written into the frontmatter as `chat` | Reply serif and card type | `apps/web/src/components/chat/message-bubble.tsx`, `apps/web/DESIGN.md` | `apps/web/test/design-vocabulary-rules.test.ts` |
| 8 | Count badges cap at `99+` through one `BadgeCount` | Badge colours | `apps/web/src/components/growth.tsx`, `apps/web/src/board/phone-tabs.tsx`, `apps/web/src/components/shell/phone-tab-bar.tsx` | `apps/web/test/design-vocabulary-rules.test.ts` |
| 9 | Gaps leave 10px and 14px for the 4px grid and the 2px and 6px half steps; the usage heatmap gap is 4px | Padding values | `apps/web/src/routes/usage-page.tsx`, `apps/web/src/components/ui/menu.ts` | `apps/web/test/design-vocabulary-rules.test.ts` |
| 10 | The mirrored task row's Open link answers across 24px | Inline prose links | `apps/web/src/chief/chief-message-rows.tsx` | `apps/web/e2e/chief-thread-report.spec.ts` |
| 11 | New rules for the eleven missing terms; middle truncation for attachment chip names and short citation labels for bare web links | Link previews or favicons | `docs/design/surfaces/foundation.md`, `docs/design/surfaces/conversation.md`, `apps/web/src/lib/truncate-middle.ts`, `apps/web/src/lib/markdown.ts`, `apps/web/src/detail/attachment-chip.tsx` | `apps/web/test/design-vocabulary-rules.test.ts` |

## User scenario

A newcomer installed Cairn today and opens the Coordinator. A reply that says **done** in bold, cites `pnpm test` and links a long documentation URL now reads as one family: bold at 600 instead of a heavy 700, the command in the same JetBrains Mono at 13px as every other code span, and the link as `docs.example.com/…/remote-runners` with the full address on hover. Chinese replies get a 22px line so dense paragraphs breathe. A badge with 128 waiting items reads `99+`. Nothing asks for an account, key or payment, and nothing is stored. A contributor who wants "less cramped cards" runs `node scripts/design-rules-for.mjs padding` and gets the rule and the sentence to put in a brief.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A vocabulary entry cites a rule id that was renamed or deleted | The gate names the term and the id | `apps/web/test/design-vocabulary.test.ts` | this change |
| A term is added with no rule or reason | The gate fails: no term is missing | `apps/web/test/design-vocabulary.test.ts` | this change |
| A term lookup in the CLI | Say line, rule rows and the terms citing them | `scripts/design-rules-for.test.mjs` | this change |
| A count above 99 | `99+`; 99 itself stays `99` | `apps/web/test/design-vocabulary-rules.test.ts` | this change |
| A bare URL with no path, one part or many | `example.com`, `example.com/a`, `example.com/…/install` | `apps/web/test/chat-markdown-parser.test.ts` | this change |
| A labelled link `[docs](url)` | Keeps its label | `apps/web/test/chat-markdown-parser.test.ts` | this change |
| A short file name | Stays whole; a long one keeps its start and extension | `apps/web/test/design-vocabulary-rules.test.ts` | this change |
| The compact radius sits below the control radius | Frontmatter order test holds | `apps/web/test/design-doc.test.ts` | this change |
| Reply bold, inline code and line height in the browser | 600, JetBrains Mono 13px 6px corners, 14/22 | `apps/web/e2e/design-rules-measure.spec.ts` | this change |
| Schedule rows with times | Tabular figures | `apps/web/e2e/texture-tabular-figures.spec.ts` | this change |
| Row menu geometry | 14px menu corners, 8px item corners | `apps/web/e2e/sidebar-visual.spec.ts` | this change |
