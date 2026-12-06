# Cairn OAR vNext Architecture and Phased Plan — record, 2026-12-06

> **Status**: Architecture aligned and scoped (owner decision 2026-12-06: supersedes the `hc` PTY path in `docs/design/hc-phase4-cross-machine-and-retirement.md` and lifts the scope freeze in `docs/design/self-use-convergence.md`).
> **Normative references**: Verified against `@botiverse/oar@0.145.0` contracts/runtime sources and `0xfe-project/eta` (`packages/eta-runtime-oar`, `packages/eta-runtime-kit`, `packages/eta-server`, `apps/eta`).
> **Execution plans**:
> - Phase 0 (ready for implementation): `docs/design/oar-vnext-phase0-probes.md`
> - Phase 1 (ready after Phase 0 passes): `docs/design/oar-vnext-phase1-runner-and-stream.md`

---

## 1. Why Pivot from `hc` PTY to `@botiverse/oar`

Running agent CLIs behind `hc` PTYs forced Cairn's control plane to scrape unstructured terminal text and infer turn boundaries from OSC 7501/7577 escape sequences, leaving exit-code handling, in-flight process cleanup, mid-turn steering/queuing, subagent attribution, and lossless replay brittle.

`@botiverse/oar` (`>= 0.145.0`) replaces PTY scraping with typed `Event` / `RawEvent` streams, explicit session controls (`prompt`, `steer`, `queue`, `withdraw`, `abort`, `compact`, `stopTask`, `dispose`), declarative capability introspection (`installedSessionCapabilities`), and typed failure classifications (`rate_limited`, `quota`, `model_unavailable`, `auth`).

---

## 2. Explicit Scope Pruning (What Is Out)

To keep execution convergence tight and avoid parallel rewrites of already-working systems, the following items from the initial vNext draft are **excluded**:

| Excluded Item | Reason & Evidence |
|---|---|
| **Tauri 2 desktop rewrite (old Phase 5)** | `docs/research/desktop-app-stack-2026-11-08.md` measured WebKitGTK 2.54.1 crashing on Wayland without `WEBKIT_DISABLE_DMABUF_RENDERER=1` and using 484 MB PSS vs Electron's 338 MB PSS; OpenCode dropped `src-tauri/` back to Electron (`#25822`). `apps/desktop` stays on Electron `45.2.1`. |
| **Embedded `@cpajs/cpa` (`CLIProxyAPI`)** | Owner policy routes Coordinator on configured API-key/provider models (`anthropic-ultra`); bundling a consumer-OAuth reverse proxy adds Go process/plaintext-auth surface and account-ban risk without a product requirement. |
| **Generic ACP fallback inside OAR** | `@botiverse/oar` deliberately omits a generic `acp` runtime, and `8ad9098b06` just retired 13,061 lines of custom ACP code. Target OAR's built-in runtimes (`claude`, `devin`, `pi`, `antigravity`, expandable across OAR's 13+ adapters). Any future custom ACP CLI belongs in a separate minimal adapter (`eta-runtime-acp` pattern), never mixed into OAR's stream contract. |
| **Redundant web perf & preview rewrites** | `main` already ships `GET /api/bootstrap` (`apps/server/src/routes-bootstrap.ts`), 24h TanStack Query cache persistence (`apps/web/src/api/query-persist.ts`), dynamic `import()` splitting (`whiteboard-viewer.tsx`, `pdf-viewer.tsx`, `docx-viewer.tsx`, `code-highlight.ts`, `computer-screen.tsx`), and sandboxed HTML iframe preview (`apps/web/src/board/design/design-frame.tsx`, `srcdoc.ts`). Swapping `diff` -> `@pierre/diffs`, `@xterm/xterm` -> `ghostty-web`, `localStorage` -> IndexedDB, or adding in-browser TSX compilation are separate post-cutover slices. |

---

## 3. Target Topology (Single Control Plane + Star Headless Runners)

