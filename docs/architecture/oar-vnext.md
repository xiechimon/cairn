# Cairn OAR vNext Architecture and Phased Task DAG Plan — record, 2026-12-06

> **Status**: Comprehensive architecture & execution plan aligned with owner decisions (2026-12-06). Repository facts below are current as of this date; everything under Phases 0–5 is a target and is not in the tree yet.
> **Supersedes**: `docs/design/hc-phase4-cross-machine-and-retirement.md` (this plan retires the `hc` PTY path in Phase 3) and the temporary scope freeze in `docs/design/self-use-convergence.md`.
> **Reference anchors**: Verified against `@botiverse/oar@0.145.0` contracts/runtimes, `@cpajs/cpa@0.1.0`, and `0xfe-project/eta` (`eta-runtime-oar`, `eta-runtime-acp`, `eta-runtime-kit`, `eta-server`, `eta-harness`, `apps/eta`).
> **Core Goal**: Build a 24/7 personal general-purpose Agent Desktop Environment (ADE) built on a single control plane (`tw-dev`), star-topology headless Runners, lossless monotonic record streams, unified Coordinator/Worker UI, dependency-stacked Task DAGs, and a thin Tauri 2 shell—retaining Cairn's personal assistant moat (long-term memory, proactivity/restraint, schedules, IM/mail, `cua-driver`, `agent-browser`).

---

## 1. Three-Layer Star Topology and Single-Directory Portability

| Layer | Deployment | Optionality | Responsibilities |
|---|---|---|---|
| **L1 Presentation (`Clients`)** | Browser / PWA / Tauri 2 thin desktop shell / IM / Mail | Web required; Tauri 2 shell optional | Pure rendering and interaction sharing one `apps/web` SPA and one WS + HTTP wire client. Thin remote mode embeds no server; local mode manages sidecar processes cleanly. |
| **L2 Control Plane (`apps/server`)** | `tw-dev` (24/7 central host) | Required (single center) | Coordinator brain (`@earendil-works/pi-durable`; the clean `1.5.0` -> `1.8.0` upgrade lands in Phase 0), optional embedded `@cpajs/cpa` (`CLIProxyAPI` on `127.0.0.1`), memory & proactivity, schedules, `notification-router.ts` over `thread-presence.ts` (`evaluatePresenceRouting`), `worker-question-forward.ts`, Task DAG scheduler, centralized Skills/HTTP MCP/Secrets vault, `/git/` hosted git relay, SQLite metadata (`~/.cairn/server/server.db`), and host-monotonic JSONL streams. |
| **L3 Execution Plane (`apps/daemon` refactored as `cairn-runner`)** | `tw-dev` local + `Mac mini` + `MacBook` | Per host (headless daemon) | Thin headless daemon connecting outbound via WS/HTTP (zero inbound ports). Dual runtime adapters (`@botiverse/oar` + Eta-style standalone ACP fallback), `HostTools` / `mcp-bridge`, `computer/` (`cua-driver` + `agent-browser` with `allowForeground` guard), git worktrees, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `memory-hold.ts`, and `task-sleep-prevention.ts`. |

### 1.1 Single-Directory Portability (`~/.cairn/`) and Host Migration

All control-plane persistent state lives strictly inside `~/.cairn/`. Today that is `~/.cairn/server/` (`server.db`, `secretbox.key`, `vapid.json`), `~/.cairn/skills/`, `~/.cairn/server/repos/`, and `~/.cairn/server/attachments/` (`apps/server/src/config.ts`). vNext adds:
- `~/.cairn/server/server.db`: Structured low-frequency state (teams, projects, tasks, `task_dag`, `task_dag_node`, schedules, memory, approvals, Runner registry, stream checkpoints/indexes, token & quota rollups) — the same SQLite file, growing the new tables; no second database.
- `~/.cairn/streams/<sessionId>.jsonl` (new): Append-only host-monotonic record stream keyed by `globalSeq` (zero SQLite write-lock contention for token streaming; supports `afterSeq` / `beforeSeq` paging and lossless offline replay).
- `~/.cairn/deliverables/` (new): Versioned deliverables (HTML/React artifacts, PPTX, PDF, images).
- `~/.cairn/secrets/` (new): Encrypted credentials (`0600` permissions: vault secrets, MCP OAuth tokens, and `@cpajs/cpa` state/auth directory under `~/.cairn/secrets/cpa/auths`).

**Host Migration**: No active-active clustering or split-brain replication. Moving the central server uses offline cutover: stop old `cairn-server` -> `rsync` `~/.cairn/` (or restore via `scripts/ops/backup-server-db.sh`) -> start on new host -> update `serverUrl` and re-authenticate Runners via `machine-enroll` / `machine-credential` (avoiding Runner identity conflict if the old central host also ran a local Runner).

---

## 2. Execution Model, Subscriptions, and Dual-Adapter Runtime Seam

### 2.1 Coordinator (`pi-durable`) vs Worker (OAR + Standalone ACP Fallback)

