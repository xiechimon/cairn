# One runner per Cairn home — plan, 2026-11-29

A second runner process started with the same Cairn home and machine token must refuse to start with a plain message, instead of both processes connecting and displacing each other on every reconnect (dogfood finding: a CLI runner and the desktop app's bundled runner flapped for an hour; the desktop log recorded 100+ restarts).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A per-home exclusive `runner.lock` owned by the process that actually runs the daemon; a live foreign pid refuses the second process with its pid; a stale pid is reclaimed; the owner removes it on clean exit | Server-side single-stream enforcement, token rotation, enrollment | `packages/shared/src/node/runner-lock.ts`, `packages/shared/package.json` | `packages/shared/test/runner-lock.test.ts` |
| 2 | Every local launch path checks the lock before connecting: `start -f` (also used by launchd and the desktop bundled runner), the supervisor child, and the desktop app's restart loop | Any remote or second-computer runner | `apps/daemon/src/cli.ts`, `apps/daemon/src/supervisor.ts`, `apps/desktop/src/runner.ts` | `packages/shared/test/runner-lock.test.ts` |

## User scenario

A user starts the Cairn runner from a terminal, then opens the desktop app on the same computer. The app's bundled runner starts, sees that another runner already serves this computer, prints one plain line and stays off; the first runner keeps serving tasks. Before, both connected with the same machine token, the server kept one stream, and each reconnect displaced the other, so the computer looked offline and restarted every minute.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A live runner holds the home | The second process prints `another Cairn runner already serves this computer (pid N)` and exits without connecting | `packages/shared/test/runner-lock.test.ts` | this change |
| The holder crashed and left its pid | The next process reclaims the lock and starts | `packages/shared/test/runner-lock.test.ts` | this change |
| The owner stops the runner cleanly | The lock is removed, so the next start is not refused | `packages/shared/test/runner-lock.test.ts` | this change |
| Two processes start at the same instant | `O_EXCL` creation lets exactly one win; the loser reads the winner's pid | `packages/shared/test/runner-lock.test.ts` | later: exercised by CI boot concurrency |
| The desktop app restarts its child after an exit | Its launch check sees the live lock and stops restarting | `packages/shared/test/runner-lock.test.ts` | this change |
| A different Cairn home on the same computer | Each home has its own lock and both may run (two machines, two tokens) | `packages/shared/test/runner-lock.test.ts` | later: existing multi-home runner tests |