| Layer | Location | Responsibility |
|---|---|---|
| **L1 Clients** | `apps/web` (Browser/PWA/Electron `apps/desktop`), Mail, IM | Renders unified Coordinator and Worker views from host-persisted monotonic stream snapshots and deltas over WS/HTTP. |
| **L2 Control Plane** | `apps/server` (`tw-dev`, 24/7) | Coordinator brain (`apps/server/src/coordinator/` via `@earendil-works/pi-durable`), long-term memory, schedules, `notification-router.ts` (`evaluatePresenceRouting`), `worker-question-forward.ts`, Task DAG scheduler, centralized Skills/HTTP MCP/Secrets vault, SQLite (`cairn.sqlite`) metadata + host-monotonic JSONL streams (`~/.cairn/streams/<sessionId>.jsonl`). |
| **L3 Execution Plane** | `apps/daemon` refactored into headless OAR Runner (`tw-dev`, `Mac mini`, `MacBook`) | Outbound WS/HTTP registration (zero inbound ports). Hosts `@botiverse/oar` runner engine + `HostTools` / `mcp-bridge` + `computer/` (`cua-driver` & `agent-browser` with `allowForeground` guard) + worktree/git ops + `self-update.ts` + `runner-launch-agent.ts` + `process-tree.ts` + `backend/memory-hold.ts` + `task-sleep-prevention.ts`. |

**Single-dir portability**: Server state remains under `~/.cairn/` (`cairn.sqlite`, `streams/*.jsonl`, deliverables, encrypted secrets); offline host moves use `rsync` of `~/.cairn/` with explicit Runner re-authentication rather than active-active clustering.

**Coordinator isolation**: Keep Coordinator on `apps/server`'s existing `@earendil-works/pi-durable` (`1.5.0`) during Phases 0–2 rather than upgrading to `@botiverse/oar/pi-durable` (`~1.8.0`), avoiding `pi.live` format v3 migration hazards while workers transition to OAR in `apps/daemon`.

---

## 4. Proven OAR Integration Architecture (Aligned with OAR `0.145.0` & Eta)

### 4.1 Host-Monotonic Stream (Solves `resume` `seq` Reset & Partial Tail Loads)

- **Why raw OAR `seq` cannot be the database primary key**: OAR's contract explicitly restarts `seq` at `0` on every `SessionOptions.resume`. Deduplicating on `(sessionId, oarSeq)` would drop every frame after the first `dispose -> resume`.
- **Design**:
  - Each OAR process lifetime gets a monotonic `runEpoch` assigned by the Runner (`1, 2, ...`).
  - `cairn-server` translates incoming `(runEpoch, oarSeq)` events into a **host-monotonic `globalSeq`** per task/session before appending to `~/.cairn/streams/<sessionId>.jsonl` and updating SQLite stream head metadata (`lastGlobalSeq`, `runEpoch`, `nativeSessionId`).
  - Runner buffers unacknowledged outbound events (`unackedBuffer`) and replays from `lastAckedGlobalSeq` on reconnect with idempotent server deduplication on `(sessionId, runEpoch, oarSeq)`.
  - Server maintains compact view snapshots/checkpoints alongside raw JSONL so initial UI opens load from the latest checkpoint + tail delta without forcing clients to fold megabytes of raw `tool_call` payloads or corrupting `reduceSessionView` state with an arbitrary 100-line slice.

### 4.2 `HostTools` + `mcp-bridge` (Solves `ask_user`, Sensitive Actions & `mcpServerCredentials`)

Verified directly against OAR `0.145.0` and `0xfe-project/eta`:

