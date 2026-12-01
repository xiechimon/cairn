# Coordinator speaks first — plan, 2026-12-01

Owner decision (2026-12-01, verbatim): `「不要这样：长时间无回复（比如 90 秒）只给一句通用的「这条消息我收到了，还在处理，稍后回复」…我们不允许长时间不回复，必须第一时间回复用户」`; `「我的意思是通过prompt限制」`; `「我怕老是重发请求会导致乱七八糟的，只改prompt」`. This change is prompt-only: the current prompt says "say what is happening" but does not make that line come before the first tool call. The new wording makes the first visible line a hard requirement, says a delivery tick is not a reply, and names a slow tool in that line. Automatic request resends, stream timeouts and model fallback stay out of scope.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The Coordinator's first visible output in every user turn is one or two sentences, before the first tool call; a web delivery tick no longer counts as a reply; a tool expected to be slow is named in that line. The talking rule keeps "do not narrate" but no longer contradicts the first line. | Transport retries, idle deadlines, model fallback, UI changes, `notify_user` behavior, task turns. | `apps/server/src/services/chief.ts` | `apps/server/test/coordinator/responsiveness.test.ts` |

## User scenario

Someone who installed Cairn today opens the Coordinator and sends a request that needs a screenshot and a lookup. Their own message appears at once. Today the Coordinator may call tools or start a long silent generation without a word, so the only feedback is a typing indicator; this happened for seven minutes in production on 2026-12-01. After this change the first thing they see is one or two sentences in their language — what the Coordinator knows or what it is about to check and when it will return — and only then the tool calls and the answer. A slow provider request is unchanged and still provider-bound; this change does not promise to bound it.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A direct question that needs no tools | The answer itself is the first line; no separate acknowledgement is added. | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| A request that needs tools | One or two sentences before the first tool call, then the tool rows and the answer. | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| The web chat already shows a delivery tick | The tick does not replace the first line; the Coordinator still speaks before any tool. | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| A tool expected to take more than a few seconds | The first line names the lookup and says the result follows; no silent spinner. | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| A new user message arrives while a tool runs | The new message is answered first at the next step, then the earlier work continues. | `apps/server/test/coordinator/barge-in.test.ts` | later: unchanged behavior |
| The provider request produces no events at all | Silence continues until the provider or SDK returns; this change does not bound it. | `apps/server/test/coordinator/responsiveness.test.ts` | later: transport idle guard, not approved |
