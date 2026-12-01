# Notification body text — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One plain-text transform for Coordinator messages shown outside the chat: attachment tokens become their file name, task reference links become their label, and heading, list, quote, bold and code markers are dropped | Chat bubbles, artifact cards and the Markdown renderer keep their own rendering | `packages/shared/src/notification-text.ts`, `packages/shared/src/index.ts` | `packages/shared/test/notification-text.test.ts` |
| 2 | The notification text the server shows away from the desk (WeChat/Telegram forward, phone push) is plain, built where that text is assembled | The stored snippet stays the Coordinator's own words, because task-link folding parses it | `apps/server/src/services/notification-router.ts` | `apps/server/test/notifications.test.ts` |
| 3 | Notifications stored before this change render plain too, cleaned when the body is built | Notification title, click target and read state are unchanged | `apps/web/src/api/notification-display.ts` | `apps/web/test/notification-body-text.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator for a document. The Coordinator finishes the task and its message carries the deliverable as `![model-picker-context.html](attachment:fnbTMA5JOTJubLB8IUKF-)`. The desktop notification and the in-app banner show that message. Before this change they read the Markdown source, `![model-picker-context.html](attachment:fnbTMA5JOTJubLB8IUKF-)`, and nothing there opens the file; after it they read the two lines the Coordinator wrote, ending in `model-picker-context.html`, and the same file opens from the chat. Nothing to configure, no account or key involved, and a notification with no text falls back to the thread title as before.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Attachment token with a full `teamId/key.ext` path | The file name, no `attachment:` | `packages/shared/test/notification-text.test.ts` | this change |
| Attachment token with a bare attachment id (older stored messages) | The file name, no `attachment:` | `apps/web/test/notification-body-text.test.ts` | this change |
| Token written as a link, `[name](attachment:key)`, or with a key outside the id alphabet | The label, never the token | `packages/shared/test/notification-text.test.ts` | this change |
| Message with headings, list bullets, quotes, bold and inline code | The same words without the markers | `apps/server/test/notifications.test.ts` | this change |
| A Coordinator line that links a task already announced | Still folds into that task's one message, because folding reads the stored snippet | `apps/server/test/notify-once.test.ts` | this change |
| Message with no Markdown at all | Unchanged text | `packages/shared/test/notification-text.test.ts` | this change |
| Notification stored before this change | Cleaned when the body is built | `apps/web/test/notification-body-text.test.ts` | this change |
