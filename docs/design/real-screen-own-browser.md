# Real screen, own browser, no VMs — plan, 2026-12-01

Owner words (ian, 2026-12-01, translated from Chinese): "How should the screen view of this runner computer work? I want it to just use the computer's own screen. What do you think is best? noVNC? Or something else?" then "Work in its own browser, no messy extra browsers" then "And no messy virtual machines", then "Plug into the Mac's built-in screen sharing? What about Linux and Windows? Does noVNC have any advantage?"

Evidence labels: `实测` = read or run first-hand for this page (code at `80fac3ff6`, live probes on 2026-12-01, fetched primary docs); `推断` = follows from `实测`; `猜测` = unverified. Research reused, not redone: [`computer-card-display-2026-11-24.md`](../research/computer-card-display-2026-11-24.md) (per-OS capture feasibility, prior art), [`browser-extension-2026-11-20.md`](../research/browser-extension-2026-11-20.md), [`agent-computer-cross-platform-2026-11-17.md`](../research/agent-computer-cross-platform-2026-11-17.md). The browser path is owned by [`agent-browser-builtin.md`](agent-browser-builtin.md): the built-in agent-browser and agent-desktop are the one browser and desktop path.

The newcomer in one paragraph: someone who installed Cairn today and added a second computer, a Mac, a Linux box or a Windows PC. They open the Computers panel and expect that computer's actual screen, the one they would see sitting in front of it, and expect the agent to browse with the browser Cairn installs for itself. They have never heard of VNC or CDP and must not have to install or switch on a VNC server, pick a password, or open a firewall port. The only things this plan asks of them: the OS permissions Cairn already guides on a Mac (Screen Recording, Accessibility), one sharing approval on GNOME or KDE Wayland, and, for a sign-in wall, their own sign-in in a window they can see.

## Boundaries

Each row lands on its own through preflight and production verification. Order 1 to 9. Row 2 never lands before row 1 (no computer may be left without a browser path). Rows 4, 5 and 6 need row 3 (the shared RFB core). Row 9 is last and closes the parent ticket. All rows are Tier 1; rows 1 and 8 also touch persisted state.

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One browser path: `browser_*` on every enrolled computer runs the built-in agent-browser (a pinned, checksum-verified install the runner makes itself, one headless session and profile per thread); native apps go through agent-desktop. No Settings switch, no owner-Chrome gate. The design and rows are in `agent-browser-builtin.md`. | The screen view (rows 3 to 7). | `docs/design/agent-browser-builtin.md`, `apps/daemon/src/computer/agent-browser.ts`, `apps/server/src/services/machine-computer.ts` | `apps/server/test/machine-computer-forward.test.ts` |
| 2 | Retire every other browser: CloakBrowser and its license secret, `chrome-headless-shell`, the Cairn-profile Chrome launcher, the Linux Chromium launcher, the `stealth` tool parameter, `fill_secret`, the owner-relaunch handoff swap. A browser call on a computer without the install says it is not ready and starts no other browser. | Screen view (rows 3 to 7). Text-only page reading (`web_fetch`, agent-reach) stays as is. | `apps/daemon/src/computer/agent-browser.ts`, `apps/server/src/services/machine-computer.ts`, `apps/desktop/electron-builder.yml` | `apps/daemon/test/agent-browser-driver.test.ts` |
| 3 | The shared screen core: the runner serves the real screen itself over RFB 3.8 on its private socket (`rfb-server.ts`, security None, Raw and Tight-JPEG updates, pointer and key messages, clipboard off), fed by a `cairn-capture` helper through a stdio contract (frames and dirty rectangles out, input events in). Mac backend first: ScreenCaptureKit with Cairn's own windows excluded, `CGEvent` input. The Mac reports `computer: true`. | Linux (row 4) and Windows (row 5) backends. Audio. | `apps/daemon/src/computer/rfb-server.ts`, `apps/daemon/src/computer/capture-helper.ts`, `apps/desktop/native/capture/`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/computer-rfb-server.test.ts`, `apps/daemon/test/computer-capture-helper.test.ts`, `apps/server/test/machine-computer-forward.test.ts` (a screen-only computer never takes the Coordinator desktop from a full desktop host) |
| 4 | Linux backends behind the same contract, and Cairn stops creating displays (the Xvfb desktop is deleted). X11: XShm capture plus XTest input on the session's real display. Wayland: `xdg-desktop-portal` ScreenCast plus PipeWire capture (approved once on the machine, token kept); input through the RemoteDesktop portal when offered, else the wlroots virtual pointer and keyboard protocols, else view-only as a named state. No display: named state (row 7). | Windows. Remote-desktop products for servers. | `apps/daemon/src/computer/host-desktop.ts`, `apps/daemon/src/computer/desktops.ts`, `apps/daemon/src/computer/x11-display.ts`, `apps/daemon/src/computer/real-display.ts`, `apps/desktop/native/capture/` | `apps/daemon/test/computer-real-display.test.ts` |
| 5 | Windows backend behind the same contract: DXGI Desktop Duplication of the interactive console session, `SendInput`. The runner runs in the user's session (the Cairn app), never as a service. UAC secure desktop, lock screen and elevated windows are named states. | Windows Server and session-0 headless; elevated-window input (`uiAccess`). | `apps/desktop/native/capture/`, `apps/daemon/src/computer/capture-helper.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/computer-capture-windows.test.ts` |
| 6 | Never interrupt the person at the machine, same rule on all three OSes: the screen opens on demand (not an always-on tile), take over is an explicit press, agent steps that need the real pointer or keyboard wait until the user is idle, background paths first (the agent-browser headless session, accessibility actions). | New settings (there are none). | `apps/daemon/src/computer/host-screen.ts`, `apps/daemon/src/computer/desktop-screen.ts`, `apps/daemon/src/computer/user-idle.ts`, `apps/web/src/board/computer-screen.tsx` | `apps/daemon/test/computer-user-idle-gate.test.ts` |
| 7 | Headless machines (Linux with no display, Windows session 0): the screen view says so in one centered line; browser calls route to another enrolled computer that reports `agentBrowser`, or say why not. Nothing is started to fake a screen. | Any virtual display product. | `apps/web/src/board/computer-screen.tsx`, `apps/web/src/board/machine-capabilities.ts`, `apps/server/src/services/machine-computer.ts` | `apps/web/e2e/machines-computer-screen-notice.spec.ts` |
| 8 | Sweep: every setting, env var, capability field, team secret, migration, doc, workflow step and test in the retirement list, plus retired-term gates so none returns. | Nothing new. | `scripts/product-surface-registry.json`, `scripts/doc-retired-terms/real-screen-own-browser.json`, `apps/server/drizzle/`, `docs/design/` | `scripts/doc-retired-terms-gate.test.mjs` |
| 9 | Live acceptance on the real runners (Mac mini, MacBook Air, Debian devbox, one Windows PC, one Linux desktop each for X11 and Wayland if available) through the real UI, evidence on the 8977 review page. | Any product code change (this row only walks and records). | `docs/design/real-screen-own-browser.md` | `apps/web/e2e/machines-computer-screen-notice.spec.ts` |

