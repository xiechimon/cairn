# Tailnet runner discovery — plan, 2026-11-29

Owner intent (verbatim): `「添加执行机的时候我希望能自动检测我的tailscale里的机器，然后可以自动帮我配置好app」`. Prior art: [docs/research/tailnet-runner-discovery-2026-11-29.md](../research/tailnet-runner-discovery-2026-11-29.md).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Read the local Tailscale client (same owner-node predicate as sign-in, see "One tailnet-identity check") (`tailscale status --json`, reusing the existing CLI discovery), keep only the signed-in owner's own nodes, drop `ShareeNode` and tagged nodes, and return `{ id, name, os, online, lastSeen, sshHostKeys }` with unknown fields tolerated. No auth key, no Tailscale API call. | Any Tailscale API/OAuth/auth-key path; changing the existing Serve/HTTPS flow; peer ordering UI. | `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/lib/tailscale-socket.ts`, `apps/server/src/services/tailscale-serve.ts`, `apps/server/src/routes-remote.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/tailnet-peers.test.ts` |
| 2 | Classify each peer into the four user-facing readiness states (ready / needs SSH / offline / unsupported) from online, `sshHostKeys`, and platform, and probe reachability without installing anything (TCP 22 over the tailnet, or `tailscale ssh … true` when host keys exist), caching the result briefly. | Enabling SSH on a peer, editing the tailnet ACL, or asking for an SSH password. | `apps/server/src/services/runner-bootstrap.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/tailnet-peer-readiness.test.ts` |
| 3 | One bootstrap job per peer: mint a single-use, expiring Cairn enrollment credential server-side, run one idempotent POSIX script over `tailscale ssh`/`ssh` that checks Node, installs the published CLI into a versioned directory under the target user's home, enrolls, and starts the runner as a user service; expose job state (`installing`, `enrolling`, `starting`, `online`, `failed`, `cancelled`). | New installer binary, root-level system service, Tailscale install on the peer, non-Linux/macOS hosts. | `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/routes-remote.ts`, `apps/daemon/src/machine-enroll.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/runner-bootstrap.test.ts` |
| 4 | SSH failure taxonomy and recovery: host key unknown/changed, auth refused, check mode (show the sign-in URL and resume after approval), no Node, network unreachable, remote command failed; retry re-uses the installed CLI and an unexpired enrollment. | Automatic ACL edits, password auth, re-running a whole install after a late failure. | `apps/server/src/services/runner-bootstrap.ts` | `apps/server/test/runner-bootstrap-errors.test.ts` |
| 5 | Add Runner UI: when peers exist, show the detected machines with name, OS, online state and readiness; picking a ready one shows the three-step progress and ends with the new row in the Runners list; no-Tailscale and no-peer users keep today's steps unchanged. Direction and layout come from the prototype the owner picks. | Restyling the Runners page outside the dialog; changing the manual enrollment copy; mobile-specific layouts beyond the existing responsive dialog. | `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/resources/machines-page.tsx`, `apps/web/src/api/hooks.ts`, `apps/web/src/i18n/en.ts`, `apps/web/src/i18n/zh.ts` | `apps/web/e2e/machine-tailnet-add.spec.ts` |
| 6 | Edge handling for the machine set: exclude the server's own machine, mark a machine that already runs a runner (online or installed) instead of adding a second one, keep the manual path for an unreachable peer, and make a cancelled or failed job retryable. | Detecting runners on machines the current server does not own; merging duplicate machine rows that came from another team. | `apps/server/src/services/runner-bootstrap.ts`, `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/resources/machines-page.tsx` | `apps/web/e2e/machine-add-dialog.spec.ts` |

## User scenario

A user who already uses Tailscale opens **Runners → Add Runner**. Instead of a page of commands, the dialog lists the computers on their tailnet by name, with the OS and whether each one is online. The one Linux box that already advertises Tailscale SSH shows **`可直接添加`**; the user clicks it, sees `安装` → `加入` → `上线` tick over, and the machine appears in the Runners list and can take Coordinator tasks — no terminal on that machine, no Tailscale auth key, no copied commands.

