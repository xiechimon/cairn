# agent-browser (Vercel) vs Ego Lite as the one agent browser: measured head-to-head, 2026-12-01

Question: was Ego Lite the right single agent browser for Cairn, compared with Vercel's `agent-browser` CLI, which Cairn used before? `docs/research/ego-lite-2026-12-01.md` compared Ego Lite only with Browser MCP, extensions and CDP. This note fills that gap.

Labels: `实测` = run or read first-hand on 2026-12-01 on the Mac mini (macOS 27.2.1 arm64, no admin, over ssh, scratch directory); `推断` = follows from `实测`; `猜测` = unverified. Versions: agent-browser 0.45.0 (release 2025-11-25, standalone `darwin-arm64` binary, Chrome for Testing 158.0.8127.88); Ego Lite 0.6.4.23 (Chromium 158, skill 2.2.1). Both are the latest at the time of the run.

## Result first: BOSS Zhipin (www.zhipin.com), read-only

Home, a job search page (`/web/geek/job?query=%E5%89%8D%E7%AB%AF&city=101020100`) and a job detail page; no login, no clicks, no captcha attempts.

| Step | Ego Lite | agent-browser (headless, fresh profile) |
|---|---|---|
| First visit of the day from this machine's IP | Home page loaded real content (tab title the BOSS Zhipin job-search home title, `实测`, read from the space list; the page text was not captured). Chromium then raised a "local network access" permission prompt. Ego stopped the script and handed the space to the user; the agent cannot resume until a person answers it. `实测` | Home: `about:blank` after 4 s. Search: landed on a "loading, please wait" interstitial with `_security_check` in the URL, no job rows. `实测` |
| Later visits (same IP, minutes later) | Home and search both redirected to `/web/passport/zp/verify.html` titled "Security verification" (text: "your IP address may show abnormal access; verify to continue"), with a click-to-verify button. No job rows. `实测` | Same verify page for home and search, also after a 12 s wait. `实测` |
| Detail page | Not reached (no search results to take a link from). | Not reached. |
| With Chrome logins imported | Not measurable: Ego's import is denied from ssh (see row 2 below), and the mini's Chrome has no BOSS cookies anyway. | Not measurable: `--profile Default` did not carry any login (row 2), and the mini's Chrome has no BOSS cookies. |

What this does and does not show. `实测`: after about three visits from one IP, BOSS answered both tools with the IP-reputation verification page, so the IP, not the browser fingerprint, ended the comparison. The order was Ego first, agent-browser second, so Ego had the only clean first hit and the result is confounded. `猜测`: on a clean residential IP the fingerprint difference in the anti-bot table (headless, `navigator.webdriver = true`, "HeadlessChrome" user agent) would matter for agent-browser and not for Ego, but this run cannot prove it. The owner's expectation that Ego passes is not contradicted, but it is not established either; it needs a clean-IP run (the owner's own machine or a mainland residential line) with both tools started in alternating order. A second Ego-specific finding: BOSS's local-network probe stops an unattended Ego run at a permission prompt that only a person can answer. Screenshots are kept off the repository (Mac mini `~/scratch/shots/`, local `/tmp/bossshots/`).

## Matrix