## User scenario

Where they meet it: the Computers panel (laptop icon), one card per machine, and the Coordinator conversation when a browser step needs them. Why it is there: to answer "is that computer working, what is it looking at, and can I step in". What they must already know: nothing. What it asks: on a Mac, Screen Recording and Accessibility for Cairn (System Settings opens at the right row through the existing guide); on GNOME or KDE Wayland, approve one system "share your screen" prompt at the machine, once; on Windows, nothing; for the browser, nothing (it installs itself once). No account, payment or key, and the CloakBrowser license key goes away. What Cairn stores: nothing new. The browser profile, cookies and passwords stay in their own Chrome; the screen is streamed live to the viewer and kept nowhere except the last frame shown in the card while the page is open. Where they get stuck: no extension, no permission, a locked or sleeping computer, a server with no screen. Each is a named state with the one step that fixes it (scenario table below).

## Recommendation in ten lines

1. Keep noVNC as the only web viewer, and the server gateway, control leases, `ReadOnlyViewGate` and `ComputerInputFence` unchanged.
2. The Cairn runner serves the real screen itself over RFB on every OS, so nobody installs, enables or passwords a VNC server. This is the one path for Mac, Linux X11, Linux Wayland and Windows.
3. One RFB server in the daemon (TypeScript, tested once), one small `cairn-capture` helper with an OS backend each: ScreenCaptureKit plus `CGEvent` (Mac), XShm plus XTest (X11), portal ScreenCast plus PipeWire (Wayland), DXGI plus `SendInput` (Windows).
4. Not macOS Screen Sharing, `x11vnc`, `wayvnc` or TightVNC as the product path: each needs the user to install or enable something and handle a password, and each is a different program per OS with different failures.
5. Not WebRTC now: it adds signaling and a TURN relay for no gain on the existing authenticated relay. The endpoint contract is a byte pipe, so a WebRTC encoder can replace RFB later without touching the rest.
6. Headless machines (the gcloud devbox) show "This computer has no display"; Cairn never creates a display, and attaches to one the user runs.
7. Browser: the built-in agent-browser on every enrolled computer, headless, one profile per thread; native apps through agent-desktop. Owned by `agent-browser-builtin.md`.
8. Retired: all VMs (already out of the code, docs follow), the Xvfb desktop, CloakBrowser and its license, `chrome-headless-shell`, the separate-profile Chrome launcher, the Browser MCP owner-Chrome path, `stealth`, `fill_secret`.
9. The person at the machine is never interrupted: on-demand view, explicit take over, idle-gated pointer and keyboard, background tabs and accessibility actions first.
10. Nine rows each with a red test; the costs, stated plainly: the browser installs itself once (about 200 MB), GNOME and KDE need one approval, and native capture code on three OSes is ours to maintain.

## Recon: what is true today

