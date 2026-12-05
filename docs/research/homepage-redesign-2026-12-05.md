# Cairn 官网首页重构调研（对标 ampcode.com/home）

- 日期：2026-12-05
- 参考对象：`https://ampcode.com/home`（实测跳转至 `https://ampcode.com/`）
- 目标范围：`site/`（`/` 英文首页、`/zh-cn/` 中文首页、导航 `SiteHeader.astro`、页脚 `SiteFooter.astro`）
- 调研方式：Playwright 无头 Chromium 1440×900 / 390×844 全页与分段截屏 + DOM/计算样式提取 + agent-reach Jina Reader 文本提取（均为本轮亲手实测）。

## 1. 参考产品拆解（`ampcode.com/home`，实测）

| 维度 | `ampcode.com/home` 做法（实测） | Cairn 当前首页现状（实测） | 借鉴 / 跳过判断 |
|---|---|---|---|
| **整体页面节奏** | 7134px，深色剧场与浅色编辑区严格交替（深 Hero → 浅 Bento → 深口碑 → 浅演进曲线 → 深理念 → 浅案例 → 深收尾 CTA → 浅页脚），全页贯穿垂直虚线建筑参考网格 | 6110px，除底部一条纯黑「卖什么」横幅外全页均为单一浅米灰 `--sheet`，无建筑参考网格 | **借鉴**：建立明暗节奏对比与贯穿全页的建筑网格（同时保持 Cairn 浅/深双主题切换可用） |
| **顶部导航** | 48px 紧凑顶栏，底部 hairline 分割线；左 Logo + 6 个精简链接，右搜索框 + Sign In + 高亮主按钮 `Start →` | 64px 顶栏，无分割线，无主下载按钮，右侧仅纯文字链接与图标 | **借鉴**：紧凑顶栏 + hairline 分割线 + 右侧收敛一颗高亮主 CTA「下载应用」 |
| **首屏 Hero** | 深色沉浸背景 + 大尺度动态光环 Canvas；左侧大标题（51px 轻字重、紧凑字距）+ 副文 + 主/次双按钮；**右侧首屏内直接放真实桌面应用窗口 + 底部 `Mac / Linux / Windows / iOS / Android` 平台切换胶囊**；底部紧贴 Bento 白卡顶部轻微叠层 | 左文右孤立黑色螺旋 SVG；产品图被推到首屏下方并截断一半；仅单颗按钮 | **借鉴**：把真实产品界面直接放进首屏并支持平台切换（macOS / Linux / Windows / iOS），用有呼吸感的氛围背景替代孤立粗螺旋 |
| **核心能力矩阵** | `Everything Your Agent Should Give You`：左侧粘性标题 + 右侧**纯白浮卡 Bento 网格**（前 3 行 3×3，末行 2 格填满，**零空洞**），每格内含高精致度微缩产品 UI 示意图（Orbs、Portals、Spaces、Boxes、Automations、Plugins & Models、Always on the Frontier） | `.points` 写了 `repeat(3, 1fr)` 但只有 4 条数据，**第二行右侧留出 2 个巨大灰黑死空洞**；`.viz` 仅 4 个简陋小灰条 | **借鉴**：消除空洞（3 列 6 格或 2×2 满排），升级每格微缩 UI 示意图为真实产品交互片段 |
| **产品演进 / 实力证明** | 「You Aren't Buying a Snapshot」每日增删柱状演进图 + 「How We Work」深色原则宣言（21 人 / ~90 次/天部署 / 4 条反常识原则） | 仅有静态文字和 3 张手机截图滚动 | **改造借鉴**：绝不照抄 Amp 的大企业案例或虚构数据；改用 Cairn 真实的「越干越会干」复利闭环（纠正→记忆→二次复发加检查→审批门）与开源/本地原则宣言 |
| **口碑墙 & 企业客户 Logo** | Intel / Westpac / Indeed 等 Logo 带 + 推特大 V 卡片轮播 + Westpac 百万美元迁移案例 | 无（Cairn 现阶段为个人/小团队开源工具，尚无公开企业背书） | **跳过**：不造假 Logo、不虚构用户评语；保留 Cairn 独有的坦诚「适合谁 / 不适合谁」与「那你们卖什么？」建立真实信任 |
| **安装与页脚** | 深色双栏收尾 CTA（个人 vs 企业）+ 4 列分组页脚（Product / Resources / Guides / Community）+ 状态指示 | 3 步安装第 3 步代码块文字与右上角复制按钮**实测重叠**；页脚仅单行 6 个平铺链接 | **借鉴 + 修复**：修复代码块 `padding-right` 与复制按钮重叠；升级为多列分组页脚（产品 / 文档 / 专题指南 / 社区与安全） |

