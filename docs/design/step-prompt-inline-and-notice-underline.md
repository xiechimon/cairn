# Inline Step Instruction View & Notice Action Underlines — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Parse step prompts deterministically (`parseStepPrompt` in `step-prompt-parse.ts`): strip leading `named by the Coordinator:` / `named by the worker:` prefix into `titleAuthor` + `title`, extract `[cairn task decisions: ...]` blocks into structured `{ requestId?, question, answer }` entries, restore blockquote `> ` lines outside fenced code blocks, and preserve `raw`. | Changing server/daemon prompt generation protocols, altering `mapTranscript` grouping, or adding new backend fields. | `apps/web/src/detail/step-prompt-parse.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/step-prompt-parse.test.ts` |
| 2 | Replace `RawTextDialog` in `StepPromptRow` with an inline expandable `bg-card` card (`Disclosure` + `SegmentedTabs` for `阅读` / `原文` + `useCopyWithToast()` copy button, `ci-fix` defaulting to `原文` and normal prompts defaulting to `阅读`), delete `RawTextDialog`, and add consistent subtle underlines to `NOTICE_ACTION_CLS`, `NoticeDetailToggle` text, and all ghost/text `NoticeLine` actions (`CompactionRow`, `RunTraceLink`, `ApprovalHistoryLine`, `SetupPrompt`'s `UpdateCairnButton`). | Adding underlines to solid/outline primary CTA buttons, altering `NoticeLine` separator line layout height when collapsed (`<= 32px`), or inventing non-token colors/radii. | `apps/web/src/components/chat/notice-line.tsx`, `apps/web/src/detail/transcript.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/runs/run-trace-link.tsx`, `apps/web/src/chief/approval-card.tsx`, `apps/web/src/board/setup-prompt.tsx`, `apps/web/src/board/desktop-update.tsx` | `apps/web/test/step-prompt-inline-and-underline.test.ts`, `apps/web/e2e/detail-step-prompt-rows.spec.ts` |

## User scenario

When a user reads a task transcript and clicks `查看完整指令` or `查看原始日志` on a `NoticeLine` separator row, the instruction or log opens inline in a light card directly below the separator instead of blocking the screen with a modal dialog. Normal prompts default to a clean reading view with Coordinator/worker origin badge, subtle left-bordered quoted prompt text, and collapsible task decisions, while `ci-fix` logs default to raw monospace view and a `[阅读 | 原文]` switch lets users inspect the verbatim prompt at any time. Across the app, every lightweight ghost action button on `NoticeLine` separators (`详情`, `查看完整指令`, `查看原文`, `撤销`, `查看`, `重新连接`, etc.) displays a consistent subtle underline cue while primary solid CTA buttons remain un-underlined.

## Component x State Matrix (P3)

| State | Rendered behavior |
|---|---|
| Collapsed default (`StepPromptRow`) | Single-line `NoticeLine` separator (`<= 32px`), underlined ghost toggle button (`查看完整指令` / `查看原始日志`), `aria-expanded="false"`, no inline card or dialog mounted. |
| Expanded normal prompt (`阅读` default) | Inline `bg-card shadow-(--edge-ring)` card opens beneath separator; header shows `Coordinator 命名` / `执行机命名` badge (or `完整指令`), `[阅读 \| 原文]` `SegmentedTabs`, and copy button; body shows clean paragraphs and quote blocks (`border-l-2 border-border pl-3`), plus collapsible `已定决策（N 条）` if present. |
| Expanded `ci-fix` log (`原文` default) | Inline card opens with `原始日志` label and `原文` tab active by default, displaying `item.raw` inside `max-h-72 overflow-y-auto` monospace container (`[data-testid="step-prompt-raw"]`). |
| Long content & narrow `390px` | Card body scrolls vertically within `max-h-72` so results below stay visible; `min-w-0` + `[overflow-wrap:anywhere]` prevents horizontal overflow at `390px`. |
| Light & dark themes | Card uses `bg-card`, `border-border/60`, `text-foreground`, `shadow-(--edge-ring)`; underlines use `decoration-content-tertiary/55 hover:decoration-foreground` tokens. |
| `NoticeLine` ghost actions & `NoticeDetailToggle` | Text actions show subtle underline (`underline decoration-content-tertiary/55 underline-offset-3`); chevron icon in `NoticeDetailToggle` is not underlined; solid primary CTA in `TurnFailureCard` has no underline. |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Prompt has `named by the Coordinator:` / `named by the worker:`, `> ` quotes, fenced code block with `> `, and `[cairn task decisions: ...]` | Prefix stripped into `titleAuthor`/`title`, decisions extracted into structured Q&A rows, quote markers stripped only outside fenced code blocks, `raw` preserved | `apps/web/test/step-prompt-parse.test.ts` | this change |
| Empty or plain unstructured prompt | `titleAuthor: null`, `decisions: []`, clean single prose block or empty without crash | `apps/web/test/step-prompt-parse.test.ts` | this change |
| Clicking `查看完整指令` / `查看原始日志`, toggling `阅读`/`原文`, toggling decisions, and collapsing | Expands inline with zero `[role="dialog"]`, switches views cleanly, toggles `收起完整指令` / `收起原始日志`, and hides `RawTextDialog` removal | `apps/web/test/step-prompt-inline-and-underline.test.ts` | this change |
| All ghost `NoticeLine` actions (`NoticeDetailToggle`, `StepPromptRow`, `CompactionRow`, `RunTraceLink`, `ApprovalHistoryLine`, `SetupPrompt`, etc.) | Every ghost action carries underline cue while chevron icon and primary solid CTA do not | `apps/web/test/step-prompt-inline-and-underline.test.ts` | this change |
| End-to-end transcript in light and dark mode | `ci-fix` and `rework` rows stay single-line collapsed and expand inline in browser | `apps/web/e2e/detail-step-prompt-rows.spec.ts` | this change |
