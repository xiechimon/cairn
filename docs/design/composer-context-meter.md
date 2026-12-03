# Restore the Coordinator context meter — plan, 2026-12-03

Owner decision, 2026-12-03: direction 1 of the `context-button` prototype (`我选择1`), approved after rendered screenshots (`我觉得可以`). The Coordinator composer shows the conversation context meter as its own control again. On desktop it sits in the bottom rail immediately left of the model chip and opens a click panel with the token reading and automatic compaction point. At 390px the bottom rail stays hidden and the same reading appears in the `+` menu above the model row. The model chip and picker stay. The retired per-conversation usage and cost popover is not restored; those costs remain on `/app/usage`.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Coordinator composer context ring, click panel, narrow menu reading, loading/mock/invalid-data behavior | Task thread usage popover, per-model cost breakdown, compact-now action, backend context calculation | `apps/web/src/chief/context-meter-ring.tsx`, `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/context-meter-ring.test.ts`, `apps/web/e2e/chief-composer-context-meter.spec.ts` |
| 2 | Living docs stop treating the Coordinator context ring as retired | The separate task-thread usage ring stays retired | `docs/design/composer-model-picker.md`, `scripts/doc-retired-terms/composer-context-ring.json` | `scripts/doc-retired-terms-gate.test.mjs` |

## User scenario

A newcomer in a long Coordinator conversation sees a small ring beside the model chip before sending. The ring fills from the tokens the chief envelope already returns. Clicking it reads `24K / 200K` and the automatic compaction point. On a phone-width window they open `+` and see the same reading above the model row. When no reading exists yet the control stays quiet and never presents mock data as real usage.

| Situation | Before | After |
|---|---|---|
| Desktop Coordinator composer | Only the model chip sits at the right of the bottom rail | Context ring sits immediately left of the model chip and opens its reading |
| 390px `+` menu | Only attachment and model rows appear | Context reading appears above the model row |
| Invalid or missing reading | No context control | Quiet mock-shaped placeholder only before the first reading; loading says usage is loading |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Missing or invalid context window | No false percentage or compaction copy | `apps/web/test/context-meter-ring.test.ts` | this change |
| Compaction point present or near | Tick and remaining-room copy follow `compactAt` | `apps/web/test/context-meter-ring.test.ts` | this change |
| Desktop composer | Ring is left of the chip and opens the panel | `apps/web/e2e/chief-composer-context-meter.spec.ts` | this change |
| 390px composer | Reading is above the model row without horizontal overflow | `apps/web/e2e/chief-composer-context-meter.spec.ts` | this change |
