# Hermes Agent learning loop — prior art, 2026-12-03

- **Scope**: how Hermes Agent turns sessions into durable memory and skills, and keeps the skill library healthy; what Cairn should borrow.
- **Source**: `NousResearch/hermes-agent` at `403e21026342e4fb5856fee10926213e10b9e678` (2026-12-03): `agent/background_review.py`, `agent/review_signals.py`, `agent/tool_executor.py`, `agent/review_idle_queue.py`, `website/docs/user-guide/features/{curator,memory,skills}.md`. Cairn at `origin/main` `1f06781ed`.

## How the loop works (measured)

| Part | Mechanism |
|---|---|
| Always-on memory | `MEMORY.md` (environment facts, 2,200 chars) and `USER.md` (user profile, 1,375 chars), injected as a frozen snapshot at session start so the prompt cache survives; a write over the limit fails and the agent frees room in one batch |
| In-session review | A background fork every 10 user turns (memory) or 15 tool iterations (skills); a foreground `memory` / `skill_manage` call resets its counter. The fork reuses the parent's byte-identical system prompt and tools (their measured ~26% cost cut), is cancelled when a live turn starts (2 s bound), and only dispatches skills, memory and read-only file tools |
| Skill writes | Preference order: patch a skill loaded this session, then an existing umbrella, then a support file, then a new class-level skill; read-before-write is enforced by the tool. Prompt rules: lessons not logs, rewrite the wrong sentence in place, never record environment failures, negative claims about tools, or sequences that never worked |
| Curator | Every 7 days after 2 idle hours: deterministic stale (14 d) / archive (30 d) of agent-created skills only, with pin, lock, per-mutation ledger and rollback; LLM consolidation is opt-in |
| Recall | `session_search` over SQLite FTS5 returning raw messages (the README still says "LLM summarization") |
| Oversight | `write_approval` gates for memory and skills, chat notices, `/journey` timeline with edit/delete |

## Cairn today

Background skill learning already runs in the idle memory consolidation pass with a stricter bar than Hermes (two corrections or a failed-then-working technique, cited evidence checked by the server, capacity, undo, suppression). Missing: any record of whether a skill is used, any way to retire learned skills, and any way to stop the review from rewriting a skill a person tuned.

## What fits Cairn

| Borrow | Not borrow |
|---|---|
| Usage counting and deterministic archive of learned skills, recoverable, with the clock starting at first observation (Hermes' first-run deferral) | "Be ACTIVE" bias: a team skill is shared, a wrong one costs more than a missed one |
| One lock that binds every agent write path and archival | Separate pin and lock: one control covers Cairn's need |
| Prompt: prefer the skill loaded in the conversation; rewrite in place; full do-not-capture list | In-session review forks and LLM consolidation (Hermes itself ships consolidation off) |

## OpenBot comparison (from `docs/research/openbot-feature-audit-2026-12-02.md`, row 51 and item 3)

OpenBot piggybacks Hermes-style skill learning (`Automatic` / `Ask first` / `Off`, capacity checks) onto its background memory review and protects user-edited memories from automated overwrites. The audit lists no usage counting, no stale or archive step and no lock for skills. Cairn already matches the learning half; this change adds the retire and protect half, and extends OpenBot's "user edits are not overwritten" idea to skills: a person's edit makes a skill unmanaged for good.

Plan: [skill-lifecycle.md](../design/skill-lifecycle.md).
