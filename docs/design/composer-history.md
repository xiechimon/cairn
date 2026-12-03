# Composer history and undo after send — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Cmd+Z in the empty composer right after a send brings the sent text back; Cmd+Shift+Z clears it again. The message stays sent. | Unsending or editing a sent message; undo across a reload | `apps/web/src/overlay/plain-text.ts`, `apps/web/src/overlay/plain-editor.tsx` | `apps/web/test/plain-text.test.ts` |
| 2 | The server lists the owner's last 100 distinct typed Coordinator messages across every Coordinator conversation of the team, newest first | Task-thread messages (their rows do not record which member sent them), agent and synthetic messages, other members' messages | `apps/server/src/services/composer-history.ts`, `apps/server/src/routes-drafts.ts`, `packages/shared/src/composer-history.ts` | `apps/server/test/composer-history.test.ts` |
| 3 | ↑ in an empty Coordinator composer (caret on the first line) walks back through that list plus what was just sent; ↓ (caret on the last line) walks forward and ends on the draft it left; editing a recalled message ends the walk | A history picker or search; ↑ inside a typed draft; the task composer | `apps/web/src/overlay/composer-history.ts`, `apps/web/src/overlay/composer-wire.ts`, `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/api/hooks.ts` | `apps/web/test/composer-history.test.ts` |

## User scenario

A newcomer sends "ship the relay fix" to the Coordinator, notices a typo, and presses Cmd+Z: the text is back in the composer to fix and send again. Later they want to repeat an earlier request: in the empty composer they press ↑ and the last thing they sent appears, ↑ again walks further back through their last 100 messages from any Coordinator conversation, and ↓ walks back down to the empty composer. No account or key is involved; the list comes from messages the server already stores. If the list fails to load, ↑ only recalls what was sent in this session.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Send, then Cmd+Z, then Cmd+Shift+Z | The sent text comes back, then the composer is empty again | `apps/web/e2e/composer-history.spec.ts` | this change |
| The composer first loads a saved draft | Cmd+Z does not undo the load into an empty field | `apps/web/test/plain-text.test.ts` | this change |
| ↑ past the oldest entry, ↓ past the newest | ↑ stays on the oldest; ↓ returns the draft that was there before the walk | `apps/web/test/composer-history.test.ts` | this change |
| ↑ while a draft is typed | Nothing is replaced; the caret moves as usual | `apps/web/e2e/composer-history.spec.ts` | this change |
| Editing a recalled message, then ↑ or ↓ | The walk has ended; the edited text stays | `apps/web/e2e/composer-history.spec.ts` | this change |
| The same text sent several times, blank and non-text messages | Listed once, at its newest position; blanks and cards are skipped | `apps/server/test/composer-history.test.ts` | this change |
| Another member of the team | Never sees my history, nor I theirs | `apps/server/test/composer-history.test.ts` | this change |
| More than 100 messages | Only the newest 100 are listed | `apps/server/test/composer-history.test.ts` | this change |
| A team the user is not in | The request is refused with an error | `apps/server/test/composer-history.test.ts` | this change |
