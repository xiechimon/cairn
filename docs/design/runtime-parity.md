# Runtime parity — every runtime answers the same ten questions — plan, 2026-11-29

Owner (2026-11-29): "Why do some subscriptions show quota while others do not?" "Can we not query all of them?" "Sweep the boundary cases so this cannot happen again."

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One typed parity table in shared code: every runtime and every subscription preset declares all nine matrix columns (quota, isolated home, sign-in carry-over, owner MCP, model list, failure cause + action, quota wait/fallback, task runtime, Coordinator), with an owner on every gap. The Add provider list reads the same subscription group list, so a new subscription preset without a parity row fails the guard. | Behaviour of any runtime; the two owned-elsewhere areas stay declared as `external` rows | `packages/shared/src/runtime-parity.ts`, `packages/shared/src/records/provider.ts`, `packages/shared/src/records/provider-presets.ts`, `apps/web/src/resources/create-provider-dialog.tsx` | `packages/shared/src/runtime-parity.test.ts` |
| 2 | Quota endpoint answers for every provider row, not only ChatGPT: vendor windows from the first-party usage API where one exists (OpenCode Go meters, OpenRouter key limit), vendor balance where only a balance exists (DeepSeek, Moonshot), and Cairn's own recorded runs otherwise; the response names which one it is. | Devin and Doubao vendor quota (no first-party usage source); runtime HTTP rate-limit headers | `apps/server/src/services/subscription-quota.ts`, `apps/server/src/services/provider-usage.ts`, `packages/shared/src/subscription-list.ts` | `apps/server/test/subscription-quota.test.ts`, `apps/server/test/provider-usage.test.ts` |
| 3 | The usage section shows for every provider and every subscription, labels vendor readings as the vendor's and Cairn counts as Cairn's, and renders a balance reading where the vendor reports a balance. | New page, tab, banner or dialog; providers list badges | `apps/web/src/resources/subscription-quota.tsx`, `apps/web/src/resources/provider-editors.tsx`, `apps/web/src/api/subscription-quota.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/subscription-quota-source.test.ts` |
| 4 | The Coordinator and task usage popover reads the same for every runtime: token totals in k/M/B, engine and model from the turn record, cache hit as the cache-read share, and a vendor that reports only context does not fabricate token counts. A vendor that reports only context no longer fabricates token counts (the Doubao runtime itself was removed by another lane while this landed). | Provider-specific tokenizers; changing how a runtime reports usage upstream | `apps/web/src/api/mappers.ts`, `apps/web/src/board/thread-usage-model.ts`, `apps/daemon/src/backend/acp.ts`, `apps/daemon/src/machine-loop.ts`, `apps/server/src/services/coordinator-steps.ts`, `packages/shared/src/runtime-parity.ts` | `apps/web/test/thread-usage-units.test.ts`, `apps/daemon/test/acp-usage-update.test.ts`, `apps/server/test/step-usage-daily.test.ts` |

## User scenario

Someone adds a provider on the Providers page - ChatGPT, Devin, Doubao, OpenCode Go, Kimi, a DeepSeek key - then opens it to see how much is left. Before this change only Claude, Antigravity and ChatGPT answered, and the others either showed nothing or a read failure, so the owner assumed Cairn could not ask. Afterwards every detail pane has the same quota block: the vendor's own windows or balance when the vendor exposes one (OpenCode Go's five-hour/weekly/monthly meters, an OpenRouter key cap, a DeepSeek or Moonshot balance), otherwise Cairn's own count of runs and rate limits in the last five hours and seven days, labelled as Cairn's record so nobody mistakes it for the vendor's number. No new account, key or storage is involved; a probe that fails silently falls back to Cairn's count instead of an error.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Provider with no key, an expired OAuth login, or a provider id with no vendor probe | The Cairn record of runs, never a read failure | `apps/server/test/subscription-quota.test.ts` | this change |
| Vendor usage endpoint returns 401/403/429/500 or a body that does not match | The Cairn record, no credential in the response, next open retries | `apps/server/test/provider-usage.test.ts` | this change |
| Vendor reports meters only (OpenCode Go) or a balance only (DeepSeek, Moonshot) | Vendor allowance windows or an account balance inside the same block | `apps/web/test/subscription-quota-source.test.ts` | this change |
| A new runtime or subscription preset is added without a parity row | The shared guard test fails, naming the missing id and column | `packages/shared/src/runtime-parity.test.ts` | this change |
| A runtime reports only context used/size, or a turn exceeds a million tokens | The popover keeps the unknown token counts absent instead of showing 0, and round totals read as M rather than a huge k figure | `apps/daemon/test/acp-usage-update.test.ts`, `apps/web/test/thread-usage-units.test.ts` | this change |
| Runtime isolation and owner-MCP-on-real-HOME | Declared in the matrix as owned by the coordinator-browser-proactive lane, not changed here | `packages/shared/src/runtime-parity.test.ts` | later: lane coordinator-browser-proactive |
| ACP initialize failures for ACP runtimes | Declared in the matrix as owned by the acp-no-model-config lane, not changed here | `packages/shared/src/runtime-parity.test.ts` | later: lane acp-no-model-config |
