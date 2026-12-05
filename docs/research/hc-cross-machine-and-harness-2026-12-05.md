# Cross-Machine Execution, Harness Parity, and Daemon Retirement — Prior-Art Research (2026-12-05)

## Question

As Cairn replaces its two-layer `cairn-server` + `cairn-daemon` (ACP/SDK) stack with `cairn-server` + `herdr-core` (`hc`), how do leading coding-agent control planes handle:

1. Single-layer vs two-layer multi-machine architecture (including browser preview);
2. Cross-machine behavior parity (native CLI harnesses, skills, MCP servers, secrets, and multi-account subscriptions);
3. Cross-machine scheduling, load balancing, and offline failure semantics;
4. Harness version detection and safe updates.

## Primary Sources Inspected

- **T3 Code** (`github.com/pingdotgg/t3code`, `main`): `docs/internals/01_architecture.md`, `docs/internals/03_providers.md`, `docs/internals/05_remote.md`, `docs/user/providers-claude.md`, `docs/user/project-settings.md`, `docs/user/remote-access.md`, `docs/user/browser.md`, `docs/user/secrets.md`, `docs/user/usage.md`, `apps/server/src/provider/Drivers/ClaudeHome.ts` (`实测`).
- **Amp** (`ampcode.com`): `https://ampcode.com/docs/orbs` plus existing Cairn primary-source notes in `docs/research/user-computer-model-2026-11-08.md` and `docs/research/default-runner-vs-stale-rule-routing-2026-12-03.md` (`实测`).
- **herdr-core (`hc` 0.1.23)**: `hc --help`, `hc --skill`, `hc schema` (all 36 OpenRPC methods), `hc update --help`, `hc machine --help` (`实测`).
- **Cairn (`origin/main` `d945ce5a0`)**: `apps/server/src/services/hc-client.ts`, `apps/server/src/services/hc-harness.ts`, `apps/server/src/services/hc-task-dispatch.ts`, `apps/daemon/src/runtime-homes.ts` (`实测`).

## Comparison Table

