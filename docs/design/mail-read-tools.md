# Mailbox search and read for the Coordinator — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | While an IMAP mailbox is `watching` or `degraded`, the Coordinator is offered `connector_cairn-mail__search` and `connector_cairn-mail__read` next to `send` | Gmail OAuth provider, folders other than INBOX, attachments, flags (nothing is marked read) | `apps/server/src/services/connector-broker.ts`, `packages/shared/src/agent-text.ts` | `apps/server/test/mail-imap.test.ts` |
| 2 | Search and read open a short read-only IMAP session with the account's sealed password, return fenced one-line-header results, journal the call, and are refused in a mail-woken turn | Reusing the IDLE connection, caching results, client-side matching when a server ignores a search key | `apps/server/src/services/mail-imap.ts`, `apps/server/src/services/connector-broker.ts`, `apps/server/src/services/machine-relay.ts` | `apps/server/test/mail-imap.test.ts` |

## User scenario

An owner connected QQ Mail in Settings weeks ago and now asks the Coordinator "find the CloakBrowser license key mail". Before this change the Coordinator only had `connector_cairn-mail__send` and could not look at the inbox, so it had to open the owner's browser. Now it calls `connector_cairn-mail__search` with `query: "CloakBrowser"`, gets uid, date, sender and subject of matching mail (also mail older than the connection), calls `connector_cairn-mail__read` with the uid, and quotes the key back. Nothing new to set up: it uses the IMAP authorization code the owner already saved. When the saved code stops working, the tool says to reconnect the mailbox in Settings. Prior art: `docs/research/mail-read-tools-2026-12-03.md`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Search word with a line break in the middle | 400 "must be one line" before any IMAP session | `apps/server/test/mail-imap.test.ts` | this change |
| No mailbox connected | No mail read tools offered; a stale call fails with 409 "no mailbox is connected" | `apps/server/test/mail-imap.test.ts` | this change |
| Mail-woken turn calls search or read | 403 before any IMAP session or card; the model is told the owner can ask in their own message | `apps/server/test/mail-imap.test.ts` | this change |
| Owner turn reads a mail carrying instructions | Sender, subject and body arrive as `> ` quoted lines inside the mail fence | `apps/server/test/mail-imap.test.ts` | this change |
| Line break or control character in a sender, recipient or subject | Collapsed to one line; no forged result line or header | `apps/server/test/mail-imap.test.ts` | this change |
| Server refuses the IMAP command (quoted or standard search), or is unreachable | 502 with the server's NO/BAD reply instead of an empty result, or "could not reach the mail server" | `apps/server/test/mail-imap.test.ts` | this change |
| uid that does not exist | 404 naming the uid and mailbox | `apps/server/test/mail-imap.test.ts` | this change |
| `account` names a mailbox that is not connected | 409 listing the connected addresses | `apps/server/test/mail-imap.test.ts` | this change |
| Saved password rejected | 409 "reconnect the mailbox in Settings", password never echoed | `apps/server/test/mail-imap.test.ts` | this change |
| Search fields to IMAP keys, no criteria | `text`/`from`/`subject`/`since` map to SEARCH keys; no criteria lists the newest mail | `apps/server/test/mail-imap.test.ts` | this change |
| Non-ASCII search word on QQ Mail | imap.qq.com answers the standard `CHARSET UTF-8` literal with unrelated recent mail (seen on the owner's mailbox on 2026-12-03 for a Chinese subject word), so for `*.qq.com` hosts a non-ASCII word is sent as a quoted UTF-8 string, the form imap.qq.com matches; other hosts and ASCII words keep the standard command | `apps/server/test/mail-imap.test.ts` | this change |

## Real-model verification

Run on the owner's production install after this lands: the owner's own Coordinator model and QQ mailbox, through owner messages asking for the CloakBrowser license mail and for mail whose subject contains a Chinese word. The result, including whether imap.qq.com matches non-ASCII subject search, is recorded here in a follow-up commit with a `Real-Model-Verify` trailer.
