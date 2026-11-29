# Antigravity default-agent billing — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Antigravity ACP sessions receive instructions through a per-step isolated `.gemini/GEMINI.md` runtime overlay instead of `_meta.antigravity.systemPrompt.append` or user-prompt prefixing, so `agy` classifies the conversation as the default agent instead of a custom agent | UI copy or layout; version pinning; the model catalog; live quota measurement (deferred by the owner) | `apps/daemon/src/backend/acp.ts`, `apps/daemon/src/runtime-overlay.ts` | `apps/daemon/test/antigravity-acp.test.ts` |

## User scenario

Someone installing Cairn today connects an Antigravity subscription and runs a task on a Gemini model. Since agy 1.5.17 Google bills a conversation run by a custom agent at four times the quota rate of the default agent, and a session that carries an appended system prompt is created with `agentScript=true`, the same marker agy logs for `--agent` conversations. With the unified per-step runtime overlay (see `docs/design/unified-runtime-overlay.md`), guidance is materialized in `<overlay>/.gemini/GEMINI.md` without `--include-default-customizations=false` or custom-agent `_meta`, `agy` keeps `agentScript=false`, user prompts stay clean, and the subscription is spent at the standard rate. Nothing changes in the UI, accounts, keys or stored data.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A new Antigravity session has a system prompt and a user turn | The model still receives the instructions and the turn; no custom-agent meta is sent | `apps/daemon/test/antigravity-acp.test.ts` | this change |
| A resumed or warm Antigravity session continues the same conversation | The instructions are not duplicated into the follow-up turn | `apps/daemon/test/antigravity-acp.test.ts` | this change |
| A session has no system prompt (probe or bare turn) | The prompt is sent unchanged and no meta is added | `apps/daemon/test/antigravity-acp.test.ts` | later: covered by the unchanged probe path |
| Claude Code, Devin and Doubao ACP sessions | Their existing prompt-prefix behavior is unchanged | `apps/daemon/test/antigravity-acp.test.ts` | later: existing adapter tests |
