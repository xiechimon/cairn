# Prevent Stale/Offline Rule Runner Pins From Overriding Default Runner — plan, 2026-12-03

> Prior art: `docs/research/default-runner-vs-stale-rule-routing-2026-12-03.md`.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `poolResolution`, `resolveChiefCandidates`, and `resolveWorkerCandidates` prioritize an eligible calm `defaultMachineId` ahead of generic backup runners whenever `preferredId` is offline or strained; while an online explicit `ruleMachineId` still outranks `defaultMachineId` and `local-project` / `explicit-pin` / `host-subscription` locks stay intact | Changing per-task `todo.routeOverride.machineId` UI, `machineStrain` thresholds, or adding manual switch buttons back | `apps/server/src/services/machine-routing.ts` | `apps/server/test/stale-rule-machine-routing.test.ts` |
| 2 | `PATCH /api/machines/:id` with `isDefault: true` clears `routing_rule.machineId` on that team atomically via `clearTeamRuleMachinePins`; `seedClaudeCodeRules` filters out retired/unregistered machines and skips pinning `coordinator.machineId` when `team.defaultMachineId` already supports Claude Code | Re-introducing per-rule `Preferred Runner` pickers to Settings -> Models (`settings-routing.spec.ts` asserts none exist) | `apps/server/src/routes-resources.ts`, `apps/server/src/services/routing-rules.ts` | `apps/server/test/stale-rule-machine-routing.test.ts` |
| 3 | Startup `seed(db)` reconciles upgraded installs by clearing `routing_rule.machineId` where `team.defaultMachineId` points to a live registered machine and a rule still pins an offline, retired, or missing non-default machine; `routingRuleIssues` flags retired or offline non-default pins (including `coordinator`) when an online capable `defaultMachineId` exists, while `ruleFix` preserves valid chosen `provider`/`modelId`/`thinkingLevel` | Flagging a sole temporarily offline Runner when no other online capable `defaultMachineId` exists (`routing-settings.test.ts` stays green) | `apps/server/src/db/seed.ts`, `apps/server/src/services/routing-rule-issues.ts` | `apps/server/test/stale-rule-machine-routing.test.ts` |

## User scenario

Newcomer first: an owner opens Cairn on their MacBook, connects both their MacBook Runner and an always-on Linux box (`tw-dev`), and clicks **Set as default Runner** on `tw-dev` (or upgrades from an older version where an offline Mac mini was still saved on legacy `coordinator` and `session` routing rules). Without ever touching hidden SQLite columns, every new Coordinator turn and task routes deterministically to `tw-dev` instead of getting stolen by the MacBook on load failover, even when the old Mac mini is offline; if an API caller still pins a rule to an unreachable non-default Runner while `tw-dev` is online and capable, Settings -> Model Routing offers a one-click fix that clears the machine pin while keeping the user's free/custom model intact.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Legacy rule pins offline Runner A while `defaultMachineId` B (`tw-dev`) and idle Runner C (MacBook) are online | Failover selects B (`tw-dev`) exclusively even when C reports lower CPU utilization | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| Sticky prior Runner A is under CPU strain (`>90%`) while B (`defaultMachineId`) and C are calm | Busy overflow picks B (`defaultMachineId`) ahead of C | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| Owner clicks **Set as default Runner** (`PATCH /api/machines/:id { isDefault: true }`) on B while rules pin online/offline A | Both `coordinator` and `session` rules clear `machineId` to `null` and new steps run on B | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| Owner connects Claude subscription when `defaultMachineId` B already supports Claude Code alongside Runner C | `coordinator` rule keeps `machineId: null` so it stays anchored to B | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| Upgraded DB restarts (`seed(db)`) with `team.defaultMachineId` set to live B and rule pinned to offline A | `seed(db)` clears `routing_rule.machineId` to `null` cleanly while leaving online pins alone | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| API-pinned `session` or `coordinator` rule points to offline/retired A (even with `coordinatorRunsOnPi`) while online capable B (`defaultMachineId`) runs a custom/free model (e.g. `opencode-go`) alongside another provider | `ruleIssues` flags `machine-unusable` for A and `suggested` clears `machineId: null` while preserving the user's chosen `opencode-go` model | `apps/server/test/stale-rule-machine-routing.test.ts` | this change |
| Sole Runner A goes offline with `defaultMachineId: null` | `ruleIssues` remains `[]` with zero false warnings | `apps/server/test/routing-settings.test.ts` | later: baseline invariant already guarded by existing suite |
| Online rule pin A differs from `defaultMachineId` B or `local-project` / `explicit-pin` | Explicit online rule pin A still runs on A; hard locks wait on A | `apps/server/test/machine-pool-claim.test.ts` | later: baseline invariant already guarded by existing suite |
