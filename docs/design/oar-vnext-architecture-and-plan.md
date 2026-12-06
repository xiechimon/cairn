# Cairn vNext 架构设计与分阶段 Task DAG 实施计划

> **状态**：架构对齐定稿（可直接作为开发与 Subagent 派发依据）
> **最后更新**：2026-12-06
> **核心目标**：打造一款「工作日 8 小时 live in」的 24/7 个人通用 Agent 桌面环境（ADE）——以单控制面 + 星型无头 Runner + OAR 无损 Record Stream 为底座，彻底消灭 `hc` PTY 双轨状态机与异构 UI，在保留 Cairn 个人助理护城河（记忆、主动性/克制、定时、IM/邮件、`cua-driver`）的同时，将代码执行与多 Harness 体验拉齐并超越 Paseo / T3 Code / Eta。

---

## 1. 架构总览与三层拓扑（星型 Hub-and-Spoke）

整套系统收敛为清晰的三层架构，全网仅存在**唯一一份控制面状态**：

| 层级 | 部署位置 | 可选性 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **L1 表现层（Clients）** | 浏览器 / PWA / Tauri 2 薄壳 / IM / 邮件 | Web 必选；Tauri 2 桌面壳可选 | 纯渲染与交互，共用同一套前端与同一套 Wire Client（WS + HTTP）。不内嵌 `cairn-server`，常驻内存控制在 30–60 MB。 |
| **L2 控制面（`cairn-server`）** | `tw-dev`（24/7 常驻中心机） | 必选（唯一中心） | `pi-durable` 主管大脑、长期记忆、主动性/克制、定时任务、审批流、Task DAG 编排、HTTP MCP 管理、内嵌 `CLIProxyAPI`（可选订阅代理）、SQLite 元数据 + JSONL Record Stream 持久化。 |
| **L3 执行面（`cairn-runner`）** | `tw-dev` 本机 + Mac mini + MacBook | 按机器部署（headless 常驻） | 极薄无头守护进程，反向外连 `cairn-server`（零入站端口）。内嵌 `@botiverse/oar`（驱动 `claude` / `devin` / `pi` / `agy` 等）+ 通用 ACP 兜底 + `cua-driver` / 浏览器 / 独立 git worktree + 自更新。 |

### 1.1 单目录可移植性与中心机迁移

参考 Eta 的单目录自包含原则，控制面全部持久化状态严格收拢在 `~/.cairn/`：
- `~/.cairn/cairn.sqlite`：低频结构化业务元数据（团队、项目、任务/DAG、记忆、定时、审批、Runner 注册表、会话索引、Token 与配额汇总）。
- `~/.cairn/streams/<sessionId>.jsonl`：OAR 原生 append-only lossless record stream（按单调 `seq` 顺序追加，0 SQLite 写锁竞争，支持任意 `afterSeq` / `cursor` 续读与离线回放）。
- `~/.cairn/deliverables/`：交付物与版本资产（HTML/React、PPTX、PDF、图片）。
- `~/.cairn/secrets/`：加密凭证（`0600` 权限，含 MCP OAuth、CLIProxyAPI 凭据）。

**迁移方式**：不做复杂的在线热迁移/主备脑裂方案。需要切换中心机（或从本机模式迁到云端常驻模式）时，仅需停旧服务 -> `rsync` 整个 `~/.cairn/`（或恢复现有 `backup-service` 备份）-> 新机启动 -> 客户端与 Runner 更新 `serverUrl` 重连即可。

---

## 2. 执行模型与订阅策略

### 2.1 主管（Coordinator）与 Worker 的清晰边界

- **主管大脑（`pi-durable` 自研循环，跑在 `cairn-server` 内）**：
  - 负责 24/7 个人助理核心能力：对话、长期记忆召回与整理（`memory-consolidation` / `pre-expiry-fold`）、主动性与克制、定时任务、邮件/IM 入口、轻量工具调用与任务路由。
  - **模型接入**：API Key 直连；需要复用订阅额度时，由 `cairn-server` 按需拉起内嵌的 **`@cpajs/cpa`（CLIProxyAPI）** 本地子进程（严格只监听 `127.0.0.1`），通过本地标准 API 喂给 `pi-durable`（支持随时一键切回 API Key 以应对厂商风控）。
