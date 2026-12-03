# Skill lifecycle: usage, lock, archive — plan, 2026-12-03

Follows [skill-learning-evidence-gate.md](skill-learning-evidence-gate.md). Prior art: [hermes-learning-loop-2026-12-03.md](../research/hermes-learning-loop-2026-12-03.md).

Owner decision, 2026-12-03, on the three recommendations of that research (usage counting with deterministic stale and archive plus restore; a lock that keeps agents from changing a skill; the review prompt changes): "agree, and it must be verified end to end with a real model, for real inside the Coordinator" (translated from his Chinese reply). Not adopted: the "Be ACTIVE" bias, in-session review forks, LLM consolidation.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Record a skill use when a step transcript loads a team skill (`Skill` tool or a `Read` of its `SKILL.md`, the facts `skillFactsFromContents` already derives) and when the Coordinator reads a skill's `SKILL.md` through the `skills` tool; keep `useCount` and `lastUsedAt` per skill in `skill_state` | Counting skill names that are only listed in a prompt; per-member or per-project counters; computer (machine-reported) skills | `apps/server/src/services/skill-lifecycle.ts`, `apps/server/src/services/machine-finish-step.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/db/schema/machines.ts` | `apps/server/test/skill-injection-check.test.ts`, `apps/server/test/skill-lifecycle.test.ts` |
| 2 | A locked skill cannot be changed by an agent: the background skill review never plans an update of it and its prompt marks it locked, and the Coordinator's `update_skill` tool refuses it with a sentence asking the agent to describe the change to the user; people still edit it in Settings | Locking hand edits; a file-system lock; locking computer skills | `apps/server/src/services/skill-learning.ts`, `apps/server/src/services/skills.ts`, `apps/server/src/services/skill-lifecycle.ts` | `apps/server/test/skill-lifecycle.test.ts`, `apps/server/test/coordinator/skill-learning.test.ts` |
| 3 | A daily deterministic sweep in the Coordinator tick moves skills the background review created (an applied, not undone `create` event) through stale (30 days without use or edit) and archived (90 days): archive moves the folder to `<skillsDir>/.archive/` so agents no longer see it; restore moves it back. Locked skills, hand-written, imported and Coordinator-created skills are never archived; the clock starts no earlier than the first time the sweep saw the skill | An LLM consolidation pass; purging archives; changing the skill capacity | `apps/server/src/services/skill-lifecycle.ts`, `apps/server/src/coordinator/index.ts` | `apps/server/test/skill-lifecycle.test.ts` |
| 4 | `GET /api/skills` carries `lifecycle` (use count, last used, locked, managed, stale-since, archives-at); `PUT /api/teams/:id/skills/:sid/lock`, `GET /api/teams/:id/archived-skills`, `POST /api/teams/:id/archived-skills/:sid/restore` | Bulk endpoints; CLI commands | `apps/server/src/routes-resources.ts`, `packages/shared/src/records/skill.ts`, `packages/shared/src/protocol/rest.ts` | `apps/server/test/skill-lifecycle-routes.test.ts` |
| 5 | Review prompt: list the skills loaded in the reviewed conversation and update one of those first when it covers the lesson; rewrite a wrong sentence in place instead of appending a correction; never record negative claims about tools or a sequence that never worked as guidance | Changing the evidence thresholds, cadence or answer shape | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 6 | Settings → Skills: a stale learned skill shows "Unused N days · archives on <date>" in its row; the row menu offers Lock/Unlock and the row shows "Locked"; a collapsed "Archived (N)" section lists archived skills with Restore | Usage charts; a detail-page redesign | `apps/web/src/resources/skills-page.tsx`, `apps/web/src/api/hooks.ts`, `apps/web/src/api/mappers.ts`, `apps/web/src/fixtures/records.ts` | `apps/web/e2e/skills-lifecycle.spec.ts` |

## User scenario

