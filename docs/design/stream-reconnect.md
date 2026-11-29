# Stream reconnect — plan, 2026-11-29

A browser or desktop client that loses its server stream must be back on screen within a
second or two of the server answering again, instead of waiting out an exponential backoff.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Retry cadence after a dropped stream: first retry after 1s, then at most 2s apart while the device reports a network; the long exponential ramp (up to 30s) survives only for a device that reports no network at all | What the outage banner says and when it appears; the desktop app's own offline page | `apps/web/src/api/sse-connection.ts` | `apps/web/test/stream-reconnect.test.ts` |
| 2 | Wake hints: `online`, `offline`, `focus`, `pageshow` and `visibilitychange` replace a stream that has been silent longer than one heartbeat, and leave a live stream alone | The manual "retry now" button behaviour, notification and outbox flushing | `apps/web/src/api/sse-connection.ts`, `apps/web/src/api/connection-state.ts`, `apps/web/src/api/sse.ts` | `apps/web/test/stream-reconnect.test.ts` |
| 3 | Heartbeat: the server pings the team stream every 10s so one late or lost ping on a loaded machine no longer tears down a healthy stream; the 20s silence watchdog stays | Any change to detection of a silently dead path (still the watchdog), to the build/machine stream payloads, or to the business-silence reconcile window | `packages/shared/src/protocol/sse.ts` | `apps/web/test/stream-heartbeat.test.ts` |
| 4 | Outage banner: it appears only after the stream has been down longer than 3s *and* a dial has failed; a reconnect inside that window is silent while drafts and sends queue | Banner copy, layout and the long-outage (60s) wording; the desktop app's offline page | `apps/web/src/api/connection-state.ts`, `apps/web/src/api/sse-connection.ts`, `apps/web/src/api/sse.ts` | `apps/web/test/stream-reconnect.test.ts` |
| 8 | A deploy stops the server only when nothing is claimed: every claimed step (in-server turn, session turn, runner step) and every open computer call holds the restart, and a turn already answering gets minutes to finish at shutdown | Which work counts as claimed, the deploy script's order, the plist's ExitTimeOut, and migrations | `scripts/ops/deploy-self.sh`, `apps/server/src/index.ts`, `apps/server/src/services/shutdown-sequence.ts` | `scripts/ops/deploy-self.test.mjs`, `apps/server/test/shutdown-sequence.test.ts` |
| 9 | A target whose server build and runner source are unchanged is recorded as deployed without stopping anything | What counts as the artifact, migrations inside it, and the runner checkout's own diff | `scripts/ops/deploy-self.sh` | `scripts/ops/deploy-self.test.mjs` |
| 10 | On a busy host the runner runs at a lower priority than the server, so heavy work yields instead of starving the server | The server's own priority, the user's foreground apps, and the daemon's task scheduling | `apps/daemon/src/priority.ts`, `apps/daemon/src/cli.ts` | `apps/daemon/test/priority.test.ts` |
| 7 | A ticket request that never answers is abandoned after 5s and retried, instead of leaving the stream stuck with no dial in flight | What the ticket endpoint returns, the session cookie and the 20s HTTP abort that already backstops it | `apps/web/src/api/sse-connection.ts` | `apps/web/test/stream-reconnect.test.ts` |
| 6 | Shutdown teardown runs side by side under one deadline per step, so a deploy stops and restarts the server once instead of paying the sum of its teardown waits; the drain is capped at the same 3s | Which teardowns exist, the single-writer and migration rules, launchd's plist and its throttle, and the deploy script's order | `apps/server/src/index.ts`, `apps/server/src/services/shutdown-sequence.ts` | `apps/server/test/shutdown-sequence.test.ts` |
| 5 | A planned restart is announced: on shutdown the server closes every team stream with close code 1012 `server restarting`, and the client treats that close as a planned restart — no banner, dial again inside half a second, banner only if it drags past a minute | Which requests wait during shutdown; the database, migration and single-writer rules of a deploy; the desktop app's own restart path | `apps/server/src/services/team-stream-socket.ts`, `packages/shared/src/protocol/sse.ts`, `apps/web/src/api/sse-connection.ts`, `apps/web/src/api/connection-state.ts` | `apps/server/test/team-stream-socket.test.ts`, `apps/web/test/stream-reconnect.test.ts` |