- **Worker（OAR + 通用 ACP 兜底，跑在各 `cairn-runner` 上）**：
  - 负责重型编码、仓库修改、长链路调试、多步调研，100% 走原厂官方 CLI 与原生登录态（`claude`、`devin`、`pi`、`antigravity` 等），由 `@botiverse/oar` 统一驱动。
  - 对 OAR 尚未内置的社区/自定义 Agent，通过 Runner 内的通用 ACP 适配层兜底，输出同样映射为统一的 Record Stream。

### 2.2 任务拆解、Task DAG 与 Worktree 一刀切规则

- **单步/轻量任务**：主管直接完成，或派发单节点 Worker。
- **超大/多步任务**：主管派发 Planner Worker（或自己输出）结构化 **Checklist / Task DAG**（字段：`id`, `title`, `dependsOn[]`, `assigneeRuntime`, `targetRunner`, `repoId?`, `acceptanceCriteria`），先交用户审批；确认后，主管自己能完成的轻量节点直接勾掉，重活节点由控制面按 DAG 拓扑顺序自动派发给对应 Runner 和 Harness。
- **Worktree 一刀切**：只要任务节点绑定了 git 仓库（`repoId != null`），Runner **一律**自动创建独立 worktree（`cairn/task-<seqNum>`）执行，彻底消除「改脏主目录 vs 建 worktree」双路径分支；非代码节点（`repoId == null`）直接跳过 git 步骤。

---

## 3. OAR 全特性零技术债映射与契约隔离

严禁将 OAR 降级成 ACP 平替。所有 OAR 超集能力在 `packages/shared` 定义强类型契约，端到端贯通 Runner -> Server -> UI：

| OAR 能力域 | 底层能力 | 端到端映射与 UI 体现 |
| :--- | :--- | :--- |
| **运维盘点（Sessionless）** | `installation()`, `install()`, `update()`, `orientation()` | 设置页统一展示所有 Runner 上全部 Harness 的安装状态、当前版本、上游版本、所有权（自管/Nix/Homebrew）及一键升级按钮。 |
| **免终端账号与配额** | `account.login/logout/status/usage`, limit resets | 彻底删除 `<HcTerminalPane>` 登录弹窗；设置页通过浏览器 OAuth/回调完成登录，实时展示各订阅额度窗口与重置倒计时。 |
| **会话前能力声明** | `runtime.capabilities`, `listModels()` (含 `effort` / `tier`) | 新建或派发任务前按运行时真实能力渲染可选模型、推理强度与受支持控制项；不支持的选项在前端直接禁用，后端明确返回 typed `rejected` 而非静默忽略。 |
| **无损记录流** | `records()`, `rawEvents()`, `seq`, `cursor`, `agentPath`, `spanId` | 作为**唯一事实来源**持久化到 JSONL；所有前端消息、工具调用、队列、文件改动与子 Agent 树全部由此流确定性推导。 |
| **全量会话控制** | `prompt`, `steer`, `queue`, `withdraw`, `abort`, `deliver`, `compact`, `stopTask` | 输入框支持运行中 `steer` 纠偏或自动降级 `queue`；展示待发队列并支持随时 `withdraw` 撤回/编辑；提供手动 `compact` 与单子任务 `stopTask`。 |
| **子 Agent 归属** | `agentPath`（`[]` 为根，`["a1"]` 为子）与 `@botiverse/oar/agents` | 在同一条 Stream 中按 `agentPath` 渲染层级嵌套轨迹与独立 Token 归属，不丢顺序、不混消息。 |
| **视图折叠** | `@botiverse/oar/observe` (`reduceSessionView`) | 后端与前端复用确定性状态推导逻辑，确保刷新、断线重连和历史回放渲染结果 100% 一致。 |

### 3.1 OAR 版本管理与跟进策略

