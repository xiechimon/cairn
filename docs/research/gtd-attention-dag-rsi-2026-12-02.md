# Cairn Architecture Prior Art & Risk Research: Todo/DAG, GTD Clarify, Direct-Pass Routing, and Eval-Gated RSI

- **Date**: 2026-12-02
- **North Star**: **"Attention is All You Need"** — human attention is the scarcest resource. Every mechanism is evaluated on both: (1) how much human attention it genuinely saves, and (2) what **hidden attention debt** it creates (speculative PR review fatigue, `ask_user` fatigue, noisy Reflect digests, Coordinator split-brain/amnesia, DAG maintenance tax, and Goodharting/silent regression in RSI).
- **Evidence Tags**:
  - `Observed`: read directly from primary source code, official documentation, or API responses.
  - `Inferred`: derived directly from multiple `Observed` facts.
  - `Hypothesized`: plausible judgment not yet directly measured.

## 0. Source Coverage Audit

| Domain | Sources Checked | Status | Primary Links |
|---|---|---|---|
| Cairn DAG & Todo | `blockers.ts`, `blocker-handoff.ts`, `split-proposal.ts`, `todos.ts`, `todo.ts`, `coordinator-request.ts` | `Observed` | `apps/server/src/services/blockers.ts`, `apps/server/src/services/blocker-handoff.ts`, `packages/shared/src/records/todo.ts` |
| Cairn Routing & Trust Fences | `pr-watch.ts`, `github-feedback.ts`, `im/core.ts`, `chief.ts`, `chief-router-tools.ts`, `thread-message.ts` | `Observed` | `apps/server/src/lib/github-feedback.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/im/core.ts` |
| Cairn RSI, Eval & Skills | `self-improve-signals.ts`, `experiment-policy.ts`, `scripts/ops/self-improve/*`, `skills.ts`, `eval/README.md`, `docs/design/self-improve-closed-loop.md`, `docs/design/retire-chief-digest-and-routes.md` | `Observed` | `apps/server/src/services/self-improve-signals.ts`, `packages/shared/src/node/experiment-policy.ts`, `eval/README.md` |
| Eta | `eta.0xfe.tech/plan/` and `0xfe-project/eta` | `Observed` | `https://eta.0xfe.tech/plan/` (token pricing page); `https://github.com/0xfe-project/eta` (`apps/eta/src/tasks/graph.ts`, `workspace.ts`, `apps/client/src/pages/tasks/plan.tsx`) |
| Linear | Triage, Projects, Issue Relations, Stacked PRs, Agent & Code Review data | `Observed` | `https://linear.app/docs/triage`, `https://linear.app/docs/projects`, `https://linear.app/now/how-we-built-linear-agent`, `https://linear.app/data/code-review` |
| Amp | Amp Manual & Puck | `Observed` | `https://ampcode.com/manual`, `https://ampcode.com/docs/puck` |
| OpenBot | Cairn audit & `nightly-labs/openbot` docs | `Observed` | `docs/research/openbot-feature-audit-2026-12-02.md`, `https://github.com/nightly-labs/openbot` (`docs/architecture/channels-and-messaging.md`, `providers.md`) |
| Claude Code | Subagents, Channels, Permission Modes, Skills | `Observed` | `https://code.claude.com/docs/en/sub-agents`, `https://code.claude.com/docs/en/channels`, `https://code.claude.com/docs/en/permission-modes`, `https://code.claude.com/docs/en/skills` |
| OpenAI Codex CLI | `openai/codex` source and docs | `Observed` | `https://github.com/openai/codex` (`codex-rs/protocol/src/plan_tool.rs`, `request_user_input.rs`, `codex-rs/core/src/tasks/admission.rs`, `docs/execpolicy.md`) |
| DeepSeek SuperAgent | `deepseek-ai/dsh-superagent-prototype` | `Observed` | `https://github.com/deepseek-ai/dsh-superagent-prototype` (`docs/000-philosophy.md`, `002-authorization.md`, `003-execution.md`, `007-architecture.md`) |
| GTD-for-Agent | `mikonos/LLM-GTD` | `Observed` | `https://github.com/mikonos/LLM-GTD` (`README.md`, `src/skill/SKILL.md`, `src/skill/references/clarify-decision-tree.md`) |
| Anthropic Engineering | Effective Agents, Context Engineering, Demystifying Evals | `Observed` | `https://www.anthropic.com/engineering/building-effective-agents`, `https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents`, `https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents` |
| Langfuse & OTel GenAI | Langfuse Evals & OTel GenAI Agent Spans | `Observed` | `https://langfuse.com/docs/evaluation/overview`, `https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-agent-spans.md` |
| Reflexive Prompt Optimizers | DSPy / GEPA / GEPA-Curator | `Observed` | `arXiv:2507.19457` (GEPA), `arXiv:2610.37651` (GEPA-Curator) |

