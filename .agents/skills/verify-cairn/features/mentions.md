# @mentions (composer, #311/#327)

Users reference entities (skill, project, machine, plus files) in a composer by typing `@` in its text field, which opens the inline completion (`.mention-inline`) grouped by kind. The textarea shows the chosen mention as `@label`; the text that is sent keeps the wire token — e.g. `[名](skill:{id})` or `[名](project:{id})`. Tasks never appear in `@` and typing `#` opens no picker (owner decision 2026-11-22: users name tasks in words); messages already stored with `[#n](todo:<id>)` still render as task title words in `Segments`. The former toolbar `提及` button, the five-group picker dialog and the slash-command menu were removed (a leading `/` is plain text); the new-task dialog has no mention route.

## Sub-features

- `mention-inline-at` typing `@` in the composer field opens the inline completion, filtered by `@partial`; Enter/click inserts, Esc closes; typing `#` opens nothing and tasks never appear in `@`.
- `mention-serialization` the composer field shows `@label`; the sent text carries `[名](skill:{id})` / `[名](project:{id})` / `[名](machine:{id})` or bare file path.
- `mention-render-back` after submitting, the execution surface / detail spec rendering parses the token back into a chip or task word (`Segments` component).

## How to get to it (user POV)

- The composer (detail page run / confirm surfaces, chief drawer): type `@` in the composer field.
- Driving (`vp.mjs list mentions` lists all cases and usage):
  - `node .claude/skills/verify-cairn/scripts/vp.mjs drive mentions mention-inline -- <todoId>`: types `@` in the detail composer, picks the first row and checks the `@label` display.

## Driving it with verify-cairn

Preconditions:

1. `launch.mjs` brings the isolated stack up, `doctor.mjs` fully PASS. Mentions are pure UI + text serialization, no daemon needed.
2. The live surface needs referenceable entities: seed at least one agent (`POST /api/teams/{t}/agents`) and a todo in an editable phase (`setup-review-seed.mjs`).

- **How to run.** `node <skill>/scripts/drive-mentions.mjs <todoId>`.
- **Truth.** After submitting, `GET /api/todos/{id}`'s spec or the conversation message content contains the serialized token (`[名](skill:` / `[名](project:` / `[名](machine:`); legacy stored `[#n](todo:<id>)` still renders as a task word.

## Gotchas

- The serialization format is a text convention (`[名](agent:{id})`), not a structured field; there is no server-side mention table.
- The inline `@` completion exists only on the live editable composer surface (the fixture static div has no editable field).
- Read the draft with `inputValue()` and expect `@label`, not the wire token.
