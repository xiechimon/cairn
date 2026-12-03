# Tool images reach the chat — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every image a Coordinator tool call returns (user_computer_browser, screen tools, browser_snapshot, read) carries an `[image img-…]` id in its result, and `attach_file {"image": id}` publishes that stored image into the reply on the server, with no machine round trip | Worker steps (they keep the worktree `attach_file`); showing tool images automatically without the Coordinator choosing to. `attach_file` is offered whenever any image-returning tool is (agent browser, desktop, workspace, the user's computer or Chrome), not only when the user's own computer is connected | `apps/server/src/services/tool-images.ts`, `apps/server/src/services/machine-computer.ts`, `packages/shared/src/protocol/own-computer.ts` | `apps/server/test/own-browser.test.ts` |
| 2 | The agent browser can take a screenshot: `browser_snapshot {"screenshot": true}` returns the visible page (or the selector element) as a JPEG | Full-page captures; screenshots from `browser_act` | `apps/daemon/src/computer/agent-browser.ts`, `apps/daemon/src/computer/dispatch.ts`, `packages/shared/src/protocol/computer-tools.ts` | `apps/daemon/test/agent-browser-driver.test.ts` |
| 3 | The workspace `read` tool returns an image file as an image instead of `[image omitted]`, so a picture made with `bash` on the workspace machine reaches the chat through row 1 | Non-image binaries made on the workspace machine | `apps/daemon/src/backend/coordinator-workspace-tools.ts`, `apps/daemon/src/computer/dispatch.ts`, `packages/shared/src/protocol/coordinator-workspace.ts` | `apps/daemon/test/computer-coordinator-workspace.test.ts` |

## User scenario

A user who installed Cairn today asks the Coordinator to show them a screenshot of a page in their own Chrome. Before: the Coordinator saw the screenshot, the user saw nothing, and getting it into the chat took a shell export on the Mac plus `attach_file` by path; a picture made on a Linux workspace machine had to be copied to the Mac by hand first. After: the screenshot result carries an image id, the Coordinator calls `attach_file` with it once, and the image shows inline in the reply. Nothing new to set up; the image is stored in the team attachment store like any other reply attachment. When the id is wrong or belongs to another conversation, the Coordinator gets "no image … in this conversation" and nothing is attached.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Screenshot of the user's Chrome, then `attach_file {image}` | Inline image in the reply; no call is sent to any machine | `apps/server/test/own-browser.test.ts` | this change |
| Image id from another conversation | Tool says no such image; no attachment row | `apps/server/test/own-browser.test.ts` | this change |
| Team with only a Linux computer and no machine marked as the user's own computer | The screenshot still gets an image id and attach_file shows it; only the path form needs the user's own computer | `apps/server/test/machine-computer-forward.test.ts` | this change |
| Mail or report turn | Results carry no image id, because attach_file is refused there | `apps/server/test/coordinator-inline-files.test.ts` | this change |
| `browser_snapshot` with `screenshot` | Page text plus one JPEG image | `apps/daemon/test/agent-browser-driver.test.ts` | this change |
| `read` of a PNG outside the working folder (for example `/tmp/shot.png`) | One image block, no "omitted" note | `apps/daemon/test/computer-coordinator-workspace.test.ts` | this change |
| Image over the inline cap or a GIF | No image; the result tells the Coordinator to shrink or convert it with bash and read again | `apps/daemon/test/computer-coordinator-workspace.test.ts` | this change |
| The same attach_file call replayed | One attachment, the reply shows the image once | `apps/server/test/own-browser.test.ts` | this change |

## Real-model verification

Run on 2026-12-03 against `opencode-go/iceman-contributor-free` through the real Coordinator runtime on a verify-cairn live stack with a real Mac runner. The owner typed (in Chinese) "open https://example.com with your own agent browser, not my Chrome, and send me a screenshot". The model called `browser_navigate`, then `browser_snapshot {"screenshot": true}` (one JPEG returned with its `img-…` id), then `attach_file {"image": "img-35e8e37c2eb2-1"}`; the reply showed the example.com screenshot inline (attachment row `image/jpeg`, 49000 bytes) with no shell export and no machine round trip for the attach. The owner's own Chrome path (`user_computer_browser`) was not driven live, because it pairs with the owner's real Chrome extension; it is covered by `apps/server/test/own-browser.test.ts`.
