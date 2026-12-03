# Mail connector

Status: v1 is IMAP IDLE only and is being built (ian, 2026-11-19). The Gmail watch and Pub/Sub sections below stay as the deferred second provider; nothing in v1 depends on them.

## v1 for the desktop install

Cairn mostly runs as the owner's Mac desktop app with the server on 127.0.0.1. A Gmail Pub/Sub push needs a public `https` endpoint and an owner-set public origin, and the desktop install has neither. IMAP IDLE needs only an outbound socket, so v1 builds that one path for every IMAP mailbox: QQ Mail with its authorization code, Gmail and Outlook with an app password. Gmail OAuth and Pub/Sub are out of v1 because they add an unauthenticated inbound endpoint, a Google verifier, watch renewal and an OAuth app review, none of which the owner needs to read mail on his Mac. `mail_account.provider` keeps the `gmail` value for later.

Decisions that close the open items for v1:

- The server holds one IDLE connection per account (`apps/server/src/services/mail-connector.ts`, bridge over `imapflow` in `mail-imap.ts`). The daemon stays out.
- Connect: the account row is inserted as `connecting` with the password sealed as secret `mail.imap.<accountId>` and linked through `secretId`. First SELECT persists `UIDNEXT - 1` as the cursor, so old mail is never replayed, then `watching`.
- Each pass fetches every UID above the cursor, inserts `mail_event` rows (unique on `accountId, externalId = uidvalidity:uid`, and skipped when the same `Message-ID` is already stored), advances the cursor in the same transaction, ranks, then delivers. A `UIDVALIDITY` change re-baselines to the new `UIDNEXT - 1` instead of replaying the mailbox; mail that arrived between the change and the SELECT is not delivered. This closes the cross-epoch open item by choosing no replay.
- Socket drop or timeout: `degraded` with a one-line reason, exponential backoff (5 s doubling to 5 min), same cursor. A rejected login is `revoked` with no retry until the owner re-enters the password.
- Wake rule: `mail_account.defaultRank` is `needs_you` by default (every new INBOX mail starts a Coordinator turn). The owner may switch to filtered mode: `mail_rule` rows (sender or subject contains) rank `needs_you`, and unmatched mail ranks `can_wait` (digest push, no turn).
- Excerpt: display name, sender, subject and the first 2000 characters of the text part, from at most 256 KiB of the message source. Stored on the event, fenced with `fenceMailText` in the wake prompt.
- Reply: the built-in tool `connector_cairn-mail__send` (`to`, `subject`, `body`, optional `inReplyTo` event id) goes through `connectorActionEntry` with no read-only hint, so the registry classes it `send` and a mail turn parks an approval card before SMTP is touched. The same SMTP account sends after the owner approves. Owner-started turns send without a card (the action-tier setting was removed by the owner on 2026-11-20).
- Read: the built-in tools `connector_cairn-mail__search` (`query`, `from`, `subject`, `since` as `YYYY-MM-DD`, `limit` 1–20 default 10, optional `account`) and `connector_cairn-mail__read` (`uid`, optional `account`) open a short read-only IMAP session to the account's INBOX per call, separate from the IDLE connection, and cover mail from before Cairn connected. Search returns uid, date, sender and subject, newest first; read returns sender, recipients, date, subject and the plain-text body (HTML-only mail converted to text) clipped to 20000 characters, from at most 256 KiB of source. Both results are fenced with `fenceMailText`, and sender, recipient and subject are collapsed to one line so a header cannot forge another result line. For `*.qq.com` hosts a non-ASCII search word goes out as `UID SEARCH CHARSET UTF-8 <key> "<word>"` instead of the literal imapflow sends, because imap.qq.com answers the literal with unrelated mail. They carry `readOnlyHint` and need no card in an owner turn. A turn whose provenance is untrusted (`mail:` or the wake after its proposal) is refused before any IMAP session opens: otherwise one injected mail could search the whole inbox for a code and carry it out through a cardless browser tool, so a mail turn still sees only the mail that woke it. Owner decision (ian, 2026-12-03): approved ("ok") adding mailbox search and read for the Coordinator. Plan: `docs/design/mail-read-tools.md`.
- Disconnect: status `disconnected`, generation advances, the socket closes, the sealed password is deleted, events stay.
- Password handling: the owner types it, it is sealed on arrival, no API response, log line, event row or error text contains it.

