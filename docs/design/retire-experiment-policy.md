# Retire the experiment-policy prompt seam — plan, 2026-12-04

Decision (owner, 2026-12-04): the self-improvement loop is retired (`docs/design/self-use-convergence.md`, Phase 5 rebuilds it on the self-use acceptance evals). The seam it used to append text to the Coordinator and runner system prompts goes with it. The shipped prompts are the only prompts, unconditionally: a process that still has `CAIRN_EXPERIMENT_POLICY`, `CAIRN_EXPERIMENT_ATTEST_DIR` or `CAIRN_ACTIVE_POLICY_FILE` in its environment ignores it.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The Coordinator prompt claimed for a chief step no longer reads a prompt bundle: remove `withCoordinatorPolicy` and its call in `chiefClaimContext` | Every other part of the Coordinator prompt (`withWebResearchGuidance`, memories, tools) | `apps/server/src/services/chief/prompts.ts`, `apps/server/src/services/chief.ts` | `apps/server/test/chief-skill-route.test.ts` |
| 2 | The worker and chief system prompt built in the runner no longer reads a prompt bundle: remove `withRunnerPolicy` and its call in `runStep` | The brief, memory and decision-gate sections of `composeWorkerSystemPrompt` | `apps/daemon/src/step-prompt.ts`, `apps/daemon/src/runner.ts` | `apps/daemon/test/runner-brief.test.ts` |
| 3 | Delete the seam module, its test, its package export, its three registry entries and the write guards that name it | The online-learning boundary for the `system` and `prompt` scopes and the user-skills-root containment check, which stay | `packages/shared/src/node/experiment-policy.ts`, `packages/shared/package.json`, `scripts/product-surface-registry.json`, `apps/server/src/services/memory-corrections.ts`, `apps/server/src/services/skills.ts` | `apps/server/test/memory-corrections.test.ts` |
| 4 | Retire the term in living docs and add the retired-terms entry; mark the prior-art study as superseded | Historical design and research records keep their text | `scripts/doc-retired-terms/experiment-policy-seam.json`, `docs/research/eval-and-rsi-prior-art-2026-12-02.md` | `scripts/doc-retired-terms-gate.test.mjs` |

## User scenario

A newcomer installs Cairn and starts a Coordinator thread and a task. Nothing about a prompt bundle is configured, offered or documented anywhere, and both prompts are the shipped text. An operator whose shell still exports `CAIRN_EXPERIMENT_POLICY` pointing at a bundle file sees no change and no error: the variable has no effect, the file is never opened, and no attestation file is written.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `CAIRN_EXPERIMENT_POLICY` names a valid bundle with a `coordinatorAppendix` when the Coordinator step is claimed | The claimed system prompt does not contain the appendix | `apps/server/test/chief-skill-route.test.ts` | this change |
| `CAIRN_EXPERIMENT_POLICY` names a valid bundle with a `runnerAppendix` when a worker step runs | The system prompt handed to the backend does not contain the appendix and still carries the worker text | `apps/daemon/test/runner-brief.test.ts` | this change |

## Real-model verification

Run on 2026-12-04 on an isolated verify-cairn live stack (`launch.mjs --real-mac-runner`, scratch `CAIRN_HOME`, loopback ports, not the owner's server or Coordinator) with the OpenCode Go `iceman-contributor-free` model routed for the Coordinator and the pi worker backend, against the head that contains this change:

- Coordinator turn: a chat message "what is 2+2?" produced a chief step that finished `done` with the assistant text "2+2 is 4." and one `modelCall` on `iceman-contributor-free` (8,763 input tokens, so the full system prompt was built and sent).
- Task step: an information task started through `POST /api/projects/:id/todos` with `start: true` ran a `session` step routed to `opencode-go/iceman-contributor-free` on the `pi` backend (`step_route`), finished `done`, and the Coordinator relayed the answer "the capital of France is Paris".
