# Prompt Cache Wave 3 (Safe Pre-Expiry Background Fold) — Plan, 2026-12-02

Prior art & benchmark basis: [compaction-and-prompt-cache-2026-12-02.md](../research/compaction-and-prompt-cache-2026-12-02.md).

## Boundaries

| In scope | Out of scope | Files | Red test |
|---|---|---|---|
| Pre-expiry C2 fold sweep strictly gated on 1h cache routes, `>= 200K` context tokens, `45m–58m` since last turn, concurrency 1, 30m failure backoff, and `wake` preemption | Touching 5m TTL routes, `< 200K` threads, adding separate summary routing rules, or touching external runtime sessions | `apps/server/src/coordinator/pre-expiry-fold.ts`, `apps/server/src/coordinator/runtime/compaction.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/index.ts` | `apps/server/test/coordinator/pre-expiry-fold.test.ts` |

## User scenario

When a long Coordinator conversation on a 1h Anthropic prompt-cache route pauses at high context (`>= 200K` tokens) for 45 minutes, the cached context is approaching the 60-minute expiration boundary where the next user turn would otherwise pay a cold-start latency or miss an early summary fold. Before the 1h cache lapses (`45m–58m` window), Cairn runs at most one bounded C2 `foldSummary` pass in the background using the team's existing HTTP summary route and persists the rolled summary marker cleanly to SQLite. If the thread is busy, has pending inputs, sits on a 5m route, sits below `200K`, has passed `58m`, or receives a new user wake while folding, nothing blocks the user turn and short/medium chats remain completely untouched.

## Scope

1. Implement pure eligibility guard `isPreExpiryFoldEligible` and single-concurrency sweep `createPreExpiryFoldSweep` in `apps/server/src/coordinator/pre-expiry-fold.ts` (`PRE_EXPIRY_MIN_TOKENS = 200_000`, `PRE_EXPIRY_WINDOW_START_MS = 45 * 60_000`, `PRE_EXPIRY_WINDOW_END_MS = 58 * 60_000`, `PRE_EXPIRY_RETRY_MS = 30 * 60_000`, `PRE_EXPIRY_TIMEOUT_MS = 3 * 60_000`).
2. Add `foldBeforeCacheExpiry` on `apps/server/src/coordinator/runtime/server-runtime.ts` reusing `stateOf`, `syncToRewind`, `activeConversation`, `withAbortSignal`, and `conv.compact`.
3. Wire `preExpiryFold` into `apps/server/src/coordinator/index.ts` so `wake` preempts immediately, `tick` sweeps safely, `idle` drains, and `close` shuts down cleanly.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Thread on 1h route at `>= 200K` tokens pauses `47m` | Folds once via C2 summary, does not re-fold same turn, follow-up user turn sees folded summary | `apps/server/test/coordinator/pre-expiry-fold.test.ts` | this change |
| Thread `< 200K`, 5m/non-1h route, `< 45m`, `>= 58m`, or with pending input | Zero background summary calls (`no-idle-compaction.test.ts` guard stays intact) | `apps/server/test/coordinator/pre-expiry-fold.test.ts` | this change |
| Fold errors or user wakes mid-fold | Error enters 30m per-thread backoff; `wake` cancels in-flight fold and serves user turn immediately | `apps/server/test/coordinator/pre-expiry-fold.test.ts` | this change |

## Out of scope

- Running background folds on 5m prompt caches, OpenAI 30m routes, or threads below `200K` context tokens.
- Adding new `CAIRN_*` env vars, database migrations, or dedicated summary routing rules.
- Compacting external Worker runtimes (`claude-code`, `devin`, `antigravity`).
