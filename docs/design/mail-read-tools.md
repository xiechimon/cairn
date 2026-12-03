# Mailbox search and read for the Coordinator — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | While an IMAP mailbox is `watching` or `degraded`, the Coordinator is offered `connector_cairn-mail__search` and `connector_cairn-mail__read` next to `send` | Gmail OAuth provider, folders other than INBOX, attachments, flags (nothing is marked read) | `apps/server/src/services/connector-broker.ts`, `packages/shared/src/agent-text.ts` | `apps/server/test/mail-imap.test.ts` |
| 2 | Search and read open a short read-only IMAP session with the account's sealed password, return fenced results, journal the call, and run without an approval card in a mail-woken turn | Reusing the IDLE connection, caching results, client-side matching when a server ignores a search key | `apps/server/src/services/mail-imap.ts`, `apps/server/src/services/connector-broker.ts`, `apps/server/src/services/machine-relay.ts` | `apps/server/test/mail-imap.test.ts` |

## User scenario

An owner connected QQ Mail in Settings weeks ago and now asks the Coordinator "find the CloakBrowser license key mail". Before this change the Coordinator only had `connector_cairn-mail__send` and could not look at the inbox, so it had to open the owner's browser. Now it calls `connector_cairn-mail__search` with `query: "CloakBrowser"`, gets uid, date, sender and subject of matching mail (also mail older than the connection), calls `connector_cairn-mail__read` with the uid, and quotes the key back. Nothing new to set up: it uses the IMAP authorization code the owner already saved. When the saved code stops working, the tool says to reconnect the mailbox in Settings. Prior art: `docs/research/mail-read-tools-2026-12-03.md`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| No mailbox connected | No mail read tools offered; a stale call fails with "no mailbox is connected" | `apps/server/test/mail-imap.test.ts` | this change |
| Mail-woken turn reads mail | Runs directly, no approval card; sender, subject and body arrive as `> ` quoted lines inside the mail fence | `apps/server/test/mail-imap.test.ts` | this change |
| uid that does not exist | 404 naming the uid and mailbox | `apps/server/test/mail-imap.test.ts` | this change |
| `account` names a mailbox that is not connected | 409 listing the connected addresses | `apps/server/test/mail-imap.test.ts` | this change |
| Saved password rejected | 409 "reconnect the mailbox in Settings", password never echoed | `apps/server/test/mail-imap.test.ts` | this change |
| Search fields to IMAP keys, no criteria | `text`/`from`/`subject`/`since` map to SEARCH keys; no criteria lists the newest mail | `apps/server/test/mail-imap.test.ts` | this change |
| Non-ASCII subject on QQ Mail (encoded-word headers) | Depends on whether imap.qq.com decodes headers for SEARCH; body search with non-ASCII works over IMAP | `apps/server/test/mail-imap.test.ts` | later: verify on the owner's QQ mailbox after landing |

## Real-model verification

Filled in from the verification run on a real model; see the commit's `Real-Model-Verify` trailer.
