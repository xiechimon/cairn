# Non-Disruptive Auto-Update Cadence & Zero-Stall Restarts — plan, 2026-12-02

> **Prior art:** [`docs/research/auto-update-cadence-and-disruption-2026-12-02.md`](../research/auto-update-cadence-and-disruption-2026-12-02.md) (Amp, Claude Code/Desktop, Cursor, VS Code, Linear, Tailscale, Home Assistant, Electron/systemd) building on [`docs/research/auto-update-2026-11-27.md`](../research/auto-update-2026-11-27.md).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Separate background `origin: 'auto'` host update requests from explicit `origin: 'manual'` requests; raise `release-watcher.ts` default poll to 1h with a 12h per-host auto-update cooldown (`lastAutoAppliedAt`); remove the `!cairnFocused` / 10s fast trigger from background auto-updates (`idle-update.ts` + `update-ipc-and-menu.ts`); expand `isServerBusy` to detect queued `coordinator_input`, un-held pending `step`, active `computer_call`, and recent thread messages/turns within 5 minutes | Changing rollback bundle swap mechanics, Electron updater UI styling, or backend `/api/server/update` endpoint path | `packages/shared/src/server-version.ts`, `apps/server/src/services/release-watcher.ts`, `apps/server/src/services/server-version.ts`, `apps/desktop/src/idle-update.ts`, `apps/desktop/src/main/env-and-paths.ts`, `apps/desktop/src/main/update-guard-controller.ts`, `apps/desktop/src/main/update-ipc-and-menu.ts`, `apps/desktop/src/host-update.ts`, `apps/desktop/src/updater.ts`, `apps/desktop/src/update-state.ts`, `apps/server/test/release-watcher.test.ts`, `apps/server/test/server-version.test.ts`, `apps/desktop/scripts/idle-update.test.ts`, `apps/desktop/scripts/update-ipc.test.ts` | `apps/server/test/release-watcher.test.ts` |
| 2 | Release `deploy_lease` (`draining`) in `background-update.ts` / `background-updater.ts` immediately after the restarted resident server passes its initial readiness probe instead of blocking Coordinator/Runner claims across the 30s health probation (re-acquiring lease only on rollback); enforce 12h auto-update cooldown in `background-updater.ts` unless `force: true` | Changing `app.cairn.host` plist layout, SQLite snapshot naming, or manual UI retry controls | `apps/desktop/src/background-update.ts`, `apps/desktop/src/background-updater.ts`, `apps/desktop/scripts/background-update.test.ts` | `apps/desktop/scripts/background-update.test.ts` |
| 3 | Enforce a 12h per-runner automatic self-update cooldown (`lastAutoUpdatedAt` persisted in `<CAIRN_HOME>/self-update/state.json`) unless protocol compatibility requires immediate catch-up | Changing runner archive signing/extraction, exit code `75` launcher protocol, or read-only install refusal | `packages/shared/src/protocol/machine-wire.ts`, `apps/server/src/routes-machine.ts`, `apps/daemon/src/self-update.ts`, `apps/daemon/src/self-update-bootstrap.ts`, `apps/daemon/src/machine-loop.ts`, `apps/server/test/server-version.test.ts`, `apps/daemon/test/self-update.test.ts` | `apps/daemon/test/self-update.test.ts` |
| 4 | Throttle automatic `desktop-release` promotion on `main` (`RELEASE_PROMOTE_INTERVAL_MS = 12h` since highest published `desktop-v*` release), keeping manual `workflow_dispatch` immediate for hotfixes | Splitting multiple public download channels or adding a channel dropdown to product Settings | `scripts/ops/release-decide.mjs`, `.github/workflows/desktop-release.yml`, `scripts/desktop-release.test.mjs` | `scripts/desktop-release.test.mjs` |
| 5 | Owner dev self-deploy throttling & active-conversation avoidance: gate `deploy-watch.sh` (before acquiring `deploy_lease = 'draining'`) on `CAIRN_DEPLOY_MIN_INTERVAL_SECONDS` (default `7200`s) with a `$STATE/deploy-now` bypass flag, never skipping because the owner is chatting (a deploy drains the in-flight Coordinator turn through `chief_thread.activeRun` / `coordinator_input` in `deploy-self.sh` `active_work_count()`), and relax `install-self-deploy.sh` timer from `15s` to `5m` (`AccuracySec=30s`) | Surfacing owner dev self-deploy knobs in product UI/Settings or removing `deploy_lease` safety during swap | `scripts/ops/deploy-watch.sh`, `scripts/ops/deploy-self.sh`, `scripts/ops/install-self-deploy.sh`, `scripts/ops/deploy-self.test.mjs` | `scripts/ops/deploy-self.test.mjs` |

## User scenario