- **隔离层**：在 `apps/runner/src/oar/` 内用一层薄适配器封装 `@botiverse/oar`，不让 OAR 内部原始类型直接穿透到 `cairn-server` 和 `apps/web`。
- **精确锁版本 + 快速跟进**：`package.json` 锁精确版本号（如 `0.144.0` 而非 `^0.144.0`），避免依赖自动漂移炸线上；建立定期升级 SOP（bump 版本 -> 运行 4 家真实 CLI 冒烟套件 -> 合并发布 -> 所有 Runner 通过 `self-update` 自动同步升级）。
- **Runner 上各家 CLI 版本管理**：由 OAR 负责单机探测与官方更新器调用，由 `cairn-server` 负责全网聚合展示与下发一键升级指令。

---

## 4. 单套同构 UI 设计（执行前 / 执行中 / 执行后）

彻底删除第二套 PTY/Worker 异构界面，全站只维护**一套同构 `StreamView` 组件**，通过 `displayMode` 控制默认展示粒度：

### 4.1 主管视角 vs Worker 视角的统一渲染

| 维度 | 主管视角（`displayMode="coordinator"`） | Worker 视角（`displayMode="worker"`） |
| :--- | :--- | :--- |
| 底层数据模型 | 统一 `StreamItem[]`（`pi-durable` 输出映射） | 统一 `StreamItem[]`（OAR Record Stream 推导） |
| `tool_call` / `thinking` | 默认折叠为单行摘要（如「已检索 2 条记忆」），点击可随时展开看完整入参/返回 | 默认展开完整工程轨迹（命令、文件读写、diff、子 Agent 树） |
| 任务卡片 | 对话流中保持当前习惯的任务卡片展示，点击卡片或右侧任务栏即平滑切换/进入该 Worker 的完整 `StreamView` | 顶部展示目标 Runner、Harness、模型、worktree 分支、Token/耗时与 DAG 上下文 |
| 底部控制栏 | 标准对话输入 + 附件 + 快捷技能 | `deliver`（运行中自动 `steer` 或 `queue`）、待发队列与 `withdraw` 撤回、`abort`、`stopTask`、手动 `compact` |

### 4.2 全生命周期 UI 状态机

1. **执行前（Pre-run）**：
   - 基于目标 Runner 上报的 OAR 能力矩阵动态渲染模型、`effort`、是否启用 worktree；
   - 超大任务先渲染可编辑的 **Task DAG 预览卡**（节点、依赖边、建议 Harness/Runner），用户点击「批准并启动」后才真正调度。
2. **执行中（Running / Waiting）**：
   - 前端通过统一 Wire Client 订阅 `subscribe(sessionId, afterSeq)`，收到增量 record 后经 reducer 更新视图；
   - 遇到敏感权限请求、审批或 Worker `ask_back` 时，状态置为 `waiting_approval` / `needs_attention`（不触发超时失败），卡片高亮并推送系统/IM 通知，用户一键批准后原会话无缝继续。
3. **执行后（Completed / Failed / Resumable）**：
   - **彻底消灭白屏**：打开任意历史或已结束任务，直接按 `seq` 从 JSONL 加载完整 Record Stream 并渲染；
   - **真实退出状态**：严格区分 `completed` / `failed` / `aborted`，完整呈现错误原因与最终 diff；
   - **交付物沙箱预览**：对 HTML / React 交付物，在 Web 端（及 Tauri 2 内）提供带严格 `sandbox` 与 CSP 隔离的交互式 `iframe` 实时预览，并支持版本对比与评论；
   - **无缝续聊**：已回收进程的会话只需在底部继续输入，控制面自动路由到 Runner 调 OAR `resume: nativeSessionId` 续接上下文。

---

## 5. 关键系统工程保障（进程回收、断线续传与安全边界）

1. **分级进程回收策略**：
   - **Coordinator（`pi-durable`）**：进程内轻量状态机，无外部 CLI 子进程；空闲自动释放内存缓存，SQLite 持久化随时毫秒级唤醒。
   - **Worker（OAR 子进程）**：采用三阶段回收：
     1. *Active*：运行中全速推流；
     2. *Warm Idle（默认 5–10 分钟）*：轮次结束后短时保活，支持连续追问 0 冷启动；
     3. *Dispose & Resume*：超时闲置、触发本机内存水位保护（`MemoryHold`）或 Runner 自更新排空时，调用 `session.dispose()` 并清理整个子进程树（`process-tree` 防孤儿进程），持久化保留 `nativeSessionId` 供下次 `resume`。