| # | Question | Ego Lite | agent-browser |
|---|---|---|---|
| 1 | Silent install, no GUI/admin; size; permissions; telemetry | DMG 160 MB, installed 465 MB, `ditto` into `~/Applications`, no sudo (earlier note). First launch needs `--skip-onboarding` or a GUI setup window appears; killing the app and calling the CLI again brings the setup window back and the script does not run, `实测`. Writes `~/.agents/skills/ego-browser`, a LaunchAgent, a Sentry crash reporter, an Omaha updater (earlier note). | One 20 MB self-contained binary (ad-hoc signed, no quarantine when fetched with curl), then `agent-browser install` downloads Chrome for Testing (191 MB zip, 377 MB on disk) in 8 s with no prompt, `实测`. Binary asks for no OS permission in headless mode. `strings` on the binary finds no analytics or telemetry endpoints, `推断` (no traffic capture). The standalone binary has no bundled skills (`skills get core` fails with "Skills directory not found"); they ship in the npm package, `实测`. |
| 2 | Reuse the user's Chrome logins | `ego-browser import --browser chrome --no-default` failed again with `source_user_data_access_denied` (macOS TCC, EPERM on Chrome's `Local State`); needs one person-side grant on the Mac. After a grant: not measured. `实测` (denial) | `--profile Default open myaccount.google.com` landed on the signed-out Google "about" page although the mini's Chrome holds Google session cookies (`SID`, `__Secure-1PSID` rows present in its cookie store); on a claude.ai page it got a Cloudflare "Just a moment" page. The profile is launched through Chrome for Testing, which cannot read the logged-in Chrome's encrypted cookies, `推断`. `--auto-connect` needs a Chrome started with a remote-debugging port and failed with "No running Chrome instance found"; Chrome 136+ ignores that port on the default profile, so this route is closed for a normal Chrome. `实测` |
| 3 | Two agents in parallel, isolation per thread | Two spaces ran at once and kept separate tabs. They share one profile: a value written to `localStorage` by one was read by the other (`par-a` saw `b`). Isolation is tabs and pointer, not cookies. `实测` | Two `--session` names ran at once, each its own daemon and browser; session B did not see session A's `localStorage` or cookie. Full storage isolation. `实测` |
| 4 | User's browsing undisturbed (frontmost app and cursor sampled every 0.25 s for 45 s) | Frontmost app stayed on the already-running "Google Chrome" for every sample while two Ego spaces ran; cursor did not move. `实测` | Headed mode: "Google Chrome for Testing" became frontmost for 16 of 159 samples (about 4 s) when the two windows opened. Headless: no window; focus was not sampled during the headless runs, `猜测` (no focus change). `实测` (headed) |
| 5 | Anti-bot | bot.sannysoft.com: 31 passed, 0 failed, `navigator.webdriver` false. browserscan.net/bot-detection: "Normal". nowsecure.nl (Cloudflare): real page. `实测` | Headless: sannysoft 4 failed (webdriver present, "HeadlessChrome" UA), browserscan "Robot", nowsecure page loaded. Headed: sannysoft 1 failed, browserscan "Robot" (`navigator.webdriver` still true), nowsecure page loaded. claude.ai through the profile: Cloudflare "Just a moment". `实测` |
| 6 | Latency (warm, medians of 2 rounds) | example.com: goto 81–180 ms, snapshot 8–12 ms. github.com/vercel/next.js: goto 375–1883 ms, snapshot 57–113 ms. react.dev: goto 451–1174 ms, snapshot 40 ms. Click on a link with navigation: 770 ms. Script startup is one Node process each. `实测` | example.com: open 1.7–1.9 s (includes the browser launch on the first call), snapshot 14–25 ms. next.js: open 920–940 ms, snapshot 82–85 ms. react.dev: open 930–950 ms, snapshot 24–26 ms. Click on `@e1`: 49 ms (does not wait for navigation). Cold launch of the browser: about 1.7 s. `实测` |
| 6b | Failure: browser killed | App killed: the next CLI call relaunches the app with the setup window and the script does not run (output is only "Please complete the onboarding process first"); Cairn would have to launch it itself. `实测` | Chrome killed: next command silently relaunches a fresh browser on `about:blank`; page state and refs are gone but the command succeeds, so an agent can act on a blank page. `实测` |
| 7 | Platforms, license, source, updates, vendor | macOS and Windows; Linux undecided. App: closed binary from a small vendor (Citro Labs), free download; CLI and skill repo MIT. Updater is the vendor's own (`ego-browser upgrade` failed from ssh with error 9). Vendor risk high: closed, young, undocumented switch. | macOS arm64/x64, Linux glibc/musl arm64/x64, Windows x64. Apache-2.0 Rust CLI from Vercel Labs, open source, 20 MB assets per platform, frequent releases (v0.45.0). Browser is Chrome for Testing from Google's public bucket; `agent-browser upgrade` exists. Vendor risk low. |
| 8 | Sign-in wall to the human | Documented API: `task.handOff()`, `waitForControl()`, `takeOverTaskSpace()`; the browser is a real visible app the person already knows. It also stops itself at browser permission prompts (BOSS example). Not exercised on a login wall. | `--headed` window the person can type into, plus `stream` and `dashboard`; sessions persist with `--profile <dir>` or `--restore`. There is no hand-off protocol: Cairn would build the "pause, wait for the person, resume" loop. Not exercised. |

