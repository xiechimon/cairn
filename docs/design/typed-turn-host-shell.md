# An escalated Mac command runs at once on a turn the owner typed — plan, 2026-11-30

Owner decision, 2026-11-30, in chat, verbatim:

```
你亲手打字发起的那一轮，申请出沙箱时不再弹卡，直接跑。只有邮件、issue 这类自动唤醒的轮次才弹卡。… 删任务、删项目的确认和密码授权照旧。
```

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every step records the origin of its turn (`typed` = the owner typed the message that started it; `woken` = the turn was started by anything else), and a task inherits the origin it was created with for its own automatic turns | Changing how the Coordinator or a task is started; changing `parseChiefTrigger` | `apps/server/src/db/schema.ts`, `apps/server/src/db/schema-generation.ts`, `apps/server/src/services/builds.ts`, `apps/server/src/services/todos.ts`, `apps/server/src/services/coordinator-request.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/mcp-face.ts`, `apps/server/src/services/research-thread.ts`, `apps/server/src/services/chief.ts`, `apps/server/src/services/turn-provenance.ts`, `packages/shared/src/records/step.ts` | `apps/server/test/turn-origin.test.ts` |
| 2 | A `user_computer_shell` call with `escalate: true` on a typed turn runs that one command without the sandbox immediately, with the server-stamped grant; no approval card is parked | Changing the sandbox profile, the credential-path block, the hardline refusal list, saved-password grants, `delete_todos` / project delete confirmations | `apps/server/src/services/machine-computer.ts` | `apps/server/test/host-shell-escalation.test.ts` |
| 3 | A woken turn keeps the single-use approval card: mail, issue/webhook, schedule, IM, MCP and ownership wakes, and any parameter the model puts in the call cannot turn a woken turn into a typed one | Nothing about the card itself: same `action_proposal`, 7-day expiry, owner-only single-use decision | `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/report-turn.ts` | `apps/server/test/host-shell-escalation.test.ts` |
| 4 | The tool description tells the model both outcomes, so it does not promise a card that will not come | Any other tool description | `packages/shared/src/protocol/own-computer.ts` | `apps/server/test/host-shell-escalation.test.ts` |

## User scenario

Someone who installed Cairn today and asked its Coordinator to convert a PDF on their Mac. macOS refuses `qlmanage` inside the sandbox, so the Coordinator switches to `sips`; when no sandboxed tool can do the job it asks for the same command without the sandbox. Today every such request parks an approval card, even when the owner's own sentence started the turn — they typed "convert this PDF, use qlmanage if you have to", and still have to click Approve on the exact command they just asked for. After this change, when the owner typed the message that started the turn (the Coordinator chat composer or a reply in a task thread) the command runs at once and its output comes back in the same turn; nothing is asked. When the turn was woken by outside content — a mail event, an issue comment, a webhook, a schedule, an IM message, or an MCP client — the card stays, because the person reading that turn never said the words in it. No new accounts, keys or settings; the record lives in the local SQLite step row. When the command fails the owner sees the same output and exit code a sandboxed command gives, and the hardline refusals (`rm -rf ~`, disk erase, shutdown) still refuse with no card at all. Conflicts and dead turns are untouched.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Typed Coordinator turn escalates | The command runs without the sandbox in the same turn; no card, no pending proposal | `apps/server/test/host-shell-escalation.test.ts` | this change |
| Mail-woken turn escalates | One approval card with the exact command; nothing runs until the owner allows it | `apps/server/test/host-shell-escalation.test.ts` | this change |
| Issue/webhook-woken task: a task created on a wake turn records `woken`, so its own automatic turns ask | The card, for every automatic turn of that task | `apps/server/test/turn-origin.test.ts` | this change |
| Typed task: a task created on the owner's typed request records `typed`, so its own automatic turns run without a card | No card; the escalated command runs in that turn | `apps/server/test/turn-origin.test.ts` | this change |
| The model puts a typed-looking flag in the call arguments on a woken turn | Still the card; only the server's step row decides | `apps/server/test/host-shell-escalation.test.ts` | this change |
| Hardline command, invisible or control characters, `cwd` on another line, a command over 4000 characters | Same refusal as today, card or no card | `apps/server/test/host-shell-escalation.test.ts` | this change |
| A step recorded before this change (no origin) | Treated as woken: the card, the safer side | `apps/server/test/host-shell-escalation.test.ts` | this change |
| The Mac is offline when a typed turn escalates | Same `COMPUTER_NOT_CONNECTED` error a sandboxed call gives; nothing is retried later | `apps/server/test/host-shell-escalation.test.ts` | later: covered by the existing dispatch error path |
| A scheduled wake escalates | The card | `apps/server/test/host-shell-escalation.test.ts` | later: same `woken` path as mail, proven by the mail row |
| Coordinator not owned by the owner, or no Mac with the shell capability | Same refusal as today (`OWN_COMPUTER_NOT_OWNER` / `OWN_COMPUTER_NO_MAC`) | `apps/server/test/host-shell-escalation.test.ts` | later: existing refusals unchanged |
