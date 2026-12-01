# Composer attachment strip: one slot per file, uploaded together — plan, 2026-12-01

Owner's report (2026-12-01): pasting a second image shows it in front of the first, it flashes and jumps to the back, and uploading several images is slow. His picks, applied as given: a slot never moves, the thumbnail is local from the moment of pasting, and the pasted files upload at the same time. Per-file progress and retry stay out of scope; a failed upload keeps the single toast it has today.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A pasted or picked file holds one strip slot from paste to upload finish, and slots stay in paste order whatever order the uploads answer in | Reworking the strip visual, hover removal, or the failed-upload toast | `apps/web/src/overlay/attachment-order.ts`, `apps/web/src/overlay/pending-attachments.ts`, `apps/web/src/overlay/composer-wire.ts`, `apps/web/src/overlay/composer-attachments.tsx`, `apps/web/src/detail/composer.tsx`, `apps/web/src/chief/composer-surface.tsx` | `apps/web/test/attachment-order.test.ts` |
| 2 | Every file of one paste starts uploading at once instead of waiting for the previous one | Per-file progress, cancel, retry, upload concurrency cap | `apps/web/src/overlay/composer-wire.ts` | `apps/web/e2e/attachment-strip.spec.ts` |
| 3 | The finished tile paints the thumbnail already on screen instead of downloading the file back from the server | Caching thumbnails after the composer unmounts, or after a reload | `apps/web/src/board/file-tile.tsx`, `apps/web/src/overlay/composer-attachments.tsx` | `apps/web/e2e/attachment-strip.spec.ts` |

## User scenario

Someone who just installed Cairn pastes two screenshots into a task's composer. Both thumbnails have to appear where they pasted, in the order they pasted, and stay there: the first stays left of the second while it uploads, and neither slides to another row when it finishes. Today the strip draws every still-uploading file ahead of every finished one, so the second screenshot appears in front of the first, then swaps to the back when its upload answers; the two files also upload one after another, so the wait doubles, and the finished tile downloads the image again from the server, so it flashes empty before it paints. The fix keeps the local file as the thumbnail, uploads the pasted files together, and gives each file one slot from the paste to the finish. Nothing is asked of the user, no account, key or storage changes, and a failed upload shows the same toast and an error tile in the file's own slot.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Two pastes, the second upload answers first | Both thumbnails stay in paste order; the first file's token lands before the second file's in the sent message | `apps/web/test/attachment-order.test.ts` | this change |
| Two files pasted at once | Both placeholders appear in the same frame, both uploads are in flight together, and each settles into its own slot | `apps/web/e2e/attachment-strip.spec.ts` | this change |
| Upload in flight, an already-finished attachment is removed | The remaining upload keeps its slot after the removal instead of being pushed to another position | `apps/web/test/attachment-order.test.ts` | this change |
| A restored draft that already carries attachment lines | Those lines keep the draft's order and a new paste lands after them, never between them | `apps/web/test/attachment-order.test.ts` | this change |
| Upload fails | The error tile keeps the file's slot, the toast is unchanged, and the draft text survives | `apps/web/e2e/attachment-strip.spec.ts` | later: per-file status and retry (the owner left retry out of this change) |
| Reload or quit in the middle of an upload | The interrupted file is gone with the page and the draft keeps only finished attachments | `apps/web/test/attachment-order.test.ts` | later: per-file status and retry (the owner left retry out of this change) |