Newcomer first: someone has used Cairn for a few months with background skill learning on. The review created eight skills; three of them were about a deploy script they replaced long ago, and every Coordinator turn still lists them. Before this change those skills stay forever until the person finds and deletes them, and nothing stops the review from rewriting a skill the person tuned by hand. After it, Settings → Skills shows "Unused 34 days · archives on Mar 3" on the deploy skills; 90 days after their last use they move to "Archived (3)" at the bottom of the page, where Restore brings any of them back unchanged. A skill the person tuned by hand can be locked from its row menu: the review leaves it alone and the Coordinator tells the person what change it would make instead of making it. Skills the person wrote or imported are never archived. No new settings, keys or accounts; all state stays in the local SQLite database and the skills folder.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Worker step loads a team skill through the `Skill` tool or reads its `SKILL.md` | Counted once, when the tool call's result is reported: a repeat report of the same call, the step finishing, and later steps of the same build add nothing | `apps/server/test/skill-injection-check.test.ts` | this change |
| Runtime that does not report loads as `Skill` or `Read` (Devin, Antigravity record other tool names) | Loads there are not counted, so a learned skill used only there can go stale and archive; Restore brings it back. Known limit | `packages/shared/test/skill-facts.test.ts` | later: map those tool names in `skill-facts.ts` |
| Load was denied (tool error) or names a skill that is not a team skill | No use recorded | `apps/server/test/skill-injection-check.test.ts` | this change |
| Coordinator reads a skill's reference file, or lists skills | No use recorded (only `SKILL.md` counts) | `apps/server/test/skill-lifecycle.test.ts` | this change |
| First sweep after upgrade on a learned skill created 200 days ago with no usage history | Not archived; its clock starts at the first sweep, so it can archive 90 days later at the earliest | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill unused 30–89 days | Row shows the stale line; agents still see it | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill unused 90 days | Folder moved to `.archive/`, gone from agents' skill list, listed under Archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill the review last wrote 10 days ago but unused for 100 | Not stale: the review's write counts as activity | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Locked learned skill unused 200 days | Never stale, never archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Hand-written, imported, or Coordinator-created skill unused 200 days | Never archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Person edits a learned skill (Settings or on disk), or the Coordinator rewrites it | No longer learned: never stale, never archived. A later review update on top of a hand edit stays unmanaged | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill whose folder is removed on disk and rewritten by hand | Not learned: never archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Hand-written folder appears under the name of an archived learned skill | Not learned, never archived; the archived copy stays reachable in Archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Locked skill renamed in Settings | The new name keeps the lock, the use count and last-used time; no row is left under the old name | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Skill renamed onto the name of an archived one | 409; nothing changes | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Locked skill and a worker `update_skill` | Refused with 409 naming the lock; file and audit unchanged | `apps/server/test/skill-write.test.ts` | this change |
| Learned skill whose creation was undone | Not managed; undo already removed it | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Archive target name already in `.archive/` | Archived under a timestamp-suffixed folder; restore puts it back under the original name | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Restore while an active skill with the same id exists | 409 with a sentence; nothing moves | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Restored skill | Back in the list and agents' list, clock restarted, so it is not re-archived on the next sweep | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Two ticks in the same day | Sweep runs at most once per 24 hours | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Review proposes an update of a locked skill | Dropped; review recorded as `rejected` | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Coordinator `update_skill` on a locked skill | Tool error naming the lock and asking the agent to describe the change instead | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Coordinator `update_skill` on a locked skill while the Coordinator has no agent identity | Still refused; the lock binds the tool, not the recorded actor | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill locked for 200 days, then unlocked | Clock restarts at unlock; not stale, not archived the next day | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Learned skill deleted in Settings, then a skill with the same name written by hand | Starts clean: not locked, no uses, not managed, never archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Creating a skill whose name is in Archived | 409 asking to restore the archived copy or pick another name, so the archived copy stays reachable | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Review proposes a new skill whose name is in Archived | Dropped; review recorded as `rejected` naming the archived skill, so the pass does not fail and run again every 30 minutes | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Archived copy deleted from `.archive/` by hand, then a skill with that name is created | Created; it starts clean: no uses, not managed, never archived | `apps/server/test/skill-lifecycle.test.ts` | this change |
| One skill cannot be moved into `.archive/` | The others still archive; the failed one stays active and unmarked; the sweep logs the failure | `apps/server/test/skill-lifecycle.test.ts` | this change |
| Person edits a locked skill in Settings | Saved; the lock only binds agents | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Lock a skill id that does not exist | 404 naming the missing skill; nothing is stored | `apps/server/test/skill-lifecycle-routes.test.ts` | this change |
| Review prompt with a skill loaded in the conversation | Prompt lists it under "Skills loaded in this conversation" and asks to update it first | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Settings rows for stale, locked and archived skills; Restore; Lock/Unlock from the menu | The lines and actions above; a failed lock or restore puts the row back and toasts | `apps/web/e2e/skills-lifecycle.spec.ts` | this change |
| Stale row on a 390-pixel-wide phone | "Unused N days" and "archives <date>" stack at the right of the row and the skill name stays whole | `apps/web/e2e/skills-lifecycle.spec.ts` | this change |
| Skill opened in Settings after use | Header shows "Used N times" and "last used <date>"; a never-used skill shows neither | `apps/web/e2e/skills-lifecycle.spec.ts` | this change |

## State

One row per skill id in `skill_state` (server SQLite) plus the skill's folder. `stale` is derived on read, never stored.

| State | Stored as | Entered by |
|---|---|---|
| Untracked | no row; folder in `<skillsDir>/` | a skill the server has not seen used, locked or swept yet |
| Active | row with `archivedAt` null; folder in `<skillsDir>/` | first use, first lock, first sweep, or Restore |
| Locked | `locked` true (with Active) | Lock in Settings; Unlock clears it and restarts the clock |
| Stale | derived: managed, not locked, 30 days since the latest of `trackedSince`, `lastUsedAt` and the last create or update in `skill_audit` | time passing |
| Archived | `archivedAt` and `archivedDir` set; folder in `<skillsDir>/.archive/<archivedDir>/` | the daily sweep, 90 days after that same latest activity |

