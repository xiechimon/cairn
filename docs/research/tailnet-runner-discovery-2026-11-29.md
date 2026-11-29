# Tailnet runner discovery — research

- Date: 2026-11-29
- Workstream: `tailnet-runner-discovery`
- Owner intent (verbatim): `「添加执行机的时候我希望能自动检测我的tailscale里的机器，然后可以自动帮我配置好app」`
- Scope: how a product discovers the machines on the user's own tailnet from the machine running the server, and how it installs, enrolls and starts an agent on the picked machine without the user opening a terminal on that machine.
- Companion plan: [docs/design/tailnet-runner-discovery-2026-11-29.md](../design/tailnet-runner-discovery-2026-11-29.md).
- Marks: **verified** = read in source, ran on this machine, or read in the vendor's own documentation this round; **inferred** = derived from verified material; **guessed** = everything else.

## 1. What Cairn does today (verified, code read)

- Add Runner is a modal on the Runners page (`apps/web/src/resources/create-machine-dialog.tsx`). Step 1 checks whether *this* computer has Tailscale and whether it can serve Cairn over HTTPS; later steps hand the user a download link, a `cairn start --server <url>` command and an approval code. Nothing discovers another machine.
- The server already reads the local Tailscale client through the CLI: `apps/server/src/services/tailscale-serve.ts` (`tailscale status --json`, `tailscale serve`), with socket candidates in `apps/server/src/lib/tailscale-socket.ts`. The LocalAPI unix socket is not readable by the unprivileged server process on macOS (verified: `curl --unix-socket /var/run/tailscaled.socket` returns nothing), so the CLI path is the one that works for both the macOS app and the Linux daemon.
- The server never connects *to* a machine today. A runner dials out: enroll (`apps/daemon/src/machine-enroll.ts` → `POST /api/machine/enroll/start`), then claim/heartbeat/SSE (`apps/daemon/src/machine-loop.ts`). Enrollment is approved in a browser or by an 8-character code; the headless path is `--api-key <key> --team <teamId>`.
- `tailscale status --json` on this laptop (verified, aggregate only) returns 28 peers: 23 are tagged/shared nodes (`ShareeNode` or `Tags`) that are not the owner's computers, and 5 are the owner's own devices (2 macOS, 1 Windows, 1 Linux, 1 iOS). One of the five exposes SSH host keys in the netmap; the online macOS node (App Store variant) exposes none. This is the signal the feature has to filter and explain.

## 2. How the field discovers and bootstraps a machine

