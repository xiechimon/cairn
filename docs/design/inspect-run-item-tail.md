# Surface Redacted resultTail in inspect_run Item Response — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Return `resultTail` (redacted last `<= 700` chars when stringified tool result exceeds `700` chars, else `null`) at the top of `inspectRunItem` (before `item`), so spillover truncation at 1,500 chars never hides the buried tail error. | Changing spillover byte thresholds (`read_result`), `run-trace` storage, or `eval/**` files. | `apps/server/src/services/inspect-run.ts` | `apps/server/test/inspect-run.test.ts` |

## User scenario

When a build fails after repeating hundreds of `INFO` lines and the Coordinator calls `inspect_run(id, itemId)` to inspect the truncated trace item, Cairn's relay caps inline tool responses at 1,500 chars before spilling to `read_result`. Surfacing `resultTail` near the top of the `inspect_run` item JSON guarantees the tail error line (`FATAL_MIGRATION_ERR`, stack trace, etc.) is immediately visible on page 1 without requiring extra `read_result(offset)` pagination calls.

## Edge cases

| Edge case | What the caller sees | Proving test | Slice/Status |
|---|---|---|---|
| Tool item result exceeds `700` chars and has trailing fatal line + secret | `itemRes.resultTail` holds the redacted trailing `<= 700` chars within the first `1,500` chars of `JSON.stringify(itemRes)` and omits secrets | `apps/server/test/inspect-run.test.ts` | this change |
| Non-tool item or short result (`<= 700` chars) | `resultTail` is `null` cleanly | `apps/server/test/inspect-run.test.ts` | this change |
