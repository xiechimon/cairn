# WeChat stale context token and durable send failure — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | WeChat `sendmessage` answering `ret -2` with `prepare failed` or `unknown error` while a context token is cached: drop that chat's token, persist the cleared map, and resend the same chunk once without `context_token`; a refusal after the tokenless resend stays permanent and keeps the platform text | Other `-2` texts, other platforms, media sends, chunking limits, context-token TTLs | `apps/server/src/services/im/wechat.ts` | `apps/server/test/im-wechat.test.ts` |
| 2 | A permanent refused send is stored on the connection row (`lastSendError` and `lastSendErrorReason`), survives a server restart, is cleared by the next successful send or a reconnect, and the Settings row keeps naming it | Poll health and status semantics, QR-login flow, notification routing, other effect kinds | `apps/server/src/db/schema.ts`, `apps/server/drizzle/0277_nebulous_steel_serpent.sql`, `apps/server/src/services/im/core.ts` | `apps/server/test/im-core.test.ts` |
| 3 | A stored send failure is visible in Settings with its reason and a reconnect action; the WeChat sentence names reconnect first and a fresh inbound second | QR-login replacement, status-label redesign, other platforms' copy beyond the generic sentence | `apps/web/src/routes/im-page.tsx`, `apps/web/src/routes/im-send-error.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/im-send-error.test.ts`, `apps/web/e2e/settings-im.spec.ts` |

## User scenario

Someone talks to Cairn from WeChat on their phone. iLink keeps accepting inbound messages but answers the bot's replies with `ret -2 errmsg "prepare failed"`, because the cached `context_token` for that chat has gone stale. Cairn must notice that answer, forget the stale token, and resend the reply without it so the answer still reaches the phone. If the tokenless resend is refused too, the Settings row must keep saying why after a restart and offer the reconnect action, instead of the owner asking again and again into silence.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A cached token exists and the first send answers `ret -2 prepare failed` | The reply arrives on the second, tokenless send; the stale token is gone from storage | `apps/server/test/im-wechat.test.ts` | this change |
| The tokenless resend also answers `ret -2 prepare failed` | The send fails once as permanent with the platform text; no third attempt | `apps/server/test/im-wechat.test.ts` | this change |
| No token was cached and `prepare failed` arrives | Permanent refusal with the platform text; no pointless duplicate send | `apps/server/test/im-wechat.test.ts` | this change |
| The server restarts after a permanent refusal | The Settings row still names the last send failure; then a successful send or reconnect clears it | `apps/server/test/im-core.test.ts` | this change |
| The user opens Settings while a failure is stored | The row names the reason and offers reconnect; the WeChat sentence says reconnect first | `apps/web/e2e/settings-im.spec.ts` | this change |
| A retryable or auth failure | Existing retry/expired behavior is unchanged | `apps/server/test/im-core.test.ts` | this change |
