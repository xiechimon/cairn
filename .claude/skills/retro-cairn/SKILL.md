---
name: retro-cairn
description: 'Wrap-up error retro: list fixed mistakes, attribute root causes, and land recurrence safeguards in code.'
---

# retro-cairn

Canonical name `retro-cairn` (avoids personal `retro` shadowing). Trigger before wrap-up or after red->green tests, CI loops, review rejections, retries, rollbacks, or user corrections.

1. List each mistake fixed (1 sentence each; include user corrections).
2. Find root cause (missing check, unclear rule, missing context, tool misuse).
3. Land safeguard at highest rung: codebase -> static analysis/CI -> rules -> skills -> style guide (justify if below static analysis), with a red negative-control test.
4. The safeguard and commit are the record (`docs/lessons/` is frozen).
5. Intercepts count as caught; recurrences climb from codebase again.
6. Summarize caught errors and safeguards in wrap-up.

Design taste corrections: read `references/learn-taste/README.md` (`emilkowalski/skills@64eb3deb9a5fbfa041faf783e0bc3fd635872e9c`, MIT `references/LICENSE`) and add an `M` row + spec (or `H` row + shot) in the owning surface doc or `apps/web/DESIGN.md`. Ask before changing design decisions or protected paths; ship via `AGENTS.md`.
