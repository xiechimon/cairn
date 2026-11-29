# Hosted project creation latency — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Reduce hosted repository provisioning to `git init --bare --initial-branch=main` plus one `git fast-import`, with the fresh repository config appended once. | API shape, UI behavior, database schema, runner fan-out, asynchronous provisioning. | `packages/shared/src/git-ops.ts`, `apps/server/src/lib/git.ts`, `apps/server/src/services/git.ts` | `apps/server/test/hosted-repo-provisioning.test.ts` |
| 2 | Preserve the hosted repository contract and remove a partially initialized repository when either git step fails. | New project kinds, idempotency keys, duplicate-name policy. | `apps/server/test/hosted-repo-provisioning.test.ts` | `apps/server/test/hosted-repo-provisioning.test.ts` |

## User scenario

A newcomer opens Cairn, chooses a hosted project name, and presses Create without connecting GitHub or supplying a key. Cairn stores the project in its local server database and initializes an empty hosted repository. The request can cross the 15-second client deadline while multiple git processes run on the request path; the spinner remains after the project appears, and a second press can create another project. This change keeps the same accounts, storage, API and visible result, but reduces provisioning to two git processes so process startup and pipe-close tails no longer accumulate past the deadline. If git fails, the user still receives an error and no half-created project remains.

Production measurement on 2026-11-29 PST: 40 consecutive hosted creates had a 1.417-second median and an 11.589-second maximum. Stage instrumentation on the deployed server showed request middleware, unique-name lookup, config append and database insert each normally cost 0–7ms; the variable time was git process setup. A 200-create batch with cleanup deferred until the end had zero timeouts, but individual requests still reached 11.292 seconds end-to-end, including up to 7.3 seconds of `agent-passage` SSH overhead. The final fix targets the remaining server-side process fan-out rather than increasing the client timeout.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Every git process is delayed below its own timeout. | Create returns 201 within the existing client budget with exactly `init` and `fast-import`. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| Real git initializes a hosted repository. | `HEAD` is `main`, receive/upload packs and hidden replace refs are configured, and the initial commit has the empty tree. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| `fast-import` fails. | Create returns an error, inserts no project row, and removes the partial repository. | `apps/server/test/hosted-repo-provisioning.test.ts` | this change |
| A local, GitHub, or plain project is created. | Existing behavior is unchanged; no hosted git work runs. | `apps/server/test/project-local.test.ts`, `apps/server/test/git-hosting.test.ts` | this change |
| The user presses Create again after a network timeout unrelated to git. | Current API semantics remain; no new idempotency protocol is introduced. | `apps/server/test/git-hosting.test.ts` | later: separate idempotency decision |
