# IM Diagnostics Endpoint and Slack Manifest Scopes — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Add `reactions:write` bot scope to `SLACK_APP_MANIFEST` so newly created Slack apps can react (`:eyes:`) on inbound messages, and stop swallowing `reactions.add`/`reactions.remove` API errors in the Slack adapter | Existing Slack apps already installed by users (users reinstall scopes in Slack App settings) | `apps/web/src/lib/slack-app-manifest.ts`, `apps/server/src/services/im/slack.ts` | `apps/web/test/slack-app-manifest.test.ts` |
| 2 | Add a bounded redacted per-team IM diagnostics ring buffer (status, inbound, action, `react_error`, `outbound_ok`, `outbound_error`) and expose `GET /api/teams/:id/im/diagnostics` | Persisting raw message text or credentials, changing connection schema, or adding new UI panels | `packages/shared/src/im.ts`, `apps/server/src/services/im/core.ts`, `apps/server/src/routes-im.ts` | `apps/server/test/im-routes.test.ts` |

## User scenario

An operator or developer opens the Slack App manifest setup link (`SLACK_APP_CREATE_URL`) when connecting Slack to Cairn, or inspects `GET /api/teams/:id/im/diagnostics` (optionally filtered by `?connId=...&limit=...`) after an IM message, reaction, or reply fails. They see `reactions:write` included in the generated Slack manifest and a redacted chronological timeline of recent IM status transitions, inbound deliveries, card actions, reaction errors, and outbound results (with team-scoped auth returning 404 for unknown teams and bounded output without raw user message bodies or tokens).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Generated Slack App manifest bot scopes | `oauth_config.scopes.bot` includes `reactions:write` alongside existing IM scopes | `apps/web/test/slack-app-manifest.test.ts` | this change |
| Team ownership, unknown team, and unauthenticated requests on `/im/diagnostics` | Missing/unknown team returns 404; unauthenticated request returns 401 | `apps/server/test/im-routes.test.ts` | this change |
| Secret redaction and error recording (`react_error`, `outbound_error`, `outbound_ok`, `inbound`, `status`) | Recent events capture platform/connId/kind/detail, scrub tokens/secrets via `redactSecrets`, omit raw message bodies, and preserve error details even when Slack `reactions.add` throws | `apps/server/test/im-routes.test.ts` | this change |
| Filtering by `connId`, bounding `limit`, and per-team 50-entry FIFO ring cap | Filtering returns matching events only; ring retains at most the latest 50 events per team; deleted/unknown `connId` filter returns empty list | `apps/server/test/im-routes.test.ts` | this change |
