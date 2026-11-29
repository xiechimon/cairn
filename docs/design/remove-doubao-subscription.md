# Remove the Doubao subscription runtime — plan, 2026-11-29

Owner decision, 2026-11-29: delete the Doubao subscription, because it keeps needing patch after patch. The Doubao subscription runtime (managed `doubao` CLI over ACP, in-app QR sign-in, probe, quota, subscription records, settings UI, Coordinator and task routing to it) leaves Cairn entirely. Model access through ordinary API-key providers is unchanged; a user who wants a Doubao or DeepSeek model through an OpenAI-compatible key adds it as a custom provider like any other.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Data migration: drop the `doubao_subscription` table and `step.doubaoSubscriptionId`; delete routing rules whose provider is `doubao` so the computed default applies; strip `doubao` entries from rule fallbacks and the frequent-model list; drop a project's Coordinator override that names `doubao`; clear a `doubao` fallback or quota park on an open step so it routes again | Rewriting history rows (`step_route.harness`, memory consolidation records, `chief_thread.sessionRuntime`, finished steps), which stay as they were written | `apps/server/drizzle/0279_remove_doubao_subscription.sql`, `apps/server/src/db/schema.ts` | `apps/server/test/remove-doubao-subscription.test.ts` |
| 2 | Server: delete the subscription service, QR login relay, verify relay, routes, claim/routing/eligibility/default-choice branches, model catalog and model-source entries for `doubao` | Providers the user adds with their own keys; the Claude, Devin and Antigravity subscriptions; the ACP runtime shared by Devin and Antigravity | `apps/server/src/services/doubao-subscriptions.ts`, `apps/server/src/routes-resources.ts`, `apps/server/src/services/routing-rules.ts` | `apps/server/test/remove-doubao-subscription.test.ts` |
| 3 | Shared: remove `doubao` from runtime, vendor, harness and default-reason enums, the wire messages `doubao.*`, the SSE `doubao.login` event, the capability report and the i18n strings | Generic ACP budgets and the ask-park mechanism for the remaining runtimes | `packages/shared/src/doubao-subscription.ts`, `packages/shared/src/protocol/machine-wire.ts`, `packages/shared/src/records/model-source.ts` | `apps/server/test/remove-doubao-subscription.test.ts` |
| 4 | Daemon: stop installing, probing, signing in and running `doubao`; on start, delete Cairn's own `<Cairn home>/tools/doubao` and `<Cairn home>/homes/doubao` without following the links inside them into the user's real Keychains or Doubao sign-in | The user's own Doubao.app, `doubao` CLI, `~/Library/Application Support/doubao_cli` and Keychains | `apps/daemon/src/runtime-homes.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/backend/acp.ts` | `apps/daemon/test/runtime-homes.test.ts` |
| 5 | Web: Settings no longer offers or lists Doubao subscription; the QR card, detail page, API client and SSE handling are deleted | Custom API-key provider dialog | `apps/web/src/resources/add-provider-flow.tsx`, `apps/web/src/resources/providers-page.tsx`, `apps/web/src/api/doubao-subscriptions.ts` | `apps/web/test/add-provider-options.test.ts` |

## User scenario

Someone who installed Cairn today never meets this change: Settings → Providers → Add lists API-key providers and the Claude, Devin and Antigravity sign-ins, with no Doubao subscription row and nothing to sign in to. They need no account, key or payment for it, and nothing is stored for it.

Someone who added a Doubao subscription in the two days it shipped opens Cairn after the upgrade. Their Coordinator, a project's Coordinator chip, or the team's task model that pointed at Doubao now shows the default model Cairn picks from what they still have connected (an API key, Claude, Devin or Antigravity); the chip and Settings → Model show that model by name, so the change explains itself where they look. If they have nothing else connected, Cairn shows the same "add a model" state a fresh install shows. Their runners delete the `doubao` binary and the private home Cairn made for it on the next start; their own Doubao app and its sign-in are untouched.

Why: the runtime needed twenty fixes in four days (sign-in home isolation, ACP tool budgets, quota re-probe, warm sessions), each a new special case for one CLI, and the owner chose to drop it rather than keep patching.

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| New install | No Doubao entry anywhere in Settings or model pickers | Nothing | None |
| Team Coordinator or task rule set to Doubao | Coordinator chip and Settings → Model show the default model | Migration deletes the rule; the computed default applies on the next turn | One server restart |
| Project Coordinator override set to Doubao | That project's chip shows the team's Coordinator model | Migration drops the override | One server restart |
| Doubao in fallback list or frequent models | It is gone from the list; other entries keep their order | Migration filters the JSON lists | One server restart |
| Task parked on Doubao quota or with a Doubao fallback | The task runs again on its project's current model | Migration clears the park and the fallback; the step re-routes at claim | Next claim |
| Runner mid-QR sign-in during the upgrade | The QR card is gone with the settings page | The login process dies with the old daemon; the new daemon deletes Cairn's copy | Runner restart |
| Chat apps (WeChat, Feishu) bound to a Coordinator on Doubao | Replies come from the default model | Same rule deletion; chat apps read the same Coordinator route | None |
| Archived records and finished tasks that ran on Doubao | History still names Doubao as the model that ran | History rows are not rewritten | None |

Decision recorded here: no separate one-time notice is sent. Every place that showed the Doubao choice now shows the model in use by name, notifications in Cairn are tied to a task or a conversation, and a new notice kind for a runtime that shipped for two days would be a new mechanism with no remaining reader. Undo: add a `notification` insert to the migration for teams whose settings changed.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A project Coordinator override names `doubao` | The project falls back to the team's Coordinator model; other overrides keep their values | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| The team `coordinator` rule names `doubao` | Settings shows the computed Coordinator default | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| A rule's fallback list mixes `doubao` with other models | Only the `doubao` entries go; an all-Doubao list becomes empty | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| Frequent models include `doubao` | The list loses those entries and keeps the rest in order | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| An open step carries a `doubao` fallback or quota park | The step is pending again with no park or fallback | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| A client calls the old `/api/teams/:id/doubao-subscriptions` route | The route answers 404 Not Found | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| An old runner reports a `doubao` capability block | The server ignores the unknown key; no Doubao model appears | `apps/server/test/remove-doubao-subscription.test.ts` | this change |
| Runner start with `tools/doubao` and `homes/doubao` present, the home holding links to the real Keychains and Doubao sign-in | Both Cairn folders are deleted; the link targets are untouched | `apps/daemon/test/runtime-homes.test.ts` | this change |
| Settings → Providers → Add | No Doubao subscription option | `apps/web/test/add-provider-options.test.ts` | this change |
