# Coordinator Quick Replies Structured Outputs — plan, 2026-12-02

Prior art: [coordinator-suggestion-density-2026-11-14.md](../research/coordinator-suggestion-density-2026-11-14.md) and [coordinator-quick-replies.md](./coordinator-quick-replies.md).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Attach provider-native JSON Schema structured output formatting (`output_config.format`, `text.format`, `response_format`, Google/Vertex `config.responseJsonSchema`) with Zod validation and bounded fallback extraction in post-turn quick replies, enforcing Google/Vertex `config.maxOutputTokens <= 256` | Switching quick-reply context back to full-history prompt caching; changing the 4-message × 500-char / 16 KiB cap or the `suggest_replies` tool | `apps/server/src/coordinator/runtime/suggest-replies.ts`, `docs/design/coordinator-quick-replies.md` | `apps/server/test/coordinator/suggest-replies.test.ts` |

## User scenario

Someone who just installed Cairn talks to the Coordinator with whichever built-in provider, subscription or custom relay they configured under `Settings -> Models`, with no extra accounts, billing or toggles required for quick replies. After an idle reply finishes, Cairn makes a bounded short-context side request constrained by native JSON Schema structured outputs so providers return valid `{ replies }` JSON without Markdown fences or wrapper chatter; if a custom relay ignores schema hints or returns invalid JSON, Cairn extracts `{...}` safely with Zod or drops the chips silently without blocking or failing the main reply.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| OpenAI Completions / Responses / Codex / Anthropic native schema wire payloads | Providers receive strict `SUGGEST_REPLIES_JSON_SCHEMA` in `response_format`, `text.format`, or `output_config.format` while obeying the 16 KiB and output-token bounds | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Google Generative AI / Vertex structured output & `config.maxOutputTokens` budget | Google/Vertex receives `config.responseMimeType`, `config.responseJsonSchema`, and `config.maxOutputTokens <= 256` without failing local payload budget enforcement | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Custom relay or unknown API omits schema support or wraps `{ replies }` in prose | Unknown API passes `onPayload` unmodified and `repliesFromModelText` recovers valid `{ replies }` via fallback JSON object slicing and Zod validation | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
| Malformed JSON, non-string array elements, or >32-char entries | Invalid payloads or overlong chips are dropped quietly (`[]`), leaving the completed Coordinator turn clean | `apps/server/test/coordinator/suggest-replies.test.ts` | this change |