---

## 1. Cairn Todo (`blockedBy`) vs. Explicit Plan DAG

### 1.1 Cairn Baseline (`Observed`)
- `apps/server/src/services/blockers.ts` already implements a cycle-checked flat peer DAG (`checkBlockedBy` DFS cycle check, `holdBlockedBuild` 100-year hold until every prerequisite reaches `phase === 'done'`, `releaseBlockedSteps` automatic wake on completion, and `deadEndBlocker` waking Coordinator on failed/closed/deleted blockers).
- `apps/server/src/services/blocker-handoff.ts` snapshots upstream deliverables (PR URL, working branch + checkpoint commit, `changedFiles`, assistant summary, and fenced `reportAttachment` content for research tasks) into downstream `plan`/`build` step prompts at claim time.
- Split tasks use `sourceTodo` and `siblings` for flat fan-out convergence (`settleSplitOnDone` marks the parent `done` when all children finish), without introducing an explicit `Epic` or `Stage` DB entity or automatic stacked worktrees (`satisfied()` strictly requires `blocker.phase === 'done'`).

### 1.2 Prior-Art Comparison (`Observed`)

| Source | Execution & Dependency Model | Git / Worktree Coupling | Attention Trade-off |
|---|---|---|---|
| **Cairn (current)** | Flat peer `blockedBy` DAG + `sourceTodo`/`siblings` convergence | Independent branches per build; text handoff of upstream PR/branch | Low conceptual overhead; lacks read-only parent/critical-path aggregation view (`Observed`) |
| **Eta (`0xfe-project/eta`)** | Hierarchical `parentId` Stage derivation + `GraphEdge{taskId, dependsOnId, requireDone}` | `DerivedBase` stacked worktree: single-dependency children branch from upstream `review` branch | Parallelizes before human merge, but upstream PR rework causes cascading rebase conflicts & split reviews (`Observed` / `Inferred`) |
| **Linear** | Project containers + flat Issue `blocking`/`blocked` relations + Stacked PRs diff view | Stacked PR row grouping (`2026-10`) without automatic agent worktree rebasing | Decouples product grouping from execution edges; heavy when used by a solo operator (`Observed`) |
| **Amp (`Puck`)** | Flat conversational orchestration across independent Orb threads | Independent cloud Orbs; no dependency DAG | Zero plan maintenance tax; human acts as manual sequencer for staged work (`Observed`) |
| **`mikonos/LLM-GTD`** | Strictly anti-task-tree: Project outcome + active Next Actions only | Markdown queue; next action decided dynamically after prior step settles | Eliminates Plan Staleness Tax when early steps invalidate downstream assumptions (`Observed`) |

### 1.3 Attention Verdict (`Inferred`)
- Keep flat `blockedBy` + `sourceTodo` as the sole execution primitive (`Q1` recommendation): add a **read-only grouped DAG/chain projection in the Web UI** and prefer **Rolling-Wave splits** (research/plan node first, then spawn the next wave) over speculative 10-node Epic trees or default stacked worktrees.

---

## 2. GTD Clarify / Triage Risks (`Observed` & `Inferred`)

- **Linear 2026 data (`Observed`)**: Agents increased monthly merged PRs by **+153%** and doubled median diff size to **108 lines**, shifting the bottleneck squarely to **human PR review attention**.
- **DeepSeek SuperAgent (`Observed`)**: *"Stops by impact, not by effort"* — reversible local changes run autonomously to reviewable PRs; irreversible/architectural forks pause with **one** structured question; untrusted/implicit triggers start in `observe` shadow mode.
- **Claude Code & Codex CLI (`Observed`)**: Read-only `Explore` clears codebase-verifiable questions silently before interrupting humans; `request_user_input` uses crisp option chips (`isBlocking`) to slash response friction.
- **Balanced Evaluation Law (`Observed`, Anthropic)**: Single-sided clarification metrics inevitably Goodhart into either `ask_user` fatigue or speculative 2,000-line wrong PRs. Clarify behavior must be graded on **paired opposite metrics**: clarification recall on false-clarity/multi-project/ambiguous tasks vs. false-ask rate on reversible/self-discoverable tasks (`maxOwnerInterruptionsDelta <= 0`).

