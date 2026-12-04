# Close computer calls nobody is running — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | At its deadline a Mac `user_computer_shell` detaches to the background only while its runner is streaming (a frame, heartbeats included, within `COMPUTER_RUNNER_SILENCE_MS` = 2 min). A shell the Mac never acknowledged ends `interrupted` with `the deadline passed with no result`, and the turn gets that answer instead of `running_in_background`. | The shell keeps no execution cap while the Mac streams; workspace `bash`, screen, browser and file calls keep their existing deadline expiry; `request_takeover` keeps its own handoff wait. | `apps/server/src/services/computer-call-store.ts` | `apps/server/test/machine-computer-forward.test.ts` |
| 2 | The Coordinator tick closes every in-flight call (`dispatched` or `running`, any tool except `request_takeover`) whose deadline has passed and whose runner is silent, whether or not a waiter is still registered in memory. Replay-safe calls end `error` / `the computer call timed out`; the rest end `interrupted` / `the deadline passed with no result`. Runner liveness is recorded when frames arrive and resets on a server restart, so every started call gets a fresh 2-minute window. | `scripts/ops/deploy-watch.sh` and `deploy-self.sh` keep counting `computer_call` rows as they do; no schema change; no new setting. | `apps/server/src/services/computer-call-store.ts`, `apps/server/src/services/machine-computer.ts` | `apps/server/test/machine-computer-forward.test.ts` |
| 3 | The background-shell wake says why an interrupted command ended: `finished: interrupted (the deadline passed with no result)`. | `done` and `error` wake lines stay as they are; cancelled calls still never wake. | `apps/server/src/services/machine-computer.ts` | `apps/server/test/machine-computer-forward.test.ts` |

## User scenario

Newcomer first: someone asks Cairn to run a command on their Mac while the Mac app is restarting to install an update. Nothing new to set up.

| Scenario | Before | After |
|---|---|---|
| The Mac never picks the command up | The reply says the command is running in the background; the row stays `dispatched` forever, and the self-deploy watcher skips every deploy because it counts the row as active work | At the deadline the reply says the command was interrupted and may have partly run; the row is closed and deploys continue |
| A long build on the Mac outlives the turn's wait | Detaches and wakes the thread when the build exits | Same, for as long as the Mac keeps sending output or its 10 s heartbeat |
| The Mac goes away while a backgrounded build runs | The row stays open until a server restart | Two minutes after the last frame the tick closes it and wakes the thread once with `finished: interrupted (the deadline passed with no result)` |
| A screen or file call is lost by a server restart | The row stays `dispatched` forever | The first tick after its deadline closes it |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Mac shell never acknowledged, turn still waiting at the deadline | Tool answer `interrupted, may have partially run`; row `interrupted`; no wake; deploy count 0; a late frame gets 409 | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Mac shell streaming output at the deadline | `running_in_background`, then one wake when it exits with its exit code | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Backgrounded Mac shell heartbeating for minutes past its deadline | Row stays `running` and counts as active work; once the Mac is silent for 2 min the tick closes it and wakes once with the reason | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Shell detached by a new message before the Mac answered | Untouched until its deadline, then closed with one wake that names the reason | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Server restart while a shell runs and its turn has ended | Closed once the deadline has passed and the Mac has been silent for 2 min since the restart; no wake for a non-background call | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Screen action or replay-safe observe lost by a restart | Tick after the deadline closes it as `interrupted` or `error` (`the computer call timed out`); no wake | `apps/server/test/machine-computer-forward.test.ts` | this change |
