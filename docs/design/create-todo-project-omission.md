# A task the owner places in a project never lands in research — plan, 2026-12-04

In the self-use WeChat scenario (`eval/self-use/wechat.ts`, case `task-return`, Haiku 5.5 Coordinator when this was found; the eval default is now Sonnet 5.5) the owner wrote, in Chinese, "create a task in the release-notes project: find the latest version number in RELEASE-NOTES.md, and tell me the result when it is done". The Coordinator called `create_todo` with `title`, `output: "info"` and a quote covering only the part after the colon, and no `projectId`. The task went into the research project and started at once. The model then looked the project up, could not move a started task, archived it, created it again in `release-notes`, and told the owner it had first put it in Research by mistake.

Cause, read from the run's transcript:

1. The model did not have the project's id. In the main thread no project list is in context and `projects` is a deferred tool (its first call answered "Tool projects is not available"), and `create_todo.projectId` says "omit when creating a projectless research task in the research project". With an `info` output, omitting it was allowed.
2. The server took the omission as "belongs to no project" without looking at anything else it knew: the cited owner message named `release-notes`, and the same blind fallback applied to a turn bound to a project (picked in the composer, a project channel, a wake about a task there) and to a split of a project task (`sourceTodoId`).

The server cannot tell "forgot the id" from "belongs to no project", so it no longer guesses. An omitted `projectId` still means the research project when nothing points elsewhere; when something does, the call is refused before anything is written, and the refusal lists the projects with their ids plus the research project's id, so the model retries with one in the next call without another lookup. This follows the existing `create_todo` refusal pattern ("messageIds omitted, but … Nothing was created. Pass …") and reuses the team-memory guard's project-mention rule (`namesProject`), so one rule decides whether owner words name a project. Placing the task in the bound project silently was rejected: an omission in a bound turn is as often a deliberate research lookup (the parameter text says so) as a forgotten id.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `create_todo` without `projectId` reads the full cited owner words (not only the quoted part, plus the owner messages of a turn the cited message replies to) and refuses, listing name and id, when they name a listed project other than the research project | The tool and parameter descriptions, the Coordinator system prompt, `update_todo` moves, `eval/**` | `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/coordinator-request.ts`, `apps/server/src/services/team-memory.ts` | `apps/server/test/research-project.test.ts` |
| 2 | The same refusal when the turn is bound to a project (`turnScopeProjectId`: composer pick, project channel, wake about a task) or the call splits a task of a project (`sourceTodoId`); the research project id named in the refusal is accepted and creates the research project on first use | Turns with no binding and no named project (still the research project), an explicit `projectId` (unchanged), code output without `projectId` (already refused by the schema) | `apps/server/src/services/chief-tools.ts` | `apps/server/test/research-project.test.ts` |

## User scenario

Someone who installed Cairn today has a local project `release-notes` and writes to their Coordinator over WeChat: "create a task in the release-notes project: find the latest version number in RELEASE-NOTES.md, and tell me the result when it is done". The task appears once, in `release-notes`, runs there, and its answer comes back to the same chat. Nothing appears in the research project, nothing is archived, and the reply never mentions a project it got wrong. A plain lookup that names no project ("how large can a SQLite WAL file grow") still goes to the research project as before. No account, key or setting is involved; if the model ignores the refusal, the owner sees no task rather than a task in the wrong project.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The owner names a project only in the words around the quoted request (the WeChat run) | No task in research; the retry with the listed id creates the task in that project | `apps/server/test/research-project.test.ts` | this change |
| The owner replies "OK, create it" to a Coordinator message whose turn named the project | Refused with that project listed; nothing written | `apps/server/test/research-project.test.ts` | this change |
| The turn is bound to a project (composer pick, project channel, wake about one of its tasks) and the call omits `projectId` | Refused with that project listed; nothing written, no research project created | `apps/server/test/research-project.test.ts` | this change |
| A project name appears only incidentally (a file name, a topic) | One refusal; the research id it offers creates the task in research, creating the research project if needed | `apps/server/test/research-project.test.ts` | this change |
| A split of a board task of a project omits `projectId` | Refused with the task's project listed; only the source task exists | `apps/server/test/research-project.test.ts` | this change |
| Nothing points at a project | The task goes to the research project, created on first use, as before | `apps/server/test/research-project.test.ts` | this change |
| Code output without `projectId` | Refused by the schema as before; no research project | `apps/server/test/research-project.test.ts` | this change |
| The owner names the research project itself ("look this up in the research project") in an unbound turn | The task goes to research without a refusal (the mention rule skips the research project) | `apps/server/test/research-project.test.ts` | later: unchanged behavior |
| An explicit `projectId` | Unchanged: the named project, 404 when it is not the team's | `apps/server/test/chief-tools.test.ts` | later: unchanged behavior |

## Real-model verification

`pnpm eval:self-use-wechat` from `eval/` on Anthropic `claude-haiku-5-5` (the scenario's Coordinator model when this was verified; the default is now `claude-sonnet-5-5`) with this source: the four WeChat cases in fresh worlds, the `task-return` case with a real daemon running the task on the seeded `release-notes` project, graded on the database (every task the Coordinator created must be in `release-notes`, even one archived afterwards). Results are recorded in the commit's `Real-Model-Verify` trailer.