---

## 3. Direct-Pass Event Routing Risks (`Observed` & `Inferred`)

- **Cairn baseline (`Observed`)**: `apps/server/src/services/thread-message.ts` already implements D65 hybrid Direct-Pass for Web thread messages: direct delivery to the worker + zero-cost passive `thread-message` marker written to `chiefMessage` and surfaced back to Coordinator via `apps/server/src/services/chief/messages.ts` (`directThreadMessagesSinceLastTurn`). However, `> lastUser.createdAt` can miss markers across `wake` turns or context compaction (`Inferred`).
- **Critical Security Finding (`Observed` & `Inferred`)**: `apps/server/src/lib/github-feedback.ts` (`githubPrFeedback`) fetches PR comments, review comments, and `CHANGES_REQUESTED` reviews while filtering only bots and Cairn HTML comments — **it does not verify commenter identity (`author` allowlist)**. Wiring unfiltered PR comments directly into a running worker bypasses Cairn's `third-party` / `fencedTitle` / `untrustedTurn` defenses and creates an indirect prompt-injection RCE vector.
- **Required Invariants (matching SuperAgent `002-authorization.md` & OpenBot sender verification)**:
  1. Host-enforced allowlist before Direct-Pass (owner / explicit team collaborators only; non-allowlisted comments remain fenced/untrusted).
  2. Fix passive Coordinator ledger visibility across `wake` turns and compaction so Coordinator never goes split-brain.
  3. First-class Worker `hand_back` escape hatch when a follow-up crosses repos or spawns new work outside the ticket Mandate.
  4. `stop` / cancellation stays deterministically host-enforced, never delegated to worker LLM compliance (`Observed`).

---

## 4. Reflect, Eval-Gated RSI & 3-Layer Eval Taxonomy (`Observed` & `Inferred`)

- **Cairn RSI baseline (`Observed`)**: Cairn already ships a disciplined offline RSI v1 pipeline (`docs/design/self-improve-closed-loop.md`, `apps/server/src/services/self-improve-signals.ts`, `packages/shared/src/node/experiment-policy.ts`, `scripts/ops/self-improve/{linter,hda-guard,rollback}.mjs`): `<= 600`-char deltas, 40-pair McNemar + HDA veto (`maxOwnerInterruptionsDelta: 0`, tokens `<= +15%`, wall time `<= +20%`), 12-pair holdout non-regression, and canary auto-rollback.
- **Hidden risks identified (`Observed` & `Inferred`)**:
  1. **Alert fatigue**: Cairn previously retired `chief-digest` (`docs/design/retire-chief-digest-and-routes.md`). Reflect must default to silent no-op (`schedule_no_update` / `reflect_no_update`) unless actionable evidence meets threshold.
  2. **Patch rot & bilingual blind spots**: Repeatedly appending `<= 600`-char policy deltas causes context rot; `scripts/ops/self-improve/linter.mjs` currently contains only 3 English regex contradiction pairs and no Chinese contradiction rules or compaction/subtraction pass (analogous to Claude Code `/doctor prompt-audit`).
  3. **Persistent poisoning risk**: Any future Skill learning must default to `Ask first` and strictly exclude `third-party` / `untrustedTurn` trajectories (extending Cairn's existing `memory.ts` fence).
- **3-Layer Eval Separation (`Inferred`)**:
  - **Layer 1 (`eval/tasks/runtime/*.json`)**: Scripted `fauxProvider` ($0, deterministic CI contract gate).
  - **Layer 2 (`eval/behavior/` — gap addressed now)**: Real LLM + in-server Coordinator world with 30–50 two-sided balanced behavioral scenarios (Dev + frozen Holdout) + HDA veto guards covering Clarify, Direct-Pass/`hand_back`, Reflect silence, `inspect_run(itemId)` self-debug, and Coordinator role boundaries.
  - **Layer 3 (`eval/tasks/lane/*`)**: Real coding agent + isolated git snapshots (daily end-to-end engineering benchmark).
