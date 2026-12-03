# Memory dialog: one-line receipt — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The memory composer shows one status line above its input (working, applied, question back, partial, stopped, failed) and never the owner's sentence or a diff; an applied edit offers `看改动`, which highlights each changed memory row and shows only its changed lines with one line of context under it; opening the dialog from a chat `已记住 · 查看` receipt highlights that memory row with the change from its previous version instead of opening the detail dialog; corrections, usage, consolidation and repository import fold into counted rows under the list; the memory dialog paints the same surface as the composer band | Server-side memory edit flow, the chat receipt row itself, undo from inside the dialog, the detail dialog layout | `apps/web/src/chief/memory-edit-composer.tsx`, `apps/web/src/chief/memory-panel.tsx`, `apps/web/src/chief/memory-dialog.tsx`, `apps/web/src/i18n/en.ts`, `docs/design/memory-inplace-edit.md` | `apps/web/e2e/chief-memory.spec.ts` |

## User scenario

A newcomer tells the Coordinator `记一条团队记忆：发布前先跑 lint` in chat, sees the line `已记住：MEMORY.md 查看` and clicks `查看`. The memory dialog opens on the team list with the `MEMORY.md` row highlighted; under it they read the one added line `+ - 发布前先跑 lint` between the two lines around it, not the whole file. They scroll the list freely to the bottom, where `纠正与规则固化 12 条`, `自动整理` and `从仓库导入记忆` each sit on one row they can open. Below, the input reads `告诉 Coordinator 要记住或改什么`; after they send `把验证命令改成只跑 vitest`, a single line above the input says `Coordinator 正在改记忆 · 0:03`, then `已按你的话改了 1 处` with `看改动`, which scrolls to and highlights the changed row.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| One-line change to a 60-line `MEMORY.md` | The composer stays under a quarter of the dialog; `看改动` shows the added line and one line either side on the changed row, nothing else of the file | `apps/web/e2e/chief-memory.spec.ts` | this change |
| Applied edit on a short memory | One line `已按你的话改了 1 处`, no diff in the composer; `看改动` highlights the row and shows `- old` / `+ new` | `apps/web/e2e/chief-memory.spec.ts` | this change |
| Opened from a chat `已记住 · 查看` receipt | The list opens with that memory highlighted and its change against the previous version; no detail dialog opens on top | `apps/web/e2e/chief-memory.spec.ts` | this change |
| Repository import candidates exist | One row `从仓库导入记忆 · N 个说明文件`; opening it lists the files with `导入` and `以后再说` | `apps/web/e2e/chief-memory.spec.ts` | this change |
| Composer band in the sidebar memory dialog | The band behind the input has the dialog's own colour, so no grey strips show at its sides | `apps/web/e2e/chief-memory.spec.ts` | this change |
| Question back from the Coordinator | The question wraps on the status line in the accent ink | `apps/web/e2e/chief-memory.spec.ts` | this change |
