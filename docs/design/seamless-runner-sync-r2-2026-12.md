# Conversation Workspace Incremental Sync (R2) — plan, 2026-12-01

Part 2 of [seamless-runner-switch-2026-12.md](./seamless-runner-switch-2026-12.md) (after R1 sticky routing & silent failover landed in `03fd2e619`).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Server content-addressed workspace blob store, monotonic manifest commit lock (`409` on stale `expectedVersion`), machine wire endpoints (`{digest}` params + 6 MiB body budget), and offline synced file-link fallback in `routes-message-files.ts` | Code-repo WIP refs/bundles (deferred to R3) and UI switch-button retirement (deferred to R4) | `packages/shared/src/protocol/workspace-sync.ts`, `packages/shared/src/protocol/machine-wire.ts`, `packages/shared/src/plain-folder.ts`, `packages/shared/src/tables.ts`, `apps/server/src/db/schema.ts`, `apps/server/src/lib/request-body-limit.ts`, `apps/server/src/services/workspace-sync.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/routes-message-files.ts` | `apps/server/test/workspace-sync.test.ts` |
| 2 | Daemon incremental pull/push (`WORKSPACE_SYNC_STATE_FILE`) on Coordinator chat folders and non-repo step workspaces, skipping excluded dirs (`node_modules`, `.venv`, `.git`, build caches), symlinks, and files exceeding 5 MiB / 25 MiB / 500 files | Hosted/GitHub git repository handoff (deferred to R3) | `apps/daemon/src/workspace-sync.ts`, `apps/daemon/src/computer/coordinator-workspace.ts`, `apps/daemon/src/step-workspace.ts`, `apps/daemon/src/runner.ts`, `apps/daemon/src/machine-client.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/workspace-sync.test.ts` |

## User scenario

Newcomer first: when someone starts an ordinary Coordinator chat on one runner and later continues on another online runner (without creating a Git repository or configuring any extra storage/credentials), the conversation's folder follows automatically through the Cairn server's existing workspace blob directory. If the same runner keeps handling consecutive turns with no remote version change, zero files are re-uploaded or downloaded. If a link in chat points to a file whose original runner went offline, the server serves the synced snapshot copy transparently. Stale offline runners or oversized/excluded/symlink paths are rejected or safely ignored without overwriting newer files.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Same runner runs consecutive turns with no remote version change | Zero file/bundle download; workspace reused locally | `apps/daemon/test/workspace-sync.test.ts` | this change |
| Non-repo Coordinator folder edited on Runner A then read on Runner B | Runner B receives edits and deletions transparently; original-runner offline file links resolve from server snapshot | `apps/server/test/workspace-sync.test.ts`, `apps/daemon/test/workspace-sync.test.ts` | this change |
| Stale offline runner reconnects and pushes older manifest `expectedVersion` | Server rejects with HTTP 409 version conflict; newer runner's files remain intact | `apps/server/test/workspace-sync.test.ts` | this change |
| Path traversal (`../`), symlink, excluded dirs (`node_modules`/`.venv`/`.git`), oversize (>5 MiB file or >25 MiB total) | Rejected or safely skipped without corrupting server or failing the turn | `apps/server/test/workspace-sync.test.ts`, `apps/daemon/test/workspace-sync.test.ts` | this change |
| Code-repo WIP checkpointing (`hosted` / `github` / `local`) and retiring switch-machine buttons | Tracked under R3 and R4 | `apps/daemon/test/workspace-sync.test.ts` | later: R3 |
