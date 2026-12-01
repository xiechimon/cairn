# Seamless cross-runner switching & workspace continuity — prior art, 2026-12-01

> Purpose: ground Cairn's automatic cross-runner failover and workspace continuity design against designated primary sources before coding.
> Evidence tags: every non-obvious claim is marked `Measured` (directly read in this repository or primary docs in this session), `Inferred` (deduced directly from measured facts), or `Assumed` (unverified externally).

## 1. Designated primary sources inspected

1. **Amp (`ampcode.com/manual`) — designated primary source per `.agents/skills/research/SOURCES.md`**:
   - **Threads & server continuity (`Measured` via `ampcode.com` manual summary)**: threads (prompts, replies, tool calls) live on `ampcode.com` rather than only on a single client terminal.
   - **Shared/remote runners (`Measured` via `ampcode.com` manual summary)**: `amp --no-tui --runner-id <hostname>` and `--share` connect multiple machines to a team workspace so users can route work from the web composer to remote hardware without manual file transfers.
   - **Handoff instead of lossy continuity (`Measured` via `ampcode.com` manual summary)**: rather than pretending live OS state can migrate mid-process across hosts, Amp extracts structured state/files cleanly for a focused successor turn.
2. **Cairn repository execution plane (`Measured` in source)**:
   - Outbound runner model & per-step git credentials (`docs/research/machine-execution-plane.md`, `apps/daemon/src/step-workspace.ts:58-252`, `apps/daemon/src/workspace.ts:171-363`).
   - Current blocker against seamless switching (`Measured`):
     - `apps/server/src/services/machine-routing.ts:316-325,417-426,532-538`: `active-session` in `resolveWorkerCandidates` hard-locks a started task to `sessionMachineId`, and `poolResolution` enforces a 15 s `OFFLINE_FAILOVER_GRACE_MS` delay before failing over when another runner is online.
     - `apps/daemon/src/computer/staging.ts:96-109` & `apps/daemon/src/computer/dispatch.ts:438-440`: ordinary chat `:step-workspace` folders are keyed by `stepId` in local temp staging on the executing runner only and never uploaded or pulled when switching runners.
     - `apps/daemon/src/step-closing-git.ts:70-154`: `github` projects run in `observeOnly` mode at step end (`commitAndPushStep`), leaving uncommitted changes and unpushed local commits stranded on Runner A when Runner B takes the next step; meanwhile `hosted` steps only push `refs/heads/cairn/conv-<buildId>` at step close, omitting uncommitted dirty state after a stopped/failed/held turn.
     - `apps/web/src/chief/turn-failure.tsx:185-277` & `apps/web/src/chief/chief-message-rows.tsx:493-503`: expose manual switch buttons (`改在 {machine} 继续`, `本次改在 {name} 上运行`) even when automatic failover can handle the switch silently.
3. **Git remote ref acceptance & offline transfer primitives (`Measured` via Git / GitHub docs)**:
   - **GitHub custom ref rejection (`Measured` via GitHub docs / web search)**: GitHub rejects pushes to non-standard `refs/*` namespaces or protected rules, and pushes to `refs/heads/*` trigger webhooks and CI runs. Therefore, pushing arbitrary dirty WIP snapshots directly to GitHub branches pollutes user branches and triggers CI storms.
   - **`git bundle` (`Measured` via `git-scm.com` docs)**: `git bundle create <file> ^origin/<base> <wipCommit>` packages only incremental commits/trees since the base branch into a single binary packfile verified by `git bundle verify` and fetched cleanly into another clone without touching GitHub remotes or user branches.
   - **Self-hosted Cairn git server (`Measured` in `apps/server/src/lib/receive-pack-commands.ts:28-35`, `apps/server/src/routes-git-hosting.ts:61-68`)**: Cairn runs its own `git http-backend` with explicit per-step ref filtering (`stepPushRefAllowed`), so allowing `refs/cairn/wip/<buildId>` requires no GitHub compatibility hack and never pollutes `refs/heads/*`.

## 2. Prior-art comparison table

| Approach | Sticky locality when online | Behavior when primary offline / busy | Non-repo chat files | Code repo uncommitted / unpushed WIP | Local-folder projects | User decision required |
|---|---|---|---|---|---|---|
| **Amp threads & runners** | Runs on bound/shared runner (`--runner-id`) | Queues or hands off via server thread state | Server-stored thread artifacts | Repo/remote branch state | Stays on host runner | Target runner selection at launch |
| **Multica / Cairn (prior behavior)** | Hard `active-session` lock on last runner | Holds 15 s grace or blocks indefinitely on `active-session`; offers manual switch button | Trapped on executing runner (`stepId` temp dir) | Only clean commits on `hosted` step completion; `github` observe-only strands local work | Pinned (`local-project`) | Manual `"改在 {machine} 继续"` click |
| **Naive unconditional sync + GitHub WIP branch** | Syncs every command even on same runner | Immediate failover | Re-uploads/downloads `node_modules` & `.git` every turn (slow, bloat) | Pushes `wip/*` branch to GitHub on every turn (CI/webhook spam, PR noise) | Breaks if synced to wrong host | Low, but slow and noisy |
| **Cairn seamless failover (chosen)** | **Sticky preference first (`Inferred` zero sync overhead when online & calm)** | **Immediate (`0 ms`) silent failover when offline or under load (`local`/`explicit-pin`/`host-login` stay pinned)** | **Conversation-scoped lightweight incremental sync (exclude `node_modules`/`.venv`/`.git`, 5 MiB file / 25 MiB total cap, monotonic `version` optimistic lock)** | **`hosted`: push/clear hidden `refs/cairn/wip/<id>`; `github`: incremental `git bundle` on Cairn server (`Inferred` zero GitHub push/CI spam)** | **Strictly excluded (`local-project` remains pinned)** | **Zero — manual switch buttons retired** |

## 3. Architectural decisions derived from research

1. **Keep sticky locality as preference, never as an offline trap (`Inferred`)**: keeping work on the same calm online runner avoids unnecessary sync traffic and keeps warm local caches/tools; dropping the 15 s grace hold when backups exist and softening `active-session` into sticky preference makes failover instant when the primary drops.
2. **Version-gated incremental sync for ordinary chat folders (`Inferred`)**: keyed by `conversationId` instead of `stepId` so multi-turn chats reuse one folder; same-runner turns see matching local & server versions and perform zero file downloads. Monotonic `expectedVersion` (`409` on stale push) prevents a rebooting runner from overwriting newer files written on a failover runner.
3. **Split `hosted` vs `github` vs `local` WIP checkpointing (`Measured` + `Inferred`)**: `hosted` bare repos on Cairn natively store hidden `refs/cairn/wip/<id>`; `github` repos store incremental `git bundle` packs on the Cairn server keyed by monotonic version so GitHub never receives WIP noise; `local` projects stay local-only.
4. **Retire manual switch buttons as single-path cleanup**: removing `POST /api/chief/steps/:stepId/switch-machine` and the web switch buttons prevents divergent scheduling paths and fulfills the owner's zero-decision UX requirement.