"Managed" (learned) is also derived: the skill's `SKILL.md` is byte-identical to what the background review last wrote (`createdContent` of an applied `create` newer than the last `delete` audit, followed through applied `update` events whose `previousContent` matches), and the id has no archived row. Any other edit breaks the chain, so a person's or the Coordinator's edit makes the skill unmanaged for good.

| Writer | Where | What it writes |
|---|---|---|
| `recordLocalSkillUses` | tool report of a load (`reportTool` in `machines.ts`, once per call id), Coordinator `skills` read of `SKILL.md` (`chief-tools.ts`) | upsert: `useCount` + 1, `lastUsedAt` |
| `setSkillLocked` | `PUT /api/teams/:id/skills/:sid/lock` (owner session) | upsert `locked`; Unlock also sets `trackedSince` |
| `sweepSkillLifecycle` | Coordinator tick, at start and then once per 24 hours (in-memory timer) | a row with `trackedSince` for each unseen skill; `archivedAt` and `archivedDir`, then the folder move |
| `restoreArchivedSkill` | `POST /api/teams/:id/archived-skills/:sid/restore` (owner session) | the folder move back, then clears `archivedAt` and `archivedDir` and sets `trackedSince` |
| `deleteLocalSkill` | delete in Settings, undo of a learned create | removes the row of an active skill |
| `createLocalSkill` | create in Settings, by the Coordinator, a worker or the review | removes any leftover row under the new name (an archived row gets a `delete` audit dated at its archive time), so a new skill starts clean |
| `updateLocalSkill` | rename in Settings | moves the row to the new name (lock, counters); an archived name is refused with 409 |

| Reader | Where | What it decides |
|---|---|---|
| `skillLifecycles` | `GET /api/skills` (`bootstrap.ts`) | the `lifecycle` object Settings renders |
| `listArchivedSkills` | `GET /api/teams/:id/archived-skills` | the Archived section |
| `assertAgentMayChangeSkill` | `updateLocalSkill` for an agent actor; Coordinator `update_skill` | refuses a write to a locked skill |
| `lockedSkillIds`, `archivedSkillIds` | background review (`memory-consolidation.ts`) | prompt marks; a locked update or an archived-name create is recorded as `rejected` |
| `archivedSkillDirs` | `createLocalSkill` | refuses a name that has an archived copy on disk |
| `sweepSkillLifecycle`, `restoreArchivedSkill` | as above | which skills are due; where the archived folder is |
| Backup and restore | `backup-service.ts` copies the database and the whole skills folder, `.archive/` included | archived skills survive a restore |

Agents never read `.archive/`: the server and the daemon list only top-level folders that hold a `SKILL.md`.

| Failure | Result |
|---|---|
| Folder move into `.archive/` fails | the archive mark is rolled back, the other skills still archive, the sweep logs it and tries again the next day |
| Server stops between the archive mark and the folder move | the skill stays active; the next sweep (at start) moves it |
| Server stops between the restore move and clearing the mark | the skill is active with its old clock, so the sweep at the next start archives it again and Restore works as before |
| A use, a lock, a restore and the sweep at the same moment | each write above is one synchronous call inside the single server process, so none interleaves with another |

## Real-model verification

Run on 2026-12-03 with the OpenCode Go provider `opencode-go/iceman-contributor-free` set as the Coordinator route of a verify-cairn stack built from this change. Every conversation below is a real Coordinator turn on that server. The learned skills in the archive check were seeded (an applied `create` review event, its audit row, and a last-used time moved back), because the real reviews in this run chose to write memories, not skills; the sweep, the lock, the refusal and Restore are the product's own.

| Check | Result |
|---|---|
| A Coordinator conversation asked to use the team skill `release-notes` | The model called the `skills` tool with that id; `useCount` went 0 → 1 and `lastUsedAt` was set |
| The person corrected the release-notes order twice in that conversation | The Coordinator called `update_skill` on `release-notes`, the skill it had loaded, and rewrote step 1 in place ("List breaking changes first under a `Breaking changes` heading"); the idle skill review that followed (message times moved back 31 minutes so the idle gate opened) returned `empty` and appended nothing |
| `deploy-checklist` locked from the Settings row menu, then two corrections and an explicit request to update it | The model called `update_skill`, got the lock refusal, did not retry or create a skill under another name, and showed the person the change it would make; a second explicit request was refused the same way; the idle skill review was `empty`; `SKILL.md` unchanged byte for byte |
| Server restarted with a learned skill idle 100 days, a learned skill idle 40 days, a hand-written skill untouched for 200 days and the locked skill | The startup sweep moved only the 100-day skill to `.archive/`; the 40-day one showed "Unused 40 days · archives Jan 23"; the hand-written and the locked skill stayed; Restore in Settings brought the archived one back with a fresh clock |
