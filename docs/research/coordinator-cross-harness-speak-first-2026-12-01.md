# Coordinator Cross-Harness Speak-First & Responsiveness — Prior Art & Codebase Analysis

- Date: 2026-12-01
- Related: `docs/research/coordinator-responsiveness-2026-11-27.md`, `docs/design/coordinator-responsiveness.md`, `docs/design/coordinator-reply-speed.md`

## 1. Problem Observed

When running Cairn Coordinator on Antigravity (`agy` ACP) vs in-server Pi (note `gemini` harness was retired upstream in `898b26d585`, leaving `pi`, `antigravity`, `claude-code`, and `devin` as active Coordinator harnesses):
- Standalone `agy` behaves as a one-shot tool-first harness: it emits thinking chunks and tool calls first and waits until tool execution completes before streaming assistant prose (`agent_message_chunk`).
- In Cairn, interactive Coordinator turns are supposed to speak briefly first or alongside early tool calls (or via `notify_user`) and answer mid-turn interjections immediately. Today this fails inconsistently across runner-backed harnesses (`antigravity`, `devin`, `claude-code`, `gemini`, daemon-`pi`).

## 2. Prior Art & Installed Source Comparison

| Source | Mechanism for Early Speech & Mid-Turn Interjections | Trade-offs | Reference |
|---|---|---|---|
| **Amp** (`ampcode.com` manual & streaming JSON) | `[measured]` Separates queued-end vs steer-next-turn inputs and streams JSON events (`tool_use`, prose, final result) per turn boundary. | Requires consumer/runtime awareness of tool boundaries; models that prefer tool calls before prose still stay silent until forced or prompted on the tool channel. | [Amp Streaming JSON](https://ampcode.com/docs/cli/streaming-json), [Amp Prompting](https://ampcode.com/docs/prompting#queueing-messages) |
| **Claude Code** (`docs.claude.com`) | `[measured]` Supports streaming `text_delta`, queued mid-turn steering at tool boundaries, and `PreToolUse` hooks that can inject context or block a tool call before execution. | Native SDK exposes turn hooks, whereas third-party ACP harnesses (Antigravity, Devin) do not expose a shared server `beforeRequest` hook. | [Claude Code Interactive Mode](https://code.claude.com/docs/en/interactive-mode), [Claude Code Hooks](https://code.claude.com/docs/en/hooks) |
| **OpenAI Codex CLI** (`github.com/openai/codex`) | `[measured]` Uses explicit `turn/steer` / `turn_input.rs` admission into active model loops and streams response deltas independently of tool completion. | Only works inside harnesses whose loop Cairn owns directly. | [`turn_input.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn_input.rs) |
| **`@earendil-works/pi-durable`** (installed `node_modules`) | `[measured]` Provides `GenerationTask` `beforeRequest` / `afterResponse` hooks used by `apps/server/src/coordinator/runtime/responsiveness.ts` to count silent tool calls (>= 4 tools or >= 12 s elapsed) and inject `<system_reminder>` ephemerally while keeping `messages[0..frozen-1]` cache-identical. | Runs ONLY when `machineId === null` (in-server Pi runtime). Zero effect on runner-backed ACP / Claude Code / Devin / Gemini harnesses. | `apps/server/src/coordinator/runtime/responsiveness.ts` |
| **`@agentclientprotocol/sdk` (`agy` / `devin` / `gemini`)** | `[measured]` Emits `agent_message_chunk` live via `StepTranscriptStream` -> `DeltaRelay` (leading flush for `chief` steps) -> `reportTranscriptDelta`, and communicates with Cairn Coordinator tools over MCP stdio (`openAcpTools`). | No `beforeRequest` LLM hook. On `antigravity`, `apps/daemon/src/backend/acp.ts:1168` sets `maxToolBytes: 950`, which strips parameter descriptions and truncates `notify_user` descriptions to sentence 1 only (`370 B` vs `1,494 B`), dropping interactive user-turn speak-first & `omit provenance` guidance. On warm resume (`takeWarm`), `systemPromptAppendix` is not resent. | `apps/daemon/src/backend/acp.ts`, `apps/daemon/src/backend/acp-tools.ts`, `docs/design/coordinator-reply-speed.md` |

## 3. Verified Codebase Gaps `[measured]`

1. **`notify_user` speak-first guidance is truncated out on `agy`**:
   - Raw locked MCP JSON for `notify_user` (`packages/shared/src/protocol/chief-tools.ts:898-904`) is **1,494 UTF-8 bytes**.
   - `fitDescriptionToBytes` (`apps/daemon/src/backend/acp-tools.ts:542-577`) slices `description` to `firstSentence(description) + ' (see system prompt)'` whenever raw tool JSON exceeds `maxToolBytes: 950`. Because sentence 1 of `notify_user` did not mention interactive user-turn acknowledgements or omitting `provenance`, `agy` received zero hint in `tools/list` on warm Turn 2+.
2. **Contradictory system prompt clause in `COORDINATOR_SYSTEM_PROMPT`**:
   - `apps/server/src/services/chief.ts:2535` still instructs `"unless the web chat has already shown its own receipt line for this message — then do not repeat it"`, referring to the retired `chief_ack` row removed in `docs/design/coordinator-responsiveness.md`.
3. **Runner-backed Coordinator steps lack silence & interjection reminders**:
   - `apps/server/src/coordinator/runtime/responsiveness.ts` only protects server-Pi (`machineId === null`).
   - `executeRelayToolCall` (`apps/server/src/services/machine-relay.ts`) serves all 5 harnesses, and `fetchSteer` (`apps/server/src/services/machines.ts:151-168`) serves steerable runner harnesses (`devin`, `claude-code`, `gemini`, daemon-`pi`), yet neither tracks silent tools or injects `REMINDER_SILENCE` / `REMINDER_INTERJECTION`.
4. **Nine JSON / exact-match consumers break if `<system_reminder>` is concatenated carelessly**:
   - `coordinator-turn-capture.ts:303-310`, `host-tool-content.ts:14`, `coordinator/runtime/tools.ts:242-258`, `chief-turns.ts:858-873` (`createdTodoIdOf`), and five checks in `apps/web/src/api/mappers.ts` (`toolResultText`, `toolResultValue`, `chatBlockItemOf`, `secretRequestItemOf`, `isJsonPlumbing`) parse or compare raw tool result strings. Any reminder appended on the server must be stripped uniformly by `toolResultText`, `hostToolContent`, and `createdTodoIdOf`, and attached after `captureToolResult`.
5. **Subagent relay isolation & pre-tool delta race**:
   - `apps/daemon/src/backend/subagent.ts:129-158` forwards child tool calls using the parent `stepId`, even though subagents cannot call `notify_user`. Tagging subagent calls (`subagent: true`) keeps child calls isolated from parent speech counting.
   - Because `DeltaRelay` pushes `transcript_delta` asynchronously while MCP tool HTTP calls run in parallel, gating the initial silence reminder at `>= 2` unspoken tool calls or `>= 6 s` since step claim avoids spurious reminders on Tool 1 when inline prose precedes a parallel `[tool, notify_user]` batch.

## 4. Recommendation `[inferred]`

Keep **one single policy source of truth** (`packages/shared/src/coordinator-responsiveness.ts`) with clean host ownership:
- Keep server-Pi (`machineId === null`) on `GenerationTask.beforeRequest` (`responsiveness.ts`) so prompt-cache invariance stays 100% intact and zero double-injection occurs.
- Extend silence and interjection reminders to all runner-backed Coordinator turns (`machineId !== null`) via `coordinator-relay-responsiveness.ts`, rewrite `notify_user` sentence 1 so compact ACP listings (`<= 950 B`) preserve speak-first & `omit provenance`, strip `<system_reminder>` safely in shared tool-result parsers, and verify end-to-end against live `agy` before deciding whether a hard first-tool block is ever needed.
