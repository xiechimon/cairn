# Ego Lite as the single agent browser — plan, 2026-12-01

## Boundaries

Owner decision 2026-12-01 (ian, translated from Chinese): "Cairn installs Ego Lite by itself, connects its `ego-browser`, and keeps only this one path." Research: [`docs/research/ego-lite-2026-12-01.md`](../research/ego-lite-2026-12-01.md). Scope: macOS and Windows. Linux is undecided with the owner: no Linux path is built and Linux behaviour stays as it is. Coordination: the lane `real-screen-r2` ([`real-screen-own-browser.md`](real-screen-own-browser.md)) is removing the Cairn fallback browser, `stealth` and `fill_secret` (its row 2, commit `91986d54a`, not yet landed) and routes browser tools to computers reporting `ownerChrome`. This plan replaces that last hop: after row 2 lands, rows 1 to 4 here rebase over it. Nothing of that lane's uncommitted files is edited.

Order 1 to 6. Rows 1 and 2 are daemon-only. Row 5 (UI) waits for the owner's pick on the prototype. Rows are Tier 1.

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Managed runtime on macOS: the runner downloads the Ego Lite DMG from the CDN into its own data directory, checks the Developer ID signature and notarization (`codesign`, `spctl`), installs the app into `~/Applications` (never `/Applications`, never sudo), and records the installed version. Reinstall when the app is missing or fails the probe. No "bring your own" switch. | Windows (row 4). Updating a healthy install (row 3). UI. | `apps/daemon/src/computer/ego-runtime.ts`, `apps/daemon/src/computer/ego-runtime-mac.ts` | `apps/daemon/test/ego-runtime-install.test.ts` |
| 2 | One driver: `browser_navigate`, `browser_snapshot` and `browser_act` run through `ego-browser nodejs` (helper found by path inside the bundle, not PATH), one Space per Cairn thread, Space finished when the thread's browser work ends. The runner launches the app itself with `--skip-onboarding --startup-ego-browser-service` whenever it is not running, because the CLI's own auto-launch shows the setup window. The runner reports one capability (`egoBrowser`) only when the app is installed and answering a probe. `owner-chrome.ts`, the Browser MCP launch, the extension setup text and the `ownerChrome` capability, routing, stored `browserDriver` value and diagnostics are deleted in the same change and their callers migrated. Never operates a Cairn page; password and one-time-code fields stay refused. | Screen view, Chrome import UI, Linux (a Linux runner keeps today's behaviour and reports no `egoBrowser`). | `apps/daemon/src/computer/ego-browser.ts`, `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/machine-loop.ts`, `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/coordinator-browser.ts`, `packages/shared/src/records/machine-capabilities.ts` | `apps/daemon/test/ego-browser-driver.test.ts`, `apps/server/test/machine-computer-ego-browser-routing.test.ts` |
| 3 | Health and update: an app that quit or crashed is relaunched before the next call; a failed probe becomes one named state ("agent browser not ready") with a retry; the CDN ETag and `ego-browser --version` are compared and a newer build replaces the old one only between Space uses. | Self-update by Ego's own updater (left to it). | `apps/daemon/src/computer/ego-runtime.ts`, `apps/daemon/src/computer/ego-health.ts` | `apps/daemon/test/ego-runtime-health.test.ts` |
| 4 | Windows: the same driver and runtime over the Windows installer. Gated on a real silent-install test on a Windows machine; until it passes the Windows runner reports no `egoBrowser`. | Windows ARM-specific quirks until measured. | `apps/daemon/src/computer/ego-runtime-win.ts` | `apps/daemon/test/ego-runtime-win.test.ts` |
| 5 | The one question and the progress: what the person sees while the browser installs, the offer to bring in Chrome logins (`ego-browser import --browser chrome --no-default`, with the macOS data-access prompt named), and the failure state. Built only after the owner picks one of the three prototype directions. | Everything not on the prototype. | `apps/web/src/board/machines-panel.tsx`, `apps/web/src/board/machine-capabilities.ts`, `apps/daemon/src/computer/ego-import.ts` | `apps/web/e2e/ego-browser-setup.spec.ts` |
| 6 | Sweep: the Browser MCP setting and its team secrets, docs that describe the owner-Chrome path (`browsermcp-owner-chrome.md` and the parts of `real-screen-own-browser.md` (b)), the retired terms gate, and the live acceptance on the Mac mini. | New features. | `scripts/doc-retired-terms/ego-lite.json`, `scripts/product-surface-registry.json`, `docs/design/browsermcp-owner-chrome.md` | `scripts/doc-retired-terms-gate.test.mjs` |

## User scenario

Someone installed Cairn today and added their Mac. They have never heard of Ego Lite. They meet it only when the Coordinator needs a browser (or, if the owner picks that direction, when they connect the computer): the agent says it is setting up a browser on that Mac and carries on by itself. It downloads 160 MB from the vendor's CDN (the third-party Ego Lite app, notarized, MIT-licensed skill) into the user's own account; no admin password, no account, no payment, no key. The agent works in its own Space inside that app, so the Chrome the person uses is never touched, never in front, never driven. The one decision asked of them is optional: bring their Chrome logins into the agent browser, which on macOS needs a single Allow on that Mac for reading Chrome's data. If they say no, the agent browses signed out and hands sign-in steps to them. What it stores: the app in `~/Applications`, its profile in its own data folder (it holds the logins they chose to import and nothing else); Cairn stores only the installed version. When it fails (download interrupted, blocked by Gatekeeper, app crash) the computer shows "agent browser not ready" with one Try again and the conversation says the same sentence; nothing has been changed elsewhere.

What they must know: nothing. What they must have: a Mac with internet access to `cdn.ego.app`. Side effects of the app that Cairn does not control, and the owner should accept knowingly (`实测`): it writes a symlink `~/.agents/skills/ego-browser` into the user's agent skills folder, a per-user updater LaunchAgent, and sends crash reports to the vendor's Sentry.

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| First browser step on a Mac with no Ego Lite | One line that the browser is being set up | Downloads, verifies, installs, launches with `--skip-onboarding`, then runs the step | about 5 s to download on a fast line, plus first launch; 160 MB once |
| Two threads browse at once | Nothing | Two Spaces, one per thread | no extra cost |
| The person is using their own Chrome | Nothing changes in front of them | Agent works only inside Ego Lite | none |
| Ego Lite was quit by the person | Nothing, or a brief delay | Runner relaunches it with the skip switch before the next call | about 1 s |
| Install fails | "Agent browser not ready" and Try again | Keeps no partial install, reports once | none |
| Sign-in wall | The agent asks, or the Chrome import offer (per prototype pick) | Import runs as `ego-browser import`, or hands the Space to the person | one Allow click on the Mac |
| Linux runner | Today's behaviour | Reports no `egoBrowser` | none |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The CLI auto-launches Ego Lite without the skip switch | Nothing: the runner always launches the app itself first; a visible setup window is a failed probe, not a normal state | `apps/daemon/test/ego-browser-driver.test.ts` | later: row 2 |
| The downloaded DMG fails the signature or notarization check | "Agent browser not ready", nothing installed | `apps/daemon/test/ego-runtime-install.test.ts` | later: row 1 |
| The CDN is unreachable or the download is cut off mid-way | Try again; no partial app left in `~/Applications` | `apps/daemon/test/ego-runtime-install.test.ts` | later: row 1 |
| Runner restarts or the app crashes mid-call | The call fails with an unknown-delivery note and is not repeated; the next call relaunches the app | `apps/daemon/test/ego-runtime-health.test.ts` | later: row 3 |
| Two threads, same site, same logins | Separate tabs and pointers, shared cookies | `apps/daemon/test/ego-browser-driver.test.ts` | later: row 2 |
| A thread navigates to Cairn itself | Refused as today | `apps/daemon/test/ego-browser-driver.test.ts` | later: row 2 |
| A password or one-time-code field is targeted | Refused as today, with the hand-off path | `apps/daemon/test/ego-browser-driver.test.ts` | later: row 2 |
| Old server, new runner, or the reverse | A runner without `egoBrowser` is never offered browser steps; a server that still names `ownerChrome` is migrated in the same change | `apps/server/test/machine-computer-ego-browser-routing.test.ts` | later: row 2 |
| Windows silent install does not work | The Windows runner reports no capability and says so | `apps/daemon/test/ego-runtime-win.test.ts` | later: row 4 |
| The person declines Chrome import | Agent browses signed out; the offer does not return unprompted | `apps/web/e2e/ego-browser-setup.spec.ts` | later: row 5 |
| macOS denies reading Chrome's data (measured: `source_user_data_access_denied`) | The one sentence that names where to click Allow, with Skip | `apps/web/e2e/ego-browser-setup.spec.ts` | later: row 5 |

## Open decisions for the owner

1. UI direction (row 5), recommendation 2 ("On the computer row") with the install itself still happening at first use: install state and the Chrome import live on the computer, where on/offline and versions already live; the conversation carries one progress line. Prototype: http://127.0.0.1:8977/ego-lite/.
2. Accept the vendor side effects listed above (skill symlink in the person's agent folders, updater LaunchAgent, vendor crash reports), or ask Cairn to remove the skill symlink after install.
3. Windows: needs a Windows machine for the silent-install test (the mini's Windows VM is ARM64 and the installer is x64).