- `实测` Linux: `HostDesktops` is the only thing that creates `computer: true`; it starts Xvfb on `:90` to `:189` with openbox, picom, plank, hsetroot and `x11vnc` under a `cairn-desktop-*` unit, and launches Chromium or CloakBrowser in it (`apps/daemon/src/computer/host-desktop.ts:50-120`, `apps/daemon/src/machine-loop.ts:571-592`).
- `实测` macOS: `desktops` is `undefined` on darwin (`machine-loop.ts:571-581`), so a Mac reports no `computer` and has no screen provider. The Mac Linux VM is already gone in code: `apps/daemon/computer-image/` and `vm-desktop.ts` do not exist, migration `drop-legacy-vm-computer-kind-migration` exists, and `mac-vm-computer.md`, `mac-vm-computer-acceptance.md`, `vm-download-consent.md` already carry "Status: retired". Windows reports no computer either (`machine-loop.ts` builds `HostDesktops` only for linux).
- `实测` A Mac browser today is `agent-browser` driving Chrome with a Cairn-owned profile, or a downloaded `chrome-headless-shell`, "nobody can watch or take over" (`mac-host-browser.md`).
- `实测` Mac native apps: `agent-desktop` on the real display through `AgentDesktopHostScreen`, Accessibility required, Screen Recording optional (`host-screen.ts`, `own-mac-computer.md` D4). Probe, guide and refresh already exist (`apps/daemon/src/host-permissions.ts`, `apps/desktop/src/own-computer.ts`).
- `实测` The screen wire is already transport-agnostic: browser noVNC `RFB`, server WebSocket gateway, daemon `OutboundComputerScreens`, a Unix or `ip:port` socket (`computer-screen.tsx`, `screen-channel.ts`, `screen-provider.ts` `dialScreen`). noVNC 1.7.0 (`apps/web/package.json`) implements security types None, VNC, ARD, VeNCrypt and Tight (`core/rfb.js` at tag v1.7.0).
- `实测` Live probes 2026-12-01. Mac mini over ssh: macOS 27.2.1, user `ian` logged in at the console since Nov 23, one 1920x1080 display online, Chrome 158 running, `screensharingd` not running, `com.apple.screensharing` not disabled in launchd (the Settings toggle itself was not probed, `猜测`: off). SSH alias `tw-dev` (Debian 13): `DISPLAY` empty, `/tmp/.X11-unix` empty, `Xvfb` installed, no `x11vnc`, no Chromium or Chrome, no `wayvnc`: no screen and no browser today. Alias `gcp-tw` timed out; which of the two is the Runners-panel devbox is unconfirmed (`猜测`: `tw-dev`). The MacBook Air and any Windows PC were not probed.

## Prior art

| Source | How it exposes a real screen / a real browser | Trade-off for Cairn | Link |
|---|---|---|---|
| Amp runners `--desktop` | `实测` On macOS threads see and control the Mac's display; the runner asks for Screen Recording and Accessibility and restarts its helper after the grant; transport WebRTC, direct or TURN, relay fallback after 5 s. On Linux it starts its own virtual desktop. | The Mac permissions Cairn already guides, no VNC password, no admin step; confirms a runner-owned endpoint. The Linux half is the opposite of ian's instruction. | https://ampcode.com/docs/cli/runners |
| RustDesk macOS client | `实测` Own capture and input; the user grants Accessibility and Screen Recording, Input Monitoring "in some cases". Open-source cross-platform runner-owned capture. | Proof the runner-owned path is what remote-desktop products ship. | https://rustdesk.com/docs/en/client/mac/ |
| macOS Screen Sharing | `实测` An admin turns it on in System Settings, General, Sharing; "VNC viewers may control screen with password" needs a password the user types; otherwise access is by macOS account. | Real screen with no code, but the newcomer must find the toggle and choose a password or hand Cairn their account password; Cairn cannot enable it silently; Mac only. noVNC's ARD type asks for a macOS username and password in the browser. | https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac |
| `wayvnc` | `实测` VNC server for wlroots compositors only; "Gnome, KDE and Weston are not supported"; its DES mode exists for clients that cannot do "no authentication", such as macOS Screen Sharing. | Right for Sway and Hyprland, nothing for GNOME or KDE. | https://github.com/any1/wayvnc |
| `x11vnc` | `实测` already runs in this repo on Xvfb (`host-desktop.ts`); `推断` attaches to a real `:0` with the session's `XAUTHORITY`. | Works on X11 only, and a program the user must install. | `apps/daemon/src/computer/host-desktop.ts` |
| TightVNC, UltraVNC on Windows | `猜测` (not fetched) Windows has no built-in VNC server; these are installed services with a password; Windows RDP hosting is Pro and above and is not RFB. | An installer, a service, a password and a firewall rule per Windows user. | none fetched |
| `xcap` crate | `实测` Cross-platform screen capture library, v0.9.11 updated 2026-11-28; capture ✅ on X11, macOS, Windows; Wayland "not fully supported"; video recording "WIP". | Usable as a baseline or fallback backend; per-frame screenshots, not a stream. | https://crates.io/crates/xcap |
| `enigo` crate | `实测` Cross-platform input: macOS, Windows, Linux X11, Wayland and libei marked "(Experimental)". | Embeddable input backend; Wayland input is the weak spot on every library. | https://crates.io/crates/enigo |
| libvncserver | `实测` The embeddable C RFB server library; its `COPYING` is GPL v2. | Mature, but GPL in a shipped app needs a licence decision; spike S1 decides. | https://github.com/LibVNC/libvncserver |
| `xdg-desktop-portal` ScreenCast and RemoteDesktop | `实测` (from the 2026-11-24 research) `Start()` shows a picker; `persist_mode` returns a rotating `restore_token`; persistence varies by backend; `xdg-desktop-portal-hyprland` lacks RemoteDesktop input. | The only route to GNOME and KDE Wayland screens; consent once on the machine. | [`computer-card-display-2026-11-24.md`](../research/computer-card-display-2026-11-24.md) |
| DXGI Desktop Duplication, `SendInput` | `实测` (same research) Works on the interactive console session; fails in session 0, on UAC secure desktop and the lock screen; UIPI blocks input to elevated windows. | Windows runner must be the Cairn app in the user's session. | [`computer-card-display-2026-11-24.md`](../research/computer-card-display-2026-11-24.md) |
| Cursor self-hosted, Devin Outposts, Claude in Chrome / Cowork | `实测` (same research) Cursor needs a signed-in GUI session; Devin returns a clear error on a Linux machine with no display; Claude uses an extension in the user's own Chrome and acts in background windows, waiting if the user types. | The named "no screen" state, the locked-machine limit, and the model for the concurrency rules in (b). | [`computer-card-display-2026-11-24.md`](../research/computer-card-display-2026-11-24.md), [`browser-extension-2026-11-20.md`](../research/browser-extension-2026-11-20.md) |
| Chrome 136 remote-debugging change | `实测` `--remote-debugging-port` and `--remote-debugging-pipe` are ignored for the default data directory. | CDP into the user's own signed-in profile is closed; only an extension (or Chrome 144's per-connection consent port) reaches it. | https://developer.chrome.com/blog/remote-debugging-port |
| Rakazo | `实测` (from `agent-computer-cross-platform-2026-11-17.md`) own-computer mode plus a Linux VM sandbox. | The VM half is what ian ruled out; the own-computer half is kept. | [`agent-computer-cross-platform-2026-11-17.md`](../research/agent-computer-cross-platform-2026-11-17.md) |
| Cairn proposal (this page) | `推断` Keep noVNC, make the runner the RFB server on every OS. | One viewer, one wire, one lease model; new native code on three OSes. | this page |

