# Subscription quota summary — plan, 2026-12-03

> Prior art: [subscription-quota-summary-2026-12-03.md](../research/subscription-quota-summary-2026-12-03.md). Owner decision (2026-12-03): the owner picked the thin-bar variant of the v2 prototype and approved every listed recommendation. He had asked that the Antigravity row read like the Claude row, default to the weekly allowance instead of the tightest window, drop the extra refresh button, give every row the same format, and stop showing a meaningless API line.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | List rows: one fixed-width summary per quota-reading subscription (pool name, weekly remaining, 2px bar), `HH:MM 恢复` for a pool whose window is exhausted, `暂无读数` for an unread quota, a skeleton while the first read runs, the exhausted mark only when every pool is out, a reserved status slot, `按量计费` under API-key rows, one row height for every provider row, a 22rem list column | Detail layout, refresh control, server routes, Devin and ChatGPT quota reads | `apps/web/src/resources/quota-pools.ts`, `apps/web/src/resources/subscription-quota.tsx`, `apps/web/src/resources/providers-page.tsx`, `apps/web/src/components/providers/provider-panel.tsx` | `apps/web/test/quota-pools.test.ts`, `apps/web/test/provider-display.test.ts` |
| 2 | Detail: windows grouped per pool, weekly before five-hour, reset time at the right; the section header shows `N 分钟前更新` with a refresh icon that forces one read of that subscription, with reading, updating, just-updated and runner-offline states | List rows, background polling, new quota sources | `apps/web/src/resources/subscription-quota.tsx`, `apps/web/src/resources/subscription-detail.tsx`, `apps/server/src/routes-resources.ts`, `apps/server/src/services/claude-subscriptions.ts` | `apps/web/test/provider-display.test.ts`, `apps/server/test/claude-subscriptions.test.ts` |

## User scenario

Someone who connected an Antigravity subscription through their own computer and a Claude subscription opens Settings → Models → Providers to decide where the next task should run. Each subscription row shows its pools with the same type and width: Antigravity lists Gemini and Claude / GPT, Claude lists All models, each with this week's remaining share and a thin bar. When the Claude / GPT five-hour window is used up, that pool says when it comes back while Gemini keeps its weekly share and the row shows no exhausted mark, because Gemini can still run. They need no new account, key or payment; Cairn reuses the readings it already stores. When nothing has been read yet the pool says `暂无读数` (`No reading` in English), never 0%. Every row in the list is the same height, whether it has one pool, two pools or none, and whether or not an account line sits under the name. API-key rows say `按量计费` under the name and show no quota.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Antigravity reports four windows with the Claude / GPT five-hour window tighter than weekly | Each pool reads its weekly window, never the tightest one | `apps/web/test/quota-pools.test.ts` | this change |
| One pool's five-hour window is exhausted | That pool reads `18:00 恢复`; the other pool keeps its weekly share; no exhausted mark, the status slot stays reserved | `apps/web/test/provider-display.test.ts` | this change |
| Every pool is out, for two pools and for the single Claude pool | Each pool shows its recovery time and the row shows the exhausted mark with `额度用尽` in its name | `apps/web/test/provider-display.test.ts` | this change |
| Enabled quota-reading subscription with no reading yet | One `暂无读数` per expected pool in the final row shape, never `0%`; English says `No reading`, not a word that reads as nothing left | `apps/web/test/provider-display.test.ts` | this change |
| Disabled or expired subscription, with or without stored windows; Devin or API-key Antigravity subscription | No summary and no exhausted mark derived from pools | `apps/web/test/provider-display.test.ts` | this change |
| One-pool, two-pool and API-key rows side by side, with and without an account line, at 1440px and 390px | Every row is the same height and the summary stays inside its row | `apps/web/e2e/providers-account-rows.spec.ts` | this change |
| Long names, 390px, light and dark | Name truncates, values never clip, no horizontal scroll, AA contrast for the pool text | `apps/web/e2e/providers-account-rows.spec.ts` | this change |
| Detail lists each pool with weekly, then five-hour, reset time right-aligned | Pool headings with their windows in one order | `apps/web/test/provider-display.test.ts` | later: slice 2 |
| Refresh pressed while the runner is offline | `执行机离线，未能更新` with the refresh icon; old readings stay | `apps/web/test/provider-display.test.ts` | later: slice 2 |
| Refresh pressed within the fresh window | The server reads again instead of returning the cached reading | `apps/server/test/claude-subscriptions.test.ts` | later: slice 2 |