1. **No OAR interactive approval channel for native CLI tools**: OAR runs native CLI tools (`Bash`, `Edit`, `Write`, etc.) unattended (`--dangerously-skip-permissions` / `allow_always`), and `SessionOptions.userQuestions: "host"` is supported only on `claude >= 2.1.274` and `codex >= 0.107.0` (refused by `devin`, `antigravity`, `pi`).
2. **Uniform Host MCP path for `ask_user` and sensitive approvals**:
   - Native coding tools run unattended inside isolated per-task git worktrees.
   - `ask_user`, `request_takeover`, `request_secret`, `attach_file`, and **sensitive external-effect tools** (outbound mail/IM/destructive external MCP) are exposed by the Runner/Server as **Cairn Host MCP tools** (`@botiverse/oar/mcp` `serveMcpTools` on `127.0.0.1` with a per-session bearer token).
   - `ask_user` and sensitive action middleware pause the MCP HTTP tool handler (`AskRegistry` / `worker-question-forward.ts`) until the owner responds via UI/IM, making human-in-the-loop questions and sensitive-action gating work identically across **every** OAR runtime—never delegated to the Coordinator to answer on the owner's behalf (`docs/design/worker-question-forward.md` Decision 3).
   - Worker completion, failure, and blockers wake `parentThreadId` (Global or Project Coordinator thread), which relays status to the user via `notify_user` / IM.
