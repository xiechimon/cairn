# Skill upstream updates — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Server: record the installed commit and content hashes on import and refresh, compute Update available / Modified per imported skill, expose them as `source` on the skill list and detail, check upstream on demand and daily, refuse to overwrite a modified skill without `replaceModified` | Merging local edits, fork copies, automatic updates, skills written by hand or learned in the background (no source), computer skills reported by runners | `apps/server/src/services/skill-import.ts`, `apps/server/src/services/skill-source-store.ts`, `apps/server/src/routes-resources.ts`, `packages/shared/src/records/skill.ts` | `apps/server/test/skill-upstream-updates.test.ts` |
| 2 | Web: source line beside the skill detail title, Update available / Modified marks on list rows and the detail page, Update action in the detail header with a confirm only when the skill is modified, list open triggers the check | The list's own layout, import dialog, delete flow | `apps/web/src/resources/skill-detail-view.tsx`, `apps/web/src/resources/skills-page.tsx` | `apps/web/e2e/skills-upstream-updates.spec.ts` |

## User scenario

Someone who installed Cairn today imports `pdf` from `https://github.com/anthropics/skills/tree/main/skills/pdf` in Settings, Skills. Opening the skill shows the GitHub mark and "anthropics/skills" next to its name as quiet text, linking to the exact imported commit on GitHub; a skill imported from a folder on their computer shows a folder icon and "Imported locally", and one they wrote or one Cairn learned shows nothing. Weeks later the authors change the skill: the next time the person opens the skills list (or within a day, from the background check) the row shows the Update available mark. On the skill page an Update button appears (the detail page carries no marks; the button is the signal) and pressing it installs the new files. If they had edited the skill in Cairn, or background learning had changed it, the row shows the Modified mark and Update first asks whether to overwrite those local changes; only Overwrite replaces them. A skill imported before Cairn recorded installed files always asks first, saying Cairn cannot tell whether it was changed. No account is needed for public repositories; a connected GitHub account raises the rate limit. When GitHub is unreachable or rate-limited, nothing alarming appears: the badge just does not show.

Owner decisions (chat, 2026-12-03), verbatim intent: updates are manual only; "Update available" when the latest upstream differs from what was installed; "Modified" when the installed files differ from what was installed, edits by the user and by background auto-learning both count; updating a modified skill shows a confirm that local changes will be overwritten, no merge and no fork copy; check when the skills list opens plus a daily background check; failures show no badge.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Upstream branch moves but this skill's folder is unchanged (a monorepo of skills) | No badge; the shown commit advances to the new one | `apps/server/test/skill-upstream-updates.test.ts` | this change |
| Upstream changes the skill's files | the Update available mark on the row; Update installs the new files and the badge clears | `apps/server/test/skill-upstream-updates.test.ts` | this change |
| The skill was edited in Cairn or by background learning, then Update is pressed without confirming | Server answers 409 `skill_modified`, files untouched; with `replaceModified: true` it overwrites | `apps/server/test/skill-upstream-updates.test.ts` | this change |
| Import recorded before version tracking existed | Not marked modified; first check uses the files on disk as the baseline and shows the Update available mark only if the source differs from them; Update always confirms first ("cannot tell whether it was changed") and the server answers 409 `skill_modified` without `replaceModified: true`; after the update the install state is recorded | `apps/server/test/skill-upstream-updates.test.ts` | this change |
| GitHub rate limit (403/429) or network failure during a check | No badge change, no error; remaining GitHub checks in that pass are skipped | `apps/server/test/skill-upstream-updates.test.ts` | later: covered by the live walk, no extra unit test (owner rule: fewer tests) |
| Repeated list opens | A skill checked within the last 10 minutes is not checked again; concurrent checks share one run | `apps/server/test/skill-upstream-updates.test.ts` | later: live walk on the verify stack (owner rule: fewer tests) |
| Detail page source line and Update confirm at 1440 and 390, light and dark | Icon plus repo (or folder icon plus "Imported locally") beside the title, no marks on the detail page, row meta on the list, actions on their own row above the title below the md breakpoint, confirm for modified and pre-tracking skills | `apps/web/e2e/skills-upstream-updates.spec.ts` | this change |
