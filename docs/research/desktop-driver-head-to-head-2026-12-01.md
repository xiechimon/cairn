# Built-in desktop driver: agent-desktop vs cua-driver, head-to-head

Status: head-to-head measured on macOS only, 2026-12-01. Windows and Linux behavior is not measured (no reachable desktop). No product code changed.

Labels: measured = read or run in this session; inferred = follows from measured; guessed = unverified.

## 1. Corrections that change the question

| Claim | Fact |
|---|---|
| agent-desktop needs `--headed` and steals focus on macOS | measured (agent-desktop 1.4.0 README, `docs/json-output.md`): ref actions are headless by default (accessibility API, no pointer move, no focus take); `--headed` is opt-in physical input; a headless press without `--app`/`--window-id` is refused with `POLICY_DENIED` (`details.effect: focus_steal`); 1.4.0 adds a front guard that returns focus when a command opens a window. |
| Where the focus steal comes from | measured (source): Cairn's wrapper forces it. `host-screen.ts` passes `--headed` for double-click and `press`; `desktop-accessibility.ts` calls `focus-window --headed` before `type` and fallback `set-value`. Fix if agent-desktop wins: stop forcing `--headed` where headless works. |
| cua-driver is macOS-only | measured (release assets 0.70.2): darwin arm64/x64/universal, linux x64/arm64, windows x64/arm64. Not macOS-only. |

## 2. Static comparison (measured on release assets, 2026-12-01)

| Dimension | agent-desktop 1.4.0 | cua-driver 0.70.2 |
|---|---|---|
| Platforms | macOS, Windows, Linux (x64 and arm64 each), measured | macOS, Windows, Linux (x64 and arm64 each), measured |
| Archive (darwin arm64) | 2.4 MB tar.gz; two files (`agent-desktop`, `agent-desktop-macos-helper`); runs as an unquarantined download on the Mac mini (macOS 27.2.1), measured | 71 MB tar.gz (about 100 MB unpacked: 54 MB `cua-driver`, 43 MB `libcua_driver_sdk.dylib`, `CuaDriver.app`, cursor theme, Node runtime); `permissions status` on the mini answers "isn't installed in Applications (/Applications/CuaDriver.app is missing)", so it expects an app-bundle install in `/Applications`, measured |
| Checksums | per-asset sha256 digests plus `checksums.txt`, matched the downloaded files, measured | `checksums.txt` and sigstore bundle per asset; sha256 of the arm64 archive matched, measured |
| macOS permission identity | TCC is granted to the app that launches it (for Cairn: Cairn.app, already the app the owner sees) | grants attach to `CuaDriver.app`, a second app the user must find in System Settings (its own `permissions grant` guide and `permissions vnc` flow exist), measured from `--help` |
| Telemetry | none documented | on by default ("sends content-free product telemetry by default; `cua-driver telemetry disable`"), measured from `--help`; a product that ships it must disable it at install |
| Process model | one-shot CLI JSON envelope per command; Cairn already parses it | long-lived `serve` daemon plus MCP server, update and channel commands; a different integration (new adapter) | 
| Existing Cairn integration | `host-screen.ts`, `desktop-accessibility.ts`, `host-permissions.ts`, fixtures and tests | none; adapter, probe, permission guide and fixtures would all be new |

## 3. Behavioral matrix (Mac mini, macOS 27.2.1, 2026-12-01)

Setup (measured): TextEdit is the target, Calculator is the "user's app" brought to the front with `open -a Calculator` before each task. A JXA sampler records the frontmost app and the cursor position every 30 ms during each action. The oracle for results is cua-driver reading TextEdit's accessibility tree, for both drivers. Harness: `~/Pictures/cairn-review/agent-desktop-builtin/h2h.mjs`.

### cua-driver 0.70.2, background mode (measured)

| Task | Result | Latency | Focus stolen | Cursor moved |
|---|---|---|---|---|
| Type "hello 12345" into the TextEdit body (`type_text`, element token) | text arrived; nothing leaked into Calculator | 460-483 ms | no | 0 px |
| Menu action `Format > Make Plain Text` (`invoke_menu`) | applied (menu then offered Make Rich Text) | 56-83 ms | no | 0 px |
| Read the window (`get_window_state`, tree only) | typed text present, 3.6-3.7 KB | 91-101 ms | no | 0 px |
| Key chord `cmd+a` then `delete` (`hotkey`, `press_key`) | sent, reported "unverifiable"; select-all did not apply, `delete` removed only the last character | 1.7 s for two calls | no | 0 px |
| Double-click a word (`double_click` by element token) | sent, reported "unverifiable"; no selection happened | about 0.5-1.1 s | no | 0 px |
| Double-click by pixel `x,y` | refused: `screenshot_context_missing`; capture is skipped with `direct_capture_consent_required` (macOS has not asked whether CuaDriver.app may capture the screen directly) | n/a | n/a | n/a |
| Type into a WebKit text field (Safari page with an `<input>`) | not reachable: the page input is absent from the AX tree in background mode | n/a | n/a | n/a |

