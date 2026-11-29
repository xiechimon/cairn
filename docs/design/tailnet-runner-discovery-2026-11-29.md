# Tailnet runner discovery — plan, 2026-11-29

Owner intent (verbatim): `「添加执行机的时候我希望能自动检测我的tailscale里的机器，然后可以自动帮我配置好app」`. Prior art: [docs/research/tailnet-runner-discovery-2026-11-29.md](../research/tailnet-runner-discovery-2026-11-29.md).

Chosen draft (owner 2026-11-30, verbatim): `build direction 2 of the Add Runner tailnet-discovery prototype and land it directly (「做完直接merge即可」 — no owner look before landing)`. Direction 2 is the three-screen wizard: choose a detected machine, watch install / enroll / start, then see confirmation. The selected prototype is `~/Pictures/cairn-review/tailnet-runner-discovery/prototype.html` with `2` pressed; its six states are no Tailscale, found computers, installing, waiting for Tailscale confirmation, online, and install failed.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Read the local Tailscale client (`tailscale status --json`, reusing the existing CLI discovery), keep only the signed-in owner's own nodes, drop `ShareeNode` and tagged nodes, exclude the server itself, and return `{ id, name, os, online, lastSeen, sshHostKeys }` with unknown fields tolerated. No auth key, no Tailscale API call. | Any Tailscale API/OAuth/auth-key path; changing the existing Serve/HTTPS flow; peer ordering UI. | `apps/server/src/services/tailnet-peers.ts`, `apps/server/src/services/tailscale-serve.ts`, `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/routes-remote.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/tailnet-peers.test.ts` |
| 2 | Classify each peer into the four user-facing readiness states (ready / needs SSH / offline / unsupported) from online, `sshHostKeys`, key expiry and platform, and probe TCP 22 over the tailnet without installing anything, caching the result briefly. Unreachable peers keep the manual path. | Enabling SSH on a peer, editing the tailnet ACL, or asking for an SSH password. | `apps/server/src/services/tailnet-peers.ts`, `apps/server/src/services/runner-bootstrap.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/tailnet-peer-readiness.test.ts` |
| 3 | One durable bootstrap job per peer: mint an expiring Cairn enrollment through the existing enrollment service, run one idempotent POSIX script over `tailscale ssh`/`ssh` that checks Node, installs the published CLI into a versioned directory under the target user's home, claims the enrollment once, and starts a user service; expose `installing`, `enrolling`, `starting`, `online`, `failed`, `cancelled`, and restart recovery as `interrupted`. | New installer binary, root-level system service, Tailscale install on the peer, phones/tablets/Windows, a second enrollment implementation. | `apps/server/src/services/machine-enrollment.ts`, `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/services/runner-bootstrap-script.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/routes-remote.ts`, `apps/server/src/context.ts`, `apps/server/src/index.ts`, `apps/server/src/db/schema.ts`, `apps/server/drizzle/0280_runner_bootstrap_jobs.sql`, `packages/shared/src/remote-access.ts` | `apps/server/test/runner-bootstrap.test.ts`, `apps/server/test/runner-bootstrap-script.test.ts` |
| 4 | SSH failure taxonomy and recovery: host key unknown/changed, auth refused, check mode (show the sign-in URL and resume after approval), no Node, network unreachable, enrollment expired, remote command failed; retry re-uses the installed CLI and an unexpired enrollment. | Automatic ACL edits, password auth, re-running a whole install after a late failure. | `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/services/runner-bootstrap-script.ts` | `apps/server/test/runner-bootstrap-errors.test.ts` |
| 5 | Add Runner direction 2: when peers exist, the dialog selects one machine, shows install / enroll / start progress, waits in place for Tailscale check mode, and ends with confirmation plus the new Runners row; no Tailscale, discovery failure and no peers keep the manual steps reachable. | Restyling the Runners page outside the dialog; changing manual enrollment copy; a second popup implementation; mobile-specific layouts beyond the existing responsive dialog. | `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/resources/tailnet-runner-wizard.tsx`, `apps/web/src/api/hooks.ts`, `apps/web/src/i18n/en.ts`, `packages/shared/src/remote-access.ts` | `apps/web/e2e/machine-tailnet-add.spec.ts` |
| 6 | Machine-set edges: mark a machine that already has a runner instead of adding a second one, keep the manual path for an unreachable peer, join repeated starts to one job, keep a closed dialog's job running, and make failed/cancelled/interrupted jobs retryable. | Detecting runners on machines the current server does not own; merging duplicate rows from another team. | `apps/server/src/services/runner-bootstrap.ts`, `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/api/hooks.ts` | `apps/server/test/tailnet-peers.test.ts`, `apps/server/test/runner-bootstrap.test.ts`, `apps/web/e2e/machine-tailnet-add.spec.ts` |

