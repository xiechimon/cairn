# Connector fabric

Status: shipped. The broker holds a cached `tools/list` per connector and rejects malformed, unknown or unapproved calls before any upstream request (`apps/server/src/services/connector-broker.ts`, rejection shapes in `apps/server/test/connector-broker.test.ts`); the daemon leg grants `stepConnectorEndpoints` on the step token (`apps/server/src/services/mcp-servers.ts`); the in-server Coordinator offers `connector_<slug>__<tool>` defs and dispatches them through the broker (`apps/server/src/coordinator/index.ts`, `apps/server/src/services/machine-relay.ts`, end-to-end turn in `apps/server/test/coordinator/connector.test.ts`). External consumer apps connect through generic custom MCP URLs (`POST /api/teams/:id/mcp-connectors` with `kind: 'custom'`). Still deferred, as §8 lists: per-step or per-agent grants, direct per-app OAuth, app webhooks, broker enforcement on the daemon step path, and connector tools on `mcp-face.ts`.

## 1. What the fabric is

One registry, one broker. A **connector** is any external app connection that ends as tools a model can call: a catalog MCP server, a custom HTTPS MCP URL, or a direct GitHub App link. The registry is one row per connector on the existing `mcp_connector` table (`apps/server/src/db/schema.ts`); the broker is the in-server component that inspects every tool call before it leaves.

Two active sources share the one record and one state machine:

| Source | Auth | Notes |
|---|---|---|
| MCP server (shipped) | `none`, static headers/token, full MCP OAuth (PKCE S256, dynamic registration, refresh rotation) or the shared GitHub grant — 8-entry `MCP_CATALOG` plus custom HTTPS MCP URLs (`packages/shared/src/records/mcp-connector.ts`, `apps/server/src/services/mcp-servers.ts`) | Covers consumer apps and hosted MCP bridges via generic MCP URL |
| Direct app OAuth | The MCP OAuth machinery is the template | later class, not this slice |

The broker sits where connector tools are exposed. It holds a cached `tools/list` per connector (names, input schemas, annotations — the probe already counts tools; the fabric also stores them), rejects a call whose connector, tool name or arguments do not match that list before any upstream request, and classes each call under the action registry (`free | confirm-once | send | submit | owner-only`, `packages/shared/src/action-registry.ts`). The verdict is enforced at dispatch, never by trusting that a tool was offered to the model.

## 2. How a connector becomes tools

Two delivery paths, one verdict:

- **Daemon step (shipped):** `stepConnectorEndpoints` resolves granted slugs into `mcpConnectors` endpoints on the machine token (`stepToken`, `apps/server/src/services/machine-step-token.ts`); the daemon mounts them as per-step MCP servers (`stepMcpEndpoints`, `apps/daemon/src/step-skill-tool.ts`). `needs_auth` or expired connectors are withheld (`withheldMcp`). Grant = every connector slug on a machine with `capabilities.mcpConnectors` — the 2026-11-16 ruling that every step gets every connector stands.
- **Coordinator step (shipped):** the broker generates `connector_<slug>__<tool>` tool definitions from the cached list beside `coordinatorToolDefs` (`apps/server/src/coordinator/runtime/tools.ts`), dispatches them through the same relay path (`executeRelayToolCall`), and applies the verdict server-side at dispatch.

## 3. States and transitions

Lifecycle view over the stored `status` (`unchecked | connected | needs_auth | error`) plus `revoked`:

| Fabric state | Stored form | Meaning |
|---|---|---|
| `discovered` | no row | catalog entry listed, not added |
| `auth-required` | `needs_auth` | no usable credential: `unauthorized`, `reconnect`, `expired`, `refresh_rejected`, `forbidden` |
| `authorizing` | `needs_auth` + pending flow | OAuth state issued (`OAuthDeps.states`, memory, 30-min TTL); owner has not returned |
| `ready` | `connected` | probe passed, tool list cached |
| `degraded` | `error` | `timeout`, `unreachable`, `http_N`, `refresh_failed` — transient, re-probe or refresh may clear it |
| `revoked` | `revoked` | provider revoked; no retry; owner reconnect is the only exit |

| From → to | Who drives it |
|---|---|
| `discovered` → `auth-required` | owner adds the connector (row created `unchecked` → first probe `needs_auth`) |
| `auth-required` → `authorizing` | owner starts sign-in (OAuth start route or GitHub device flow) |
| `authorizing` → `ready` | callback/poll completes, cipher sealed, probe passes |
| `authorizing` → `auth-required` | denied, expired state, or exchange failure |
| any → `ready` | probe or refresh succeeds |
| `ready` → `degraded` | probe/refresh/dispatch failure |
| `degraded` → `ready` | next probe or `deliverableConnector` refresh succeeds |
| `ready`/`degraded`/`auth-required` → `revoked` | upstream says the grant is gone (`refresh_rejected` on a provider that signals revocation) — terminal, not retried |
| `revoked` → `authorizing` | owner reconnects; old cipher replaced |
| any → gone | owner deletes the row; endpoints stop being granted |

