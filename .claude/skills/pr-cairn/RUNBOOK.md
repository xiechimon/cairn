---
name: pr-cairn
description: Use only when asked for a PR; normal work lands on main via AGENTS.md Ship.
---

# pr-cairn

1. Branch from `origin/main` and pass Ship pre-flight (`AGENTS.md`).
2. Push without force and run `gh pr create` (`docs/ops/agent-bot-identity.md`).
3. State changes, checks, gaps, and `Closes #N` (never commit evidence).
4. Report PR URL; do not merge unless asked.
