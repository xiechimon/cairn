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



## Negative controls & triage

Expected-FAIL configs are enumerated in `expected.txt`; if one passes, the model went vacuous.

On unexpected FAIL: walk the counterexample against [correspondence.md](correspondence.md). Real bug -> write up in code terms; model mistake -> fix model and re-run. Never weaken properties or bounds (`2` machines, `1` task/build/step, `MaxClaims = 2`, `MaxPartitions = 1`). Update `expected.txt` and `coverage.json` once verified against `main`.

