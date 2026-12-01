# Two-Step CI Speedup (Slim Shards, Dynamic E2E-Affected, Preflight-Light) — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Shrink static `vitest-light` shards `[1..6]` to `[1..3]` and full `e2e` shards `[1..6]` to `[1..4]`, keeping full suite union coverage | `vitest-integration` shard count (`[1, 2]`), `desktop-smoke`, `desktop-release.yml`, `main-guard.yml` | `.github/workflows/ci.yml` | `scripts/ci-tiers.test.mjs` |
| 2 | Compute `e2e-affected` shard count dynamically in `changes` with zero third-party dependencies (`N==0 -> none`, `1..6 -> [1]`, `7..16 -> [1, 2]`, `>16 -> [1, 2, 3]`) and keep `failed-only` shard keys | Rewriting `apps/web/e2e/` test specs or changing `e2e-shard-weights.json` algorithm | `scripts/e2e-affected-rules.mjs`, `scripts/e2e-affected-select.mjs`, `scripts/e2e-affected-shards.mjs`, `scripts/e2e-affected.mjs`, `scripts/prepush.mjs`, `.github/workflows/ci.yml` | `scripts/e2e-affected.test.mjs` |
| 3 | Enforce peak runner capacity (`<= 15/20` full CI, `<= 12` preflight-light) and raise `MAX_CONCURRENT_PREFLIGHT_RUNS` from `2` to `3` | `preflight-fast-gate.mjs`, `lane-prune` removal of `tsnet-sidecar` | `scripts/ops/ci-capacity-gate.mjs`, `scripts/ops/preflight.mjs` | `scripts/ops/ci-capacity-gate.test.mjs` |
| 4 | Add `verification-tier` (`preflight-light` on `refs/heads/preflight/*` code pushes; `full` on `main`, PRs, and docs-only): downgrade `e2e-tier=full` to `affected` with `e2e-fallback-core` safety floor while keeping `pack-smoke` and `journeys` active on `preflight/*` and full 4-shard `e2e` on `main` | Altering `green-main` context names (`check`, `pack-smoke`, `e2e-gate`) or skipping `pack-smoke` / `journeys` | `.github/workflows/ci.yml`, `scripts/e2e-affected.mjs`, `docs/design/preflight-ci-verification.md`, `docs/design/tested-sha-landing.md`, `docs/spec/19-test-layering-and-blast-radius.md` | `scripts/ci-tiers.test.mjs` |

## User scenario

A contributor or automated lane opens a new branch and runs `node scripts/ops/preflight.mjs --wait` followed by `node scripts/ops/push-queue.mjs --wait` under Cairn's Direct Landing + `main-guard` workflow. They do not configure any extra accounts, keys, or secrets (public-repo GitHub Actions runners are free, capped at 20 concurrent slots). Previously, a single full CI run pulled up to 20 parallel runners (`6` `vitest-light` + `6` `e2e` + `2` `vitest-integration` + `6` fixed jobs), and `e2e-affected` always started 6 runners even for a 1-spec change, causing `preflight` runs (e.g., `46671838527`) to wait 3–4 minutes for runner slots and `main` runs (e.g., `46675175204`) to queue 8–10 minutes behind concurrent preflight lanes capped at 2 active runs. With this change, preflight runs use 7–12 runners (max 3 concurrent preflight runs), keep `pack-smoke` and `journeys` as fast pre-landing gates, downgrade full `e2e` to dynamic 1–3 shard `e2e-affected` (with a core-spec fallback when `N==0`), and leave full 4-shard `e2e` and `desktop-smoke` to `main` CI backed by `main-guard` automatic rerun-and-revert.

## Baseline & Target CI Efficiency

| Metric | Baseline (`46671838527` preflight / `46675175204` main) | Target after Scheme A + B (Option 2) |
|---|---|---|
| `vitest-light` shards | `6` | `3` |
| Full `e2e` shards | `6` | `4` (`main` / PR only) |
| `e2e-affected` shards | static `6` | dynamic `0` / `1` / `2` / `3` by spec count `N` |
| Peak runner demand (full `main` CI) | `20 / 20` (`25` jobs total in run) | `15 / 20` (`14 / 20` once `tsnet-sidecar` is pruned) |
| Peak runner demand (`preflight-light`) | `18–20 / 20` | `<= 12 / 20` (typical `7–10`) |
| `MAX_CONCURRENT_PREFLIGHT_RUNS` | `2` | `3` |
| `pack-smoke` & `journeys` on `preflight/*` | Active (~45–90s) | Active (kept to block packaging/journey regressions before `main`) |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `changes` job runs without `node_modules` (`pnpm install` not executed) | `scripts/e2e-affected-shards.mjs` computes shard count with Node built-ins only and never throws `ERR_MODULE_NOT_FOUND` | `scripts/e2e-affected.test.mjs` | this change |
| Affected spec count thresholds (`N == 0`, `1..6`, `7..16`, `> 16`) | `N == 0` sets `e2e-tier=none` (unless downgraded from `full`); `1..6` runs `[1]`; `7..16` runs `[1, 2]`; `> 16` runs `[1, 2, 3]` | `scripts/ci-tiers.test.mjs` | this change |
| `preflight-light` downgrades `e2e-tier=full` (e.g., `packages/shared/` or `.github/actions/playwright-chromium/`) when affected selection returns `N == 0` | `e2e-tier` stays `affected`, `e2e-affected-shards` is `[1]`, `e2e-fallback-core=true` runs `board-shell.spec.ts` instead of skipping E2E with 0 specs | `scripts/ci-tiers.test.mjs` | this change |
| `preflight/*` run with unresolvable `base-sha` (empty / initial push) | `changes` fails closed to `verification-tier=full` and `e2e-tier=full` (4 shards) | `scripts/ci-tiers.test.mjs` | this change |
| Push to `main` or `pull_request` touching `packages/shared/` or `components/` | `verification-tier=full` and `e2e-tier=full` run full 4-shard `e2e`, `pack-smoke`, `journeys`, and `vitest-light` (3 shards); `main-guard` handles post-landing regressions | `scripts/ci-tiers.test.mjs` | this change |
| Overcapacity edit (`e2e` bumped to 6 shards, `vitest-light` bumped to 6, or `preflightCap > 3`) | `scripts/ops/ci-capacity-gate.mjs` fails red in `check-core` and blocks landing | `scripts/ops/ci-capacity-gate.test.mjs` | this change |
| `e2e-affected` skipped (`e2e-tier=none` or `full`) while GitHub evaluates `fromJSON(needs.changes.outputs.e2e-affected-shards)` | `e2e-affected-shards` always outputs valid JSON `"[1]"` when unused so workflow expression parsing never fails | `scripts/ci-tiers.test.mjs` | this change |
| `green-main` required contexts (`check`, `pack-smoke`, `e2e-gate`) when `e2e-tier` downgrades or `e2e-affected` skips | Context names stay unchanged, every CI job feeds one of the three `always()` gates, and any failed/cancelled/unexpectedly skipped job fails its gate | `scripts/ops/merge-queue-invariants.test.mjs` | this change |
