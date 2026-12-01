# A task's file opens beside that task — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Opening a file from a task conversation records that conversation as the file's origin in the artifact link (`artifactFrom`), cleared when the panel closes or another file opens from elsewhere | Which files a task may produce, attachment upload, version history | `apps/web/src/board/artifact/artifact-route.ts`, `apps/web/src/board/file-pane.ts`, `apps/web/src/board/artifact/artifact-host.tsx`, `apps/web/src/board/side-chat.tsx` | `apps/web/test/artifact-beside-thread.test.ts` |
| 2 | At 1100px and wider the task conversation the file came from keeps the chat column and the Coordinator conversation steps aside; closing the file returns the task conversation to exactly where it was | Any width-dependent redesign of the tasks list, the sidebar or the made panel | `apps/web/src/board/artifact/artifact-panel.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/routes/board-page.tsx` | `apps/web/test/artifact-beside-thread.test.ts` |

## User scenario

Someone installed Cairn this week and asked for a landing-page mockup. The task finished and its conversation holds the page card. They open the task, click the card, and the page opens in the panel on the right. The conversation they were reading must stay in the chat column — the Coordinator conversation belongs to the front page, not to the task they are in the middle of. Until this change the task conversation disappeared the moment the file opened, so the only page left behind the file was the Coordinator home, and they had to close the file to remember what the task said.

Accounts, keys and payments: none. The file is the task's own attachment; nothing new is stored, and the origin lives only in the URL, so a reload of the same link shows the same two columns. If the file fails to load, the panel says so next to the task conversation, which stays readable.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A file opened from a task conversation, window 1100px or wider | The task conversation keeps the chat column and the file sits to its right; the Coordinator conversation is not shown | `apps/web/test/artifact-beside-thread.test.ts` | this change |
| A file opened from the Coordinator conversation while a task conversation is also open | The Coordinator conversation stays the column beside the file; the task conversation is untouched | `apps/web/test/artifact-beside-thread.test.ts` | this change |
| The same link reloaded, or the panel closed and opened again | The origin is in the URL, so the columns come back in the same places; closing clears it | `apps/web/test/artifact-beside-thread.test.ts` | this change |
| A window narrower than 1100px | Unchanged: the panel covers the conversation with its back control | `apps/web/test/artifact-beside-thread.test.ts` | this change |
| Full screen on the file | Both conversations hide; leaving full screen restores the task conversation column | `apps/web/test/artifact-beside-thread.test.ts` | this change |
