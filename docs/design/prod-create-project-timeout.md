# Hosted project creation latency — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Shorten hosted repository provisioning by batching config writes and overlapping independent git work after `git init`. | API shape, UI behavior, database schema, runner fan-out, asynchronous provisioning. | `packages/shared/src/git-ops.ts`, `apps/server/src/lib/git.ts`, `apps/server/src/services/git.ts` | `apps/server/test/hosted-repo-provisioning.test.ts` |
| 2 | Preserve the hosted repository contract and remove a partially initialized repository when any git step fails. | New project kinds, idempotency keys, duplicate-name policy. | `apps/server/test/hosted-repo-provisioning.test.ts` | `apps/server/test/hosted-repo-provisioning.test.ts` |

## User scenario

A newcomer opens Cairn, chooses a hosted project name, and presses Create without connecting GitHub or supplying a key. Cairn stores the project in its local server database and initializes an empty hosted repository. Today the request can cross the 15-second client deadline while git steps run one after another; the spinner remains after the project appears, and a second press can create another project. This change keeps the same accounts, storage, API and visible result, but removes avoidable serial waiting so the normal Create response arrives within the existing deadline. If git fails, the user still receives an error and no half-created project remains.

Production measurement on 2026-11-29 PST: 40 consecutive hosted creates had a 1.417-second median and an 11.589-second maximum; repository file timestamps placed the variable wait before and during git initialization, while the final ref-to-201 segment was tens of milliseconds. Two timed-out `passage-probe` projects remained in production, matching the reported symptom.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Every independent git step is delayed below its own timeout. | Create still returns 201 promptly instead of accumulating the delays past the client deadline. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| Real git initializes a hosted repository. | `HEAD` is `main`, receive/upload packs and hidden replace refs are configured, and the initial commit has the empty tree. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| A git setup step fails while another git step is still running. | Create returns an error after all git work settles, inserts no project row, and removes the partial repository. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| A local, GitHub, or plain project is created. | Existing behavior is unchanged; no hosted git work runs. | `apps/server/test/project-local.test.ts`, `apps/server/test/git-hosting.test.ts` | this change |
| The user presses Create again after a network timeout unrelated to git. | Current API semantics remain; no new idempotency protocol is introduced. | `apps/server/test/git-hosting.test.ts` | later: separate idempotency decision |
