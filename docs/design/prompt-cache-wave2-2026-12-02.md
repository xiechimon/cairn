# Prompt Cache Wave 2 (4-Layer Prefix Stability, Worker Thread Audit, Model-Tier Compaction Thresholds) — Plan, 2026-12-02

Prior art & benchmark basis: [compaction-and-prompt-cache-2026-12-02.md](../research/compaction-and-prompt-cache-2026-12-02.md).

## Boundaries

| In scope | Out of scope | Files | Red test |
|---|---|---|---|
| Scale Coordinator & Worker `compactAt` thresholds by model context window and price cliff (`Haiku 5.5` ~85K/80K, `200K` 150K/135K, `272K–400K` 85%/80%, `1M` 367K/320K) and raise `KEEP_RECENT_TOKENS` to `16_000` | Restoring background idle compaction (`later: cache-wave-3`) or modifying `apps/web` UI components | `packages/shared/src/agent-backend.ts`, `packages/shared/src/agent-turn.ts`, `apps/server/src/coordinator/runtime/compaction.ts`, `apps/server/src/coordinator/runtime/turn.ts`, `apps/server/src/services/coordinator-context.ts` | `packages/shared/src/agent-backend-compact.test.ts` |
| Deterministic L1 connector/on-demand tool ordering and `modelApi`-aware volatile instruction reuse across multi-turn Coordinator chats + automated CI prefix-invariance gate | Rewriting base prompt prose or ACP CLI internals | `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/turn.ts` | `apps/server/test/coordinator/cache-invariance-gate.test.ts` |
| Fix Worker `pi` cold-slim TTL clamping (`anthropic-messages` & OpenAI 30m) and emit per-turn prompt cache attribution via `message_end` / `context` hooks | Changing daemon RPC protocol or adding new database tables | `apps/daemon/src/backend/pi.ts` | `apps/daemon/test/pi-cache-audit.test.ts` |

## User scenario

When a user runs long sessions on a 1M-context model (such as Opus 5.5 or Sonnet 5.5, which has no 200K surcharge and charges 0.025x–0.05x on cache hits) or a 272K Codex model, Cairn previously forced compaction at a flat `150K` / `135K` and retained only `8K` recent tokens, breaking warm prompt caches prematurely and losing recent conversational detail; meanwhile, Worker `pi` threads clamped non-`anthropic/` 1h routes to 5 minutes, and unordered connector tool arrays caused unnecessary `TOOLS_DRIFT`. After Wave 2, zero new settings, env vars, or migrations are added: `compactAt` scales automatically by model window and Haiku 5.5's 100K cliff, Coordinator retains `16K` recent tokens verbatim, L1 tools are deterministically sorted, volatile instructions respect provider API TTLs, Worker `pi` sessions preserve 30m/1h warm prefixes with per-turn attribution, and a CI prefix-invariance gate enforces multi-turn L0/L1/L2 cache preservation.

## Scope

1. Export `compactAtForModel` in `packages/shared/src/agent-backend.ts` and wire optional `contextWindow` / `modelId` into `agentTurnPolicyFor` (`packages/shared/src/agent-turn.ts`), keeping `COORDINATOR_COMPACT_AT` (`150_000`) and `WORKER_COMPACT_AT` (`135_000`) as 200K defaults.
2. Update `compactionWindow` and `KEEP_RECENT_TOKENS` (`16_000`) in `apps/server/src/coordinator/runtime/compaction.ts`, and pass `modelId` from `apps/server/src/coordinator/runtime/turn.ts` and `apps/server/src/services/coordinator-context.ts` (including `rotatesPastCompaction`).
3. Deterministically sort `connectorTools` and `onDemandTools` by tool name in `apps/server/src/coordinator/runtime/tools.ts`, and pass `modelApi` into `volatile.instructions` in `apps/server/src/coordinator/runtime/turn.ts`.
4. Export `createPiColdSlimExtension` in `apps/daemon/src/backend/pi.ts`, pass `model.api` into `cacheTtlMsFor`, and track per-turn `onCacheAudit` attribution across `context` -> `message_end`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Native `1M` model (Opus 5.5 / Sonnet 5.5) vs `Haiku 5.5` (100K 5x cliff) vs `272K` Codex | `1M` runs up to `367K` (Coordinator) / `320K` (Worker); `Haiku 5.5` compacts before 100K (`85K` / `80K`); `272K` scales to 85% / 80% | `packages/shared/src/agent-backend-compact.test.ts` | this change |
| Consecutive Coordinator turns with updated `<turn_state>`, reversed connector arrays, and 10m pause on `anthropic-messages` custom route | L0+L1+L2 prefix stays byte-stable across turns and past 5m; `generationTelemetryExtension` classifies turns 2 & 3 as `HIT` | `apps/server/test/coordinator/cache-invariance-gate.test.ts` | this change |
| Worker `pi` session on custom `anthropic-messages` route pauses 10m (> 5m) and later expires past 65m | Warm prefix stays frozen past 5m (`HIT`), then expires cleanly after 65m (`TTL_EXPIRED`) | `apps/daemon/test/pi-cache-audit.test.ts` | this change |
| Safe `idleCompaction` gated strictly on `1h TTL` + `>= 200K` tokens after verified warm summary cache hits | Deferred until production Wave 2 telemetry confirms steady warm cache rates | `apps/server/test/coordinator/cache-invariance-gate.test.ts` | later: cache-wave-3 |

## Out of scope

- Restoring background idle compaction (deferred to Wave 3 after live cache hit verification).
- Changing `apps/web` context ring UI copy or adding per-user compaction threshold sliders.
- Adding database migrations or `CAIRN_*` env vars.
