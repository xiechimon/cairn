# Add provider, simplified — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The form's back control becomes an arrow in the dialog header, left of the title; the API-key storage sentence becomes an info tooltip beside its label and the other helper paragraphs leave the form. | Other dialogs' headers, the settings page chrome, the API-key reveal rule. | `apps/web/src/components/ui/dialog-shell.tsx`, `apps/web/src/components/form-layout.tsx`, `apps/web/src/resources/create-provider-dialog.tsx` | `apps/web/e2e/provider-add-dialog.spec.ts` |
| 2 | A preset provider shows only name and API key; connection settings and the model editor stay only on the custom endpoint (connection collapsed); preset categories move every monthly plan (OpenCode Go, OpenCode Zen, Qwen/Xiaomi token plans, Kimi For Coding, Z.AI Coding CN) under subscriptions with a one-line section tooltip. | The provider detail page's own model editor, OAuth device sign-in flows, provider ordering. | `apps/web/src/resources/create-provider-dialog.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/provider-add-dialog.spec.ts`, `apps/web/e2e/provider-picker-live.spec.ts` |
| 3 | A pre-create probe reads the provider's `/models` with the pasted key, returns the real upstream error (redacted) and falls back to the preset's known catalog only when the endpoint has no model list. | Persisting the probe, provider test history, rate limits shared with saved-provider tests. | `packages/shared/src/records/provider.ts`, `apps/server/src/routes-resources.ts`, `apps/server/src/services/provider-probe-models.ts` | `apps/server/test/provider-probe-models.test.ts` |
| 4 | After a key is entered the form auto-selects models from the probe (preset picks first, then newest families, capped) so the user never types a model ID for a preset; failures show a plain sentence with the provider's detail inline. | Model metadata refresh on the provider page, custom-endpoint key validation, routing picks. | `apps/web/src/resources/provider-probe.ts`, `apps/web/src/resources/create-provider-dialog.tsx`, `apps/web/src/resources/add-provider-flow.tsx`, `apps/web/src/api/hooks.ts` | `apps/web/test/provider-probe.test.ts` |

## User scenario

Someone installing Cairn today opens Settings → Models → Add provider, searches for OpenCode Go, and meets a two-field form: the name is already OpenCode Go and the only thing left is the API key. Pasting the key validates it against OpenCode Go's model list, fills the models, enables Add, and lives one click away from the picker through the back arrow in the header. If the key is wrong they see the provider's own message in the form; if the provider publishes no model list they still get its built-in catalog. They never fill a provider ID, Base URL, protocol or Bearer switch.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Wrong key: upstream answers 401/403 with a message | Inline sentence plus the redacted provider message; Add stays disabled; no silent fallback catalog. | `apps/server/test/provider-probe-models.test.ts` | this change |
| The provider has no `/models` endpoint (404/405/501) | The preset's known catalog is preselected and the form says it used the built-in list. | `apps/server/test/provider-probe-models.test.ts` | this change |
| Empty key, or the key is cleared after success | No request is sent, Add is disabled, and the previous model selection is cleared. | `apps/web/e2e/provider-add-dialog.spec.ts` | this change |
| A templated Base URL (Cloudflare account id) | The single Base URL field stays visible and Add blocks until the placeholders are replaced. | `apps/web/e2e/provider-add-dialog.spec.ts` | this change |
| An upstream list with dozens of families (aggregator) | The newest model of each family is preselected up to the shared cap instead of all models or none. | `apps/web/test/provider-probe.test.ts` | this change |
| Network timeout while probing | A plain retry sentence in the same reserved slot; Add stays disabled. | `apps/web/test/provider-probe.test.ts` | later: provider key probe retry UX |
| A second key paste while the first probe is in flight | Only the latest answer fills the form; the earlier answer is ignored. | `apps/web/e2e/provider-add-dialog.spec.ts` | later: provider key probe race |
