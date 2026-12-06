# Tasks panel and task thread

The right-hand Tasks panel (the `任务` button), the task thread panel it opens, and the task detail page. Reference shots: t3code and Amp and the Claude Duet frames in Claude.ai and Claude Duet.

## Rules

Scope: `apps/web/src/board/tasks-` `apps/web/src/board/task-` `apps/web/src/board/thread-` `apps/web/src/board/use-thread-` `apps/web/src/board/use-tasks-view` `apps/web/src/board/use-mark-done` `apps/web/src/board/use-mark-thread-read` `apps/web/src/board/engine-run` `apps/web/src/board/live-engine-run` `apps/web/src/board/work-panel` `apps/web/src/components/thread/` `apps/web/src/detail/` `apps/web/src/schedules/` `apps/web/e2e/detail-` `apps/web/e2e/schedules-` `apps/web/e2e/thread-` `apps/web/e2e/transcript-` `apps/web/e2e/spec-` `apps/web/e2e/escape-` `apps/web/test/tasks-` `apps/web/test/task-` `apps/web/test/thread-` `apps/web/test/transcript-` `apps/web/test/work-trace` `apps/web/test/can-mark-done`

| Id | Rule | Check |
|---|---|---|
| C10 | A row that stands for work shows state and age, grouped by what needs the user; per-surface details live in the surface files. | H |

## Tasks panel

- TaskRow (thread/task-row.tsx): single quiet line grouped by owner attention; shows status glyph, title, "word · what -> where · age" in ink-3, and a single tree-elbow line beneath for PRs (#n - state / N 个已合并, tokens --pr-open, --pr-pending, --pr-failed, --pr-merged). Selecting rows reveals bottom bulk bar 已选 N 个 · 完成 · ×.
- Tabs & schedules: plain ink labels 进行中, 接下来, 定时, 已完成 without counts (/app?pane=tasks&tab=scheduled); scheduled row menu offers 打开任务, 立即运行, 暂停定时, 编辑, 删除…, plus 新建定时.
- Inline add (board/tasks-add-input.tsx): + toggles inline --radius-tile composer (添加任务…, 添加并开始 / 添加到待开始 / 先放待开始, tasks-add-defer), posting to POST /api/projects/:id/todos.

## Task thread panel

- Shell & Head (board/side-chat.tsx): 68px single-row head with 36px back chevron, 24px project tile, title, taskStatusInk summary (· n 条更新, 准备开工, 运行中), and … menu (完成, 重命名, 计划, 决定与更新, 移到项目, 路由覆盖, 运行记录).
- Docking (>1100px): opens docked beside conversation instead of replacing Tasks panel (SidePanel docked, collapse via ChevronsRight / 收起, dockedThreadLayout).
- Body & WorkTrace: reuses Coordinator bubble & markdown system (来源 Coordinator 编排会话, 在主对话中查看, ThreadUpdatesBlock, C14, 13:26 · 运行在 studioMac 上). Tool steps fold into WorkTrace; while running (>= 5s), TaskLiveRow shows monochrome typing-dot + timer (or queue-blocked NoticeLine). Background subagents summarize in agent-todo rows (后台 <description>).
- Code changes & Composer: diffs stay behind 更多操作… -> 看代码改动 (TraceCard, 改动 n 个文件 +n -n, 全部展开, never auto-appended under every reply). Bottom composer (detail/composer.tsx, chief/composer-surface.tsx) offers model picker (PUT /api/todos/:id/model) and context actions (board/thread-actions.tsx: 批准计划, 查看计划, 开始, 重试, or archived bar 这个任务已归档。取消归档后才能发消息。).

## Task detail & Engine run

- Detail header: 44px Amp-style single line (back, project tile + name + #seq in ink-3, 15px/600 title). Split right pane (RightPane, DocPane, PaneTitle, PaneViewButtons, PaneSections) uses flat --background separated by a left --border hairline.
- Engine run (board/engine-run-view.tsx, board/engine-run.ts, docs/architecture/runtimes.md): live engine transcript view (之前的 n 步, 允许这一次 / 拒绝, 原始输出, 接管 / 交还, metadata 引擎, 时长, 花费) using text-code and DialogShell.
