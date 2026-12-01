# Ops and GitHub lessons

- **Authenticated GitHub API only**: check names and status via `gh api` (one request per name, no HTML scraping, >=5m polling) to avoid tripping egress-IP secondary rate limits (`#1679`, `docs/agent-dispatch-prompts.md`).
- **Grep all consumers before moving paths**: check code, prompts, CI, and skills before estimating or proposing a path rename or move (`#1712`).