They need nothing new: Tailscale signed in on the server machine (the dialog already requires this) and the target machine switched on. Cairn reads only the local Tailscale client; the one credential it creates is a short-lived Cairn enrollment token for that machine, kept in the server's database like every other enrollment, and written to the machine under its user's home. If the peer runs the App Store Tailscale app, is offline, or has no SSH enabled, the row says which of those it is and what to do; if detection fails entirely, the dialog looks exactly as it does today and the manual steps still work. When the bootstrap fails halfway, the row keeps the failure in plain words and offers `重试`, which continues from the installed CLI instead of starting over.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Tailscale is not installed on the server machine | Today's dialog unchanged: `这台电脑尚未安装 Tailscale` with the download link; no peer section. | `apps/web/e2e/machine-add-dialog.spec.ts` | later: slice 5 |
| Tailscale is installed but not connected | The existing `尚未登录或未连接` state; the peer list is not fetched. | `apps/server/test/tailnet-peers.test.ts` | later: slice 1 |
| Tailscale CLI is missing while the app is running | Discovery reports `读不到 Tailscale 的状态`, the manual path stays; the dialog never crashes. | `apps/server/test/tailnet-peers.test.ts` | later: slice 1 |
| Tailscale is connected but the tailnet has no other machine | A short empty state (`没有找到可添加的电脑`) and the manual steps below it. | `apps/web/e2e/machine-tailnet-add.spec.ts` | later: slice 5 |
| A peer is offline | The row shows the machine, OS and `离线 · 上次在线 …`; it cannot be picked. | `apps/server/test/tailnet-peer-readiness.test.ts` | later: slice 2 |
| A Linux peer is online but does not advertise SSH | The row says `需要在这台电脑开启 Tailscale SSH` and shows the one-time `tailscale set --ssh` action; no add button. | `apps/server/test/tailnet-peer-readiness.test.ts` | later: slice 2 |
| A macOS peer uses the App Store or standalone app | The row says Tailscale SSH is not available on this macOS variant and offers the manual steps. | `apps/server/test/tailnet-peer-readiness.test.ts` | later: slice 2 |
| A Windows, iOS or Android peer | The row says the platform cannot host a runner this way; Windows points at the manual path, phones are not offered. | `apps/server/test/tailnet-peer-readiness.test.ts` | later: slice 2 |
| Tagged or shared nodes appear in `status --json` | They are absent from the list (the owner's ingress nodes are not offered as runners). | `apps/server/test/tailnet-peers.test.ts` | later: slice 1 |
| Tailscale SSH check mode holds the first connection | The row shows `在 Tailscale 里确认这次连接` with the sign-in URL and a `重试` action; on approval the job resumes. | `apps/server/test/runner-bootstrap-errors.test.ts` | later: slice 4 |
| The ACL or SSH user refuses the connection | `这台电脑不允许 Cairn 登录` with the login-user field and the ACL hint; no partial install is left behind. | `apps/server/test/runner-bootstrap-errors.test.ts` | later: slice 4 |
| The host key is unknown or changed | The row names the key problem and refuses to continue until the user resolves it in a terminal elsewhere. | `apps/server/test/runner-bootstrap-errors.test.ts` | later: slice 4 |
| The peer already runs an online runner | The row is marked "`已接入`" and has no add button; no second enrollment is created. | `apps/web/e2e/machine-tailnet-add.spec.ts` | later: slice 6 |
| The picked peer is the server's own machine | It is not offered, or is shown as "`这台电脑`" with no add action. | `apps/server/test/tailnet-peers.test.ts` | later: slice 6 |
| The install fails halfway (network, npm, disk) | The row shows `安装失败` with the failing step and `重试`; retry reuses the versioned CLI already on disk. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The enrollment credential expires while installing | The row says the credential expired and `重试` mints a new one; no stale credential is reused. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| Two adds pressed for the same peer | The second press joins the running job instead of starting a second install; one row, one enrollment. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The dialog is closed while installing | The job keeps running server-side and the finished machine appears in the list; reopening shows its state. | `apps/web/e2e/machine-tailnet-add.spec.ts` | later: slice 5 |
| The server restarts during a job | The job is marked interrupted and the row offers `重试`; a machine that already came online is shown as online. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The peer updates or the CLI version changes | The bootstrap installs the current published CLI and reports the version it started; an older install is upgraded in place. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The tailnet has dozens of machines | The list scrolls, keeps online-and-ready machines first, and never blocks the dialog on probing all of them. | `apps/web/e2e/machine-tailnet-add.spec.ts` | later: slice 5 |
| MagicDNS is disabled | Connection uses the peer's tailnet IP instead of a DNS name, and still works. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The server runs on sandboxed macOS where `tailscale ssh` is unavailable | The bootstrap uses the plain `ssh` client with the host's tailnet IP; the row shows the same progress. | `apps/server/test/runner-bootstrap.test.ts` | later: slice 3 |
| The peer belongs to another tailnet user (shared to the owner) | It is not offered; only the owner's own devices can be added. | `apps/server/test/tailnet-peers.test.ts` | later: slice 1 |
| A peer's node key has expired | The row says the machine needs to reconnect to Tailscale; no add attempt is made. | `apps/server/test/tailnet-peer-readiness.test.ts` | later: slice 2 |

## One tailnet-identity check

Sign-in ([sign-in-account-level.md](./sign-in-account-level.md), row 3) and this discovery trust the same fact: Tailscale has already authenticated the device. Both read it from the local Tailscale client through the CLI the server already runs (`TailscaleServe`, `apps/server/src/services/tailscale-serve.ts`), and both use one predicate for "this node is the owner's own computer": the node is untagged, is not `ShareeNode`, and carries the same login as the server's own node. Slice 1 must reuse the `whois` parsing and its `status --json` contract there instead of adding a second parser or a second definition of "the owner's node". A node the sign-in refuses (tagged, shared in) is a node discovery does not offer.

## Non-goals

- No Tailscale auth key, OAuth client, or admin-console API; discovery is the local client only.
- No automatic change to the user's tailnet ACL or to `tailscale set --ssh` on a peer.
- No runner installation on phones, tablets, or hosts the user has not signed into Tailscale.
- No second enrollment path: the job uses the existing enrollment endpoints and machine row.
