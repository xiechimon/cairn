# UI brief template

Copy into every brief changing `apps/web/src`:

```text
UI brief

Surface: <first run | coordinator chat | thread list and sidebar | thread and review | settings>
Goal: <one sentence, in the user's words>
Rules: <verbatim output of `node scripts/design-rules-for.mjs <touched paths>`>

References (open before coding; paths in the repo):
- docs/design/references/<surface>/<shot> — what to take from it: <one line>

Draft: <link to picked prototype, or "exempt: backend-only / single setting">

Component x state list (every cell produced & screenshotted; transition recorded, P3):
| Component | empty | loading | error | offline | slow network | rapid repeated input | long content | pending question | 390px | dark | transition |
|---|---|---|---|---|---|---|---|---|---|---|---|
| <component> | <live / seeded / fixture> | ... | | | | | | | | | <recording: appear, update, settle, reopened> |
Slow network: ~400ms API delay. Rapid repeated input: 50ms clicks with pointer drift (`e2e/rapid-input-sweep.spec.ts`). Never mark "n/a" without reason.

Craft (one line each before coding, P6):
- Arrival: what grows vs shows at once; reduced motion (`C23`, `A2`, `V24`).
- States: final-shape skeleton (`A4`), same-frame optimistic/rollback (`C24`), seeded P3 cells.
- Finish: tabular figures (`V27`), dark surface lightness (`V28`), optical glyph centering (`V29`).
- Measure: `M` rule & spec per answer (`test/anti-slop-foundations.test.ts`).

Acceptance:
1. Coverage table: every cell screenshotted (live stack for main state, no `?scenario=`).
2. Compare to reference: one "reference | ours" row + one sentence on what is still worse.
3. `M` rules measured and pixel-verified (`P7`).
4. Self-review at 1440 & 390, light & dark.
5. Diff review via `cairn-design-review` (`Introduced` / `Regression` / `Pre-existing` <= 3).
```
