---
name: cairn-design-review
disable-model-invocation: true
description: Cross-domain interface and motion review of a surface or UI diff, keyed to DESIGN.md rule ids.
---

# cairn-design-review

Vendors `jakubkrehel/skills@672ae44ace6aaed65b86cbb1e2fd6fbea0e79578` (`upstream/LICENSE`; `SKILL.md` -> `README.md`):
- Surface review: `upstream/better-interface/README.md` + `review-format.md`.
- Diff review: `upstream/interface-review/README.md` + `scope-resolution.md` + `removed-signals.md`.

## Cairn overrides

- Read `apps/web/DESIGN.md`, `apps/web/design/surfaces/foundation.md`, touched surface docs, and `apps/web/design/surfaces/motion.md`; run `node scripts/design-rules-for.mjs <paths>` and key findings to `--ids` (or `no rule`).
- **Motion audit**: check `apps/web/design/surfaces/motion.md` (`V24`, `A2`, `C23`, `C24`, `A4`, `R1`), `src/styles/motion.css`, `src/styles/shadcn.css`, and `tw-animate-css`. Replay recordings at ~0.1x or mark `Not verified`.
- Escalation triggers (HIGH, uncapped): `C4`, `A2`, `R1`, `A3`, `V28`, `V5`, `C25`, `L4`, `C5`, `V24`.
- Scope: `git merge-base origin/main HEAD..HEAD` + uncommitted (read-only tree). Cite `verify-cairn` live 1440/390 light/dark shots (`P7`, label fixtures `fixture`). Cap 15 findings (<= 3 `Pre-existing`).