2. **断线重连与零丢帧续传**：
   - Runner 侧在推流给 `cairn-server` 的同时本地缓存未确认帧（`unackedBuffer`）；网络抖动或 MacBook 合盖重连后，按 `lastAckedSeq` 幂等补发，服务端按 `(sessionId, seq)` 去重落盘 JSONL。
3. **固定本地 MCP 网关端口（规避 Eta #833 死端口坑）**：
   - 每个 `cairn-runner` 绑定固定的本地 loopback MCP 网关端口（通过 header/session token 路由到对应会话的宿主工具集与 HTTP MCP 代理），避免会话 `resume` 后 CLI 继续请求上次已失效的随机临时端口。
4. **Worktree GC 与磁盘水位保护**：
   - 保留磁盘低水位保护（`diskGuard`）；任务合并或归档超过保留期（默认 7 天）后自动执行 `git worktree remove` 清理，防止 Mac 磁盘被历史 worktree 撑爆。
5. **脱敏与安全边界**：
   - OAR `rawEvents()` 在写入 JSONL 前必须经过统一的 `redact` 管道，剥离 OAuth URL、Token 与敏感环境变量；`CLIProxyAPI` 仅绑定 `127.0.0.1` 且凭证文件强制 `0600`。
6. **运行环境基线**：
   - OAR 要求 **Node.js 24+**，`tw-dev`、Mac mini、MacBook 三台机统一升级并锁定 Node 24 LTS。

---

## 6. 分阶段 Task DAG 实施计划

### 依赖关系总览（DAG）

- **Phase 0（前置验证，阻塞后续所有阶段）**
  - `T0.1`：三台机 Node 24 环境对齐 + 安装 `@botiverse/oar` 与 `@botiverse/oar-cli`
  - `T0.2`：实测 4 家运行时（`claude` / `devin` / `pi` / `antigravity`）的 OAR 全能力矩阵（安装、登录、模型、流式、steer/queue/withdraw、abort、compact、resume、agentPath），产出实测能力基线报告（依赖 `T0.1`）
- **Phase 1（共享契约与存储底座，依赖 `T0.2`）**
  - `T1.1`：在 `packages/shared` 定义统一 `RecordStream` 契约、OAR 能力矩阵类型、Wire Client 协议（`subscribe(sessionId, afterSeq)` + 控制 RPC）与 Task DAG schema
  - `T1.2`：在 `apps/server` 实现 `~/.cairn/streams/<sessionId>.jsonl` 顺序落盘、脱敏管道、`afterSeq` 续读与 SQLite 会话元数据索引（依赖 `T1.1`）
- **Phase 2（抽骨换皮极简 OAR Runner，依赖 `T1.1`）**
  - `T2.1`：新建极简 `apps/runner`（或清空重组 `apps/daemon`），仅抽取保留 4 个验证模块：反向注册/WS 连线、`self-update.ts`、`computer/`（`cua-driver` + 浏览器）、`runner-launch-agent.ts`
  - `T2.2`：基于 `@botiverse/oar` 从零重写 Runner 执行引擎（隔离适配层 + 三阶段进程回收 + 固定本地 MCP 网关端口 + 按需独立 worktree + GC + 断线 `lastAckedSeq` 补发）（依赖 `T2.1`）
  - `T2.3`：补齐通用 ACP 兜底适配与 OAR 无会话运维指令（本机 Harness 探测、免终端登录、配额采集、一键 CLI 升级）（依赖 `T2.2`）
- **Phase 3（控制面重构与彻底退役 `hc-*`，依赖 `T1.2`, `T2.2`）**
  - `T3.1`：彻底删除全部 `apps/server/src/services/hc-*`、`apps/daemon/src/step-*`、`shadow-repo` 及旧 ACP 残留代码，更新零残留门禁
  - `T3.2`：主管 `pi-durable` 接入 `delegate_work`（支持单任务与 Planner 拆解 Task DAG 审批后拓扑派发）+ 接入可选内嵌 `@cpajs/cpa`（CLIProxyAPI）本地订阅网关（依赖 `T3.1`）
  - `T3.3`：实现控制面统一 Wire Gateway（WS 推流、审批/ask_back 通知、多 Runner Harness 版本管理与升级调度）（依赖 `T3.1`, `T2.3`）