## User scenario

Someone who installed Cairn today opens the desktop app, which talks to a server of theirs (a
Mac mini at home over Tailscale, or a small VPS). Their server is restarted — an update, a
reboot, a power cut, or simply their laptop closing and reopening on a different Wi-Fi network.
What they meet today is a chat banner that says the connection dropped and it is reconnecting, for ten to forty seconds, and after
a network change up to twenty seconds where the page still looks connected while every new
message fails. The fix makes the client dial again the moment the server answers, and the moment
the device reports a network event or comes back into view. They need no account, key or
setting: the client already holds its session cookie, and a stream ticket is one request that
the client already knows how to ask for.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Server restarted (deploy, reboot) and back in ~8s | Banner for the restart, gone within ~2s of the server accepting connections | `apps/web/test/stream-reconnect.test.ts` | this change |
| Device offline for minutes, then network returns | Same short recovery; no request storm while offline | `apps/web/test/stream-reconnect.test.ts` | this change |
| Network path changes without an offline event (Wi-Fi roam, VPN switch) | Eye-level silence of one heartbeat, then a reconnect within 2s | `apps/web/test/stream-reconnect.test.ts` | this change |
| One ping is late because the host is busy | Nothing: the stream stays up | `apps/web/test/stream-heartbeat.test.ts` | this change |
| Tab regains focus with frames flowing | Nothing happens; no extra reattach or refetch | `apps/web/test/stream-reconnect.test.ts` | this change |
| Tab regains focus after a frozen device (sleep/wake) | Immediate dial instead of waiting out the pending backoff | `apps/web/test/stream-reconnect.test.ts` | this change |
| Auth ticket answers 401 (session revoked while away) | Retries continue but never faster than the cadence; the token gate owns the outcome | `apps/web/test/stream-reconnect.test.ts` | later: stream auth gate |
| Server announces a restart (close 1012) | No banner at all; the stream comes back on its own | `apps/server/test/team-stream-socket.test.ts` | this change |
| Server dies without a close frame (crash, power cut) | Banner after 3s and a failed dial, as today | `apps/web/test/stream-reconnect.test.ts` | this change |
| A restart that drags past a minute | Long-outage banner, so a stuck restart still reaches the user | `apps/web/test/stream-reconnect.test.ts` | this change |
| A deploy arrives while a turn is answering | The turn finishes; the deploy waits for it instead of cutting it | `scripts/ops/deploy-self.test.mjs` | this change |
| A docs-only commit lands on main | No restart at all; nothing the server serves changed | `scripts/ops/deploy-self.test.mjs` | this change |
| The host is busy with a runner task | The server still answers; the runner runs a nice level below it | `apps/daemon/test/priority.test.ts` | this change |
| The server is up but too busy to answer the ticket | A new dial every ~6s instead of one attempt every 20s, so it catches the server as soon as it answers | `apps/web/test/stream-reconnect.test.ts` | this change |
| Server stays down for hours | Backoff climbs to 30s while the device has no network | `apps/web/test/stream-reconnect.test.ts` | this change |

## Measured on the mini, 2026-11-29

| Situation | Before | After |
|---|---|---|
| Server restarted (bootout + bootstrap, the deploy's path) | Client reconnect 10.2s and 26.6s after the drop; the port was unreachable 2.8–9.7s per deploy | Client reconnect 0.6s after the server answered; the port is unreachable 1.7s (teardown steps run side by side) |
| Network dropped for 20s | Page looked connected for 15.6s while every send failed | The offline signal replaces the stream at once; the reconnect lands within 2.7s of the network returning |
| Host busy enough that one ping arrives 18.6s late | Healthy stream torn down, banner shown | Stream survives (one missed 10s ping) |
| 315 server restarts in 72h (285 from deploys) | A banner for every one of them | Planned restarts are silent; 21.5% of deploys ship an unchanged artifact and could skip the restart entirely (follow-up) |