What changed the decision: Amp and RustDesk prove the runner-owned path needs exactly the permissions Cairn holds; the Apple page and the noVNC security list show OS VNC puts a password or account burden on every user and differs per OS; Chrome 136 closes the CDP route to the real profile. No second independent proposal is attached: this is a plan for ian's decision, and the one real unknown (the capture helper's performance and the Wayland consent) is a spike inside rows 3 and 4.

## (a) Viewing and taking over the real screen: one path on every OS

noVNC is only the viewer. The question is what is on the other end of its socket. Three candidates, scored across all platforms:

| | A. Require the OS's VNC server | B. Cairn runner is the RFB server (pick) | C. WebRTC stream |
|---|---|---|---|
| Mac | Screen Sharing: user enables it (admin, System Settings), sets a VNC password or Cairn needs their account password | ScreenCaptureKit + `CGEvent` with the two permissions Cairn already guides | ScreenCaptureKit encoded to H.264, same permissions |
| Linux X11 | `x11vnc` installed by the user | XShm + XTest, no install, no consent dialog | Same capture, encoded |
| Linux Wayland | `wayvnc` for wlroots only; nothing for GNOME or KDE | Portal ScreenCast + PipeWire, one approval on the machine; input by RemoteDesktop portal or wlroots protocols | Same portal capture, encoded |
| Windows | TightVNC or UltraVNC installer, service, password, firewall rule | DXGI Desktop Duplication + `SendInput` in the Cairn app's session | Same capture, encoded |
| Headless | Nothing to attach to | Nothing to attach to; named state | Nothing |
| What the newcomer does | Installs or enables a server, picks a password, differently on each OS | Nothing beyond the OS permission prompts | Nothing |
| Programs and failure modes | Four different servers, four auth schemes | One RFB server, four capture backends | One WebRTC stack, four capture backends |
| Viewer | noVNC | noVNC, unchanged | New client replacing noVNC, new lease and view-only gate |
| Network | Existing relay | Existing authenticated relay, no NAT traversal | Signaling plus STUN and a TURN relay, which Cairn would host |
| Pixels | Server-chosen encodings | Tight-JPEG on dirty rectangles: fine on LAN and tailnet, heavier than H.264 on HiDPI over a slow link | H.264, best on slow links, hardware encode battery cost |
| Audio | None | None | Possible, not needed |
| Our maintenance | None, but support burden on every user | Capture and input code per OS (the cost of this option) | The same code plus encoders and TURN |