Newcomer first: someone who installed Cairn today opens Cairn on their Mac (or connects via a resident Mac mini / Linux Runner) without needing any extra account, payment, API key, or Settings configuration. Every update download happens silently in the background with no extra setup files (`update-state.json`, `host-update-*.json`, `self-update/state.json` continue using `0600` local JSON). While they are actively chatting, switching windows to read docs, or waiting for Coordinator replies, Cairn **never** interrupts or stalls replies for an automatic update—showing at most a quiet `"更新已就绪"` / `"立即更新"` button if they want to apply early, and applying automatically only once every 12+ hours during real absence (screen locked ≥ 60s or input idle ≥ 15m, plus 5m quiet post-reply window). If an update ever fails startup checks, existing automatic rollback behavior restores the previous working build and surfaces one plain retry line.

### Why (measured baseline data)

1. `desktop-release.yml` + `release-decide.mjs` published **12 `desktop-v*` releases (`0.1.1135`–`0.1.1146`) in ~2 hours** on 2026-12-02 because every green CI commit on `main` immediately cut a public release.
2. `release-watcher.ts` polls every **2 minutes** (`DEFAULT_POLL_INTERVAL_MS = 2 * 60_000`) and calls `requestHostUpdate` with zero 12h cooldown; `update-ipc-and-menu.ts` marks it `remoteRequested = true`, routing background updates into `idle-update.ts`'s `10_000` ms / `!cairnFocused` fast-restart trigger.
3. `background-update.ts` holds `deploy_lease = 'draining'` across the entire 30s post-restart probation, refusing Coordinator `claimHead` and Runner `claimStep` calls during probation.
4. Owner dev box `tw-dev` runs `cairn-self-deploy.timer` every **15 seconds**, generating **162 systemd server start/stop events (~54 restarts) in 24h** while holding `deploy_lease = 'draining'` before drain/stop/health-check.

### Scenario table

| Scenario the user meets | What they see | What Cairn does | Wait / cost |
|---|---|---|---|
| New build ships while user chats with Coordinator or switches briefly to browser/editor (`!cairnFocused` or 10s pause) | Conversation stays uninterrupted; optional quiet `"立即更新"` indicator in sidebar/Settings if update is staged | `release-watcher` checks hourly (`origin: 'auto'`); Desktop downloads/stages quietly; `idle-update` refuses apply because `remoteRequested` is `false` and user is not genuinely away; `isServerBusy` sees recent activity (< 5m) | 0 interruptions, 0 stalled replies |
| User locks Mac (≥ 60s) or steps away (≥ 15m input idle + ≥ 5m since last message/turn) and ≥ 12h passed since last auto-update | When user returns, Cairn is already on the newer version with history intact | Quiet idle check verifies 0 active runs, 0 pending `coordinator_input`/`step`/`computer_call`, 0 messages in last 5m, and swaps cleanly | 1 background swap at most once per 12h; $0 |
| Resident Mac mini (`app.cairn.host`) auto-updates headless and restarts HTTP cleanly in 3s | Replies sent right after server restarts are claimed immediately instead of stalling 30s | `background-updater` releases `deploy_lease` right after initial readiness (PID/version/HTTP 200), keeping 30s crash probation non-blocking unless rollback is needed | Draining stall drops from 35s+ to ~3s restart gap |
| Standalone Runner sees a newer `runner-latest.json` release while 2h earlier it already updated | Runner keeps executing tasks without restarting again mid-day | `self-update.ts` skips non-mandatory auto-update until 12h cooldown expires (`RUNNER_AUTO_UPDATE_COOLDOWN_MS`); bypasses cooldown only when `required` protocol mismatch demands upgrade | 0 unnecessary Runner restarts |
| User explicitly clicks `"立即更新"` / Retry on UI or owner invokes `deploy-watch.sh --now` on `tw-dev` | Immediate response (`正在更新…` / deploy runs right after active turn drains) | Explicit `origin: 'manual'` + `force: true` bypasses the 12h cooldown while still draining active turns safely | User-initiated; 0 silent blocking |

## States and transitions

```
Background Release Discovery (Server & Desktop):
  check (1h poll, desktop-latest.json)
    └─ newer? ─▶ [force=true OR now - lastAutoAppliedAt >= 12h?]
                    ├─ no  ─▶ skip auto-trigger (stay current / cooldown)
                    └─ yes ─▶ requestHostUpdate(origin='auto')
                                 ├─ Desktop GUI: download/stage only (remoteRequested=false)
                                 │    └─ apply ONLY when: (locked>=60s OR inputIdle>=15m OR away>=10m)
                                 │                        AND !serverBusy (incl. 5m quiet buffer)
                                 ├─ Resident Headless: snapshot DB ─▶ swap ─▶ restart ─▶ HTTP 200?
                                 │    ├─ ok ─▶ release deploy_lease IMMEDIATELY ─▶ monitor 30s health
                                 │    └─ fail ─▶ re-acquire lease ─▶ rollback .app/DB
                                 └─ Manual UI click (origin='manual', force=true): bypasses 12h cooldown

Dev Self-Deploy (`tw-dev`, owner-only via deploy.env):
  timer (5m + jitter) ─▶ [new green main commit?]
                            ├─ manual (--now / $STATE/deploy-now) ─▶ drain active turns/steps ─▶ deploy
                            └─ auto ─▶ [now - lastDeploy >= interval AND claimed steps/computer calls == 0?]
                                          ├─ no  ─▶ skip without acquiring deploy_lease ('accepting' stays intact)
                                          └─ yes ─▶ acquire deploy_lease ─▶ build/swap/restart ─▶ release lease
```

