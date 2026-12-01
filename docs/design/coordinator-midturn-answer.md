# A Coordinator on a harness that cannot read mid-turn messages answers at once — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The daemon ends a Coordinator turn whose backend reports `steering: false` as soon as a steer arrives, instead of leaving the message queued until the turn finishes | Worker steps keep running and keep their message queued; backends that steer mid-turn are unchanged; the in-server pi path is unchanged | `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/machine-steer.test.ts` |
| 2 | A turn ended this way writes no "stopped" row, and the waiting message becomes the next turn through the existing release of an unread steer | A user pressing stop still writes the stopped row | `apps/server/src/services/machine-finish-step.ts`, `apps/server/src/services/agent-turn-kernel.ts`, `apps/server/src/services/coordinator-steps.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |

## User scenario

Someone who installed Cairn today picked a Coordinator that runs on Antigravity or Claude Code over ACP. They send a question, and while it works they send a second message. Before this change the second message sat as a waiting bubble until the long turn finished, so nothing answered it. Now the running turn is ended, the second message shows at once as an ordinary message, and a new turn starts carrying it with the thread history, so its reply arrives without waiting for the first turn. They need no setting and no account for this. Work the ended turn had already finished (messages, created tasks) stays; a tool call cut off mid-flight is not retried and the new turn sees the thread as it is.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Message sent while a non-steering Coordinator turn runs | The turn ends, the message starts the next turn | `apps/daemon/test/machine-steer.test.ts` | this change |
| The ended turn reports `stopped` | No stopped row; the message is the next turn, no steer text left over | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| Worker step on a non-steering harness | Keeps running; the message waits as before | `apps/daemon/test/machine-steer.test.ts` | this change |
| User presses stop | Stopped row as before | `apps/server/test/chief-queue-steer-stop.test.ts` | unchanged |
| Backend that steers mid-turn | Unchanged | `apps/daemon/test/machine-steer.test.ts` | unchanged |
