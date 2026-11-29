# Production checks without the owner token

A verification lane that needs the deployed Mac mini's API or page opens it through `scripts/ops/agent-passage.mjs`. The owner token stays on the mini: the CLI reads it inside the remote request process, and nothing in the transcript, the report or a thrown error carries the token or a session cookie.

```sh
node scripts/ops/agent-passage.mjs api --target prod GET /api/user/me
node scripts/ops/agent-passage.mjs api --target prod POST /api/projects --json '{"name":"probe","repoKind":"hosted"}'
node scripts/ops/agent-passage.mjs browser-session --target prod --page /app --out ~/Pictures/cairn-review/<topic>
```

## What each command does

| Command | What the agent gets | What stays on the mini |
|---|---|---|
| `api --target prod <METHOD> <path> [--json <body>]` | `{status, data}` as redacted JSON; exit 1 on HTTP 4xx/5xx | The owner token, read per request and sent as `Authorization` to `127.0.0.1:8787` |
| `browser-session --target prod [--page /app] [--out <dir>]` | `PASS/FAIL` checks, the page URL and title, `<dir>/browser-session.png`, `<dir>/result.json` | The token and the `cairn_auth` cookie: created with `POST /api/auth/session`, injected into headless Chromium, revoked with `DELETE /api/auth/session` before the command returns |

`browser-session` refuses to open a page unless `GET /api/auth/session` returns 204 with the issued cookie. That check is the difference between an authenticated page and a device-pairing popup on the owner's screen.

Both commands run headless Chromium and Node on the mini through `ssh -o BatchMode=yes macmini` (or locally when `AGENT_PASSAGE_PROD_LOCAL=1` or the hostname is `macmini`), using `~/cairn-runner/apps/web` for the Playwright package. `AGENT_PASSAGE_SSH_HOST`, `AGENT_PASSAGE_PROD_PORT`, `AGENT_PASSAGE_PROD_APP_DIR` and `AGENT_PASSAGE_PROD_TOKEN_FILE` override the defaults. When the lane itself already runs on the mini but has an isolated home directory, set `AGENT_PASSAGE_PROD_LOCAL=1` and point `HOME` at the mini account's real home so the supported reader can reach the owner token without copying it.

## Never read the token file

Never read or print `~/.cairn-server/token`: do not run `cat`, `sed`, `awk`, `grep`, `head`, `tail`, `cut`, `scp`, `cp`, `rsync` or `readFileSync` against it, and do not paste a `Bearer` value or a `cairn_auth` cookie into a script, a log or a report. `scripts/prod-token-usage-gate.mjs` runs in `check` and fails on those command shapes in `scripts/`, `docs/`, `.claude/skills/`, `AGENTS.md` and `README.md`; the only supported reader is `scripts/ops/agent-passage.mjs` itself.

## Failures the agent sees

| Situation | Output | What to do |
|---|---|---|
| Token file missing or empty on the mini | `owner token file is missing or empty on the server host` | Check `~/.cairn-server/token` on the mini as the owner; do not copy it |
| `POST /api/auth/session` not 204 | `POST /api/auth/session returned 403` (or another status) | Stop; the page would raise a pairing popup |
| Cookie check not 204 | `GET /api/auth/session with the issued cookie returned <status>` | Stop; report the server state |
| Token gate still visible | `FAIL no-auth-gate token gate visible` | Treat the session as broken and report it |
| Remote command fails | Redacted stderr; `Authorization`, `Cookie` and `Bearer` values are masked | Fix the remote condition; do not re-run with the token in the command |
| Page itself returns 4xx/5xx | `FAIL page-load status=<n>` | Report the API problem, not the credential |

Evidence directories are ordinary directories: `--out` refuses only `docs/verify/`. Keep screenshots in the gitignored evidence directory or under `~/Pictures/cairn-review/`, never in the repository.

## Related

- Agent-passage health and journey checks: `.claude/skills/verify-cairn/features/agent-passages.md`.
- Production verification as part of landing: `AGENTS.md` Ship step 9.
- Local isolated stacks and Playwright probes: `.claude/skills/verify-cairn/SKILL.md`.
