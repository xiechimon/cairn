# Runner boot-before-server credential recovery — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Ensure `RunnerAccess` injects a newly minted `cmt1.` token when a `MachineClient` request initially saw `''` at startup, and fails with the network error instead of sending an unauthenticated request when minting still fails over the network | Changing `MachineLoop` 401 re-enrollment policy or systemd unit ordering | `apps/daemon/src/machine-credential.ts`, `apps/daemon/src/machine-loop/enrollment.ts` | `apps/daemon/test/machine-credential.test.ts` |

## User scenario

After a host reboot (such as `tw-dev`), systemd starts `cairn-daemon.service` before `cairn-server.service` finishes binding port 8787. During `startRunnerAccess()`, `access.renew()` fails with `fetch failed` so `access.token()` is `''`. When the server comes online seconds later and `client.me()` retries, `RunnerAccess.fetch()` mints a valid `cmt1.` token; previously `withToken()` dropped it because the initial request had no `Authorization` header, triggering a false `401` and locking the runner into `waitForReenrollment()` permanently until manually restarted. With this fix, the runner injects the freshly minted `cmt1.` token and recovers to `Online` automatically.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Server unreachable during `startRunnerAccess`, then reachable before first `client.me()` | Runner mints token on retry, authenticates (`200`), and comes online without manual intervention | `apps/daemon/test/machine-credential.test.ts` | this change |
| Server still unreachable during `fetch()` while no token is held | `fetch()` throws the network error (`fetch failed`) instead of sending a headerless request that risks a false `401` | `apps/daemon/test/machine-credential.test.ts` | this change |
| Machine genuinely deleted or revoked (`mintStatus = 401`) | `fetch()` still receives `401` so `waitForReenrollment()` triggers cleanly without infinite retry | `apps/daemon/test/machine-credential.test.ts` | this change |