Does noVNC bring an advantage? Yes, but it is the viewer, not the server, so it does not decide between A and B. What keeping it buys: it is already shipped and tested in the web app (`computer-screen.tsx`, Playwright specs), it runs in any browser including a phone with no client install, it speaks through the existing authenticated WebSocket relay (no NAT, no TURN, no new infrastructure, `dialScreen` already takes a Unix path or `ip:port`), and the view-only gate, control leases and input fence already sit on that byte stream (`view-input.ts`, `screen-channel.ts`, `input-fence.ts`). What it costs: no audio, and Tight-JPEG uses more bandwidth than a video codec on a 4K or 5K display over a slow link. Mitigations: dirty rectangles only (0 bytes idle), downscale above 2560 px wide before encoding, quality step-down under backpressure (the channel already tracks buffered bytes, `COMPUTER_SCREEN_MAX_BUFFER_BYTES`). Because the endpoint contract is a byte pipe, replacing RFB with a WebRTC encoder later changes only the helper and the viewer, not leases, gate or gateway; that is the reason not to build WebRTC first.

Shape of B: the daemon owns RFB (`rfb-server.ts`: RFB 3.8, security None on a daemon-private socket with mode 0600 exactly like `view.sock` and `vnc.sock` today, Raw and Tight-JPEG, pointer and key, no clipboard); every viewer is still authorized by the server's gateway. A `cairn-capture` helper, one Rust codebase with a backend per OS, speaks a tiny stdio contract: frames and dirty rectangles out, input events in. RFB logic is written and tested once in TypeScript under vitest; the helper stays dumb, so a capture bug is never an RFB bug. On the Mac the helper ships inside Cairn.app so the TCC grant belongs to Cairn.app (`推断` from how `agent-desktop` is attributed, `own-mac-computer.md`) and excludes Cairn's own windows from capture, which also stops same-machine mirror recursion (`实测` filter API per the 2026-11-24 research). On Windows it runs in the Cairn app's interactive session. Spike S1 inside row 3, before the rest: embed libvncserver (licence decision, GPL v2) versus the minimal RFB server above; and `xcap` plus `enigo` as the portable fallback versus native APIs per OS. Exit criteria for the chosen stack: under 150 ms input-to-pixel on loopback, under 10% of one core while a 1080p window scrolls, 0 bytes per second on an idle screen. A hand-written piece needs a stated reason when a library meets those numbers.

Platform limits that stay named states rather than hidden failures: a Mac locked, asleep or at the login window; Windows session 0, UAC secure desktop, lock screen, and input into elevated windows; Linux Wayland needs the one-time approval and, where the compositor has no RemoteDesktop input, is view-only; Linux with no display has nothing to show.

## (b) The agent's browser while the user is at the machine

One path on every OS: the built-in agent-browser, headless, one session and profile per Cairn thread, installed by the runner itself (`agent-browser-builtin.md`). It opens no window, takes no focus and touches none of the user's Chrome tabs, profile or passwords. Native apps go through agent-desktop's accessibility actions.

| Situation | Rule | What the user sees |
|---|---|---|
| Agent opens a page | Headless session of its own; no window, no tab in the user's Chrome | Nothing |
| A site asks for a sign-in, password or one-time code | The Cairn refusal and login detection stay; the person signs in themselves through `request_takeover` on the real screen | A window they can see and a line in the conversation |
| Agent needs the real pointer or keyboard (a native app with no accessibility tree, a pixel click) | Waits until the machine's input has been idle 5 seconds (macOS `CGEventSourceSecondsSinceLastEventType`, Windows `GetLastInputInfo`, X11 idle counter), up to the step deadline; then runs, or ends "not run: you were using this computer" and the Coordinator tells the user | Their mouse never jumps while they hold it |
| Background accessibility actions (`agent-desktop` click, set value, menu) | Preferred over pixels; no idle wait | Nothing |
| Owner opens the screen view from another device | View-only, no input, no lock; `ReadOnlyViewGate` as today | Nothing on the machine (the OS may show its own capture indicator, `猜测`) |
| Owner presses Take over while a person sits at the machine | Explicit press (no hover grab), exclusive lease via `ComputerInputFence`, agent paused and blinded as in `computer-login-handoff.md`; the Cairn tray shows "being controlled" | The pointer moves because the owner drives; local input ends the lease on the next event |
| Computer locked, asleep or at a secure prompt | No capture, no pixel input; browser steps still work | Card: "This computer is locked or asleep" or "A Windows admin prompt is open: handle it at the PC" |

`fill_secret` is retired: a saved password must not pass through the agent, and a site that still asks for a password goes through `request_takeover`, which means "look at the real screen and type it".

## (c) A headless machine (gcloud devbox)

Its screen view shows no screen: one centered line, "This computer has no display", and nothing else (no web terminal exists in the app today, measured by searching `apps/web/src`, so no terminal button is shown until one is built); no black rectangle, no spinner, no fake desktop. Cairn creates no display. If the user runs a display themselves (`Xvfb` as their own service, xrdp, a VNC desktop), Cairn finds it through the session's `DISPLAY` or the `loginctl` session and attaches like any real screen, with no Cairn setting. Browser calls that need a screen route to another enrolled computer that reports `agentBrowser`; with none, the Coordinator says "no computer with a screen and a browser is connected". Text tools (`web_fetch`, agent-reach, shell, files) keep working. Measured: `tw-dev` today has no display, Chrome or `x11vnc`, so nothing a user relies on there is removed.