Reading: background type, menu and read are clean and fast. Chords do not trigger menu key equivalents in a background window (inferred). Pixel actions need a second macOS consent beyond Accessibility and Screen Recording. Electron was not run (it would need the owner's Cairn.app window).

### agent-desktop 1.4.0, run through Cairn.app (measured, same harness, sampler and oracle)

Route: `open -g -a /Applications/Cairn.app --env ELECTRON_RUN_AS_NODE=1 --args runh.js ...`; the owner switched on the Cairn row (Device Control and Data Access), `agent-desktop status` then reported accessibility `granted`. Screen Recording stays denied (screenshots not needed here). "headless" is the default; "headed" appends `--headed`.

| Task | headless (default) | headed (`--headed`) |
|---|---|---|
| Type "hello 12345" into the TextEdit body (`type` by ref) | text arrived, nothing leaked into Calculator; 97 ms, no focus steal, 0 px. The very first run of the day showed TextEdit frontmost once (372 ms); not reproduced on the rerun (guessed: first-run activation of a fresh document) | focus stolen (TextEdit frontmost), text did not arrive in this run |
| Menu `Format > Make Plain Text` (`find --surface menubar` then `click`) | applied (menu then offers Make Rich Text); 51 ms, no focus steal, 0 px. Resolving the menu ref is a separate `find` that took up to 5 s when the menu had just changed | not rerun |
| Read the window (`snapshot`) | typed text present, 4.7 KB; 184 ms, no steal | n/a |
| Key chord `cmd+a` then `delete` | `cmd+a` refused with `ACTION_FAILED` / `background_chord` ("the target application is not frontmost... no key was sent", `delivery: not_delivered`); `delete` then removed only the last character | applied, success; 721 ms, focus stolen |
| Double-click a word | refused with `POLICY_DENIED` (physical fallback denied), nothing sent | sent, focus stolen, cursor moved 725 px; my oracle did not confirm the selection (text read back as "Hello" after delete), so not counted as success |
| Type into a WebKit field (Safari `<input>`) | the field is present in the AX tree (`find --role textfield` matched), `type` refused with `ACTION_FAILED` "Post-action state does not match"; 438 ms, no steal | `type` reported ok (`application_commit: not_verified`), Safari came to the front; read-back not possible (Safari Apple Events JS is off) |

Not measured: Electron targets, "act while the user is typing in another app" (the sampler only proves no focus change and no cursor movement; the keystrokes in Calculator were not injected), Windows, Linux. Evidence: `~/Pictures/cairn-review/agent-desktop-builtin/` (`results-ad-full.json`, `results-adh-full.json`, `results-cua-last-run.json`, harness).

## 4. Matrix and recommendation

| Task | cua-driver 0.70.2 | agent-desktop 1.4.0 headless | agent-desktop 1.4.0 headed |
|---|---|---|---|
| Native type | works, 460 ms, no steal | works, 97 ms, no steal | steals focus |
| Menu action | works, 56-83 ms, no steal | works, 51 ms, no steal | not needed |
| Read | works, 91 ms | works, 184 ms | n/a |
| Key chord | sent but did not apply, reported "unverifiable" | refused loudly, nothing sent | works, steals focus |
| Double-click | sent but did not apply, "unverifiable" | refused loudly | sent, steals focus, moves cursor |
| WebKit input | not in the AX tree | in the tree, type refused loudly | sent, steals focus |
| Archive / install | 71 MB, second app to grant, daemon, telemetry on | 2.4 MB, grant attaches to Cairn.app, one-shot CLI, no telemetry | same |
| Cairn integration | none (new adapter, probe, guide) | exists | exists |

Reading (inferred from the table): neither driver does real physical input in the background. cua reports "sent" for chords and double-clicks that did not apply, so a caller cannot tell a no-op from success; agent-desktop headless refuses with a typed error and the instruction to escalate, and headed works at the price of taking the focus. On the tasks both can do in the background (type, menu, read) the two are equal on focus and cursor and agent-desktop is faster for type.

Recommendation: ship agent-desktop 1.4.0 as the single built-in driver, pinned and checksum-verified from its six release archives, and delete cua-driver from consideration. In our wrapper, stop forcing `--headed` for `type` and fallback `set-value` (headless works); keep `--headed` only as an explicit escalation for double-click, hover, drag and key chords, applied after the headless refusal and surfaced to the user as a focus-taking step. Recorded gap: no driver delivers physical input without taking focus; that is not solvable by adding a second driver.
