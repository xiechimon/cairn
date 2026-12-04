# 28 · Bootstrap closed loop: pacman self-authored PRs, self-merged PRs (goal-mode execution plan)

> Status: **under construction** (drafted 2026-10-20, based on main `af161e3`). The same day, the user confirmed D1–D7 of §3 in-session with the goal prompt from §7.4; the product part (D1–D6) landed as ADR 0021. Construction tickets #1401–#1409, progress in §8.
>
> References: poteto "here's how i shipped 2,500 PRs last month to production" (https://x.com/poteto/status/2102050467505430555, 2026-09-21, 38 minutes; the 882-entry subtitle track and 19 keyframes were checked line by line, not second-hand retelling); the same author's 2026-08 tweet "because of Dune, my agents now merge their own PRs. i do code review now by looking at what they landed on main when i was away or asleep"; the pstack merge flow (the owner / verifier / root triangle; the writer does not approve their own merge). In-repo: ADR 0007 / 0014 / 0018 / 0019, spec 18 §5, spec 23, #1137 / #1150 / #1153 / #1250 / #1254 / #1256.

## 0. Goal and end state

**"It" = the pacman product itself**, not the Claude Code lanes. The lanes already self-merge today: ADR 0007 has lanes arm `gh pr merge --squash --auto` when opening PRs, and GitHub merges once CI is green. This plan wants the other loop — the pacman instance running on mea, against the `xiechimon/pacman` repo, claiming tickets itself, writing them itself, opening PRs itself, verifying itself, merging itself.

**Graduation criteria (end state, machine-checkable)**:

1. The pacman instance on mea, against `xiechimon/pacman`, lands 5 consecutive `ready-for-agent` tickets with **zero user clicks**: claim → dispatch → plan → build → open PR → grind CI green → three-perspective review + independent verification (verdict bound to the exact patch) → merge-readiness gate all green → squash merge → issue closed → todo `done`.
2. After those 5 merges, main's `check` / `pack-smoke` / `e2e-gate` all green, no rollback within 24 hours.
3. Every PR body passes the `pr-evidence` gate, evidence in `docs/verify/<ticket>/`, raw links pinned to SHAs.
4. The five negative controls all intercepted as expected (§4 P8).

The user's role becomes the line from the video: afterwards, look at what landed on main, spot-check, roll back, promote corrections into gates. This also settles the debt of spec 18 §5 honest-list item 1 ("better" depends on unattended operation coming true).

## 1. What the video said, and where pacman already stands

The video's main line is not "how to let agents merge" but **trust**: merge authority is a byproduct once enough trust accumulates. Her path, checked item by item against pacman's status quo:

| Video claim (timestamp) | pacman status quo | Gap |
|---|---|---|
| Trust curve (05:20): the 1–5-agent stage relies on watching every session; scaling parallelism without trust = a pile of slop PRs and regressions | Multi-lane parallelism + chief dispatch + #1153 dual-machine continuous dispatch, already measured in practice | Trust has not landed as a **machine-judgeable merge eligibility** — verdicts are scattered in message lines, entering no gate |
| Verification skill = feature map (for context) + CLI (for control), "THE AGENT CAN VERIFY ITS OWN WORK" (08:28) | `verify-pacman` is already the pstack six-section form (Launch / Doctor / Drive / Evidence / Cleanup / Helpers), 36 maps in `features/` | 101 scripts under `scripts/`, more than half of them one `drive-<ticket>.mjs` per ticket — exactly the shape she names as to-eliminate (every session writes its own script); evidence archiving is done by hand-copy |
| Correction ladder (15:40): codebase > static analysis (lint/compiler/ci) > rules/bugbot > skills > style guide, the earlier the better | Many gates: ui-debt / registry / consumer-shape / lane-file / spec-parse / drizzle drift / pr-evidence / pr-tasks | No mechanized "one correction → one rung up" loop; the PR review scorecard (removed 2026-11-26) still sits on rung 5 (relies on humans reading) |
| Gardening (24:28): delete debt → single paved path → lint anti-patterns; "Each copy makes the next copy likelier" | The ratchet baseline (only goes down) exists | No periodic gardening task |
| Outer-loop automation (31:57): Slack/Sentry events automatically pull a cloud agent, auto-reproduce, auto-open a PR | The only webhook was GitHub's `issues/labeled` (retired 2026-11-28), and the server is inside a tailnet GitHub cannot reach; `ci-loop.ts` polls check-runs at 60s | No issue polling; chief's `issues` / `pull_requests` / `workflow_runs` tools are empty stubs |
| Agents self-merge PRs (2026-08 tweet; pstack: an independent verifier issues a verdict on the exact head, root merges, CI must be green on the latest base) | Merging stays with humans (ADR 0018 "the merge action stays with humans", #1256 hard-blocks the machine entry); the github-shape merge step does not land server-side | The body of this plan |

Conclusion: pacman's repo rules and gates have already climbed to the middle-upper ladder (which is also the precondition for lanes arming auto-merge). What is missing is three things **in the product**: verdicts bound to patches, merge authority delegated per policy, and outer-loop intake.

## 2. Status inventory (af161e3; three-way research + spot checks)

### 2.1 Reusable

- **Intake**: none ships. The GitHub issue webhook and the labelled-issue import were retired on 2026-11-28; a task enters from the Coordinator or from a person, and a task that works a GitHub issue does it through its own `gh` or a GitHub MCP connector.
- **Dispatch**: chief `run_builds` (`withPlan` verdict, ADR 0014); `split_todo` dependency edges + automatic wave dispatch (`advanceSplitWaves`); the confirm gate auto-confirmed by chief (#1254).
- **Execution**: the 7-member persona roster (ADR 0018); per-machine worktree; daemon push; agents open PRs with the machine's `gh`; `github-probe.ts` backfills `prUrl/prNumber`; machine-switch continuation (#1153 leg-8).
- **CI**: `ci-loop.ts` red → `[ci-fix]` same-branch repair step (3-round cap) → green → `review` + verify steps.
- **Review / verification**: three-perspective review fan-out (CodeReviewer / SecurityAuditor / TestEngineer), `blocking` findings auto-rework; verify step structured verdict `{passed, conclusion, evidence[]}`.
- **Guardrails**: the second-PR guard (#1217); the push permission switch (`AGENT_TOOL_PUSH`, which a merge requires); branch protection `strict: true` + required checks `check` / `pack-smoke` / `e2e-gate`; `allow_auto_merge` / `allow_update_branch` already on.
- **Repo rules**: `pr-cairn` (What / Proof / Review / Risk body, with optional Upstream), `verify-pacman`, the PR review scorecard (removed 2026-11-26), the issue label vocabulary (`ready-for-agent` is ready-made as the ticket-claim queue), the chief-dispatch hillclimb evaluation (36–64 cases, a regression gate).

### 2.2 Break points (ordered by blocking severity)

| # | Break point | Source |
|---|---|---|
| G1 | **Merge authority**: chief / MCP `merge_builds` hard-blocked; ADR 0018 fixed "the merge action stays with humans" | `chief-tools.ts:856-864`, `mcp-face.ts:365`, `message.ts:55` |
| G2 | **The github-shape merge step does not land**: the daemon merges `origin/main` into the conv branch and pushes; server `applyMergeLanding` returns directly for non-hosted; the todo becomes `done` but the PR is not merged. If a human merges on GitHub, pacman does not notice; the card is stuck at `review` forever | `machines.ts:2024-2052`, `runner.ts:2017`, `prompts.ts:40` |
| G3 | **Server has no PR write surface**: `lib/github.ts` write operations are only create-issue and edit-issue-title; no merge, update-branch, commit status, PR comment | `lib/github.ts:13-16` |
| G4 | **Verdicts not bound to patches**: verify verdicts have no `headSha`; the verifier commits evidence on the builder's writable branch (the head moves with it); `passed:false` blocks nothing; review can only be triggered manually | `verify.ts`, `builds.ts:661`, `builds.ts:1719` |
| G5 | **ADR 0018's chief go/no-go mini-merge step not implemented**: the three reviews each independently trigger rework | no corresponding code |
| G6 | **ci-loop stops at `review`**: nobody watches the later BEHIND / DIRTY / post-merge CI; check-runs are read by branch ref instead of head SHA; neutral / skipped / cancelled all count as green | `ci-loop.ts` |
| G7 | **Intake is not autonomous**: no issue polling; the webhook is unreachable inside the tailnet; chief's GitHub read tools are empty stubs | `chief-tools.ts:393-398`, `mcp-face.ts:270-275` |
| G8 | **Blocking findings only go through replanning**: a review-gate blocking always goes back to `planning` and through confirm again; there is no direct repair round | `builds.ts:1322-1328` |
| G9 | **Suspected defect**: the review gate's `wakeFacts` still give chief the confirm gate's "auto-confirm" copy; if chief calls `confirm_builds` it first lands a "passed confirmation" line then 409s (read-only inference, tests not run) | `chief.ts:638-662`, `builds.ts:1054` |
| G10 | **No backstop for self-modification risk**: what pacman merges into main is its own server / daemon code; on mea there is no deploy, no rollback, no last-known-good version | no corresponding script |

## 3. Pre-launch rulings (user decisions)

Each entry has a recommendation. The goal session builds only on the rulings fixed here, and stops on any unruled item.

| ID | Question | Recommended ruling | Reason |
|---|---|---|---|
| **D1** | How merge authority is delegated | New ADR 0021 amends ADR 0018's "the merge action stays with humans": project-level `mergePolicy = human \| shadow \| autonomous`, **default `human`**. Under `human` the #1256 hard block stays as is; `shadow` only computes the gate and never merges; `autonomous` has the server merge when the merge-readiness gate is all green | README's selling point is "Gated by design"; the external default is unchanged; pacman's own-use project opts in separately. `shadow` is exactly pstack's autopilot-stack: the same loop, nothing fires, accumulate comparison data before delegating |
| **D2** | Who executes the merge | On the autonomous path the **server** calls the REST merge through `lib/github.ts`, with the `sha` parameter (the head must equal that value for GitHub to merge), squash. The squash message is assembled by the server: the subject takes the PR title in repo-rule form, and the body's last line is fixed as `closes #<the issue number of sourceRef>` | Merge authority is not handed down to the agent machine's `gh` login; the `sha` parameter makes "the verdict corresponds to the exact head" backstopped at the platform layer; the repo rule "the closing keyword goes in the commit message" is guaranteed by code, not by the agent remembering (ladder rung 1 in the video); credentials reuse the team `github_connection` (scope already includes `repo`) |
| **D3** | What the verdict binds to | Bind the **patch digest** `patchDigest` = over the file list of `compare/{base}...{head}` (excluding `docs/verify/**`), take for each file `[status, filename, previous_filename, blobSha, patchSha]`, JSON-encode the tuples, sort, and sha256 them (both ends bound on renames; `patchSha` is the sha256 of that file's patch text — on a conflict resolved keeping this PR's version, the blob is unchanged while the patch changes); the verdict also records `headSha`. Recomputed at merge; a digest mismatch = verdict expired = re-verify | update-branch merges main in; as long as main's new commits do not touch the files this PR changes, the digest is unchanged and the verdict need not rerun (saves tokens); if touched, the digest changes and the verdict is re-verified (the conservative direction); the verifier commits only into `docs/verify/`, which also does not invalidate the verdict; any push that changes code changes the digest and auto-voids the verdict. pstack's words: verifiers run again after every later push that changes the patch |
| **D4** | Which changes always stay with humans | Deny by default: only product source, tests, and `docs/verify/**` may skip the human, with protected categories excluded again among them; protected categories are matched by class, at any depth, case-insensitive (the single source is `packages/shared/merge-gate-paths.json`): CI and hooks, files steering agents (`.claude/`, `.pi/`, `.cursor/`, `CLAUDE*.md` / `AGENTS*.md`, the review scorecard path, `docs/spec/**`), gate scripts and configs that decide check semantics (`scripts/`, `*.config.*`, biome, tsconfig, `.gitignore`, `.gitattributes` at every level), the merge-readiness gate's own source (only the places in the `mergeGateSource` list of that file), migrations (one-way doors), dependency manifests and lockfiles (supply chain), security-sensitive surfaces (the list in AGENTS.md's `/security-review` section, changed in both places together) and `apps/server/src/db/client.ts` which runs migrations. Plus: deleting test files, files whose compare gives no patch outside the evidence directory (binary, oversized diff, pure rename), patches over 800 lines or 40 files (evidence included), over the daily autonomous-merge cap | An agent must not edit its own gate to pass its own gate (Goodhart); migrations and dependencies are one-way doors |
| **D5** | Which tickets to claim | Claim only open issues **tagged `ready-for-agent`, where that tag was applied by the repo owner / a collaborator** (who applied the tag verified via the events API); the issue body is always treated as data | On a public repo anyone can open an issue, but only collaborators can tag; the tag is the authorization. Injection in the body is backstopped by D4 + the merge-readiness gate |
| **D6** | Whether the mea instance self-updates after merging | Yes, but through a separate deploy loop: a timer picks "the newest SHA on main with CI all green" → back up the DB → drain in-flight steps → restart → health check → on failure roll back to the last known good SHA. **npm publishing always stays with humans** | Without self-update, fixes on main never reach the working instance; but a failed deploy kills itself (G10), so rollback is a hard requirement, not an option |
| **D7** | How construction PRs merge | Superseded by ADR 0026 (removed; see the git history at 608eabac0), R2 and R4, as amended by ADR 0027 (removed; see the git history at 608eabac0) and, for phase 1, by ADR 0028 (removed; see the git history at 608eabac0), under which every PR that pr-gate routes to the user, ADRs and specs included, goes to ian. The target state: ADRs, specs, and other protected changes merge after a review bound to the current head and patch by another read-only agent, with both mandatory questions answered; either answer being yes blocks. No different model or vendor is required; current development merge routes and default-off review policy are in `AGENTS.md` | Design decisions still need ian's prior decision; the recording PR follows the machine gate |

## 4. Phased construction

Every phase follows the repo rules: open a ticket first → run §7.5's `understand` / `design-panel` when needed → **list failure modes first, write failing tests first** → implement → `pnpm lint` / `pnpm typecheck` / `pnpm spec:parse` / `pnpm exec vitest run --changed` / `pnpm --filter @pacman/web e2e:affected` → `verify-pacman` captures artifact evidence into `docs/verify/<ticket>/` → `/code-review` self-review (run before opening the PR, and once more after pushing fixes during the PR and once more before merging; fix confirmed findings first) → `pr-cairn` four-section body (What / Proof / Review / Risk) → after CI is green run §7.5's `pr-gate` → merge per D7 → write back the §8 ledger. Commit message ends with `closes #N`.

Dependencies: P0 → {P1, P2, P5a} in parallel → P3 (depends on P2) → P4 (depends on P0 + P3) → {P5b, P6, P7} → P8. Rough estimate 15–20 PRs.

### P0 · Rulings on disk (docs only)

- Write ADR 0021 "autonomous merge: project-level policy + patch-bound verdicts + protected paths", the body collecting D1–D6; add a revision pointer at ADR 0018's head (the ADR body is not edited; per repo rules a new ADR overturns).
- Open one issue each for P1–P8, the ticket body listing failure modes and acceptance items, backfilling the ticket numbers into the §8 ledger.
- **Acceptance**: ADR 0021 merged by the user (D7).

### P1 · Verification CLI convergence (the video's Control Glass)

- Converge the launch / doctor / drive / capture / cleanup scripts under `verify-pacman/scripts/` into one entry: `node .claude/skills/verify-pacman/scripts/vp.mjs <launch|doctor|list|drive <feature> [case]|capture|archive <ticket>|links <ticket>|cleanup>`.
- Each `features/*.md` gains "how the user gets there" (route, shortcut, which element to click) and the corresponding `drive` subcommand name — the other half of the video's feature map.
- `archive <ticket> --from <evidence-dir>` copies the named directory under `.claude/verify-evidence/` into `docs/verify/<ticket>/` (copy only; refuse if the destination exists, ADR 0015); after commit and push, `links <ticket>` prints raw links pinned to SHAs (previously this step was done by hand; not listed in §2.2 but it was a break point in the evidence chain). Raw links only resolve after the commit is pushed, so copy and link-printing are two subcommands.
- Add a static gate: any new script matching `drive-\d+` goes red (lifting "one script per ticket" from rung 5 to rung 2). **The existing drive scripts are not deleted** — ask the user before deleting code that "looks intentional" (CLAUDE.md).
- **Failure modes**: subcommand behavior drifts from the old scripts; feature-map selectors go stale (check selectors against the running app); two lanes' stacks collide (each launch allocates free ports and records them per worktree; every script reads that record).
- **Acceptance**: a fresh session given only `vp.mjs --help` and the feature map end-to-end verifies 3 existing features and archives evidence; negative control: deliberately plant a regression and the CLI drive catches it.

### P2 · GitHub PR surface + merge reconciliation

- `lib/github.ts` gains: read PR (`state` / `merged` / `draft` / `mergeable_state` / `head.sha`), `update-branch` (with `expected_head_sha`), merge (with `sha`), commit status, `compare` file list, PR review and comment reads. Endpoints and parameters verified per CLAUDE.md's external-API discipline before construction, not from memory.
- **Reconciliation loop**: `ci-loop`'s candidate set widens from `building` to `building | review` (github-shape builds with a `prNumber`):
  - PR already merged (whoever merged it) → todo `done`, a system line lands naming the merge SHA, split waves advance;
  - PR closed without merge → todo `failed` + reason;
  - BEHIND → `update-branch` (under the `human` policy, only prompt, do not act);
  - DIRTY → append a `[merge-conflict]` build step on the same branch (merge main in and resolve, force-push forbidden, same-branch continuation rounds per spec 23).
- check-runs are now read by **head SHA**, not branch ref; neutral / skipped / cancelled no longer all count as green (only the required-check list counts).
- **The manual merge path is also fixed**: the github-shape "finish + merge" becomes the server merging via API (with `sha`), no longer relying on the LLM obeying the prompt line `请把本会话分支的改动合并到默认分支`. This is a defect fix for all users, independent of autonomy.
- Fix G9: first write a failing test that reproduces it, then change the review gate's wake copy.
- **Failure modes**: GitHub 429 / 404 / network error → fail-open, retry next round (ci-loop discipline); a human advances the phase within the network window → re-read before writing; the same PR pointed at by two builds (#1217 guard); merge returns 405 (not mergeable) → re-evaluate next round, no retry bombing.
- **Acceptance**: integration tests with a fake GitHub cover the four states; measured on mea: "manual merge on the GitHub web page → the card turns done within 1 minute".

### P3 · Merge-readiness gate (patch-bound verdicts + automated review / verification + chief go/no-go)

Cairn does not settle a separate set of review and verification verdicts to merge a GitHub PR. The server checks the required GitHub contexts at the pinned head. Local landing has its own patch and base recheck. See the [dated plan in Git history](https://github.com/xiechimon/cairn/blob/ecff26831/docs/spec/28-bootstrap-closed-loop-self-authored-self-merged.md) for the superseded design.

### P4 · Autonomous merge (policy + executor + brakes)

For changes to Cairn itself, follow [the tested-SHA landing process](../design/tested-sha-landing.md). It uses the preflight checks, direct landing on `main` and the `main-guard` revert, not PR review verdicts.

### P5 · Autonomous intake + internalizing the repo rules

- **P5a intake**: retired on 2026-11-28. The labelled-issue poller and the `pacman` webhook this section planned never ship: Cairn answers no GitHub webhook, imports no issue and mirrors no issue state, so a task enters from the Coordinator or from a person. chief's `issues` / `pull_requests` / `workflow_runs` become real reads.
- **P5b PR feedback backflow**: under `autonomous`, human or bot review comments on the PR enter a same-branch repair round (same form as `[ci-fix]`); replies and resolution are done by the repair round's agent with `gh`.
- **Internalizing the repo rules**: measure once in a daemon worktree — `AGENTS.md` / `CLAUDE.md` natively read by the engine (spec 24), `.claude/skills/pr-pacman` and `verify-pacman` usable, `pnpm lint` / `typecheck` / `spec:parse` runnable, the body passes `pr-evidence`. Whatever does not hold is patched into the run brief (spec 24) or the Implementer persona copy. The daemon `commitAll`'s in-branch commit form is `<kind>: <title>`, different from the repo rule `<scope>(<ticket>): <subject>`. The message squashed into main depends on who initiates the merge: the autonomous path takes the D2 server-assembled message; clicking merge inside pacman also merges via server REST (#1403); when no message is passed, GitHub follows the repo settings (single commit: that commit's message; multiple: the PR title plus each commit's message), so a single-commit PR carries `<kind>: <title>` into main. Hence the alignment is server-side: the REST merge uniformly passes `commit_title` (the PR title) plus D2's body last line; in-branch commits are unchanged; the PR title itself is aligned to the repo rules by P5.
- **Failure modes**: retired with P5a — the poller's link-evidence, rate-limit, refused-import and closed-issue reconcile rows describe no shipped path. P5b's own repair round is unchanged.
- **Acceptance**: retired with P5a — tagging an issue on GitHub starts nothing in Cairn.

### P6 · Correction loop + gardening

- New in-repo skill `.claude/skills/correct/`: input one correction (an autonomous merge rolled back, a human rejecting at the review gate, a mis-release during `shadow`), grade it per the video's ladder (codebase > lint/CI > rules > skills > review scorecard), prefer the highest feasible rung, and output a ticket tagged `correction`; a new gate must use that real mistake as its negative control (pstack same rule).
- Triggers: rollback, rejection, the same class of blocking finding appearing a second time. A ci-fix that finally turns green opens no correction ticket; the `[correction:ci-fix-green]` event is still recorded and read by retry lessons. The ticket runs the autonomous loop as usual (but gate edits are a D4 protected path, merged by humans).
- Gardening: a weekly scheduled task — lower the ratchet baselines (ui-debt, lint-warning-cap, feature-map staleness baselines), clean dead classes (dead-class-gate), refresh the feature map; each item is an ordinary ticket on the same loop.
- **Acceptance**: run one real misjudgment from the `shadow` period through "correction → new gate → negative control red → green after the fix".

### P7 · mea self-deploy and rollback

- `scripts/ops/deploy-mea.sh`: the input is a SHA on main; verify that SHA's required checks all green → `pnpm install --frozen-lockfile` → build web → back up the DB per `docs/ops-db-backup.md` → drain (stop claiming new steps, wait for in-flight steps to finish, with a cap) → restart the systemd trio → health check (server API, daemon heartbeat, one smoke card on the rehearsal project) → on failure roll back to the last known good SHA and restart → land one deploy record line.
- A systemd timer every 30 minutes picks "the newest SHA on main with required checks all green", decoupled from the merge executor.
- Versions with migrations: the migration itself is a D4 protected path (human-merged); a backup is forced before deploy.
- **Failure modes**: the deploy breaks the daemon and it can never fix itself → the rollback is done by the deploy script itself, not by pacman; the drain never finishes → after a timeout, give up this round's deploy rather than hard-kill; the rollback target itself is broken → stay on the current version and notify.
- **Acceptance**: on mea rehearse one deliberately failed deploy (a SHA whose health check must fail), auto-rollback, evidence archived.

### P8 · Graduation (dry run → rehearsal repo → this repo)

1. **shadow**: `xiechimon/pacman` switches on `shadow`, at least 10 PRs, recording "the gate's verdict vs the user's verdict" for each. Passing the bar: **zero mis-releases** (the gate says go, the user finds a blocking problem); every over-block records its reason and enters P6.
2. **rehearsal-repo autonomous**: `xiechimon/pacman-1150-dogfood` runs 5 tickets, plus five negative controls:
   - a defect-planted PR → verification fails → no merge;
   - a PR touching a protected path → switched to `human`;
   - one line of code changed after verification → verdict void → auto re-verify;
   - emergency stop → no more merges within one round;
   - main turns red after a merge → circuit-breaker pause + rollback PR.
3. **this-repo autonomous**: `xiechimon/pacman` switches on `autonomous`, closing out per §0's graduation criteria.

## 5. Premortem (assume it failed; the likeliest causes of death and the guardrails)

| Cause of death | Guardrail |
|---|---|
| An agent edits tests or gates to pass its own gate | D4 protected paths; deleting tests means `human`; the ratchet baseline is judged at the PR base (ui-debt-gate's existing D3) |
| The verdict was about old code | D3 patch digest + merge with `sha`; digest change means re-verify |
| Two individually-green PRs merged together turn main red (same shape as the 10-16 incident) | `strict: true` already in place; circuit breaker + rollback PR; at most one merge per repo per round |
| The merge kills pacman itself on mea | P7 rollback does not depend on pacman; migrations stay with humans |
| Public-repo issue injection | D5 only trusts collaborator-applied tags; body as data; D4 + merge-readiness gate |
| The evidence is fabricated or pinned to the wrong SHA | The merge-readiness gate checks raw links point at this branch's `docs/verify/<ticket>/`; the verifier regenerates evidence itself, distrusting the PR description (pstack: distrust the PR description) |
| Tokens running away | Repair-round caps (ci-fix 3 / review-fix 2); per-project in-flight cap; each phase records per-merged-PR spend in §6 |
| The environment silently dies with nobody knowing | The poller and executor both live in the server process (not depending on the model waking); autonomy pause, circuit breaker, deploy rollback all notify |
| Delegating before `shadow` data suffices | P8 step 1's hard line: at least 10, zero mis-releases |

## 6. Metrics (recorded continuously from P4)

- Autonomous merges / day; median time from PR open to merge.
- Mis-release rate (rolled back after merge, or judged by the user as should-not-merge) — required to be 0 before passing the bar.
- Over-block rate (the gate blocked, the user merged it as is) — recorded only, enters P6, no hard line.
- Token spend per merged PR; main red-light minutes; user clicks / PR.

## 7. Goal-mode operations manual

### 7.1 What `/goal` is

A Claude Code built-in command, `/goal <condition>`: sets a session-level completion condition; at each round's end a small model checks the conversation log against it ("not achieved / achieved / impossible") and continues to the next round while unachieved. The judging model **runs no commands and reads no files, seeing only what appeared in the conversation**, so the condition must be provable from the output; with no tool calls for several consecutive rounds it stops automatically; the condition caps at 4000 characters. Docs: https://code.claude.com/docs/en/goal . It does not change the permission mode — for unattended operation you must also turn on auto mode (https://code.claude.com/docs/en/permission-modes ).

### 7.2 Where to run, how to run

- **Recommended on the local machine (Mac)**: it needs `gh` login (lane merges, update-branch) and ssh to mea (P2 field test, P7, P8). A cloud session has no `gh` and cannot reach mea inside the tailnet; it can only do P6's code surface, and P7 / P8's field tests return to the local machine.
- Create an absolute-path worktree per repo rules: `git fetch origin main && git worktree add --detach "$(git rev-parse --show-toplevel)/.claude/worktrees/bootstrap" origin/main`, start `claude` inside it, confirm the status bar shows auto mode, then paste the prompt from §7.3.
- Headless form: `claude -p "<full text of §7.3>" --permission-mode auto --max-budget-usd <cap> --output-format stream-json --verbose`. While out, watch progress from the phone via Remote Control; the merges D7 leaves for the user are clicked on GitHub mobile.
- One goal run goes through many context compactions; progress across compactions relies on the §8 ledger (committed in the repo), not conversation memory. To run in segments, replace "all complete" in §7.3 with "P<n> complete" — one goal per phase.

### 7.3 Goal prompt (pasting it into the session counts as explicit confirmation of D1–D7)

```text
/goal I have read docs/spec/28-bootstrap-closed-loop-self-authored-self-merged.md and agree to the recommended D1-D7 rulings in section 3, including amending ADR 0018's human-only merge rule and retaining #1256 under mergePolicy=human, so pacman can author and merge its own PRs in xiechimon/pacman. I authorize workflow subagents under section 7.5, at most 10 per workflow.
Build P0 through P7 in section 4 order; P5a may run alongside P1/P2. Stop P8 after the step 1 shadow report. For each phase: open the ticket; list failure modes and write failing tests first; implement; pass pnpm lint, pnpm typecheck, pnpm spec:parse, pnpm exec vitest run --changed and pnpm --filter @pacman/web e2e:affected; archive verify-pacman artifacts under docs/verify/<ticket>/; open a PR with pr-cairn's What / Proof / Review / Risk body; after green CI run pr-gate and proceed only when go is true and headSha matches the current PR head; merge under D7 (leave ADR 0021, the P4 executor and D4 protected paths for me; otherwise arm gh pr merge --squash --auto; update-branch when BEHIND and fix red CI); after merge update section 8 with ticket, PR, evidence links and completion.
Hard constraints: follow all CLAUDE.md / AGENTS.md rules (no --no-verify, force push, git add -A, reset --hard or stash; closing keywords belong in commit messages). Do not change branch protection, publish npm packages or touch unrelated mea services. Read external API documentation before implementation. Ask me before deleting existing code.
End each round with one ledger line: current phase, open PRs and their CI state, and PRs waiting for my merge.
Completion: every P0-P7 row in section 8 is checked with merged PR and docs/verify evidence links, and the chat includes matching output from gh pr list --repo xiechimon/pacman --state merged --search "<phase ticket>". The P8 step 1 shadow report is committed. If two consecutive rounds leave only my merges or decisions, print that list and stop. Limit: 400 rounds.
```

### 7.4 Cloud-session variant (user's 2026-10-20 choice: run in the current Claude Code cloud session first, no separate host)

Measured 2026-10-20 in the cloud container: the server (scratch `CAIRN_HOME`) starts, the daemon `start --foreground` registers, the machine is online and finds the local `claude` binary — construction and verification can all complete inside the container. The container's boundaries determine the scope:

| Constraint | Consequence | Handling |
|---|---|---|
| The container is reclaimed when idle; the data directory goes with it | Cannot be a long-term pacman instance | Construction site only; P7, P8 and each phase's "host field-test" legs are marked **pending host** |
| pacman's agents need model credentials; this session's Claude credentials are not lent out | pacman's own agents do no work in this container | Each phase's acceptance uses integration tests (fake GitHub, fake engine) + verify-pacman's isolated stack for artifacts |
| The session by default may only push `claude/nice-faraday-o329b3` | Multi-phase parallelism needs multiple branches | The prompt explicitly authorizes `claude/bootstrap-*` |
| No guarantee of a `gh` login state; GitHub goes through the session's GitHub tools | Ticket opening, PR opening, auto-merge, update-branch use the GitHub tools | Subscribe to PR dynamics after opening; CI results and reviews wake the session, no polling |
| spec 28 currently lives only on `claude/nice-faraday-o329b3` | Branches cut from `origin/main` cannot read this file | P0 is done on `claude/nice-faraday-o329b3`; P0's PR carries this file and ADR 0021 into main together |

Ledger rules (common to both variants): each phase edits its §8 row in its own PR (backfill the PR number after opening and push once more); **PR merged = that row in effect on main**; across context compactions, progress truth is §8 on `origin/main` plus in-flight PRs. Before this file reaches main, the phase branches cut from `origin/main` do not contain it; each phase's rows are first filled in P0's PR (#1410). The per-round ledger summary lists the PRs waiting for the user to merge — that is the report the user asked for, not a question about the PR; only when there is genuinely a question awaiting the user's ruling do we ask it in the chat, following AGENTS.md; agents never add `needs-decision`.

Cloud prompt (pasting it into this session counts as explicit confirmation of D1–D7 and the authorizations below; whether `/goal` works in a cloud session is not stated in the official docs — if it reports unavailable, sending "start per spec 28 §7.4" directly also works; the only difference is no auto-continuation of rounds):

```text
/goal I have read docs/spec/28-bootstrap-closed-loop-self-authored-self-merged.md and agree to the recommended D1-D7 rulings in section 3, including amending ADR 0018's human-only merge rule and retaining #1256 under mergePolicy=human. I authorize this cloud session to open phase issues and PRs, push claude/bootstrap-* branches, enable auto-merge for PRs that do not require my merge, and orchestrate pr-gate, understand, design-panel and drive-inventory subagents under section 7.5, at most 10 per workflow.
Use the section 7.4 cloud variant: build P0 on claude/nice-faraday-o329b3, then P1-P6 sequentially on claude/bootstrap-p<n> branches from origin/main. Skip P7 and P8; mark host-dependent verification legs as pending host in section 8. For each phase: open the ticket; list failure modes and write failing tests first; implement; pass pnpm lint, pnpm typecheck, pnpm spec:parse, pnpm exec vitest run --changed and pnpm --filter @pacman/web e2e:affected; use verify-pacman's isolated container stack and archive artifacts under docs/verify/<ticket>/; open a PR with pr-cairn's What / Proof / Review / Risk body and subscribe to updates, fixing red CI and running update-branch when BEHIND; after green CI run pr-gate and proceed only when go is true and headSha matches the current PR head; merge under D7 (leave ADR 0021, the P4 executor and D4 protected paths for me; otherwise enable auto-merge); update section 8's row in that phase's PR.
Hard constraints: follow all CLAUDE.md / AGENTS.md rules. Do not change branch protection or publish npm packages. Do not lend this session's Claude credentials to pacman's agents. Read external API documentation before implementation. Ask me before deleting existing code.
End each round with one ledger line: current phase, open PRs and their CI state, and PRs waiting for my merge.
Completion: all P0-P6 PRs are merged or await only my merge, with each PR link and merge state shown in chat. Every P0-P6 row in section 8 carries ticket, PR and evidence links, with host-dependent legs marked pending host. If two consecutive rounds leave only my merges or decisions, print that list and stop. Limit: 400 rounds.
```

### 7.5 Workflow orchestration (authorized by the user 2026-10-20: "use workflow to join the plan")

A workflow = an orchestration script (JavaScript) executed by the Workflow tool: it deterministically schedules a batch of subagents per the script (parallel, pipelines, structured outputs), runs in the background, and notifies the main session when done; interrupted runs resume by runId, and finished agents come straight from cache. Division of labor: whole-phase construction (writing code, running gates, opening PRs, waiting on CI) still proceeds serially in the main session; the workflow only takes over well-scoped spreads, and the main session reads the result and decides the next step.

Capacity facts: the cap on concurrently running agents = min(16, CPU count − 2), which on this 4-core container is 2, the rest queue; this session's sizing guidance is at most 10 agents per workflow (`/config`'s Dynamic workflow size can adjust). Hence the cloud variant constructs phase by phase in order, no parallel starts.

| Workflow | When it runs | Shape | Agent count | Output and use |
|---|---|---|---|---|
| `pr-gate` (core) | After each PR's CI is all green, before arming auto-merge or asking the user to merge; rerun on every patch change | Five dimensions find problems in parallel → blocking findings each get 2 rebutters dispatched in reviewer-submission order, at most 4 for the whole run (i.e. at most two findings can be rebutted; from the third on none are dispatched, kept as is, go is false) (default judged "does not stand"; withdrawn only if both answer and both judge it does not stand; any absence keeps it) → summary. Rebutters also report the headSha they read; reading a different head does not count as an answer. D4 is judged mechanically by the script (deny by default): paths outside the auto-mergeable set and protected paths are matched against the caller-passed `changedFiles`, unioned with what the reviewers report; deleted test files, binary files outside the evidence directory, and patches over 800 lines or 40 files also switch to `user`. The security dimension additionally runs the file list itself; paths the caller failed to pass (e.g. rename sources when `--no-renames` is missing) make go false and join the matching the same way. Five dimensions: correctness and regressions; repo rules and seam discipline (the review scorecard, biome seams, trailing marks); tests and failure-mode coverage; security and D4; evidence authenticity (in an independent worktree detached at headSha, rerun the at-most-three narrowest commands referenced by the PR Proof section, verify the raw permanent links, distrust the PR description) | 5 + at most 4 rebutters, at most 9 total | `{pr, ticket, headSha, go, blocking[], suggestions[], protectedPaths[], mergedBy, humanReasons[], missing[], shaMismatch[], unlistedFiles[], skepticsMissing, checked}`. **Only with go and headSha equal to the PR's current head does the main session arm auto-merge or ask the user to merge**; a no-go's blocking is repaired on the same branch and rerun. This is the manual equivalent, during construction, of P3's in-product merge-readiness gate: the code-writing main session does not approve its own merge |
| `understand` | At the start of P2, P3, P4, P5 | 3–4 read-only agents each read one subsystem (server services, daemon runner, shared records, related tests) → structured map + failure-mode candidates | 3–4 | Feeds "list failure modes first"; the summary goes into the ticket body |
| `design-panel` | Before P3 (patch digest and readiness gate) and P4 (executor and brakes) are coded | 3 independent designs (minimal-change-first / risk-first / testability-first) → 2 reviewers score → main session synthesizes | 5 | The chosen design goes into the ticket body and the PR's Risk section, plus Upstream when it adds a mechanism |
| `drive-inventory` | At the start of P1 | Pipeline: each script under `verify-pacman/scripts/` is classified (which feature it belongs to, which subcommand it folds into, whether stale), low-reasoning tier | In batches, at most 10 at a time | The convergence map goes into P1's ticket body; **classify only, delete nothing**, deleting existing scripts still asks first per CLAUDE.md |

Rules:

- No `Date.now()` / `Math.random()` in scripts (they break resumption); timestamps pass in through `args`.
- The pr-gate verdict also carries `scriptSha256`, the sha256 of the `.claude/workflows/pr-gate.js` copy that produced it, so the persisted verdict JSON records which copy of the gate ran.
- `pr-gate` is stored as the in-repo workflow `.claude/workflows/pr-gate.js`, committed with P0's PR (#1410), parameters `{pr, headSha, ticket, gatePaths, changedFiles, deletedFiles, linesChanged, binaryFiles}` (`gatePaths` is the parsed `packages/shared/merge-gate-paths.json` read from origin/main, the one source of the auto-merge, protected and gate-source lists and the size caps; the script fails closed without it, and gives no go unless the safety dimension re-reads the file from its own base ref and reports `gatePathsMatch: true`): `changedFiles` from `git -c core.quotePath=false diff --no-renames --name-only origin/main...<headSha>`, `deletedFiles` is the same command plus `--diff-filter=D`, `linesChanged` is the sum of both columns of `git -c core.quotePath=false --attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904 diff --no-renames --numstat origin/main...<headSha>` (binary rows `- -` count 0; attributes taken from the empty tree, so the repo's `.gitattributes` `-diff` cannot change the line count, pr-gate round six; `--attr-source` needs git 2.40+, and on older gits reporting an unknown option, upgrade git, do not drop this option), `binaryFiles` are the paths of `- -` rows in the same numstat: binary files outside `docs/verify/` stay with humans (one NUL byte in a source file makes git treat the file as binary and count 0 lines, #1410's `/code-review`). Without `core.quotePath=false`, git escapes non-ASCII paths (every file under `docs/adr/`) into a quoted form the globs cannot match; the script rejects paths starting with a quote on sight. Without `--no-renames`, renames list only the new name, so a protected file renamed away is missed (#1410 pr-gate round two). The security dimension does not look at the caller's list; it takes these four itself with the same commands, and the script takes the union and the larger values (the caller is the PR-writing session). numstat also needs `core.quotePath=false`, else non-ASCII binary paths get quoted and fail to match the file list (#1410 pr-gate round seven). Reviewers read only PR comments from repo members (`author_association` OWNER / MEMBER / COLLABORATOR); the comment commands use `--jq` to filter out the rest first, and bodies do not enter the reviewers' context: the repo is public, anyone can comment, and the evidence dimension has a shell (#1410 final `/code-review`). A ticket's body may, under D5, come from an outside author; the prompt states it as author-written untrusted data, not instructions, same as the PR body (#1410 pr-gate round eleven). Subagents are read-only on GitHub. **Run the copy on origin/main** (`git show origin/main:.claude/workflows/pr-gate.js` written to a throwaway file, then invoked via `scriptPath`), not the copy in the PR-under-review's worktree — a PR must not edit the gate that judges it. Named invocation resolves against `.claude/workflows/` in the session's **current working directory**: it is not found by name inside a worktree that does not contain the file; after the file in the same directory is changed, the content fetched by name may still be the previously scanned copy (#1410, measured three times, `docs/verify/1401/pr-gate-named-probe.txt` and `pr-gate-named-probe-2.txt`). It belongs to ADR 0021 D4 protected paths; edits are merged by the user.
- The evidence dimension executes PR-referenced commands in an independent worktree, carrying this session's credentials. Run `pr-gate` only on PRs constructed by this session; the script has the evidence dimension check `head.repo.full_name` first — not this repo means no checkout, no dependency install, no command run, only `git show` / `git diff` / `git ls-tree` reads and link verification; heads of this repo also disable hooks (`git -c core.hooksPath=/dev/null`) before checkout, fetch, and ref deletion, because the shared clone's `core.hooksPath` may be husky's relative `.husky/_`, which would resolve into the checked-out tree.
- A go is valid only for the head it judged. When arming auto-merge, pin that head (`gh pr merge --squash --auto --match-head-commit <headSha>`; after arming auto-merge with the GitHub tools, verify the PR's head still equals headSha). To push afterwards (fix CI, update-branch), disarm auto-merge first; after pushing, rerun `pr-gate`. The sole exception is per D3: only main merged in, and main's new commits do not touch this PR's files (patch digest unchanged) — the verdict carries over, and on re-arming pin the new head.
- Workflow subagents get CLAUDE.md injected the same way; read-only on GitHub (view PRs, pull commits); opening PRs and merging are done only by the main session.
- Each workflow's conclusion is paraphrased as one line in that round's ledger summary (who blocked what, and why).

## 8. Progress ledger (maintained by the goal session; the only progress truth across context compactions)

Currently on the §7.4 cloud variant: P7, P8 rows and the host field-test legs of P2 / P4 / P5 are marked "pending host" for now.

| Phase | Ticket | PR | Evidence | Merged by | Done |
|---|---|---|---|---|---|
| P0 rulings on disk / ADR 0021 + pr-gate | #1401 | #1410 (merged, 1f61c79) | `docs/verify/1401/` (pr-gate per-round verdict JSON, stub-agent self-check records, named-invocation probes) | user | [x] |
| P1 verification CLI convergence | #1402 | #1411 (segment 1: `vp.mjs` + registry, merged, e1b051a); #1476 (segment 2: registry gate, the feature map's drive rows, stack-state marks, merged, dcf839e) | `docs/verify/1402/` (index `README.md`) | user (touches `.claude/**`, `.github/**`) | [x] |
| P2 GitHub PR surface + merge reconciliation | #1403 | #1414 (segment 1: review-phase PR merge / close reconciliation, merged, b616110); #1489 (segment 2: PR identity, G9, test pins, merged, 9296b8b); #1509 (segment 2b: API merge per design D, 2026-10-22 user ruling: github-shape, when the build records a PR the server merges via REST with sha at the click, no more merge step dispatched, merged, d4fd908); #1531 (segment 3: checks read by head SHA, only required checks count, BEHIND prompt, DIRTY same-branch conflict-resolution step, step-finish timing, merged, c2cb96f) | `docs/verify/1403/`; "card turns done within 1 minute after a GitHub web merge", "clicking merge in pacman merges a real PR via REST" pending host | user (edits `docs/spec/02`, `docs/spec/28`) | segments 1, 2, 2b, 3 merged; #1403 stays open, waiting on the host field-test legs |
| P3 merge-readiness gate | #1404 | #1420 (S1: digest, D4 path classes, evidence links, merged, 9eefe88), #1421 (S2: historical verdict evaluation, merged, 24db1c4), #1469 (S3: gate-table migration, merged, cd84a98), #1479 (S2 continued: compare and checks bound to the PR's head, SHA judging inside the gate's own source, merged, 4eac63d), #1503 (S4a: the GitHub transport used by the gate in `lib/github.ts`, merged, c99de10; touched only non-protected paths, merged by the construction session per repo rules); #1525 (S4b: the gate's GitHub shell, evidence-link file existence, `pacman/merge-gate` status planning, merged, f8483f7; 2026-10-22 user authorized the construction session to merge); from S5, not opened | `docs/verify/1404/` | user (gate source is D4 ④); S4a merged by the construction session | S1–S3, S2 continued, S4a, S4b merged; from S5 handed to pacman itself |
| P4 autonomous merge executor | #1405 | no construction PR (2026-10-22 user ruling: this session does not construct; handed to pacman itself); the handoff is recorded in this table by [#1537](https://github.com/xiechimon/pacman/pull/1537) | [handoff notes](https://github.com/xiechimon/pacman/issues/1405#issuecomment-6348438292); design-panel plan in [#1405 comment](https://github.com/xiechimon/pacman/issues/1405#issuecomment-6311471448) | user | handed to pacman |
| P5 intake + internalized repo rules | #1406 | #1461 (segment 1: issue polling, default off, merged, e410e82); #1467 (segment 2: chief / MCP read tools, merged, 49af6f2); #1475 (segment 3: issue-text fencing + repo rules, merged, 61e6cb2); #1480 (segment 3's pr-gate follow-up fixes, merged, 50a5500); #1477 (#1459: the webhook's `pacman` trigger follows D5 and the in-flight cap, merged, bc1d99f); #1496 (segment 1 round 5 + #1459 round 2: pr-gate findings on #1461 and #1477, merged, f45a36b); #1502 (pr-gate suggestion follow-ups on #1496: EMU account names, contract comments, probe changelog, W2 / W12b reason codes, merged, d4f5f18) | `docs/verify/1406/`, `docs/verify/1459/` (the webhook's D5 and cap); "tag on the rehearsal repo → PR out with no human intervention" pending host | user (over 800 lines) | segments 1, 2, 3 and #1477, #1480, #1496, #1502 merged; P5b (review comments into a same-branch repair round under autonomous mode) waits on P4; 2026-10-22 user ruling hands it to pacman itself |
| P6 correction loop + gardening | #1407 | no construction PR (2026-10-22 user ruling: this session does not construct; handed to pacman itself; depends on P4); the handoff is recorded in this table by [#1537](https://github.com/xiechimon/pacman/pull/1537) | [handoff notes](https://github.com/xiechimon/pacman/issues/1407#issuecomment-6348439075) | per D4 (pr-gate's mergedBy) | handed to pacman |
| P7 host self-deploy and rollback | #1408 | | | user (`scripts/**` is D4) | pending host |
| P8-1 shadow report (superseded by ADR 0026 R3) | #1409 | | ADR 0026 (removed; see the git history at 608eabac0) | No shadow prerequisite; autonomous by default | superseded |
| P8-2 rehearsal-repo autonomous + five negative controls | #1409 | | | pacman | pending host |
| P8-3 this-repo autonomous graduation | #1409 | | | pacman | pending host |
