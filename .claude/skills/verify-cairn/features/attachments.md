# Attachments (composer + new task, #310/#331)

Users attach files in a composer: click the toolbar `添加附件` button (`button[aria-label="添加附件"]`, a native multi-file trigger) or paste/drop a file -> upload -> the composer shows a ready attachment chip. The token (`![名](attachment:{teamId}/{id}.{ext})` in the current wire format) is kept in the underlying draft and goes with the message / task spec, but it is not shown as an editable text line in the current composer; the executing agent can read the attachment content. Spec source: r9 §3.1/§4 (todos.dev measured wire) plus the 2026-12-06 live wire re-read.

## Sub-features

- `attachment-button` the composer / new-task toolbar `添加附件` button (`button[aria-label="添加附件"]` + Paperclip icon) = a native `<input type=file multiple>` trigger.
- `attachment-upload-wire` file picked/pasted -> two observed application calls (2026-12-06 live): `POST /api/uploads/grant` (200, returns `{uploadUrl: "/api/uploads", grant, key, attachmentId}`) -> `POST /api/uploads/upload` with `FormData(grant, file)` (201); the server validates mime/extension/size, writes `<attachmentsDir>/<storageKey>`, and flips the row ready.
- `attachment-token-inject` after a successful upload the token is injected into the underlying composer draft / spec wire text; the current composer strips token lines out of the editable plaintext and renders them as `[data-testid="composer-attachments"]` chips instead.
- `attachment-submit` the token goes with the message / task spec and lands in the conversation message content / todo.spec.
- `attachment-executable` the executing agent can read attachments (the daemon-side attachment tool enters the worker vocabulary, remoteTools).
- `attachment-dirty-gate` after an attachment token is injected into the spec, the spec being non-empty carries the unsaved-gate dirty bit (#318 gate, wired by #310).

## How to get to it (user POV)

- The detail-page composer toolbar `添加附件` button (run / confirm surfaces).
- The new-task dialog toolbar `添加附件` button (lands in the spec textarea).
- Driving (`vp.mjs list attachments` lists all cases and usage):
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive attachments new-task-and-composer-upload`: upload an attachment in the new-task dialog; pass a todoId after `--` to add the composer path.
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive attachments clipboard-paste -- <todoId>`: clipboard-paste path; the todoId comes from `setup-confirm-todo-seed.mjs`.

## Driving it with verify-cairn

Preconditions:

1. `launch.mjs` brings the isolated stack up, `doctor.mjs` fully PASS.
2. Attachment upload needs the server's upload host reachable (grant -> upload -> token); live surface.
3. Execution-surface reading needs a daemon + worker step (the attachment tool is in the remoteTools vocabulary).

- **How to run.** `node <skill>/scripts/drive-attachments.mjs` runs only the new-task-dialog path (self-sufficient, no daemon/seed needed); `node <skill>/scripts/drive-attachments.mjs <todoId>` additionally runs the composer path (the todo must be in a composer-editable phase, the seed comes from `setup-review-seed.mjs`). Sample files are written into the evidence directory and archived with the PR, so the original bytes are available for comparison.
- **Clipboard-paste path (#729).** Seed first with `node <skill>/scripts/setup-confirm-todo-seed.mjs` (creates the project/todo over REST, then constructs the confirm phase directly in SQLite: done plan step, plan row, JSON transcript rows, todo phase/latestBuildId; the SQLite handle must register `writer-generation.mjs`). Then run `node <skill>/scripts/drive-paste.mjs <todoId>`. The canvas generates a real 24x24 PNG, synthesizes a ClipboardEvent on the contenteditable composer, and asserts 10 truths: confirm precondition, editable draft, grant 200/upload 201 with scope=message and byte size, one ready chip, chip pixels, the token staying out of the editable text, the ready SQLite row, disk bytes equal to the sample, and GET readback equality. It deliberately does not press send: under hc dispatch `POST /api/todos/:id/messages` starts a new hc build rather than executing the legacy confirm revision, so execution is outside this harness-only case. The pre-2026 new-task spec dialog path is gone from the product and is no longer part of the case.
- **Upload path.** composer -> click `button[aria-label="添加附件"]` or paste/drop -> file selection (playwright `setInputFiles`) or synthesized ClipboardEvent -> wait for grant/upload -> the attachment strip shows a ready chip while the editable text stays clean.
- **Truth.** `POST /api/uploads/grant` returns 200; `POST /api/uploads/upload` returns 201; after submitting, the message content / todo.spec contains the attachment token; the SQLite attachment table has a row (#310 migration 0008); the on-disk `<attachmentsDir>/<storageKey>` bytes equal the uploaded sample; `GET /api/attachments/:id` reads back consistently. **Not covered**: the daemon execution surface reading attachments (the worker-step attachment tool) — needs a real daemon + worker step, the script does not drive that surface.

## Gotchas

- The attachment button is a **native file trigger** (`input[type=file]`), playwright uses `setInputFiles`, not click; after selection, onAttachment(files) delegates to the parent component for grant + upload + token injection.
- The upload is two application calls (grant -> same-server upload POST), not the stale separate-host PUT shape; the drive must wait for the ready chip before asserting.
- Composer attachments need a live editable surface (controlled draft, the parent holds state); the fixture static div has no attachment wire.
- The token format `![名](attachment:attachments/{teamId}/{id}.{ext})` is a markdown-image-syntax variant — the execution/rendering surfaces parse it by the attachment: protocol, it is not a real URL.
- **Verification state (2026-09-28)**: this feature was verified by the #331 lane inside a worktree (integration attachments.test.ts, 588 lines + a lane verify run); the evidence was not preserved in the main repo when the worktree was deleted; a main-repo live re-probe is pending (needs the full orchestration of upload host + daemon worker step). The user path was verified from the merged code.
