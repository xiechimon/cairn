# Default Runner Precedence & Stale Rule Pin Cleanup — Prior Art, 2026-12-03

> Purpose: ground Cairn's fix for stale/offline `routing_rule.machineId` pins overriding `team.defaultMachineId` against designated primary sources before changing routing or lifecycle code.
> Evidence tags: claims are marked `Measured` (directly inspected in primary docs/code in this session) or `Inferred` (deduced directly from measured facts).

## 1. Designated primary sources inspected

1. **Amp Runners (`https://ampcode.com/docs/cli/runners`, designated primary source in `.agents/skills/research/SOURCES.md`)**:
   - **Explicit runner targeting & directory binding (`Measured`)**: `amp --no-tui --runner-id <id>` binds remote threads to an explicit stable runner ID (or routes web-browsing orb traffic via configured computers sharing their network, moving to another online computer when one goes offline unless pinned with `amp net route <id>`).
   - **No ghost config override (`Inferred`)**: A user-configured global/workspace preference never remains shadowed by an unreachable hidden per-rule pin that the settings UI cannot inspect or clear.

2. **OpenBot (`github.com/nightly-labs/openbot`, `docs/ARCHITECTURE.md`, `docs/architecture/servers.md`, `docs/self-hosted-server.md`, `docs/research/openbot-feature-audit-2026-12-02.md`)**:
   - **Single explicit selected host (`Measured`)**: OpenBot stores one active server/host identity per user selection (`Server Settings`, explicit server claim / desktop hosting preference) rather than splitting an invisible per-rule `machineId` alongside a team default host.
   - **Live failover without hidden stale overrides (`Measured` in `docs/architecture/host-state-durable-object.md`)**: Host selection tracks live online presence cleanly so an offline or retired host does not hijack routing away from the owner's chosen host.

3. **T3 Code (`github.com/pingdotgg/t3code`, `docs/internals/05_remote.md`) & Earlier Cairn Prior Art (`docs/design/default-runner-and-platform-routing.md`, `docs/design/seamless-runner-switch-2026-12-01.md`)**:
   - **Explicit environment identity vs pool balancing (`Measured`)**: `default-runner-and-platform-routing.md` established `team.defaultMachineId` ("Set as default Runner") as the single team-level default after retiring per-rule `Preferred Runner` controls from Model Settings (`apps/web/e2e/settings-routing.spec.ts:23`).
   - **Cairn baseline defect (`Measured` in source)**:
     - `apps/server/src/routes-resources.ts:365-370` (`PATCH /api/machines/:id { isDefault: true }`) sets `team.defaultMachineId` without clearing legacy `routing_rule.machineId` rows.
     - `apps/server/src/services/routing-rules.ts:1068-1099` (`seedClaudeCodeRules`) hard-pins `routing_rule.machineId` even when `team.defaultMachineId` is already set and capable.
     - `apps/server/src/services/machine-routing.ts:371-419,454-466,511-523`: `liveMachineId()` returns `machineId` for offline unretired runners, shadowing `team.defaultMachineId` and falling into `poolResolution` `backups` sorted solely by `byLoadThenRunning` (letting an idle secondary laptop beat `team.defaultMachineId`).
     - `apps/server/src/services/routing-rule-issues.ts:58-102`: `ruleProblem` skips machine checks on `coordinator` when `coordinatorRunsOnPi()` is true, ignores retired/offline non-default rule pins when an online capable default Runner exists, and `ruleFix` overwrites healthy custom/free models with `defaultSessionChoice` instead of preserving the rule's chosen model while clearing `machineId`.

## 2. Prior-art comparison table

| Source | How default runner preference works | Behavior when an older runner goes offline | Hidden rule-pin conflict risk | Reference link |
|---|---|---|---|---|
| **Amp (`ampcode.com/docs/cli/runners`)** | Explicit `--runner-id` / workspace net-route settings (`Measured`) | Network sharing moves off offline hosts; explicit thread runner is visible at launch (`Measured`) | None — no invisible secondary rule column outranks visible config (`Inferred`) | [Amp Runners Docs](https://ampcode.com/docs/cli/runners) |
| **OpenBot (`nightly-labs/openbot`)** | Single selected host + explicit claim identity (`Measured`) | Online presence state governs active hosts (`Measured`) | None — host identity lives in one canonical selection (`Inferred`) | [OpenBot Self-Hosted Servers](https://github.com/nightly-labs/openbot/blob/main/docs/self-hosted-server.md) |
| **Cairn (current `origin/main`)** | Dual path: `team.defaultMachineId` in Runners page, plus hidden legacy `routing_rule.machineId` (`Measured`) | `liveMachineId()` keeps offline `ruleMachineId`, skipping `defaultMachineId` and load-balancing across laptops (`Measured`) | High — setting Default Runner leaves old `routing_rule.machineId` intact with zero UI visibility (`Measured`) | `apps/server/src/services/machine-routing.ts` |
| **Cairn (recommended pattern)** | Keep `team.defaultMachineId` canonical; clear stale `routing_rule.machineId` when setting default, seeding capable defaults, and booting upgraded DBs (`Inferred`) | Offline/busy failover prioritizes online calm `team.defaultMachineId` ahead of generic backups; API pins on dead hosts surface non-destructive fix banners (`Inferred`) | Eliminated — single default source + deterministic failover + self-healing upgrade (`Inferred`) | `docs/design/default-runner-vs-stale-rule-routing.md` |

## 3. Recommended pattern & code areas

1. **Deterministic failover to `team.defaultMachineId` (`apps/server/src/services/machine-routing.ts`)**: Pass `defaultMachineId` into `poolResolution` in both `resolveChiefCandidates` and `resolveWorkerCandidates`. When `preferredId` is offline/uneligible (or strained with calm backups), choose a calm eligible `defaultMachineId` ahead of arbitrary backup runners instead of sorting it against laptops purely by CPU/memory.
2. **Keep `routing_rule.machineId` aligned with `设为默认执行机` & `seedClaudeCodeRules` (`apps/server/src/routes-resources.ts`, `apps/server/src/services/routing-rules.ts`)**:
   - On `PATCH /api/machines/:id { isDefault: true }`, atomically clear `routing_rule.machineId` across the team (`clearTeamRuleMachinePins`) so switching the Default Runner takes effect immediately on both `coordinator` and `session`.
   - In `seedClaudeCodeRules`, avoid pinning `coordinator.machineId` when the team's `defaultMachineId` already supports Claude Code (preserving multi-runner pin behavior when the default Runner lacks Claude Code), and ignore retired/unregistered machines.
3. **Self-heal upgraded databases on boot & preserve chosen models in `ruleFix` (`apps/server/src/db/seed.ts`, `apps/server/src/services/routing-rule-issues.ts`)**:
   - On startup (`seed`), clear `routing_rule.machineId` when a team already has a live registered `defaultMachineId` and a rule still points to an offline, retired, or missing non-default runner.
   - In `routing-rule-issues.ts`, check retired or offline non-default `rule.machineId` pins when a live online capable `defaultMachineId` exists (including `coordinator` rules), while keeping single-offline-runner setups free of false warnings (`ruleIssues: []`), and keep valid `provider`/`modelId`/`thinkingLevel` intact in `ruleFix` when only `machineId` was unusable.
