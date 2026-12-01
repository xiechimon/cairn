# Plan Approval & Conversation Style Convergence Research (2026-12-01)

## Question

Two product-architecture questions surfaced during owner design review:

1. **Plan approval UI**: Should Cairn keep or surface the legacy `planning` / `confirm` (`Approve plan` / `View plan`) UI, or retire it in favor of user preferences / single-session clarification?
2. **Conversation stream visual grammar**: Should Cairn converge all in-stream system notices and settled history rows onto horizontal-line system markers alongside speech bubbles?

---

## Part 1 — Prior Art Comparison: Plan Approval in Agent Products

| Source | How planning & approval works | Trade-offs | Link |
|---|---|---|---|
| **Amp** *(Cairn primary reference)* | No built-in Plan Mode or mandatory plan-approval state gate. Agents collaborate via editable `Artifact` Markdown documents attached to a thread and continue immediately when the user replies or clicks/edits in-thread. | Zero pipeline rigidity; avoids stale approval banners and parallel step types. Relies on user prompts/skills when upfront design review is desired. (Observed) | https://ampcode.com/docs/threads |
| **Cursor** | Opt-in read-only Plan Mode (`Shift+Tab` / `/plan`). Agent explores, clarifies, writes a Markdown plan, and waits until the user triggers Build; routine work uses default Agent mode directly. | Good for interactive IDE sessions where users explicitly request a plan first; heavyweight if imposed by default on background task queues. (Observed) | https://cursor.com/docs/agent/plan-mode |
| **Claude Code** | `plan` is a permission mode (`/plan` / `Shift+Tab`) where edits stay restricted until `ExitPlanMode` approval; Anthropic recently removed the separate `Ultraplan` approval flow. | Treats planning as an explicit permission/session posture rather than a mandatory workflow gate; retired standalone approval UX (`Ultraplan`). (Observed) | https://code.claude.com/docs/en/permissions https://code.claude.com/docs/en/ultraplan |
| **OpenAI Codex** | Simplified collaboration modes down to `Default | Plan` (`PR #10404`), activated only by user opt-in (`/plan`); final output avoids asking "should I proceed?" and lets the user decide next turns. | Keeps `Default` execution unblocked; avoids dedicated multi-step state machines. (Observed) | https://github.com/openai/codex/pull/10404 https://github.com/openai/codex/blob/main/codex-rs/collaboration-mode-templates/templates/plan.md |
| **T3 Code** | Defaults threads to `Full access`; asks structured `ask(...)` gates only in restricted permission modes or when explicit user-authored Durable Workflows declare an `ask` step. | Aligns planning pauses with generic runtime questions instead of a separate `plan.md` contract. (Observed) | https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md |
| **Cairn (Current codebase)** | All 3 build-creation paths (`build-start.ts`, `build-restart.ts`, `build-steer.ts`) hardcode `withPlan: false` and enqueue `session` steps; `chief-tools.ts` retired `run_builds` / `confirm_builds`. `SESSION_BRIEF` handles ambiguity via `ask_user` (`needs_input`), and `docs/design/task-guidance-plan-2026-11-27.md` marked legacy `plan.md` / `plan-auto-confirm.ts` dead and queued for removal. Yet `usePlans` still requests `GET /api/builds/:id/plans` on every task thread open, and ~2.8k lines of legacy code/tests remain. | Dead UI states mislead reviewers and fixtures, waste an HTTP roundtrip per thread open, and maintain unreachable state transitions (`planning` / `confirm`). (Observed) | `apps/server/src/services/build-start.ts` `docs/design/task-guidance-plan-2026-11-27.md` |

### Pattern Fit & Recommendation (Part 1)

Retire the unreachable legacy `planning` / `confirm` / `plan.md` mechanism end to end (Inferred from observed facts above):
- **Web (`apps/web/src/`)**: Remove `usePlans`, `confirm`/`planning` action & phase UI branches (`Approve plan` / `View plan` plan-specific affordance), while **preserving** the generic `Artifact` viewer (files/updates/reports) and standard `ask_user` question flow (`needs_input`).
- **Server / Shared / Daemon**: Delete dedicated dead modules (`build-confirm.ts`, `plan-auto-confirm.ts`, `plan-decisions.ts`, `documents.ts`, `split-proposal.ts`, `packages/shared/src/records/plan.ts`), remove the zero-caller `/plans`, `/pause-auto-approve`, `/documents/:id/diff` routes and `confirm_builds` MCP tool, and remove unreachable `kind: 'plan'` scheduling/upload branches while **keeping SQLite schema tables/columns non-destructively intact**.

---

## Part 2 — Cairn Conversation Stream Style Convergence Audit

Direct codebase inspection (`apps/web/src/chief/`, `apps/web/src/detail/`, `apps/web/src/board/`, `apps/web/src/components/chat/`) found 4 inconsistent representations for system events inside conversation streams (Observed):

1. **Horizontal-line notices (`Marker variant="separator"` / `NoticeLine layout="separator"`)**: `compaction`, `stopped`, `error`, `note`, `channel-mirror` in `ChiefConversation`; `fail` and `quotaHeld` in task `Transcript`. Guarded by `apps/web/test/notice-line-reuse.test.ts` (`C32`).
2. **Borderless left-aligned `NoticeLine layout="plain"`**: `note`, `automatic-retry`, `step-prompt`, `chief`, `skills` inside task `Transcript`, plus composer-top outage/queue/failure banners (`ChiefConnectionBanner` additionally overrides styles with a card border).
3. **System notices wrapped inside Coordinator gray `MessageBubble`s**: `handoff`, `runner-offline`, `takeover` (even after handover completes).
4. **Ad-hoc custom styles**: `ApprovalHistoryLine` (left-aligned inline paragraph), `QuestionReceipt` (mini bordered box), `SetupPrompt variant="line"` (bordered banner card), `Transcript` `run` header / `scheduled` / `scheduled-turn` / `automation-completed` / `SourceIssueLine` / `UnsentSendNotice`.

### Pattern Fit & Recommendation (Part 2)

Converge all in-stream conversation elements onto **two primary visual idioms** (Inferred):
1. **Speech & structured content (`MessageBubble` / borderless task narrative + block attachments)**: user messages, assistant replies, inline task prose, code/diff/chart/file blocks.
2. **Horizontal-line system notices (`NoticeLine layout="separator"` / `Marker variant="separator"`)**: all passive/settled system events inside the transcript, including memory learning receipts (`Remembered: ... · View · Undo`), collapsed retry lessons (`Lessons from previous round summarized, round N retrying`), settled approvals/questions/takeovers, and task lifecycle annotations (`note`, `automatic-retry`, `step-prompt`, `chief`, `scheduled`, `automation-completed`, `run`).

Only genuinely active interactive cards awaiting user action (`QuestionCard`, `ApprovalCard`, `SecretRequestCard`, active `TakeoverCard`) and collapsible trace/PR/change cards (`TaskTrunk`, `WorkTrace`, `PrCard`, `ChangesCard`) retain card/list containers, collapsing into `NoticeLine layout="separator"` once settled. Composer-above transient notices normalize onto `NoticeLine layout="plain"` without ad-hoc card wrappers.
