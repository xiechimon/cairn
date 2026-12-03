# Runner as a persistent OS service — plan, 2026-12-03

Tracking: #5427. Prior art: [research](../research/runner-persistent-service-2026-12-03.md).

Owner decision (2026-12-03): the first `cairn start` installs the Runner as a persistent OS service, so a Runner comes back by itself after a reboot, a logout or a crash. The web cannot start an offline Runner (there is no channel to a machine that is off), so the fix is that Runners stop staying offline.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Linux: `cairn start` / `restart` write and enable a systemd user unit per `CAIRN_HOME`, enable linger, snapshot the environment; `stop` / `logout` disable and delete it; `status` names the service; the transient `systemd-run` start is deleted | macOS, the desktop app's own Runner, `--foreground` | `apps/daemon/src/runner-service.ts`, `apps/daemon/src/supervisor.ts`, `apps/daemon/src/cli.ts` | `apps/daemon/test/runner-service.test.ts` |
| 2 | Docs: getting started, README links and site guides describe the automatic service; the hand-written unit instructions are retired | daemon and web code | `docs/getting-started.md`, `site/src/content/docs/docs/runner.mdx`, `scripts/doc-retired-terms/runner-transient-unit.json` | `scripts/doc-retired-terms-gate.test.mjs` |
| 3 | macOS: the same verbs install, start, stop and remove a per-user LaunchAgent (`app.cairn.runner[.<hash>]`) for a CLI Runner | the desktop app's `app.cairn.host` / `app.cairn.updater` agents | `apps/daemon/src/runner-service.ts` | `apps/daemon/test/runner-service-launchd.test.ts` |
| 4 | Web: the offline notice for a remote Runner stops presenting `cairn start` as the normal remedy (after the composer notice card lane lands) | the notice card component itself | `apps/web/src/board/setup-prompt.tsx` | `apps/web/src/board/setup-prompt.test.tsx` |

## User scenario

A newcomer installs the Runner on a Linux box with `install-runner.sh`, runs `cairn start --server https://cairn.example`, approves it in the browser, and closes the SSH session. Today the Runner dies with the session or at the next reboot and the board shows it offline with "run `cairn start`". After this change the first `cairn start` prints `Started as systemd user service cairn-daemon.service (pid 1234); it comes back by itself after a reboot, logout or crash.`; nothing more is needed. No account, key or `sudo` is required; state stays in `~/.cairn` and the unit in `~/.config/systemd/user/`. If the box has no systemd user manager (a container, WSL without systemd) the Runner still starts in the background and the CLI says it will not come back after a reboot and to use `cairn start --foreground` under a process manager.

## Design

