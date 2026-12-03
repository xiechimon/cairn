# 3rd-Level Skills Detail, Host Skill Separation & Single-Line Learning Notice — plan, 2026-12-03

Prior art: [skills-management-and-ux-2026-12-03.md](../research/skills-management-and-ux-2026-12-03.md).
Draft: `.claude/prototypes/skills-third-level.html` (Direction 1 `文档即详情`) and `.claude/prototypes/skill-learning-notice.html` (Direction 1 `单行横线`).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Shared import schema & server `copyComputerSkillToManaged` for `{ computerSkillId }` so a read-only computer-origin skill can be copied into Cairn's managed `skillsDir` | Runner computer-skills reporting cadence, mutating or deleting host `~/.agents/skills` | `packages/shared/src/records/skill.ts`, `packages/shared/src/protocol/rest.ts`, `apps/server/src/services/computer-skills.ts`, `apps/server/src/services/skill-import.ts` | `apps/server/test/computer-skills.test.ts` |
| 2 | Web `设置 / 技能`: main list shows Cairn-managed skills only; computer-origin skills move to a collapsed-by-default bottom disclosure and a new `执行机` tab inside Import; row click & `?skill=` open an in-place 3rd-level page (`设置 / 技能 / <name>`) with rendered Markdown, multi-file switcher, inline edit, bottom danger zone, and `复制为 Cairn 技能`; `RowText` `flex-1` alignment fix | Replacing `+ 新建` modal (`SkillDialog`), runner skill allowlists, backend auto-learning logic | `apps/web/src/resources/parts.tsx`, `apps/web/src/resources/skills-page.tsx`, `apps/web/src/resources/skill-detail-view.tsx`, `apps/web/src/resources/skill-dialog.tsx`, `apps/web/src/resources/skill-import-dialog.tsx`, `apps/web/src/api/hooks.ts`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/skill-import.spec.ts`, `apps/web/e2e/skills-write.spec.ts` |
| 3 | Web Coordinator chat `SkillLearningNoticeRow`: concise single-line separator label (`已自动创建技能「{name}」`), summary behind `InfoTip`, and `查看` deep-link opening the 3rd-level page | Backend skill-learning extraction prompt or memory consolidation sweep | `apps/web/src/chief/skill-learning-cards.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/skill-learning.spec.ts` |

## User scenario

Newcomer first: someone who installed Cairn and enrolled their Mac sees `设置 / 技能` start clean with only the skills they created, imported, or auto-learned in Cairn—no unexpected read-only entries from `~/.agents/skills` cluttering the main list or floating mid-row. Clicking any skill (or clicking `查看` on a crisp single-line `已自动创建技能「…」` hairline notice in Coordinator chat) navigates smoothly inside Settings to the 3rd-level detail page (`设置 / 技能 / <name>`), rendering its `SKILL.md` instructions cleanly with inline Edit and bottom Delete. When they want a skill from their connected Runner, they either expand `来自执行机` at the bottom of the Skills page (and click `复制为 Cairn 技能` on its 3rd-level page) or pick it from the `执行机` tab in `导入`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Copy multi-file computer skill to managed (`POST /api/teams/:id/skills/import` `{ computerSkillId }`) | Server copies all files into `skillsDir`, returns 201 `SkillRecord` without `computerName`; skill is editable and deletable | `apps/server/test/computer-skills.test.ts` | this change |
| Copy unknown, already-managed, or non-owner computer skill | 404 for missing skill, 409 for already-managed skill, 403 for non-owner session | `apps/server/test/computer-skills.test.ts` | this change |
| Main list hides computer skills; bottom disclosure defaults collapsed and expands cleanly | Main `resource-group` lists only managed skills; bottom `来自执行机（N）` starts `aria-expanded="false"`, expands on click with right-aligned `来自 <computer>` | `apps/web/e2e/skill-import.spec.ts` | this change |
| Import dialog `执行机` tab batch-imports computer skills | Switching to `执行机` tab lists available computer skills and imports selected ones via `{ computerSkillId }` | `apps/web/e2e/skill-import.spec.ts` | this change |
| Clicking a computer skill opens 3rd-level read-only view with `复制为 Cairn 技能` | Breadcrumb shows `设置 / 技能 / <name>`, renders Markdown, no modal opens; clicking `复制为 Cairn 技能` turns it into an editable managed skill | `apps/web/e2e/skill-import.spec.ts` | this change |
| Clicking a managed skill opens 3rd-level read view; clicking `编辑` switches inline and `保存` persists | Breadcrumb `技能 / <name>`, rendered `SKILL.md` (plus file tabs for multi-file skills), inline form saves via `PUT` and returns to read mode | `apps/web/e2e/skills-write.spec.ts` | this change |
| Deleted/missing skill when opening 3rd-level view (`404`) | Inline error `该技能已不存在` with back action, edit form hidden, skills list refetched | `apps/web/e2e/skills-write.spec.ts` | this change |
| Auto-learned skill chat notice preserves hairlines, puts summary in `InfoTip`, and `查看` opens 3rd-level page | Single-line `已自动创建技能「…」` with non-zero left/right hairlines, `ⓘ` button holding summary, `查看` deep-linking into 3rd-level view, and `撤销` working | `apps/web/e2e/skill-learning.spec.ts` | this change |