## User scenario

A user who already uses Tailscale opens **Runners → Add Runner**. Instead of a page of commands, the dialog lists the computers on their tailnet by name, with the OS and whether each one is online. The one Linux box that already advertises Tailscale SSH shows **`可直接添加`**; the user clicks it, sees `安装` → `加入` → `上线` tick over, and the machine appears in the Runners list and can take Coordinator tasks — no terminal on that machine, no Tailscale auth key, no copied commands.

They need nothing new: Tailscale signed in on the server machine (the dialog already requires this) and the target machine switched on. Cairn reads only the local Tailscale client; the one credential it creates is a short-lived Cairn enrollment token for that machine, kept in the server's database like every other enrollment, and written to the machine under its user's home. If the peer runs the App Store Tailscale app, is offline, or has no SSH enabled, the row says which of those it is and what to do; if detection fails entirely, the dialog looks exactly as it does today and the manual steps still work. When the bootstrap fails halfway, the row keeps the failure in plain words and offers `重试`, which continues from the installed CLI instead of starting over.

## UI brief

Surface: settings-like Runners resource inside the existing Add Runner `DialogShell` (size L). Goal: choose one Tailscale computer and watch Cairn install, enroll and start it without opening a terminal on that computer.

References opened before implementation:

- `docs/design/references/settings/t3code-environments.jpg`: one quiet environment row, name plus connection state, action at the right.
- `docs/design/references/settings/t3code-environments-offline.jpg`: failure stays in the same row and names the retry.
- `docs/design/references/first-run/amp-run-location-chooser.jpg`: one chooser surface with one selected destination.
- Owner-picked direction 2 prototype: the six states named above; its layout is a draft, while Cairn tokens and existing primitives own the rendered result.

Reuse: `DialogShell`, `Button`, `Badge`, `ListCard`, `EmptyState`, `Input`, `Field`, `RingSpinner`, and the existing Runners query. No new popup, card, radio, badge or spinner primitive.

| Component | empty | loading | error | offline | slow network | rapid repeated input | long content | pending question | 390px | dark | transition |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Peer chooser | live no-peer seed | live delayed discovery | live failed discovery falls back to manual | live offline peer seed | fixture API delay 400 ms | fixture double-start, 50 ms apart | fixture long hyphen/CJK name | n/a: chooser has no question | live/fixture at 390 | live/fixture dark | instant on pick; dialog owns overlay motion |
| Bootstrap steps | n/a | live installing seed | live failed seed | live peer goes offline mid-job | fixture job poll delay 400 ms | fixture retry/start pressed twice | fixture long machine name/version | live check-mode seed with URL | live/fixture at 390 | live/fixture dark | step icon/state swaps in place; spinner honours reduced motion |
| Confirmation | n/a | n/a | n/a | live offline-after-online seed | fixture delayed final poll | fixture finish pressed twice | fixture long machine name | n/a | live/fixture at 390 | live/fixture dark | instant; finished machine row grows once |

Craft:

- Arrival: the existing dialog appears with its normal overlay motion; choosing a machine changes only the body, and reload/reopen shows an active server job immediately.
- States: discovery uses the final chooser shape after the existing 150–300 ms loading window; progress stays in fixed step rows; failed SSH output is mapped to one actionable sentence and never shown raw.
- Finish: names and states use Cairn type/ink tokens, counts and timestamps use tabular figures, lucide glyphs stay optically centred, and dark rows use the existing card surface rather than a new colour.
- Measure: `R1`, `V27`, `V28`, `V29`, `A3`, `A7`, `A8`, `C34`, `C35`, `V24`, `V32` and `V33` are checked by the new Playwright journey plus the existing design/a11y specs; the 24 required state/viewport/theme screenshots are reviewed as pixels.

Acceptance:

1. Produce the six prototype states on the isolated live verify-cairn stack at 1440 and 390 in light and dark; label API-seeded states as fixture evidence and keep one unstubbed main-state walk.
2. Compare each state with the owner prototype and the three repository references; record one match and one remaining difference per pair.
3. Run the red-first server and browser tests, then the repository preflight and production walk.
4. Review every printed design-rule row against the diff and the rendered screenshots; no unrequested Runners-page restyle.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Tailscale is not installed on the server machine | Today's dialog unchanged: `这台电脑尚未安装 Tailscale` with the download link; no peer section. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| Tailscale is installed but not connected | Discovery returns no usable peer list, and the manual path stays. | `apps/server/test/tailnet-peers.test.ts` | this change |
| Tailscale is connected but Serve is not configured | The peer chooser still lists the tailnet computers, because it depends on discovery rather than Serve readiness. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| Serve is not configured when a bootstrap starts | The remote installer reaches the server at its own tailnet IP and the configured port instead of the `cairn.local` fallback. | `apps/server/test/tailnet-peers.test.ts` | this change |
| Tailscale CLI is missing while the app is running | Discovery reports `查不到 Tailscale 的状态。点「重新检查」再试。`, the manual path stays; the dialog never crashes. | `apps/server/test/tailnet-peers.test.ts` | this change |
| Tailscale is connected but the tailnet has no other machine | A short empty state (`没有找到可添加的电脑`) and the manual steps below it. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| A peer is offline | The row shows the machine, OS and `离线 · 上次在线 …`; it cannot be picked. | `apps/server/test/tailnet-peer-readiness.test.ts` | this change |
| A Linux peer is online but does not advertise SSH | The row says `需要在这台电脑开启 Tailscale SSH` and shows the one-time `tailscale set --ssh` action; no add button. | `apps/server/test/tailnet-peer-readiness.test.ts` | this change |
| A macOS peer uses the App Store or standalone app | The row says Tailscale SSH is not available on this macOS variant and offers the manual steps. | `apps/server/test/tailnet-peer-readiness.test.ts` | this change |
| A Windows, iOS or Android peer | The row says the platform cannot host a runner this way; Windows points at the manual path, phones are not offered. | `apps/server/test/tailnet-peer-readiness.test.ts` | this change |
| Tagged or shared nodes appear in `status --json` | They are absent from the list (the owner's ingress nodes are not offered as runners). | `apps/server/test/tailnet-peers.test.ts` | this change |
| Tailscale SSH check mode holds the first connection | The row shows `在 Tailscale 里确认这次连接` with the sign-in URL and an `已确认，继续` action; on approval the job resumes. | `apps/server/test/runner-bootstrap-errors.test.ts` | this change |
| The ACL or SSH user refuses the connection | `这台电脑不允许 Cairn 登录` with the login-user field and the ACL hint; no partial install is left behind. | `apps/server/test/runner-bootstrap-errors.test.ts` | this change |
| The host key is unknown or changed | The row names the key problem and refuses to continue until the user resolves it in a terminal elsewhere. | `apps/server/test/runner-bootstrap-errors.test.ts` | this change |
| The peer already runs an online runner | The row is marked "`已接入`" and has no add button; no second enrollment is created. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| The picked peer is the server's own machine | It is not offered, or is shown as "`这台电脑`" with no add action. | `apps/server/test/tailnet-peers.test.ts` | this change |
| The install fails halfway (network, npm, disk) | The row shows `安装失败` with the failing step and `重试`; retry reuses the versioned CLI already on disk. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The enrollment credential expires while installing | The row says the credential expired and `重试` mints a new one; no stale credential is reused. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| Two adds pressed for the same peer | The second press joins the running job instead of starting a second install; one row, one enrollment. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The dialog is closed while installing | The job keeps running server-side and the finished machine appears in the list; reopening shows its state. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| The server restarts during a job | The job is marked interrupted and the row offers `重试`; a machine that already came online is shown as online. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The peer updates or the CLI version changes | The bootstrap installs the current published CLI and reports the version it started; an older install is upgraded in place. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The tailnet has dozens of machines | The list scrolls, keeps online-and-ready machines first, and never blocks the dialog on probing all of them. | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| MagicDNS is disabled | Connection uses the peer's tailnet IP instead of a DNS name, and still works. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The server runs on sandboxed macOS where `tailscale ssh` is unavailable | The bootstrap uses the plain `ssh` client with the host's tailnet IP; the row shows the same progress. | `apps/server/test/runner-bootstrap.test.ts` | this change |
| The peer belongs to another tailnet user (shared to the owner) | It is not offered; only the owner's own devices can be added. | `apps/server/test/tailnet-peers.test.ts` | this change |
| A peer's node key has expired | The row says the machine needs to reconnect to Tailscale; no add attempt is made. | `apps/server/test/tailnet-peer-readiness.test.ts` | this change |

## Non-goals

- No Tailscale auth key, OAuth client, or admin-console API; discovery is the local client only.
- No automatic change to the user's tailnet ACL or to `tailscale set --ssh` on a peer.
- No runner installation on phones, tablets, or hosts the user has not signed into Tailscale.
- No second enrollment path: the job uses the existing enrollment endpoints and machine row.