**Unit.** `$XDG_CONFIG_HOME/systemd/user/cairn-daemon.service` (the user manager's config home, normally `~/.config`) for the default `~/.cairn`, `cairn-daemon-<sha256(home)[:8]>.service` for any other `CAIRN_HOME`, so several homes coexist. First line `# Managed by cairn start; cairn stop removes it.` marks it as ours. `ExecStart=<node> <base cli.mjs> supervise start --foreground [--server …] [--name …] [--team …] [--workspaces-dir …]`; `Environment=CAIRN_HOME=<home>`; output appended to `daemon.log`; `Restart=on-failure`, `RestartSec=5`; `WantedBy=default.target`. No `network-online.target` ordering: the user manager has no such target and the Runner retries its server. The node path and base CLI path come from the invoking process. Self-update never moves either: new versions live in `CAIRN_HOME/versions/` and the base CLI's bootstrap launches them, so the unit survives self-updates unchanged. If node moves (nvm), the next `cairn start` rewrites the unit.

**Environment.** `--api-key` no longer goes into process arguments (visible in `ps`). `cairn start` writes `runner-service-env.json` (0600) in `CAIRN_HOME` with `PATH`, `LANG`/`LC_*`, `CAIRN_*` except internal markers and secret-named variables, proxy variables, `NODE_EXTRA_CA_CERTS`/`SSL_CERT_*`, and `CAIRN_API_KEY` from `--api-key` until enrollment succeeds. `stop` deletes the file. `cairn supervise` applies it before login-shell discovery, which then overrides it with fresh shell values.

**Linger.** When `loginctl show-user` reports `Linger=no`, `cairn start` runs `loginctl enable-linger $USER` (polkit allows it for the user's own account on common distros). If refused, the service still runs and starts at login; the CLI prints the `sudo loginctl enable-linger <user>` command for boot-before-login.

**Verbs.**
- `start`: write the unit if missing or different (`daemon-reload` after a write), `enable --now`, report the main pid. Repeated `start` is idempotent: an active service prints `Already running as …`. A Runner left running by an older `cairn start` (transient unit or detached process) is not interrupted: the unit is enabled for the next boot and the CLI says `cairn restart` moves it under the service now.
- `restart`: stop any older non-service Runner, write the unit, `enable` + `restart`.
- `stop` and `logout`: `disable --now`, delete our unit file and `daemon-reload`, then stop any older non-service Runner. The Runner stays off across reboots until `cairn start`. This is also the uninstall step (then delete `~/.cairn-runner` and `~/.local/bin/cairn`). There is no separate `uninstall` verb (research: one way to turn the Runner off).
- `status`: adds `Service: <unit> (starts after reboot)`, `Service: <unit> failed — see cairn logs`, or `Service: none — this Runner will not come back after a reboot; run cairn start`.
- `--foreground`: unchanged, for pm2 and containers.

**Migration.** A hand-written `cairn-daemon.service` without the marker is never rewritten or deleted: `start` / `restart` / `stop` drive it with `systemctl --user` and say it is the user's own file. A running transient `cairn-daemon-<random>.service` is an older non-service Runner (above).

**Session bus.** SSH sessions without `pam_systemd` lack `XDG_RUNTIME_DIR`, so `systemctl --user` cannot reach a running manager (observed on the dev host). When it is unset and `/run/user/<uid>` exists, the service commands set it.

**macOS (slice 3).** `~/Library/LaunchAgents/app.cairn.runner[.<hash>].plist` with `RunAtLoad`, `KeepAlive` `{ SuccessfulExit: false }`, the same program arguments and `CAIRN_HOME`; `launchctl bootstrap gui/<uid>` / `bootout` / `kickstart -k`; `stop` boots out and deletes the plist.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| First `cairn start` on systemd Linux | unit written and enabled, `Started as systemd user service … (pid N); it comes back by itself after a reboot, logout or crash.` | `apps/daemon/test/runner-service.test.ts` | this change |
| `cairn start` again while the service runs | `Already running as systemd user service … (pid N).`; unit untouched, no restart | `apps/daemon/test/runner-service.test.ts` | this change |
| Options changed (`--server`) on `start` while running | unit rewritten, `daemon-reload`, `Run cairn restart to apply the new options.` | `apps/daemon/test/runner-service.test.ts` | this change |
| Supervisor killed (`kill -9`) or crashes | systemd restarts it after 5 s (`Restart=on-failure`) | `apps/daemon/test/runner-service.test.ts` | this change |
| `cairn stop` | `disable --now`, unit deleted, `Stopped. It stays off, also after a reboot, until you run cairn start.` | `apps/daemon/test/runner-service.test.ts` | this change |
| `cairn logout` | same stop as above before forgetting the machine, so a reboot does not start an unenrolled Runner | `apps/daemon/test/runner-service.test.ts` | this change |
| No `systemctl` / no user bus (container, WSL without systemd) | detached process as before plus `not a service, so it will not come back after a reboot or logout (<reason>)` and the `--foreground` hint | `apps/daemon/test/runner-service.test.ts` | this change |
| `XDG_RUNTIME_DIR` missing in an SSH session | service commands use `/run/user/<uid>` and succeed | `apps/daemon/test/runner-service.test.ts` | this change |
| Linger refused by polkit | service installed; `starts when you log in; to start it at boot run: sudo loginctl enable-linger <user>` | `apps/daemon/test/runner-service.test.ts` | this change |
| `enable --now` fails (node moved, unit error) | `Could not start systemd user service …: <stderr>. See journalctl --user -u … and cairn logs.`, exit 1 | `apps/daemon/test/runner-service.test.ts` | this change |
| Older non-service Runner running on `start` | not interrupted; unit enabled for next boot; `cairn restart moves it under the service now` | `apps/daemon/test/runner-service.test.ts` | this change |
| Hand-written `cairn-daemon.service` exists | never rewritten or deleted; driven with `systemctl --user`; CLI names it as the user's own file | `apps/daemon/test/runner-service.test.ts` | this change |
| Two `CAIRN_HOME`s on one user | distinct unit names; `stop` in one leaves the other running | `apps/daemon/test/runner-service.test.ts` | this change |
| `start --api-key` while the service runs | `Run cairn restart to apply the new options.` instead of silently keeping the old key | `apps/daemon/test/runner-service.test.ts` | this change |
| `stop` while the user manager is unreachable | our unit file and its `default.target.wants` link are deleted so the next boot does not start it; a hand-written unit is left and the CLI warns it may start again | `apps/daemon/test/runner-service.test.ts` | this change |
| Unit file is a symlink (dotfile manager) | treated as the user's own file: never written through or deleted | `apps/daemon/test/runner-service.test.ts` | this change |
| `CAIRN_HOME` or arguments with spaces, quotes, `%`, `$`, line breaks | escaped per systemd rules (`systemd-analyze verify` clean); line breaks refused | `apps/daemon/test/runner-service.test.ts` | this change |
| `restart` / `stop` while a step is running | `systemctl` waits up to 150 s for the Runner to stop instead of reporting a false failure after 15 s | `apps/daemon/test/runner-service.test.ts` | this change |
| `--api-key` given | key lands in `runner-service-env.json` (0600), never in the unit or `ps`; dropped from the file once `machine.json` exists; the file is deleted on `stop` / `logout`; other secret-named variables (`*TOKEN*`, `*PASSWORD*`, `*SECRET*`, `*KEY*`) are never snapshotted | `apps/daemon/test/runner-service.test.ts` | this change |
| Docs still teach the hand-written unit or transient unit | retired-term check fails | `scripts/doc-retired-terms-gate.test.mjs` | later: slice 2 |
| CLI Runner on macOS | LaunchAgent installed, `KeepAlive` on failure, `stop` boots out and deletes it | `apps/daemon/test/runner-service-launchd.test.ts` | later: slice 3 |
| Remote Runner offline notice | copy points at the machine being off/asleep, not at typing `cairn start` | `apps/web/src/board/setup-prompt.test.tsx` | later: slice 4 |
