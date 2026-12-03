# Whole question cards from scattered tool arguments — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every replay-safe Coordinator tool (today ask_user, the only tool whose list items have required fields) repairs its arguments before validation: list items that are each missing required fields and share no key are joined into whole items, and an unknown key that can only be one item of exactly one list on the same object goes back into that list | Tools with side effects (not replay-safe) are not repaired; schemas that set additionalProperties false are never repaired; arguments the schema accepts and fragments that do not add up to whole items are left untouched; the runner-harness ask path is unchanged | `packages/shared/src/tool-args-repair.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/tool-args-repair.ts` | `apps/server/test/coordinator/tool-args-repair.test.ts` |
| 2 | A response that repeats the same ask_user call opens one question card instead of one per copy | Calls to other tools and differing ask_user calls keep their own handling | `apps/server/src/coordinator/runtime/tools.ts` | `apps/server/test/coordinator/tool-args-repair.test.ts` |

## User scenario

A newcomer tells the Coordinator "ask me to pick A or B". On 2026-12-03 the production model sent the question as three list items, one field each, with the second option written beside the options list. Every call was refused, and the retry produced a card with one choice. Now the arguments are put back together, so the card shows both options and the answer reaches the Coordinator. No new account, key or storage is involved; malformed arguments that cannot be repaired are still refused with the usual validation error.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Question fields split across list items and the second option beside the list | One question card with both options | `apps/server/test/coordinator/tool-args-repair.test.ts` | this change |
| Well-formed arguments, or fragments that do not add up to whole items | Arguments untouched; validation refuses the bad ones as before | `apps/server/test/coordinator/tool-args-repair.test.ts` | this change |
| The same ask_user call repeated four times in one response | One question card, not four | `apps/server/test/coordinator/tool-args-repair.test.ts` | this change |

## Real-model verification

Run on a verify-cairn live stack with a custom OpenAI-compatible provider added through the Settings UI, backed by the host opencode login and model opencode-go/iceman-contributor-free through the behavior shim bridge. The owner message asked the Coordinator to make a choice between PostgreSQL and SQLite; the question card arrived whole with both options, and answering SQLite reached the model, which replied that SQLite was picked. The shim turns the model text into tool calls, so the scattered shape itself did not reproduce; this proves a whole real-model ask_user card through the product chain with the repair in place.
