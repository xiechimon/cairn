# Prompt Cache Layering & Per-Turn Hit Observability (Wave 1) — Plan, 2026-12-02

Prior art & gap analysis: [compaction-and-prompt-cache-2026-12-02.md](../research/compaction-and-prompt-cache-2026-12-02.md).

## Boundaries

| In scope | Out of scope | Files | Red test |
|---|---|---|---|
| Canonical 4-layer prefix fingerprinting (`l0_system`, `l1_tools`, `l2_prefix`, plus `model` / `effort`) and deterministic per-turn miss-reason classification | Restructuring `step-prompt.ts` / tool defer ordering or changing compaction thresholds (`later: cache-wave-2`) | `packages/shared/src/node/prompt-cache-audit.ts`, `packages/shared/package.json` | `packages/shared/src/node/prompt-cache-audit.test.ts` |
| Preserve provider cache reuse TTLs in `cacheTtlMsFor` (`anthropic-messages` API fallback) and `volatileReuseMsFor` (respect OpenAI 30m and 1h TTLs instead of clamping to 5m) | Re-enabling idle/pre-expiry compaction (`later: cache-wave-3`) | `packages/shared/src/cold-slim.ts`, `apps/server/src/coordinator/runtime/volatile.ts` | `packages/shared/src/node/prompt-cache-audit.test.ts` |
| Wire per-turn cache attribution into Coordinator runtime telemetry, OTel spans, and `GET /api/teams/:id/chief/diagnostics` | Daemon `pi` worker thread HTTP reporting or frontend cache-audit UI panels (`later: cache-wave-2`) | `apps/server/src/coordinator/runtime/generation-telemetry.ts`, `apps/server/src/runtime-otel.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/index.ts`, `apps/server/src/services/coordinator-mode.ts`, `apps/server/src/services/coordinator-diagnostics.ts`, `apps/server/src/index.ts` | `apps/server/test/coordinator/cache-audit.test.ts` |

## User scenario

An engineer runs multi-turn Coordinator chats and checks whether consecutive requests actually hit provider prompt caching instead of silently paying full input cost on `cold-slim`, system prompt edits, or volatile tool changes. Previously, Cairn had no per-turn prefix hash diff or miss-cause classifier, and `volatileReuseMsFor` silently clamped OpenAI (30m TTL) and non-`anthropic/` subscription routes down to 5 minutes, discarding warm prefixes prematurely. After Wave 1, zero settings, tables, keys, or env vars are added: every in-server generation turn automatically hashes its System (`L0`), Tools (`L1`), and Historical Message Prefix (`L2`), attributes any cache miss to a concrete cause (`FIRST_TURN`, `HIT`, `MODEL_SWITCH`, `EFFORT_SWITCH`, `SYSTEM_DRIFT`, `TOOLS_DRIFT`, `PREFIX_REWRITE`, `TTL_EXPIRED`, `PROVIDER_NO_CACHE`, `UNKNOWN_MISS`), emits those attributes to OTel spans, and surfaces live per-thread and team summaries on `GET /api/teams/:id/chief/diagnostics`.

## Scope

1. Add `packages/shared/src/node/prompt-cache-audit.ts` (exported as `@cairn/shared/prompt-cache-audit` in `packages/shared/package.json`) implementing canonical recursive JSON hashing, `computePromptPrefixSnapshot`, `classifyPromptCacheTurn`, `summarizePromptCacheAudit`, and closure-scoped `createPromptCacheAuditLog`.
2. Fix `cacheTtlMsFor` and `volatileReuseMsFor` in `packages/shared/src/cold-slim.ts` so `anthropic-messages` API routes retain 5m/1h TTLs and OpenAI `gpt-5.6+` / `gpt-6+` models keep their 30m reuse window in `apps/server/src/coordinator/runtime/volatile.ts`.
3. Wire per-turn prefix capture (`beforeRequest`) and usage attribution (`afterResponse`) inside `generationTelemetryExtension` closure, emit `cairn.cache.*` span attributes in `apps/server/src/runtime-otel.ts`, record entries in `createServerRuntime`, and expose `cacheAudit` on `buildCoordinatorDiagnostics`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Tool schema or section object keys reorder without changing values | Hashes stay identical; consecutive turns classify as `HIT` instead of false `TOOLS_DRIFT` | `packages/shared/src/node/prompt-cache-audit.test.ts` | this change |
| Mid-session system prompt edit, tool change, historical message rewrite/compaction, model switch, effort switch, or TTL lapse | Each miss is deterministically labeled `SYSTEM_DRIFT`, `TOOLS_DRIFT`, `PREFIX_REWRITE`, `MODEL_SWITCH`, `EFFORT_SWITCH`, or `TTL_EXPIRED` | `packages/shared/src/node/prompt-cache-audit.test.ts` | this change |
| Warm turn within TTL with identical L0/L1/L2 hashes unexpectedly returns `cacheRead: 0` on `>= 1024` prompt tokens | Entry is flagged `UNKNOWN_MISS` with `unexpectedMiss: true` for fast alerting | `packages/shared/src/node/prompt-cache-audit.test.ts` | this change |
| OpenAI 30m model or `anthropic-messages` custom provider pauses between 5m and TTL | `volatileReuseMsFor` preserves 30m / 1h warm window instead of evicting at 5m | `packages/shared/src/node/prompt-cache-audit.test.ts` | this change |
| Multi-turn generation lifecycle (`beforeRequest` -> `afterResponse`) across `HIT`, `SYSTEM_DRIFT`, and `TOOLS_DRIFT` | `generationTelemetryExtension` emits accurate `onCacheAudit` entries and `buildCoordinatorDiagnostics` exposes summary + recent history | `apps/server/test/coordinator/cache-audit.test.ts` | this change |
| Coordinator system/tool prompt restructuring and CI prefix invariance gate | Cross-layer boundary fixes and automated CI guard | `apps/server/test/coordinator/cache-audit.test.ts` | later: cache-wave-2 |

## Out of scope

- Modifying `step-prompt.ts`, `volatile.ts` section content, or `assistant` tool-deferral prompts (Wave 2).
- Changing `COORDINATOR_COMPACT_AT` / `WORKER_COMPACT_AT` thresholds or restoring `idleCompaction` (Wave 2 / Wave 3).
- Adding database tables, migrations, or new `CAIRN_*` env vars.