## Scenario table

| # | Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|---|
| 1 | Install Cairn on a Mac, open the Computers panel | The Mac's card; opening the screen asks for Screen Recording if missing, "Open System Settings" | Existing probe and guide; helper starts after the grant, no restart | One grant, seconds |
| 2 | Open the Mac mini's screen from the MacBook | The mini's real 1920x1080 desktop, Cairn windows excluded | RFB over the existing gateway, view-only by default | Under 1 s to first frame, about 0 bytes idle |
| 3 | Open the screen of the Mac you sit at | Your desktop with Cairn's window removed from the picture, no recursion | Exclusion filter | Same |
| 4 | Ask "open example.com" before the browser install finished | One line that the browser is being set up | Call returns "not ready"; no other browser opens | One to two minutes once |
| 5 | Extension installed, user reading, agent browses | A tab group appears; their tab stays in front | Background tabs, text snapshots | None |
| 6 | Agent must click a pixel while the user types | Nothing moves; after 5 s idle the click runs | Idle gate, deadline-bounded | Up to the step deadline |
| 7 | Computer locked at night | "This computer is locked or asleep" | Capture off; shell and files continue | None |
| 8 | Linux desktop, X11 | Real desktop | XShm and XTest on the session display | None |
| 9 | Linux desktop, GNOME or KDE Wayland, first open | Card: "Approve screen sharing on this computer" | Portal prompt shows on the machine; token kept | One approval at the machine |
| 10 | Same, later opens | Real desktop with no prompt | Saved token (`猜测`: persistence varies by backend; if it expires the first state repeats) | None |
| 11 | Wayland compositor with no RemoteDesktop input | Real desktop, view-only, card says why | Wlroots protocols if present, else view-only | None |
| 12 | Windows PC, signed in | Real desktop, no setup | DXGI and `SendInput` in the app's session | None |
| 13 | Windows UAC prompt open | "A Windows admin prompt is open: handle it at the PC" | Capture and input refused | None |
| 14 | Debian devbox, no display | "This computer has no display" | No display created | None |
| 15 | A job site that blocks automation | The agent says the site stopped it and hands the step back | No stealth engine | None |
| 16 | Owner takes over mid-step | Agent paused, screenshots blinded, owner drives, Give back resumes | Existing lease and fence | None |

## Edge cases

All proving tests are named now and written red-first in their rows; none exists at this docs-only commit, so every status is `later`.

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Browser call on an enrolled computer that is not the server's host | Runs in that computer's own built-in browser | `apps/server/test/machine-computer-forward.test.ts` | later: landed |
| Browser call before the install finished | "Not ready"; no other browser starts | `apps/daemon/test/agent-browser-driver.test.ts` | later: landed |
| Viewer connects with the view kind | Pointer and key bytes dropped by the gate | `apps/daemon/test/computer-view-input.test.ts` | later: row 3 |
| RFB client sends an oversized or malformed message | Connection closed, helper untouched | `apps/daemon/test/computer-rfb-server.test.ts` | later: row 3 |
| Mac screen opened without Screen Recording | "Screen Recording needed", Open System Settings; Cairn fires no OS dialog | `apps/daemon/test/computer-rfb-server.test.ts` | later: row 3 (the Screen Recording prompt and Open System Settings link land with the screen view in row 6) |
| Cairn's own window on the captured display | Absent from the stream | `apps/daemon/test/computer-rfb-server.test.ts` | later: row 3 |
| Daemon restarts while the owner holds control | Lease expires on its TTL, helper stopped, held keys released | `apps/daemon/test/computer-rfb-server.test.ts` | later: row 3 |
| Linux with no display | `computer` not reported, no-screen state, no Xvfb or `cairn-desktop-*` unit | `apps/daemon/test/computer-real-display.test.ts` | later: row 4 |
| User-run `Xvfb` on `:99` | Attached as a real display | `apps/daemon/test/computer-real-display.test.ts` | later: row 4 |
| Wayland portal approval pending or refused | "Approve screen sharing on this computer", then "Sharing was declined" | `apps/daemon/test/computer-real-display.test.ts` | later: row 4 |
| Windows in session 0, UAC desktop or lock screen | Named state, no blind clicks | `apps/daemon/test/computer-capture-windows.test.ts` | later: row 5 |
| Pixel step while the user typed 2 s ago | Waits; runs after 5 s idle; ends "not run" at the deadline | `apps/daemon/test/computer-user-idle-gate.test.ts` | later: landed |
| Hover over the screen view | No control lease; only an explicit Take over press takes it | `apps/web/e2e/machines-computer-card.spec.ts` | later: landed |
| Helper reports no permission or a locked screen before any picture | The refusal names its kind, so the viewer shows a translated line | `apps/daemon/test/computer-capture-helper.test.ts` | this change |
| A screen that cannot open | The RFB refusal carries the kind and the reason | `apps/daemon/test/computer-rfb-server.test.ts` | this change |
| Mac without Screen Recording, viewed on that Mac | One centered line and one Open System Settings button | `apps/web/e2e/machines-computer-screen-notice.spec.ts` | later: runs in CI web e2e |
| Locked or asleep computer, or a machine with no screen | One centered line naming it, no button, no spinner | `apps/web/e2e/machines-computer-screen-notice.spec.ts` | later: runs in CI web e2e |
| Reopening a screen that stopped | Last picture dimmed with the reason over it | `apps/web/e2e/machines-computer-screen-notice.spec.ts` | later: runs in CI web e2e |
| Old runner against new server | Reports no `agentBrowser`; the server never sends it a browser call | `apps/server/test/machine-computer-forward.test.ts` | later: landed |
| Retired term reappears in a doc or the registry | Gate red | `scripts/doc-retired-terms-gate.test.mjs` | later: row 8 |