## 4. Paths that read or write this state

| Path | Reads | Writes | On failure |
|---|---|---|---|
| Settings REST (`/api/teams/:id/mcp-connectors*`, `apps/server/src/routes-resources.ts`) | rows, catalog | rows, `unchecked` reset on target change | validation or conflict → no row |
| Probe `checkMcpConnector` | row, sealed headers/bearer | status, reason, `toolCount`, `checkedAt`, cached tool list — conditional on `updatedAt`/`authRevision`/`tokenGeneration` | maps to `needs_auth`/`error`; a lost race keeps the newer row |
| OAuth start/callback (`services/oauth.ts` `states` map, `/api/oauth/callback`) | pending state | `oauthCipher`, `oauthMeta`, `authRevision+1`, `tokenGeneration+1` | issuer/exchange/conflict → landing flag, no row change; restart drops pending back to `auth-required` |
| Token delivery `stepConnectorEndpoints` | row, bearer; refresh if expiring within 10 min, 5 s bound | refreshed cipher, `tokenGeneration` | not deliverable → `withheldMcp`; step still runs |
| Broker dispatch (shipped) | cached tool list, action registry, turn trust | journal entry per external call | unknown connector/tool/args or unapproved class → rejected before dispatch, logged; upstream error → tool error result, turn continues |
| Owner UI | records, status | sign-in, reconnect, revoke, delete | none — display only |

## 5. Failure modes to cover at build time

| # | Mode | Handling |
|---|---|---|
| F1 | Token expires mid-turn | `deliverableConnector` refreshes under a 5 s bound before delivery; a call in flight fails as a tool error and the turn continues — never retried on a dead token |
| F2 | Upstream MCP unreachable | probe/dispatch fail → `degraded`; steps get `withheldMcp`; re-probe on the next check, no flap loop |
| F3 | Scope insufficient | upstream 403 → `needs_auth` `forbidden`; reconnect with a wider scope is an owner action; the broker still refuses the tool until then |
| F4 | Revocation mid-step | `refresh_rejected` → `needs_auth`; when the provider signals revocation → `revoked`; withheld on next delivery |
| F5 | Restart during authorize | pending OAuth state is memory-only → back to `auth-required` |
| F6 | Garbled or injected tool call | broker rejects unknown tool names, schema-invalid args and unapproved classes before any upstream request — the dusk verdict rule |
| F7 | Two connectors expose the same tool name | verdict keys on `(slug, tool)`; slug uniqueness is `assertSlugFree` plus `MCP_RESERVED_SLUGS` |

## 6. Secrets and the approval boundary

Secrets stay in the existing vault: connector headers and OAuth material are `SecretBox` ciphers on the row (`valuesCipher`, `oauthCipher`). Connector bearers reach a step only as endpoint headers on its own token response and are added to log redaction (`mcpConnectorSecretValues`).

The boundary is the action class and the turn's trust, not the connector: read-only tools are `free`; a tool whose call has an external effect (send, post, delete, pay) routes through the action registry's `send`/`submit`/`confirm-once` classes — a trusted turn runs `send`/`submit` and journals, an untrusted turn asks on a decision card (the action-tier setting was removed by the owner on 2026-11-20). Classification comes from the cached MCP annotations (`readOnlyHint`, `destructiveHint`) with an owner-pinnable per-tool override; absent annotations default to external — fail closed, never trust declared intent. Connector management itself (add, remove, sign in, revoke, overrides) is owner-only, the `set_secret` precedent: the agent may use a connector, never configure one. When the broker lands it joins `externalEntryAuth` in `packages/shared/merge-gate-paths.json`.

## 7. Config surface

The existing page (`/app/resources/mcp-servers`, `apps/web/src/resources/mcp-servers-page.tsx`) lists catalog MCP servers, custom HTTPS MCP URLs (for any external app via generic MCP URL), and per-row state (`auth-required`/`authorizing`/`ready`/`degraded`/`revoked`), reason, tool count and Connect/Reconnect/Remove.

## 8. Not in the first slice

Per-step or per-agent connector grants (the every-step-every-connector ruling stands); direct per-app OAuth; app webhooks and event triggers (the routines item, board seq 31); broker enforcement on the daemon step path — daemon machines already hold the raw endpoint inside the trust boundary, so the first broker gates only the in-server Coordinator; exposing connector tools on `mcp-face.ts` to outside MCP clients.

## 9. Decisions

- **External app access:** connect third-party apps through generic custom MCP URLs (`kind: 'custom'`) instead of a dedicated Composio adapter; retired on 2026-12-01.
- **Missing tool annotations:** fail closed to the external-action class (ask on `guarded`, journaled on `full`) over treating unannotated tools as free.
