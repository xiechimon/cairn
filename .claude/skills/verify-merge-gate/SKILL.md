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



## Negative controls & triage

Expected-FAIL configs and reachability witnesses are enumerated in `expected.txt`; if one passes, the model lost coverage or went vacuous.

On unexpected FAIL: walk the trace against [correspondence.md](correspondence.md) to separate real gaps from model mistakes. Never weaken a property or bound. Update `expected.txt` and `coverage.json` once verified.

