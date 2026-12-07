# verify-merge-gate correspondence & findings

Disclosed reference for `SKILL.md`. Consult when a TLC run goes FAIL/ERROR or `run.sh` reports code drift after `sync-commit`.

## Known findings (assessed 2026-11-16; details in `evidence/findings.md`)

- **F1 (P4, historical model)**: `mergeThroughGithub` merges with a checkpoint SHA pin and GitHub required checks, not a Cairn verdict or digest.
- **F2 (P1H, model-only)**: dropping only the review-head equality still yields a counterexample, so the head check is load-bearing on its own.
- **F4 (local path, wired)**: `enqueueLocalMerge` (`local-merge.ts`) records the delivered commit and default branch head; `landLocalMerge` (`apps/daemon/src/local-merge.ts`) holds only on an uncommitted checkout, builds a squash or merge commit, and updates the ref via `landGitSquash` (`git update-ref --stdin`).
- **F6 (hosted landing, not covered by P3)**: `applyMergeLanding` (`machine-merge-landing.ts`) awaits `isAncestor` then checks then `updateBranchRef`, so an intervening advance can be overwritten (`evidence/local-landing-race.json`).
- **F7 (model mistake, kept as evidence)**: `evidence/future-review-head-red.log`, `evidence/causal-models-green.log`, `evidence/repeated-verdict-original-red.log`.
- **F8 (`P3R5`)**: race between `AuthorizeLanding` and `RevokeAuthorization` before `LandLocal` (model-only now that `landLocalMerge` skips server re-check).

## Action to code correspondence

The server is single-process with synchronous SQLite writes; the model splits actions by `await` and re-reads.

`MergeGate.tla`:
- `RecordVerdict(k, outcome, head)`: model-only; nothing writes verdicts on today's GitHub merge path.
- `PushCode` / `PushEvidence`: head and digest move vs head-only move.
- `UpdateBranch`: PR branch takes moved base (`requireUpToDate` / `pr-behind-base` retired).
- `BaseMoveBenign` / `BaseMoveInteracting`: default branch moves; compare base changes.
- `Evaluate`: model-only; `ExecuteMergeGithub`: `mergeThroughGithub` (`sha: checkpoint` pin).

`LocalLanding.tla`:
- `JudgeLocalPatch`, `LocalPatchChange`, `LocalBaseMove`, `CreateCommit`: delivered commit and default branch head tracking.
- `DecideLocalMerge`: `decideLocalMerge` (`apps/daemon/src/merge-decision.ts`). `RecheckPatch` / `RecheckBase` are model-only.
- `LandLocal`: `landGitSquash` (`apps/daemon/src/git.ts`); under `AuthRecheck` requires `rechecked` (model-only).
- `AuthorizeLanding` / `RevokeAuthorization`: model-only (`landLocalMerge` no longer calls server re-check).
- `Rejudge` / `Rebuild` / `RebuildRefreshesChecks`: new `enqueueLocalMerge` / rebuilt commit.

## Bounds and assumptions

- Three heads, two digests, two bases (`MaxRejudges = 2`). Fail-closed on unreadable input.
- Out of scope: scheduler/chief wiring, CI loop, `unstable` mergeable-state, cross-repo/fork PRs, liveness, daemon merge step itself, `base-not-default`.
