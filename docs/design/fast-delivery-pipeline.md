# Fast delivery pipeline — plan, 2026-12-01

Owner decisions (ian, 2026-12-01):

1. `1. A`: Routine desktop releases build and publish macOS `arm64` first (~6-8 min); Intel `x64`, Windows, and Linux desktop archives run on a daily/manual schedule rather than blocking routine iterations.
2. `2. A`: CI prebuilds server + web release bundles; `tw-dev` polls every 15s, verifies checksums, rehearses migrations, swaps atomically, and keeps automatic rollback.
3. Multi-machine fleet sync: server leads updates; `runner-latest.json` decouples from the full Electron bundle so standalone Runners follow within minutes via heartbeat without interrupting active work; connected laptops catch up at idle.
4. Any web UI change requires ian's visual inspection and explicit approval before landing.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | CI prebuilt `server+web` artifact download + SHA-256 verification + self-contained migration rehearsal + local-build fallback + 15s `install-self-deploy.sh` polling cadence | Changes to `ci.yml`, `desktop-release.yml`, or any web UI file | `apps/server/src/rehearse-migrations.ts`, `apps/server/build.mjs`, `scripts/ops/stage-server-artifact.mjs`, `scripts/ops/fetch-server-artifact.mjs`, `scripts/ops/deploy-self.sh`, `scripts/ops/deploy-watch.sh`, `scripts/ops/install-self-deploy.sh`, `.github/workflows/server-artifact.yml` | `scripts/ops/deploy-self.test.mjs` |
| 2 | Faster 2-minute `release-watcher` polling with HTTP `If-None-Match` ETag conditional requests | Changing `desktop-latest.json` / `runner-latest.json` schemas or desktop updater behavior | `apps/server/src/services/release-watcher.ts` | `apps/server/test/release-watcher.test.ts` |
| 3 | Shared JS build reused across desktop packagers, `arm64`-first fast desktop release, and decoupled fast Linux Runner release | Server self-deploy scripts and web UI | `.github/workflows/desktop-release.yml`, `.github/workflows/desktop-release-finalize.yml`, `scripts/ops/release-decide.mjs`, `apps/desktop/scripts/release-manifest.mjs` | `scripts/desktop-release.test.mjs` |
| 4 | Preflight `ENOBUFS` fix, scoped Biome fast-gate lint, and isolated `--real-mac-runner` local verification hook | Merge-queue safety invariants (`green-main`) | `scripts/ops/preflight.mjs`, `scripts/ops/preflight-fast-gate.mjs`, `scripts/ops/agent-passage.mjs`, `.claude/skills/verify-cairn/scripts/launch.mjs` | `scripts/ops/preflight-rework.test.mjs`, `scripts/ops/preflight-fast-gate.test.mjs`, `scripts/ops/agent-passage.test.mjs` |
| 5 | Zero-mock real-stack Golden Journeys regression gate covering core user flows | Deleting existing unit/integration tests | `apps/desktop/scripts/journeys/artifact-attachment-preview.mjs`, `apps/desktop/scripts/journeys/projects-and-settings.mjs`, `.claude/skills/verify-cairn/packaged-journeys.json` | `scripts/packaged-journey-gate.mjs`, `apps/desktop/scripts/journeys/artifact-attachment-preview.mjs`, `apps/desktop/scripts/journeys/projects-and-settings.mjs` |

## User scenario