- **Coordinator Brain (`apps/server/src/coordinator/`, `@earendil-works/pi-durable` `~1.8.0`)**:
  - Zero legacy user `pi.live` migration constraint (owner confirmed zero external users): upgrade cleanly from `1.5.0` to `~1.8.0` in lockstep with `@botiverse/oar` so workspace `@earendil-works/pi-ai` / `pi-durable` versions stay unified.
  - Handles 24/7 personal assistant workflows: chat, long-term memory consolidation/pre-expiry folding, proactivity & restraint, schedules, mail/IM entry points, lightweight direct tools, and Task DAG delegation.
  - **Model Connectivity**: Supports direct API-key/configured providers AND optional embedded **`@cpajs/cpa` (`CLIProxyAPI` v8.1.8)** child process managed on-demand by `cairn-server`:
    - Strictly bound to `127.0.0.1` (`server.host: '127.0.0.1'`, free port picked automatically);
    - Auth files under `~/.cairn/secrets/cpa/auths` (`0700`/`0600`) with OAuth login flow relayed through `cairn-server` settings UI (since `tw-dev` is headless);
    - Exposes OpenAI/Anthropic-compatible local base URL to `pi-durable`, with a **one-click API-key switchback** in settings whenever subscription rate limits or upstream account-risk flags occur.
