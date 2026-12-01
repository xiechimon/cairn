# Your Mac can be an enrolled Mac, not only the server's own host — plan, 2026-11-30

Owner decision 2026-11-30 in chat, the second time he was asked whether to relax the rule: he chose **B**, after the earlier round had already fixed that turns the owner typed skip the out-of-sandbox card. Verbatim:

```
B
```

and, of the option he picked:

```
B 改代码放宽：让远端接入的 Mac 也能当「你的 Mac」。以后你在外面用 mini 上的 Cairn 也能让你笔记本跑命令。
```

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A machine can serve `user_computer_shell` / `user_computer_observe` / `user_computer_act` / `attach_file` when it is not retired, was enrolled by a person rather than an API key, and reports the capability — whatever its `kind`; the server's own host is no longer the only candidate | Pairing, enrollment, token rotation, retirement, capability reporting | `apps/server/src/services/own-computer.ts` | `apps/server/test/own-computer-enrolled.test.ts` |
| 2 | With several candidates the server picks one deterministically: the connected candidate seen most recently, whatever its kind (owner decision 2026-12-01: all machines are treated alike) | A per-thread or per-user "which Mac" setting; naming the machine in replies | `apps/server/src/services/own-computer.ts` | `apps/server/test/own-computer-enrolled.test.ts` |
| 3 | The approval-card dispatch re-check accepts the same machines, so a card raised on an enrolled Mac still executes when the owner allows it | The card's shape, TTL, single-use rule, owner-only decision | `apps/server/src/services/host-shell-escalation.ts` | `apps/server/test/host-shell-escalation.test.ts` |
| 4 | The documents that say "local machine only" now state the rule above | Anything about tasks, merge, browser or desktop tools | `docs/design/own-mac-computer.md`, `docs/design/sandbox-escalation.md`, `docs/design/coordinator-inline-files.md` | `apps/server/test/own-computer-enrolled.test.ts` |

## User scenario

Someone who runs Cairn on a computer that stays at home — a Mac mini in local mode, or a server they reach from their laptop — asks the Coordinator to do a job on "their Mac": convert a PDF, open a file in an app, save a screenshot. Until now only the machine running the server counted, so with Cairn on a mini the Coordinator had no Mac at all and every such request ended in "no Mac is connected", even though the owner's laptop was enrolled as a runner and reports the capability. After this change the Coordinator uses any Mac the owner enrolled in that team and that reports the capability; the one seen most recently wins. Nothing new to configure, no accounts or keys asked; the card that asks the owner before a command leaves the sandbox still names the Mac it would run on. When no such machine is connected the reply is the same "no Mac ... nothing ran" as before, and a machine enrolled by an API key (rather than by the owner in the app) is still not a candidate.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Only a remote, owner-enrolled Mac reports the capability (the mini plus a laptop runner) | The Coordinator uses that Mac; shell, observe/act and file staging all target it | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| The server's own host and a remote Mac both qualify | The one seen most recently is used; the host has no standing over the other | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| Two remote Macs qualify and are connected | The one seen most recently is used | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| The qualifying machine is offline or its hub stream is gone | "No Mac with the Cairn app is connected"; nothing runs | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| The machine was enrolled by an API key, or is retired | Treated as not a candidate | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| The machine reports `ownComputer` but not `ownComputerShell` | Observe/act may use it; a shell call still refuses with "no Mac" | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| A typed turn escalates on an enrolled remote Mac | The command runs without the card, exactly as on the server's own host | `apps/server/test/host-shell-escalation.test.ts` | this change |
| A woken turn escalates on an enrolled remote Mac, then the owner allows the card | The card executes on that Mac; if the Mac was retired or lost the capability in between, the card reports it instead of running | `apps/server/test/host-shell-escalation.test.ts` | this change |
| Mac goes offline between the offer and the call | Same `COMPUTER_NOT_CONNECTED` error every own-Mac call gives | `apps/server/test/host-shell-escalation.test.ts` | later: existing dispatch error path |
| The owner later adds a second Mac | The next call picks by the rule above; no setting to change | `apps/server/test/own-computer-enrolled.test.ts` | this change |
