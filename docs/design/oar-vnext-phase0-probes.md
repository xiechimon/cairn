# OAR vNext Phase 0: Node 24 Engine Baseline and 4-Runtime Capability Probes — plan, 2026-12-06

Phase 0 of `docs/design/oar-vnext-architecture-and-plan.md`. Aligns workspace Node engine constraints to `>=24.0.0`, pins `@botiverse/oar@0.145.0` inside `apps/daemon`, and verifies real capability matrices (including `mcp-bridge` and `dispose -> resume` sequence resets) across `claude`, `devin`, `pi` (`subprocess`), and `antigravity` before Phase 1 production cutover.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Bump workspace `engines.node` to `>=24.0.0` across root, apps, and shared packages; pin `@botiverse/oar@0.145.0` in `apps/daemon` (`@botiverse/oar/runtimes/*` selective imports + `@botiverse/oar/mcp`) while keeping `apps/server` on `@earendil-works/pi-durable` `1.5.0`. | Rewriting `apps/server` Coordinator or deleting `hc-*` / `step-*` code. | `package.json`, `packages/shared/package.json`, `apps/daemon/package.json`, `apps/server/package.json`, `apps/web/package.json`, `apps/desktop/package.json` | `apps/daemon/test/oar-runtime-baseline.test.ts` |
| 2 | Add a real-CLI OAR probe harness and capability snapshot helper covering `installation()`, `listModels()`, `installedSessionCapabilities()`, `authStatus()`, `accountUsage()`, `prompt()`, `steer()`, `queue()`, `withdraw()`, `abort()`, `compact()`, `dispose -> resume` `seq` reset behavior, `appendSystemPrompt` degradation, and credential-free `stdio` `mcp-bridge` invocation (with `antigravity` `toolSummary` stripping) across `claude`, `devin`, `pi`, and `antigravity`. | Wiring OAR sessions into production `machine-loop.ts`, UI components, or SQLite schema migrations. | `apps/daemon/src/oar/capabilities-probe.ts`, `apps/daemon/src/oar/mcp-bridge.ts`, `scripts/ops/oar-probe.mjs` | `apps/daemon/test/oar-capabilities-probe.test.ts` |

## User scenario

An engineer preparing `tw-dev`, `Mac mini`, and `MacBook` for the OAR cutover runs the Phase 0 probe command before touching Runner dispatch. On a host running Node 22 or missing `@botiverse/oar` `0.145.0`, the baseline check fails immediately with an actionable version error; on Node 24+, the probe verifies installed CLI versions, reports exact capability flags per runtime (showing where `devin` lacks `appendSystemPrompt`/`accountUsage` or refuses `mcpServerCredentials`), exercises a live `mcp-bridge` tool call on `antigravity`/`devin`, and confirms `resume` restarts OAR `seq` at `0` so Phase 1 can map `(runEpoch, oarSeq)` safely.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Node runtime below `24.0.0` or workspace dependency mismatch | Baseline check fails explicitly citing `@botiverse/oar` `>=24.0.0` floor before spawn | `apps/daemon/test/oar-runtime-baseline.test.ts` | this change |
| CLI binary missing or below OAR `minVersion` (e.g., older `agy` CLI) | Capability probe reports typed `unsupported` / `not_found` status and exact install/version diagnostic without crashing other runtimes | `apps/daemon/test/oar-capabilities-probe.test.ts` | this change |
| Runtime refuses `mcpServerCredentials` (`devin`, `antigravity`) when attaching Cairn loopback HTTP MCP | Probe attaches credential-free `stdio` `mcp-bridge` with secret URL/bearer env vars and completes a round-trip tool call | `apps/daemon/test/oar-capabilities-probe.test.ts` | this change |
| `antigravity` adds extra `toolSummary` field to MCP tool input | Host tool adapter strips undeclared `toolSummary` before strict schema validation | `apps/daemon/test/oar-capabilities-probe.test.ts` | this change |
| `devin` refuses `appendSystemPrompt` at session open | Probe falls back to `<agent>` prefix on the first user prompt without throwing `UnsupportedOptionError` | `apps/daemon/test/oar-capabilities-probe.test.ts` | this change |
| `SessionOptions.resume` after `session.dispose()` restarts OAR `seq` from `0` | Probe records `(runEpoch, oarSeq)` across dispose/resume so downstream stream stores never deduplicate post-resume frames | `apps/daemon/test/oar-capabilities-probe.test.ts` | this change |
| Production Runner cutover, host-monotonic JSONL persistence, and `hc` retirement | Deferred to Phase 1 and Phase 2 slices after Phase 0 baseline passes | `apps/daemon/test/oar-session-lifecycle.test.ts` | later: oar-vnext-phase1-runner-and-stream |

## Real-model verification

Run `node scripts/ops/oar-probe.mjs --runtimes claude,devin,pi,antigravity` against real installed CLIs and real provider logins on `tw-dev` (Linux) and `Mac mini` (macOS) using Node 24+, executing a real prompt, `mcp-bridge` host tool call, `abort`, and `dispose -> resume` round-trip on each runtime without synthetic test harnesses or loopbacked fake providers. Record the printed capability matrix report and `Real-Model-Verify: <provider>/<model> | <evidence>` trailer on the commit.