## 2. 现有首页实测缺陷清单

1. **首屏视觉空洞**：右侧 340×340 粗黑螺旋 SVG 视觉重心弱、与产品无关，真实产品窗口掉出首屏折叠线。
2. **能力网格残缺**：`site/src/components/Home.astro` 第 746 行 `.points` 为 3 列网格但 `copy.ts` 仅 4 项，导致右下角出现 2 格空洞露出底色 `--line`。
3. **代码块复制按钮遮字**：安装第 3 步 `curl -fsSL ...` 长命令右侧与 `.block .copy` 按钮重叠。
4. **微缩图示信息密度低**：`.viz` 里的 `.chip` 过于简陋，缺乏产品真实界面质感。
5. **明暗层次与结构秩序弱**：缺少剧场式明暗交替、建筑参考线和收尾转化节奏；页脚信息架构扁平。

## 3. 约束与必须保留的既有机制（实测）

- **中英双语对等**：`/`（en）与 `/zh-cn/`（zh-CN），保留自动语言跳转及 UTM/hash 透传（`integration/test/site-search.test.ts`）。
- **浅/深双主题**：保留 `starlight-theme` 本地存储与右上角切换按钮。
- **能力声明门禁**：`scripts/claim-proof-gate.mjs` 会校验 `site/src/components/copy.ts` 中 `points` 区域每条携带有效 `claim: '...'` 且与 `docs/claims.json` 锚点匹配。
- **GEO 与真实性门禁**：`scripts/geo/quality-gate.mjs` 禁止宣称 Cairn Cloud 已上线、禁止宣称仅支持 npx 等不实定位。
- **Cloudflare Web Analytics**：保持单条 `CloudflareBeacon.astro` 延迟加载脚本。

## 4. 方案方向（交 ian 灰度原型三选一）

1. **方向 1（推荐 ★）：暗夜剧场+浮卡** — 复刻并超越 Amp 的明暗剧场节奏、首屏实机平台切换、叠层 6 格满排 Bento 浮卡与深色原则宣言，同时保留 Cairn 开源本地真实定位与双主题能力。
2. **方向 2：暖纸工作台** — 保留 Cairn 暖纸浅色基调，把「说目标 → Worktree → 拍板」3 步合成首屏可切换交互工作台，中段用 2×2 大画幅能力卡 + 横向进化流，整体更紧凑。
3. **方向 3：工程纵深卷** — 全页统一左 30% 索引 / 右 70% 内容的非对称工程手册网格，用「任务复利闭环图」和水平分割能力表呈现极客秩序感。

## 5. 触及代码范围

- `site/src/components/Home.astro`
- `site/src/components/copy.ts`
- `site/src/components/SiteHeader.astro`
- `site/src/components/SiteFooter.astro`
- `site/src/styles/tokens.css`
- `site/src/styles/base.css`
- 必要时更新 `docs/claims.json`（仅在锚点文案变动时同步）及新增首页回归测试。

## 6. 选定方向（ian 拍板）

ian 选择方向 2（暖纸工作台），原话：「我选择2，并且为什么要用真实的组件，要越过我真实的太丑了，目的是比amp精美100倍」。

实现策略：全页采用暖纸编辑美学 + 建筑参考虚线网格 + 100% 定制的高精度微缩交互 UI 场景（不使用原始产品截图 `.webp`），覆盖中英双语、浅/深双主题与桌面/移动端。
