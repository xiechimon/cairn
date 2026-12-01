---
name: verify-merge-gate
description: TLA+ model checking for Cairn's local landing, plus a historical model of the retired verdict gate. Use when changing applyMergeLanding, decideLocalMerge, landLocalMerge, localMergeAuthorizationRefusal or localMergeRecheckAuthorization.
---

# verify-merge-gate

Models: `model/MergeGate.tla`, `model/LocalLanding.tla`, `model/RepeatedVerdict.tla`, `model/ReviewHeadCausality.tla` (`model/P*.cfg`, `expected.txt`). Action-to-code correspondence and findings live in [correspondence.md](correspondence.md).

## When to run

Run when changing any covered file below (skip for copy-only or log-line edits).

```sh
.claude/skills/verify-merge-gate/scripts/run.sh                                # all configs (~75s)
.claude/skills/verify-merge-gate/scripts/run.sh P1_MergeBoundToJudgedPatch     # one (~2s)
```

Requires Java 11+ and `~/.cache/cairn/tla2tools-1.7.4.jar` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`; override with `CAIRN_TLA_JAR`, `JAVA`). Exit: `0` matches `expected.txt`; `1` changed; `2` tool/model error.

## Properties

- **P1 `MergeBoundToJudgedPatch`**, **P2 `StaleVerdictNeverSatisfies`**, **P5 `RepeatedVerdictRemainsBlocked`**, **P6 `ReviewHeadWasObserved`** (`MergeGate.tla`, historical verdict model).
- **P3 `LocalLandingBindsJudgedPatch`**, **P3E `DriftHasWayOut`**, **P3G `LocalLandingHeldAuthorization`** (`LocalLanding.tla`).

## Negative controls & triage

`P1N`, `P2N_UnboundVerdicts`, `P1H_UnboundReviewHead`, `P4_MergeRechecksDigest`, `P3A`–`P3D`, `P3F`, `P3H`, `P1U`, `P2U`, `P1HU` drop one guard each; `R1`–`R6` and `P3R1`–`P3R5` are reachability witnesses (all expected FAIL in `expected.txt`). If any expected-FAIL turns PASS, the model lost coverage or went vacuous.

On unexpected FAIL: walk the trace against [correspondence.md](correspondence.md) to separate real gaps from model mistakes. Never weaken a property or bound. Update `expected.txt` and `sync-commit` once verified.

## Coverage record

```coverage
  apps/server/src/services/merge-gate/readiness.ts
  apps/server/src/services/merge-gate/github-facts.ts
  apps/server/src/services/merge-gate/github-port.ts
  apps/server/src/services/merge-gate/paths.ts
  apps/server/src/services/merge-gate/model-identity.ts
  apps/server/src/services/merge-gate/model-roster-data.ts
  apps/server/src/services/merge-gate-github.ts
  apps/server/src/services/builds.ts
  apps/server/src/services/build-github-merge.ts
  apps/server/src/services/build-merge-request.ts
  apps/server/src/services/build-step-state.ts
  apps/server/src/lib/git.ts
  apps/server/src/services/machine-merge-landing.ts
  apps/server/src/services/machine-finish-step.ts
  apps/server/src/services/machine-claim.ts
  apps/server/src/services/local-merge.ts
  apps/server/src/routes-machine.ts
  apps/server/src/lib/github.ts
  packages/shared/src/records/project.ts
  packages/shared/src/protocol/machine-wire.ts
  apps/daemon/src/merge-decision.ts
  apps/daemon/src/local-merge.ts
  apps/daemon/src/step-local-merge.ts
  apps/daemon/src/machine-client.ts
  apps/daemon/src/git.ts
```

sync-commit: 58d7451ee