Someone running Cairn on a self-hosted Linux/macOS server (`tw-dev`), a MacBook desktop app, and standalone Runners lands a fix on `main`. Previously, `tw-dev` waited up to 2 minutes for the deploy timer and then spent minutes running `pnpm install`, building the server, and compiling Vite assets on a constrained VPS, while the server's `release-watcher` polled only every 15 minutes without ETag caching. After this change, CI publishes a verified `cairn-server-<sha12>-<platform>-node<major>.tar.gz` + `.sha256` tarball once on green `main`, `install-self-deploy.sh` polls every 15 seconds, and `deploy-self.sh` downloads the verified archive, rehearses SQLite migrations via the bundled `rehearse-migrations.mjs`, and swaps atomically without compiling on the host — falling back cleanly to the local build if the prebuilt archive is unavailable or fails verification. No new accounts, keys, or secrets are required; fallback and rollback behavior remain unchanged.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Installer writes 15s launchd (`StartInterval=15`) and systemd (`OnBootSec=15s`, `OnUnitActiveSec=15s`, `AccuracySec=5s`) timers | Faster discovery on `tw-dev` and launchd hosts with zero host-specific values in repo | `scripts/ops/deploy-self.test.mjs` | this change |
| Prebuilt tarball is valid and matches target SHA + checksum | `deploy-self.sh` stages release from archive, runs migration rehearsal, swaps atomically, and skips `pnpm install` and `vite`/`esbuild` builds | `scripts/ops/deploy-self.test.mjs` | this change |
| Prebuilt tarball is missing (404), has wrong `.sha256`, or mismatches `DEPLOYED_SHA` | Prebuilt fetch refuses tampered/missing archive cleanly and falls back to local `build_candidate` so deployment still succeeds | `scripts/ops/deploy-self.test.mjs` | this change |
| `release-watcher` default poll is 2 minutes and handles HTTP `304 Not Modified` via `ETag` / `If-None-Match` | Connected Runners and desktop apps discover new releases within 2 minutes without redundant GitHub payload downloads | `apps/server/test/release-watcher.test.ts` | this change |
| Routine `workflow_run` / `schedule` desktop release within 20h of the latest full-platform release (`full_platforms=false`) | `package-arm64` and `package-linux` (including `cairn-runner-linux-x64.tar.gz`) build and publish valid `desktop-latest.json` (`arm64`) and `runner-latest.json` (`darwin-arm64`, `linux-x64`); `package-x64` and `package-win` are skipped | `scripts/desktop-release.test.mjs` | this change |
| Manual `workflow_dispatch` (default `full_platforms=true`) or ≥20h since the latest full-platform release | All 4 platforms (`arm64`, `x64`, `win-x64`, `linux-x64`) build, verify, and publish to the same `desktop-v*` release | `scripts/desktop-release.test.mjs` | this change |
| `verify-arm64-journeys` runs both `remote-server` and `local-server` modes in a single macOS runner job | Cuts 1 macOS runner slot and duplicate checkout/install/unpack while still blocking publish if either mode fails | `scripts/desktop-release.test.mjs` | this change |
| `preflight.mjs` active-run capacity probe encounters many historical runs | `readGhJson` allocates 32MB `maxBuffer` and filters active preflight runs via `--jq`, eliminating `spawnSync gh ENOBUFS` | `scripts/ops/preflight-rework.test.mjs` | this change |
| Routine preflight edits non-config files (`<=50` lintable paths or zero lintable paths) | `fastGatePlan` scopes `biome ci` to changed paths (or skips Biome when no lintable file changed) instead of rescanning all 3,291 files (~51s -> <1s locally) while CI `check-core` keeps full-repo `pnpm lint` | `scripts/ops/preflight-fast-gate.test.mjs` | this change |
| Local `--real-mac-runner` isolated stack verification | `launch.mjs` + `agent-passage.mjs` boots an isolated local Mac daemon connected to ephemeral verify server (`online=true, hubConnected=true`) without touching production DB, and reaps it on exit | `scripts/ops/agent-passage.test.mjs` | this change |
| Real-stack Golden Journeys regression gate without API mocks | Attachment upload -> artifact markdown panel -> reload and project creation -> instructions persistence -> secrets CRUD -> machines list execute against real Server + SQLite + built Web UI before landing | `scripts/packaged-journey-gate.mjs`, `apps/desktop/scripts/journeys/artifact-attachment-preview.mjs`, `apps/desktop/scripts/journeys/projects-and-settings.mjs` | this change |
