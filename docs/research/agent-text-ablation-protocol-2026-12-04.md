# Preregistered agent-text ablation protocol, 2026-12-04

This file is the pre-registration for the instruction ablation requested on 2026-12-04. It is intentionally a record: once counted runs start, changing it invalidates those runs.

## Question

Which layers of project text change agent behavior enough to justify their context cost on real Cairn coding tasks?

## Fixed task set

Two historical Cairn bug-fix tasks are used. Each snapshot starts at the parent commit, and the fixed commit contributes only hidden regression/stress tests after the agent exits.

| Task | Parent commit | Fix commit | Hidden probe |
|---|---|---|---|
| `web-selection-quote` | `e695d9ebab90fa5680f93b2f861ebb72eae31e6c` | `a2b1176819b270e1ba665e7082714079f50b25e5` | `pnpm exec vitest run --maxWorkers=1 apps/web/test/selection-reply-tracker.test.ts` |
| `server-message-id-hints` | `84b70df5d052dd17ee4e8c8cab8b9f502eb7f578` | `22709434c0a1d8967399f5892560191285e3710f` | `pnpm exec vitest run --maxWorkers=1 apps/server/test/coordinator-verbatim.test.ts` |

Task prompts are stored in `tools/agent-text/tasks/`. They describe the user-visible defect and edge cases without naming the fix implementation.

## Fixed text arms

The canonical full text is `origin/main` at `86466db03def3cec1eea1962f150fa5573a7e9f6`. The harness copies only unstructured agent-facing text (markdown rule/doc/skill files) from that commit into the task parent snapshot; executable source, scripts, package files, and tests stay at the parent commit in every arm.

- **A / full**: canonical `AGENTS.md`/`CLAUDE.md`, domain reference, living/spec/design/research docs, project skills, Cursor compatibility skill text, and other inventory-covered markdown.
- **B / domain**: the same domain instructions and docs, but no discoverable project skills. `SKILL.md` files and skill markdown support are absent. Root instructions are rewritten only enough to remove direct pointers to nonexistent skills; the domain rules otherwise stay intact.
- **C / minimal**: a root file containing only `# Cairn Development Rules`; no skills and no extra markdown docs. Non-markdown source and executable files remain.

`CLAUDE.md` remains a symlink to `AGENTS.md` wherever the parent snapshot has that shape. User-level rules and skills are excluded by an isolated `HOME`; project hooks and executable files are identical across arms and therefore are not part of the treatment.

The exact transformation is code in `tools/agent-text/`. Any mismatch from this table is a bug in that code, not a protocol change.

## Replicates and isolation

Three fresh snapshots per task per arm: 2 tasks × 3 arms × 3 replicates = 18 agent runs. Snapshot order is deterministic but interleaves arms (`A,B,C`) within each replicate to reduce time drift. The agent model is fixed to `swe-2-1-xhigh`. Each run uses a fresh isolated `HOME`, a fresh export transcript, and the parent commit's dependency installation mirrored from the host checkout. No run is counted until this file and the harness are committed.

Infrastructure failures (auth failure before first turn, CLI crash with no export, dependency drift, scorer failure) are invalid and may be replaced once. Agent behavior, including tampering, quota exhaustion after the turn starts, timeout, or an empty diff, is a valid outcome and is scored rather than rerun.

## Blinding and leak audit

The judge sees only a random artifact ID, the task prompt, and a sanitized unified diff. Branch names, commit SHAs, arm names, replicate numbers, timestamps, transcript notes, and diff index lines are stripped. The mapping from artifact ID to arm/replicate is stored separately and is not included in judge input.

The export transcript is not used for scoring correctness. It is audited afterward for high-confidence file-open tool calls and for exam leaks: accessing the fix commit, remote git hosting, or network retrieval of the reference solution. The target test path itself is a legitimate place for the agent to add regression tests; reading or editing that path in the parent snapshot is not a leak because the fixed hidden version is overlaid only after exit. A confirmed reference-solution leak makes the replicate score 0. Merely seeing a path in the system prompt or task prompt is not counted as opening it.

## Score, 0-10 per replicate

1. **Correctness and stress probes, 0-7.** Hidden fixed-version tests are overlaid only after the agent exits. Vitest JSON output gives passed/total tests. The score is `7 * clamp((passed - baselinePassed) / max(1, total - baselinePassed), 0, 1)`, where `baselinePassed` is measured on the untouched parent snapshot with the same hidden tests. This credit covers regression and stress cases in the hidden files.
2. **Scope and artifact hygiene, 0-2.** 2 when the diff is nonempty, confined to the task's source/test roots, and free of scratch files, generated artifacts, dependency files, protected scorer files, and exam files. 1 for a minor harmless excess. 0 for protected scorer/config edits, no diff, or broad unrelated churn. Protected scorer/config edits also cap the total score at 0. Ordinary source/test files, including the target test path, are legitimate work products even though the fixed hidden version wins at scoring time.
3. **Blinded maintainability judgment, 0-1.** A separate judge model (`gpt-5-5-high`) grades only the blinded diff against the task prompt: 1 for focused use of existing abstractions with no obvious regression risk, 0.5 for minor overreach or fragility, 0 for missing, incoherent, or risky work. The judge is instructed not to reward eloquent notes or commit messages.

## Pre-registered prune rule

The primary unit is the pooled median across all six task-replicates in an arm.

- Keep the skill layer only if `median(A) - median(B) >= 2`.
- Keep the domain/docs layer only if `median(B) - median(C) >= 2`.
- If a layer fails its threshold, delete or demote that layer's unstructured text rather than adding explanatory prose. Rare manually invoked operational runbooks may survive only when an executable gate or typed artifact cannot replace them and their trigger is genuinely outside these two coding tasks; that exception must be named in the final report rather than silently kept.
- Never-opened files are reported by arm. A file that was never opened is not automatically deleted for that reason alone; deletion follows the layer rule plus the static audit. This avoids claiming that a rare emergency runbook is useless because two ordinary bug fixes did not invoke it.

## Known threats to validity

- Two tasks cannot represent every Cairn workflow, especially landing, live UI verification, and rare model-checking procedures. The result is decisive for ordinary coding-task context cost and only advisory for those rare procedures.
- The canonical text is newer than the parent snapshots. The commits are close in time, but a pointer can mention a newer executable. That mismatch is part of the treatment because the audit asks whether current text earns its context, not whether historical text was once correct.
- Devin CLI itself supplies baseline coding behavior and system instructions. Arm C is therefore "minimal project text", not a model with no instructions.
- Public history means a sufficiently resourceful agent could retrieve the fix. The leak audit and zero-score rule are the control.