| Source | Discovery | Connection / auth | Bootstrap on the remote machine | What the user still does by hand | Source |
|---|---|---|---|---|---|
| **Tailscale app + CLI** | The app lists the tailnet from the local client's netmap. `tailscale status --json` is the same data for automation: peer `HostName`/`DNSName`, `OS`, `Online`, `Tags`, `ShareeNode`, `LastSeen`, `sshHostKeys`, capabilities. Docs explicitly call the JSON "well-suited for automation" and warn the format is subject to change. | Tailscale identities and WireGuard; no SSH keys involved for Tailscale SSH. | None. | Install Tailscale on each machine and sign in; enable the SSH server on destinations. | [Tailscale CLI status](https://tailscale.com/docs/reference/tailscale-cli#status), [ipnstate.Status / PeerStatus](https://github.com/tailscale/tailscale/blob/main/ipn/ipnstate/ipnstate.go), verified local JSON |
| **Tailscale SSH** | A destination that advertises SSH publishes `sshHostKeys` in the netmap; `tailscale ssh user@host` verifies the host key against that published key and runs OpenSSH with `tailscale nc` as ProxyCommand. | Tailnet identity instead of keys; ACL `ssh` rules decide source → destination and SSH user. Default ACL allows the owner's own devices **in check mode**, as root or non-root. Check mode can require browser re-authentication (default period 12 h), and SSH initialization prints a sign-in URL. | A plain shell over SSH; nothing Tailscale-specific. | Run `tailscale set --ssh` once on the destination (opt-in is required even with the default ACL). | [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh), [CLI `ssh`](https://tailscale.com/docs/reference/tailscale-cli#ssh), check-mode source test [`ssh_features_test.go`](https://github.com/tailscale/tailscale/blob/main/tstest/natlab/vmtest/ssh_features_test.go) (verified) |
| **Coder external workspaces** | The user creates an external workspace in Coder; it appears in the dashboard marked as needing an agent. | The agent connects out with a token; no SSH from the Coder server required. | Coder prints an init command (`curl … | CODER_AGENT_TOKEN=… sh`) that must be run on the machine. Lifecycle actions stay disabled. | Run the command, manage the agent. | [External workspaces](https://github.com/coder/coder/blob/main/docs/templates/managing-templates/external-workspaces.md) (verified) |
| **DevPod SSH provider** | The user names a host (`HOST=user@my-domain.com`); DevPod does not discover hosts. | Passwordless SSH to the host, Linux only, user root or in the docker group. | Injects the DevPod agent binary under `AGENT_PATH` (default `/tmp/devpod/agent`) and runs it through SSH; the agent opens an SSH server on stdio for port forwarding. | Install an SSH server, arrange key auth, install Docker. | [Provider SSH README](https://github.com/loft-sh/devpod-provider-ssh), [Provider agent](https://devpod.sh/docs/developing-providers/agent) (verified) |
| **VS Code Remote-SSH** | User adds an SSH host by name or full `ssh` command; no discovery. | OpenSSH, key auth recommended; password prompts are not saved. | Installs VS Code Server on the remote under the user's home, independent of any VS Code installed there, then tunnels ports. | Enable an SSH server on the host; type/authorize credentials. | [Remote Development using SSH](https://code.visualstudio.com/docs/remote/ssh) (verified) |
| **T3 Code (SSH device host)** | Settings lists configured hosts; no tailnet discovery. | `ssh` batch mode (`BatchMode=yes`), no prompts allowed; host key unknown/changed and auth failures are classified and shown as actionable errors. | Runs a Node bootstrap script over `ssh sh -c`, requires Node ≥ 22.12 on the host, installs versioned tools under `~/.t3/device/tools`, starts a hub and daemon, then forwards their loopback ports over SSH and health-checks them; keeps reconnecting with backoff. | Add the host, have Node and SSH working. | [`SshDeviceHost.ts`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/device/SshDeviceHost.ts), [`sshDeviceScript.ts`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/device/sshDeviceScript.ts) (verified) |

## 3. What the field agrees on

1. **Discovery is separate from bootstrap.** Only Tailscale's own client knows the tailnet; every agent product either asks for a host or starts from a machine list it already has. A product that reads the local Tailscale client gets discovery for free, and nothing else in this table does.
2. **The machine connects out, or the installer connects in — never both halves.** Coder and Cairn today have the agent dial out and keep the server unreachable from the machine; DevPod, VS Code and T3 Code connect in over SSH. Connecting in is the only way to get "no terminal on that machine", and it requires an SSH surface the user has already enabled.
3. **Install idempotently under the user's home.** VS Code (`~/.vscode-server`), T3 Code (`~/.t3/device`) and DevPod (`/tmp/devpod/agent`) all install a versioned helper and re-use it. None assumes a global package manager or root.
4. **A non-interactive SSH session is a different shell.** T3 Code runs `ssh sh -c`, rejects prompts, and reports a missing Node on the non-interactive PATH as an explicit error. The bootstrap cannot rely on the user's `.zshrc`/`.bashrc`.
5. **Errors are a small closed set**, and each has its own copy: cannot resolve, cannot connect, host key unknown, host key changed, authentication refused, remote prerequisite missing, remote command failed. Users get the one that applies, not "something went wrong".
6. **Poll and reconnect, do not block the UI.** T3 Code health-checks the forwarded endpoint, retries with backoff, and only declares failure after consecutive misses. Coder's agent is a long-running process the dashboard watches.

## 4. Tailscale-specific constraints that shape the design

- **Destination support is narrow (verified docs).** Tailscale SSH's server runs on Linux and on the macOS *open-source tailscaled* variant; the App Store and standalone macOS app cannot serve it, and Windows has no Tailscale SSH server. Tailscale's own docs say `tailscale ssh` is unavailable on sandboxed macOS builds. On the owner's tailnet the only peer with `sshHostKeys` is the Linux one; the online Mac shows none.
- **Default ACL uses check mode.** A default tailnet lets the owner SSH to their own devices only after a browser check (up to 12 h). The check URL is printed by the SSH initialization. A first bootstrap will therefore often pause on "confirm in Tailscale", and the UI must show that state and resume after approval; this is not an error.
- **The SSH username is not in the netmap.** The ACL decides which SSH users are allowed; the client still has to request one. `tailscale ssh host` prompts for it. The tailnet login name (e.g. `alice@example.com`) is not necessarily the local account name. The default ACL allows `root` and any non-root user, so a bootstrap can start as root after the check and then drop to the machine's real user; a product that refuses root needs one small, remembered "login user" field.
- **The peer list must be filtered.** `ShareeNode` and tagged nodes are not the owner's computers; `tailscale status` hides shared nodes by default for this reason. UI must not offer the owner's Kubernetes ingress nodes as runners.
- **Read-only discovery is a promise.** Detection must come from the local client only: no Tailscale API token, no auth key, no OAuth client. That keeps the feature at zero extra setup for a user who already runs Tailscale, and leaks nothing when they do not.
- **The JSON is not a stable API.** Tailscale documents the format as subject to change; parse defensively, treat missing fields as unknown, and never crash the Add Runner dialog because a peer lacks a field.
- **Tailscale can be absent or disconnected.** The dialog already models `not-installed`, `not-connected`, `needs-operator`, `needs-https`, `occupied`, `off`, `verifying`, `unreachable` for the local side. The peer side needs the same honesty: offline, no SSH, unsupported OS, waiting for check, unreachable.

## 5. Recommendation

Build discovery on the local Tailscale client and bootstrap over SSH, in this order:

1. **Read peers from `tailscale status --json` on the server host** (the same CLI the server already runs), keep only nodes owned by the signed-in user and not shared, and map `HostName`, `OS`, `Online`, `LastSeen`, `sshHostKeys` and `Tags` into a small peer record. Missing or malformed output means "no Tailscale", not an error screen.
2. **Classify each peer by what the user can do next**, not by what is wrong: `可直接添加` (online + SSH host keys + reachable), `需要在这台电脑开启 SSH` (online, supported OS, no SSH), `离线` (with last seen), `不支持` (iOS/Android/Windows/macOS App Store). Only the first is a one-click add; the others explain the one action that changes them.
3. **Bootstrap over `tailscale ssh` where available, plain `ssh` otherwise.** Run a single idempotent POSIX script that checks Node, installs the published CLI into a versioned directory under the target user's home, writes a one-time enrollment credential, starts the runner as a user service, and prints a machine-readable result. Capture and classify stderr (host key, auth, check mode, no Node, no network) into the closed set above. Check mode surfaces a "confirm in Tailscale" state with the printed URL and a retry.
4. **Never ask for a Tailscale auth key.** The enrollment credential is a Cairn enrollment token minted by the server for this one machine, not a Tailscale credential. It expires and is single-use, exactly like today's code path.
5. **Show progress in the place the user started.** A picked machine becomes a row with three observable steps — `安装` / `加入` / `上线` — backed by the server's job state, and the finished machine appears in the normal Runners list. Failures leave the row retryable; a resumed bootstrap re-uses the installed CLI and an unexpired enrollment instead of starting over.
6. **Keep today's dialog for everyone else.** No Tailscale, or no suitable peer, falls back to the existing install/CLI/approval steps unchanged.

## 6. Where the change would live (code areas)

- `apps/server/src/services/runner-bootstrap.ts` (new): peer read, classification, job state, SSH transcript handling.
- `apps/server/src/routes-remote.ts`: `GET /api/remote/tailnet/peers` next to the existing Tailscale access routes; a job start/status/retry route.
- `apps/server/src/lib/tailscale-socket.ts` / `services/tailscale-serve.ts`: share the CLI discovery and the parsed `status --json` contract instead of adding a second parser.
- `apps/web/src/resources/create-machine-dialog.tsx`: the Add Runner flow (direction comes from the prototype the owner picks).
- `apps/web/src/i18n/{en,zh}.ts`: peer states and failure copy.
- `packages/shared/src/remote-access.ts`: peer/job wire schemas.
- Tests: `apps/server/test/tailnet-peers.test.ts`, `apps/server/test/runner-bootstrap.test.ts`, `apps/web/e2e/machine-tailnet-add.spec.ts`.

## 7. Sources read directly

- Tailscale: [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh) (prerequisites, ACL `ssh` rules, default ACL check mode, check URL, macOS limitation), [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli) (`status --json`, `ssh`, `set --ssh`), [`ipnstate` source](https://github.com/tailscale/tailscale/blob/main/ipn/ipnstate/ipnstate.go), [`ssh_features_test.go`](https://github.com/tailscale/tailscale/blob/main/tstest/natlab/vmtest/ssh_features_test.go). Verified this round.
- Local measurement: `tailscale status --json` on the owner's laptop (28 peers; 5 own, 23 tagged/shared; 1 peer with SSH host keys). Aggregate counts only, no names or addresses recorded. Verified.
- Coder: [external workspaces](https://github.com/coder/coder/blob/main/docs/templates/managing-templates/external-workspaces.md). Verified.
- DevPod: [SSH provider](https://github.com/loft-sh/devpod-provider-ssh), [provider agent](https://devpod.sh/docs/developing-providers/agent), [machine management](https://devpod.sh/docs/managing-machines/manage-machines). Verified.
- VS Code: [Remote Development using SSH](https://code.visualstudio.com/docs/remote/ssh). Verified.
- T3 Code: [`apps/server/src/device/SshDeviceHost.ts`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/device/SshDeviceHost.ts), [`sshDeviceScript.ts`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/device/sshDeviceScript.ts). Verified.
- Cairn: `apps/web/src/resources/create-machine-dialog.tsx`, `apps/server/src/services/tailscale-serve.ts`, `apps/server/src/lib/tailscale-socket.ts`, `apps/daemon/src/machine-enroll.ts`, `apps/daemon/src/machine-loop.ts`, `docs/design/runner-approval-code.md`, `docs/research/remote-reach-2026-11-20.md`. Verified.

Uncovered: no end-to-end bootstrap over Tailscale SSH was run this round (the owner's Mac peers cannot serve Tailscale SSH, and the Linux peer was not used for an install); the check-mode URL was confirmed from Tailscale's own end-to-end test and docs, not from a live prompt. Those belong to implementation slices 2–3.