- **Phase 4（单套同构 UI + 沙箱预览 + 实测验收，依赖 `T3.2`, `T3.3`）**
  - `T4.1`：删除 `<HcTerminalPane>` 与第二套异构 Worker UI，构建统一 `StreamView`（支持 `coordinator` / `worker` 两种 `displayMode`，完整映射 OAR 队列/withdraw、steer、abort、stopTask、compact、agentPath 子树、配额与模型能力矩阵）
  - `T4.2`：实现并**端到端实测**交互式 HTML/React 交付物沙箱 `iframe` 预览（严格 `sandbox` + CSP + 版本切换）
  - `T4.3`：全链路 Live-in 验收（三机连网跑通 4 家 CLI、断线续传零丢帧、历史无白屏、进程回收与 `resume` 续聊、重启后状态完整恢复）
- **Phase 5（Tauri 2 轻量桌面薄壳，依赖 `T4.3`）**
  - `T5.1`：搭建 Tauri 2 薄壳应用（复用 `apps/web`、支持「连接已有主控端 / 本机启动」双模式、系统托盘、原生通知、全局快捷键、自动更新）
  - `T5.2`：macOS 实测内存占用与 8 小时 live-in 验收，正式退役 `apps/desktop`（Electron）

---

## 7. 细化边界补充对齐（UI 骨架、作用域、审批闭环与配置治理）

1. **三栏 ADE 界面骨架与设备实况**：
   - **左栏**：唯一总管线程（Global）+ 全局日程/审批收件箱 + 项目列表（Project 作用域线程）。
   - **中栏**：唯一同构 `StreamView`（承载总管对话、项目对话及点开后的 Worker 完整工作流）。
   - **右栏（Inspector 检视面板，按 Tab 切换）**：① 任务列表与 DAG 图；② 交付物（沙箱 `iframe` HTML/React 预览）与 Diff 查看器；③ **设备与浏览器实况（Live Viewport）**——桌面操控沿用 `cua-driver`（`bounded/standard` 权限模式），浏览器操控沿用 `agent-browser`（复用 `computer/agent-browser*`），平时折叠不占资源，按 Runner 机器（`tw-dev` / `Mac mini` / `MacBook`）切换查看与接管；不再以黑框 PTY 作为 Agent 主界面（仅保留纯人工按需打开的辅助 Shell）。
2. **总管与项目主管边界 & Worker 回调路由**：
   - 不是两个割裂的大脑，而是**「同一个 `pi-durable` 总管 + 多作用域线程（Global 线程 / Project 线程）」**，共享全局个人记忆，Project 线程额外自动挂载该项目的仓库、指令、默认 Runner 与专属 Skill/MCP。
   - 每个 `delegate_work` 绑定不可变的 `parentThreadId`，Worker 完成、失败、审批或 `ask_back` 精准回调并唤醒 `parentThreadId`，同时汇总到全局通知/审批收件箱。
3. **OAR 审批与阻塞状态强闭环**：
   - Runner 必须显式接管 OAR 的 `app_request` / 权限审批与提问回调（不默认静默全放行高危操作），将 `appRequestText`、工具名、入参与 `requestId` 实时推送给 `cairn-server`；
   - 控制面置为 `waiting_approval` / `needs_attention`（不计超时失败），上下文类问题可由政策允许的主管代答，敏感权限请求推给用户一键审批；答复经 WS 回传 Runner，由 OAR 写入 `app_answered` 并继续原会话。
4. **订阅、配置、Skill 与 MCP 治理原则**：
   - **订阅登录**：OAR 遵循「不触碰/不搬运厂商 Token」原则，不做跨机凭证复制；各 Runner 通过 Cairn 设置页发起 OAR 免终端 OAuth 登录，凭证和原厂历史保留在各机原生目录。
   - **Skill 与 MCP 统一由主控端治理**：HTTP MCP Connectors 与 Skills 在 `cairn-server` 集中管理，每次打开/恢复 Worker 会话时，Runner 自动通过固定本地 MCP 网关与工作区同步注入，不依赖人工逐台机维护本地配置。
