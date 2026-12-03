# P1-3: Background Auto-Learning Skills with Undo Suppression — plan, 2026-12-02

Prior art: [p1-3-background-skill-learning-2026-12-02.md](../research/p1-3-background-skill-learning-2026-12-02.md).

The learning threshold and its server-side evidence check are in [skill-learning-evidence-gate.md](skill-learning-evidence-gate.md): a skill needs the same class of correction 2+ times or a non-obvious multi-step technique that worked; a one-off correction or general principle stays in memory.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | DB tables `skill_learning_event` (snapshot & audit for reversible auto-learned skills) and `skill_learning_suppression` (persisted undo suppression), plus `POST /api/teams/:id/skill-learning/:eid/undo` | Team/project/user settings toggles for skill learning; remote computer skill mutation | `packages/shared/src/records/skill.ts`, `packages/shared/src/protocol/rest.ts`, `packages/shared/src/tables.ts`, `apps/server/src/db/schema/machines.ts`, `apps/server/src/routes-resources.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 2 | Single-path built-in offline skill learning (`skill-learning.ts`) integrated into `memory-consolidation.ts`: redacted conversation & work-step context, at most 1 `create`/`update`, prefer `update`, skill-count limit before `create`, concise 1–3 sentence notice + `撤销` handler that restores/deletes and suppresses re-learning on subsequent passes | Ask-first approval cards, Off-mode settings, in-turn live skill patching, multi-file bundles beyond `SKILL.md` | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts`, `apps/server/src/coordinator/index.ts`, `apps/server/src/routes-resources.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 3 | Coordinator chat rendering for `skill_learning_notice` (`NoticeLine` with `查看` deep-link to `Settings -> Skills` and `撤销`), keeping `Settings -> Skills` visually unchanged with zero mode selector | Adding any learning-mode setting card or suggestion approval card to the UI | `apps/web/src/api/hooks.ts`, `apps/web/src/api/mappers.ts`, `apps/web/src/fixtures/records.ts`, `apps/web/src/chief/chief-row-kinds.ts`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/chief/skill-learning-cards.tsx`, `apps/web/src/resources/skills-page.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/skill-learning.spec.ts` |

## User scenario

Newcomer first: someone who installed Cairn today sees no extra settings toggle or configuration in `Settings -> Skills`, and no extra accounts, API keys, or billing are required beyond the team's configured Coordinator model. When they repeatedly correct the Coordinator on how to handle a class of work or discover a non-obvious working procedure, after the conversation goes idle Cairn runs a built-in background review using redacted chat and tool-step excerpts: it creates or updates at most one team skill in the team skills directory and posts a quiet centered notice line in the conversation with **View** and **Undo** buttons. Clicking **Undo** deletes the created skill (or restores the prior `SKILL.md` on update, returning 409 if the user manually edited it since) and records an undo suppression entry so subsequent consolidation passes skip re-creating or re-proposing that reverted skill or topic.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| No learning-mode settings toggle or endpoint | `Settings -> Skills` has no learning-mode control and `GET /api/teams/:id/skill-learning` returns 404 | `apps/server/test/coordinator/skill-learning.test.ts`, `apps/web/e2e/skill-learning.spec.ts` | this change |
| Repeated user correction with 0 memory entries & Undo suppression | New team skill appears in `Skills`, centered 1–3 sentence notice renders in chat, clicking Undo deletes the skill and suppresses both same-ID and same-topic re-learning on subsequent passes while allowing unrelated topics | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Existing team skill covers the domain (`update` preferred) & Undo restores prior `SKILL.md` | Model updates existing skill instead of creating a duplicate; Undo restores exact prior description/content and rejects with 409 if the skill was manually edited afterwards | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Team skill count is at limit (`skillsFull`) | Prompt forbids `create` and any `create` proposal is dropped, while `update` proposals for existing skills still apply | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Conversation or work-step excerpt contains secrets (API keys / tokens) | Secrets are redacted via `redactSecrets` before entering the review prompt; existing skills containing secrets are not auto-overwritten | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| One-off task / transient error / malformed skill JSON | Malformed `skill` JSON or non-signal answer is dropped without failing memory consolidation or writing broken skill files | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Coordinator chat `NoticeLine` (`查看` / `撤销`) and clean `Skills` page | Chat renders `NoticeLine`, `查看` links to `/app/settings/skills?skill=<id>`, `撤销` triggers undo and updates the row text; `Settings -> Skills` shows no extra settings card | `apps/web/e2e/skill-learning.spec.ts` | this change |