3. **Credential-free `mcp-bridge` for `devin` & `antigravity`**:
   - OAR refuses `mcpServers` carrying `headers` or `env` (`refusedSessionOptions.mcpServerCredentials`) on `antigravity` (because `agy CLI` persists MCP entries in plaintext inside `conversations/<id>.db`) and `devin`.
   - When `installedSessionCapabilities(runtime, installation).refusedSessionOptions.mcpServerCredentials` is set (and `env` is allowed), the Runner passes a **credential-free stdio entry** (`command: cairn-runner, args: ["mcp-bridge", ...]`) and injects URL + bearer/header secrets (`CAIRN_HOST_MCP_URL`, `CAIRN_HOST_MCP_TOKEN`, `*_SECRET`) via `SessionOptions.env` (redacted by OAR's credential rules).
   - For `antigravity`, the HostTools dispatch wrapper strips `agy`'s injected `toolSummary` argument when not declared in the tool's input schema (`#cleanToolInput` pattern).

### 4.3 Honest Per-Runtime Capability Matrix & Fallbacks

No capability is assumed uniform across runtimes; Runner reads `installedSessionCapabilities(runtime, installation)` + method presence before opening sessions or advertising UI controls:

| Runtime | Controls & Stream | Instructions & MCP | Auth & Account Usage |
|---|---|---|---|
| `claude` | `steer`, `queue`, `withdraw`, `abort`, `compact`, `stopTask`, `agentPath` (`attributed` children; child cost unattributed), `resume` | `appendSystemPrompt` + direct HTTP `HostTools` (`serveMcpTools`) | OAR `login`, `logout`, `authStatus`, `accountUsage`; `inspectLimitResets` Linux-only |
| `antigravity` | `steer`, `queue`, `withdraw`, `abort`, `resume`; no `compact`, no `stopTask`, `opaque` subagents; watch CLI 1.5.9 background-command gap (`#1461`) | `appendSystemPrompt` + `mcp-bridge` stdio wrapper + `toolSummary` stripping | OAR `login`, `logout`, `authStatus`, `accountUsage` (`agy -p /usage`) |
| `devin` | `steer` (only when `initialize` advertises `cognition.ai/midTurnPrompts`), `queue`, `withdraw`, `abort`, `resume`; no `compact`, no `stopTask`, `opaque` subagents | `appendSystemPrompt` refused -> **prepend `<agent>...</agent>` instructions to first user prompt** + `mcp-bridge` stdio wrapper | `authStatus` only; no OAR `login`/`logout`, no `accountUsage`/`limitResets` (rate limits surfaced from turn error text) |
| `pi` | `steer`, `queue`, `withdraw`, `abort`, `compact`, `resume`; no `stopTask`, `none` subagents; run via `execution: "subprocess"` to decouple SDK versions from server `pi-durable` `1.5.0` | `appendSystemPrompt` + direct HTTP `HostTools` | Provider keys / auth config; no OAR `login` or `accountUsage` |

### 4.4 Three-Stage Process Lifecycle & Daemon Infrastructure Retention

- **Stages**: *Active* -> *Warm Idle* (5–10 min keepalive for zero-cold-start follow-ups) -> *Dispose & Resume* (on idle timeout, `MemoryHold` pressure, or `self-update.ts` drain: `session.dispose()` + `process-tree.ts` cleanup while keeping `nativeSessionId` in SQLite).
- **Retained proven daemon modules** (do **not** drop in refactor): `machine-client.ts`, `machine-credential.ts`, `machine-enroll.ts`, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `task-sleep-prevention.ts`, `backend/memory-hold.ts`, `git.ts` / `local-merge.ts` / `github-probe.ts` / `github-push-probe.ts` / `host-permissions.ts`, and `computer/` (`cua-driver`, `agent-browser`, `host-screen.ts` `allowForeground` guard).

### 4.5 Task DAG & Worktree Dependency Rules

- DAG node schema: `{ id, title, dependsOn[], assigneeRuntime, targetMachineId?, repoId?, baseBranch?, acceptanceCriteria }`.
- **Worktree branching rules**:
  - `repoId == null` -> skip git worktree creation.
  - `repoId != null` with no same-repo `dependsOn` -> create isolated worktree `cairn/task-<seqNum>` from project base branch.
  - `repoId != null` with upstream same-repo `dependsOn` -> stack from the upstream node's committed branch/SHA (and default to the same machine or push the intermediate ref when cross-machine), instead of branching stale from `main`.
  - Heavy/code DAG nodes require real execution receipts + `acceptanceCriteria` check before completion; Coordinator does not manually check off unexecuted code nodes.

---

## 5. Phased Execution Roadmap

1. **Phase 0 (`docs/design/oar-vnext-phase0-probes.md`)**: Align package `engines.node` to `>=24.0.0`, add `@botiverse/oar@0.145.0` to `apps/daemon`, and run automated real-CLI probe suite across `claude`, `devin`, `pi` (`subprocess`), and `antigravity` including `mcp-bridge` and `dispose -> resume`.
2. **Phase 1 (`docs/design/oar-vnext-phase1-runner-and-stream.md`)**: Shared OAR stream/capability contracts in `packages/shared`, host-monotonic `globalSeq` JSONL store + SQLite checkpoints in `apps/server`, and OAR Runner engine (`HostTools`, `mcp-bridge`, `ask_user`/sensitive gating, 3-stage lifecycle, `unackedBuffer`) in `apps/daemon`.
3. **Phase 2 (`later: oar-vnext-phase2-control-plane-and-hc-retirement`)**: Cut `scheduler.ts`, `claimScheduleWake`, split-task DAG dispatch, `notification-router.ts` (`evaluatePresenceRouting`), and `project-instructions.ts` onto OAR sessions; back up SQLite and retire `apps/server/src/services/hc-*`, `apps/server/src/routes-hc.ts`, `apps/daemon/src/step-*`, `apps/daemon/src/shadow-repo.ts`, and obsolete `step`/`steerPending`/`queuedMessage` tables (with explicit `todo`/`build` projection migration).
4. **Phase 3 (`later: oar-vnext-phase3-ui-and-live-in`)**: Retire `apps/web/src/board/hc-terminal-pane.tsx`, `apps/web/src/resources/hc-machines-panel.tsx`, and `apps/web/src/resources/hc-trajectory-panel.tsx`; converge Worker view on host-monotonic stream rendering while keeping existing Coordinator UI, `side-panel-panes.ts`, `made-files.tsx`, `tasks-panel.tsx`, sandboxed HTML `design-frame.tsx`, and `cua-driver`/`agent-browser` live viewport. Separate optional UI upgrades (`@pierre/diffs`, TSX preview, IndexedDB) follow only after Phase 3 live-in verification passes.
