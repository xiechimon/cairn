# CI test diet: a preflight run tests only what its change reaches — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Pick the light vitest files a preflight change can affect from Vitest's own module graph in a bare instance (no project config, with the web `@` and `cn` aliases), with a whole-suite fallback for dependency, config, CI, selector, deleted-module and non-module product changes, and an always-run set of tests that read the repository or spawn processes | `vitest-integration`, `check-core`, `gates`, `pack-smoke`, e2e, and anything that decides admission or landing | `scripts/vitest-select.mjs`, `scripts/vitest-select.config.ts`, `scripts/fixtures/vitest-select/*`, `scripts/fixtures/vitest-select-alias/*` | `scripts/vitest-select.test.mjs` |
| 2 | Each light shard keeps only the selected files before it splits them by recorded time, and a shard the selection empties is green while a full-suite shard that collects nothing stays red | The shard matrix size, the recorded weights, the sequential failed-only rerun and `check` aggregation | `scripts/vitest-timed-shard.mjs` | `scripts/vitest-timed-shard.test.mjs` |
| 3 | Run the selection on `preflight/*` only, from the merge base against `main`, and pass `--passWithNoTests` only while a partial selection is in effect | `main`, pull requests, `check`, `pack-smoke`, `e2e-gate`, the preflight fast gate's own stages | `.github/workflows/ci.yml`, `scripts/ops/preflight-fast-gate.mjs`, `scripts/product-surface-registry.json` | `scripts/ci-tiers.test.mjs` |
| 4 | Test-only paths (`*.test.*`, `__snapshots__/`, `apps/*/test/`, `packages/*/test/`) no longer raise the e2e tier or join the affected-spec selection | The e2e selection rules for product source, shared packages and e2e specs | `.github/workflows/ci.yml`, `scripts/e2e-affected-select.mjs` | `scripts/e2e-affected.test.mjs` |

## User scenario

A contributor pushes a change to one server module and waits for it to reach `main`. Today the preflight run pays for the whole light suite (six shards, about 23 job-minutes) and, if it touched a shared package, for the whole browser tier as well, even though the change reaches a handful of files; the full `ci` run on `main` after landing then pays for the same suites again. After this change the preflight run tests the files its own diff reaches, plus every test that reads the repository or spawns processes, and `main` keeps running everything, so the full-suite guarantee moves to the landing that already existed. Nothing asks the contributor for an account, a key or a payment; the log line `[vitest-select]` names how many of the test files ran and why, and a change to a dependency, a config or an edited-out file still runs the whole suite.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A change to one product module | Only the test files whose imports reach it, plus the repo readers, run; the log prints `N/M test files` | `scripts/vitest-select.test.mjs` | this change |
| `package.json`, lockfile, workspace, `tsconfig`, `vite`/`vitest` config, `ci.yml`, `.github/actions/` or the selector and shard scripts change | The whole light suite runs and the log names the trigger | `scripts/vitest-select.test.mjs` | this change |
| A module is deleted | The whole light suite runs, because its importers can no longer be traced | `scripts/vitest-select.test.mjs` | this change |
| A `.sql` migration, `.json` fixture or `.yml` inside `apps/`, `packages/`, `integration/` or `eval/` changes | The whole light suite runs | `scripts/vitest-select.test.mjs` | this change |
| Only files outside the product tree change (`docs/`, `.claude/`, `.github/` other than `ci.yml` and `actions/`) | Only the tests that read the repository or spawn processes run | `scripts/vitest-select.test.mjs` | this change |
| A `.md`, image, `.css` or `.snap` inside a product tree changes | The tests that import it join the graph walk, plus the repo readers | `scripts/vitest-select.test.mjs` | this change |
| A test imports app code through the web `@` alias | The alias resolves exactly as the web project does, so the test is selected | `scripts/vitest-select.test.mjs` | this change |
| A test spawns `node` on a repo script or reads repo files | It always runs, whatever changed | `scripts/vitest-select.test.mjs` | this change |
| The selection empties a shard | That shard is green under a selection; a full-suite run that collects no tests stays red | `scripts/vitest-timed-shard.test.mjs`, `scripts/ci-tiers.test.mjs` | this change |
| `main`, a pull request, or a run without a merge base against `main` | The whole light suite runs, exactly as today | `scripts/ci-tiers.test.mjs` | this change |
| Only a vitest test file under `packages/shared/test/` or `apps/*/test/` changes | No browser tier runs; the unit tests that reach it still do | `scripts/e2e-affected.test.mjs` | this change |
| A run reaches a test the graph cannot see (time, network, a runtime file read) | `main` runs the whole suite after landing; `main-guard` reruns once and reverts the commit when the failure is new | `scripts/ops/main-guard.test.mjs` | later: unchanged behaviour |
