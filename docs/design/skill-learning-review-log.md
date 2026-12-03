# Skill learning review log — plan, 2026-12-03

Follows [skill-learning-evidence-gate.md](skill-learning-evidence-gate.md). Prior art: the neighbouring read `GET /api/teams/:id/memory-consolidation` (`apps/server/src/routes-memories.ts`), which lists memory consolidation passes, including empty and rejected ones, to any team member; OpenBot keeps its background review outcome in logs only, with no read surface.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `GET /api/teams/:id/skill-learning?limit=` lists the team's `skill_learning_event` rows newest first (default 50, capped at 200) with status, action, skill id, redacted summary, rejection reason, thread id and timestamps, behind the same team check as the other skill routes | UI; returning skill bodies (`createdContent`, `previousContent`, `previousDescription`) or the message id; recording a reason for rejections the evidence check does not explain; per-project filtering | `apps/server/src/routes-resources.ts`, `apps/server/src/services/skill-learning.ts`, `packages/shared/src/records/skill.ts`, `packages/shared/src/protocol/rest.ts` | `apps/server/test/skill-learning-events-route.test.ts` |

## User scenario

| Who | Before | After |
|---|---|---|
| An agent checking production after a skill-learning change | Only created skills are visible (`/api/skills`, chat notices); an empty or rejected review leaves no readable trace, so "the review ran and decided nothing" looks the same as "the review never ran" | `node scripts/ops/agent-passage.mjs api --target prod GET /api/teams/<teamId>/skill-learning` lists every review with its outcome and, for a rejection, the evidence check's reason |
| A team member | Sees learned skills only through chat notices | Same; the read is an API with no screen, open to the same members who already see the notices and can press Undo |

## Edge cases

| Edge case | What the caller sees | Proving test | Slice/Status |
|---|---|---|---|
| Applied, undone, empty and rejected reviews exist | All four, newest first; rejected rows carry `rejectionReason`, applied and undone rows carry `summary` | `apps/server/test/skill-learning-events-route.test.ts` | this change |
| A stored summary contains a key-shaped string | The key is redacted in the response | `apps/server/test/skill-learning-events-route.test.ts` | this change |
| Stored skill bodies and previous content | Never returned | `apps/server/test/skill-learning-events-route.test.ts` | this change |
| No `limit`, `limit=3`, `limit=1000`, `limit=abc` | 50, 3, 200, 50 rows | `apps/server/test/skill-learning-events-route.test.ts` | this change |
| Another team's rows in the same database, or another team's id in the path | Not listed; 404 for the foreign team id | `apps/server/test/skill-learning-events-route.test.ts` | this change |
| A rejection from a later plan check (suppressed topic, existing skill, skill limit, repeat, invalid name) | `rejectionReason: null`, because no reason is recorded today | `apps/server/test/skill-learning-events-route.test.ts` | later: record a reason for every rejection |
