# Release smoke waits and a superseded finalizer — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The post-install smoke forces the seeded owner's language in the database before the packaged app boots, so the app never adopts the runner's English locale, and it fails loudly if the window is not Chinese after the reload; the menu check right-clicks the image the attachment trigger now wraps instead of disabling the trigger that holds it; one schedule row satisfies the table's XOR target so the migrated database carries a schedule instead of skipping the table. | The app's locale sync, the other checks, the previous-release boot. | `scripts/smoke/post-install.mjs` | `scripts/smoke/post-install.test.mjs` |
| 2 | The arm64 tray smoke waits for the popover's show counter to move instead of comparing one read, then still refuses a second show. | The tray product code and every other tray state. | `apps/desktop/scripts/smoke-mac.mjs`, `apps/desktop/scripts/popover-show.mjs` | `apps/desktop/scripts/smoke-mac.test.mjs` |
| 3 | A finalizer whose reserved version is no longer above the published stable release, and whose SHA that release already covers, ends green as superseded and publishes nothing; an uncovered stale SHA still fails. | Publication, reservation, migration replay, version allocation. | `scripts/ops/release-version.mjs`, `.github/workflows/desktop-release-finalize.yml` | `scripts/desktop-release.test.mjs` |
| 4 | A failed packaged journey keeps the packaged server's own log with its screenshot and page state, so the intermittent project-create 500 is named from the run instead of guessed. | The 500 itself, the journey's assertions, the app's logging. | `apps/desktop/scripts/packaged-journey.mjs` | `apps/desktop/scripts/packaged-journey-args.test.mjs` |
| 5 | C35's INP budget scales with the page's measured script throughput the same way C36's does, so one scheduling hiccup on a shared runner cannot fail the 12-sample p98 while a reference-speed machine still enforces 200 ms. | The interaction walk itself, C37, the slow-network fixture. | `apps/web/e2e/web-vitals-perf.spec.ts`, `apps/web/e2e/vitals-budget.ts` | `apps/web/test/vitals-budget.test.ts` |

## User scenario

A newcomer installs Cairn from the desktop release and gets whichever main commit was green when the poller looked. A flaky pre-publish smoke stops every later release, so the newcomer downloads an older app; a finalizer that loses the version race turns a covered commit red and hides whether the release chain is healthy. Each row above removes one way the chain reports red without a product defect.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The runner's language is English and the previous release wrote it to the owner row | The packaged app renders Chinese and every post-install check finds its Chinese dialog | `scripts/smoke/post-install.test.mjs` | this change |
| The popover's show event arrives after the load settles | The check waits for the show and passes once | `apps/desktop/scripts/smoke-mac.test.mjs` | this change |
| The recovery shows the popover twice | The check still fails, naming the count | `apps/desktop/scripts/smoke-mac.test.mjs` | this change |
| A newer release published first while an older run finalized | The older run ends green as superseded, nothing is uploaded or tagged | `scripts/desktop-release.test.mjs` | this change |
| A stale version whose SHA the newer release does not cover | The finalizer refuses, so a real gap is never hidden | `scripts/desktop-release.test.mjs` | this change |
| The generic seeder meets a table whose XOR CHECK forbids both target columns empty | The seeded database carries a schedule row, and the smoke stops reporting the table as skipped | `scripts/smoke/post-install.test.mjs` | this change |
| A packaged journey fails on a server 500 | The evidence carries the server log that raised it, not only the page screenshot | `apps/desktop/scripts/packaged-journey-args.test.mjs` | this change |
| The shared runner is 3× slower than the reference for one interaction | The INP budget grows with the measured throughput, so a 320 ms scheduling hiccup on a loaded runner does not fail the 200 ms app budget | `apps/web/test/vitals-budget.test.ts` | this change |