## Retirement list

Nothing below remains after row 8; each item names the row that removes it.

| Kind | Item | Row |
|---|---|---|
| VM | Mac Linux VM, Apple `container` runtime resolver, guest image `ghcr.io/xiechimon/cairn-computer`, VM download consent: code already removed; delete `docs/design/mac-vm-computer.md`, `mac-vm-computer-acceptance.md`, `vm-download-consent.md` and their links, add retired terms | 8 |
| VM | `computerMachineName` (`cairn-orb-computer-*`) keeps its name on purpose: the string is a stored provider reference for existing computers and renaming it would orphan their screens; `apps/daemon/test/computer-orb-dispatch.test.ts` and `orb`-named fixtures are gone | 4, 8 |
| Linux desktop | Xvfb, openbox, picom, plank, hsetroot, `DESKTOP_SCRIPT`, `HOST_DESKTOP_PROGRAMS`, `cairn-desktop-*` units, `HostDesktops` creation and idle-stop, `OMARCHY_WALLPAPER`, `x11vnc` as a Cairn dependency, `apps/daemon/test/computer-host-desktop.test.ts` | 4 |
| Browsers | CloakBrowser, `cloak-browser.ts`, `.cairn/cloak-profile`, `cloakbrowser` dependency, `computer-cloak-browser.test.ts`, team secret `CLOAKBROWSER_LICENSE_KEY` (migration deletes the rows), the license card, `stealthBrowser` capability, the `stealth` tool parameter | 2, 8 |
| Browsers | Mac `mac-browser.ts`, `mac-browser-launcher.ts`, `mac-browser-ports.ts`, `chrome-headless-shell` pins and downloads, `apps/desktop/scripts/stage-agent-browser.mjs` and its `electron-builder.yml` entry, `computer-mac-browser.test.ts` | 2 |
| Browsers | Linux Chromium launcher and `.cairn/browser-profile`, `.cairn/browser-profiles/*`, `keyedBrowserProfile`, `browserProxyArgs`; the built-in agent-browser driver in `agent-browser.ts` stays | 2 |
| Browsers | `fill_secret`, `browserSecretFill` capability, the owner-Cloak relaunch swap in `computer-handoff.ts`, the browser meaning of `screenHandoff` | 2 |
| Settings | Settings, Apps, Browser MCP switch and the connector's `status: local` row (landed with `agent-browser-builtin.md`) | 1, 8 |
| Env | `CAIRN_AGENT_BROWSER`, `CAIRN_BROWSER_EXECUTABLE` (both have `scripts/product-surface-registry.json` rows), `CAIRN_PROXY_PAC_URL` if only the Chromium launcher read it, `CLOAKBROWSER_LICENSE_KEY` | 2, 8 |
| Docs | `docs/design/cloakbrowser-computer.md`, `docs/design/mac-host-browser.md` deleted; `computer-login-handoff.md` rewritten to the end state (old text replaced, not annotated); `own-mac-computer.md` and `computer-operation-layers.md` references updated; research files stay as dated records | 8 |
| Gates | `scripts/doc-retired-terms/real-screen-own-browser.json` with `Xvfb desktop`, `CloakBrowser`, `chrome-headless-shell`, `mac-browser`, `CAIRN_AGENT_BROWSER`, `CAIRN_BROWSER_EXECUTABLE`, `stealth: true`; baseline empty | 8 |

What stays: noVNC, `screen-channel.ts`, `screen-provider.ts`, `view-input.ts`, `input-fence.ts`, `desktop-screen.ts` and `desktop-accessibility.ts` (retargeted to the real display, behind the idle gate), `agent-desktop` and `host-screen.ts`, the built-in agent-browser, `web_fetch` and agent-reach.

## Autonomous decisions (undo in parentheses)

