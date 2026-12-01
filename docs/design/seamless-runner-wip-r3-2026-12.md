# Repo WIP Checkpointing Across Runners (R3) — plan, 2026-12-01

Part 3 of [seamless-runner-switch-2026-12.md](./seamless-runner-switch-2026-12.md) (after R1 sticky routing `03fd2e619` and R2 conversation workspace sync `fd396680c`).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Allow step-scoped credentials to push/fetch hidden `refs/cairn/wip/<conversationId>` on `hosted` repos while still blocking other conversations' WIP refs and foreign heads/tags | Pushing WIP refs to GitHub or external remotes; deleting old main/feature branches | `packages/shared/src/brand.ts`, `apps/server/src/lib/receive-pack-commands.ts`, `apps/server/src/routes-git-hosting.ts` | `apps/server/test/receive-pack-wip-ref.test.ts` |
| 2 | Server atomic WIP git-bundle checkpoint storage (`GET .../wip-bundle/meta`, `PUT .../wip-bundle` with monotonic `expectedVersion` `409` lock + `25 MiB` cap + `26 * MIB` body limit, `GET .../wip-bundle`) scoped by team and conversation without new DB tables | Auto-resolving divergent offline human edits across conflicting runners | `packages/shared/src/protocol/workspace-sync.ts`, `packages/shared/src/protocol/machine-wire.ts`, `apps/server/src/lib/request-body-limit.ts`, `apps/server/src/services/workspace-sync.ts`, `apps/server/src/routes-machine.ts` | `apps/server/test/wip-bundle.test.ts` |
| 3 | Daemon turn/step-end WIP checkpoint save & prepare-time restore (`hosted` via `refs/cairn/wip/<id>`; `github` via incremental server-held git bundle with zero GitHub push; `local` projects explicitly excluded) | Retiring switch-machine UI/routes (done in R4) or mutating `.git/index` during snapshot creation | `apps/daemon/src/wip-handoff.ts`, `apps/daemon/src/machine-client.ts`, `apps/daemon/src/step-workspace.ts`, `apps/daemon/src/runner.ts`, `apps/daemon/src/computer/coordinator-workspace.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/workspace-wip-handoff.test.ts` |

## User scenario

Newcomer first: when someone works on a task or Coordinator conversation backed by a code repository, they never push WIP branches manually or run git stash scripts before switching computers. For Cairn-hosted repos (`hosted`), ending a turn or step silently snapshots uncommitted edits (including untracked files) to hidden `refs/cairn/wip/<conversationId>` on the Cairn server; when another runner picks up the next turn, it restores those exact commits and working-tree changes automatically. For GitHub repos (`github`), unpushed local commits and dirty edits pack into an incremental git bundle uploaded only to the Cairn server's workspace storage—never touching GitHub branches—and restore transparently on the backup runner. Local computer projects (`local`) stay explicitly excluded because the workspace stays pinned to that host.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Step pushes or updates `refs/cairn/wip/<buildId>` on `hosted` repo vs foreign `refs/cairn/wip/<other>` | Own WIP ref create/update/delete succeeds while cross-conversation WIP ref push returns 403 | `apps/server/test/receive-pack-wip-ref.test.ts` | this change |
| `PUT /api/machine/workspaces/:conversationId/wip-bundle` enforces `expectedVersion` 409 lock, 25 MiB cap (`413`), and team/conversation isolation (`404`) | Stale runner commit returns 409; newer bundle stays intact; cross-team access is denied | `apps/server/test/wip-bundle.test.ts` | this change |
| `hosted` repo turn ends with uncommitted edits/untracked files and resumes on Runner B | Runner B restores uncommitted edits cleanly with `HEAD` untouched on real commit | `apps/daemon/test/workspace-wip-handoff.test.ts` | this change |
| `github` repo turn ends with unpushed commits + dirty edits and resumes on Runner B | Runner B restores commits and dirty edits via server WIP bundle with zero push to GitHub; `local` repos are skipped | `apps/daemon/test/workspace-wip-handoff.test.ts` | this change |
| Same runner runs consecutive turns with unchanged WIP fingerprint | Zero redundant WIP bundle download or upload | `apps/daemon/test/workspace-wip-handoff.test.ts` | this change |
| Retiring manual `"改在 ... 继续"` switch buttons and `switch-machine` route | Tracked under R4 | `apps/daemon/test/workspace-wip-handoff.test.ts` | later: R4 |