5. **额外兜底项**：
   - 多端并发输入靠 `clientMessageId` 幂等去重 + 服务端严格队列序列化；
   - 目标 Runner 离线（如 MacBook 合盖）时，代码/桌面任务支持带 TTL 的 `park` 挂起待重连自动续跑；
   - OAR 命中限流（`rate_limited`）时读取 `account.usage` 重置时间，支持「等重置续跑」或「一键切 Profile/Harness 接力」；
   - Phase 1 先做全量数据库备份与只增不删的平滑 Schema 迁移，保护线上现有记忆、定时与项目数据。

---

## 8. 源码级审计修正项、UI 梳理与量化验收门禁

### 8.1 源码审计确认的必改与复用边界

1. **彻底退役旧四张状态表，消除三套状态机打架**：
   - 现状中 `build-stalled-sweep.ts` 与 `hc-task-dispatch.ts` 靠脆弱的内存绑定互斥，重启或断连即误杀任务；`hc-event-watcher.ts` 忽略退出码且 `done` 不唤醒主管。
   - **修正方案**：冻结并退役旧的 `step`、`steerPending`、`queuedMessage`、`workerQuestion` 四张表，全部由 `session` 索引表 + JSONL Record Stream 接管；删除 `hc-*` 时同步把 `claimScheduleWake`（定时唤醒）、`dispatchSplitChildrenViaHc`（拆子任务）和 `listSecretsWithEnvValues` 三个入口切到 OAR 调度。
2. **复用现有成熟模块，绝不重复造轮子**：
   - **通知分流**：直接复用 `apps/server/src/services/notification-router.ts` 现成的 `evaluatePresenceRouting`（已实现桌面活跃直推、离开延迟降级 IM/Web Push、IM 来源直回），无需重写，只需把 OAR 的 `waiting_approval` / `needs_attention` / `rate_limited` / `done` 接入该路由即可。
   - **右栏基础设施**：复用 `apps/web/src/board/side-panel-panes.ts`、`browser-pane.tsx`、`computer-screen.tsx`、`made-files.tsx`、`tasks-panel.tsx`、`memory-panel.tsx`，避免推翻已有页面。
3. **补齐项目指令同步断层**：
   - 修复 `project-instructions.ts` 只注入主管、未注入 Worker 的断层；仓库自带 `AGENTS.md` / `CLAUDE.md` 保持原样，Cairn 托管的 `project.instructions` 与团队规范在每次 Worker 打开/恢复时经 OAR `systemPrompt` / `.cairn/BRIEF.md` 统一下发。

### 8.2 UI 架构最终梳理（对应本地原型 `docs/design/ui-prototype/index.html`）

- **Phase 0.5（UI 原型定稿，前置到业务代码重构前）**：通过本地原型确认手感后再动后端与组件合并。
- **左栏**：Global Coordinator（IM 同步）+ 待审批/阻塞收件箱 + 项目作用域列表 + 进行中 Worker 快捷入口 + 底部 Runner 集群状态卡（点击打开 OAR Harness 版本、免终端登录与配额面板）。
- **中栏（唯一同构 `StreamView`）**：
  - `displayMode="coordinator"`：工具调用默认单行折叠（点开全透明）、内联 Task DAG 审批卡与 Worker 任务卡；
  - `displayMode="worker"`：展开完整 OAR Record Stream（thinking、tool_call 内联 diff、`agentPath` 子 Agent 树、`app_request` 审批卡、`rate_limited` 接力卡、顶部 worktree/`seq` 状态条、底部 `queue` 队列与 `withdraw` 撤回 + `deliver (steer/queue)` + `compact` + `abort`）。
- **右栏（Inspector 检视面板）**：① 任务 & DAG；② **`@pierre/diffs` + `@pierre/trees`**（worktree 聚合 Diff + Unified/Split + Edit Mode）；③ 成果预览（真实 `sandbox="allow-scripts"` 沙箱 `iframe` 交互式 HTML/React 预览）；④ **`ghostty-web` 人工辅助终端**（纯人工用，支持按 Runner 切换，与 Agent 状态机零耦合）；⑤ 设备实况（`cua-driver` + `agent-browser` 按需拉流，按 Runner 切换与权限模式切换）；⑥ 记忆。

