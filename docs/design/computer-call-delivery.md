# Deliver every live computer call at least once, run it at most once — plan, 2026-12-04

Bug fix under the feature freeze (`docs/design/self-use-convergence.md`, acceptance scenario 5: Cairn operates the owner's computer). External research skipped: this is a pure bug fix inside Cairn's own server–runner protocol, and the repair reuses that protocol's existing pieces (the `computer` stream event, the frames endpoint, the reconnect grace).

Before this change the server pushed a computer call to the runner's event stream exactly once. Nothing confirmed receipt and nothing pushed it again, so a push written into a dead or re-establishing stream was lost: on 2026-12-04 a `user_computer_shell` pushed at 08:55:56 UTC, after a 08:52:19 server restart, never started on the owner's Mac (`startedAt` null, `lastSeq` 0) and the Coordinator only learned at the deadline that there was "no result".

Mechanism chosen: **acknowledge, then re-push**. A runner that reports `computerCallAck` acknowledges each call before it runs it, by posting frame 1 (a heartbeat) to the existing frames endpoint; that post is a compare-and-set on a row that is still live, so a call the server already interrupted, superseded, cancelled or settled is answered 409 or `cancelled` and never runs. Until the server sees that acknowledgement (`startedAt` set), it pushes the call again whenever the runner's stream connects and every 10 s while it is connected, and holds a call for a runner that is inside its 45 s reconnect grace. The runner drops a repeated call id, and it reconnects an event stream that has carried nothing (not even the server's 10 s ping) for 30 s, because a half-open stream looks connected to both sides and would swallow every re-push too. Pull-on-reconnect was rejected: it needs a new endpoint, it only recovers when the stream reconnects (not a push lost on a stream that stays up), and without an acknowledgement neither side could tell "received and still preparing" from "lost", so a runner restarted mid-call could run it a second time.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Runner: acknowledge a call with frame 1 before running it; run only on `ok`; on `cancelled` post a not-delivered error and run nothing; on 404/409 run nothing; on a network failure run nothing and forget the id so a later push can run it; frames after the acknowledgement start at 2; every call id is remembered (replay-safe ones too), so a repeated push never runs twice; report `computerCallAck`; drop and reconnect an event stream that carries nothing, not even the server's 10 s ping, for 30 s (a half-open stream otherwise stays "connected" on both sides and every push and re-push into it is lost) | How each tool runs once started; the runner's past-deadline refusal; runners without the acknowledgement keep their old single-run behaviour | `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/computer/frame-poster.ts`, `apps/daemon/src/machine-client.ts`, `apps/daemon/src/machine-loop/runtime-and-capabilities.ts`, `packages/shared/src/records/machine-capabilities.ts` | `apps/daemon/test/computer-call-ack.test.ts`, `apps/daemon/test/machine-stream-silence.test.ts` |
| 2 | Server: for a runner that acknowledges, re-push an unacknowledged live call (state `dispatched`, `startedAt` null, before its deadline, with a waiter in this process) when that runner's stream connects and every 10 s; hold the call (instead of answering "not connected") while the runner is in its reconnect grace, on every path that picks the computer (the owner's own computer, the Coordinator's computer, the agent browser; a connected runner is still preferred); when the runner is neither connected nor in grace, or the deadline passes unacknowledged, end the call `error` / `not_delivered` so the Coordinator is told nothing ran | Runners without `computerCallAck` (one push, as before); orphans left by a server restart (the deadline sweep from `orphan-computer-call-sweep.md` still closes them); the window right after a server restart before the runner reconnects (still an immediate "not connected", not silent); the Coordinator workspace machine choice | `apps/server/src/services/computer-call-store.ts`, `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/machine-wake-hub.ts`, `apps/server/src/services/own-computer.ts` | `apps/server/test/computer-call-delivery.test.ts` |

## User scenario

Newcomer first: someone has installed the Cairn Mac app, connected their Mac as a computer and asks the Coordinator to run a command on it. Nothing new to set up; the Mac app updates itself to a runner that acknowledges calls.

