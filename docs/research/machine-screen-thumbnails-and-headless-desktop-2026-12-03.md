# Machine screen thumbnails and headless Linux desktops — 2026-12-03

Evidence labels: `measured` means read first-hand in this pass from the linked source or local checkout; `inferred` means derived from measured rows; `guess` is unverified. This note reuses the owner-approved real-screen baseline in `docs/design/real-screen-own-browser.md` and benchmarks OpenBot as required by `AGENTS.md`.

## Question

Two related product choices came up after the first machine-screen prototype:

1. Should a Linux runner with no graphical session get a Cairn-created desktop instead of a permanent "no display" state?
2. Should the machines panel show a small screen for every computer, with click-through to watch or take over?

## Prior art

| Source | What it does | Trade-offs | Evidence |
|---|---|---|---|
| OpenBot self-hosted server / container | Starts Xvfb displays itself, names one `OPENBOT_AGENT_DISPLAY`, runs Openbox there, draws a branded root window, points the computer-use driver, Sunshine and every agent process at that display. Its Linux remote desktop needs X11; on a server it explicitly supports Xvfb. | This proves a managed virtual display is a normal product path for an agent server. It is not a full GNOME/KDE install and it does not pretend to be a physical monitor. It does carry lifecycle details: stop ordering, Xauthority locks, a window manager, a non-error-looking root and resource limits. | `measured`: `/tmp/openbot-src/docs/architecture/computer-use.md` "Agent display on a server"; `/tmp/openbot-src/docs/TROUBLESHOOTING.md`; `/tmp/openbot-src/scripts/hosting/openbot-container`; `/tmp/openbot-src/scripts/hosting/openbot-desktop` |
| Daytona | Each Linux sandbox can start a graphical desktop. `computer_use.start()` starts Xvfb, a window manager, x11vnc and D-Bus when available; the browser desktop tab is where a person watches or takes over an agent. Desktop interactions report desktop-not-ready until startup finishes. | Strong fit for ephemeral sandboxes. It is explicit and lifecycle-managed (`start`, `status`, `stop`, `restart`), not silent host mutation. The sandbox boundary differs from Cairn's long-lived runner host. | `measured`: https://www.daytona.com/docs/vnc-access |
| GNOME Remote Desktop | Has a headless single-user mode and a GDM-integrated multi-user remote-login mode. The single-user mode still expects an independently set up headless graphical user session; the multi-user path depends on GDM, RDP, credentials and system services. | Real Linux desktop infrastructure can do this, but it is distribution- and session-specific and too invasive for Cairn to install silently on an arbitrary runner. | `measured`: https://github.com/GNOME/gnome-remote-desktop/blob/main/docs/configuration.md |
| Apache Guacamole | The home screen lists all connections and shows thumbnails for recently used or active connections. Active connection thumbnails update in real time. Clicking a connection opens it; multiple active connections can be tiled, with keyboard focus explicitly assigned. | Thumbnails are proven for glanceability, but Guacamole scopes live thumbnails to recent/active connections rather than every known host. That bounds cost and avoids pretending offline hosts are live. | `measured`: https://guacamole.apache.org/doc/gug/using-guacamole.html |
| MeshCentral | Multi-device view uses low-quality thumbnails by default (25% scaling, 20% quality). The device title bar opens full remote control; users can raise thumbnail quality in settings. | Multi-machine live thumbnails are useful enough that the product built a multi-view, but the default low quality is an explicit bandwidth/CPU admission. | `measured`: https://github.com/Ylianst/MeshCentral/issues/464 |
| Cairn's existing real-screen decision | The current plan says the screen view opens on demand rather than as an always-on tile, and Cairn creates no display; user-run Xvfb/xrdp/VNC displays may be attached as real displays. | This was a coherent privacy/host-mutation boundary, but it leaves server-class runners with no visible workspace even though a managed agent display is a proven pattern. The owner's new desired state is new information and justifies reopening the decision. | `measured`: `docs/design/real-screen-own-browser.md` rows 4, 6 and 7, decisions around lines 190-192 |

## Local facts

- `measured`: the current Linux dev runner has `Xvfb` installed at `/usr/bin/Xvfb`, but no `openbox`, `xsetroot`, `hsetroot` or `x11vnc` on `PATH`.
- `measured`: the same runner currently has no X11 sockets, no Wayland sockets, no display-server process and only remote tty loginctl sessions.
- `inferred`: Cairn cannot assume Xvfb or a window manager exists on every user runner, and installing OS packages silently would be host mutation. A production design needs a bundled/downloaded pinned helper, a dependency check with a named state, or an explicit install/repair flow.

## Pattern that fits Cairn

`inferred`: treat a headless Linux screen as a **Cairn-managed virtual desktop**, not as the machine's physical screen and not as a full desktop-environment installation. The closest fit is OpenBot's agent display plus Daytona's explicit lifecycle:

- create it lazily when a user opens the screen or a GUI task needs it;
- label it as a virtual/agent desktop rather than pretending it is a physical monitor;
- keep it lightweight (display server plus minimal window manager, not GNOME/KDE);
- keep a named unavailable state when dependencies or platform support are missing;
- keep browser automation headless by default because it does not need the virtual display.

`inferred`: thumbnails are a good machine-panel direction, but live video for every machine should not be unconditional. The fitting model is:

- small thumbnails in each row for machines that can show a screen;
- low-resolution/low-frame-rate streaming only while the machines panel is open;
- stop those streams when the panel closes;
- use state tiles (offline, no permission, locked, no display/virtual desktop not started) rather than black rectangles;
- first click opens a watch view; taking control stays an explicit press because input has side effects.

## Recommendation

Reopen the two 2026-12-01 real-screen decisions:

1. Replace "never create a display" with "never silently install a host desktop; a headless Linux runner may create a labeled, Cairn-managed virtual desktop through an explicit lifecycle".
2. Replace "no always-on tile" with "no background streaming while the panel is closed; while the machines panel is open, screen-capable rows may show live low-cost thumbnails".

Implementation areas if approved: `apps/daemon/src/computer/real-display.ts` / display detection, a new managed virtual-display lifecycle beside it, machine capabilities in `packages/shared/src/records/machine-capabilities.ts`, machine row models in `apps/web/src/api/mappers.ts`, machine rows in `apps/web/src/resources/machine-row.tsx` and `apps/web/src/board/machines-panel.tsx`, and the existing screen view in `apps/web/src/board/computer-screen.tsx` / `computer-screen-dialog.tsx`.