### 8.3 分阶段硬核量化验收门禁（逐步验收标准）

1. **Gate 1 — OAR 4 家运行时能力矩阵（Phase 0）**：`claude` / `devin` / `pi` / `antigravity` 自动化冒烟脚本 100% 通过 `open -> prompt -> stream -> abort -> dispose -> resume`；不支持能力返回 typed `rejected` 且 UI 同步禁用。
2. **Gate 2 — 状态机零脑裂与零泄漏（Phase 2/3）**：Worker 运行中途强杀并重启 `cairn-server`，0 个活跃任务被误标 `failed`；断网重连按 `afterSeq` 续读 0 丢帧、0 重复帧；`dispose` 后 `ps` 检查 0 孤儿 CLI 子进程。
3. **Gate 3 — 审批与限流闭环（Phase 3）**：触发真实 `app_request` -> 进入 `waiting_approval`（不超时）-> 一键批准 -> JSONL 写入 `app_answered` 并跑完；触发限流 -> 进入 `rate_limited` 并展示重置时间与一键切换 Profile/Harness 接力。
4. **Gate 4 — UI 零白屏与沙箱隔离（Phase 4）**：任意历史/已结束任务打开 100% 从 JSONL 回放（0 白屏）；Playwright E2E 验证交互式 HTML/React 预览运行在严格 `sandbox="allow-scripts"`（拦截对父窗口 DOM、Cookie 与 LocalStorage 的访问）。
5. **Gate 5 — 人工终端与 Diff 体验（Phase 4）**：`ghostty-web` 实测中文 IME、`Ctrl+C`、`Cmd+K`、跑单测/起 dev server 正常；`@pierre/diffs` + `@pierre/trees` 支持 50+ 文件大 diff 流畅滚动、Split/Unified 切换与行内微调。
6. **Gate 6 — 8 小时 Live-in 与 Tauri 2 资源红线（Phase 5）**：Tauri 2 在 macOS 静置内存 < 120 MB；完整 8 小时工作日 dogfooding 走通「IM 发消息 -> 桌面接续 -> 拆 DAG 派多 Harness -> 审 Diff -> 预览 HTML 交付物 -> 人工终端跑命令」，全程无需切出系统终端。

---

## 9. 极速加载性能架构（「快 100 倍」落地清单与门禁）

针对当前 `apps/web` 首屏重、切页面有请求瀑布流的问题，把「瞬开体验」直接作为架构硬指标：

1. **首屏 Bundle 瘦身（砍掉 80%+ 非首屏 JS）**：
   - 将 `@excalidraw/excalidraw`、`pdfjs-dist`、`docx-preview`、`shiki` 语言包、`@novnc/novnc`、`ghostty-web` WASM、`@pierre/diffs` 全部强制 `React.lazy` 动态按需拆包，首屏核心 JS gzip 目标 **< 150 KB**。
2. **0ms 本地首帧（IndexedDB Stale-While-Revalidate）**：
   - 将侧边栏项目列表、最近活跃会话的尾部记录（最近 50 条）与任务状态缓存在本地 IndexedDB；打开应用或切项目/切任务时 **0ms 同步渲染上次快照**，后台由单条 WS 通道按 `afterSeq` 增量补齐差量，彻底消灭全屏 Skeleton 与转圈等待。
3. **单条 WS Bootstrap 消灭 HTTP 瀑布流**：
   - 合并现有启动期分散的 `/teams` + `/projects` + `/todos` + `/machines` + `/chief` 串行 HTTP 请求，改为单次 `bootstrap` 快照 + 单条长连 WS 增量推流。
4. **长会话与大 Diff 虚拟化 + 尾部窗口分页**：
   - JSONL Record Stream 服务端支持从文件尾反向按块读取（只下发最新 100 条 `seq`，向上滚动再按 `beforeSeq` 懒加载），配合 `@tanstack/react-virtual`，万行工具输出依然 60/120 FPS。
5. **性能验收红线（Gate 7）**：
   - 热启动 / Tauri 2 冷启动首屏可交互（TTI）**< 150 ms**；
   - 切换项目 / 点开 Worker 卡片 / 切右栏 Tab 响应时间 **< 30 ms**（零全屏 loading 态）。
