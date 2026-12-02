# OpenBot Feature & Architecture Audit vs. Cairn

- **Date**: 2026-12-02
- **Reference target**: [OpenBot (`nightly-labs/openbot`)](https://github.com/nightly-labs/openbot) (`docs/ARCHITECTURE.md`, `docs/architecture/*.md`, `docs/automation.md`, `docs/messaging.md`, `docs/self-hosted-server.md`)
- **Cairn baseline**: `docs/feature-map.md` on `main` (51 registered features: 43 shipped, 7 partial, 1 planned)

## 1. Executive Summary & Positioning Delta

OpenBot and Cairn solve overlapping but distinct problems:

- **OpenBot** is a **local-first workspace for persistent AI teammates** (Electron desktop + web client + iOS/Android/Watch apps + self-hosted Linux server/Docker). Each agent owns a persistent conversation, workspace, embedded browser, Computer Use driver, memory, and routines, collaborating via shared channel chats, workflows, and WebRTC/Signal remote connections.
- **Cairn** is a **Coordinator-centered multi-machine task & engineering workbench** (`team -> project -> todo -> build -> step`) with explicit plans/approval, multi-runner routing rules (`routing_rule` + `work_policy`), GitHub/PR/local/hosted git integration, and Coordinator orchestration.

Because Cairn uses OpenBot as its default feature and architecture reference going forward, this audit maps all 51 Cairn features against OpenBot, highlights high-leverage reliability and UX patterns to adopt into existing Cairn features (**P0**), major missing capabilities worth considering (**P1**), and OpenBot features to explicitly skip (**P2**).

### Status Legend

- **Cairn ahead**: Cairn has capabilities tailored to its task/Coordinator/multi-runner model that OpenBot lacks or models differently.
- **Parity**: Both products cover the core capability comparably.
- **OpenBot ahead (borrow)**: Both have the feature, but OpenBot's implementation/UX/architecture solves edge cases or reliability gaps Cairn currently hits.
- **Gap (OpenBot only)**: OpenBot ships a capability that Cairn does not currently have.

---

## 2. Full Scan of Cairn's 51 Features vs. OpenBot

### 2.1 Core Orchestration, Threads & Context (Centrality 1)

| # | Cairn Feature (`docs/feature-map.md`) | Cairn Status | OpenBot Counterpart | Verdict | Key Delta / Borrowable Pattern |
|---|---|---|---|---|---|
| 1 | `coordinator-chat` | shipped | Agent chat + Shared channel lead / Orchestrator (`docs/architecture/channels-and-messaging.md`) | **Parity / Cairn ahead** | Cairn unifies dispatch into one persistent Coordinator conversation; OpenBot splits per-agent chats and multi-agent channels with explicit assignment/delta packets. |
| 2 | `coordinator-context` | shipped | `history_search`, `history_read`, `provider-work-steps/v2`, 32k handoff packet (`docs/architecture/providers.md`) | **OpenBot ahead (borrow)** | OpenBot bounds replacement handoff packets strictly (24k recent / 4k older / 2k steps / 2k instructions), recovers omitted text + visual page titles on demand via deferred `history_search`/`history_read`, and enforces `check:agent-context` byte budgets. |
| 3 | `coordinator-dispatch` | shipped | Channel Orchestrator delegation + `send_message` + `enqueueRoutineHandoff` | **Cairn ahead** | Cairn's Coordinator creates structured todos/builds across projects and routes by `routing_rule` + `work_policy` across machines. |
| 4 | `threads` | shipped | Agent threads & side threads (`docs/architecture/side-panel.md`) | **Parity** | OpenBot supports side threads docked in the right side panel with "Open in the chat" promotion; Cairn binds threads 1:1 to `todo` builds/branches. |
| 5 | `thread-transcript` | shipped | Streaming transcript + `provider-work-steps/v2` capture | **Parity** | Both stream turns and tool steps; OpenBot's `provider-work-steps/v2` keys captures by unique DB session ID to prevent cross-provider leakage. |
| 6 | `engine-view` | partial | Native Codex / Claude / ACP / Pi thread sessions | **OpenBot ahead (borrow)** | OpenBot supports live Claude model/effort setters without restarting the session, and tracks `MemoryHold` to release idle provider processes under memory pressure. |
| 7 | `harness-dispatch` | shipped | Provider adapters: Codex, Claude, Grok, OpenCode, Gemini, Cursor, Cline, Kimi, Devin, Copilot, Mistral, Hermes via ACP | **OpenBot ahead (borrow)** | OpenBot covers 12+ CLIs, handles ACP subagent `session/list` polling + 15s idle turn-end heuristics, and manages CLI auto-updates (`native-runtime.lock.json` fallback + hourly upstream check). |
| 8 | `memory` | shipped | Essential + searchable memories + Background memory review (`docs/architecture/providers.md`) | **Parity / OpenBot ahead** | Both run background memory consolidation/review. OpenBot protects user-edited memories from automated overwrites, runs secret redaction before memory prompts, and piggybacks **automatic skill learning** onto the same review pass. |
| 9 | `plans-and-review` | shipped | Codex `update_plan` + tool approval cards | **Cairn ahead** | Cairn has first-class plan documents with version diffs, approval/rejection replanning, and auto-approve timers. |
| 10 | `merge-gate` | shipped | Explicit agent git/PR actions | **Cairn ahead** | Cairn separates build completion from explicit user-initiated merge without blocking agent work behind mandatory gate UI. |
| 11 | `thread-pr-panel` | shipped | GitHub App / `gh` integration | **Cairn ahead** | Cairn surfaces per-thread PR status, diffs, checks, and auto-fix loops directly in the thread panel. |
| 12 | `needs-you` | shipped | Pending approvals/prompts list (`GET /v1/agents/:id/pending`) & Watch/mobile attention state | **OpenBot ahead (borrow)** | Cairn `feature-map.md` marks backend tray rules as a gap (B2); OpenBot keeps explicit pending-request state and server-driven unread/attention sync. |
| 13 | `questions` | shipped | `ask_user` / native Claude question tool / side question pane | **OpenBot ahead (borrow)** | Cairn `feature-map.md` marks question lifecycle backend design as a gap (B2); OpenBot supports a dedicated non-blocking side-panel question tab scoped per thread and deletes it cleanly on close. |
| 14 | `steer-queue-stop` | shipped | FIFO message queues with pause, resume, cancel, crash-safe persistence | **OpenBot ahead (borrow)** | Cairn `feature-map.md` marks steer/queue/stop as a full B3 gap; OpenBot documents crash-safe FIFO queues, pause/resume/cancel semantics, and IM `stop`/`cancel` handling. |
| 15 | `selection-reply` | shipped | Message replies & quote selection | **Parity** | Both support quoting/replying to specific messages. |
| 16 | `routing` | shipped | Per-agent model/reasoning/profile + `routing_rule` analog | **Cairn ahead** | Cairn's team-level `routing_rule` + `work_policy` across heterogeneous remote runners is richer than single-host per-agent config (note Cairn intentionally retired per-agent config). |
| 17 | `step-claim` | shipped | Host-local agent execution + Team API RPC | **Cairn ahead** | Cairn's multi-machine pull-based step claim/heartbeat/upload protocol supports distributed runners out of the box. |
| 18 | `agent-computer` | partial | Embedded `BrowserHost` + packaged `cua-driver` + Moonlight remote desktop (`docs/architecture/browser.md`, `computer-use.md`) | **OpenBot ahead (borrow)** | Major borrow target: OpenBot pairs per-provider `cua-driver` (`run_steps` batching, 1.15MP window scaling, multi-display overlays, target window rim) with an embedded persistent browser, live side-panel stream, argument repair, and Vault secret fill. |
| 19 | `push-notifications` | shipped | Desktop notifications + iOS Live Activity + Android Live Updates + Watch relay | **OpenBot ahead (borrow)** | OpenBot has full presence suppression, Live Activity / Live Updates, and Watch state sync; Cairn `feature-map.md` marks Web Push subscription/suppression design as a B2 gap. |

### 2.2 Multi-Device, Execution Infrastructure & Runtimes (Centrality 2)

| # | Cairn Feature | Cairn Status | OpenBot Counterpart | Verdict | Key Delta / Borrowable Pattern |
|---|---|---|---|---|---|
| 20 | `conversation-model` | shipped | Per-agent/thread model & reasoning picker | **Parity** | Both allow per-conversation model/reasoning overrides. |
| 21 | `desktop-app` | planned | Electron desktop app (macOS/Windows/Linux AppImage, macOS Host Manager, auto-update) (`docs/ARCHITECTURE.md`) | **OpenBot ahead (borrow)** | Cairn's desktop app is `planned` in `feature-map.md` (with active packaging work); OpenBot already ships signed macOS/Windows installers, Linux AppImage, `cua-driver` bundling, and `macOS Host Manager`. |
| 22 | `first-run` | shipped | Onboarding flow + managed CLI download | **OpenBot ahead (borrow)** | OpenBot lets newcomers download supported CLIs directly in onboarding/settings and auto-detects local model servers (Ollama, LM Studio). |
| 23 | `machines` | shipped | Joined servers + Host Manager + self-hosted VPS/Docker/ECS/Umbrel (`docs/self-hosted-server.md`) | **Parity** | Cairn excels at multi-runner fleet routing and Tailscale SSH bootstrap; OpenBot excels at server-claim provisioning (`POST /v2/server-claims`, 15-min one-time hash) and Docker/systemd hardening. |
| 24 | `machine-enrollment` | shipped | `openbot login` / server claims (`docs/self-hosted-server.md`) | **OpenBot ahead (borrow)** | Cairn marks enrollment handshake/failure modes as a B5 gap; OpenBot's one-time hashed server claim (`server-claims/redeem`) is a clean pattern. |
| 25 | `remote-access` | partial | Team API v9 over WebRTC (`rpc`/`events`/`files`) + Signal + TURN/private route mode (`docs/architecture/team-api.md`) | **OpenBot ahead (borrow)** | OpenBot handles NAT traversal, ICE restart thresholds (10 restarts before replacement), network-move detection (`Wi-Fi -> cellular`), VPN preservation, and 60-day Team API compatibility windows without requiring Tailscale. |
| 26 | `tailnet-login` | partial | Account email-code auth + server-claim + browser `/api/browser/*` tickets | **OpenBot ahead (borrow)** | OpenBot provides passwordless one-time email auth + loopback callback relay (`docs/architecture/integrations.md`) alongside private-network route options. |
| 27 | `mobile-web` | shipped | `/app` web client + `WebPhoneAppScreen` + Expo iOS/Android apps (`docs/web-client.md`, `browser.md`) | **OpenBot ahead (borrow)** | OpenBot shares `WorkspaceFrame` and `WorkspaceOverlayViews` across desktop and web via injected `WebWorkspaceRuntime` + native mobile apps with voice mode and Live Activities. |
| 28 | `providers` | shipped | 12+ built-in providers + Ollama/LM Studio detection + custom OpenAI/ACP endpoints + managed CLI updater | **OpenBot ahead (borrow)** | OpenBot checks upstream provider CLI releases at startup + hourly, supports custom OpenAI-compatible and custom ACP endpoints, and isolates idle session teardown (`MemoryHold`). |
| 29 | `message-workspace-files` | shipped | Conversation files + attachment references (`browser.md`) | **Parity** | Both handle workspace file links and attachment rendering; OpenBot also enforces SVG sandbox `data:` URLs and magic-byte sniffing for mislabeled HEIF images. |
| 30 | `run-log` | shipped | Trace/work-step inspection + diagnostics export (`privacy.md`) | **Cairn ahead** | Cairn's shared Trace tab across Coordinator and task runs with per-step inputs, outputs, timing, and usage is more structured for debugging turns. |
| 31 | `token-usage` | shipped | Usage analytics + usage report slot (`docs/architecture/analytics.md`) | **Parity** | Cairn provides a full-year heatmap and per-model/project breakdowns; OpenBot tracks agent usage analytics. |

### 2.3 Workspace UX, Integrations, Tools & Governance (Centrality 3)

| # | Cairn Feature | Cairn Status | OpenBot Counterpart | Verdict | Key Delta / Borrowable Pattern |
|---|---|---|---|---|---|
| 32 | `account-and-team` | shipped | Cloudflare Workers + D1 account service + multi-user server roles (owner/admin/member) | **OpenBot ahead (borrow)** | OpenBot supports multi-user server permissions (owner/admin/member gating on CRM, workflows, admin routes, hidden agents); Cairn is single-tenant per team today. |
| 33 | `app-shell` | shipped | `WorkspaceShell` / `WorkspaceFrame` + `SidePanel` (`docs/architecture/side-panel.md`) | **OpenBot ahead (borrow)** | OpenBot's `SIDE_PANEL_PANES` registry gives every built-in panel (Browser, Files, Side Threads, Side Questions) unified tab persistence per chat, maximize/restore, resize sync, and resource `release` hooks. |
| 34 | `appearance` | shipped | Light/dark/system + JSON custom palettes hot-reloaded on rename + backdrop pages (`set_backdrop`) | **OpenBot ahead (borrow)** | OpenBot supports user-dropped theme JSON files with atomic rename reload and agent-set chat backdrops. |
| 35 | `attachments` | shipped | Typed attachment pipeline (`ZIP`, `MP4`, `SVG` sandboxed, `HEIF` sniffing, voice `audio/webm`) | **OpenBot ahead (borrow)** | OpenBot explicitly guards against SVG origin XSS (`data:` thumbnails) and HEIF-as-`.jpg` provider rejections. |
| 36 | `composer` | shipped | Chat composer + voice dictation + drafts + queue/steer | **OpenBot ahead (borrow)** | OpenBot adds in-composer voice dictation and live voice mode on desktop/mobile. |
| 37 | `design-surface` | partial | Agent visual replies / `set_backdrop` / hosted sites per server (`docs/architecture/servers.md`) | **Parity / Cairn ahead** | Cairn's versioned HTML artifact preview with element comments forwarded to tasks is tailored to UI iteration; OpenBot adds per-server hosted sites and `visual-page-text` inspection in `history_read`. |
| 38 | `git-hosting` | shipped | Local git workspaces + GitHub App | **Cairn ahead** | Cairn's built-in HTTP git hosting enables multi-machine execution on local-only repositories without GitHub. |
| 39 | `github` | shipped | OpenBot GitHub App triggers in Workflows + `gh` token per host (`skills-and-plugins.md`, `agents.md`) | **Parity** | Cairn has tighter PR-centric workflow/panel; OpenBot adds GitHub App event triggers for automated workflows. |
| 40 | `im-connections` | partial | Slack, Discord, Telegram, WhatsApp (`docs/messaging.md`, `channels-and-messaging.md`) | **OpenBot ahead (borrow)** | OpenBot covers 4 platforms (vs. Cairn's WeChat + Slack), uses 👀 -> "Working on it..." -> ✅/❌/⏹ status reactions, enforces sender-only button approval checks, supports `stop`/`cancel` in-thread, and splits messages/file limits per platform. |
| 41 | `mail-connector` | partial | — (via MCP/skills or custom connector) | **Cairn ahead** | Cairn has a native held-IDLE IMAP + approval-gated SMTP mailbox connector with untrusted-data fencing. |
| 42 | `mcp-servers` | shipped | Loopback `github-mcp-proxy` + remote MCP OAuth callback relay + per-adapter injection (`integrations.md`) | **OpenBot ahead (borrow)** | OpenBot solves remote MCP OAuth sign-in via an encrypted callback relay (`flowId`, `requireAdmin`, loopback verification, secret registration) and keeps `workingDirectory` empty for ACP compatibility. |
| 43 | `projects` | shipped | Workspaces / folders / channels (`Channel.folders`, isolated channels) | **Cairn ahead** | Cairn's `project` entity cleanly binds repos (local/GitHub/hosted), base branches, concurrency, and instructions. |
| 44 | `quota-wait` | shipped | Rate-limit handling + silent skip on background review | **Cairn ahead** | Cairn explicitly models subscription quota exhaustion, parks waiting threads, and surfaces reset banners. |
| 45 | `research-loop` | shipped | `openbot.web_search` side thread + `history_search` | **Cairn ahead** | Cairn treats research tasks and citation verification as first-class flows. |
| 46 | `schedules` | shipped | Routines + Routine Flows + Visual Workflows (`docs/architecture/agents.md`) | **OpenBot ahead (borrow)** | OpenBot supports quiet routine runs (`routine_no_update`), failed run reporting (`routine_report_failure`), routine calendar feeds, multi-agent routine flows, and a full node-graph workflow editor with webhook/GitHub/schedule/message triggers. |
| 47 | `search` | shipped | Global search overlay + `history_search` | **Parity** | Cairn B7 notes search syntax/index/ranking design is still a gap; OpenBot documents explicit character/result bounds for `history_search`. |
| 48 | `secrets` | shipped | Vault + `request_api_key` + `submit_secret`/`fill_card` + `registerSecretValue` log/export/chat redaction | **OpenBot ahead (borrow)** | Both avoid leaking plaintext secrets into prompts/logs; OpenBot extends secret protection across browser form filling (`submit_secret`, `fill_card`), `redactPostText` on chat/thinking output, and OAuth callback codes. |
| 49 | `server-status` | shipped | Compatibility screen + Signal/server status + diagnostics export | **Parity** | Cairn focuses on backup staleness and deploy-lag banners; OpenBot focuses on host compatibility and privacy-safe diagnostics bundle export. |
| 50 | `sidebar` | shipped | Workspace sidebar + sections + read/unread state + resizer | **Parity** | OpenBot tracks cross-device read/unread state and keeps `keepSidePanelShown` consistent on agent switches. |
| 51 | `skills` | shipped | Local skill library + marketplace/plugin distribution + background skill suggestions & auto-learning (`providers.md`, `skills-and-plugins.md`) | **OpenBot ahead (borrow)** | OpenBot handles skill injection uniformly across native/Claude plugin/ACP instructions, enforces context budgets, and runs Hermes-style background skill learning (`Automatic` / `Ask first` / `Off`) with capacity checks. |

---

## 3. Capabilities OpenBot Has That Cairn Currently Lacks

Beyond the 51 mapped features above, OpenBot ships several standalone capabilities not represented in Cairn's feature map:

1. **Local Scripts HTTP API (`docs/automation.md`)**: Loopback-only (`127.0.0.1`) HTTP API + CLI (`openbot-cli.mjs`) with bearer token, strict `Origin`/`Host` rejection (403), route triggers (`POST /v1/agents/:id/routines/:id/run`, `messages`, `pending`, `approvals/:id/respond`), and redacted logging so local scripts/cron/apps can drive agents safely.
2. **Visual Workflows & Routine Flows (`docs/architecture/agents.md`)**: Node-graph workflow canvas (`packages/ui/src/features/workflows/`) with schedule, webhook, GitHub App, and message triggers, typed answers, approval gates, restart persistence, and agent tools (`list_workflows`, `edit_workflow`, etc.) to inspect/build workflows.
3. **Browser Argument Repair & Secure Auth Fill (`docs/architecture/browser.md`)**: Normalizes common LLM mistakes (`tabId` on `open`, `replace`/`clear` on `type`, full snapshot line as target ref, `fill_fields` `value`->`text`) in one shared decoder so agents waste fewer turns; pairs with Vault/secret/card fill tools so credentials never enter model context.
4. **Deferred Tool Discovery & Context Budget Gate (`docs/architecture/providers.md`)**: Keeps 11 direct tools + `tool_search`/`tool_describe`/`tool_call`, injects schemas/guidance on demand (co-locating `run_script` when browser tools match), and runs `check:agent-context` in CI to catch prompt/schema bloat.
5. **Idle Provider Session Release (`MemoryHold`) & Managed CLI Auto-Updates (`docs/architecture/providers.md`)**: Releases idle provider processes under server memory pressure without losing DB thread history, and checks/updates managed provider CLIs at startup and hourly.
6. **Remote OAuth Callback Relay (`docs/architecture/integrations.md`)**: Lets an admin complete OAuth sign-ins for MCP servers or providers on a remote/headless host via encrypted channel relay + loopback listener validation (`128`-bit `flowId`, `Host` check, secret redaction).
7. **Messaging Channel Depth & Shared Multi-Agent Channel Context (`docs/messaging.md`, `channels-and-messaging.md`)**: Discord and WhatsApp connectors alongside Slack/Telegram; reaction-based ack/completion (`👀` -> `✅`/`❌`/`⏹`); `routine_no_update` quiet exits so background checks stay silent unless actionable.
8. **Live Voice & Dictation (`docs/architecture/servers.md`, `team-api.md`)**: Built-in speech dictation in composer and live voice sessions on desktop and mobile.
9. **Custom JSON Themes & Hosted Sites (`README.md`, `docs/architecture/servers.md`)**: Hot-reloaded custom color palettes and per-server hosted static/web outputs.
10. **Native Mobile (iOS/Android) + Apple Watch Relay + CRM + Billing**: Full native companion clients, Watch Signal relay, Stripe billing/credits, and experimental CRM.

---

## 4. Prioritized Action Backlog for Cairn

### P0 — Borrow High-Leverage Patterns into Existing Cairn Features

1. **Browser & Computer Use robustness (`agent-computer`)**:
   - Adopt OpenBot's argument-repair layer (`browser-tools.ts`) for `agent-browser` / `agent-desktop` wrappers so LLM parameter drift doesn't waste turns.
   - Adopt Vault/secret-fill isolation (`submit_secret` / `registerSecretValue`) so credentials typed into browsers never leak into Coordinator transcripts, logs, or exports.
   - Reference `CuaDriverRuntime` (`run_steps` batching, 1.15MP window scaling, multi-display overlays) as Cairn finishes `agent-computer` and `agent-browser-live`.
2. **Side-panel unification (`app-shell`, `design-surface`, `attachments`, `agent-browser-live`)**:
   - Adopt OpenBot's `SIDE_PANEL_PANES` registry model: single pane registry, per-conversation tab persistence, unified width/maximize state, and explicit `open`/`release` lifecycle hooks (closing a live browser or question tab releases its resources automatically).
3. **Provider runtime & context discipline (`coordinator-context`, `engine-view`, `harness-dispatch`)**:
   - Implement `MemoryHold`-style idle provider process release under memory pressure while keeping Cairn's DB transcript intact.
   - Add bounded replacement handoff packets + `history_search`/`history_read` parity for compacted Coordinator/thread histories, and add a CI context-budget check like `check:agent-context`.
   - Adopt `tool_search` / `tool_call` deferred discovery for rarely used MCP/computer/admin tools once the direct tool list grows.
4. **IM & notification polish (`im-connections`, `push-notifications`, `schedules`)**:
   - Add quiet-run semantics (`routine_no_update`) for Cairn schedules so non-actionable cron runs do not spam chat or IM.
   - Standardize IM lifecycle feedback (ack reaction -> working indicator -> done/error/stop state, sender-only approval button enforcement, and in-thread `stop`/`cancel`).
5. **Remote MCP OAuth & secret redaction (`mcp-servers`, `secrets`)**:
   - Adopt OpenBot's encrypted OAuth callback relay design (`requireAdmin`, 128-bit `flowId`, loopback `Host` validation, secret registration) for remote runners/servers.
   - Enforce centralized `registerSecretValue` redaction across transcripts, trace exports, and IM replies.

### P1 — Major Capability Gaps to Evaluate

1. **Local Scripts HTTP API (`127.0.0.1` + bearer token)**: High value for power users automating Cairn tasks/Coordinator from local scripts, editors, or Herdr without needing MCP setup.
2. **Managed Provider CLI Auto-Updates**: Startup + periodic update checks for Cairn-managed agent binaries so users never debug stale CLIs manually.
3. **Background Skill Learning (`Automatic` / `Ask first` / `Off`)**: Piggyback Hermes-style skill creation/updates onto Cairn's existing offline memory consolidation pass.
4. **Visual / Declarative Routine Flows & Discord/WhatsApp IM**: Expand `schedules` into multi-step handoffs and expand `im-connections` beyond WeChat/Slack.
5. **Direct WebRTC / Signal Remote Access Fallback**: Complement Tailscale access for users who want zero-VPN desktop/mobile access (`remote-access` B5).

### P2 — Explicitly Skip / Out of Scope for Cairn

1. **Per-agent persona configuration**: Intentionally retired in Cairn (`CONTEXT.md`); keep `routing_rule` + `work_policy`.
2. **Built-in CRM (`src/backend/crm/`)**: Outside Cairn's engineering & personal-task workbench positioning.
3. **Hosted SaaS billing / Stripe credits / Watch app**: Premature relative to Cairn's Phase 1/2 core loop (`desktop-app`, `first-run`, `agent-computer`, B2–B6 gaps).
