# OAR vNext Phase 1: Headless OAR Runner, Host MCP Bridge, and Monotonic Stream — plan, 2026-12-06

Phase 1 of `docs/design/oar-vnext-architecture-and-plan.md`, gated on Phase 0 (`docs/design/oar-vnext-phase0-probes.md`). Introduces shared OAR stream contracts, host-monotonic JSONL storage with SQLite stream checkpoints in `apps/server`, and the OAR worker engine inside `apps/daemon` retaining proven `process-tree`, `memory-hold`, `task-sleep-prevention`, `self-update`, `git`, and `computer/` modules.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Define OAR-derived stream record, `(runEpoch, oarSeq, globalSeq)` envelope, runtime capability snapshot, and Runner-to-Server WS/HTTP RPC schemas in `packages/shared`. | Task DAG schema and `hc-*` deletion. | `packages/shared/src/protocol/oar-stream.ts`, `packages/shared/src/protocol/machine-wire.ts`, `packages/shared/src/index.ts` | `packages/shared/test/oar-stream-contract.test.ts` |
| 2 | Implement host-monotonic JSONL stream persistence (`~/.cairn/streams/<sessionId>.jsonl`), secret redaction before write, `(sessionId, runEpoch, oarSeq)` idempotent deduplication, `globalSeq` assignment, `afterSeq` catch-up, and SQLite stream-head + view-checkpoint indexing in `apps/server`. | Deleting `step` / `build` / `hc-*` services or migrating schedules and DAG routing. | `apps/server/src/services/oar-stream-store.ts`, `apps/server/src/db/schema/builds.ts`, `apps/server/src/routes-machine.ts` | `apps/server/test/oar-stream-store.test.ts` |
| 3 | Build `apps/daemon` OAR runtime adapter (`apps/daemon/src/oar/`): `HostTools` loopback HTTP MCP (`serveMcpTools`), `cairn-runner mcp-bridge` stdio-to-HTTP subcommand for `mcpServerCredentials`-refusing runtimes (`devin`, `antigravity`), `toolSummary` stripping, and `appendSystemPrompt` -> first-prompt `<agent>` fallback. | Removing `apps/daemon/src/step-*` or `shadow-repo.ts` (deferred until Phase 2 cutover completes). | `apps/daemon/src/oar/adapter.ts`, `apps/daemon/src/oar/host-tools.ts`, `apps/daemon/src/oar/mcp-bridge.ts`, `apps/daemon/src/cli.ts` | `apps/daemon/test/oar-mcp-bridge.test.ts` |
| 4 | Build 3-stage session residency (`active` -> `warm_idle` -> `dispose -> resume` with `process-tree.ts` cleanup and `MemoryHold` integration), Runner `unackedBuffer` replay by `lastAckedGlobalSeq`, and host-owned `ask_user` + sensitive MCP approval pausing wired to `worker-question-forward.ts`. | Full Coordinator `delegate_work` DAG UI, `hc-*` deletion, and Web `StreamView` overhaul. | `apps/daemon/src/oar/session-manager.ts`, `apps/daemon/src/machine-loop.ts`, `apps/server/src/services/worker-question-forward.ts` | `apps/daemon/test/oar-session-lifecycle.test.ts` |

## User scenario

A user dispatches a coding task routed to an OAR Runner on `Mac mini` (`claude` or `antigravity`). The Runner opens an isolated git worktree, attaches Cairn's `HostTools` (`ask_user`, `attach_file`, sensitive external tools) directly or via `mcp-bridge`, streams structured events to `cairn-server` where `globalSeq` increments monotonically across `~/.cairn/streams/<sessionId>.jsonl`, and forwards an `ask_user` question immediately to the owner's conversation. When the MacBook sleeps or the Runner restarts after idle `dispose`, the next prompt resumes `nativeSessionId` with `runEpoch + 1` and replays unacknowledged events cleanly with zero lost or duplicated frames and zero orphan processes.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| OAR `resume` after idle `dispose` restarts `oarSeq` at `0` | Conversation continues seamlessly in the same stream; zero post-resume frames dropped by deduplication | `apps/server/test/oar-stream-store.test.ts` | this change |
| Runner disconnects mid-turn and reconnects with `unackedBuffer` | Server accepts replayed frames after `lastAckedGlobalSeq` idempotently; UI shows zero gaps or duplicate tool rows | `apps/daemon/test/oar-session-lifecycle.test.ts` | this change |
| Client opens long historical stream (>10k records) | Server sends latest SQLite view checkpoint plus tail `globalSeq` records instead of sending a raw partial tail that breaks deterministic folding | `apps/server/test/oar-stream-store.test.ts` | this change |
| `antigravity` or `devin` opens with Cairn host MCP tools | Runner spawns credential-free `mcp-bridge` stdio command with `*_SECRET` env; native session DB receives zero bearer tokens and `toolSummary` does not break strict schemas | `apps/daemon/test/oar-mcp-bridge.test.ts` | this change |
| Worker calls `ask_user` or a gated external MCP tool | MCP handler pauses without hitting OAR turn timeouts; question appears in owner conversation + Needs You and resumes on owner reply or cancels cleanly on task abort | `apps/daemon/test/oar-session-lifecycle.test.ts` | this change |
| `MemoryHold` pressure or `self-update` drain fires while sessions are warm idle | Idle sessions `dispose` via `process-tree.ts` leaving zero orphan child processes while retaining `nativeSessionId` for transparent next-turn `resume` | `apps/daemon/test/oar-session-lifecycle.test.ts` | this change |
| Legacy `hc-*` / `step-*` / `shadow-repo.ts` retirement and Task DAG scheduler | Handled once Phase 1 runners pass production smoke in Phase 2 | `apps/server/test/oar-dag-dispatch.test.ts` | later: oar-vnext-phase2-control-plane |
| Web `HcTerminalPane` removal and converged OAR worker stream UI | Handled after Phase 2 control plane cutover in Phase 3 | `apps/web/test/oar-stream-view.test.ts` | later: oar-vnext-phase3-ui |

## Real-model verification

Run an isolated live server (`tw-dev` or local scratch `CAIRN_HOME`) paired with the OAR-enabled `apps/daemon` Runner on Node 24+, executing real tasks against `claude` and `antigravity` (plus `devin` if configured) that invoke `ask_user` via `HostTools`/`mcp-bridge`, survive a simulated Runner disconnect + `dispose -> resume` cycle, and persist a complete redacted JSONL stream with zero orphan processes (`ps` check). Attach the real `provider/model` and `globalSeq` + `runEpoch` verification log under the `Real-Model-Verify: <provider>/<model> | <evidence>` commit trailer.