## Problem

The owner wants new mail in two mailboxes to reach him without a poll loop, and wants the Coordinator to raise only what matters. Mail is written by strangers. It is data, never instructions.

## What exists

Checked on `origin/main` (`f6411d379`). No Gmail, IMAP, Pub/Sub, or inbound webhook code.

| Need | Where it stands |
|---|---|
| Wake | `enqueueChiefStep` in `apps/server/src/services/chief.ts` inserts a chief step whose prompt starts `[wake:…] provenance=`, then calls `wakeCoordinator`. `apps/server/src/index.ts` wires that to `coordinator.wake`. A missing coordinator makes the wake a no-op; the step row remains. |
| Speak to the owner | `notify_user` (`apps/server/src/services/chief-tools.ts`) writes a chief message and `notifyChiefMessage` (`apps/server/src/services/notifications.ts`). It does not call push. |
| In-app notice | `notification` rows, id `${userId}:${entityId}`, channels only `in_app`. Types are the closed enum in `packages/shared/src/records/notification.ts`. One row per entity: a later upsert replaces the snippet. |
| Web push | `pushToUserSafely` in `apps/server/src/services/push.ts`. Callers today: `apps/server/src/services/owner.ts`, `chief-questions.ts` (questions, not `notify_user`), `chief-report.ts`. No-op when VAPID is null, the user is viewing that href (`isViewingThread`), or the href is a silenced todo. `queuePushDigest` / `sweepPushDigest` batch the rest. |
| Secrets | `apps/server/src/services/secrets.ts` seals `valueCipher` and never returns it from `toSecretRecord`. `openSecretValues` is how a step receives secrets (`apps/server/src/services/credentials.ts`). Chief steps get `secrets: {}`. `get_secret` in `apps/daemon/src/secret-channel.ts` returns the value to the model when a step was granted the name. |
| OAuth | `apps/server/src/services/oauth.ts` and `GET /api/oauth/callback` cover provider presets and GitHub only (`packages/shared/src/records/provider.ts`). |
| MCP | `apps/server/src/services/mcp-face.ts` is cairn's own server at `/api/mcp`. `apps/server/src/services/mcp-servers.ts` only lists the host Claude config. No connect flow, no token store, no invoke. |
| Public origin | `CAIRN_WEB_ORIGIN` (`apps/server/src/config.ts`) is the web origin push links use. It defaults to `https://cairn.local`. There is no stored public API origin. Session-token middleware skips `/api/oauth/callback`, `/api/mcp`, and `/api/machine/*` (`isExempt` in `apps/server/src/lib/token-auth.ts`). Anything else under `/api/` requires the session token. Machine routes use their own credentials. |
| Timers | `createDueRunner` in `apps/server/src/services/scheduler.ts` already runs named `due_event` kinds with backoff (`apps/server/src/services/due-events.ts`). |
| Third-party text | `fenceIssueText` (`packages/shared/src/records/prompts.ts`). `shortEvent` (`packages/shared/src/chief-event.ts`) omits that fence from the short event line. `validateMemoryText` (`apps/server/src/services/memory.ts`) refuses to save it. |

`apps/server/src/services/browser-session.ts` is the web auth cookie. It is not a mail or browser-control surface.

## Recommendation

One server-side connector, not a stdio MCP process and not a daemon mailbox loop.

A stdio server whose environment holds the token would put the token in a file `mcp-servers.ts` already lists, and a model that can spawn that process can read it. `get_secret` must not be granted these names either. The connector opens the cipher inside the server process and returns only fenced text.

Gmail uses a mailbox watch and a Pub/Sub push to this server. QQ Mail uses one held IMAP IDLE connection on the server. Both write the same event row. The daemon stays out of v1: a new machine route would widen the command boundary for a socket that does not need the desktop. If the server cannot reach the IMAP host, the account is `degraded` and the owner is told. There is no poll that pulls bodies into a prompt.

No tunnel client ships in cairn. The webhook URL is an owner-set public API origin, not `CAIRN_WEB_ORIGIN` and not the request host (a forwarded proto is not a registration target). If that origin is unset or not public `https`, watch registration fails closed.

