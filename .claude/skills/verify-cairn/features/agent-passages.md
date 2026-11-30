# Agent passages

Zero-secret agent verification on the isolated local stack, plus read-only checks of the production server host `tw-dev` (`health` and `api GET` only), using `scripts/ops/agent-passage.mjs` and `.claude/skills/verify-cairn/scripts/drive-agent-passages.mjs`.

## Sub-features

- `health`: verifies server reachability (`/api/user/me`), deploy SHA alignment (`--expect-sha` checked with `git merge-base --is-ancestor`), runner SHA alignment on production (`cairn-runner` equal to or descended from `DEPLOYED_SHA`), Coordinator core tools (`coreToolsPresent === true` via `GET /api/teams/:id/chief/diagnostics`), and local Mac runner connectivity (`hubConnected === true` and `ownComputerReady === true`, failing with `ownComputerReason` on post-restart tool drops).
- `coordinator-task`: checks Coordinator state and task creation; with `--live`, sends a deterministic `[passage-probe]` request to `POST /api/teams/:id/chief/threads`, verifies `GET /api/todos` and read-only SQLite `todo` + `chief_message` rows, and deletes synthetic probe artifacts afterward.
- `computer-run`: verifies the target runner machine (`--machine`) is `online && hubConnected`, runs or observes a build step pinned to `machineId`, verifies `build` + `step` SQLite rows, and prints OTel `traceId` (`otlpTraceIdOfBuild`).
- `chat-result`: verifies the task result appears back in Coordinator chat (`GET /api/teams/:id/chief`, `GET /api/conversations/:id/messages`, and SQLite `chief_message`) along with the Coordinator turn `traceId` (`otlpTraceIdOfTurn`).
- `top-journeys`: chains `health` -> `coordinator-task` -> `computer-run` -> `chat-result`, writes redacted `result.json` to `--out` or `VERIFY_EVIDENCE_DIR` (never inside `docs/verify/`), and automatically runs `diagnose` on any failure.
- `diagnose`: inspects `--todo`, `--build`, `--step`, or latest failed steps/builds alongside `/api/teams/:id/chief/diagnostics`, OTel `traceId`, Langfuse v4 query path (`docs/ops/langfuse.md`), and server/daemon log tails.
- `api`: calls `<METHOD> <path>` on the target with the owner credential injected on the server host (`--json <body>` sends a JSON body); prints redacted `{status, data}` and exits 1 on HTTP 4xx/5xx. On `--target prod` only `GET` is accepted.
- `browser-session`: opens `--page` (default `/app`) in headless Chromium on the local stack, screenshots it to `--out/browser-session.png`, and returns `PASS/FAIL` checks; `--script <module>` runs a journey on that page. The `verify-journey.yml` workflow runs it on a GitHub runner at a given SHA.

## How to drive with verify-cairn

Start the isolated stack first with `node .claude/skills/verify-cairn/scripts/vp.mjs launch`, then run:

- Health check: `node .claude/skills/verify-cairn/scripts/vp.mjs drive agent-passages health`
- End-to-end top journeys: `node .claude/skills/verify-cairn/scripts/vp.mjs drive agent-passages top-journeys`

To pass extra flags (such as `--live`, `--machine <name|id>`, or `--expect-sha <sha>`) through `vp.mjs drive`, append them after `--`:

```sh
node .claude/skills/verify-cairn/scripts/vp.mjs drive agent-passages top-journeys -- --live --machine <name>
```

## Direct CLI usage

```sh
node scripts/ops/agent-passage.mjs top-journeys --target local --own-stack --live --out /tmp/passage-evidence
node scripts/ops/agent-passage.mjs browser-session --target local --own-stack --page /app --out /tmp/passage-evidence
node scripts/ops/agent-passage.mjs health --target prod --expect-sha HEAD
node scripts/ops/agent-passage.mjs api --target prod GET /api/user/me
```

`--target prod` accepts only `health` and `api GET`; every other command is refused before it connects, because the owner's server is a real user's environment. On `--target prod`, the CLI uses `ssh -o BatchMode=yes tw-dev` (or local execution when `AGENT_PASSAGE_PROD_LOCAL=1` or the short hostname is `tw-dev`) and reads the owner token on the server host inside the remote request process. It never prints or persists the token; every error and report line has `Authorization`, `Bearer` and cookie values redacted. Never read `~/.cairn-server/token` directly in a lane script: `scripts/prod-token-usage-gate.mjs` fails `check` on those command shapes, and `docs/ops/production-checks.md` lists the failure modes.