| Scenario | Before | After |
|---|---|---|
| The Mac's connection drops for a few seconds (Wi-Fi change, runner restart) just as the Coordinator runs a command | The Coordinator is told there is no Mac, or the push goes into the dead stream and it waits for the deadline with nothing run | The call waits for the Mac to reconnect, then runs once and its output comes back |
| The push is written but never reaches the Mac while the stream stays up | Lost; the Coordinator gets "no result" at the deadline | Pushed again 10 s later; runs once |
| The same call reaches the Mac twice (re-push racing the acknowledgement, a reconnect) | A replay-safe call could run twice | Runs once; the repeat is dropped by call id |
| The Mac is away past the call's deadline and comes back later | Nothing runs, the Coordinator hears "may have partially run" | Nothing runs and nothing is sent on reconnect; the Coordinator hears the call did not run |
| The Mac does not come back within the reconnect grace | (Refused at once) | The held call ends within about 10 s of the grace with "the computer is not connected (the action did not run)" |
| The Mac runs an older runner | One push, as before | One push, as before |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A call dispatched while the Mac is in its reconnect grace | Runs after the Mac reconnects, within the deadline; one run | `apps/server/test/computer-call-delivery.test.ts` | this change |
| A push lost on a live connection | Re-pushed after 10 s, acknowledged, runs exactly once; no further pushes after the acknowledgement | `apps/server/test/computer-call-delivery.test.ts` | this change |
| A call whose deadline passed while the Mac was away | Not pushed when the Mac reconnects; the row ends `error` / `not_delivered`; a call still inside its deadline is delivered on the same reconnect | `apps/server/test/computer-call-delivery.test.ts` | this change |
| The Mac stays offline past the grace | The held call ends `not_delivered` with "the computer is not connected" | `apps/server/test/computer-call-delivery.test.ts` | this change |
| The Coordinator's computer is reconnecting, for the call that first pins it and for a later call | Held, then delivered on reconnect | `apps/server/test/computer-call-delivery.test.ts` | this change |
| The agent browser's runner is reconnecting | Held, then delivered on reconnect | `apps/server/test/computer-call-delivery.test.ts` | this change |
| A runner without `computerCallAck` loses a push | One push only, as before | `apps/server/test/computer-call-delivery.test.ts` | this change |
| A call acknowledged before the deadline but a late repeat arrives | The runner drops the repeat; one run | `apps/daemon/test/computer-call-ack.test.ts` | this change |
| A replay-safe call (screen observe) delivered again after it finished | Not run again; the server gives each deliberate rerun its own call id, so a repeated id is always a re-delivery | `apps/daemon/test/computer-call-ack.test.ts`, `apps/daemon/test/computer-desktop-dispatch.test.ts` | this change |
| The acknowledgement is answered 409 (interrupted, superseded or settled) or 404 | Nothing runs; no further frames | `apps/daemon/test/computer-call-ack.test.ts` | this change |
| The acknowledgement is answered `cancelled` | Nothing runs; the row ends with a not-delivered error | `apps/daemon/test/computer-call-ack.test.ts` | this change |
| The acknowledgement cannot reach the server | Nothing runs; the next push runs it once. If the acknowledgement did land and only its answer was lost, the server stops pushing and the call ends at its deadline without running | `apps/daemon/test/computer-call-ack.test.ts` | this change |
| The runner's event stream stays open but goes silent (sleep, network change, a half-open connection after a server restart) | The runner drops it after three missed pings and reconnects, and the reconnect brings the unacknowledged call again; a stream that keeps receiving pings is left alone | `apps/daemon/test/machine-stream-silence.test.ts` | this change |
| The runner client sends the acknowledgement as frame 1 to the frames endpoint | Wire shape the server already accepts, so an older server works with a newer runner | `apps/daemon/test/computer-call-ack.test.ts` | this change |
