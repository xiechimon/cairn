# Archived closure — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The project list an active surface reads omits archived projects; the archived page asks for them with an explicit named option | Any change to how a project is archived, restored or rendered on the archived page | `apps/server/src/routes-projects.ts`, `apps/web/src/api/hooks.ts`, `apps/web/src/board/project-archive.ts` | `apps/server/test/project-archive-route.test.ts` |
| 2 | One archive-aware read accessor for projects, threads and tasks, and a static check that fails on every server read that can see archived rows outside a named archive, restore, stop or cleanup path | Any change to write paths, schema, migrations or the archive/restore mechanics themselves | `apps/server/src/services/active-records.ts`, `apps/server/src/services/*.ts`, `apps/server/src/routes-*.ts`, `scripts/archived-read-gate.mjs`, `.github/workflows/ci.yml`, `scripts/prepush.mjs` | `scripts/archived-read-gate.test.mjs` |
| 3 | A pending turn of an archived thread is never claimed, and a schedule or wake whose project or thread is archived never fires | Any change to how a turn is produced once it is claimed, or to schedule creation | `apps/server/src/services/machine-claim.ts`, `apps/server/src/services/chief.ts`, `apps/server/src/services/scheduler.ts`, `apps/server/src/services/schedule-run.ts` | `apps/server/test/archived-runtime.test.ts` |

## User scenario

A person archives a project after finishing with it. The sidebar stops listing it, Settings → Model no longer counts its model override, search and the Coordinator do not offer it, and its schedules and Coordinator channel stop waking; the Archived page still lists it with every setting intact, and unarchiving restores exactly what was there. A first-time user needs no account or key beyond the one they already used; the change stores nothing new, and when a stale client still asks for an archived project the existing read-only page answers instead of the active list.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A project is archived while Settings → Model is open | The next project refetch drops its chip and the count matches the sidebar | `apps/server/test/project-archive-route.test.ts` | this change |
| A project has archived tasks but is active | Active task lists, counts and search still include its live tasks and exclude the archived ones | `apps/server/test/archived-runtime.test.ts` | this change |
| An archived project has a due schedule or a pending Coordinator turn | Nothing fires; the task stays untouched until the project is unarchived | `apps/server/test/archived-runtime.test.ts` | this change |
| A developer adds a new list query over projects, threads or tasks | The static check names the file and line and refuses the change | `scripts/archived-read-gate.test.mjs` | this change |
| The archived page is opened with no archived project | The empty state, no active surface change | `apps/web/test/project-archive.test.ts` | later: existing sidebar coverage |
| A read is a deliberate stop or cleanup path that must see archived rows | The module names its reason and the check accepts it | `scripts/archived-read-gate.test.mjs` | this change |
