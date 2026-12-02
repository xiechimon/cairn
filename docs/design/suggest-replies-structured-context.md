# Suggest replies bounded tool summaries — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Include up to 3 bounded single-line `recentTools` summaries (`tool`, `status`, `summary` <= 160 code points) from the latest turn in `requestSuggestedReplies` alongside the 4-message `conversation` slice and updated `SUGGEST_REPLIES_ASK` instructions | Passing `openingGoal`, full conversation history, tool schemas/definitions, older-turn tool results, or switching the default prediction model | `apps/server/src/coordinator/runtime/suggest-replies.ts`, `docs/design/coordinator-quick-replies.md` | `apps/server/test/coordinator/suggest-replies.test.ts` |

## User scenario

Newcomer first: someone who installed Cairn today asks their Coordinator to check a failed build or create a task; the Coordinator runs a tool and gives a short reply (such as “Checked, it failed — details are on the task page”). The user clicks or ignores the 1–3 quick-reply chips that appear under that message. No extra accounts, keys, settings, or storage are added (everything rides the existing `quick_replies` system row and configured Coordinator model). When a tool call fails or returns long text, `recentTools` forwards only up to 3 compact single-line summaries (<= 160 code points each) from the latest turn under the 16 KiB pre-dispatch payload limit; if the prediction call fails, times out, or exceeds the 16 KiB budget, no chips appear and the completed Coordinator reply stays intact.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Latest turn includes 1–3 `toolResult` rows followed by a brief assistant reply | Suggested replies use concrete tool facts instead of blind generic questions | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Latest turn includes >3 or >160-char `toolResult` rows (including multiline or 10k-char output) | At most the newest 3 summaries from the latest turn are sent, collapsed to single line <= 160 code points, staying within 16,384 UTF-8 bytes | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Older turns (before the latest user message) have `toolResult` rows | Older tool results are omitted completely; only latest-turn `toolResult`s appear in `recentTools` | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Latest-turn `toolResult` is empty or image/non-text only | Emits `"(empty)"` summary or cleanly skips crashing; image-only conversations still do not dispatch | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Original `messages` array passed to `requestSuggestedReplies` | Input array is read-only and never mutated across runs | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
