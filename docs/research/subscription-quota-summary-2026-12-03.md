# Prior art: subscription quota summaries in provider lists (2026-12-03)

## Question

Cairn's Settings → Providers list shows one compact `剩 X%` per subscription. For Antigravity, that number is currently the tightest value across four independent windows (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`). Should it instead show a weekly/default pool, or keep several dimensions visible?

## Comparison

| Source | How it does it | Trade-offs | Evidence |
|---|---|---|---|
| OpenBot plan limits | **Measured**: each account row keeps every reported window; a ring draws one concentric arc per window, while detail rows list each window with exact percent and reset time. The scalar `remainingPercent` is the minimum only for sorting/tone, not the only visible reading. Antigravity buckets are grouped by model family: `gemini-*` for Gemini, `3p-*` for Claude/GPT; the 5-hour bucket is primary and weekly secondary. | Preserves multi-dimensional quota in a compact scan view; exact values need detail/hover. A single minimum is still useful as urgency ordering but not as a claim of whole-account availability. | `/tmp/openbot-src/packages/team-client/src/plan-limits.ts`, `/tmp/openbot-src/apps/mobile/src/features/servers/components/plan-limit-ring.tsx`, `/tmp/openbot-src/docs/architecture/providers.md` |
| Claude subscription docs | **Measured**: paid plans have a five-hour session limit and a weekly limit; weekly applies across all models and surfaces. Users can inspect current session and reset time in Settings → Usage. | Weekly is the better long-term budget signal, but a zero five-hour window still blocks immediate work. Hiding five-hour entirely can overstate availability. | https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work ; https://code.claude.com/docs/en/costs |
| Google Gemini / Antigravity docs | **Measured**: Gemini usage refreshes every 5 hours until the weekly limit is reached. Antigravity has time-bound baseline quota and separate model/capacity limits; Cairn's `/usage` fixture groups buckets as `Gemini Models` and `Claude and GPT models`. | The two Antigravity pools are independent capabilities. Mixing them into one number makes a Claude/GPT exhaustion look like Gemini exhaustion. | https://support.google.com/gemini/answer/16275805 ; https://support.google.com/googleone/answer/14534406 ; `apps/daemon/test/antigravity-usage.test.ts` |
| Cairn current implementation | **Measured**: `QuotaMark` picks the single window with maximum utilization across all pools. Since `f5871e4c0`, server-side Antigravity eligibility already evaluates exhaustion per model group (`gemini-*` vs `3p-*`). | The list scalar can contradict routing: Gemini remains runnable while the row says `剩 0%` because `3p-5h` is exhausted. The exhausted glyph has the same problem because it is account-level rather than pool-level. | `apps/web/src/resources/subscription-quota.tsx`, `packages/shared/src/subscription-list.ts`, `apps/server/src/services/step-route.ts` |

## Pattern that fits Cairn

Do not use one unlabeled minimum across independent model pools. The compact row should either:

1. show the pool that matches the user's routing/default model, with its immediate binding window; or
2. show the independent pools separately in a compact form, using weekly values as the scan-level budget and keeping 5-hour/reset detail in the detail panel.

A single static `gemini-weekly` number is simple, but it hides Claude/GPT availability and can overstate immediate availability when the Gemini 5-hour window is empty. A compact two-pool summary is the safer structural direction: it matches the backend's per-group eligibility and avoids pretending that four windows are one scalar.

## Recommendation

Prototype these structural directions before implementation:

- **Main pool weekly**: user-proposed static Gemini weekly summary.
- **Two pools weekly** (recommended): two compact pool rows/bars, weekly by default, no cross-pool minimum.
- **Routed pool tightest**: choose the pool from the model this subscription is expected to serve, then show that pool's tightest current window with an explicit pool label.

Unify the exhausted glyph with the same rule as the compact quota: no minus for one pool's exhaustion while another displayed pool remains usable.

## Code areas if adopted

`apps/web/src/resources/subscription-quota.tsx`, `apps/web/src/resources/providers-page.tsx`, tests in `apps/web/test/provider-display.test.ts`, `apps/web/e2e/providers-account-rows.spec.ts`, `apps/web/e2e/providers-status-marks.spec.ts`, and living docs `docs/design/antigravity-usage-polling.md`.