| Source | Architecture & Browser | Env Vars, Subscriptions & Parity | Cross-Machine Scheduling & Offline | Harness Updates & Trade-offs | Link |
|---|---|---|---|---|---|
| **T3 Code** (`实测`) | Single-layer per host: each machine runs a full `t3` server; clients connect over LAN/Tailscale/SSH/T3 Connect. Browser runs on-demand headless Chromium (~120 MB) on the host, streaming frames to web/mobile and exposing `preview_*` tools to agents. | Keeps env vars minimal: isolates multi-account subscriptions via `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `ANTIGRAVITY_DATA_DIR`, `CODEX_HOME` (never mutates `HOME` so macOS Keychain stays intact). Trusts host CLI installs/logins + repo `.claude/skills` + `t3.json`; does not sync user-home skills or consumer OAuth tokens across machines. | Never silently crosses environments or falls back to `127.0.0.1`. Client load balancing assigns each machine a weight (`Prefer`, `Normal`, `Less often`, `Manual only`) for shared projects. Supports Peer Links (`/mcp` OAuth) and idle thread migration (`Continue on another machine`). | Updates run only through a provably owning installer/self-updater; read-only or Nix installs stay manual. Trade-off: per-host skills/MCP can drift unless users sync dotfiles or commit configs to git. | [01_architecture.md](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md), [03_providers.md](https://github.com/pingdotgg/t3code/blob/main/docs/internals/03_providers.md), [05_remote.md](https://github.com/pingdotgg/t3code/blob/main/docs/internals/05_remote.md), [remote-access.md](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md), [browser.md](https://github.com/pingdotgg/t3code/blob/main/docs/user/browser.md) |
| **Amp** (`实测`) | Cloud sandbox per thread (Orbs) or explicit self-hosted runners (`--runner-id`); shared tmux terminal + embedded browser/services inside the orb. | Workspace-pooled API keys vs per-machine `amp login`. Skills discovered per machine (`.agents/skills`, `~/.config/agents/skills`), not synced across user homes. | Cloud orbs pace bursts (20 immediate, then 1 per 5 min) and sleep when idle. Cross-machine code transfer uses `amp sync --apply <thread>` to copy unpushed commits and dirty edits without requiring GitHub push. | Managed cloud sandboxes eliminate host drift, but self-hosted / local hardware still requires explicit targeting (`--runner-id`). | [ampcode.com/docs/orbs](https://ampcode.com/docs/orbs) |
| **herdr-core (`hc` 0.1.23)** (`实测`) | Single control plane (`tw-dev`) fanning out to remote `hc` cores over SSH. Exposes 36 OpenRPC methods including `file.write`, `file.edit`, `terminal.put` (chunked), `terminal.label`, `machine.add/connect/rename/rm`, `machine.exec`, `server.status`, `events.subscribe` (OSC 7501/7577). | Passes caller-supplied `env` on top of target login shell (`.zprofile` on macOS). No built-in skill/MCP/subscription model. | No scheduler built in; exposes live machine status (`needs_login`, online) and `terminal.list` active counts. | `hc update` and `hc machine update` upgrade `hc` itself without killing terminals, but do not manage agent CLI (`claude`, `devin`, `pi`, `agy`) versions. | Local `hc 0.1.23` (`hc --skill`, `hc schema`) |
| **Cairn today (`origin/main`)** (`实测`) | Hybrid: `hc` dispatches PTY tasks on `tw-dev`, while `cairn-daemon` remains online on `Ians-Mac-mini.local` for browser/computer/model probing. | Only 4 Cairn env vars (`CAIRN_WORK`, `CAIRN_TASK_ID`, `CAIRN_REPORT_URL`, `CAIRN_REPORT_TOKEN`). Gaps: `startHcThreadBuild` does not pass `mcpConfigPath`, `briefPath`, `secrets`, or profile dir; Claude hardcodes `--strict-mcp-config`; `CAIRN_REPORT_URL` defaults to `127.0.0.1` (unreachable from remote machines). | Matches `machine.name` against `hc machine.list`, otherwise silently falls back to local `tw-dev`. Uses single `project.localPath` without remote clone/worktree setup. | No `hc`-based CLI version probe or upgrade. | `apps/server/src/services/hc-task-dispatch.ts`, `hc-harness.ts`, `hc-client.ts` |

## Pattern That Fits Cairn

Combine **single-layer `cairn-server` + `hc`**, **Cairn-centralized config compilation** (Option 1), and **T3 Code's operational discipline** (`推断` from `实测` above):

1. **Single layer, zero resident `cairn-daemon`**: Use `hc` for PTY execution, remote `file.write`, chunked `terminal.put`, `terminal.label`, `machine.*` lifecycle, and `machine.exec` probes. Launch `agent-browser` / headless Chromium on demand via `hc` instead of keeping a permanent daemon process.
2. **Centralized parity compiled to native CLIs**: Focus on **`claude`, `devin`, `pi`, `agy`** (deferring `codex`, which can be imported via `pi`). Before launching any task, compile Cairn's team skills, MCP configs, and brief into `.cairn/` files written via `hc file.write` on the target machine, and inject team/project Secrets via `env`.
3. **Multi-subscription isolation without copying OAuth tokens**: Isolate subscriptions per machine under `~/.cairn/profiles/<subscriptionId>` using each CLI's native config-dir variable (`CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `ANTIGRAVITY_DATA_DIR`, `devin --config`), never changing `HOME`. Sign in once per machine via an embedded `hc` PTY terminal; keep API-key secrets synced centrally.
4. **Honest cross-machine scheduling**:
   - Remote `CAIRN_REPORT_URL` resolves `CAIRN_PUBLIC_URL` → Tailscale host IP (`100.106.216.59` for `tw-dev`) and refuses dispatch rather than sending `127.0.0.1` to a remote machine.
   - Explicit machine targets never silently fall back when offline or `needs_login`.
   - Unspecified targets pick from online machines where the requested harness is ready, ordered by T3-style weights (`prefer`, `normal`, `less_often`, excluding `manual_only`) then fewest active `hc` terminals.
   - Projects resolve per-machine `workspaceRoot` (with per-project overrides), auto-clone when missing, `git fetch origin`, and isolate each task in its own git worktree.
5. **Harness version management**: Probe installed vs latest versions via `hc machine.exec`; upgrade only through each CLI's provable installer/self-updater (never clobbering package-manager or read-only installs).

## Concrete Recommendation & Code Areas

- `apps/server/src/services/hc-client.ts`: wrap `file.write`, `terminal.label`, `terminal.put`, `machine.add/connect/rename/rm`.
- `apps/server/src/services/hc-harness-registry.ts` (new): thin adapter boundary for `claude`, `devin`, `pi`, `agy` (profile env, config compilation, launch argv, version probe & safe update).
- `apps/server/src/services/hc-machine-scheduler.ts` (new): machine weights, readiness/offline enforcement, reachable `CAIRN_REPORT_URL`, and remote clone/fetch/worktree setup.
- `apps/server/src/services/hc-task-dispatch.ts` & `apps/server/src/routes-hc.ts`: wire Secrets, compiled config, profile env, scheduler, PTY login, version endpoints, and on-demand browser launch.
- `apps/web/src/settings/`: minimal controls for machine weight, harness version/update, and per-machine PTY subscription login (main Coordinator chat stays unchanged).
- `apps/daemon/**` & living docs: retire ACP/SDK executors and then the full daemon once on-demand browser replaces its last live capability.

## Explicitly Deferred (Out of Scope for Phase 4)

- **Git Checkpoints** (per-turn hidden ref snapshots / rollback): deferred to a later phase because PTY-driven native CLIs cannot roll back in-process conversation history from outside, and per-task worktrees already isolate code edits.
- **Mid-thread cross-machine migration** (`Continue on another machine` with uncommitted edits): deferred; new tasks can target any machine from `origin`.
- **External Secret Managers** (1Password `op://`): deferred; Cairn's built-in Secrets table injected via `hc` env covers current needs.
- **Standalone Codex harness**: deferred (available via `pi` import).
