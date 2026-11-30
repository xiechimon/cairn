# Fallback model chain in Settings — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Pure helpers that turn the ordered fallback list into a PATCH body, keep the saved order, exclude the primary model and models already in the chain, and count usable providers | Server routing storage, the fallback switch order, and the humanized fallback notice (all shipped before this change) | `apps/web/src/components/settings/fallback-chain-model.ts` | `apps/web/test/fallback-chain-model.test.ts` |
| 2 | An ordered fallback editor under each routing rule row the page already renders: add, pointer drag or Space + arrow reorder, remove, optimistic same-frame update, one in-flight save with the last chain queued, rollback and a plain toast on failure; hidden with one provider and no saved chain | Editing session or review rules the page does not render; a thinking level per fallback; a second configuration store; provider changes | `apps/web/src/components/settings/fallback-chain.tsx`, `apps/web/src/components/settings/model-picker.tsx`, `apps/web/src/resources/routing-settings-page.tsx`, `apps/web/src/board/first-run-setup.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/settings-routing.spec.ts` |
| 3 | Fixture states for one provider, one fallback and three fallbacks, used for fixture screenshots and the e2e states | Production data changes, archived or seeded production projects | `apps/web/src/fixtures/scenario-data.ts` | `apps/web/e2e/settings-routing.spec.ts` |

## User scenario

A newcomer installs Cairn, connects two model providers, and picks the Coordinator model in Settings → Models. Today the row offers one model and no way to say what happens when that model is rate-limited or out of quota, so the turn waits or fails even though a second connected model could answer. After this change the row gains an "if unavailable, use" list under the model: they pick models they already connected, drag or use Space and the arrow keys to set the order, and remove one with its X. Saving is immediate; a failed save puts the previous order back and says so. A user with only one provider sees exactly the row they see today.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Only one provider is connected and no chain is saved | No fallback row at all | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Two providers are connected and no chain is saved | The fallback row with only "Add fallback model"; the list appears in the same frame after the first pick | `apps/web/e2e/settings-routing.spec.ts` | this change |
| One, then three fallbacks saved | Rows numbered 1..n in saved order, each naming its model and provider | `apps/web/test/fallback-chain-model.test.ts` | this change |
| Pointer drag reorder | The row lifts with `bg-popover` and `--e2`, settles in the new place, and the PATCH carries the new order | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Keyboard reorder (Space, ArrowDown, Space) | The same new order is announced and saved; Escape puts the row back | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Remove a middle, the last, or an unavailable model | It leaves the list in the same frame; the PATCH carries the remaining order; removing the last saves an empty chain (no backup) | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Save fails (PATCH 500) | The previous chain returns and one toast says the order was not saved | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Two adds 50 ms apart while a save is in flight | Both stay visible; the second save carries the final chain; no press is dropped | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Slow network (400 ms PATCH) | The added row paints within 200 ms and stays put while the request finishes | `apps/web/e2e/settings-routing.spec.ts` | this change |
| A saved fallback is no longer offered (provider removed, model dead) | The row stays visible and says unavailable; it can still be reordered or removed | `apps/web/e2e/settings-routing.spec.ts` | this change |
| A very long model name at 390 px | The name truncates at the end; the picker still opens to the full list; no horizontal scroll | `apps/web/e2e/settings-routing.spec.ts` | this change |
| The user reopens Settings after saving | The saved order loads from `routing-settings` and matches what was saved | `apps/web/e2e/settings-routing.spec.ts` | this change |
| Devin entries round-trip through their wire model | Reordering or removing another entry keeps the Devin entry's thinking level; picking a different model replaces it | `apps/web/test/fallback-chain-model.test.ts` | this change |
| A rule deleted or changed by another tab while the list is open | On error the list returns to the last loaded chain and the user can pick again | `apps/web/e2e/settings-routing.spec.ts` | later: concurrent rule edits |