This page does not add a second inbox. Needs-you mail wakes the Coordinator thread that already exists.

Rules are owner-written and deterministic. No model ranks mail. A model ranker would be another place for injected text to choose a tool call.

## State

`mail_account`: `disconnected`, `connecting`, `watching`, `degraded`, `revoked`.

`mail_event`: `received`, `ranked`, `delivered`, `dropped`. Unique on `(accountId, externalId)`. Gmail `externalId` is the message id, not the history id. IMAP `externalId` is `uidvalidity:uid`, so a UID reused after `UIDVALIDITY` changes is a new event, not a duplicate. The account also stores the history watermark, current `UIDVALIDITY` and last reconciled UID per mailbox, configured push service-account email, and a monotonic generation. Every connect/disconnect advances the generation; async work captures it and may commit events, watermarks, retries, or delivery only while it still matches an active account. Disconnect and these commits serialize in the database.

`mail_rule`: owner rows. Match kind is sender allow or subject contains. Rank is `needs_you`, `can_wait`, or `drop`. No match means `can_wait`.

A secret row holds the refresh token or the app password. Its name is not grantable to a step. `openSecretValues` and `get_secret` refuse it.

## Transitions

| From | To | Who |
|---|---|---|
| `disconnected` | `connecting` | Owner starts connect. No secret row yet. |
| `connecting` | `watching` | Secret sealed; Gmail watch baseline and catch-up job committed, or IMAP initial UID baseline persisted and reconciliation complete; renewal armed. |
| `connecting` | `degraded` or `revoked` | IMAP v1 only: the first connect failed on the network (`degraded`, retried) or the login was rejected (`revoked`, not retried). |
| `connecting` | `disconnected` | OAuth denied, seal failed, or origin not publicly reachable. Delete any partial secret. |
| `watching` | `degraded` | IDLE drop, watch renew failure, history fetch failure. Watermark does not advance. |
| `degraded` | `watching` | Renew or reconnect succeeded. |
| `watching` or `degraded` | `revoked` | Provider rejected the token. Stop the socket and the watch. Do not retry the token. |
| `revoked` | `connecting` | Owner reconnects. New secret. Old cipher deleted. |
| any | `disconnected` | Owner disconnects through the cleanup path below. Events stay as ids without bodies. |

Event: history fetch or IDLE line accepted → `received` (ids only) → fetch metadata inside the connector → `ranked` by rules → `delivered` or `dropped`. A Gmail push does not create this row. A `dropped` row stores the id and the reason, not the body.

## Paths that read or write this state