## Every reader and writer

| State / contract | Writer(s) | Reader(s) |
|---|---|---|
| `<CAIRN_HOME>/host-update-request.json` (`origin`, `force`, `requestedAt`) | `server-version.ts` (`requestHostUpdate`) via `release-watcher.ts` (`'auto'`) & `POST /api/server/update` (`'manual'`) | `apps/desktop/src/main/update-ipc-and-menu.ts`, `apps/desktop/src/background-updater.ts` |
| `<CAIRN_HOME>/host-update-status.json` & `<userData>/update-state.json` (`lastAutoAppliedAt`) | `apps/desktop/src/main/update-ipc-and-menu.ts`, `apps/desktop/src/background-update.ts` | `server-version.ts`, `release-watcher.ts`, `idle-update.ts`, `background-update.ts` |
| `deploy_lease` (`status = 'draining' \| 'accepting'`) in `server.db` | `background-update.ts` (released post-initial-readiness; re-acquired on rollback), `deploy-self.sh` | `coordinator/index.ts` (`claimHead`), `machine-claim.ts`, `step-queue.ts` |
| `<CAIRN_HOME>/self-update/state.json` (`lastAutoUpdatedAt`) | `apps/daemon/src/self-update.ts`, `apps/daemon/src/self-update-bootstrap.ts` | `apps/daemon/src/self-update.ts` |
| `desktop-latest.json` published releases cadence | `.github/workflows/desktop-release.yml` + `scripts/ops/release-decide.mjs` | `apps/server/src/services/release-watcher.ts`, `apps/desktop/src/update-core.ts` |
| `$CAIRN_DEPLOY_STATE/{deployed.json,deploy-now}` & owner `deploy.env` (`CAIRN_DEPLOY_MIN_INTERVAL_SECONDS`) | `scripts/ops/deploy-watch.sh`, `scripts/ops/deploy-self.sh` | `scripts/ops/deploy-watch.sh` |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Server `release-watcher` discovers a new release while `lastAutoAppliedAt` is < 12h ago | No restart request emitted (`origin: 'auto'` skipped until cooldown passes); explicit `force: true` still runs | `apps/server/test/release-watcher.test.ts` | later: landed in 16c4b2d42 |
| `isServerBusy` checked when `coordinator_input` is `'pending'`, an un-held `step` is `'pending'`, `computer_call` is `'running'`, or a message arrived 2 minutes ago | `busy` stays `true` until active queue drains + 5m quiet buffer elapses | `apps/server/test/server-version.test.ts` | later: landed in 16c4b2d42 |
| `handleHostUpdateRequest` receives `origin: 'auto'` vs `origin: 'manual'` | `'auto'` downloads quietly without setting `remoteRequested = true`; legacy omitted `origin` / `'manual'` retains manual urgency | `apps/desktop/scripts/update-ipc.test.ts` | later: landed in 16c4b2d42 |
| Desktop `idle-update` runs 10s after user focuses Chrome (`!cairnFocused`) under `origin: 'auto'` | Update stays ready without restarting mid-session until screen lock ≥ 60s or input idle ≥ 15m | `apps/desktop/scripts/idle-update.test.ts` | later: landed in 16c4b2d42 |
| Resident headless restart passes initial health probe then monitors 30s probation (and rolls back on failure) | `deploy_lease` returns to `'accepting'` immediately after initial startup probe; rollback re-acquires lease cleanly; < 12h re-runs skip | `apps/desktop/scripts/background-update.test.ts` | later: landed in 1bb0fed96 |
| Standalone Runner sees a non-required release within 12h of `lastAutoUpdatedAt` | Keeps running jobs with zero restart; upgrades promptly once cooldown passes or `required: true` | `apps/daemon/test/self-update.test.ts` | this change |
| Multiple green CI commits land within 12h vs manual `workflow_dispatch` | Auto release cadence promotes at most once per 12h; manual `workflow_dispatch` promotes immediately | `scripts/desktop-release.test.mjs` | later: slice 4 |
| `deploy-watch.sh` polls while `tw-dev` had chat activity 90s ago vs `$STATE/deploy-now` | Skips automatic deploy before acquiring `deploy_lease = 'draining'`; `--now` / `$STATE/deploy-now` bypasses cooldown cleanly while still draining active runs | `scripts/ops/deploy-self.test.mjs` | later: landed in aeb682825 |

## Out of scope

- Multi-channel selector UI in Settings (`Stable` / `Canary` toggle) — start with zero-config cadenced promotion + manual `workflow_dispatch` first.
- Graceful in-memory HTTP/SSE zero-downtime hot-code reload inside a single Node process (process swap via `deploy_lease` + fast startup readiness + true idle avoids mid-turn disruption without dual-process port complexity).
- Changes to Homebrew/Docker read-only update messaging or Mac `.app` code-signing checks.
