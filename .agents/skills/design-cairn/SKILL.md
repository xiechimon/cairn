---
name: design-cairn
description: Use when a task or brief touches apps/web/src (new screen, UI fix, copy, layout, state handling). Carries the cairn UI brief template, draft-first rule for main surfaces, seed-missing-states rule, and procedure skills.
---

# design-cairn

Entry: `apps/web/DESIGN.md` (tokens, surface-to-reference map, component table, `P1`–`P7`, budgets). Before coding: run `node scripts/design-rules-for.mjs <paths>`, inspect the named reference product/surface in the signed-in browser, and check `/design.html` or `apps/web/src/components/ui/INVENTORY.md`.

## Related procedures

| Task | Skill |
|---|---|
| Grayscale layout options for owner pick (new main-surface feature) | `options-prototype-cairn` |
| Read-only surface, diff, or motion review | `cairn-design-review` |

## Order & rules

1. Idea -> 2. Draft-first prototype via `options-prototype-cairn` (new feature on first run, Coordinator chat, thread list/sidebar, thread/review, or settings; fixes/single-settings exempt) -> 3. Implement using [brief-template.md](brief-template.md) -> 4. Show real-stack screenshots/recordings via `.claude/skills/verify-cairn/RUNBOOK.md` -> 5. Land via `scripts/ops/push-queue.mjs`.
- Seed unreachable states (`fixture` label) and stress-test `long content` with `upstream/break-ui/CATALOG.md`.
- `M` rules need specs (`test/anti-slop-foundations.test.ts` checks live paths, `Scope:`, `<= 60` words/row, `DESIGN.md <= 150` lines); tag motion specs `@motion`.

## Vendored references

`jakubkrehel/skills@672ae44ace6aaed65b86cbb1e2fd6fbea0e79578` (`upstream/LICENSE`) and `emilkowalski/skills@64eb3deb9a5fbfa041faf783e0bc3fd635872e9c` (`upstream/break-ui/LICENSE`, `README.md`):
- `upstream/build-design/README.md` + `figma.md`: map Figma/images to Cairn tokens.
- `upstream/explain-interface/README.md` + `read-the-system.md`, `find-the-effect.md`, `from-an-image.md`, `no-browser.md`: `walk` reference analysis.
- `upstream/break/README.md` + `scenarios.md`: hostile scenarios beside `upstream/break-ui/CATALOG.md`.
- `references/pick-ui-library/README.md`: before adding a UI dependency.
