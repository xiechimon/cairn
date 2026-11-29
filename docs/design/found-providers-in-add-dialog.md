# Found providers live in Add provider — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Settings → Model → Providers no longer shows a standing "Found N providers on this Mac" card above the list | The import itself (desktop scan, create-or-replace, retest); first-run setup's own import card | `apps/web/src/resources/providers-page.tsx`, `apps/web/src/components/providers/found-providers.ts` | `apps/web/e2e/provider-one-click-import.spec.ts` |
| 2 | The Add provider dialog opens with a "Found on this Mac" group at the top of its provider list; each row (mark, name, source, Import or Update key) imports with one click through the existing import, closes the dialog, selects and retests the provider; imported rows leave the group and an empty group is not rendered | New components or tokens; ids Cairn cannot import (they are not offered); browser builds without the desktop bridge | `apps/web/src/resources/create-provider-dialog.tsx`, `apps/web/src/resources/add-provider-flow.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/provider-one-click-import.spec.ts` |

## User scenario

Someone who already uses OpenCode or Pi opens Cairn's desktop app and goes to Settings → Model → Providers. The page shows only their providers. When they press Add provider, the dialog's list starts with "Found on this Mac": one row per key Cairn found in OpenCode or Pi on this Mac, such as "DeepSeek · from OpenCode · Import". One click imports it the same way the old card did, the dialog closes, the new provider is selected and tested once, and the list row shows its check mark or the failure sentence. Opening Add provider again no longer lists that row. A browser-only Cairn, or a Mac with nothing to import, shows the dialog exactly as before. The owner asked for this placement: "Shouldn't this show when I click Add provider?"

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Providers page with found keys | No found card on the page; the rows appear only inside Add provider | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| One click on a found row | The import runs, the dialog closes and the provider is tested once | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Same id already exists | The row says Update key; the key is replaced and the real failure is shown | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Id Cairn cannot map | Not listed in the group | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Repeated press while importing | Every found row is disabled and the pressed one says Importing until the request returns | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Nothing found, or browser build | The dialog has no found group | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
