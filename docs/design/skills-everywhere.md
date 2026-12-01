# Skills on every computer — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One shared vocabulary for a computer's skill folder: the content hash over files, the safety check (path escape, case collisions, size and count limits, SKILL.md present) and the two wire routes that report a list and upload files | Anything the runner scans or the server stores | `packages/shared/src/node/computer-skill-files.ts`, `packages/shared/src/protocol/machine-wire.ts`, `packages/shared/src/protocol/machine-api.ts` | `packages/shared/test/computer-skill-files.test.ts` |
| 2 | Runner: scan `~/.agents/skills` and `~/.claude/skills`, refuse unsafe skills, report the full list every 5 minutes and upload only the skills the server asks for | Writing to or deleting from those folders; the runner's own skill loading; the folder the runner uses as its own skills directory | `apps/daemon/src/computer-skills.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/machine-client.ts` | `apps/daemon/test/computer-skills.test.ts`, `apps/daemon/test/computer-skills-report.test.ts` |
| 3 | Server: verify and store reported skills content-addressed, keep one row per computer and name, and fold them into the one list that every consumer reads (list, files, manifest to runners, claim injection, Coordinator and MCP tools, agent allowlists) | Editing, refreshing or deleting a computer-origin skill (409); the Cairn-managed skills directory | `apps/server/src/services/computer-skills.ts`, `apps/server/src/db/schema.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/routes-resources.ts`, `apps/server/src/services/machines.ts` | `apps/server/test/computer-skills.test.ts` |
| 4 | Retire the server-host-only import picker: its route, its schemas, its dialog tab and its tests | Importing from a path or a GitHub address | `apps/server/src/services/skill-import.ts`, `apps/web/src/resources/skill-import-dialog.tsx`, `packages/shared/src/records/skill.ts` | `apps/server/test/skill-import.test.ts` |
| 5 | Web: the Skills page stays one list; a computer-origin row shows one quiet "From <computer>" meta, has no delete menu and opens a read-only view | Any grouping or per-computer filter | `apps/web/src/resources/skills-page.tsx`, `apps/web/src/resources/skill-dialog.tsx` | `apps/web/e2e/skill-import.spec.ts` |

## User scenario

Someone installed Cairn on a MacBook and later added a Mac mini as a second computer. Over the years they put skills such as `deploy-notes` into `~/.agents/skills` on the MacBook, and the mini has its own `~/.claude/skills/review`. Until now a task on the mini could not use the MacBook's skill, and the Skills page could only import from the folders of the machine that hosts the server, one computer at a time. They know nothing about "reporting": they open Settings, Skills, and expect to see every skill they own.

Now each runner looks in its two shared folders every five minutes and tells the server what is there: name, description and a content hash per file. The server asks only for the skills it does not hold yet, checks every file against the reported hash, and adds them to the one list. A row from another computer carries one quiet line, "From macbook", and no delete menu; opening it shows its text read-only with the sentence that it has to be changed on that computer. The next task on any computer receives it through the same distribution Cairn-managed skills already use, so the mini can load `deploy-notes`. Nobody enters a key, pays or runs a command; the files are stored under the server's data directory (`computer-skills`). Cairn never writes into or deletes from `~/.agents/skills` or `~/.claude/skills`. If a folder cannot be read, the runner reports nothing that cycle instead of an empty list; if a skill is refused (binary file, too large, a link that leaves the folders) it is simply not listed and the other skills still are.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A skill appears in one computer's folder | After the next report it is in the single list with "From <computer>", and its files read back | `apps/server/test/computer-skills.test.ts` | this change |
| Another computer starts a task | The skill is part of the manifest source every runner receives, so that task can load it | `apps/server/test/computer-skills.test.ts` | this change |
| Two computers hold the same name with different content | One row; the copy with the newest modification time wins and the older one is kept nowhere visible | `apps/server/test/computer-skills.test.ts` | this change |
| A Cairn-managed skill has the same name | The managed skill stays, the computer copy is not listed | `apps/server/test/computer-skills.test.ts` | this change |
| The skill is deleted from the computer it came from | It leaves the list on the next report; a copy still reported by another computer stays | `apps/server/test/computer-skills.test.ts` | this change |
| The source computer is offline or retired | Offline: its last reported skills stay. Retired: they leave the list | `apps/server/test/computer-skills.test.ts` | this change |
| Someone edits or deletes a computer-origin skill in Cairn | 409 "comes from a skills folder on <computer>; change or remove it there"; the row has no menu | `apps/server/test/computer-skills.test.ts`, `apps/web/e2e/skill-import.spec.ts` | this change |
| A report names a path that escapes, a wrong hash, an oversize file or a mismatched SKILL.md name | 400 and nothing is stored or listed | `apps/server/test/computer-skills.test.ts`, `packages/shared/test/computer-skill-files.test.ts` | this change |
| A skill folder holds a link to a file outside the shared folders, a binary, a file over 500 KB or no usable SKILL.md | That skill is not reported; the rest are | `apps/daemon/test/computer-skills.test.ts` | this change |
| A folder link from `~/.claude/skills` points into `~/.agents/skills` | Followed once, listed once | `apps/daemon/test/computer-skills.test.ts` | this change |
| A skills folder cannot be read | Nothing is reported this cycle, so no skill disappears by accident | `apps/daemon/test/computer-skills-report.test.ts` | this change |
| The file changes between scan and upload | The upload is skipped and the next cycle sends the new version | `apps/daemon/test/computer-skills.test.ts` | this change |
| Runner and server report and upload | Only the skills the server asks for are uploaded | `apps/daemon/test/computer-skills-report.test.ts` | this change |
| A computer reports a modification time in the future | The server keeps the earlier of the reported time and the time it received the report, and keeps that time while the content is unchanged, so a later real edit elsewhere still wins | `apps/server/test/computer-skills.test.ts` | this change |
| The old import picker | The route and the tab are gone; path and GitHub import still work | `apps/server/test/skill-import.test.ts`, `apps/web/e2e/skill-import.spec.ts` | this change |
| A runner older than this change, or a server older than it | The old runner reports nothing, so nothing from it is listed; a new runner against an old server logs one failed report per cycle and carries on | `apps/daemon/test/computer-skills-report.test.ts` | later: no ticket, observed on first mixed-version deploy |

## Decisions

- Name clash between computers: newest modification time wins, ties by report time. Managed skills always win. Undo: change the order in `scanTeamSkills`.
- A skill that is not in a computer's next report is removed from the list. A partial scan never reports.
- Only the two shared folders are reported, never the runner's own skills directory, so a skill deleted in Cairn cannot come back from the Cairn-owned directory.
- The server host is another computer only when it also runs a runner, which the desktop app and every enrolled host does.
- Prior art: Amp and Claude Code both load user and project skills per machine and do not sync them, so there is nothing to borrow beyond the existing manifest distribution; no research note.
