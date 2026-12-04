# Ship and apply every green main build without the 12-hour waits — plan, 2026-12-04

Owner decision, 2026-12-04: the 12-hour waits added by `docs/design/non-disruptive-auto-update.md` kept a landed change off the owner's Mac for half a day while he develops Cairn, so they go, and nothing replaces them. A green `main` tip whose shipped sources moved publishes a desktop release on the next poller run, the server and the desktop app notice it within five minutes, and the app applies it the next time the user is away. The away/busy checks that keep an update from interrupting the user stay exactly as they are.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `release-decide.mjs` no longer holds a green, changed, unreleased `main` tip back because a `desktop-v*` release was published in the last 12 hours (`RELEASE_PROMOTE_INTERVAL_MS`, `decidePromotionCadence` deleted) | The exact-SHA CI gate, the shipped-paths check, the already-released check, the 20-hour full-platform build interval (`decideFullPlatforms`), the tw-dev `deploy-watch.sh` interval | `scripts/ops/release-decide.mjs` | `scripts/desktop-release.test.mjs` |
| 2 | The server's release watcher reads `desktop-latest.json` every 5 minutes instead of hourly and asks the host to update whatever the time since the last automatic apply; `requestHostUpdate` accepts an automatic request on the same terms; `AUTO_UPDATE_COOLDOWN_MS` is deleted | The 30-second duplicate-request window, the rollback refusal, `isServerBusy`, the `auto`/`manual` origin split, the manual "Update now" path; `lastAutoAppliedAt` stays an accepted key of `host-update-status.json` so a file an older build wrote still loads | `apps/server/src/services/release-watcher.ts`, `apps/server/src/services/server-version.ts`, `packages/shared/src/server-version.ts` | `apps/server/test/release-watcher.test.ts`, `apps/server/test/server-version.test.ts` |
| 3 | The desktop app applies a downloaded update when the user is away without a 12-hour hold, stops recording the time of each automatic apply (`update-state.json`, `host-update-status.json`), and checks for a release every 5 minutes | The locked / no-input / away triggers, the turn, dialog, step, probation and server-busy holds, the manual "Update now" request, the focus-triggered check | `apps/desktop/src/idle-update.ts`, `apps/desktop/src/main/update-guard-controller.ts`, `apps/desktop/src/main/update-ipc-and-menu.ts`, `apps/desktop/src/main/env-and-paths.ts`, `apps/desktop/src/host-update.ts`, `apps/desktop/src/update-state.ts` | `apps/desktop/scripts/idle-update.test.ts`, `apps/desktop/scripts/update-ipc.test.ts` |
| 4 | The headless background updater (`app.cairn.updater`) installs an automatic update without a 12-hour hold and no longer stamps the apply time; the `cooldown` outcome is deleted | `deploy_lease` acquire/release, the health probation and rollback, forced and manual request handling, the 30-minute launchd schedule | `apps/desktop/src/background-update.ts`, `apps/desktop/src/background-updater.ts` | `apps/desktop/scripts/background-update.test.ts` |
| 5 | A standalone runner self-updates as soon as a newer release is offered, whatever the time since its last automatic update (`RUNNER_AUTO_UPDATE_COOLDOWN_MS`, `lastAutoUpdatedAt` deleted) | The presence `update.required` flag the server still sends, so a runner on an older build that still has the 12-hour hold catches up at once when its protocol is out of window; backoff, blocked versions, the idle drain | `apps/daemon/src/self-update.ts`, `apps/daemon/src/self-update-bootstrap.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/self-update.test.ts` |

## User scenario

Newcomer first: someone who installed the Cairn Mac app today needs no account, key or setting for any of this. When a fix lands on `main` and its CI is green, the `desktop-release` poller publishes it in its next run. Within five minutes their Mac sees the new version and downloads it quietly; the sidebar stays as it was. The next time they lock the screen for a minute, leave the keyboard for 15 minutes or keep Cairn in the background for 10 minutes, and no reply, task or computer call is running and no message arrived in the last 5 minutes, Cairn restarts on the new version and reopens the page they were on. If they want it sooner they click "Update now". If the new build fails its startup check, the existing rollback restores the previous one and shows one line.

| Situation | Before | After |
|---|---|---|
| Two fixes land on `main` three hours apart | The second waits for the 12-hour window to pass before a release is cut | Each green tip with shipped changes is released on the next poller run |
| A release is published | The server and the app notice it within an hour | Within five minutes |
| The user stepped away an hour after the previous automatic update | The update waits until 12 hours have passed since the previous one | It applies now, once the away and busy checks pass |
| The user is typing or a reply is streaming | The update waits | The update waits (unchanged) |
| A standalone runner updated two hours ago and a newer release appears | It skips the release until 12 hours pass | It stages the release and swaps once idle |
| The Mac is still on a build from before this change | That build's own 12-hour hold decides when it moves to the first build without it; "Update now" skips the hold | Every later update follows the new rules |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Green changed `main` tip on `workflow_run` or `schedule` one hour after the last stable release | `release=true` with the tip's SHA | `scripts/desktop-release.test.mjs` | this change |
| Release watcher left running with no other trigger | A manifest read 5 minutes after the first, with the ETag | `apps/server/test/release-watcher.test.ts` | this change |
| Host status written by an older build records an automatic apply one hour ago | The watcher asks the host to update; `requestHostUpdate` with `origin: 'auto'` is accepted | `apps/server/test/release-watcher.test.ts`, `apps/server/test/server-version.test.ts` | this change |
| Screen locked a minute, the previous automatic apply was an hour ago | The update applies | `apps/desktop/scripts/idle-update.test.ts` | this change |
| `update-state.json` from an older build carries `lastAutoAppliedAt` | It loads with every other field intact and the stamp dropped | `apps/desktop/scripts/update-ipc.test.ts` | this change |
| `host-update-status.json` from an older build carries `lastAutoAppliedAt` | Its rollback notice and handled request id still load | `apps/desktop/scripts/update-ipc.test.ts` | this change |
| The desktop app's own release check | Runs at least every 5 minutes | `apps/desktop/scripts/idle-update.test.ts` | this change |
| Headless resident host, previous automatic apply an hour ago | The update downloads, swaps and confirms | `apps/desktop/scripts/background-update.test.ts` | this change |
| Manual request deferred because the resident server is busy | It stays unhandled and is retried next run (unchanged) | `apps/desktop/scripts/background-update.test.ts` | this change |
| Standalone runner whose `state.json` says it self-updated an hour ago | The offered release is fetched and staged | `apps/daemon/test/self-update.test.ts` | this change |
| User typing in Cairn, or a task running on this Mac | No restart (unchanged) | `apps/desktop/scripts/idle-update.test.ts` | this change |
