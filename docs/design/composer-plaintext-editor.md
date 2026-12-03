# Composer on a plain-text editable field — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A plain-text edit model: every edit the browser asks for (typing, line break, deletes, paste, drop, autocorrect, undo, redo) becomes a new string and caret, with its own undo history, so the field holds one text node and its text is the draft | Rich text, formatting commands, collaborative editing, a third-party editor package | `apps/web/src/overlay/plain-text.ts` | `apps/web/test/plain-text.test.ts` |
| 2 | `PlainEditor`: a `contenteditable="plaintext-only"` field that renders the draft, applies the model on `beforeinput`, lets IME composition write the DOM and reads it back, keeps the caret when it regains focus, and scrolls the caret into view | The mirror, mention completion and list rules, which stay in their own modules | `apps/web/src/overlay/plain-editor.tsx` | `apps/web/e2e/chief-composer-list.spec.ts` |
| 3 | Both composers (Coordinator and task) move from `<textarea>` to `PlainEditor`, with no textarea fallback; the auto-grow effect goes, because the field grows with its content up to its max height; type-to-compose, attachment focus and composer refs follow | Other textareas (memory panel, secrets, selection reply, thread reply) stay textareas | `apps/web/src/overlay/composer-wire.ts`, `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/detail/composer.tsx`, `apps/web/src/overlay/hotkeys.ts`, `apps/web/src/overlay/composer-attachments.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/chief/chief-conversation.tsx` | `apps/web/e2e/composer-inline-mention.spec.ts` |
| 4 | The list hang returns: field and mirror both carry `text-indent: <widest marker> hanging each-line`, which a div honours, so wrapped list lines start past the marker and every mirror glyph sits on the caret offset of the same character | Bubble lists, which already hang | `apps/web/src/overlay/mention-highlight.tsx`, `docs/design/surfaces/conversation.md` | `apps/web/e2e/chat-text-column.spec.ts` |
| 5 | Every e2e spec that read the composer as a textarea (`toHaveValue`, `inputValue`, `selectionStart`, the textarea value setter) reads it through `e2e/plain-field.ts` and drives IME through real CDP composition | Specs of fields that stay textareas | `apps/web/e2e/plain-field.ts`, `apps/web/e2e/mirror-glyphs.ts` | `apps/web/e2e/composer-wire-reject.spec.ts` |

## User scenario

Someone who installed Cairn today opens the Coordinator, types `1. 你好` with a Chinese input method, presses Shift+Enter and keeps writing a long second item. The composer continues the list with `2. `, the caret sits right after `2. `, and when the second item wraps, the wrapped part starts under its text, not under the number. Nothing changes in what they must know, no account, key or storage is involved, and the draft is still kept per thread the way it was. The same holds in the task composer. If the browser offers an edit the field does not understand (a formatting shortcut such as Cmd+B), nothing happens to the text; undo and redo walk back through what they typed, including list continuation and inserted mentions.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Typing, Backspace, Delete, word and line deletes | The text changes as in a textarea; the field stays one text node | `apps/web/test/plain-text.test.ts` | this change |
| Shift+Enter at the end, and a trailing newline | A new empty line with the caret on it; the stored draft ends with one `\n`, not two | `apps/web/test/plain-text.test.ts` | this change |
| Undo and redo (Cmd+Z, Cmd+Shift+Z, Edit menu) | Steps back through typed runs, list continuation and inserted mentions; nothing to undo does nothing | `apps/web/test/plain-text.test.ts` | this change |
| Paste of rich text from a web page | Only its plain text lands, at the caret, with newlines kept | `apps/web/test/plain-text.test.ts` | this change |
| Paste of files or screenshots | Attachments upload as before, no text inserted | `apps/web/e2e/composer-paste.spec.ts` | this change |
| Chinese IME composition, commit, cancel, Enter while composing | Composing text shows under the caret; Enter commits instead of sending; a list number is not drawn on a line whose marker is still being composed | `apps/web/e2e/composer-wire-reject.spec.ts` | this change |
| `1. 你好`, Shift+Enter, long second item, Shift+Enter, third item | `2. ` and `3. ` continue; the caret sits after each marker; wrapped lines hang past the widest marker; every glyph the mirror draws sits on its caret | `apps/web/e2e/chief-composer-list.spec.ts` | this change |
| Backspace right after an empty continued marker | The marker goes, as before | `apps/web/e2e/chief-composer-list.spec.ts` | this change |
| Mention chip mid-line on a continued list item | The chip and the text after it draw where the caret puts them | `apps/web/e2e/composer-inline-mention.spec.ts` | this change |
| Empty field | The placeholder shows; it hides on the first character | `apps/web/e2e/chief-composer-tools.spec.ts` | this change |
| Long draft | The field grows to its max height, then scrolls and keeps the caret in view | `apps/web/e2e/chat-text-column.spec.ts` | this change |
| Focus by Tab, type-to-compose, the attachment strip or a parent ref | The caret returns to where it was, or to the end of the draft | `apps/web/e2e/attachment-strip.spec.ts` | this change |
| Send, failed send, draft restored on thread switch or reload | Sent text clears and Cmd+Z brings it back into the composer (owner decision 2026-12-03, `docs/design/composer-history.md`); a failed send keeps the text; a switched thread shows its own draft | `apps/web/e2e/composer-wire-reject.spec.ts` | this change |
| Read-only composer | Text can be selected and copied but not edited | `apps/web/e2e/chief-composer-tools.spec.ts` | this change |
| Safari and the desktop app's WebKit, iOS PWA autocorrect and dictation | Same model; autocorrect replacements arrive as `insertReplacementText` and apply through it | `apps/web/test/plain-text.test.ts` | this change |