- The runner is the RFB server on every OS; no OS VNC server is ever required (undo: keep `x11vnc` on Linux, row 4 reverted).
- The RFB server lives in the daemon and the capture helper is dumb, so RFB is tested once (undo: move RFB into the helper).
- The screen view connects when the owner opens it, not as an always-on tile in the card list; the last frame still shows in the card (undo: restore the connect-on-mount effect). This is the 2026-11-24 research recommendation applied; it changes the card, so row 6 goes through `design-cairn` with a before and after for ian.
- Cairn creates no display on any platform (undo: row 4 reverted; Linux headless gets Xvfb back).
- Windows is in scope, interactive console session only; Windows Server and session-0 headless are out.
- The main display only until open question 3 is answered; idle threshold 5 seconds, not configurable (one constant).

## Owner decisions (ian, 2026-12-01)

1. Anti-bot sites (BOSS Zhipin and similar) are the user's own business: the product ships no CloakBrowser or stealth path. Cloak is retired fully (code, license key handling, settings, docs).
2. Superseded by ian's later decision (2026-12-01): "use agent-browser and agent-desktop everywhere". The built-in agent-browser and agent-desktop are the one browser and desktop path.
3. Main display only.
4. Go: build all nine rows to the end state.

## Owner decision (ian, 2026-12-03)

The owner approved the merged machine-screen-grid direction with "I agree" after asking for one small screen per computer with click-to-take-over, and asking whether headless Linux can automatically receive a desktop. The owner lines are translated because repository content is English. For the end state, `machine-screen-grid-2026-12-03.md` supersedes two narrower autonomous decisions above: panel-open low-quality thumbnails are intended, and headless Linux may get one explicitly named Cairn virtual desktop. Real-display machines still use only their real display, and Cairn still does not install a full desktop environment.

## Spike S1 result (2026-12-01)

Measured on an Apple Silicon Mac with Screen Recording granted; the host was loaded (load average 20 to 30), so CPU figures are pessimistic. Licences were read from the registries and the LICENSE files.

Choice, accepted by the owner side:

- RFB server: `rfb2` (MIT, 1.1.0) in the daemon, security None on a 0600 Unix socket, Raw and Tight-JPEG rects. libvncserver (GPL-2.0) is not adopted. `rustvncserver` (Apache-2.0) is the fallback.
- Helper: Rust `xcap` (Apache-2.0) for capture and `enigo` (MIT) for input, libjpeg-turbo for JPEG, 64 px tile diff sending dirty boxes. Pure-Rust JPEG missed the CPU target.
- Scrolling is capped at about 10 to 15 fps with quality step-down under backpressure.
- `xcap` builds its excluded-window list once per recorder, so the helper refreshes the filter periodically to keep late Cairn windows out.

| Exit criterion | Result |
|---|---|
| Input to pixel under 150 ms | p50 22 to 27 ms, p95 98 to 108 ms, max 164 ms (CGEvent to frame); p95 about 120 ms with the RFB and JPEG legs (inferred, not one chain) |
| Under 10% of one core scrolling 1080p | 6.7 to 8.2% at 10 fps, 11.6% at 15 fps, 17 to 27% at 30 fps (libjpeg-turbo); 26 to 37% at 30 fps with the pure-Rust encoder |
| 0 bytes/s idle | 0 B/s of dirty rects at 0.9% of a core with the menu bar excluded; the menu bar clock alone makes about 35 to 46 KB/s; bytes through the RFB socket not yet measured |

Not yet measured, owed before row 5 lands: noVNC in a real browser (on the Mac mini or in CI), Linux and Windows capture, bytes through the RFB socket when idle.

## Row state

| Row | State | Landed SHA |
|---|---|---|
| 1 | landed, deployed | 67bbcf764 |
| 2 | landed, deployed (cloakbrowser dependency removed in dcbd66b50) | 2d1085575 |
| 3 | landed, deployed (prod 30383db85 contains it); own-window exclusion, idle 0 B/s and the Screen Recording prompt are verified live in row 9 | 44d95b225 |
| 4 | landed 89e881b86, fixes 950a0e747 and 5e689cb03 (one `cairn-capture` helper on Linux X11 via XShm and Wayland via portal and PipeWire, input through XTest or wlroots else a named view-only state; Xvfb, x11vnc and the per-scope desktops are deleted; no display means no computer) | real-machine capture and input on Linux not yet exercised; display handshake and missing-library reasons in a follow-up |
| 5 | landed 89e881b86, fixes 950a0e747 and 5e689cb03 (same helper on Windows: DXGI Desktop Duplication and SendInput in the user's session, no interactive session means no computer; noVNC against the helper in a real browser is measured in CI before this row is called done) | real-machine capture and input on Windows not yet exercised |
| 6 | landed: daemon idle gate (f07175618, 129eb0951); screen view shows the refusal reason centered over a dimmed last frame with at most one button (Open System Settings, only on the Mac that is being viewed) for no permission, locked and no display; view-only and agent-waiting-for-idle have no signal to the web yet and show nothing | this row |
| 7 | landed with row 6: "This computer has no display" centered, no button (no web terminal exists) | this row |
| 8 | landed: the VM, CloakBrowser and Mac browser design docs are deleted, privacy and site text name the real profile folder, the dead `chrome-headless-shell` channel id is gone, and a retired-term gate keeps the deleted docs out | landed with this row |
| 9 | not started | |
