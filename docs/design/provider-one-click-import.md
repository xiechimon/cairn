# Provider one-click import from OpenCode and Pi — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Read OpenCode `~/.local/share/opencode/auth.json` and Pi `~/.pi/agent/auth.json` + `models.json`, map ids onto `PROVIDER_PRESET_DEFAULTS`, and return metadata only until an explicit import is requested | Any other agent tool's credential files; OAuth token refresh; writing files | `packages/shared/src/local-providers.ts`, `packages/shared/src/records/provider-preset-labels.ts` | `packages/shared/test/local-providers.test.ts` |
| 2 | Desktop import creates a provider from preset metadata, replaces the key of an existing provider with the same id, and reports created/updated/unsupported without logging key material | New server routes; changing how providers store keys; provider deletion | `apps/desktop/src/local-providers.ts`, `apps/desktop/src/local-credential-actions.ts`, `packages/shared/src/desktop-local-credentials.ts` | `apps/desktop/scripts/local-provider-import.test.ts` |
| 3 | The Add provider dialog in Settings → Model providers lists the found rows first under "Found on this Mac" (placement: `docs/design/found-providers-in-add-dialog.md`); one click imports to the connected server, retests once and paints the provider row's check or failure | First-run flow redesign; import from the web build (no local file access); new dialog | `apps/web/src/resources/create-provider-dialog.tsx`, `apps/web/src/board/local-provider-import.tsx`, `apps/web/src/resources/providers-page.tsx`, `apps/web/src/components/providers/found-providers.ts` | `apps/web/e2e/provider-one-click-import.spec.ts` |
| 4 | The desktop offers the same import while connected to a remote server: the capability no longer depends on the connection mode, the IPC answers the main page of either server, and the remote request authenticates with the Electron session (cookie) instead of a bearer token | Antigravity and Devin local-credential import stay local-only; new server route; keys in the page | `packages/shared/src/desktop-shell.ts`, `apps/desktop/src/main.ts`, `apps/desktop/src/local-provider-ipc.ts`, `apps/desktop/src/local-credential-actions.ts` | `apps/web/test/desktop-capability-skew.test.ts`, `apps/desktop/scripts/local-provider-ipc.test.ts`, `apps/desktop/scripts/local-provider-import.test.ts` |

## User scenario

Someone who already uses OpenCode or Pi installs Cairn and opens Settings → Model providers and presses Add provider. The desktop app reads the two tools' auth files on that Mac and lists each provider id it can map onto a Cairn preset at the top of the dialog with a source label; ids it cannot map are not offered. Pressing a new id's row creates the provider with the preset's base URL, protocol and models; pressing an id Cairn already has (for example anthropic-ultra with an invalid key) replaces only that provider's key. Cairn then tests the provider once, so the list row shows a check mark, or the failure sentence the provider actually returned. The key travels only in the desktop process's authenticated request to the server and is stored the way provider keys already are; it is never shown in the page, put in a URL or written to a log. A browser-only Cairn shows no found group at all.

The same rows appear when the desktop is connected to a remote server such as a Mac mini on the tailnet: the local files are still the ones on the Mac in front of the user, and the provider is created on the server that Mac is connected to. That request carries the Electron session's sign-in for the remote origin instead of a local owner token; the desktop only reads the two auth files and never imports by itself.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| No auth file, malformed JSON, or an OAuth-only credential | That id is absent or marked needs sign-in in Cairn; nothing throws and nothing is imported | `packages/shared/test/local-providers.test.ts` | this change |
| Id has no preset and no existing provider | It is not offered in the dialog | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| An existing provider has the same id | Its key is replaced, its label/base URL/models stay, and it is retested once | `apps/desktop/scripts/local-provider-import.test.ts` | this change |
| The imported key is rejected upstream | The provider row shows the failure status and a sentence naming the provider's failure | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Repeated press while the import is in flight | The row action is disabled until the request and test finish | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |
| Desktop connected to a remote server | The key is sent over the authenticated provider create/patch API and stored as `apiKeyCipher` | `apps/desktop/scripts/local-provider-import.test.ts` | this change |
| Desktop connected to a remote server renders the found rows | Add provider shows the same found rows as in local mode; the desktop answers scan and import only to the connected server's main page | `apps/web/test/desktop-capability-skew.test.ts`, `apps/desktop/scripts/local-provider-ipc.test.ts` | this change |
| Key material in logs, scan output or URLs | The scan result and every log line never contain the key; only the request body does | `apps/desktop/scripts/local-provider-import.test.ts` | this change |
| Browser build without the desktop bridge | No found group is rendered | `apps/web/e2e/provider-one-click-import.spec.ts` | this change |

## Slices

1. Shared parser and preset mapping, plus desktop create-or-replace: lands and clears its own preflight.
2. Found rows and single-test result: lands after slice 1 and carries the live-stack screenshots.

## Notes

- The desktop reads files, the server keeps keys; there is no new API surface.
- `anthropic-ultra` has no preset: it is importable only when Cairn already has a provider with that id, which is exactly the key-replacement case.
- The trust boundary of the remote path is the server the desktop is connected to: the same main page that can create a provider with a typed key asks the desktop to create it with a found key. Antigravity and Devin keep their local-only import path.
