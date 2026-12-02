# Model routing and providers UI redesign — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Split Settings → Models (`/app/settings/routing`) with top `SettingsSegmented` tabs (`服务商 (N)` \| `路由与常用`), preserving `?tab=routing`, `#frequent-models`, and `#route-*` deep links and removing the detached top-right `+ 添加服务商` button. | Reordering Coordinator / Frequent models card layout internals or changing routing rule APIs. | `apps/web/src/resources/model-routing-page.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/providers-ui-redesign.test.ts` |
| 2 | Move `+ 添加服务商` into the left provider list footer and empty state; suppress healthy `ok`/`off` row status glyphs so only actionable states show; show distinct `accountName` on row line 2, omit redundant type-and-model-count subtitles (`底下这些多余了，都删掉`), and hide drag grips at rest until hover/focus/drag. | Sorting persistence protocol, upstream model sync, and add-provider wizard fields. | `apps/web/src/components/providers/provider-panel.tsx`, `apps/web/src/components/empty-state.tsx`, `apps/web/src/resources/providers-page.tsx`, `apps/web/src/resources/subscription-detail.tsx` | `apps/web/test/providers-ui-redesign.test.ts` |
| 3 | Replace the duplicate credential card / inline key & name fields and bottom `SettingsDangerZone` with inline header rename and a shared `···` `ProviderMoreActionsMenu` (`更换凭据` dialog and `移除`); align model items in a full-width single-column `divide-y` list and fold duplicate quota headings into one section title. | Server credential storage, backend key sync across providers, and model check engine logic. | `apps/web/src/resources/provider-editors.tsx`, `apps/web/src/resources/subscription-detail.tsx`, `apps/web/src/resources/subscription-quota.tsx` | `apps/web/test/subscription-relogin.test.ts` |
| 4 | Silence healthy online runner summary copy when all online runners are signed in, and switch Antigravity remote runner login list to a compact summary with a searchable popover when 3 or more online runners need sign-in. | Antigravity desktop OAuth protocol, runner daemon login command, and server token push. | `apps/web/src/resources/subscription-detail.tsx`, `apps/web/src/resources/antigravity-subscriptions.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/providers-ui-redesign.test.ts` |

## User scenario

An owner opens Settings → Models to manage multiple team subscriptions and API-key providers alongside ten or more online runners. They see the two-pane `服务商` tab first: clean left-rail rows show only actionable alerts and secondary account labels with `+ 添加服务商` anchored at the bottom of the list; the detail pane opens with inline-rename title, `验证` and a `···` menu holding `更换凭据` and `移除`, one unified quota section, quiet healthy runner status (expanding into a searchable runner popover only when 3+ online runners lack login), and single-column model rows; switching to `路由与常用` shows Coordinator, frequent models, and the routing graph.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Non-actionable provider status (`ok` or `off`) vs `warn`/`fail`/`cooling`/`exhausted`/`expired` | Healthy or idle rows show no status mark (`?` or `✓`) and no `订阅 · N 个模型` / `自定义端点 · N 个模型` / `API key · N 个模型` subtitle (`provider-subtitle`), keeping focus on actionable states and distinct line-2 `accountName`. | `apps/web/test/providers-ui-redesign.test.ts` | this change |
| All online runners signed in vs `>= 3` online runners unsigned | All-signed-in online runner summary hides (`label: null`); `>= 3` unsigned online runners switch from inline list to searchable popover (`popover`). | `apps/web/test/providers-ui-redesign.test.ts` | this change |
| Replacing credentials or removing a provider/subscription after card & danger-zone removal | Both `更换凭据` (opening modal dialog) and `移除` sit inside `provider-more-actions` (`···`) while connection fingerprint state clearing still resets stale model checks. | `apps/web/test/provider-check-state.test.ts` | this change |
| Deep links to `#frequent-models`, `#route-*`, or `?tab=routing` | Settings → Models automatically switches to the `路由与常用` tab and scrolls/focuses the rule graph instead of hiding it behind default `服务商`. | `apps/web/test/providers-ui-redesign.test.ts` | this change |
| Subscription re-login and runner login states in left rail and detail | Re-authentication prompts surface only when needed and menu actions stay consistent across Claude, Devin, and Antigravity. | `apps/web/test/subscription-relogin.test.ts` | this change |
| End-to-end keyboard navigation, visual baselines, and mobile stacking at 390px | Master-detail collapses vertically cleanly without horizontal overflow and tabs remain keyboard-accessible via `aria-checked`. | `apps/web/e2e/providers-model-routing.spec.ts` | later: ci e2e sweep |