- **Worker Runtimes (`apps/daemon` via unified `SessionRuntime` seam, directly modeled on `0xfe-project/eta`)**:
  - **Primary Adapter (`@botiverse/oar@0.145.0`)**: Drives official vendor CLIs & native logins (`claude`, `devin`, `pi`, `antigravity`; expandable to OAR's remaining built-in runtimes such as `codex`, `opencode`, `kimi`, `grok`, `qwen`, `qoder`, `factory`, `codebuddy`, `dsh`, `bottega`).
  - **Generic ACP Fallback Adapter (Eta `packages/eta-runtime-acp` pattern)**: Because `@botiverse/oar` intentionally omits a generic `acp` runtime, custom/community ACP agents live in a **separate thin adapter** alongside OAR behind Cairn's `SessionRuntime` interface—not stuffed into OAR's record stream:
    - Reads per-machine `~/.cairn/acp.json` (`{ agents: AcpAgentConfig[] }`, validated atomically so malformed config refuses writes rather than dropping entries);
    - Spawns `@agentclientprotocol/sdk` stdio subprocesses (`AcpAdmin`, `AcpCatalog`, `AcpProcess`, `AcpDelegate`, `AcpTranslator`) in the task worktree `cwd`;
    - Answers `session/request_permission` automatically (`allow_once` / `allow_always`), exposes Cairn's `HostTools` HTTP MCP + plugin MCPs via `session/new`, and folds `session/update` notifications into the same unified host stream events.

### 2.2 Global vs Project Threads and Worker Callback Routing

- One unified Coordinator brain across **multi-scope threads** (`Global` thread synced with IM/Mail + `Project` threads automatically mounting project repo, `project.instructions`, default Runner, and project skills/MCP).
- Every `delegate_work` binds an immutable `parentThreadId`.
- **Strict Message / Question / Approval Separation**:
  1. **Worker -> Coordinator -> User**: Workers never send direct chat/IM prose to the user. Task completion, failure, and rate-limit stops wake `parentThreadId`, and the Coordinator reports to the user via `notify_user` / IM.
  2. **Worker `ask_user` -> Direct to User**: Per owner decision 3 of `docs/design/self-use-convergence.md` (implemented by `docs/design/worker-question-forward.md`), Worker questions forward immediately into the owner's active conversation and Needs You inbox; one-click answer resumes the blocked tool call, and the Coordinator never answers on the user's behalf.
  3. **Sensitive Host Actions -> Approval Gate**: Native CLI coding tools (`Bash`, `Edit`, `Write`) run unattended inside isolated worktrees; **Cairn Host MCP tools with external side effects** (outbound email, external IM send, destructive external MCP calls) pause at server approval middleware (`approvalMiddleware` / `actionProposal`) until the user clicks Allow/Deny.

---

## 3. OAR Integration Contracts, Host MCP Bridge, and Honest Capability Matrix

Verified against `@botiverse/oar@0.145.0` and `0xfe-project/eta`:

### 3.1 Host-Monotonic `globalSeq` Stream (Fixes `resume` `seq=0` Reset & Partial Tail Folding)

1. **Epoch + Global Sequence**: OAR resets `seq` to `0` on every `SessionOptions.resume`. The Runner tags every emitted record with `(runEpoch, oarSeq)`. `cairn-server` deduplicates idempotently on `(sessionId, runEpoch, oarSeq)` and assigns a strictly monotonic **`globalSeq`** before appending to `~/.cairn/streams/<sessionId>.jsonl` and updating `~/.cairn/server/server.db`.
2. **View Checkpoints + Tail Paging**: Because partial raw tails (e.g., last 100 lines) break deterministic state folding (`reduceSessionView` / cumulative token totals / open `tool_call` matching), `cairn-server` persists periodic `ViewCheckpoint` snapshots in SQLite (or stream checkpoint frames) alongside `globalSeq`. Initial UI opens hydrate from the latest checkpoint + tail `globalSeq` delta (`afterSeq`), and scrolling upward fetches older raw chunks via `beforeSeq`.
3. **Secret Redaction**: All OAR `rawEvents()` and ACP outputs pass through Cairn's unified `redact` pipeline before writing to JSONL or broadcasting over WS.

### 3.2 `HostTools` (`serveMcpTools`) + Credential-Free `mcp-bridge`

- **Single Host MCP Surface (`HostTools`)**: Runner hosts Cairn's session tools (`ask_user`, `request_takeover`, `request_secret`, `attach_file`, `create_subtask`, artifact/task tools, and sensitive external tools) on `127.0.0.1` via `@botiverse/oar/mcp` `serveMcpTools` (protected by a per-session bearer token) rather than relying on OAR's limited `userQuestions: "host"` (which only `claude` and `codex` support and which declines non-question tool permissions).
- **Fixed Loopback Gateway + `mcp-bridge` for `devin` / `antigravity` (`mcpServerCredentials` Refusal)**:
  - OAR refuses `mcpServers` carrying `headers` or `env` (`refusedSessionOptions.mcpServerCredentials`) on `antigravity` (because `agy CLI` writes MCP configs verbatim into plaintext `conversations/<id>.db`) and `devin`.
  - Following Eta (`eta-runtime-oar/src/delegate.ts` + `eta-runtime-kit/src/mcp-bridge.ts`): when `installedSessionCapabilities(runtime, installation).refusedSessionOptions.mcpServerCredentials` is present, Runner passes a **credential-free `stdio` entry** (`command: cairn-runner, args: ["mcp-bridge", ...]`) and injects URL + bearer/header values via `SessionOptions.env` (`CAIRN_HOST_MCP_URL`, `CAIRN_HOST_MCP_TOKEN`, `*_SECRET`), which OAR automatically redacts from logs/streams.
  - For HTTP MCP connectors reused across `resume`, the Runner exposes a stable local loopback proxy endpoint per Runner (or updates `SessionOptions.mcpServers` cleanly on each `resume` open) so resumed CLI sessions never call dead ephemeral ports (avoiding Eta `#833`).
  - **Antigravity `toolSummary` sanitization**: Host tool invocation wrapper strips undeclared `toolSummary` fields injected by `agy` before schema validation.

### 3.3 Full OAR Capability Matrix & Honest Runtime Fallbacks

All UI controls and Runner options are driven by `installedSessionCapabilities(runtime, installation)` + method checks (`Session.steer`, `Session.withdraw`, `Session.compact`, `Session.stopTask`, `runtime.login`, `runtime.accountUsage`), never hard-coded assumptions:

| Domain | OAR API | Cross-Runtime Reality & Cairn Behavior |
|---|---|---|
| **Sessionless Inventory** | `installation()`, `install()`, `update()`, `checkUpdate()`, `upgrade()`, `orientation()` | Settings page aggregates installed version, upstream version, ownership (`self-managed` / `Nix` / `Homebrew`), and one-click upgrade across all Runners. |
| **Auth & Quotas** | `login()`, `logout()`, `authStatus()`, `accountUsage()`, `inspectLimitResets()` | `claude` & `antigravity` support browser/OAuth `login` + `accountUsage` directly in settings (replacing terminal login popups); `devin` lacks OAR `login` & `accountUsage` (shows `authStatus` + terminal/CLI guidance when unauthenticated and reads rate limits from turn failure text); `pi` uses provider keys (`createPiProviderAuth`); `inspectLimitResets` runs on Linux `claude` only (`unsupported_platform` on macOS/Windows). |
| **Pre-run Capabilities** | `installedSessionCapabilities()`, `listModels()` (with `effort`/`tier`) | Pre-run composer dynamically enables/disables `steer`, `compact`, `stopTask`, `images`, `effort` based on real installation declaration; server rejects unsupported combos with typed `rejected` errors. |
| **Instructions Injection** | `appendSystemPrompt` vs first-prompt `<agent>` fallback | `claude`, `antigravity`, `pi` receive Cairn `project.instructions` + team rules via `appendSystemPrompt` (and `.cairn/BRIEF.md` excluded from git status); `devin` refuses `appendSystemPrompt` -> automatically falls back to prepending `<agent>...</agent>` to the first user prompt (Eta `#introduced` pattern, skipped on resume for `KEEPS_APPEND_ON_RESUME` runtimes). |
| **Session Controls** | `prompt`, `steer`, `queue`, `withdraw`, `abort`, `deliver`, `compact`, `stopTask` | Mid-turn composer uses `steer` where `Session.steer` exists (falling back to `queue` + `withdraw` edit/cancel); `compact` disabled when `manualCompaction.kind === 'unsupported'` (`devin`, `antigravity`); `stopTask` shown only when declared (`claude`). |
| **Subagent Attribution** | `agentPath`, `AttributionTier` | Nested subagent tree & token attribution rendered when `attribution` is `attributed` or `nested` (`claude`, `codex`, etc.; note `claude` child spend is unattributed in totals); `devin` / `antigravity` (`opaque`) and `pi` (`none`) render clean root tool calls without fabricating child trees. |

**OAR Version Discipline**: Exact pinned version (`@botiverse/oar: "0.145.0"`) will be isolated behind a new `apps/daemon/src/runtime/oar/` adapter (Phase 2); upgrades follow SOP: bump version -> run 4-runtime real CLI smoke matrix -> merge -> Runner `self-update.ts` rollout.

---

## 4. Detailed Task DAG & Dependency-Stacked Worktree Architecture

### 4.1 DAG Schema (`task_dag` & `task_dag_node` in `~/.cairn/server/server.db`)

Large multi-step tasks are decomposed by the Coordinator (or a Planner Worker) into a structured **Task DAG** previewed in the UI for user approval before execution starts:
- **DAG Header**: `{ dagId, parentThreadId, rootTodoId, status: 'draft' | 'approved' | 'running' | 'paused' | 'completed' | 'failed' | 'aborted', createdAt }`.
- **Node Fields**:
  - `id`, `title`, `description`, `acceptanceCriteria`
  - `dependsOn: string[]` (acyclic verified by topological sort before approval/mutation)
  - `assigneeRuntime` (`claude` | `devin` | `pi` | `antigravity` | `acp.<id>` | `coordinator_review`)
  - `assigneeModel?`, `effort?`, `targetMachineId?`
  - `repoId?`, `workspaceMode: 'worktree' | 'readonly' | 'none'`
  - `baseBranch?`, `worktreeBranch?` (`cairn/task-<seqNum>`), `headSha?`, `handoffRef?` (`refs/cairn/tasks/<nodeId>`)
  - `status: 'pending' | 'blocked_upstream' | 'queued' | 'running' | 'waiting_input' | 'rate_limited' | 'parked_offline' | 'completed' | 'failed' | 'stale_upstream' | 'aborted'`
  - `sessionId?`, `runEpoch`, `outputSummary?`, `deliverableIds[]`, `retryStreak`, `lastFailureCode?`

### 4.2 Worktree & Dependency Branch-Stacking Rules

Eliminating stale-base collisions while respecting read-only tasks and cross-machine hops:

1. **Non-repo or coordination nodes (`repoId == null` or `workspaceMode === 'none'`)**: Skip all git/worktree steps.
2. **Read-only repo inspection nodes (`workspaceMode === 'readonly'`)**: Open a clean detached worktree at `baseBranch` / target `headSha` without creating a deliverable branch or dirtying the primary checkout.
3. **Root code nodes (`workspaceMode === 'worktree'`, zero same-repo `dependsOn`)**: Runner automatically creates an isolated worktree & branch `cairn/task-<seqNum>` from the project's `baseBranch` (`git fetch origin` first when online).
4. **Single same-repo upstream dependency (`dependsOn` has 1 node `U` in the same `repoId`)**:
   - **Same Runner host**: Stack `cairn/task-<V.seqNum>` directly onto `U.headSha` via `git worktree add`.
   - **Cross-machine (`U` ran on `tw-dev`, `V` targets `Mac mini`)**: When `U` completes with uncommitted or unpushed commits, `U`'s Runner commits/bundles and pushes `refs/cairn/tasks/<U.id>` to `cairn-server`'s built-in `/git/` host (`apps/server/src/routes-git-hosting.ts`)—or configured remote—and `V`'s Runner fetches `refs/cairn/tasks/<U.id>` as the starting commit for `cairn/task-<V.seqNum>`.
5. **Multi-upstream fan-in (`dependsOn` has >= 2 nodes `U1..Uk` in the same `repoId`)**:
   - **Never silently auto-merge** across divergent branches. Runner creates `V`'s worktree from `baseBranch`, fetches every `U_i.handoffRef`, injects `U1..Uk` branch names, commit SHAs, summaries, and diff stats into `V`'s brief, and instructs `V` to merge/integrate them explicitly and resolve conflicts (pausing into `needs_attention` if unresolvable).
6. **Worktree GC & Disk Guard**: Retention sweeps (`diskGuard` + 7-day post-merge/archive TTL) explicitly **pin** any worktree whose `headSha` is still referenced by non-terminal downstream DAG nodes before running `git worktree remove`.

### 4.3 DAG Scheduling, Failure, Invalidation & Closure Edge Cases

- **Cycle / Invalid Ref Guard**: `create_dag` / `edit_dag` runs Kahn topological validation and verifies referenced `repoId` / `targetMachineId` / `assigneeRuntime` before persisting or starting.
- **Upstream Failure Isolation**: If `U` enters `failed` or `aborted`, all direct/transitive dependents move to `blocked_upstream` and never dispatch on partial work.
- **Upstream Retry / Edit Invalidation (`stale_upstream`)**: If the user (or retry policy) re-runs or edits an already-completed upstream node `U` while downstream node `V` is queued/running/completed, `cairn-server` aborts any active run of `V`, marks `V` and its descendants `stale_upstream`, and re-queues them once `U` emits a new `headSha`.
- **Coordinator Closure Rule**: Coordinator cannot mark a code/research Worker DAG node `completed` by hand without a real recorded worker completion receipt (`headSha` or deliverable record) and `acceptanceCriteria` verification.
- **Mid-Run User DAG Edits**: Adding/removing pending nodes or changing `assigneeRuntime`/`targetMachineId` on unstarted nodes takes effect dynamically without aborting unrelated already-running sibling branches.

---

## 5. Unified UI Architecture & Mandatory Prototype-First Workflow

### 5.1 Phase 0.5: Interactive Grayscale UI Prototype (Before Refactoring `apps/web/src`)

Before touching React UI components, design and validate 1–3 structurally distinct layout directions using `options-prototype`:
- Deliverable: `.claude/prototypes/oar-vnext/index.html` (grayscale only, real Cairn copy from `CONTEXT.md` / i18n, interactive state switching with number keys + `E`, element notes explaining every structural choice, verified against `apps/web/DESIGN.md` tokens, published to MacBook review index `http://127.0.0.1:8977/...`).
- Must cover all core states: empty/onboarding, Coordinator stream + inline DAG approval card, active Worker `StreamView` (`agentPath` nested tree, queue/withdraw, `ask_user` card, `rate_limited` relay card), 6-tab right Inspector (DAG graph, `@pierre/diffs` + `@pierre/trees`, sandboxed preview, `ghostty-web` shell, live device viewport, memory), and narrow/mobile drawer responsiveness.

### 5.2 Unified Three-Column ADE & Single Isomorphic `StreamView`

Delete `<HcTerminalPane>` (`apps/web/src/board/hc-terminal-pane.tsx`), `apps/web/src/resources/hc-machines-panel.tsx`, `apps/web/src/resources/hc-trajectory-panel.tsx`, the `hc` API client `apps/web/src/api/hc.ts`, and their callers (`apps/web/src/board/side-chat.tsx`, `apps/web/src/resources/machines-page.tsx`). Maintain **one isomorphic `StreamView`** driven by unified `StreamItem[]` with `displayMode`:

| Dimension | `displayMode="coordinator"` | `displayMode="worker"` |
|---|---|---|
| **Data Model** | `StreamItem[]` (mapped from `pi-durable` `1.8.0` entries) | `StreamItem[]` (projected deterministically from host-monotonic stream + checkpoints) |
| **`tool_call` / `thinking`** | Collapsed by default to single-line summaries (click to inspect full input/output) | Expanded full engineering trace (commands, file diffs, `agentPath` nested subagent trees) |
| **Task / DAG Cards** | Inline editable Task DAG preview/approval cards & live Worker summary cards (click opens Worker `StreamView` in place) | Top bar showing Runner host, runtime, model, stacked worktree branch, `globalSeq`, token/time counters, and DAG upstream/downstream links |
| **Bottom Composer** | Chat input + attachments + skills/commands | Capability-gated `deliver` (`steer` or auto-downgrade `queue`), pending queue list with `withdraw`/edit, `compact`, `abort`, `stopTask`, and `resume` continuation on idle/disposed sessions |

### 5.3 Right Inspector (6 Tabs, Evolving `side-panel-panes.ts`)

1. **Tasks & DAG**: Interactive DAG dependency graph, per-node status, stacked branches, retry/invalidate actions.
2. **Diff & Files (`@pierre/diffs` + `@pierre/trees`)**: Worktree aggregate diff + file tree, Unified/Split toggle, inline edit mode, virtualized for 50+ changed files.
3. **Deliverables Preview**: Extends existing `apps/web/src/board/design/design-frame.tsx` & `srcdoc.ts` (`sandbox="allow-scripts allow-forms allow-downloads"` + strict `withPreviewCsp` blocking parent DOM/Cookie/Storage access) for HTML artifacts, plus an **in-browser isolated JSX/TSX compilation worker** (using local bundled compiler/runtime assets served under strict same-bundle CSP rather than unpinned external CDN scripts) for interactive React component deliverables, with version diffing and element comments (`made-files.tsx` / `artifact-panel.tsx`).
4. **Manual Shell (`ghostty-web`)**: Pure human-operated auxiliary terminal per Runner (`tw-dev`, `Mac mini`, `MacBook`), **zero coupling to agent state machines**; gated on Phase 0 CJK IME, `Ctrl+C`, and `Cmd+K` verification (retaining `@xterm/xterm` as immediate fallback only if `ghostty-web` `0.4.0` fails IME).
5. **Live Viewport**: `cua-driver` (`bounded` / `standard` permission switch) + `agent-browser` on-demand streaming per Runner (`computer-screen.tsx`, `browser-pane.tsx`).
6. **Memory**: Existing `apps/web/src/chief/memory-panel.tsx` (rendered by `board/home-c.tsx`, `chief/memory-dialog.tsx`, `pages/project-settings-page.tsx`) wired to Coordinator/Project memory entries.

### 5.4 Web Performance Architecture (Real Delta Over `main`)

`main` already ships `GET /api/bootstrap` (`apps/server/src/routes-bootstrap.ts`), 24h TanStack Query persistence (`apps/web/src/api/query-persist.ts`), lazy chunk imports (`excalidraw`, `pdfjs-dist`, `docx-preview`, `shiki`, `novnc`), and HTML sandbox CSP. vNext targets the remaining bottlenecks:
1. **Strict Lazy Splitting for New Heavy Packages**: Force `React.lazy` on `@pierre/diffs`, `@pierre/trees`, `ghostty-web` WASM, and TSX preview worker; keep core entry bundle gzip **< 150 KB**.
2. **Upgrade Local Snapshot Cache to IndexedDB**: Migrate `query-persist.ts` from synchronous `localStorage` to asynchronous IndexedDB storing sidebar projects, active task metadata, and the latest `ViewCheckpoint` + 50 tail items per recent thread for **0ms local first paint** while single WS `subscribe(sessionId, afterSeq)` syncs deltas in the background.
3. **Checkpoint + Backward `beforeSeq` Windowing**: Server sends latest `ViewCheckpoint` + latest 100 `globalSeq` records on open, with virtualized (`@tanstack/react-virtual`) upward lazy loading via `beforeSeq` for 10k+ line tool outputs at 60/120 FPS.
4. **Performance Gate (Gate 7)**: Cached/Tauri hot & cold TTI **< 150 ms** (local/warm cache ready state); project/worker/inspector tab switch **< 30 ms** with zero full-screen loading spinners.

---

## 6. System Engineering Guarantees and Tauri 2 Thin Shell

### 6.1 Runner Reliability, Process Lifecycle, and Security

- **3-Stage Worker Lifecycle**: *Active* -> *Warm Idle* (5–10 min keepalive for zero cold-start follow-up) -> *Dispose & Resume* (on timeout, `MemoryHold` pressure, or `self-update.ts` drain: `session.dispose()` + `process-tree.ts` descendant kill while persisting `nativeSessionId` + `runEpoch`).
- **Retained Proven Daemon Modules**: Preserve `machine-client.ts`, `machine-credential.ts`, `machine-enroll.ts`, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `task-sleep-prevention.ts`, `backend/memory-hold.ts`, `git.ts` / `local-merge.ts` / `github-probe.ts` / `github-push-probe.ts` / `host-permissions.ts`, and `computer/` (`cua-driver`, `agent-browser`, `host-screen.ts` `allowForeground` guard).
- **Reconnect & Dedupe**: Runner `unackedBuffer` replays from `lastAckedGlobalSeq`; server deduplicates `(sessionId, runEpoch, oarSeq)` idempotently.
- **Offline / Rate-Limit / Concurrent Input**:
  - Multi-client concurrent sends deduplicate by `clientMessageId` and serialize strictly in server queue order.
  - Offline target Runner (`MacBook` lid closed) parks tasks in `parked_offline` with configurable TTL and auto-resumes on reconnect.
  - Rate-limited OAR sessions read `accountUsage()` reset timestamp where available (or turn error text on `devin`) -> enter `rate_limited` with countdown + one-click Wait-for-Reset or Switch-Profile/Runtime relay.
- **Node 24 Baseline**: Align `package.json` `engines.node` to `>=24.0.0` across workspace packages (`.nvmrc` and CI workflows already run Node 24) and verify `better-sqlite3` / `sharp` native builds across `tw-dev` (Linux), `Mac mini` (macOS), and `MacBook` (macOS).

### 6.2 Tauri 2 Desktop Shell (`Phase 5`, Replacing Electron `apps/desktop`)

- **Dual Mode**:
  1. **Remote Thin Client (Default)**: Connects to `tw-dev` `cairn-server` over HTTPS/WS/Tailscale; embeds zero server/Node/SQLite processes; macOS idle RAM target **< 120 MB** (active WebView + tray + native notifications + global shortcuts + `tauri-plugin-updater`).
  2. **Local Embedded Mode**: Spawns bundled Node 24 server/runner sidecars + `@cpajs/cpa` Go binary when running standalone without `tw-dev`.
- **Mandatory Risk Gates Before Retiring Electron** (addressing `docs/research/desktop-app-stack-2026-11-08.md` findings):
  - Verify Linux Wayland WebKitGTK stability (explicitly handling `WEBKIT_DISABLE_DMABUF_RENDERER` if needed and measuring real PSS);
  - Verify `apps/web` Chromium CSS features (`field-sizing`, `@container`, `color-mix`, `popover`, Tailwind v4 `oklch`) render cleanly on WKWebView and WebKitGTK;
  - Verify `better-sqlite3` (or `node:sqlite` migration) inside standalone local-mode sidecar before deleting `apps/desktop`.

---

## 7. Codebase Audit: Accurate Retirement & Reuse Map

1. **Legacy State Tables & Memory Bindings to Retire (Verified Against `apps/server/src/db/schema/`)**:
   - Retire obsolete worker-step state tables: `step`, `steer_pending` (`steerPending`), `queued_message` (`queuedMessage`), `stop_pending` (`stopPending`), `step_quota`, `step_subscription`, `step_schedule`, `step_blocker_handoff` (note: `workerQuestion` is **not** a separate table—it lives as `ASK_USER_QUESTION_KIND` JSON inside `message` / `chiefMessage` and moves cleanly onto unified stream events + `worker-question-forward.ts`), plus `hc-*` in-memory `taskBindings` and `build-stalled-sweep.ts`.
   - Migrate `todo` / `build` / `message` projection onto `session`, `task_dag`, `task_dag_node`, `stream_checkpoint`, and JSONL streams.
   - Re-wire the 3 real `hc` dispatch entry points (`claimScheduleWake`, split-task dispatch, `listSecretsWithEnvValues`) plus `apps/daemon/src/step-*` and `apps/daemon/src/shadow-repo.ts` removal.
2. **Existing Mature Modules to Reuse Directly**:
   - **Notification Presence Routing**: `apps/server/src/services/thread-presence.ts` (`evaluatePresenceRouting`, called from `notification-router.ts`) — wire OAR `waiting_approval` / `needs_attention` / `rate_limited` / `done` / `failed` directly into existing desktop-active -> away-IM/WebPush routing.
   - **Worker Question Forwarding**: `apps/server/src/services/worker-question-forward.ts` — keep Decision 3 direct owner forwarding triggered by `HostTools` `ask_user`.
   - **Project Instructions Parity**: `apps/server/src/services/project-instructions.ts` (`projectTurnContextTraced`) — feed `project.instructions` and project-scoped team context to both Coordinator and Worker (`appendSystemPrompt` / `<agent>` fallback / `.cairn/BRIEF.md`).
   - **Right Panel & Artifact Foundation**: `apps/web/src/board/side-panel-panes.ts`, `browser-pane.tsx`, `computer-screen.tsx`, `made-files.tsx`, `tasks-panel.tsx`, `apps/web/src/chief/memory-panel.tsx`, `design/design-frame.tsx`, `design/srcdoc.ts`.

---

## 8. Phased Execution Plan & Quantified Acceptance Gates

### Phase Breakdown

- **Phase 0 — Runtime Alignment & Empirical Probes (Blocks Execution)**:
  - `T0.1`: Align `engines.node` to `>=24.0.0`, upgrade `@earendil-works/pi-durable` to `~1.8.0`, install `@botiverse/oar@0.145.0` & `@cpajs/cpa@0.1.0`, verify native addons on `tw-dev`, `Mac mini`, `MacBook`.
  - `T0.2`: Run automated 4-runtime probe (`claude`, `devin`, `pi`, `antigravity`) covering `installation`, `listModels`, `installedSessionCapabilities`, `login`/`authStatus`/`accountUsage`, `mcp-bridge` + `*_SECRET` env + `toolSummary` stripping, `appendSystemPrompt` fallback, `abort`, and `dispose -> resume` `seq=0` reset.
  - `T0.3`: Spike `ghostty-web@0.4.0` CJK IME / `Ctrl+C` / `Cmd+K` and `@pierre/diffs` + `@pierre/trees` 50-file render performance + in-browser TSX sandbox compilation to de-risk Phase 4.
- **Phase 0.5 — UI Interactive Grayscale Prototype (Prerequisite to UI Code Edits)**:
  - `T0.5`: Build `.claude/prototypes/oar-vnext/index.html` via `options-prototype`, review 1–3 layout directions on MacBook (`8977`), and lock structural choices before modifying `apps/web/src`.
- **Phase 1 — Shared Contracts, Stream Store & `@cpajs/cpa` Control Plane**:
  - `T1.1`: Define `RecordStream`, `(runEpoch, oarSeq, globalSeq)`, `StreamViewCheckpoint`, capability matrices, `TaskDag` schemas, and WS/HTTP wire RPCs in `packages/shared`.
  - `T1.2`: Implement `~/.cairn/streams/<sessionId>.jsonl` append/redaction/dedupe/`globalSeq` mapper, `afterSeq` + `beforeSeq` windowing, and the `session`, `task_dag`, `task_dag_node`, `stream_checkpoint` tables in the existing `~/.cairn/server/server.db` in `apps/server`.
  - `T1.3`: Upgrade Coordinator to `@earendil-works/pi-durable` `~1.8.0` and integrate on-demand `@cpajs/cpa` (`127.0.0.1`) subscription gateway with `0600` credential persistence, remote OAuth UI relay, and one-click API-key fallback.
- **Phase 2 — Headless OAR + Thin ACP Runner (`apps/daemon`)**:
  - `T2.1`: Refactor `apps/daemon` retaining `machine-client.ts`, `machine-credential.ts`, `machine-enroll.ts`, `self-update.ts`, `runner-launch-agent.ts`, `process-tree.ts`, `task-sleep-prevention.ts`, `memory-hold.ts`, `git.ts` / `local-merge.ts` / `github-*`, and `computer/`.
  - `T2.2`: Build `@botiverse/oar` adapter (`apps/daemon/src/runtime/oar/`), `HostTools` (`serveMcpTools`) + `mcp-bridge` stdio subcommand, `toolSummary` stripping, 3-stage `active`/`warm_idle`/`dispose->resume` lifecycle, and `unackedBuffer` replay.
  - `T2.3`: Build Eta-style standalone ACP fallback (`~/.cairn/acp.json`, `@agentclientprotocol/sdk`, auto-allow `session/request_permission`) + OAR sessionless ops (`installation`, `login`, `accountUsage`, `upgrade`).
- **Phase 3 — Control-Plane Cutover, Task DAG & `hc-*` / `step-*` Retirement**:
  - `T3.1`: Wire `ask_user` (`worker-question-forward.ts`), sensitive MCP approval middleware, `notification-router.ts`, `claimScheduleWake`, and `project-instructions.ts` onto OAR sessions.
  - `T3.2`: Implement full Task DAG orchestrator (topological cycle validation, approval card, same-repo dependency branch stacking, cross-machine `/git/` ref handoff, `stale_upstream` invalidation, multi-upstream fan-in brief injection, GC pinning).
  - `T3.3`: Delete `hc-*` orchestration (`apps/server/src/services/hc-*` except the terminal/desktop/browser transport, `apps/daemon/src/step-*`, `apps/daemon/src/shadow-repo.ts`, `build-stalled-sweep.ts`) and retire the `step` / `steer_pending` / `queued_message` / `stop_pending` tables plus zero-use regression guards. Keep `apps/server/src/routes-hc.ts` and its `hc-terminal-socket` / `hc-desktop-host` / `hc-browser-host` transport until `T4.2` ships the replacement endpoint for the manual shell and live viewport.
- **Phase 4 — Unified `StreamView`, 6-Tab Inspector & Web Performance**:
  - `T4.1`: Delete `<HcTerminalPane>` and `hc-*` web panels; build unified `StreamView` (`coordinator` / `worker` modes, capability-gated controls, `agentPath` trees, DAG approval cards, `rate_limited` relay).
  - `T4.2`: Upgrade 6-tab Inspector (`Tasks & DAG`, `@pierre/diffs` + `@pierre/trees`, HTML/TSX isolated sandbox preview, `ghostty-web` manual shell, `cua-driver`/`agent-browser` live viewport, memory).
  - `T4.3`: Implement IndexedDB query/checkpoint hydration + strict lazy chunking + `@tanstack/react-virtual` backward paging and pass full 8-hour live-in E2E.
- **Phase 5 — Tauri 2 Desktop Shell & Electron Retirement**:
  - `T5.1`: Build Tauri 2 shell (`connect remote` + `local embedded` dual mode, tray, native notifications, global shortcut, auto-updater).
  - `T5.2`: Pass macOS idle memory check, Linux Wayland WebKitGTK check, WKWebView CSS check, and 8-hour live-in verification; retire `apps/desktop` (Electron).

### Quantified Acceptance Gates (Gates 1–7)

| Gate | Phase | Measurable Pass Bar |
|---|---|---|
| **Gate 1: OAR 4-Runtime & ACP Matrix** | 0, 2 | Real CLI probes pass `open -> prompt -> stream -> HostTools/mcp-bridge -> abort -> dispose -> resume` on `claude`, `devin`, `pi` (`subprocess`), `antigravity`, plus 1 custom `~/.cairn/acp.json` agent; unsupported ops return typed `rejected` and disable cleanly in UI. |
| **Gate 2: Zero Split-Brain, Zero Lost Frames, Zero Orphans** | 1, 2, 3 | Kill & restart `cairn-server` mid-run -> 0 active tasks misclassified `failed`; reconnect after network/lid-sleep + multiple `dispose -> resume` epochs -> 0 lost or duplicated frames across `(runEpoch, oarSeq) -> globalSeq`; `ps` after `dispose` -> 0 orphan child processes. |
| **Gate 3: Question, Approval, Rate-Limit & Task DAG Edge Cases** | 3 | `ask_user` pauses via Host MCP -> forwards directly to owner -> resumes on click; sensitive external MCP tool blocks until approved; rate-limited task enters `rate_limited` with reset time or switch relay; 4-node diamond/stacked DAG across `tw-dev` + `Mac mini` transfers `/git/` refs cleanly, `stale_upstream` aborts downstream on upstream retry, cycles are rejected before dispatch. |
| **Gate 4: Zero Blank Screens & Strict HTML/React Sandbox** | 4 | Any historical or resumed session opens deterministically from checkpoint + JSONL (0 blank screens); Playwright E2E verifies HTML & compiled TSX previews run inside `sandbox="allow-scripts allow-forms allow-downloads"` + strict CSP blocking parent DOM, Cookie, and Storage access. |
| **Gate 5: Manual Shell & Large Diff UX** | 4 | `ghostty-web` (or gated fallback) passes CJK IME input, `Ctrl+C`, `Cmd+K`, and test-runner execution; `@pierre/diffs` + `@pierre/trees` scrolls 50+ changed files smoothly with Unified/Split toggle and inline edits. |
| **Gate 6: 8-Hour Live-In & Tauri 2 Resource Bar** | 4, 5 | Tauri 2 remote-client mode idle RAM **< 120 MB** on macOS; Linux Wayland WebKitGTK renders cleanly without crash; full 8-hour workday dogfooding completes IM -> desktop -> stacked DAG across multiple harnesses -> diff review -> sandbox preview -> manual shell -> zero external terminal switch-outs. |
| **Gate 7: Web Instant-Load Red Lines** | 4 | Core entry JS gzip **< 150 KB**; cached/Tauri warm TTI **< 150 ms**; project switch / worker open / inspector tab switch **< 30 ms** with zero full-screen loading spinners; 10k-line tool logs scroll at 60/120 FPS. |
