---
name: verify-step-claim
description: TLA+ model checking (TLC, one command ~1 minute) of cairn's step claim / heartbeat / abandoned release / finish report / stop-on-close. Use when changing tryClaim, heartbeatStep, ownedStep, finishStep, sweepAbandonedBuildSteps, sweepStaleMachines, sweepQuotaWaitSteps, stopActiveStepsAfterExit, fetchStop, the scheduler tick order, or the daemon's claim loop, recover, deliverStop, runStep heartbeat / session registration / finish.
---

# verify-step-claim

Model: `model/StepClaim.tla` (`model/P*.cfg`, `expected.txt`). Sibling `verify-merge-gate` models local/PR landing. Action-to-code correspondence and historical findings live in [correspondence.md](correspondence.md).

## When to run

Run when changing any covered file below or `scheduler.ts` `tick` sweep order (skip for copy-only or log-line edits).

```sh
.claude/skills/verify-step-claim/scripts/run.sh                              # all configs (~tens of min)
.claude/skills/verify-step-claim/scripts/run.sh P1_SingleExecutorPerMachine  # single property
```

Requires Java 11+ and `~/.cache/cairn/tla2tools-1.7.4.jar` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`; override with `CAIRN_TLA_JAR`, `JAVA`). Exit: `0` matches `expected.txt`; `1` verdict/counterexample changed; `2` tool/model error.

## Properties

- **P1 `SingleExecutorPerMachine`**: at most one `runStep` per step preparing/running on one machine.
- **P2 `OnlyHolderResultApplied`**: server only accepts reports from the current claim holder (except `orphan` crash-replay matching the current claim).
- **P3 `NoClaimAfterClose`**: closed/done tasks are never claimed again.
- **P4 `AcceptedStopReachesWorkers`**: after stop delivery, every running executor on that machine is interrupted.
- **P5 `ArchivedNeverClaimed`**: archived tasks are never claimed (`isNull(todo.archivedAt)`).
- **P6 `ArchivedStopSettles`**: claimed steps of archived tasks only settle as `stopped`.
- **P7 `ArchiveFlagMatchesStep`**: archive flag holds exactly while an archived task's step is claimed.
- **P8 `OrbOnlyOnOrb`**: `RequiresOrb` steps only claim/run on Orb machines (task `routeOverride` cannot drop rule constraints).

## Negative controls & triage

Expected-FAIL configs drop one guard each: `P5_ArchivedNeverClaimed__ClaimIgnoresArchive`, `P6_ArchivedStopSettles__ApplyIgnoresArchive`, `P8_OrbOnlyOnOrb__ClaimIgnoresExecutor`, `P8_OrbOnlyOnOrb__OverrideDropsOrb`. If an expected-FAIL passes, the model went vacuous.

On unexpected FAIL: walk the counterexample against [correspondence.md](correspondence.md). Real bug -> write up in code terms; model mistake -> fix model and re-run. Never weaken properties or bounds (`2` machines, `1` task/build/step, `MaxClaims = 2`, `MaxPartitions = 1`). Update `expected.txt` and `sync-commit` once verified against `main`.

## Coverage record

`run.sh` reads `sync-commit` and `coverage` below to report code drift:

sync-commit: 7edb3acfc

```coverage
  apps/server/src/services/machines.ts
  apps/server/src/services/machine-deps.ts
  apps/server/src/services/chief-turns.ts
  apps/server/src/services/step-lease.ts
  apps/server/src/services/machine-claim.ts
  apps/server/src/services/machine-routing.ts
  apps/server/src/services/dispatch-eligibility.ts
  apps/server/src/services/builds.ts
  apps/server/src/services/build-abandoned-sweep.ts
  apps/server/src/services/build-step-complete.ts
  apps/server/src/services/build-step-failure.ts
  apps/server/src/services/quota-wait.ts
  apps/server/src/services/scheduler.ts
  apps/daemon/src/machine-loop.ts
  apps/daemon/src/runner.ts
  apps/daemon/src/step-final-upload.ts
  apps/daemon/src/journal.ts
  apps/daemon/src/step-stops.ts
  apps/daemon/src/workspace.ts
```