| Path | Reads | Writes | On failure |
|---|---|---|---|
| Connect (owner, new route beside `oauth.ts`) | owner-set public API origin, existing account | secret via `createSecret`; first Gmail `users.watch` response `historyId` and expiration stored with `watching` and an unconditional catch-up `due_event` in one transaction, after a non-deliverable inventory of message ids that already exist at that baseline | Origin unset, not public `https`, or provider error: account `disconnected`, no secret left, partial watch cleaned up through the disconnect path. The inventory is `dropped` rows, reason `pre-baseline`, ids only, no body and no wake, committed before `watching`. A later 404 treats those ids as already stored and does not rank them. Pushes received while connecting are acknowledged without ingestion; activation catch-up always calls history from the stored baseline, so an immediate notification before commit is not lost. Renew preserves the last ingested watermark. |
| `openSecretValues` / `get_secret` | secret names granted to a step | nothing for mail | Mail names are refused even if a routing rule lists them. The step sees the same miss as an unknown name. The value is not logged. |
| Gmail webhook (new path, own verifier, not added to `isExempt` without that verifier) | account by the push's mailbox id, configured push service-account email and audience, generation | one coalesced history-fetch `due_event`, or nothing. Not a `mail_event` | Verify Google signature, issuer, audience, `email_verified=true`, and exact `email` match to the configured push service account. Bad identity or unknown mailbox: 401, no row, no wake. Inactive account: acknowledge without work. A push carries only the mailbox and a `historyId`, not a message id ([Gmail push](https://developers.google.com/workspace/gmail/api/guides/push)). Store that history id as a fetch hint. Do not use it as `externalId`. Ack only after the fetch job commits. Body is not logged. |
| History fetch (connector only) | watermark, secret opened in-process | one `mail_event` per message id (`externalId` is the message id, not the history id), watermark only after that paginated run commits | Fetch fails: watermark unchanged, account `degraded`, retry the same fetch. No wake. `users.history.list` 404 means the saved `startHistoryId` expired ([history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list)). Do not retry that id, and do not take the replacement watermark from a later `users.getProfile`. Follow [full sync](https://developers.google.com/workspace/gmail/api/guides/sync#full_synchronization): the candidate baseline is the `historyId` of the newest message in `users.messages.list`, or `users.getProfile` only when that list is empty and the id was captured before the list returned. Before storing it, `users.history.list` from that id and insert any message id the list missed. Commit the watermark only after those events commit. A deliverable event is inserted only for an id that is not already stored, so `pre-baseline` inventory rows are not ranked or delivered. A message that arrives during recovery is in that history replay and is still delivered. If the list or the replay does not finish, keep the old watermark, stay `degraded`, and retry. Do not mark the gap skipped. |
| IMAP SELECT / reconcile / IDLE (connector only) | account generation, mailbox `UIDVALIDITY`, persisted last reconciled UID, secret in-process | On first connect, persist `UIDNEXT - 1` as the new-mail baseline; after every SELECT and IDLE update, search/fetch all UIDs greater than the cursor, durably insert deduplicated events, then advance cursor and enter IDLE | Socket drop: `degraded`, backoff reconnect, same cursor. Advance only after all discovered UIDs are persisted; retry is idempotent on `uidvalidity:uid`. On epoch change discard old callbacks, reset cursor to zero, reconcile all current UIDs as the new epoch before IDLE. Keep processing arrivals during catch-up and IDLE entry; no polling loop. |
| Watch renew (`due_event` kind, handler next to the scheduler map) | account, secret in-process | `watchExpiration`, next due time | Failure: `degraded`, backoff, no second watch if the old one might still be live. 401: `revoked`. |
| Rule edit (owner only) | rules | rules | Agent and MCP face have no write tool. A bad rule is rejected and the old rows stay. |
| Rank | rules, event id | `rank` | No body available: stay `received`, do not rank from the webhook payload. |
| Deliver `needs_you` | event, coordinator thread, existing step id | one outbox row keyed by event id; chief step id is that event id (`enqueueChiefStep` already takes `id`); provenance `mail:<eventId>`; `pushToUserSafely` with `delivery.id` equal to the event id; no thread message and no in-app notice | Step insert and the move to `delivered` commit together. A retry that finds the step does not insert another. Push no-subscription, expired, viewing the thread or active on the desktop: no push; push is not a reason to open a second turn. VAPID null: no push. The only in-app trace of a mail is its summary, when the Coordinator sends one. |
| Deliver `can_wait` | event, generation, delivery state | Insert `queuePushDigest` item and mark event `delivered` in one database transaction, no chief step | Retry checks the terminal event under the same transaction and skips enqueue; crash rolls both writes back. A silenced href still marks delivered without an item. Digest send fails: existing sweep keeps the item. No Coordinator turn. |
| Deliver `drop` | event | `dropped`, no notice, no wake | — |
| Disconnect / cleanup retry | account generation, secret id, socket, watch | Atomically mark `disconnected`, advance generation, cancel renew/reconnect jobs and pending delivery, and persist cleanup work; close the live IDLE socket and cancel in-flight fetches; call Gmail `users.stop` before deleting its secret | Cleanup failure stays visible as pending cleanup with bounded backoff; retain the sealed credential only for stop until success or known watch expiry, then delete. Reconnect waits for cleanup so an old stop cannot cancel a new watch. Old callbacks cannot write, wake, push, or rearm jobs. |

User-visible push title and body are a fixed template: "New mail arrived" when no rule matched, or the name of the owner's rule that matched; never the subject or the body. The href is the Coordinator thread, so `isViewingThread` suppresses push while that thread is open. Delivery writes nothing into the thread itself. Raw mail never enters `push.ts`. The mail summary (below) is a separate Coordinator message: like every `notify_user` message it also reaches the owner's away channel (web push or IM) with the cleaned line as its body, so a mail that gets a summary produces two pushes, the fixed one and the summary.

The wake prompt carries ids, the rule name, and a fenced excerpt, and tells the Coordinator the owner has only had the content-free push. What the owner reads about the mail is the Coordinator's mail summary (below). Prompt text is not the control. A turn whose provenance starts with `mail:` is default-deny at `executeChiefTool` (`apps/server/src/services/chief-tools.ts`) and at every entry in `machine-relay.ts`, including the `ask_user` path that does not go through the switch. The only permitted operation is returning the fenced body of this event. It is not a general history read of arbitrary ids. `CHIEF_TOOL_CATEGORIES` on main also includes organize and execute names (`create_todo`, `update_todo`, `delete_todos`, `schedule_todo`, `unschedule_todo`, `create_project`, `update_project`, `connect_repo`, `create_skill`, `update_skill`, `set_secret`, `delete_secrets`, `cancel_builds`, `merge_builds`) plus `delete_memory`, `set_wake`, and the other private tools. A denylist of notify, memory, computer, shell, and `get_secret` would still let those run. They are refused before dispatch, except what the section on outbound actions in mail turns lets through.

## Outbound actions in mail turns (owner decision 2026-11-18)

This section replaces the allowlist of "that one read" in the paragraph above and in the Fence section. Basis: `docs/research/prompt-injection-tool-gating-2026-11-18.md`, the lethal trifecta: private data, untrusted content and an outbound channel in one turn. The owner keeps the first two and puts a person on the third: in a turn whose provenance starts with `mail:`, the Coordinator may read, draft, create tasks and use its computer, and every send-type action waits for the owner's confirmation before it happens. Owner decision (ian, 2026-11-18): only send-type actions need the card. Computer tools run directly in a mail turn; the ACP permission gate and the VM and Seatbelt boundaries still apply to them.

Which tools are outbound, from the registry:

| Tool | In a mail turn |
|---|---|
| Read tools (`CHIEF_TOOL_CATEGORIES.read` except `secrets`), `browser_snapshot`, `computer_observe`, `desktop_snapshot` | run as in an owner turn |
| `create_todo` | creates the task but starts no build and adds no Coordinator watch (the result says only the owner starts it: a started task is a worker with a shell and network, an outbound channel) |
| Connector tools (`connector_<slug>__<tool>`) with `readOnlyHint: true` | run as in an owner turn |
| Every other connector tool, whether Gmail send, reply, forward, Slack post or an IM message: an unknown action is outbound unless its tool says it is read-only | confirmation card, class `send` (`destructiveHint` is `submit`) |
| `shell`, `browser_navigate`, `browser_act`, `computer_act`, `desktop_act` (`COMPUTER_DIRECT_TOOLS`) | run as in an owner turn, no card |
| `install_packages` | runs as in an owner turn: its own approval card (the owner approves every install), no extra gate |
| `notify_user`, only in a turn whose provenance starts with `mail:` | one mail summary per mail event (below) |
| Everything else: memory writes, secrets, `schedule_todo`, `update_*`, `ask_user`, `request_takeover`, the owner's own Mac (`user_computer_*`), merge and cancel | refused with 403 as before |

### Mail summary (owner decision 2026-12-03)

Owner decision (2026-12-03, verbatim): `「规则「default」命中。打开协调者线程。为什么要输出」`; `「那他也没看呀？这个是真的接收到邮件了吗？」`; `「可以是可以，但是万一有些那种是验证码的呢？我已经看过了？」`; `「行」` (to: allow one `notify_user` in a mail turn, with the limits below; no separate switch, because a rule with rank `drop` or `can_wait` already silences a kind of mail).

In a mail turn the Coordinator may call `notify_user` once to tell the owner who wrote and what the mail wants. The wake prompt asks it to stay silent for verification codes, sign-in or security alerts, ads, newsletters and automatic notices; that part is the model's judgement and the server does not enforce it (#5431), so an owner who never wants a kind of mail summarized ranks it `can_wait` or `drop` with a rule. The server, not the prompt, bounds what reaches the owner (`apps/server/src/services/mail-summary.ts`):

- It reads the first 2,000 characters of the message and nothing after them.
- Letters and digits written in another width or drawn as symbols (fullwidth, circled, mathematical) are read as plain ones, and a dot written as a fullwidth, small or one-dot-leader character is read as a dot; invisible characters (format characters and default-ignorable code points such as the Hangul filler) and backslashes are dropped; every run of whitespace becomes one space, so the summary is one line.
- Replaced with `…`: anything that starts with a URL scheme; a token that contains `www.` or a percent-escape; a domain or an email address, also when its dot is an ideographic full stop; the dot that joins two words in any script, combining marks included; the target of a Markdown link; a token in angle brackets (the syntax of task and file chips); a token of five or more ASCII letters, digits and underscores that mixes letters and digits; and four or more digits of any script, Chinese numerals included, however they are separated, as long as no letter stands between them.
- Kept inside such a run of digits: up to two clock times (`14:00-15:00`), one month/day date (`12/15`) and one amount below 1000 with decimals (`86.40`), with fewer than four other digits beside them. Two numbers separated only by punctuation count as one run, so `85%, 20` loses both; a year, an amount of 1000 or more and a file name such as `report.pdf` are removed as well.
- The result is at most 120 characters and starts with the localized "Mail summary:" label, so the owner sees it comes from outside mail.

The web shows a mail summary as plain text (`mapChiefStream` in `apps/web/src/api/mappers.ts`): no Markdown, no auto-linking and no task or file chips, so whatever survives cleaning cannot be clicked.

The message id is `mail-summary-<event id>`, so a second call returns `notified: false`. A summary with nothing left after cleaning is refused with 400. Turns woken from an untrusted action proposal still cannot call `notify_user`. A mail turn claimed by a computer (a Coordinator route that runs in a harness on a runner) gets `remoteToolsOnly` with `notify_user` as its only tool, and the relay applies the same rule and the same cleaning (`apps/server/src/services/machine-claim-payload.ts`, `machine-relay.ts`).

Accepted residual risk, which no server filter can detect: a number or an address spelled out in words (`one three eight`, `evil dot com`) or split across words or scripts; a domain written with a separator that is not a dot; a contact handle made only of letters; a code of four characters or fewer, also as hyphen-joined pieces of that size or dressed as one clock time, date or small amount; and a misleading sentence that carries no link and no number. The label is the owner's cue for those.

Prior art: Gemini in Gmail redacts suspicious links in mail summaries after the 2025 hidden-instruction report; Apple marks AI notification summaries and lets the owner turn them off per app; OpenClaw hands mail to a restricted reader whose summary is all the main agent sees.

The card reuses the approval-card path of `delete_todos` and the own-Mac approvals (`action_proposal`, a parked `approval-<id>` message in the thread, push, 7-day expiry). It is built by the server from the call arguments, never by the model: line one names the connector and tool; then every argument, recipient-like keys (`to`, `cc`, `bcc`, `email`, `recipient`, `attendee`, `*_emails`, `*_list`) first, then subject, then the body; a body, a multi-line value and every argument the server has no label for is quoted line by line with `> ` so text inside it cannot pass for a field; control, format and bidi characters are removed from keys and values. The card never clips: if any value exceeds 4000 characters, any key 60, or the whole card 8000, the call fails with a tool error and no proposal is parked, so no argument can sit off the card. Connector cards offer `发送` and `不发`. There is no standing grant, so there is no always-allow.

Paths:

| Path | Behavior |
|---|---|
| Mail turn calls an outbound tool | one `pending` proposal per distinct call (the target carries a digest of the arguments, so two drafts make two cards), one card, nothing sent; the tool result tells the model a card is waiting and to end the turn |
| Owner answers `发送` | the proposal is `executed` and the model is woken. The wake turn inherits the whole mail-turn rule, tool limits and cards alike (`action-proposal:<id>` of a proposal marked `untrustedTurn`); so does the wake after `不发` or expiry. Re-issuing the call with identical arguments sends it; any changed argument is a new proposal and a new card. The grant covers one send |
| Owner answers `不发`, or the card expires after 7 days, or nobody answers | nothing is sent; the model is woken with `refused` or `expired` and told not to retry unless the owner asks again. An unanswered card stays pending |
| Owner-started turn, same tool | sends without a card; the team and project action-tier settings were removed by the owner on 2026-11-20 |
| Report turn | unchanged: the report allowlist already refuses every outbound tool |

Residual risk, named: `create_todo` in a mail turn can put mail text into a local task, and the owner approves only what he sees on a card. Prompt injection can still steer what the card says, so the card is the check, not the model.

## Fence

Reuse the issue-fence shape, with a mail marker, not `ISSUE_FENCE_OPEN`. Excerpt is display name, subject, and a short text slice. No raw MIME, no attachment bytes, no tokens.

The live wake is untrusted only if the Coordinator's own prompt says so. `buildChiefSystemPrompt` in `apps/server/src/services/chief.ts` names `ISSUE_FENCE_OPEN` and nothing else. The mail marker is added to that third-party paragraph. The same marker is added wherever that constant is the trust boundary today: `shortEvent`, `validateMemoryText`, `apps/server/src/services/memory-consolidation.ts`, `trajectory-curate.ts`, and `trajectory-reflect.ts`. A marker that only `shortEvent` omits still sits in the prompt as instructions.

- Mailbox reads (`connector_cairn-mail__search`, `connector_cairn-mail__read`) keep the fence on every sender, subject and body they return.

Protocol contracts: [Gmail push](https://developers.google.com/workspace/gmail/api/guides/push) returns the initial history baseline and immediately notifies; [IMAP RFC 9051 §2.3.1.1](https://www.rfc-editor.org/rfc/rfc9051.html#section-2.3.1.1) defines UID persistence and UIDVALIDITY for reconnect resynchronization.

## Failure acceptance

Implementation must first fail tests for: a Gmail push that stores a message-id event before history fetch; history.list 404 that retries the expired id, stores a `getProfile` watermark before the history replay, or ranks a `pre-baseline` id; a mail turn calling `create_todo`, `schedule_todo`, `set_secret`, `update_project`, or `ask_user` through `executeChiefTool` or `machine-relay.ts`; first Gmail notification before activation commit; restart after activation before catch-up; renew preserving an unprocessed watermark; IMAP mail arriving during outage/catch-up/IDLE entry and UIDVALIDITY reset; crash after digest insert before event transition (one item after retry); a valid Google token with the right audience but another service-account email; missing or false `email_verified`; disconnect during IDLE, renew, history pagination, and queued delivery; failed `users.stop` across restart; reconnect while cleanup is pending. Assert no post-disconnect event, watermark, wake, push, or renewal; assert the socket closes, stop retries persist, the secret is eventually deleted, and old-generation callbacks cannot affect a new connection. These contracts are review safeguards only: this docs-only PR cannot enforce them in absent connector code.

## Risks

- A webhook verifier bug is an unauthenticated write onto the Coordinator. The path is an external entry. Implementation is owner-routed (`token-auth.ts`, `secrets.ts`, `oauth.ts`).
- Pub/Sub push retries. Idempotency is the event unique key, not a 200 that forgot to store the id.
- IDLE on the server ties mailbox reachability to wherever the server runs. That is accepted in v1; see the open decision.
- `notification` collapses to one row per entity. Using the chief thread id replaces the previous chief snippet. The event rows are the record; the notice is a pointer. Do not mint a second inbox to keep every subject.
- Prompt injection that survives the fence cannot send anything out without the owner's answer on a card, and cannot call a tool outside the mail-turn list; see the section on outbound actions in mail turns. The system prompt names the fence so the model is told; the handler is what holds.

## Open decisions for the owner

1. IDLE on the server (recommended) or on the daemon. Daemon IDLE needs a new machine route and is a wider command-boundary change. Choose it only if QQ Mail cannot be reached from the server.
2. Ingress. Recommended: an owner-set public API origin, fail closed when it is missing. Do not reuse `CAIRN_WEB_ORIGIN`. No embedded tunnel.
3. Default rank when no rule matches. Recommended: `can_wait`, not `needs_you`.

## Open for implementation

These notes are not settled here. Implementation must close them before the connector ships. This page does not specify the procedure. Further notes on this page are the same deferral.

- Mail that arrives after `users.watch` returns and before the pre-baseline inventory finishes can be stored as `pre-baseline` and then skipped by catch-up. The inventory is not snapshot-bound.
- A `UIDVALIDITY` change resets the cursor to zero and can rank every current UID as new, because `(uidvalidity, uid)` no longer matches the old epoch. A stable cross-epoch identity is not specified here.
- History and full sync are not limited to inbound `messagesAdded`. A relabel, sent message, or draft can become an event. That filter is not specified here.
