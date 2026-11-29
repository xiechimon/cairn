# One runner per computer — plan, 2026-11-29

## User scenario

A person already runs Cairn's CLI runner on a Mac (`~/.cairn`, launchd
`com.xiechimon.cairn-daemon`) and the Runners page shows that computer Online with
tasks being claimed. They install the Cairn desktop app and open it.

Today the app's bundled runner enrolls the same machine row again: the server
rotates the row's token and shuts the running runner down. The CLI runner gets
401 on its next call and sits at "Waiting for machine.json to change"; that
computer's tasks stop being claimed until someone repairs `machine.json` by hand.

After this change the app asks first: another runner home on this computer holds
a machine row that is Online on this server, so the app does not enroll and does
not start a runner. The tray says the local runner is served by the runner this
computer already has, the existing runner keeps its token and stays Online, and
tasks keep flowing. The app re-checks while it is open and starts its bundled
runner only when that row goes offline (for example after the user quits the CLI
runner). The user needs no accounts, keys or storage beyond what the app and the
CLI already use; nothing new is written outside the existing runner home.

## Scope

1. Before starting its bundled runner, the desktop app probes every runner home on
   this computer (`~/.cairn`, the app's `runner`/`runner-home` directories, and the
   active runner home) for a `machine.json` whose token the origin still accepts and
   whose machine row is Online. If one is found the app neither enrolls
   nor spawns a runner; it reports `served` in the tray and logs one line. It
   re-probes every 30 s and starts its bundled runner once no row is Online.
2. When the app's own runner home holds a `machine.json` that the origin still
   accepts and its row is not Online, the app reuses that token instead of enrolling
   again (both token and session auth). App relaunch and app update therefore never
   rotate a token. A valid row that is Online is the served case from scope row 1,
   so reuse never opens a second stream on a token another process is already using.
3. Both server enrollment entry points (`POST /api/machine/enroll` and
   `POST /api/machine/enroll/confirm`) refuse to rotate a machine row while a runner
   for that row has a live stream: HTTP 409 `{ error, code: "runner-already-serving" }`.
   The live runner keeps its token, its stream and its Online row. This covers
   re-pair, API-key re-enrolment and any client that skips the local probe.
4. The app treats that 409 as `served` (attach) instead of a startup error.
5. The CLI runner, when its stored token is rejected and another runner home on this
   computer is Online on the same server, names that runner home in its waiting line
   and says to stop it first, instead of only "Waiting for machine.json to change".
6. The CLI enrollment retry line, on a `runner-already-serving` refusal, says the
   computer is already served and how to stop that runner.
7. Unchanged: scheduled token rotation of a connected runner, owner revoke, the
   Electron single-instance lock that makes a second app launch focus the first, and
   runners for a different server (their tokens are rejected here, so no attach).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A runner home on this computer is Online for this origin (the reported bug: app launched while the CLI daemon serves) | App does not enroll or spawn; tray shows the local runner as served by this computer's runner; the existing runner keeps its token and row | `packages/shared/test/runner-serving.test.ts` | this change |
| That row is offline, or its token belongs to another server (401), or nothing is readable | App starts its bundled runner exactly as today | `packages/shared/test/runner-serving.test.ts` | this change |
| Stored `machine.json` for this origin is still accepted and its row is offline | App reuses the token; no enroll call; no token rotation | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Stored token is accepted but its row is Online (another process already streams it, in a home the probe cannot read) | App treats the row as served and opens no second stream | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Stored token rejected and no other runner serves | App enrolls as today | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Enrollment answers 409 `runner-already-serving` (race: the serving runner connected after the probe) | App attaches (`served`) instead of failing; tray offers no toggle until the row is offline | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Enrollment answers 409 for another reason (already authorized) | Startup error as today, not attach | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Owner confirm for a row with a live runner (re-pair from the browser) | 409 with the code; the live runner's token and stream stay valid | `apps/server/test/machine-runner-serving.test.ts` | this change |
| API-key enroll for a row with a live runner | 409 with the code; the live runner's token and stream stay valid | `apps/server/test/machine-runner-serving.test.ts` | this change |
| Enroll for a row with no live stream, or after the stream dropped (offline grace) | Token rotation proceeds as today | `apps/server/test/machine-runner-serving.test.ts` | this change |
| CLI runner's token rejected while another home is Online for this server | One extra line names the serving home; the runner still waits and never fights for the row | `apps/daemon/test/machine-boot.test.ts` | this change |
| Tray state `served` | Local-runner tile says this computer's Cairn runner is already serving it and is not togglable; native menu switch is off with that detail | `apps/web/test/tray-native.test.ts` | this change |
| App update / relaunch (runner stopped with the app, no live stream) | Same token reused; no rotation; runner comes back Online | `apps/desktop/scripts/local-runner-serving.test.ts` | this change |
| Two app instances | Second instance exits and focuses the first (Electron single-instance lock, unchanged) | `apps/desktop/scripts/local-runner-serving.test.ts` | later: unchanged behaviour, no new test |

## Files

In: `packages/shared/src/node/runner-serving.ts` (the probe),
`packages/shared/src/records/machine.ts` (the refusal text and code),
`packages/shared/src/desktop-shell.ts` (the `served` state),
`apps/desktop/src/runner.ts` and `apps/desktop/src/main.ts` (attach, reuse, re-check),
`apps/desktop/src/tray-menu.ts`, `apps/web/src/tray/*` (the served copy),
`apps/server/src/services/machines.ts` (the refusal in both enrollment paths),
`apps/daemon/src/cli.ts` and `apps/daemon/src/machine-loop.ts` (the 401 diagnosis),
plus the proving tests named in the table.

Out (do not change): the `machine.json` format, enrollment request fields, the
token-rotation schedule, revoke and delete, the database schema, the tray layout
and its other items, and `/api/machine/me`'s record fields.

## Out of scope

- Two runners for two different Cairn servers on one computer: they hold different
  machine rows and cannot displace each other; not merged into one process here.
- Two processes connecting with the same token: the newer stream intentionally
  replaces the older one (reconnect semantics), and this change does not alter it.
- Automatic re-enrolment of a CLI runner whose token a previous app run already
  rotated while nothing was connected; the owner re-enrols as today.
- Retiring duplicate machine rows that share a host key during presence reporting.

