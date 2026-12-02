# Local Scripts Safe HTTP API & CLI — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Dedicated loopback-only HTTP listener (`127.0.0.1:<port>`) with `0700` dir / `0600` `url`, `token`, `headers` state files, pre-auth `Origin`/`Host` `403` CSRF/DNS-rebinding guard, `401` Bearer auth, 32 KiB body limit, log secret redaction, and `CAIRN_LOCAL_API*` config | Remote/Tailscale exposure, cookie/browser auth on `/v1/*`, or per-agent rate-limit tuning UI | `apps/server/src/services/local-api.ts`, `apps/server/src/index.ts`, `apps/server/src/config.ts`, `packages/shared/src/brand.ts` | `apps/server/test/local-api.test.ts` |
| 2 | `/v1/` automation routes (`status`, `projects`, `schedules`, `pending`, `coordinator/messages`, `schedules/:scheduleId/run`, `questions/:questionId/answer`, `approvals/:requestId/respond`) reusing existing Cairn services and enforcing `403` on owner-only/external approvals | Task creation/deletion routes, provider/model mutation routes, or streaming turn-wait endpoints | `apps/server/src/routes-local-api.ts`, `apps/server/src/services/local-api-pending.ts`, `packages/shared/src/records/local-api.ts` | `apps/server/test/local-api.test.ts` |
| 3 | Main server `/api/local-api` GET/PUT settings endpoints and Settings UI toggle + endpoint status row on Account page (never returning the secret token over HTTP) | New top-level Settings nav entry, custom port picker form, or manual token rotation button in UI | `apps/server/src/routes-core.ts`, `apps/server/src/app.ts`, `apps/web/src/routes/account-page.tsx`, `apps/web/src/api/hooks.ts`, `apps/desktop/scripts/journeys/local-scripts-api.mjs` | `apps/web/test/local-api-settings.test.ts`, `apps/web/e2e/local-api-settings.spec.ts` |
| 4 | `cairn local-api` CLI subcommand (`status`, `projects`, `schedules`, `send`, `schedule-run`, `pending`, `answer`, `respond`) reading state files directly without putting the bearer token in argv | Standalone non-Node binary packaging or interactive TUI prompts | `packages/shared/src/node/local-api-command.ts`, `apps/daemon/src/cli.ts`, `apps/server/src/server-command.ts` | `packages/shared/test/local-api-command.test.ts`, `apps/daemon/test/local-api-cli.test.ts` |

## User scenario

A Cairn user who installed the app today wants local scripts, Raycast shortcuts, or cron hooks on the same computer to ask the Coordinator a question, trigger a schedule immediately, or check and answer pending questions without exposing Cairn over the network or pasting long-lived owner passwords. They enable **Local scripts API** in **Settings > Account** (or set `CAIRN_LOCAL_API=1` for headless servers). Cairn starts a loopback-only HTTP server on `127.0.0.1` with an ephemeral port and writes `url`, `token`, and `headers` (`0600`) inside `~/.cairn/local-api` (`0700`, overridable via `CAIRN_LOCAL_API_DIR`). No accounts, payments, or external keys are needed. Running `cairn local-api status`, `cairn local-api send "..."`, `cairn local-api schedule-run <id>`, `cairn local-api pending`, or `cairn local-api answer <id> ...` reads those files directly so the token never appears in process arguments or server logs. When disabled or stopped, Cairn closes the listener and removes the state files, and CLI calls report clearly that the Local scripts API is off.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Browser CSRF or DNS rebinding (`Origin` header present, or `Host` != `127.0.0.1:<port>`) | Listener rejects with HTTP `403` before checking `Authorization` | `apps/server/test/local-api.test.ts` | this change |
| Missing or invalid `Authorization: Bearer` token | Listener rejects with HTTP `401` and `cache-control: no-store` | `apps/server/test/local-api.test.ts` | this change |
| Oversized JSON body (`> 32 KiB`) or non-JSON content type | Listener rejects with `413` or `415` without crashing or executing action | `apps/server/test/local-api.test.ts` | this change |
| Owner-only or external approval (`host.shell_escalation`, `sendsOutside`) accepted via `/v1/approvals/:id/respond` | Listener returns HTTP `403`; scripts can only decline or ask owner in Cairn UI | `apps/server/test/local-api.test.ts` | this change |
| Paused, archived, or already-running schedule triggered via `/v1/schedules/:id/run` | Listener returns HTTP `409` with clear status reason | `apps/server/test/local-api.test.ts` | this change |
| Already-answered question or approval card answered via `/v1/questions/:id/answer` | Listener returns HTTP `409` (settled) or `403` (approval card) | `apps/server/test/local-api.test.ts` | this change |
| Server log redaction when local API runs and handles requests | Pino logs never contain the bearer token or sensitive message/answer payloads | `apps/server/test/local-api.test.ts` | this change |
| Toggle Local scripts API off or shut down server | Listener stops, `url`/`token`/`headers` files are removed, CLI exits `5` cleanly | `apps/server/test/local-api.test.ts`, `packages/shared/test/local-api-command.test.ts` | this change |
| `CAIRN_LOCAL_API` env override active while Settings API is toggled | `PUT /api/local-api` returns `409` and UI switch stays disabled with env notice | `apps/server/test/local-api.test.ts`, `apps/web/test/local-api-settings.test.ts` | this change |
| `cairn local-api` CLI invoked via daemon binary or with stdin (`-`) / multi-word answer | Commands map to `/v1/` routes without leaking token in argv and exit `0`/`1`/`2`/`5` | `packages/shared/test/local-api-command.test.ts`, `apps/daemon/test/local-api-cli.test.ts` | this change |
| Settings toggle UI rendered in light/dark and 390px mobile viewport | Switch toggles `/api/local-api`, shows loopback URL when active without token | `apps/web/e2e/local-api-settings.spec.ts` | this change |
