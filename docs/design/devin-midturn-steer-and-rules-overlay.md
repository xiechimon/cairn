# Devin ACP mid-turn steer adoption and overlay rules — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Adopt Devin ACP `end_turn` mid-turn prompt completions via FIFO `midTurnPrompts` queue so consumed steers resolve `steerAck` without duplicate turns, while failed, cancelled, and post-turn steers still reject without losing input | Server `releaseUnconsumedSteer`, non-ACP harnesses, UI | `apps/daemon/src/backend/acp/session.ts` | `apps/daemon/test/devin-acp.test.ts` |
| 2 | Materialize Devin overlay rules at `.devin/global_rules.md` so Devin CLI loads Cairn Coordinator and worker system instructions (including `<talking>` speak-first and memory tool guidance) across macOS and Linux regardless of `XDG_CONFIG_HOME` | Other runtime overlay layouts (`pi`, `claude-code`, `antigravity`), `.agents/skills` symlink layout, Coordinator prompt text | `apps/daemon/src/runtime-overlay.ts` | `apps/daemon/test/runtime-overlay.test.ts` |

## User scenario

Someone who installed Cairn today chooses Devin as their Coordinator or task model; it requires no new account, API key, setting, or local storage beyond their existing Devin setup. Previously, Devin ignored Cairn's rules overlay at `.agents/AGENTS.md`, so the Coordinator missed `<talking>` speak-first and memory tool instructions, ran silent tool chains looking for local files, and when the user typed a mid-turn follow-up that Devin merged into the active turn with `stopReason: "end_turn"`, the daemon failed to acknowledge the steer and replayed a duplicate second reply. With this change, Cairn writes Devin overlay rules to `.devin/global_rules.md` where Devin CLI loads them on both macOS and Linux regardless of `XDG_CONFIG_HOME`, and `AcpSession` adopts queued mid-turn prompts on both `interrupted` and `end_turn` in FIFO order so merged steers acknowledge cleanly once while failed, cancelled, or post-turn steers still reject without losing input.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Devin merges a mid-turn steer into Prompt #1 and resolves both prompts with `stopReason: "end_turn"` | Steer resolves and acknowledges once; merged reply appears once with zero duplicate second turn | `apps/daemon/test/devin-acp.test.ts` | this change |
| Legacy or scripted ACP adapter interrupts Prompt #1 with `stopReason: "interrupted"` on mid-turn steer | Interrupted text flushes and steered prompt streams cleanly to `done` | `apps/daemon/test/devin-acp.test.ts` | this change |
| Two steers arrive before Prompt #1 settles | Both steers settle in FIFO order without overwriting the earlier prompt | `apps/daemon/test/devin-acp.test.ts` | this change |
| A mid-turn steer RPC rejects or the turn is stopped/cancelled before the steer completes | Steer promise rejects so `steerAck` is skipped and the user message remains queued | `apps/daemon/test/devin-acp.test.ts` | this change |
| A steer arrives after the turn already finished | Steer rejects immediately so the message starts the next turn | `apps/daemon/test/devin-acp.test.ts` | this change |
| Devin overlay runs with host `.devin/global_rules.md` present or custom `XDG_CONFIG_HOME` | Step receives only its own `.devin/global_rules.md` guidance without mutating `baseHome` | `apps/daemon/test/runtime-overlay.test.ts` | this change |
