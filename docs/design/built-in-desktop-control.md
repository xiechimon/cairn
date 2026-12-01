# Built-in desktop control on every runner — plan, 2026-12-01

Owner decision 2026-12-01: desktop control is not optional, it is the product. Every Cairn runner on macOS, Windows and Linux carries one pinned, checksum-verified desktop driver, installed and managed by Cairn itself. Evidence for the driver choice: [`docs/research/desktop-driver-head-to-head-2026-12-01.md`](../research/desktop-driver-head-to-head-2026-12-01.md) (agent-desktop 1.4.0 won; the coordinator confirmed it as the single driver).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A pinned manifest of agent-desktop 1.4.0 for the six supported platform and arch pairs, and a managed installer that downloads the release archive, verifies its sha256, checks the file list, runs `--version` and installs under `<runner home>/tools/agent-desktop` | A new driver, npm install, any update channel, a bring-your-own binary path | `apps/daemon/src/backend/agent-desktop-managed.ts` | `apps/daemon/test/agent-desktop-managed.test.ts` |
| 2 | The runner installs the driver in the background at boot and every call waits for the install; the screen is offered on every platform with no switch; Linux without a display and unsupported targets get no screen | Making the install visible in Settings | `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/computer/host-screen.ts`, `apps/daemon/src/host-permissions.ts` | `apps/daemon/test/own-computer-daemon.test.ts` |
| 3 | Headless by default; `--headed` only after a typed refusal (key chord in the background, double-click physical policy denial) and only when the call carries allowForeground true after the user agreed; otherwise nothing is sent and the result tells the agent to ask the user | Escalating on any other error, forcing `--headed` where headless works | `apps/daemon/src/computer/host-screen.ts` | `apps/daemon/test/computer-host-screen.test.ts` |
| 4 | The Mac app stops bundling and staging the driver and resolves the managed binary for the permission guide and permission read; the build, release workflow and smoke script drop the stage step | Windows and Linux permission UI | `apps/desktop/src/main.ts`, `apps/desktop/src/runner.ts`, `apps/desktop/src/own-computer.ts`, `apps/desktop/electron-builder.yml`, `apps/desktop/package.json`, `.github/workflows/desktop-release.yml`, `scripts/desktop-smoke.sh` | `apps/desktop/scripts/local-runner-serving.test.ts` |
| 5 | Host shell confinement denies the managed install directory to agent shells | Confinement on Windows and Linux | `apps/daemon/src/backend/host-shell-confinement.ts` | `apps/daemon/test/host-shell-confinement.test.ts` |
| 6 | The runner reports `ownComputer` on a Mac, a Windows machine and a Linux machine with a display, with no environment switch | Server-side target selection, which already reads only the capability | `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/machine-boot.test.ts` |

## User scenario

Someone installs Cairn on a Mac, a Windows PC or a Linux desktop. They never see a driver, a switch or a download page. When the runner starts it fetches one pinned archive from the driver's public release page in the background, checks its sha256 against the value Cairn ships, and keeps it in the runner's own tools folder. The first time they ask the agent to use an app, the call waits for that install (about a second on a normal connection) and then runs. On a Mac the Settings panel still walks them to the Accessibility and Screen Recording grants. By default the agent reads and acts on apps in the background without moving the pointer or taking focus. When an app refuses background input (a key shortcut, a double-click), the call stops with nothing sent and the agent asks before it takes the real pointer and keyboard for that one action. If the machine is offline at first start, the agent's call reports that the driver is not installed yet and to try again in a minute, and the next start retries. A Linux server with no display never offers the screen, and a Linux build without glibc reports no screen rather than failing mid-task.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Archive bytes do not match the pinned sha256 | Nothing is installed; the agent reports the driver is not installed yet | `apps/daemon/test/agent-desktop-managed.test.ts` | this change |
| Archive holds a file the manifest does not list | Nothing is installed | `apps/daemon/test/agent-desktop-managed.test.ts` | this change |
| Second launch with a good install | No download | `apps/daemon/test/agent-desktop-managed.test.ts` | this change |
| Call arrives while the install is still running | The call waits for the install and then runs | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Install outlasts the call deadline | The call is refused with delivery not_delivered and a plain retry message | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Key chord refused in the background | Nothing sent without allowForeground; with it, one `--headed` retry and the result says the app was brought to the front | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Double-click refused by headless policy | Nothing sent without allowForeground; with it, one `--headed` retry and the result says the app was brought to the front | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Menu item the window search cannot see (macOS menu bar) | The menu path is found on the menu bar surface and clicked | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Any other failure (click, type, set value, scroll) | The typed error, never `--headed` | `apps/daemon/test/computer-host-screen.test.ts` | this change |
| Linux without DISPLAY or WAYLAND_DISPLAY | No screen offered | `apps/daemon/test/own-computer-daemon.test.ts` | this change |
| Windows, macOS and Linux with a display on both arches | A screen is offered | `apps/daemon/test/own-computer-daemon.test.ts` | this change |
| Unsupported arch or musl Linux | No screen offered | `apps/daemon/test/own-computer-daemon.test.ts` | this change |
| Permission probe before the install finishes | No permission report | `apps/daemon/test/own-computer-daemon.test.ts` | this change |
| Mac, Windows and Linux runner reports capability with no switch set | `ownComputer` present | `apps/daemon/test/machine-boot.test.ts` | this change |
| Agent shell tries to read or run the installed driver | Denied by the host shell sandbox | `apps/daemon/test/host-shell-confinement.test.ts` | this change |
| Permission guide or read in the Mac app before the install | Nothing opens, the panel shows no grant state | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