## Fit against Cairn's owner decisions

| Decision | Ego Lite | agent-browser |
|---|---|---|
| No extensions | Yes | Yes |
| No headless shell in the product | Yes: a visible real browser | Headless by default; a headed Chrome for Testing is possible but it takes focus when it opens |
| The user's own logins | One consent (Chrome data access), unmeasured after the grant | Not delivered on macOS: profile reuse failed here and CDP attach is closed |
| Never disturb the user | Yes in this run | Headed steals focus for a few seconds; headless is fine but is the headless shell |
| All platforms equal | Windows unproven, Linux undecided | Yes, all three, same CLI |

## Recommendation

`推断` Ego Lite was the right pick for the owner's four product decisions, with two conditions. agent-browser fails the two that matter most on the Mac: the user's logins do not carry over, and the browser either looks like a bot (headless, `webdriver` true) or steals focus (headed). Ego Lite looks like a normal Chrome to all three bot pages and leaves the user's frontmost app alone. What agent-browser does better is open source, license, cross-platform parity, per-session cookie isolation and vendor risk.

Keep Ego Lite as the single browser on macOS and Windows, and make these changes to the plan:

1. Treat the Chrome-data grant as the one place a person is needed; do not promise logins until a run after the grant passes (not measured here).
2. Handle Ego's two stop states as named states, not retries: the setup window after a killed app, and a browser permission prompt (BOSS local-network access) that hands the space to the user.
3. Do not rely on cookie isolation between threads: all spaces share one profile.
4. Do not bring agent-browser back as a second path on macOS or Windows. If Linux needs a browser, agent-browser is the only candidate measured here, but it cannot reuse the user's logins there either (`猜测`: same Chrome 136+ restriction); this decision is out of scope and unmeasured.

## Not measured

- BOSS on a clean IP with both tools (the run was confounded by IP reputation); the job detail page for both; BOSS with the user's logins imported.
- Ego Chrome import after the macOS grant, and whether imported logins open signed in on any site; same for agent-browser with a profile copy and Keychain access from a real login session.
- Whether Ego shows a visible window or a Dock icon (no screenshots over ssh); focus for agent-browser in headless mode; focus during a login hand-off.
- Windows and Linux for both tools; Ego silent install on Windows.
- Telemetry by network capture for either tool; auto-update on Ego from a login session.
- Hand-off of a real sign-in wall on either tool; a heavier SPA than react.dev and next.js repository pages; repeated runs (latency is two rounds only).
- Cloudflare Turnstile with interaction; only nowsecure.nl page load was checked.

## Sources

- https://github.com/vercel-labs/agent-browser (README, `agent-browser --help`, release v0.45.0, Apache-2.0)
- https://agent-browser.dev/cdp-mode
- https://github.com/citrolabs/ego-lite (README, `ego-browser skill` guide v2.2.1)
- https://developer.chrome.com/blog/remote-debugging-port
- https://bot.sannysoft.com/ , https://www.browserscan.net/bot-detection , https://nowsecure.nl/
- `docs/research/ego-lite-2026-12-01.md`, `docs/research/stealth-browsers-2026-11-17.md`
