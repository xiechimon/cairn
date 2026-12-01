# Built-in agent browser (Vercel agent-browser) — plan, 2026-12-01

## Boundaries

Owner decision 2026-12-01 (ian, relayed by the coordinator): Ego Lite stays out of the product; the single agent browser is Vercel's agent-browser, built in the same way as the agent-desktop lane's managed install: a pinned version, a checksum-verified install made by the runner itself, no environment variable, no user setting. Research: [`docs/research/agent-browser-vs-ego-lite-2026-12-01.md`](../research/agent-browser-vs-ego-lite-2026-12-01.md). Scope: macOS (arm64, x64), Linux x64 and Windows x64, the platforms where both the agent-browser binary and a Chrome for Testing build are published. Linux arm64 and Windows arm64 have no Chrome for Testing build and report no browser. The lane `agent-desktop-builtin` owns the desktop-control tool; this plan reuses its install primitives (`createManagedRuntime` and the helpers exported from `runtime-channels.ts`) and adds no second install mechanism.

Order 1 to 4. All rows are daemon, server and shared protocol; there is no UI. Rows are Tier 1.

| # | In scope | Out of scope | Files | Red test | Status |
|---|---|---|---|---|---|
| 1 | Managed install: the runner downloads the pinned agent-browser 0.41.2 binary and Chrome for Testing 158.0.8127.88 for its platform into `tools/agent-browser` and `tools/chrome-for-testing`, checks each download against a pinned SHA-256, and validates the binaries by running them. No update checks, no env-var gate, no setting. A platform without a pinned build installs nothing. | Updating the pins (a code change). | `apps/daemon/src/backend/agent-browser-managed.ts` | `apps/daemon/test/agent-browser-managed.test.ts` | this change |
| 2 | One driver: `browser_navigate`, `browser_snapshot` and `browser_act` run `agent-browser --session <thread> --profile <thread profile> --json ...`; one session and one profile per Cairn thread; headless; the Cairn page, password and one-time-code refusals and login detection of the earlier driver are kept. `browser_navigate` with `handoff: "signin"` closes the session and reopens it with `--headed` so the person signs in; the next navigate without it closes and reopens headless on the same profile. Sessions are closed at runner shutdown. | Desktop control (agent-desktop). | `apps/daemon/src/computer/agent-browser.ts`, `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| 3 | Capability and routing: the runner reports `agentBrowser` only when both installs are present; the protocol literal, capability record, server routing, stored browser driver, diagnostics and the eval key are all named `agentBrowser` (owner-approved eval rename, no alias). The Coordinator tool descriptions tell it to open pages itself and to hand sign-in walls to the owner with `handoff`, never with `request_takeover`. | Any screen, setting or toggle for the browser. | `packages/shared/src/protocol/computer.ts`, `packages/shared/src/protocol/computer-tools.ts`, `packages/shared/src/records/machine-capabilities.ts`, `apps/server/src/services/coordinator-browser.ts`, `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/coordinator-tool-defs.ts` | `apps/server/test/machine-computer-agent-browser-routing.test.ts`, `apps/server/test/coordinator-computer-tool-offers.test.ts` | this change |
| 4 | Sweep: the Browser MCP owner-Chrome path, the Ego Lite runtime, driver, health and import modules, and their docs are deleted; `docs/configuration.md` describes the built-in browser; the retired-terms gate keeps `CAIRN_AGENT_BROWSER`, `ownerChrome` and Browser MCP. | Any behaviour beyond retiring the old paths and the docs that describe them. | `docs/configuration.md`, `scripts/doc-retired-terms/` | `scripts/doc-retired-terms-gate.test.mjs` | this change |

## User scenario

Someone installed Cairn today and added their computer. They have never heard of agent-browser and are never shown it. In the background the runner downloads a small browser driver and a Chrome for Testing build (about 200 MB, once) into Cairn's own tools folder: no admin password, no account, no payment, no key and no Cairn screen. When a task needs a web page the Coordinator opens it itself in a headless browser that is separate from the person's own Chrome, so their Chrome is never touched, never in front and never driven. Each Cairn thread has its own session with its own cookies and storage; threads do not share sign-ins. The browser starts with no sign-ins. When a site needs a password, a captcha or a code the Coordinator reopens that thread's session in a visible window on that computer (`handoff: "signin"`), tells the person, and waits; the person signs in, says so in chat, and the Coordinator continues headless on the same profile. The profiles live under the runner's home (`browser-profiles/<thread>`) and stay on that computer.

What they must know: nothing. What they must have: a supported computer with internet access to GitHub releases and Google's Chrome for Testing storage. The only moment a person is needed is a sign-in wall, and it asks them for their own sign-in in a window they can see.

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| First browser step on a computer with no install | One line that the browser is being set up | The runner installs both pins at start; a step before it finishes answers "not ready" and is not run | about 200 MB once; one to two minutes on a fast line |
| A task needs a web page | Nothing; the Coordinator opens it and answers from it | `browser_navigate`, then `browser_snapshot` and `browser_act` in the thread's headless session | a few seconds per step |
| Two threads browse at once | Nothing | Two sessions, two profiles; cookies and storage are not shared | none |
| Sign-in wall, captcha or code | The Coordinator tells them a window opened on that computer | `handoff: "signin"` reopens the same profile with `--headed`; the next navigate without it returns to headless | the person's own sign-in |
| The page is Cairn itself | The step is refused | Refused before anything opens | none |
| The agent targets a password field | The step is refused with the hand-off path | Nothing is typed | none |
| Download fails or checksum differs | "Agent browser not ready" | Nothing is installed; the next runner start tries again | none |
| Linux arm64 or Windows arm64 runner | No browser offered | Reports no `agentBrowser` | none |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A download does not match the pinned checksum | The browser is reported as not ready and nothing is installed | `apps/daemon/test/agent-browser-managed.test.ts` | this change |
| A platform has no pinned build | The computer reports no browser and none is offered | `apps/daemon/test/agent-browser-managed.test.ts` | this change |
| Two threads open the same site | Separate sessions and separate profiles, so no shared sign-ins | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| The person must sign in | A visible window, then headless again on the same profile | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| A thread navigates to the Cairn app itself | The step is refused before anything opens | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| A password or one-time-code field is targeted | The step is refused and points at the sign-in hand-off | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| The browser binary cannot start | "Agent browser not ready", delivery `not_delivered` | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| A ref is stale | The model is told to take a fresh snapshot | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| The Coordinator needs a web page | It opens the page itself instead of asking the owner to paste it | `apps/server/test/coordinator-computer-tool-offers.test.ts` | this change |
| Old server, new runner, or the reverse | A runner without `agentBrowser` is never offered browser steps; a stored driver value from an earlier build is not recognised, so that thread picks a computer again | `apps/server/test/machine-computer-agent-browser-routing.test.ts` | this change |

## Open decisions for the owner

None. Windows is installed by the same table but has no real-run evidence yet; that stays listed as not covered.
