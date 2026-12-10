export const enReplacements: Record<string, string> = {
  "怎么用": "How it works",
  "能力": "Capabilities",
  "安装": "Install",
  "文档": "Docs",
  "下载应用": "Download",
  "开源 · 自我改进的 agent harness": "Open source · self-improving agent harness",
  "Agent 可以并行，": "Agents scale.",
  "但注意力不能。": "Attention doesn’t.",
  "Cairn 让 agent 跑在你自己的机器和订阅上，把你纠正过的事沉淀成": "Cairn runs agents on your own machines and subscriptions, turning your corrections into",
  "记忆、技能和检查。": "memory, skills and checks. ",
  "你只跟一个 Coordinator 交代目标；每件事都有独立 thread，只有真正需要你决定时才回来。": "You give the goal to one Coordinator. Every piece of work gets its own thread, and only a real decision comes back to you.",
  "下载桌面应用": "Download the desktop app",
  "看它是怎么干活的": "See how it works",
  "自己的机器": "Your machines",
  "自己的订阅": "Your subscriptions",
  "放大看真实界面": "Inspect the real interface",
  "滚动看一件事怎么回来": "Scroll through how work comes back",
  "先让事情在后台跑。": "First, let the work run in the background.",
  "你交代目标以后，研究、修改和测试分别在独立 thread 里发生。它们不需要一直占用你的注意力。": "After you hand over the goal, research, edits and tests happen in separate threads. They do not need to hold your attention.",
  "后台执行": "Background execution",
  "经验沉积": "Experience settles",
  "决定回来": "A decision returns",
  "读 Medusa / Saleor 源码": "Read Medusa / Saleor source",
  "修改导出实现": "Change the export implementation",
  "跑测试和验证": "Run tests and verification",
  "需要你决定": "Needs your decision",
  "流式导出会改变内存和速度边界，按这个方案继续吗？": "Streaming export changes the memory and speed tradeoffs. Continue with this approach?",
  "证据和推荐已带上": "Evidence and recommendation included",
  "它自己查，自己定；只问真正该你定的。": "It researches and decides what it can; only real decisions come back.",
  "需求和架构由你定，其余交给 thread。先找两三个优秀的开源实现，读源码而不是只看 README，再做比较。": "You own the requirements and architecture; threads handle the rest. They find two or three strong open-source implementations, read the source rather than just the README, then compare.",
  "定位到这里": "Locate this point",
  "12 万单店铺导出": "120k-order store export",
  "内存峰值": "Peak memory",
  "搜索到测试": "Search to tests",
  "点时间线，在真实 thread 里定位对应阶段。": "Choose a step to locate that stage in the real thread.",
  "先看别人怎么做": "See how others solved it first",
  "thread 找到 Medusa 和 Saleor 的导出实现，读源码，而不是只扫一遍说明文档。": "The thread found Medusa and Saleor’s export implementations and read their source instead of skimming documentation.",
  "细节自己定": "Details are decided locally",
  "用哪个库、文件怎么放、怎么命名、怎么测，都由它决定，除非你的规则写了要先问。": "Which library to use, where files belong, naming and tests are decided by the agent unless your rules say to ask first.",
  "只问真正该你定的": "Only what truly needs you comes back",
  "架构、产品方向或撤不回的动作，回来时是一个问题：选项、证据、推荐都齐。": "Architecture, product direction and irreversible actions come back as one decision, with options, evidence and a recommendation.",
  "你说过一遍的事，": "What you have said once, ",
  "不应该再说第二遍。": "you should not have to say twice.",
  "学习不是记忆清单。": "Learning is not a memory list.",
  "纠正会留成记忆；同一个错再犯，会被提议变成仓库检查；失败原因会进入下一次重试。它们不是三条功能，而是同一个系统在下一次启动前，把经验变成约束。": "A correction becomes memory. If the same mistake recurs, Cairn proposes turning it into a repository check. Failure reasons enter the next retry. These are not three separate features; they are one system turning experience into constraints before the next run.",
  "记忆": "Memory",
  "下次自动想起": "Recalled next time",
  "检查": "Checks",
  "重复错变成约束": "Repeated mistakes become constraints",
  "重试": "Retries",
  "失败进下一轮": "Failures enter the next round",
  "纠正沉积为记忆": "Corrections settle into memory",
  "分散输入开始留下可召回的形状": "Scattered input begins to form something recallable",
  "记住你纠正过的事": "Remember what you corrected",
  "值得留下的纠正会变成记忆，并在下一次相关任务开始时自动进入上下文。你说过一遍的事，不应该再说第二遍。": "Corrections worth keeping become memory and automatically enter the context when the next related task starts. What you have said once should not need to be said twice.",
  "你纠正过一次": "You corrected it once",
  "测试要覆盖这些文件和场景": "Tests must cover these files and cases",
  "下次相关任务": "Next related task",
  "开工前这条约束已经进入上下文": "The constraint is already in context before work starts",
  "你的机器，你的订阅。": "Your machines. Your subscriptions.",
  "Cairn 不转售算力。代码和凭据留在你自己的机器上，线程在自己的 git worktree 里跑。": "Cairn does not resell compute. Code and credentials stay on your own machines, and threads run in their own git worktrees.",
  "唯一协调点": "Single coordination point",
  "桌面 Runner": "Desktop Runner",
  "本机执行": "Runs locally",
  "家用服务器": "Home server",
  "一直开着": "Always on",
  "远端执行": "Runs remotely",
  "Coordinator 是唯一协调点": "The Coordinator is the single point of coordination",
  "它决定哪个 thread 去哪台机器；Runner 只执行，不互相协调。": "It decides which thread goes to which machine; Runners execute and never coordinate with one another.",
  "每台机器一个 Runner": "One Runner per machine",
  "一台一直开着的桌面、家用服务器或 VPS，都可以成为执行机。": "An always-on desktop, home server or VPS can become an execution machine.",
  "用你已经付过的订阅": "Use subscriptions you already pay for",
  "ChatGPT / Codex 订阅、Claude Code 或任意 API key 直接用。": "Use a ChatGPT / Codex subscription, Claude Code or any API key directly.",
  "撤不回的事先问你": "Irreversible actions ask first",
  "合并、发送、删除和改凭据，都等你点头。它不是审批中心，只是不替你做不可撤回的决定。": "Merging, sending, deleting and changing credentials wait for your yes. It is not an approval center; it simply does not make irreversible decisions for you.",
  "适合你": "A fit if you",
  "写代码，或者工作离不开代码；有一台能一直开着的机器；已经在付 Claude Code 或 Codex。": "write code or work close to code, have an always-on machine, and already pay for Claude Code or Codex.",
  "不适合你": "Not a fit if you want",
  "想要团队共享工具、只想自己驱动 CLI、或者现在就要一个什么都不用安装的托管服务。": "a shared team tool, prefer driving a CLI yourself, or want a fully hosted service with nothing to install today.",
  "卖什么": "What is sold",
  "目前什么都不卖。全部代码 Apache-2.0 开源，不做功能门控，也不转售算力。": "Nothing today. All code is Apache-2.0 open source, with no feature gates and no compute resale.",
  "开始": "Start",
  "连上模型，": "Connect a model, ",
  "拿到第一个结果。": "get the first result.",
  "桌面端会在这台机器上启动 Cairn 和一个执行机，并自动登录。用一个已初始化的小 Git 仓库试第一句：「把 README 标题改成 Hello，不推送、不合并」。": "The desktop app starts Cairn and one runner on this machine, then signs in automatically. Try the first request in a small initialized Git repository: “Change the README title to Hello; do not push or merge.”",
  "第一件事": "First request",
  "把 README 标题改成 Hello，不推送、不合并": "Change the README title to Hello; do not push or merge",
  "复制": "Copy",
  "下载桌面端，server 和本机 Runner 一起启动。": "Download the desktop app; the server and local Runner start together.",
  "连接 ChatGPT / Codex 订阅，或自己的 API key。": "Connect a ChatGPT / Codex subscription or your own API key.",
  "选一个小仓库，发出第一件事，然后检查变化和测试结果。": "Choose a small repository, send the first request, then inspect the change and test results.",
  "桌面端已内置本地服务与执行器。": "The desktop app includes the local server and runner.",
  "去 GitHub 下载": "Download on GitHub",
  "自建 server 或增加 Runner 时，按文档用源码启动 server，再在每台执行机上安装 Runner。": "To self-host the server or add Runners, follow the docs to start the server from source and install a Runner on each execution machine.",
  "真实界面": "Real interface",
  "这些不是生成的假 UI，而是产品截图和真实 thread 证据。": "These are not generated fake UI mockups; they are product screenshots and real thread evidence.",
  "真实 thread": "Real thread",
  "Coordinator 在一个窗口里收束目标、thread 状态和真正需要你决定的事。": "The Coordinator brings goals, thread state and the decisions that truly need you into one window.",
  "关闭": "Close",
  "选择要检查的界面": "Choose an interface to inspect",
  "支持的平台": "Supported platforms",
  "一件事在 Cairn 里如何回到你面前": "How one piece of work comes back to you in Cairn",
  "Cairn 的核心承诺": "Cairn’s core promise",
  "Cairn 的学习机制": "Cairn’s learning mechanism",
  "Coordinator 连接多台执行机的示意图": "Diagram of one Coordinator connected to multiple execution machines",
  "MacBook 和 iPhone 上的 Cairn 真实界面": "The real Cairn interface on MacBook and iPhone",
  "MacBook 上的 Cairn 真实界面": "The real Cairn interface on MacBook",
  "iPhone 上的 Cairn 真实界面": "The real Cairn interface on iPhone",
  "干活中的 thread：搜索导出实现、读取开源项目、修改文件并运行测试": "A working thread: searching export implementations, reading open-source projects, editing files and running tests",
  "真实 thread 里的结果指标": "Result metrics from the real thread",
  "滚动叙事步骤": "Scroll narrative steps",
  "6 步": "6 steps",
  "文档介绍": "Introduction",
  "最新 release": "Latest release",
  "项目": "Project",
  "放大 MacBook 真实界面": "Inspect the real MacBook interface",
  "滚动经过时间线，真实 thread 会跟着定位。": "Scroll through the timeline and the real thread follows along.",
  "放大 iPhone 真实界面": "Inspect the real iPhone interface",
  "放大真实 thread": "Inspect the real thread",
  "点击图片放大，再点恢复": "Click the image to zoom in; click again to zoom out",
  "复制第一件事": "Copy the first request",
  "开源、可自托管、自我改进的 agent harness。代码 Apache-2.0，算力和凭据留在你自己的机器上。": "An open-source, self-hostable, self-improving agent harness. Apache-2.0 code; compute and credentials stay on your own machines.",
  "指南": "Guides",
  "自我改进": "Self-improvement",
  "本地隐私": "Local privacy",
  "多机器 Runner": "Multi-machine Runners",
  "手机审批": "Phone approvals"
};

