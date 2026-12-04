# Real-work exam — plan, 2026-11-29

> Status: superseded by the owner on 2026-12-04. The exam families, the paired A/B harness (`experiment`, `calibrate`, `pilot`, `paired`, `scorecard`, `reserve`, `cli-arm` case runner) and `product-ab` were removed from `eval/`; the self-use acceptance evals in `docs/design/self-use-acceptance-evals.md` replace them. What follows is the historical design.


Owner request (11-29): the 100 toy single-function families are too easy and both arms pass about 90%; the exam must measure the work Cairn really does, using this repository's own fixed bugs and the public SWE-bench Verified / Terminal-Bench subsets. The owner approved changing `eval/**` for this.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Mine real `fix(...)` commits whose fix test is red on the parent and green on the fix, with a preserve test green on the parent | Product code, shipped defaults, the product eval suite (`eval/tasks/**`), scorers | `eval/exam/mine-real.ts`, `eval/exam/real-families.json` | `eval/harness/cairn-exam.test.ts` |
| 2 | Replace the module-family schema with a repository-family schema and run it on the pinned parent/fix commits | Any model call, image build or network use inside a graded case | `eval/harness/exam.ts`, `eval/exam/index.ts`, `eval/exam/families.ts` | `eval/harness/cairn-exam.test.ts` |
| 3 | One pinned base image plus one small delta image per family; parent red and oracle green inside it with the network off, every container capped at 2 GB | Publishing images, parallel image builds, changing a family body | `eval/harness/exam-images.ts`, `eval/exam/images.json` | `eval/harness/cairn-images.test.ts` |
| 4 | Predeclare eight non-security SWE-bench Verified IDs and a Terminal-Bench subset with pinned revisions, image digests and upstream evaluator commands | A leaderboard, replacement IDs, security or exploit tasks, full-benchmark labels | `eval/exam/public-subset.json`, `eval/harness/public-subset.ts`, `eval/harness/cairn-public.test.ts` | `eval/harness/cairn-public.test.ts` |
| 5 | Retire the 100 toy families and keep one exam split into screen/dev/holdout plus a public calibration pool that never votes | The pool split, the sealing rules, the keep rule and the preregistration formula | `eval/exam/families.ts`, `eval/exam/manifest.json` | `eval/harness/cairn-exam.test.ts` |
| 6 | Recalibrate the internal confirmation on pi with `opencode-go/deepseek-v4.1-flash` and record pass rates per pool and measured power | Any paid plan change, Claude Code or anthropic-ultra, a model review | `docs/design/harness-self-improve.md` | `eval/harness/cairn-calibrate.test.ts` |
| 7 | Publish the family list as a static page for the owner | Any upload, listener or public link | `eval/harness/cairn-exam.test.ts` | `eval/harness/cairn-exam.test.ts` |

## User scenario

A Cairn user reports that something in the app is broken: a message arrives in the wrong language, a scheduled job fires twice, a second computer takes over a running task, or a provider sign-in never recovers. The Coordinator dispatches the report, a runner opens the repository, finds the real code, changes it, and the user sees the behaviour fixed. The exam measures that same work: each family is a real commit from this repository at its parent, the user's symptom in plain words, the fix's own regression test hidden from the runner, and a neighbouring test that must keep passing. A separate public pool replays eight SWE-bench Verified cases and a small Terminal-Bench subset in their pinned upstream images, graded offline, so the private exam can be compared with a public one without a leaderboard or a replacement ID.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The fix test also passes on the parent, or needs network or a dependency that is missing | The family never enters the exam, so a policy cannot win by doing nothing | `eval/harness/cairn-exam.test.ts` | this change |
| The preserve test is red on the parent | The family is rejected before an image exists | `eval/harness/cairn-exam.test.ts` | this change |
| A family hides the fix test inside the runner's checkout | The runner cannot read or run the hidden test; grading copies it into a separate tree | `eval/harness/cairn-exam.test.ts` | this change |
| A base image, delta image or upstream image digest drifts | The image manifest mismatches the frozen exam and no grade runs | `eval/harness/cairn-images.test.ts` | this change |
| A public instance is replaced after freezing | The public subset test refuses an unlisted or security ID | `eval/harness/cairn-public.test.ts` | this change |
| The runner changes the hidden test or a protected path | Only allowed source changes reach the grader; the hidden test is overlaid last | `eval/harness/cairn-exam.test.ts` | this change |
| A family is too slow, times out or leaks a temporary checkout | The case counts as a failure, its tree is removed, the arm continues | `eval/harness/cairn-exam.test.ts` | this change |
| The public image cannot start on the mini | Public calibration is reported blocked, not substituted with another ID | `eval/harness/cairn-public.test.ts` | later: public run |

## Calibration runtime (owner 11-29)

The OpenCode Go key stored by `opencode` on this Mac is rejected with HTTP 401 `Invalid credential` by both pi 1.5.1 and the opencode CLI, and the Mac mini's Doubao CLI cannot reach its keychain over ssh (`auth_unavailable`). Keys are not copied between machines. The arm therefore runs on the Doubao subscription runtime (`person-deepseek-v4-1-flash-261017`, DeepSeek V4.1 Flash) through the `doubao` CLI on the owner's Mac, which the owner approved for test turns; the calibration report names that runtime. No Claude Code, anthropic-ultra, GPT or model review is used.
