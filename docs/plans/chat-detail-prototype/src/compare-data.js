/* ============================================================================
 * 7 Concrete UX / Layout Optimizations (O1–O7) — Bilingual Evidence Catalog
 * ============================================================================ */

window.COMPARE_OPTIMIZATIONS = [
  {
    id: "O1",
    scenario: "direct",
    shortZh: "三端顶部栏差异化",
    shortEn: "3-Shell Top Bars",
    titleZh: "O1 · 三端顶部栏差异化减负（桌面 Tauri / 网页 Web / 移动 56px）",
    titleEn: "O1 · Platform-Native Top Bars Across Desktop, Web & Mobile",
    beforeZh:
      "桌面 Tauri 全局 40px 顶栏塞入 20+ 控件把标题挤碎；网页 Web 虽无全局顶栏但三列各自 40px 顶栏均超载（左栏重复标题、中栏 12 控件挤占）；移动 56px 顶栏 4 图标压窄标题至 ~72px。",
    beforeEn:
      "Tauri global 40px bar crams 20+ controls; Web inline 3-column headers overload center & duplicate left header; Mobile 56px bar leaves only ~72px for title.",
    afterZh:
      "按端各司其职：① Tauri 桌面：40px 全局投射栏收敛溯源为「⑂ 溯源 · N」+ 会话「⋯」；② Web 网页：保留无全局顶栏，左栏去冗余标题、中栏精简行内顶栏；③ 移动：56px 顶栏 3 图标→2 图标，释放 +68px 标题宽度。",
    afterEn:
      "Tailored per shell: (1) Tauri global projected bar with single Lineage pill; (2) Web browser zero-global-bar with lean inline column headers; (3) Mobile 56px bar cuts right icons 3→2 (+68px title).",
    metricZh: "三端原生对齐 · 标题可读宽 +2.4× · 顶栏控件 −45%",
    metricEn: "3-shell native · Title width +2.4× · Controls −45%",
  },
  {
    id: "O2",
    scenario: "streaming",
    shortZh: "底部轻量收敛",
    shortEn: "Calm Bottom Stack",
    titleZh: "O2 · 保持沉静原生输入框，仅做无痕高度收敛",
    titleEn: "O2 · Keep Native Calm Composer, Trim Redundant Vertical Stack",
    beforeZh:
      "空闲态 3 行追问建议 + 独立 Skills 行吃掉 ~126px；流式审批态叠加上独立 RunStatusBar + 审批卡后占屏 >52%，看不到上方工具上下文。",
    beforeEn:
      "3 stacked follow-up rows + separate skill row eat ~126px; during streaming approval, stacked RunStatus + DecisionDock consume >52% height.",
    afterZh:
      "保留 Cognia 原生沉静输入框不做花哨改造：追问收敛为 1 行轻量建议（可点 1/3 切换，无横滑截断），技能收进底部工具栏轻角标；审批态将运行状态静谧融入审批卡顶行 + 单行 Steer 输入。",
    afterEn:
      "Preserve Cognia's native quiet composer: collapse 3 follow-ups to 1 clean inline line (1/3 cycler, zero clipping), tuck skills into footer, and fuse Run telemetry into DecisionDock header.",
    metricZh: "常规态释放 +96px · 审批态释放 +150px · 零截断杂乱",
    metricEn: "+96px idle · +150px approval · zero clipped pills",
  },
  {
    id: "O3",
    scenario: "direct",
    shortZh: "过程读折写显 (主流Agent)",
    shortEn: "Read-Fold / Edit-Show",
    titleZh: "O3 · 对齐 Cursor / Claude Code / Codex：读操作折叠，文件改动轻显",
    titleEn:
      "O3 · Industry Agent Pattern (Cursor / Claude / Codex): Fold Reads, Show Edits Quietly",
    beforeZh:
      "已完成回复上方的 Reasoning、ToolGroup、Subagent、Verdict 默认多层嵌套展开（占 180–210px），把正文挤出首屏；若强行全藏进一条汇总卡片，又会让用户看不到改了哪些文件。",
    beforeEn:
      "Settled Reasoning, ToolGroup, Subagent, and Verdict stack ~200px vertically; hiding everything behind a metric pill bar feels artificial and obscures edited files.",
    afterZh:
      "采用主流 Coding Agent 经过验证的极简分层：① 思考与只读探索（Read/Grep/Scout/Test）折叠为 1 行无框静谧文字「已探索 2 个文件，运行 1 条命令 ›」（点击展开完整 Markdown 思考与日志）；② 真实文件修改保留 1 行无框轻提示「✎ message-list.tsx  +38 −14」（点击直看 Diff）。零卡片边框、零胶囊堆砌。",
    afterEn:
      "Follow the proven Cursor/Claude/Codex hierarchy: (1) fold thinking & read-only exploration into one quiet borderless line ('Explored 2 files, ran 1 command ›'); (2) surface actual file mutations as one quiet line ('✎ message-list.tsx +38 −14'). Zero boxes or pill clutter.",
    metricZh: "零多余边框噪音 · 既省 140px 空间又不错过文件改动",
    metricEn: "Zero box clutter · Saves 140px while keeping edits visible",
  },
  {
    id: "O4",
    scenario: "direct",
    shortZh: "Codex 上下文摘要侧栏",
    shortEn: "Codex Summary & Context",
    titleZh:
      "O4 · Codex 风格右侧 Summary 侧栏（上下文拆分 · 任务进度 · 变更 · 运行环境）⇄ 浮卡双态",
    titleEn:
      "O4 · Rich Codex Summary Sidebar (Context Breakdown · Progress · Changes · Env) ⇄ Popover",
    beforeZh:
      "上下文拆分藏在底部 hover 浮层里；会话任务进度、文件改动、加载的技能与 MCP 散落四周；1440px 下浮动摘要卡直接遮住右侧消息气泡。",
    beforeEn:
      "Context breakdown is buried in a hover card; progress, diffs, skills & MCP are scattered; the floating card overlaps messages at 1440px.",
    afterZh:
      "完全复用 Cognia 真实数据模型（lib/usage/context-breakdown.ts + useSessionTasks + useSessionResourceChanges + MCP/Skills）：右侧工作台收起时停靠为 280px Codex 风格 Summary 侧栏，展示可展开的「上下文 Token 拆分与自动压缩阈值 / 任务进度 / 多仓代码变更 / 子代理 / 产物 / 来源 / 运行环境（沙箱·技能·MCP）」；右侧产物展开时自动让位退回标题栏浮卡。",
    afterEn:
      "Backed by Cognia's real data models: docks as a calm 280px Codex-style Summary sidebar when Workbench is collapsed—surfacing expandable Context Window Breakdown + Auto-compact threshold, Progress checklist, multi-repo Changes, Subagents, Artifacts, Sources, and Environment (Sandbox · Skills · MCP)—and falls back to the header popover card when Workbench opens.",
    metricZh: "0px 遮挡 · 7 类核心会话情报一栏可见 · 渐进展开零臃肿",
    metricEn: "0px overlap · 7 real session facets · Progressive disclosure",
  },
  {
    id: "O5",
    scenario: "direct",
    shortZh: "侧栏去框极简",
    shortEn: "Codex-Calm Sidebar",
    titleZh: "O5 · 侧栏参考 Codex 极简排版（去 3 层方框堆砌，回归无框轻交互）",
    titleEn: "O5 · Codex-Style Minimal Left Sidebar (Flat Ghost New Chat, Zero Stacked Boxes)",
    beforeZh:
      "搜索框右侧硬挤 5 个等大 24px 灰图标，新建对话被淹没；底部又叠一层药丸筛选条，顶部视觉发碎。",
    beforeEn:
      "Five tiny identical icons crowd beside search, burying New Chat above another filter pill bar.",
    afterZh:
      "拒绝白底大按钮与灰底分段条的「三层方框堆砌」：参考 Codex 改为纯粹的无框轻交互行「✎ 新建对话」，顶部仅保留安静的「筛选 ≡」「搜索 🔍」两个图标（点击按需展开搜索/筛选）。",
    afterEn:
      "Eliminate stacked chrome boxes: flat borderless ghost 'New chat' row + two quiet top icons (Filter ≡, Search 🔍) matching Codex's calm hierarchy.",
    metricZh: "顶部杂散图标 5 → 2 · 消除多层灰框压迫感",
    metricEn: "Top micro-icons 5 → 2 · Calm box-free hierarchy",
  },
  {
    id: "O6",
    scenario: "direct",
    shortZh: "工作台去双轨 +48px",
    shortEn: "Quiet Single-Rail WB",
    titleZh: "O6 · 右侧工作台去除 48px 竖轨，顶栏精简为 3 静谧标签 + ⋯",
    titleEn: "O6 · Remove 48px Vertical Rail & Keep Workbench Header Ultra-Quiet",
    beforeZh: "48px 无字图标竖轨与顶部横签双导航冗余，挤占 48px 画布且后 4 个面板全靠猜图标。",
    beforeEn:
      "Redundant 48px unlabeled vertical icon rail duplicates top tabs and steals 48px width.",
    afterZh:
      "彻底移除左侧 48px 竖轨，顶栏仅留 3 个素净文字签（产物 · 变更 · 文件）+ 安静的「⋯」展开全部面板（来源/计划/旁支/用量/团队/记忆/日志），不往顶栏塞彩色数字。",
    afterEn:
      "Drop the 48px rail and keep 3 clean monochrome tabs (Artifacts · Changes · Files) + quiet '⋯' menu for the rest — +48px width with zero header clutter.",
    metricZh: "画布宽 +48px (+13%) · 素净克制无噪音",
    metricEn: "+48px (+13%) width · Calm monochrome tabs",
  },
  {
    id: "O7",
    scenario: "mobile",
    shortZh: "移动端 390px 优化",
    shortEn: "Mobile 390px UX",
    titleZh: "O7 · 移动端 390px 顶栏 3→2 图标 + 轻量单行底部",
    titleEn: "O7 · Mobile 390px Lean Top Bar & +115px Reading Viewport",
    beforeZh: "390px 屏上右侧 3 图标压缩标题，底部 3 行追问 + 2 行 Skills 吃掉 45% 屏高。",
    beforeEn: "3 top-right icons crush mobile title; stacked follow-ups + skills eat ~45% height.",
    afterZh:
      "顶栏精简为「✎ + ⋮」释放 +68px 标题宽度，底部保留 1 行静谧追问与原生胶囊输入框 + 轻触发模型选单。",
    afterEn:
      "2 top-right icons (+68px title), 1 quiet follow-up line, clean pill composer with 1-tap model sheet.",
    metricZh: "标题 +68px · 可读视口 +115px",
    metricEn: "+68px title · +115px readable transcript",
  },
  {
    id: "O8",
    scenario: "direct",
    shortZh: "来源融进消息工具栏",
    shortEn: "Toolbar Sources",
    titleZh: "O8 · 将来源引用无缝收进每条消息底部的操作工具栏（零独立怪异横排）",
    titleEn: "O8 · Integrate Sources Directly Inside the Message Action Toolbar",
    beforeZh:
      "展开「引用了 4 条来源」会在消息下方撑开一个巨大嵌套框（4 张竖排高卡 + 无意义的 0.98/0.94 向量分数）；单独放在消息外的一排大胶囊同样显得多余突兀。",
    beforeEn:
      "Expanding '4 sources' dumps a heavy nested box with raw 0.98/0.94 floats — and putting a separate standalone row of pills outside the message still adds visual clutter.",
    afterZh:
      "直接融入每条助手消息已有的底部操作工具栏：[复制][重生成][回复][分支][书签][⋯] │ [● ● 4 来源] …… 14:23 · 6.4s ⓘ。不增加任何独立行！点击「4 来源」弹出干净浮层（引文摘录 + 打开文件 + 记忆「有帮助/过时/归档」+ 一键在右侧面板查看）。",
    afterEn:
      "Place a quiet '[●● 4 Sources]' trigger right inside the assistant message's existing action bar beside Copy/Regen/Bookmark — zero extra rows! Clicking opens a sleek quote & labeled feedback popover.",
    metricZh: "消息区零额外占用行 · 高度 −100% · 一键浮层直查",
    metricEn: "0 extra rows in transcript · Clean on-demand popover",
  },
]
