# Agent-facing text audit and ablation research, 2026-12-04

Question: how much unstructured agent-facing text in this repository can be replaced by executable enforcement, and how should the remainder prove that it earns context?

## Source comparison

| Source | What it does | Trade-off for Cairn | Link / evidence |
|---|---|---|---|
| Claude Code memory docs | `CLAUDE.md`/`AGENTS.md` are context, not enforcement; keep them concise, move procedures to skills or path-scoped rules, use hooks to block actions regardless of model judgment. | Directly supports deleting prose once a hook/lint/test owns the behavior; always-loaded text still needs a router to on-demand material. | Observed: https://code.claude.com/docs/en/memory |
| Claude Agent Skills docs | Three loads: metadata always, `SKILL.md` on invocation, resources on demand; skill bodies should be concise and tested with the models that will use them. | Matches an ablation that separates metadata/always-on effects from opened bodies; supporting files should not count as context cost unless opened. | Observed: https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices |
| Anthropic context editing | Irrelevant context degrades focus; old tool results can be cleared while local history remains complete. | Context budget is an attention problem, not only a token-cost problem; deleting dead prose is the static equivalent of runtime context editing. | Observed: https://platform.claude.com/docs/en/build-with-claude/context-editing |
| Cursor rules | Rules are focused, actionable, scoped; do not copy style guides when a linter can enforce them; use glob/description/manual activation. | Cairn has almost no `.cursor/rules`; any always-on rule should have a stronger reason than a scoped rule or skill. | Observed: https://cursor.com/docs/rules |
| Amp `AGENTS.md` | Root and parent files always load, subtree files load when touched; `@` references and globs provide granular guidance; `AMP_IGNORE_GUIDANCE_FILES` can isolate guidance. | Confirms the key experimental confound: text merely sitting in the repo is not context cost until the harness loads or the agent opens it. | Observed: https://ampcode.com/docs/customize/agents-md |
| OpenAI Codex `agents_md.rs` | Codex discovers `AGENTS.md` from root to cwd, concatenates them with a hard byte budget (`project_doc_max_bytes`, default 32 KiB), and warns when budget is exhausted. | A byte budget is already industry practice; Cairn should ratchet always-loaded bytes mechanically rather than exhorting brevity. | Observed: https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs |
| Pi coding agent 1.5.0 (installed source) | System prompt combines base instructions and discovered context files; skill name/description are advertised while full skill instructions load on demand. | The ablation transcript audit must distinguish advertised metadata, opened `SKILL.md`, and unopened supporting files. | Observed: `node_modules/@earendil-works/pi-coding-agent/docs/how-pi-works.md` and `docs/skills.md` |
| OpenAI evaluation guidance | Prefer task-specific evals, deterministic automation where possible, and comparison/classification over open-ended generation; calibrate model graders. | Hidden probe tests should carry most of the score; the separate judge model only grades qualities probes cannot see, on blinded artifacts. | Observed: https://developers.openai.com/api/docs/guides/evaluation-best-practices |
| pstack (`cursor/plugins`) | A router skill invokes many small playbook/principle skills; generated harness copies are checked in CI. | Strongly modular skills avoid one giant prompt, but a router can become another always-loaded layer; invocation data decides whether it earns its cost. | Observed: https://github.com/cursor/plugins/blob/main/pstack/README.md |
| addyosmani/agent-skills | Recommends strict frontmatter, concise supporting-file splits, verification checklists, red flags, and anti-rationalization tables; validator rejects unknown top-level keys. | Cairn can mechanically validate skill contracts and byte budgets; anti-rationalization prose itself must prove value or move into tests. | Observed: https://github.com/addyosmani/agent-skills/blob/HEAD/docs/skill-anatomy.md |
| mattpocock/skills | Separates user-invoked and model-invoked skills; descriptions carry routing triggers, while heavy implementation skills stay on demand. | Cairn should preserve explicit/manual skills for rare high-risk operations but not assume model-invoked bodies pay off on ordinary bug fixes. | Observed: https://github.com/mattpocock/skills/blob/main/skills/engineering/README.md |
| Cairn existing harness | `eval/harness/lane.ts` materializes historical parent commits, runs `devin -p`, overlays hidden fix tests, and scores deterministic file/test checks; `docs/design/harness-self-improve.md` pre-registers pairing, leak, budget, and holdout controls. | Best local prior art: reuse snapshot isolation and hidden tests, but add instruction-variant overlays, isolated home/rules control, transcript leak audit, and a blinded judge. | Observed: this checkout |

## Pattern that fits Cairn

Observed pattern across the sources: keep always-on instructions as a small routing layer, move procedures behind invocation, and move prohibitions or shape rules into executable gates. The evaluation must measure behavior, not the author's confidence in the prose. Derived consequence: three different text classes need different treatment:

1. Always-loaded root text pays every session and needs the harshest byte budget.
2. Skill metadata pays every session; bodies pay only when opened. The transcript audit is therefore part of the measurement, not optional hygiene.
3. Records/reference docs do not pay context by existing; they are deleted only when dead, contradictory, or better represented as generated artifacts, not merely because they are large.

## Concrete recommendation

Implement a typed inventory (`scripts/agent-text-inventory.mjs`) that enumerates every candidate markdown/rule/skill file, classifies each extracted claim as restatement, mechanically enforceable, or irreducible judgment/context, and records the rule that produced the classification. Convert high-confidence mechanical claims into gates. Then run a preregistered 3-arm ablation on real historical Cairn bug-fix tasks:

- A: current project instructions plus project skills.
- B: project domain instructions only, no skills.
- C: minimal root instructions only, no skills or extra docs.

Use the existing hidden-test lane harness as the objective probe, isolate user-level rules out of `HOME`, export transcripts, audit which instruction files were actually opened, blind artifact identities, and use a different model as judge only for non-probe qualities. Pre-register the prune rule before launching runs. Guess: unopened skill bodies will show no measurable benefit on ordinary backend bug fixes, while concise repo safety/landing instructions may still matter because they change landing behavior rather than code correctness.

Research-channel note: the `agent-reach` CLI was not installed on this host (`command not found`); web sources above were fetched through the built-in web fetch/search channel. This is a tooling limitation of the research pass, not an unexamined source row.
