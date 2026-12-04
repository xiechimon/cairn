---
name: maintain-verify-cairn
description: "Audit verify-cairn and its features/ map against source and live runs (/maintain-verify-cairn)."
disable-model-invocation: true
---

# Maintain verify-cairn

Keeps `.claude/skills/verify-cairn/` (`RUNBOOK.md`, `features/`, `feature-map.json`, `feature-map.md`, `scripts/`, `vp-registry.json`) aligned with code and live runs (`docs/ops/feature-map-maintain.md`). Never edit product code.

1. **Hygiene**: run `node scripts/feature-map-maintain.mjs` (`node scripts/generate-feature-map.mjs` on changes).
2. **Source & reconcile**: read-only subagents audit `features/` drift and recent UI churn.
3. **Live pass**: drive `vp.mjs` / `glass.mjs` (doctor before drives; keep evidence).
4. **Outcome**: report **clean**, **changed** (land skill/map fixes), or **blocked** (ticket blockers).