export const runtimeCopy = {
  zh: {
  "learningContent": {
    "memory": {
      "title": "记住你纠正过的事",
      "body": "值得留下的纠正会变成记忆，并在下一次相关任务开始时自动进入上下文。你说过一遍的事，不应该再说第二遍。",
      "rows": [
        [
          "你纠正过一次",
          "测试要覆盖这些文件和场景"
        ],
        [
          "下次相关任务",
          "开工前这条约束已经进入上下文"
        ]
      ]
    },
    "check": {
      "title": "同一个错再犯，就加一道检查",
      "body": "同一个错第二次出现时，agent 会指回那条规则，提议建一个仓库检查任务。你不点头，它不会自己装。",
      "rows": [
        [
          "第二次复发",
          "agent 指回已保存的规则，提议建仓库检查"
        ],
        [
          "你点头以后",
          "检查进入仓库，之后反复生效"
        ]
      ]
    },
    "retry": {
      "title": "失败会进入下一次重试",
      "body": "失败原因、被驳回的改动和验证结果会写进下一次尝试。重试不是从零再来，而是带着上一轮教训继续。",
      "rows": [
        [
          "第一轮失败",
          "失败原因、被驳回的改动和验证结果被记录下来"
        ],
        [
          "下一次重试",
          "不是从零再来，而是带着上一轮教训继续"
        ]
      ]
    }
  },
  "captions": {
    "memory": [
      "纠正沉积为记忆",
      "分散输入开始留下可召回的形状"
    ],
    "check": [
      "重复问题凝固成检查",
      "软记忆变硬，挡住同一个错第三次发生"
    ],
    "retry": [
      "失败进入下一次尝试",
      "上一轮教训沿着闭环回到新的上下文"
    ]
  },
  "machineInfo": {
    "coordinator": [
      "Coordinator 是唯一协调点",
      "它决定哪个 thread 去哪台机器；Runner 只执行，不互相协调。"
    ],
    "desktop": [
      "桌面 Runner 在本机执行",
      "代码、浏览器和开发仓库都在手边，适合日常修改和需要本机上下文的任务。"
    ],
    "home": [
      "家用服务器适合一直开着",
      "长任务、定时任务和夜间重试可以离开笔记本继续跑。"
    ],
    "vps": [
      "VPS Runner 适合远端执行",
      "适合长时间计算或接近部署环境验证；代码和凭据边界由你自己的部署决定。"
    ]
  },
  "copied": "已复制",
  "copyFailed": "复制失败",
  "shotData": {
    "laptop": [
      "/img/home/laptop.avif",
      "MacBook 上的 Cairn 真实界面",
      "Coordinator 在一个窗口里收束目标、thread 状态和真正需要你决定的事。"
    ],
    "phone": [
      "/img/home/phone.avif",
      "iPhone 上的 Cairn 真实界面",
      "同一件事可以在手机上看进展；只有需要你决定时才打断你。"
    ],
    "thread": [
      "/img/home/work-zh-light.avif",
      "真实 thread：订单导出改成流式",
      "真实 thread 里包含读源码、修改文件、测试和结果指标；不是为官网摆拍的示意图。"
    ]
  },
  "storyData": [
    [
      "先让事情在后台跑。",
      "你交代目标以后，研究、修改和测试分别在独立 thread 里发生。它们不需要一直占用你的注意力。"
    ],
    [
      "经验在过程里沉积。",
      "纠正不只是一条消息。它变成记忆；重复问题再变硬成检查；失败原因进入下一次重试。"
    ],
    [
      "最后回来的不是噪音，是决定。",
      "Cairn 把过程和证据收束起来。真正需要你拍板时，问题、选项、证据和推荐一起出现。"
    ]
  ]
},
  en: {
  "learningContent": {
    "memory": {
      "title": "Remember what you corrected",
      "body": "Corrections worth keeping become memory and automatically enter the context when the next related task starts. What you have said once should not need to be said twice.",
      "rows": [
        [
          "You corrected it once",
          "Tests must cover these files and cases"
        ],
        [
          "Next related task",
          "The constraint is already in context before work starts"
        ]
      ]
    },
    "check": {
      "title": "Repeat the mistake, and a check is proposed",
      "body": "When the same mistake appears a second time, the agent points back to the saved rule and proposes a repository check task. It is not installed unless you approve.",
      "rows": [
        [
          "Second recurrence",
          "The agent recalls the saved rule and proposes a repository check"
        ],
        [
          "After your yes",
          "The check enters the repository and keeps working"
        ]
      ]
    },
    "retry": {
      "title": "Failures enter the next retry",
      "body": "Failure reasons, rejected changes and verification results are written into the next attempt. A retry does not start from zero; it continues with the lesson from the last round.",
      "rows": [
        [
          "First failed round",
          "Failure reasons, rejected changes and verification results are recorded"
        ],
        [
          "Next retry",
          "It continues with the previous lesson instead of starting over"
        ]
      ]
    }
  },
  "captions": {
    "memory": [
      "Corrections settle into memory",
      "Scattered input begins to form something recallable"
    ],
    "check": [
      "Repeated problems solidify into checks",
      "Soft memory hardens and blocks the same mistake a third time"
    ],
    "retry": [
      "Failure enters the next attempt",
      "The previous lesson travels back into the new context"
    ]
  },
  "machineInfo": {
    "coordinator": [
      "The Coordinator is the single point of coordination",
      "It decides which thread goes to which machine; Runners execute and never coordinate with one another."
    ],
    "desktop": [
      "The desktop Runner executes locally",
      "Code, browser state and development repositories are close at hand for everyday edits and machine-specific context."
    ],
    "home": [
      "A home server can stay always on",
      "Long tasks, schedules and overnight retries can keep running after the laptop closes."
    ],
    "vps": [
      "A VPS Runner executes remotely",
      "Useful for long-running compute or verification close to the deployment environment; code and credential boundaries remain controlled by your deployment."
    ]
  },
  "copied": "Copied",
  "copyFailed": "Copy failed",
  "shotData": {
    "laptop": [
      "/img/home/laptop-en.avif",
      "The real Cairn interface on MacBook",
      "The Coordinator brings goals, thread state and the decisions that truly need you into one window."
    ],
    "phone": [
      "/img/home/phone-en.avif",
      "The real Cairn interface on iPhone",
      "You can follow the same work from your phone; it interrupts only when your decision is needed."
    ],
    "thread": [
      "/img/home/work-en-light.avif",
      "Real thread: making order export streaming",
      "The real thread includes source reading, file edits, tests and result metrics; it is not a staged marketing diagram."
    ]
  },
  "storyData": [
    [
      "First, let the work run in the background.",
      "After you hand over the goal, research, edits and tests happen in separate threads. They do not need to hold your attention."
    ],
    [
      "Experience settles along the way.",
      "A correction is not just a message. It becomes memory; repeated problems harden into checks; failure reasons enter the next retry."
    ],
    [
      "What returns is not noise, but a decision.",
      "Cairn compresses the process and evidence. When something truly needs your judgment, the question, options, evidence and recommendation arrive together."
    ]
  ]
},
} as const;
