# Task workspace reclamation and the Runner disk floor — plan, 2026-11-29

Today a task's workspace (worktree + `node_modules`, ~1.9 GB) stays on the Runner until the
7-day orphan TTL expires, and a workspace belonging to a finished or archived task is never
reclaimed at all. The Mac mini reached 99% full with 271 workspaces (28.5 GB on disk) while the
product kept claiming work, so writes began to fail. This change reclaims a task's workspace as
soon as the task has ended (done / stopped / closed) or been archived, keeps the branch and the
stored record/diff so the thread still shows its changes and the workspace can be recreated,
never touches a workspace that is in use, and adds a disk floor to the claim loop that tells the
user in the Runner row when the machine cannot start work.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A Runner asks the server which of the workspace ids it holds belong to ended or archived tasks; the server answers per build, excluding any build with an active step and any other team. | Deciding on the daemon what "ended" means; reclaiming workspaces the Runner did not report; archived project rows. | `packages/shared/src/protocol/machine-wire.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/services/machine-workspaces.ts` | `apps/server/test/machine-workspace-reclaim.test.ts` |
| 2 | The daemon removes the worktree of an ended/archived conversation (oldest activity first) but keeps the branch, and skips workspaces that are running/pending, dirty, or carry unpushed commits. | Deleting the project's base repo, deleting branches, deleting step records or diffs, touching plain-folder real directories. | `apps/daemon/src/workspace.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/machine-client.ts` | `apps/daemon/test/workspace-reclaim.test.ts` |
| 3 | Before every claim the Runner checks free space; below the floor it reclaims ended workspaces first, and if space is still short it stops claiming, keeps retrying every 30s, and resumes by itself once space returns. | Reclaiming workspaces of unfinished tasks; deleting anything outside the workspaces root; user-visible settings for the floor. | `apps/daemon/src/workspace-disk.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/workspace-disk-guard.test.ts` |
| 4 | The Runner row shows, in plain words, that a disk shortfall paused new tasks, with the free and required size. | New rows, tabs, dialogs, navigation, or a redesign of the machine list. | `packages/shared/src/records/machine-capabilities.ts`, `apps/web/src/resources/machine-row.tsx`, `apps/web/src/api/mappers.ts`, `apps/web/src/fixtures/records.ts`, `apps/web/test/machine-disk-row.test.ts` | `apps/web/test/machine-disk-row.test.ts` |
| 5 | Agent scratch on the mini lives under one root with a reaper that removes only entries no process is using, and the lane scripts that create scratch write there. | Reaping deployed service directories (`cairn-server`, `cairn-runner`, `cairn-verify`), the owner's files, or anything outside the scratch root. | `scripts/ops/scratch-root.mjs`, `docs/ops/worktrees-and-ports.md` | `scripts/ops/scratch-root.test.mjs` |
| 6 | The Langfuse stack keeps ClickHouse's system-log tables off, bounds traces with a retention setting, and prunes unused images. | Changing Langfuse images, project data, or the traces/observations schema. | `ops/langfuse/docker-compose.yml`, `ops/langfuse/clickhouse-logs.xml`, `docs/ops/langfuse.md` | `scripts/ops/langfuse-bounded.test.mjs` |

## User scenario

A newcomer installs Cairn on a 256 GB Mac and connects it as a Runner. They run ten tasks a day;
each task checks out a repo into `~/.cairn/workspaces/<build id>` and installs dependencies, so
each leaves roughly 1–2 GB behind. Nothing in the product ever cleans that up, so after a month
the disk is full, the Runner silently stops being able to write, and tasks fail on machines that
look online. After this change the workspace of a task that is done, stopped, closed or archived
is removed once the step has ended, its branch and stored diff stay behind so the thread still
shows the change and rerunning the task recreates the checkout. A Runner below its disk floor
first removes ended workspaces (oldest first); if that is not enough, the Runner row says in plain
words how much space it needs and that it paused new tasks instead of starting work that would
fail. The user needs no account or key for this, and their uncommitted work and unpushed commits
are never removed.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A task ends while its step is still running on the Runner | Workspace stays; reclaim is retried after the step ends | `apps/daemon/test/workspace-reclaim.test.ts` | this change |
| A finished task's worktree has uncommitted changes | Workspace stays and the Runner logs why | `apps/daemon/test/workspace-reclaim.test.ts` | this change |
| A finished task's branch has unpushed commits | Workspace stays and the Runner logs why | `apps/daemon/test/workspace-reclaim.test.ts` | this change |
| Another team's Runner reports the id of this team's build | Server does not include it in the answer | `apps/server/test/machine-workspace-reclaim.test.ts` | this change |
| Task is archived but no step ever ran | Nothing to reclaim; no error | `apps/server/test/machine-workspace-reclaim.test.ts` | this change |
| Disk stays below the floor after reclaiming | Runner row says how much is free/needed, no claim for 30s, then retries by itself | `apps/daemon/test/workspace-disk-guard.test.ts` | this change |
| Free space recovers above the floor | Runner starts claiming again without a restart | `apps/daemon/test/workspace-disk-guard.test.ts` | this change |
| Old Runner that does not ask for reclaimable ids | Server is unchanged for it and no workspace is touched | `apps/server/test/machine-workspace-reclaim.test.ts` | this change |
| A Runner row in the browser with an old server that omits the disk field | Row renders exactly as before | `apps/web/test/machine-disk-row.test.ts` | this change |
| Scratch entry still used by a running process | Reaper leaves it in place | `scripts/ops/scratch-root.test.mjs` | this change |
| Langfuse stack restarted from this compose | ClickHouse starts without the system-log tables and with query_log TTL | `scripts/ops/langfuse-bounded.test.mjs` | this change |
