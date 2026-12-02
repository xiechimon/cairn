# Cairn End-to-End Product Tasks

Realistic end-to-end tasks covering 4 product capabilities:

1. **Deliverable synthesis (`deliverable`)**: Cross-file investigation and reconciliation into an actionable Markdown brief, verified via deterministic facts, transcript read/write proof, and a blinded cross-family checklist.
2. **Headless browser (`browser`)**: Local HTTP fixture portal rendered dynamically via client-side `fetch()` and driven end-to-end through `agent-browser` (`open`, `click`/`snapshot`, `read`), verified via DOM-derived values and shell transcript proof.
3. **Clarification restraint (`ambiguous`)**: Underspecified multi-project Coordinator request verified against real SQLite `build` and `message` rows (must clarify before dispatching).
4. **Multi-file repository fix (`multifile`)**: Full Coordinator -> Runner (`journey.ts` `cli` arm) -> isolated grading suite against a real historical multi-file commit.

All candidate-visible prompts, workspace prefixes, seeded fixture files, and HTTP routes pass `assertBlindedProductTask()` to prevent evaluation leakage.
