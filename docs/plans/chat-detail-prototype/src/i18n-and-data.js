/* ============================================================================
 * Cognia Conversation Detail Page — Bilingual i18n & Realistic Dataset
 * Sourced from i18n/messages/{zh-CN,en}/{chat,desktop,conversations}.json
 * ============================================================================ */

window.escapeHtml = function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/* Lightweight XSS-safe Markdown renderer matching Cognia's Streamdown in ReasoningToolRow */
window.renderSimpleMarkdown = function renderSimpleMarkdown(raw) {
  const inline = (line) =>
    window
      .escapeHtml(line)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")

  const lines = String(raw || "").split("\n")
  const out = []
  let listType = null
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`)
      listType = null
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      closeList()
      continue
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/)
    if (hMatch) {
      closeList()
      const lvl = Math.min(4, hMatch[1].length + 2)
      out.push(`<h${lvl}>${inline(hMatch[2])}</h${lvl}>`)
      continue
    }
    const olMatch = line.match(/^\d+\.\s+(.+)$/)
    if (olMatch) {
      if (listType !== "ol") {
        closeList()
        listType = "ol"
        out.push("<ol>")
      }
      out.push(`<li>${inline(olMatch[1])}</li>`)
      continue
    }
    const ulMatch = line.match(/^[-*]\s+(.+)$/)
    if (ulMatch) {
      if (listType !== "ul") {
        closeList()
        listType = "ul"
        out.push("<ul>")
      }
      out.push(`<li>${inline(ulMatch[1])}</li>`)
      continue
    }
    closeList()
    out.push(`<p>${inline(line)}</p>`)
  }
  closeList()
  return out.join("")
}

window.CHAT_I18N = {
  zh: {
    protoTitle: "Cognia 对话详情页",
    protoTag: "1:1 复刻",
    hideProtoBar: "隐藏顶栏",
    showProtoBar: "原型控制",
    shellTauri: "Tauri 桌面壳",
    shellWeb: "Web 壳",
    scenarios: {
      direct: "主对话（富内容）",
      streaming: "流式 + 审批/排队",
      plan: "计划模式 + 审批",
      team: "团队评审室",
      archived: "归档 + 诊断",
      split: "双栏分屏",
      welcome: "欢迎 / 空状态",
      mobile: "移动端 (390px)",
    },
    titleBar: {
      searchPlaceholder: "搜索对话、消息、命令…",
      back: "后退",
      forward: "前进",
      togglePrimary: "折叠/展开左侧对话栏 (⌘B)",
      togglePanel: "切换底部终端面板 (Ctrl+`)",
      toggleSecondary: "切换右侧上下文工作台",
      viewsMenu: "视图菜单",
      guildRail: "导航栏 (Guild Rail)",
      primarySidebar: "左侧对话栏",
      secondarySidebar: "右侧上下文工作台",
      bottomPanel: "底部终端面板",
      statusBar: "底部状态栏",
      zoom: "缩放",
      openInCodex: "在外部 Codex App 打开",
      shareExport: "分享与导出",
      splitView: "分屏并行查看",
      exitSplit: "退出分屏",
      sessionSummary: "对话摘要卡片",
    },
    rail: {
      workspace: "工作区：cognia-next",
      conversations: "对话",
      canvas: "画布",
      inbox: "收件箱",
      workflows: "工作流",
      projects: "项目",
      memory: "记忆",
      agents: "智能体",
      more: "更多功能",
      account: "账号：Alex Chen (Pro)",
      settings: "设置",
    },
    sidebar: {
      title: "对话",
      searchPlaceholder: "搜索对话…",
      newChat: "新建对话",
      newFolder: "新建文件夹",
      archivedToggle: "已归档",
      multiSelect: "批量选择",
      displayOptions: "显示选项",
      filterAll: "全部",
      filterRunning: "运行中",
      filterUnread: "未读",
      filterTeams: "团队",
      pinned: "置顶",
      folders: "文件夹",
      teams: "团队协作室",
      today: "今天",
      yesterday: "昨天",
      prev7: "过去 7 天",
      archived: "已归档对话",
      bulkSelected: "已选 {n} 项",
      bulkPin: "置顶",
      bulkArchive: "归档",
      bulkDelete: "删除",
      bulkCancel: "取消",
      rowRename: "重命名",
      rowPin: "置顶 / 取消置顶",
      rowBranch: "分支对话…",
      rowSplit: "在右侧分屏打开",
      rowArchive: "归档",
      rowDelete: "删除对话",
    },
    header: {
      branchedFrom: "分叉自",
      childBranches: "{n} 个分支",
      backlinks: "被 {n} 个对话引用",
      imported: "导入自 Claude Code",
      scheduled: "定时任务触发",
    },
    summary: {
      progress: "执行进度",
      needsYou: "需要你确认",
      changes: "文件变更",
      artifacts: "产物",
      sources: "来源与引用",
      viewAllSources: "查看全部来源",
      sharing: "共享范围",
      private: "仅自己可见",
      sharedTeam: "已共享 · 3 位成员",
      openOverview: "在右侧工作台展开详情",
      sessionSettings: "对话设置",
      hideFloat: "收起浮动卡片",
    },
    transcript: {
      unreadDivider: "以下为新消息",
      compactBoundary: "上下文已压缩",
      compactUndo: "撤销压缩",
      workedFor: "已运行 {duration} · {tools} 次工具调用",
      thoughtFor: "思考了 {duration}",
      thinkingLive: "正在深度思考…",
      toolGroupSummary: "{n} 次工具调用",
      expandAll: "全部展开",
      collapseAll: "全部折叠",
      readOnly: "只读",
      writeCapable: "可修改",
      openInWorkbench: "在工作台打开",
      openTranscript: "查看完整轨迹",
      viewPreview: "预览",
      viewSource: "源码",
      enlarge: "放大",
      shrink: "还原",
      copy: "复制",
      copied: "已复制",
      download: "下载",
      sourcesTitle: "引用了 {n} 条来源",
      verdictPassed: "验证通过",
      verdictFailed: "验证失败",
      jumpToBottom: "回到底部",
      jumpNewMsg: "有新回复",
      timelineTitle: "对话时间轴",
      timelineBookmarksOnly: "仅看书签",
      searchPlaceholder: "在当前对话中查找…",
      actions: {
        copy: "复制",
        regenerate: "重新生成",
        edit: "编辑",
        reply: "引用回复",
        branch: "从此处分支",
        bookmark: "书签",
        readAloud: "朗读",
        select: "多选消息",
        rewind: "恢复此检查点文件",
        saveMemory: "存为记忆",
        more: "更多操作",
      },
      metaTitle: "消息元数据",
      metaModel: "模型",
      metaProvider: "服务商",
      metaDuration: "耗时",
      metaUsage: "Token 用量",
      metaCost: "本次费用",
      metaFinish: "结束状态",
      multiSelectCount: "已选中 {n} 条消息",
      multiCopy: "合并复制",
      multiBranch: "提取为新分支",
      multiExport: "导出所选",
      multiCancel: "退出多选",
    },
    banners: {
      archivedTitle: "此对话已归档",
      archivedBody: "归档于 3 天前。发送新消息会自动取消归档，或点击右侧按钮立即恢复。",
      unarchive: "取消归档",
      diagTitle: "模型服务商触发速率限制 (HTTP 429)",
      diagBody:
        "Anthropic API 返回 `rate_limit_error`：当前分钟输入 Token 配额已用尽。建议等待 20 秒后重试，或切换至备用网关路由。",
      diagRetry: "立即重试",
      diagSettings: "打开服务商设置",
      diagLogs: "查看运行日志",
      diagDismiss: "忽略",
    },
    plan: {
      banner: "计划模式已开启 — Agent 仅做只读探索与方案设计，不会修改文件",
      writePlan: "撰写计划",
      cardTitle: "执行计划待确认 · ADR-0278 端到端同步协议",
      approve: "批准并开始执行",
      keepPlanning: "继续完善计划",
      reject: "拒绝计划",
      feedbackPlaceholder: "补充修改意见或约束条件（回车发送）…",
      openInPanel: "在工作台查看",
    },
    decision: {
      waitingApproval: "等待工具批准",
      destructive: "高风险操作",
      askUserTitle: "Agent 有个问题需要你确认",
      allowOnce: "允许本次",
      allowAlways: "本会话总是允许",
      deny: "拒绝",
      denyWithReason: "附理由拒绝",
      denyReasonPlaceholder: "说明拒绝原因或替代指令…",
      collapse: "折叠",
      expand: "展开详情",
      submitAnswer: "提交回答",
      dismiss: "忽略",
      switchToAsk: "切换查看 AskUser 卡片",
      switchToApproval: "切换回工具审批",
    },
    runStatus: {
      running: "正在执行",
      tasks: "任务 2/4",
      queuedSteer: "{n} 条待插队指令",
      steerNow: "立即插队",
    },
    composer: {
      placeholder: "输入消息，输入 / 调用命令，@ 引用文件或智能体…",
      placeholderPlan: "在计划模式下描述需求或修改方案…",
      placeholderStreaming: "输入下一条指令以插队引导 (Steer) 或加入队列…",
      enhance: "提示词优化",
      saveTemplate: "存为模板",
      paramPreview: "参数预览",
      attach: "添加附件与能力",
      voice: "语音输入",
      listening: "正在聆听…",
      send: "发送",
      stop: "停止生成",
      steer: "插队引导",
      queue: "加入队列",
      stopAndSend: "中断并立即发送",
      model: "模型",
      effort: "思考深度",
      effortFaster: "更快",
      effortSmarter: "更强",
      effortAuto: "自动",
      permDefault: "默认权限",
      permAcceptEdits: "自动接受编辑",
      permPlan: "计划模式",
      sandboxOs: "OS 沙箱",
      more: "更多",
      contextTitle: "上下文窗口用量",
      contextLatest: "最近一轮",
      contextSession: "会话累计",
      contextDetail: "Token 构成明细",
      compactNow: "立即压缩上下文",
      viewFullUsage: "查看完整用量分析",
      attachGroups: {
        add: "添加内容",
        turn: "本轮能力",
        extend: "扩展与命令",
      },
      attachItems: {
        file: "上传文件 / 图片",
        folder: "附加本地目录",
        screenshot: "截取屏幕画面",
        cloudDocs: "云文档 (Lark / Notion)",
        planMode: "计划模式 (只读规划)",
        webSearch: "联网搜索",
        goal: "设定会话目标 (/goal)",
        slash: "斜杠命令列表 (/)",
        mcp: "MCP 外部工具 (4 已连接)",
      },
      helperSend: "Enter 发送 · Shift+Enter 换行",
      helperDrop: "拖放文件或图片到此",
      helperPrefixes: "试试 / 命令 · @ 引用 · # 记忆 · ! 终端",
    },
    workbench: {
      title: "上下文工作台",
      narrow: "标准宽度 (45%)",
      wide: "宽屏模式 (65%)",
      focus: "专注全屏模式",
      close: "收起工作台",
      panels: {
        artifacts: "产物",
        changes: "变更 Diff",
        workspace: "工作区文件",
        runContext: "执行计划",
        sources: "引用来源",
        sidechat: "旁支对话",
        usage: "用量分析",
        teamMembers: "团队成员",
        memory: "关联记忆",
        logs: "运行日志",
      },
    },
    welcome: {
      minimal: "极简",
      rich: "丰富",
      greeting: "下午好，Alex",
      dateline: "2026年12月19日 · 星期六 · 2 个后台任务完成 · 1 条待确认",
      starters: [
        "审查当前分支的改动并找出潜在回归风险",
        "为聊天流虚拟滚动编写性能基准与优化方案",
        "整理本周多设备同步的 ADR-0278 设计文档",
        "分析最近的 E2E 失败日志并定位根因",
      ],
    },
    statusBar: {
      online: "在线",
      synced: "已同步 · 2分钟前",
      notifications: "通知",
      attention: "待处理",
      jobs: "2 运行中",
      threads: "2 子代理",
      todayUsage: "今日 142k · $0.38",
      quota: "配额 68%",
    },
    dialogs: {
      cmdPlaceholder: "搜索全部对话、消息、斜杠命令、页面或知识库…",
      cmdScopes: ["全部", "对话", "消息", "命令", "页面", "成员", "资料库"],
      settingsTitle: "对话设置",
      settingsDesc: "配置当前会话的模型、运行时、权限、执行工作区与消息排版覆盖。",
      exportTitle: "导出与分享对话",
      exportDesc: "导出为多种格式，或生成可公开访问的交互分享页。",
      branchTitle: "分支对话",
      branchDesc: "从当前位置派生新对话或右侧旁支，原对话保持完整不变。",
      checkpointTitle: "恢复文件检查点",
      checkpointDesc: "将工作区文件回滚到此消息执行前的状态（Dry-run 影响预览）。",
      enhanceTitle: "提示词智能优化",
      enhanceDesc: "自动补充上下文结构、约束条件与验收标准。",
      cancel: "取消",
      confirm: "确认",
      apply: "应用",
      exportBtn: "导出文件",
    },
  },
  en: {
    protoTitle: "Cognia Chat Detail",
    protoTag: "1:1 Replica",
    hideProtoBar: "Hide Bar",
    showProtoBar: "Prototype Bar",
    shellTauri: "Tauri Desktop",
    shellWeb: "Web Shell",
    scenarios: {
      direct: "Rich Chat",
      streaming: "Live + Approval",
      plan: "Plan Mode",
      team: "Team Room",
      archived: "Archived + Error",
      split: "Split Pane",
      welcome: "Welcome",
      mobile: "Mobile (390px)",
    },
    titleBar: {
      searchPlaceholder: "Search chats, messages, commands…",
      back: "Back",
      forward: "Forward",
      togglePrimary: "Toggle Primary Side Bar (⌘B)",
      togglePanel: "Toggle Bottom Terminal Panel (Ctrl+`)",
      toggleSecondary: "Toggle Right Context Workbench",
      viewsMenu: "Views Menu",
      guildRail: "Guild Rail",
      primarySidebar: "Primary Side Bar",
      secondarySidebar: "Secondary Side Bar",
      bottomPanel: "Terminal Panel",
      statusBar: "Status Bar",
      zoom: "Zoom",
      openInCodex: "Open in Codex App",
      shareExport: "Share & Export",
      splitView: "Split View",
      exitSplit: "Exit Split View",
      sessionSummary: "Session Summary Card",
    },
    rail: {
      workspace: "Workspace: cognia-next",
      conversations: "Conversations",
      canvas: "Canvas",
      inbox: "Inbox",
      workflows: "Workflows",
      projects: "Projects",
      memory: "Memory",
      agents: "Agents",
      more: "More features",
      account: "Account: Alex Chen (Pro)",
      settings: "Settings",
    },
    sidebar: {
      title: "Conversations",
      searchPlaceholder: "Search conversations…",
      newChat: "New conversation",
      newFolder: "New folder",
      archivedToggle: "Archived",
      multiSelect: "Select conversations",
      displayOptions: "Display options",
      filterAll: "All",
      filterRunning: "Running",
      filterUnread: "Unread",
      filterTeams: "Teams",
      pinned: "Pinned",
      folders: "Folders",
      teams: "Team Rooms",
      today: "Today",
      yesterday: "Yesterday",
      prev7: "Previous 7 Days",
      archived: "Archived",
      bulkSelected: "{n} selected",
      bulkPin: "Pin",
      bulkArchive: "Archive",
      bulkDelete: "Delete",
      bulkCancel: "Cancel",
      rowRename: "Rename",
      rowPin: "Pin / Unpin",
      rowBranch: "Branch conversation…",
      rowSplit: "Open in split view",
      rowArchive: "Archive",
      rowDelete: "Delete conversation",
    },
    header: {
      branchedFrom: "Branched from",
      childBranches: "{n} branches",
      backlinks: "Cited by {n} chats",
      imported: "Imported from Claude Code",
      scheduled: "Scheduled run",
    },
    summary: {
      progress: "Progress",
      needsYou: "Needs you",
      changes: "Changes",
      artifacts: "Artifacts",
      sources: "Sources",
      viewAllSources: "View all sources",
      sharing: "Sharing",
      private: "Private",
      sharedTeam: "Shared · 3 members",
      openOverview: "View details in workbench",
      sessionSettings: "Session settings",
      hideFloat: "Unpin floating card",
    },
    transcript: {
      unreadDivider: "New messages",
      compactBoundary: "Context compacted",
      compactUndo: "Undo",
      workedFor: "Worked for {duration} · {tools} tool calls",
      thoughtFor: "Thought for {duration}",
      thinkingLive: "Thinking deeply…",
      toolGroupSummary: "{n} tool calls",
      expandAll: "Expand all",
      collapseAll: "Collapse all",
      readOnly: "Read-only",
      writeCapable: "Write-capable",
      openInWorkbench: "Open in workbench",
      openTranscript: "Open transcript",
      viewPreview: "Preview",
      viewSource: "Source",
      enlarge: "Enlarge",
      shrink: "Shrink",
      copy: "Copy",
      copied: "Copied",
      download: "Download",
      sourcesTitle: "{n} sources cited",
      verdictPassed: "Verification passed",
      verdictFailed: "Verification failed",
      jumpToBottom: "Scroll to bottom",
      jumpNewMsg: "New messages",
      timelineTitle: "Conversation Timeline",
      timelineBookmarksOnly: "Bookmarks only",
      searchPlaceholder: "Find in conversation…",
      actions: {
        copy: "Copy",
        regenerate: "Regenerate",
        edit: "Edit",
        reply: "Reply",
        branch: "Branch from here",
        bookmark: "Bookmark",
        readAloud: "Read aloud",
        select: "Select messages",
        rewind: "Restore checkpoint files",
        saveMemory: "Save as memory",
        more: "More actions",
      },
      metaTitle: "Message Metadata",
      metaModel: "Model",
      metaProvider: "Provider",
      metaDuration: "Duration",
      metaUsage: "Token Usage",
      metaCost: "Turn Cost",
      metaFinish: "Finish State",
      multiSelectCount: "{n} messages selected",
      multiCopy: "Copy combined",
      multiBranch: "Branch selected",
      multiExport: "Export selected",
      multiCancel: "Done",
    },
    banners: {
      archivedTitle: "This conversation is archived",
      archivedBody:
        "Archived 3 days ago. Sending a message unarchives it automatically, or click Unarchive now.",
      unarchive: "Unarchive",
      diagTitle: "Provider rate limit reached (HTTP 429)",
      diagBody:
        "Anthropic API returned `rate_limit_error`: input tokens per minute quota exhausted. Retry in 20s or switch to backup gateway route.",
      diagRetry: "Retry",
      diagSettings: "Open provider settings",
      diagLogs: "View logs",
      diagDismiss: "Dismiss",
    },
    plan: {
      banner: "Plan mode — read-only exploration and design; files will not be modified",
      writePlan: "Write a plan",
      cardTitle: "Plan awaiting approval · ADR-0278 E2E Sync Protocol",
      approve: "Approve & Execute",
      keepPlanning: "Keep Planning",
      reject: "Reject",
      feedbackPlaceholder: "Add feedback or constraints (Enter to send)…",
      openInPanel: "Open in panel",
    },
    decision: {
      waitingApproval: "Awaiting approval",
      destructive: "Destructive",
      askUserTitle: "Agent has a question",
      allowOnce: "Allow once",
      allowAlways: "Allow always",
      deny: "Deny",
      denyWithReason: "Deny with reason",
      denyReasonPlaceholder: "Explain why or suggest an alternative…",
      collapse: "Collapse",
      expand: "Expand",
      submitAnswer: "Submit",
      dismiss: "Dismiss",
      switchToAsk: "Preview AskUser Card",
      switchToApproval: "Back to Tool Approval",
    },
    runStatus: {
      running: "Running",
      tasks: "Tasks 2/4",
      queuedSteer: "{n} queued steer",
      steerNow: "Steer now",
    },
    composer: {
      placeholder: "Message Cognia… type / for commands, @ to mention files or agents",
      placeholderPlan: "Describe requirements or refine the plan…",
      placeholderStreaming: "Type a follow-up to Steer or Queue…",
      enhance: "Enhance prompt",
      saveTemplate: "Save as template",
      paramPreview: "Parameter preview",
      attach: "Attach & capabilities",
      voice: "Voice input",
      listening: "Listening…",
      send: "Send",
      stop: "Stop",
      steer: "Steer",
      queue: "Queue",
      stopAndSend: "Stop & Send",
      model: "Model",
      effort: "Effort",
      effortFaster: "Faster",
      effortSmarter: "Smarter",
      effortAuto: "Auto",
      permDefault: "Default",
      permAcceptEdits: "Accept edits",
      permPlan: "Plan mode",
      sandboxOs: "OS Sandbox",
      more: "More",
      contextTitle: "Context Window",
      contextLatest: "Latest turn",
      contextSession: "Session total",
      contextDetail: "Token breakdown",
      compactNow: "Compact now",
      viewFullUsage: "View full usage",
      attachGroups: {
        add: "Add",
        turn: "This Turn",
        extend: "Extend",
      },
      attachItems: {
        file: "Attach file / image",
        folder: "Attach local folder",
        screenshot: "Capture screenshot",
        cloudDocs: "Cloud Docs (Lark / Notion)",
        planMode: "Plan mode (read-only)",
        webSearch: "Web search",
        goal: "Set session goal (/goal)",
        slash: "Slash commands (/)",
        mcp: "External MCP services (4 connected)",
      },
      helperSend: "Enter to send · Shift+Enter for newline",
      helperDrop: "Drop files or images here",
      helperPrefixes: "Try / commands · @ mention · # memory · ! shell",
    },
    workbench: {
      title: "Context Workbench",
      narrow: "Narrow (45%)",
      wide: "Wide (65%)",
      focus: "Focus takeover",
      close: "Close workbench",
      panels: {
        artifacts: "Artifacts",
        changes: "Changes Diff",
        workspace: "Workspace",
        runContext: "Run & Plan",
        sources: "Sources",
        sidechat: "Aside Thread",
        usage: "Usage",
        teamMembers: "Team Members",
        memory: "Memory",
        logs: "Logs",
      },
    },
    welcome: {
      minimal: "Minimal",
      rich: "Rich",
      greeting: "Good afternoon, Alex",
      dateline: "Sat, Dec 19, 2026 · 2 background jobs done · 1 needs review",
      starters: [
        "Review current branch diff for regression risks",
        "Benchmark & optimize chat stream virtualization",
        "Draft ADR-0278 multi-device E2E sync specification",
        "Diagnose recent Playwright E2E failures from logs",
      ],
    },
    statusBar: {
      online: "Online",
      synced: "Synced · 2m ago",
      notifications: "Notifications",
      attention: "Attention",
      jobs: "2 running",
      threads: "2 threads",
      todayUsage: "Today 142k · $0.38",
      quota: "Quota 68%",
    },
    dialogs: {
      cmdPlaceholder: "Search all chats, messages, commands, pages, or library…",
      cmdScopes: ["All", "Chats", "Messages", "Commands", "Pages", "People", "Library"],
      settingsTitle: "Session Settings",
      settingsDesc:
        "Configure model, runtime target, permissions, workspace, and message display overrides.",
      exportTitle: "Export & Share Conversation",
      exportDesc: "Export into standard formats or publish an interactive share link.",
      branchTitle: "Branch Conversation",
      branchDesc: "Fork into a new standalone conversation or an aside in the right dock.",
      checkpointTitle: "Restore Checkpoint Files",
      checkpointDesc: "Rewind workspace files to their state before this turn (dry-run preview).",
      enhanceTitle: "Prompt Enhancement",
      enhanceDesc: "Structure context, constraints, and acceptance criteria automatically.",
      cancel: "Cancel",
      confirm: "Confirm",
      apply: "Apply",
      exportBtn: "Export",
    },
  },
}

window.CHAT_DATA = {
  ICON_DATA_URI: "",
  ARTIFACT_SOURCE: `export function VirtualizerPerfBenchmark() {
  const metrics = [
    { label: "Streaming FPS", before: 32, after: 60, unit: "fps" },
    { label: "Layout ms/s", before: 412, after: 28, unit: "ms" },
    { label: "Active DOM", before: 4820, after: 610, unit: "nodes" },
  ]
  return <PerfComparisonBars data={metrics} />
}`,
  workspaces: [
    {
      id: "cognia-next",
      name: "cognia-next",
      path: "~/Project/cognia-next",
      branch: "feat/chat-stream-v2",
    },
    {
      id: "cognia-services",
      name: "cognia-services",
      path: "~/Project/cognia-services",
      branch: "main",
    },
    {
      id: "cognia-plugins",
      name: "cognia-plugins",
      path: "~/Project/cognia-plugins",
      branch: "release/v2.8",
    },
  ],
  palettePages: [
    {
      titleZh: "对话管理 (/conversations)",
      titleEn: "Conversations (/conversations)",
      path: "/conversations",
    },
    { titleZh: "工作流编辑器 (/workflows)", titleEn: "Workflows (/workflows)", path: "/workflows" },
    { titleZh: "记忆库 (/memory)", titleEn: "Memory (/memory)", path: "/memory" },
    { titleZh: "智能体控制台 (/agents)", titleEn: "Agents Console (/agents)", path: "/agents" },
    { titleZh: "偏好与外观设置 (/settings)", titleEn: "Settings (/settings)", path: "/settings" },
  ],
  palettePeople: [
    { name: "Alex Chen", role: "Owner · Pro Workspace", glyph: "AC", color: "#3b82f6" },
    { name: "@Architect", role: "Agent · claude-opus-4-1", glyph: "A", color: "#7c3aed" },
    { name: "@Reviewer", role: "Agent · claude-sonnet-4-5", glyph: "R", color: "#059669" },
    { name: "@QA", role: "Agent · gpt-5.2-codex", glyph: "Q", color: "#d97706" },
  ],
  paletteLibrary: [
    { name: "VirtualizerPerfBenchmark.tsx", meta: "Artifact · v2 · React" },
    { name: "ADR-0270 · Chat Chrome Budget", meta: "Memory · project" },
    { name: "optimize-cognia-performance", meta: "Skill · project" },
    { name: "jest-gotchas", meta: "Skill · project" },
  ],
  models: [
    {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      provider: "Anthropic",
      ctx: "200k",
      group: "builtin",
      badge: "Default",
    },
    {
      id: "claude-opus-4-1",
      name: "Claude Opus 4.1",
      provider: "Anthropic",
      ctx: "200k",
      group: "builtin",
      badge: "Reasoning",
    },
    {
      id: "gpt-5.2-codex",
      name: "GPT-5.2 Codex",
      provider: "OpenAI",
      ctx: "256k",
      group: "builtin",
      badge: "Code",
    },
    {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      provider: "Google",
      ctx: "1M",
      group: "builtin",
      badge: "Long Ctx",
    },
    { id: "deepseek-r1", name: "DeepSeek R1", provider: "DeepSeek", ctx: "128k", group: "builtin" },
    {
      id: "gateway/auto",
      name: "Auto Router (Gateway)",
      provider: "Cognia Gateway",
      ctx: "200k",
      group: "gateway",
      badge: "Smart",
    },
  ],
  efforts: [
    {
      id: "off",
      labelZh: "关闭",
      labelEn: "Off",
      descZh: "不启用扩展思考，最快首字延迟。",
      descEn: "No extended thinking; lowest latency.",
    },
    {
      id: "low",
      labelZh: "低",
      labelEn: "Low",
      descZh: "轻量推理，适合简单问答与快速编辑。",
      descEn: "Light reasoning for quick edits.",
    },
    {
      id: "medium",
      labelZh: "中",
      labelEn: "Medium",
      descZh: "速度与准确度均衡，适合日常开发任务。",
      descEn: "Balanced speed and depth for daily coding.",
    },
    {
      id: "high",
      labelZh: "高",
      labelEn: "High",
      descZh: "深入多步分析与验证，适合复杂重构。",
      descEn: "Deep multi-step analysis for complex refactors.",
    },
    {
      id: "max",
      labelZh: "极高",
      labelEn: "Max",
      descZh: "最大思考预算，全面交叉验证边界条件。",
      descEn: "Maximum thinking budget with thorough edge checks.",
    },
    {
      id: "ultracode",
      labelZh: "Ultracode",
      labelEn: "Ultracode",
      descZh: "开启动态工作流与并行子代理套件，专为高难度架构工程设计。",
      descEn: "Activates dynamic workflow tools & parallel subagent suite.",
      ultra: true,
    },
  ],
  slashCommands: [
    {
      cmd: "/compact",
      group: "pinned",
      descZh: "立即压缩当前对话上下文并保留检查点",
      descEn: "Compact context window and create a checkpoint",
    },
    {
      cmd: "/plan",
      group: "pinned",
      descZh: "切换至只读计划模式并撰写执行方案",
      descEn: "Switch to read-only Plan mode and draft a plan",
    },
    {
      cmd: "/branch",
      group: "recent",
      descZh: "从当前位置创建分支对话或右侧旁支",
      descEn: "Branch conversation or open an aside thread",
    },
    {
      cmd: "/review",
      group: "chat",
      descZh: "审查当前 Git 分支改动与潜在回归",
      descEn: "Review current git branch diff for regressions",
    },
    {
      cmd: "/clear",
      group: "chat",
      descZh: "结束当前会话并返回新建对话欢迎页",
      descEn: "Clear current pane and return to welcome",
    },
    {
      cmd: "/goal",
      group: "goal",
      descZh: "为本会话设定可追踪的长期目标",
      descEn: "Set a tracked session goal",
    },
    {
      cmd: "/export",
      group: "system",
      descZh: "打开导出与分享对话框 (Markdown / HTML / JSONL)",
      descEn: "Open export & share dialog",
    },
    {
      cmd: "/doctor",
      group: "diagnostics",
      descZh: "检查模型连接、Sidecar 与工作区沙箱健康度",
      descEn: "Run model, sidecar, and sandbox diagnostics",
    },
  ],
  mentionItems: [
    { kind: "file", label: "components/chat/message-list.tsx", meta: "1,124 lines" },
    { kind: "file", label: "components/chat/composer.tsx", meta: "2,180 lines" },
    { kind: "file", label: "components/chat/chat-view.tsx", meta: "1,768 lines" },
    { kind: "agent", label: "@scout", meta: "Fast read-only explorer" },
    { kind: "agent", label: "@reviewer", meta: "Security & regression auditor" },
    { kind: "skill", label: "@skill:jest-gotchas", meta: "Jest & RTL testing traps" },
    { kind: "memory", label: "@memory:chat-chrome-budget", meta: "32 controls ceiling (ADR-0270)" },
    { kind: "chat", label: "@chat:性能优化总览", meta: "Parent session" },
    { kind: "artifact", label: "@artifact:VirtualizerPerfBenchmark.tsx", meta: "v2 · React" },
  ],
  sessions: [
    {
      id: "sess-perf",
      titleZh: "重构聊天流虚拟滚动与工具折叠性能",
      titleEn: "Refactor chat stream virtualization & tool folding perf",
      kind: "direct",
      bucket: "today",
      pinned: true,
      folderId: "folder-refactor",
      character: {
        name: "Cognia Coder",
        glyph: "C",
        color: "#2563eb",
        desc: "Full-stack TypeScript & Rust engineer",
      },
      model: "claude-sonnet-4-5",
      provider: "Anthropic",
      runtime: "Claude Code",
      effort: "ultracode",
      permissionMode: "default",
      workspace: "cognia-next",
      branch: "feat/chat-stream-v2",
      time: "14:26",
      unread: 0,
      runStatus: "idle",
      cost: "$0.042",
      contextPct: 41,
      contextUsed: "82.4k",
      contextLimit: "200k",
      previewZh: "已分离 live-tail 流式渲染，长会话滚动帧率稳定 60fps…",
      previewEn: "Split live-tail streaming from virtualizer; steady 60fps scroll…",
      provenance: {
        parentTitleZh: "性能优化总览",
        parentTitleEn: "Performance Audit Overview",
        childCount: 2,
        backlinkCount: 2,
      },
      summary: {
        progressDone: 3,
        progressTotal: 4,
        progressLabelZh: "验证 500 条消息滚动稳定性",
        progressLabelEn: "Verify 500-msg scroll stability",
        needsYou: 0,
        changesFiles: 3,
        changesAdd: 84,
        changesDel: 21,
        artifactsCount: 2,
        sourcesCount: 4,
        shared: false,
      },
      skills: ["optimize-cognia-performance", "jest-gotchas"],
      followUpsZh: [
        "补充 Playwright 500 条消息压力滚动回归用例",
        "检查移动端键盘弹出时 Composer 的安全区避让",
        "将本次优化结论同步到 docs/development/SUBSYSTEMS.md",
      ],
      followUpsEn: [
        "Add a Playwright 500-message stress scroll regression test",
        "Check mobile keyboard safe-area avoidance on Composer",
        "Document the live-tail pattern in SUBSYSTEMS.md",
      ],
      messages: [
        {
          id: "m-compact-1",
          type: "compact-boundary",
          beforeTokens: "84.2k",
          afterTokens: "18.6k",
          checkpoint: "Checkpoint #2",
        },
        {
          id: "m-1",
          role: "user",
          time: "14:19",
          attachments: [
            { name: "perf-trace-2026.json", size: "148 KB", type: "code" },
            { name: "frame-drop-flamegraph.png", size: "312 KB", type: "image" },
          ],
          mentions: ["@components/chat/message-list.tsx"],
          branchIndex: 1,
          branchTotal: 2,
          variantsZh: [
            "帮我看看为什么超过 120 条消息后滚动会掉帧，重点检查一下 message-list.tsx 里的测量逻辑。",
            "帮我分析一下附带的火焰图：超过 120 条消息且最后一条助手消息正在流式输出时，滚动条出现抖动并掉到 32fps。请结合 message-list.tsx 的虚拟滚动与 TurnProcessFold 给出根因修复，顺便生成一个可视化性能对比 Artifact。",
          ],
          variantsEn: [
            "Check why scrolling drops frames above 120 messages in message-list.tsx.",
            "Analyze the attached flamegraph: above 120 messages while the last assistant turn is streaming, scrolling jitters and drops to 32fps. Diagnose message-list.tsx virtualization + TurnProcessFold and produce an interactive perf comparison Artifact.",
          ],
        },
        {
          id: "m-2",
          role: "assistant",
          time: "14:23",
          duration: "6.4s",
          model: "claude-sonnet-4-5",
          provider: "Anthropic",
          tokensIn: "42,180",
          tokensOut: "3,840",
          tokensCached: "31,200",
          cost: "$0.042",
          finish: "stop",
          bookmarked: true,
          hasCheckpoint: true,
          reactions: [
            { emoji: "👍", count: 2, mine: true },
            { emoji: "🔥", count: 1, mine: false },
          ],
          processFold: {
            duration: "6.4s",
            toolCount: 4,
            defaultOpen: true,
            reasoning: {
              duration: "2.1s",
              textZh:
                '### 性能瓶颈分析\n1. **主线程重排热点**：火焰图显示 68% 的时间消耗在 `ResizeObserver` 回调触发的 `virtualizer.measureElement` 上。\n2. **流式尾部高度抖动**：当最后一条助手消息处于 `streaming` 状态时，每次增量 token 到达都会改变 DOM 高度，迫使 `@tanstack/react-virtual` 重算全量行偏移。\n3. **最小侵入解法**：\n- 仅对已完成的历史消息启用虚拟滚动；\n- 将流式尾部移出虚拟容器，挂载到 `data-slot="conversation-live-tail"` 普通文档流；\n- 保持 `ConversationTimeline` 时间轴通过 `data-msg-id` 同步高亮。',
              textEn:
                '### Bottleneck Analysis\n1. **Main-thread layout hotspot**: Flamegraph shows 68% of time in `ResizeObserver` triggering `virtualizer.measureElement`.\n2. **Streaming tail jitter**: While the last assistant turn streams, every token chunk mutates row height and forces full offset recomputation.\n3. **Minimal fix**:\n- Keep settled messages virtualized;\n- Mount the live streaming tail in normal flow (`data-slot="conversation-live-tail"`);\n- Preserve `ConversationTimeline` scroll sync via `data-msg-id`.',
            },
            tools: [
              {
                id: "t-grep",
                kind: "file",
                verb: "grep",
                pathDir: "components/chat/",
                pathFile: "VIRTUALIZE_THRESHOLD",
                meta: "6 matches",
                status: "success",
                semantic: "readOnly",
                output:
                  'components/chat/message-list.tsx:88:  const VIRTUALIZE_THRESHOLD = 48\ncomponents/chat/message-list.tsx:714: const shouldVirtualize = settled.length >= VIRTUALIZE_THRESHOLD\ncomponents/chat/message-list.tsx:749: data-slot="conversation-live-tail"',
              },
              {
                id: "t-read",
                kind: "file",
                verb: "read",
                pathDir: "components/chat/",
                pathFile: "message-list.tsx",
                meta: "142 lines",
                status: "success",
                semantic: "readOnly",
                output:
                  "706 |   const settledMessages = liveTail ? visible.slice(0, -1) : visible\n707 |   const rowVirtualizer = useVirtualizer({\n708 |     count: settledMessages.length,\n709 |     getScrollElement: () => scrollerRef.current,\n710 |     estimateSize: () => 136,\n711 |     overscan: 6,\n712 |   })",
              },
              {
                id: "t-edit",
                kind: "file",
                verb: "edit",
                pathDir: "components/chat/",
                pathFile: "message-list.tsx",
                metaAdd: 38,
                metaDel: 14,
                status: "success",
                semantic: "writeCapable",
                diff: [
                  {
                    t: "ctx",
                    s: "  const shouldVirtualize = visible.length >= VIRTUALIZE_THRESHOLD",
                  },
                  { t: "del", s: "- const rows = visible" },
                  { t: "del", s: "- const liveTail = null" },
                  {
                    t: "add",
                    s: "+ const isTailLive = status === 'streaming' && last?.role === 'assistant'",
                  },
                  { t: "add", s: "+ const rows = isTailLive ? visible.slice(0, -1) : visible" },
                  { t: "add", s: "+ const liveTail = isTailLive ? last : null" },
                  {
                    t: "ctx",
                    s: "  // Mount liveTail below virtualized container to avoid ResizeObserver storms",
                  },
                ],
              },
              {
                id: "t-term",
                kind: "terminal",
                command: "pnpm test -- components/chat/message-list.test.tsx",
                meta: "exit 0 · +18 lines",
                status: "success",
                semantic: "readOnly",
                output:
                  "PASS components/chat/message-list.test.tsx (1.84 s)\n  MessageList virtualization & live tail\n    ✓ keeps settled turns inside virtualizer (24 ms)\n    ✓ renders streaming tail outside virtual container (19 ms)\n    ✓ preserves scroll anchor when TurnProcessFold toggles (31 ms)\n\nTest Suites: 1 passed, 1 total\nTests:       14 passed, 14 total",
              },
            ],
            subagent: {
              id: "sa-scout",
              name: "scout",
              status: "completed",
              depth: 1,
              tokens: "12.4k",
              toolsCount: 5,
              duration: "2.4s",
              logPreviewZh: "检查 TurnProcessFold 与 ConversationTimeline 滚动同步依赖",
              logPreviewEn: "Verified TurnProcessFold & ConversationTimeline scroll-sync hooks",
              summaryZh:
                "已确认 `useTimelineScrollSync` 通过 `data-turn-id` 查询 DOM 节点，将 live-tail 移出虚拟容器后仍保持时间轴高亮点与跳转定位 100% 兼容。",
              summaryEn:
                "Confirmed `useTimelineScrollSync` queries `[data-turn-id]` across both virtualized and live-tail lanes without drift.",
            },
            verdict: {
              status: "passed",
              summaryZh: "14/14 单元测试通过 · 滚动布局偏移 CLS = 0.000",
              summaryEn: "14/14 unit tests passed · scroll CLS = 0.000",
            },
          },
          markdownZh: `
<h2>根因定位与优化方案</h2>
<p>结合火焰图与 <span class="project-file-link" data-action="open-file" data-file="components/chat/message-list.tsx">components/chat/message-list.tsx:712</span>，掉帧的核心原因是：<mark>流式输出期间的尾部消息与历史消息共用同一个虚拟化测量循环</mark>，每次增量 token 更新都会触发整表高度重算 <button class="inline-cite" data-action="open-workbench-panel" data-panel="sources">1</button>。</p>
<h3>三项关键改动</h3>
<ol>
  <li><strong>分离 <code>conversation-live-tail</code></strong>：仅对已落定的历史消息启用 <code>@tanstack/react-virtual</code>，正在生成的尾部消息放在普通文档流中独立渲染 <button class="inline-cite" data-action="open-workbench-panel" data-panel="sources">2</button>。</li>
  <li><strong>折叠工具组稳定高度</strong>：<code>TurnProcessFold</code> 默认折叠已完成的历史过程，避免数百个展开的 <code>ToolRowShell</code> 同时参与布局。</li>
  <li><strong>锚定阅读列宽度</strong>：保持 <code>max-w-[52rem]</code> 与 <code>chatDockColumnClass</code> 同步，消除滚动条出现/消失引起的横向跳动。</li>
</ol>
<div class="md-table-wrap">
  <table class="md-table">
    <thead>
      <tr><th>性能指标 (200 条消息)</th><th>优化前 (Before)</th><th>优化后 (After)</th><th>提升</th></tr>
    </thead>
    <tbody>
      <tr><td>流式期间滚动帧率</td><td class="font-mono">32 fps</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">60 fps</td><td class="font-mono">+87.5%</td></tr>
      <tr><td>主线程 Layout 耗时 / s</td><td class="font-mono">412 ms</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">28 ms</td><td class="font-mono">-93.2%</td></tr>
      <tr><td>DOM 活跃节点数</td><td class="font-mono">4,820</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">610</td><td class="font-mono">-87.3%</td></tr>
    </tbody>
  </table>
</div>
<div class="code-block">
  <div class="code-block-header">
    <span class="code-block-lang">tsx · components/chat/message-list.tsx</span>
    <div class="code-block-actions">
      <button class="btn xs btn-ghost" data-action="copy-text" data-text="// Keep streaming tail out of virtualizer measurement storms&#10;const isTailLive = status === &quot;streaming&quot; &amp;&amp; last?.role === &quot;assistant&quot;&#10;const settled = isTailLive ? visible.slice(0, -1) : visible&#10;const liveTail = isTailLive ? last : null" title="复制"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg> 复制</button>
    </div>
  </div>
  <pre><code><span class="tok-cm">// Keep streaming tail out of virtualizer measurement storms</span>
<span class="tok-kw">const</span> isTailLive = status === <span class="tok-str">"streaming"</span> &amp;&amp; last?.role === <span class="tok-str">"assistant"</span>
<span class="tok-kw">const</span> settled = isTailLive ? visible.<span class="tok-fn">slice</span>(<span class="tok-num">0</span>, -<span class="tok-num">1</span>) : visible
<span class="tok-kw">const</span> liveTail = isTailLive ? last : <span class="tok-kw">null</span></code></pre>
</div>
<blockquote>参考 <a class="chat-link" data-action="open-workbench-panel" data-panel="sources">TanStack Virtual Dynamic Height Best Practices</a> 与仓库内部 <code>ADR-0218</code> 排版规范。</blockquote>
          `,
          markdownEn: `
<h2>Root Cause & Fix Summary</h2>
<p>Tracing the flamegraph against <span class="project-file-link" data-action="open-file" data-file="components/chat/message-list.tsx">components/chat/message-list.tsx:712</span>, frame drops were caused by <mark>measuring the actively streaming tail inside the virtualizer loop</mark>, forcing full offset recomputation on every token chunk <button class="inline-cite" data-action="open-workbench-panel" data-panel="sources">1</button>.</p>
<h3>Key Changes</h3>
<ol>
  <li><strong>Split <code>conversation-live-tail</code></strong>: Virtualize settled history only; render the streaming assistant turn in normal flow below it <button class="inline-cite" data-action="open-workbench-panel" data-panel="sources">2</button>.</li>
  <li><strong>Stable <code>TurnProcessFold</code></strong>: Collapse settled process traces so hundreds of tool rows do not thrash layout.</li>
  <li><strong>Synchronized 52rem column</strong>: Keep transcript and composer gutters aligned via <code>chatDockColumnClass</code>.</li>
</ol>
<div class="md-table-wrap">
  <table class="md-table">
    <thead>
      <tr><th>Metric (200 msgs)</th><th>Before</th><th>After</th><th>Delta</th></tr>
    </thead>
    <tbody>
      <tr><td>Streaming Scroll FPS</td><td class="font-mono">32 fps</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">60 fps</td><td class="font-mono">+87.5%</td></tr>
      <tr><td>Layout Time / sec</td><td class="font-mono">412 ms</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">28 ms</td><td class="font-mono">-93.2%</td></tr>
      <tr><td>Live DOM Nodes</td><td class="font-mono">4,820</td><td class="font-mono" style="color:var(--success-ink);font-weight:600">610</td><td class="font-mono">-87.3%</td></tr>
    </tbody>
  </table>
</div>
<div class="code-block">
  <div class="code-block-header">
    <span class="code-block-lang">tsx · components/chat/message-list.tsx</span>
    <div class="code-block-actions">
      <button class="btn xs btn-ghost" data-action="copy-text" data-text="// Keep streaming tail out of virtualizer measurement storms&#10;const isTailLive = status === &quot;streaming&quot; &amp;&amp; last?.role === &quot;assistant&quot;&#10;const settled = isTailLive ? visible.slice(0, -1) : visible&#10;const liveTail = isTailLive ? last : null" title="Copy"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg> Copy</button>
    </div>
  </div>
  <pre><code><span class="tok-cm">// Keep streaming tail out of virtualizer measurement storms</span>
<span class="tok-kw">const</span> isTailLive = status === <span class="tok-str">"streaming"</span> &amp;&amp; last?.role === <span class="tok-str">"assistant"</span>
<span class="tok-kw">const</span> settled = isTailLive ? visible.<span class="tok-fn">slice</span>(<span class="tok-num">0</span>, -<span class="tok-num">1</span>) : visible
<span class="tok-kw">const</span> liveTail = isTailLive ? last : <span class="tok-kw">null</span></code></pre>
</div>
<blockquote>See <a class="chat-link" data-action="open-workbench-panel" data-panel="sources">TanStack Virtual Dynamic Height Guide</a> and internal <code>ADR-0218</code> typography rules.</blockquote>
          `,
          artifact: {
            id: "art-perf",
            title: "VirtualizerPerfBenchmark.tsx",
            type: "React",
            lang: "TypeScript",
            lines: 86,
            version: 2,
          },
          sources: [
            {
              id: "src-1",
              title: "components/chat/message-list.tsx",
              shortLabel: "message-list.tsx:712",
              domain: "Workspace",
              origin: "Workspace",
              score: "0.98",
              snippetZh:
                "VIRTUALIZE_THRESHOLD = 48；conversation-live-tail 负责承载流式尾部消息，避免 ResizeObserver 重算风暴。",
              snippetEn:
                "VIRTUALIZE_THRESHOLD = 48; conversation-live-tail hosts live streaming turn outside virtual range.",
            },
            {
              id: "src-2",
              title: "TanStack Virtual · Dynamic Measurement",
              shortLabel: "tanstack.com · Dynamic Height",
              domain: "tanstack.com",
              url: "https://tanstack.com/virtual/latest/docs/guide/dynamic",
              origin: "Web",
              score: "0.94",
              snippetZh:
                "Avoid mutating measured row heights at 60Hz inside an active virtual range.",
              snippetEn:
                "Avoid mutating measured row heights at 60Hz inside an active virtual range.",
            },
            {
              id: "src-3",
              title: "ADR-0270 · Chat Chrome Budget",
              shortLabel: "ADR-0270 · Chrome Budget",
              domain: "Memory",
              origin: "Memory",
              score: "0.91",
              snippetZh: "对话页常驻控件上限 32 个，阅读列与底部 Composer 共享 52rem 边界。",
              snippetEn:
                "Permanent chrome ceiling 32 controls; transcript and composer share 52rem cap.",
              isMemory: true,
            },
            {
              id: "src-4",
              title: "ADR-0218 · Chat Prose & Typeset",
              shortLabel: "ADR-0218 · Typeset",
              domain: "Knowledge",
              origin: "Knowledge",
              score: "0.88",
              snippetZh: "暗色模式下正文粗细自动下调 40 阶（600→560，500→460）以抑制发光感。",
              snippetEn: "Dark mode thins typeset weights by 40 units (600→560, 500→460).",
            },
          ],
        },
        { id: "m-unread", type: "unread-divider" },
        {
          id: "m-3",
          role: "user",
          time: "14:25",
          replyToZh: "分离 conversation-live-tail：仅对已落定的历史消息启用虚拟化…",
          replyToEn: "Split conversation-live-tail: virtualize settled history only…",
          variantsZh: [
            "好的，那右侧的 ConversationTimeline 迷你时间轴和跳转按钮（Jump Pill）在这个改动下还有需要适配的地方吗？",
          ],
          variantsEn: [
            "Great — do the right-edge ConversationTimeline minimap and the Jump Pill need any adaptation?",
          ],
        },
        {
          id: "m-4",
          role: "assistant",
          time: "14:26",
          duration: "2.8s",
          model: "claude-sonnet-4-5",
          provider: "Anthropic",
          tokensIn: "44,910",
          tokensOut: "620",
          tokensCached: "41,800",
          cost: "$0.011",
          finish: "stop",
          reactions: [],
          markdownZh: `
<p>已经全部兼容，无需额外修改。具体核对清单如下：</p>
<ul class="task-list">
  <li><input type="checkbox" checked disabled /> <span><strong>ConversationTimeline</strong>：当消息数 ≥ 8 且列宽 ≥ 896px 时自动挂载，支持悬停预览卡与展开 256px 时间轴目录。</span></li>
  <li><input type="checkbox" checked disabled /> <span><strong>ConversationJumpPill</strong>：位于 <code>message-lane</code> 底部外层，按优先级自动在「返回原位置 / 有新回复 / 回到底部」三种形态间切换。</span></li>
  <li><input type="checkbox" checked disabled /> <span><strong>SessionSummaryStageHost</strong>：右侧空白 gutter ≥ 304px 时自动浮动展示，窄屏时收拢到标题栏摘要按钮弹出。</span></li>
</ul>
          `,
          markdownEn: `
<p>Both surfaces remain fully compatible. Verification checklist:</p>
<ul class="task-list">
  <li><input type="checkbox" checked disabled /> <span><strong>ConversationTimeline</strong>: Mounts on desktop panes ≥ 896px with hover scrub cards and expandable 256px date-grouped sidebar.</span></li>
  <li><input type="checkbox" checked disabled /> <span><strong>ConversationJumpPill</strong>: Floats outside the scroller and morphs between Return / New Messages / To Bottom.</span></li>
  <li><input type="checkbox" checked disabled /> <span><strong>SessionSummaryStageHost</strong>: Floats in the right gutter when ≥ 304px wide; folds to header popover otherwise.</span></li>
</ul>
          `,
        },
      ],
    },

    {
      id: "sess-live",
      titleZh: "自动化发布前检查与热修复分支",
      titleEn: "Automated pre-release audit & hotfix branch",
      kind: "direct",
      bucket: "today",
      pinned: true,
      character: {
        name: "Release Bot",
        glyph: "R",
        color: "#059669",
        desc: "Release & CI automation agent",
      },
      model: "claude-opus-4-1",
      provider: "Anthropic",
      runtime: "Claude Code",
      effort: "high",
      permissionMode: "default",
      workspace: "cognia-next",
      branch: "hotfix/sync-v2.8",
      time: "刚刚",
      unread: 1,
      runStatus: "approval",
      cost: "$0.089",
      contextPct: 67,
      contextUsed: "134.1k",
      contextLimit: "200k",
      previewZh: "等待批准：git push origin hotfix/sync-v2.8…",
      previewEn: "Awaiting approval: git push origin hotfix/sync-v2.8…",
      summary: {
        progressDone: 2,
        progressTotal: 4,
        progressLabelZh: "推送热修复分支并触发 CI",
        progressLabelEn: "Push hotfix branch & trigger CI",
        needsYou: 1,
        changesFiles: 2,
        changesAdd: 42,
        changesDel: 9,
        artifactsCount: 1,
        sourcesCount: 2,
        shared: false,
      },
      skills: ["preflight"],
      steerQueue: [
        {
          id: "sq-1",
          textZh: "推送完成后顺便把变更摘要贴到飞书发布群",
          textEn: "Post the summary to the release Lark group after pushing",
        },
      ],
      decision: {
        kind: "tool-approval", // switchable to 'ask-user'
        destructive: true,
        toolTitle: "Bash · Push hotfix branch to remote",
        rawName: "mcp__git_ops__push_branch",
        source: "mcp",
        command: "git push origin hotfix/sync-v2.8 --force-with-lease",
        reasonZh: "将已通过 preflight 的 2 个热修复提交推送到远端以触发 CI 门禁。",
        reasonEn: "Push 2 preflight-verified hotfix commits to trigger CI release gates.",
        askQuestionZh:
          "检测到远端 `hotfix/sync-v2.8` 有 1 个未合并的 CI 配置提交，请问希望如何处理？",
        askQuestionEn:
          "Remote `hotfix/sync-v2.8` has 1 unmerged CI config commit. How should we proceed?",
        askOptionsZh: [
          "先 rebase 到远端最新提交再普通推送（推荐）",
          "保留本地历史并使用 --force-with-lease 覆盖",
          "仅在本地打 tag，暂不推送远端",
        ],
        askOptionsEn: [
          "Rebase onto remote head and normal push (Recommended)",
          "Keep local commits and push with --force-with-lease",
          "Tag locally only; skip remote push for now",
        ],
      },
      messages: [
        {
          id: "ml-1",
          role: "user",
          time: "14:28",
          variantsZh: ["执行发版前 preflight 检查，通过后把 hotfix/sync-v2.8 推送到远端。"],
          variantsEn: ["Run preflight audit and push hotfix/sync-v2.8 to origin once green."],
        },
        {
          id: "ml-2",
          role: "assistant",
          time: "14:29",
          streaming: true,
          duration: "42.1s",
          model: "claude-opus-4-1",
          provider: "Anthropic",
          tokensIn: "92,400",
          tokensOut: "1,120",
          tokensCached: "70,000",
          cost: "$0.089",
          processFold: {
            duration: "42.1s",
            toolCount: 3,
            defaultOpen: true,
            reasoning: {
              streaming: true,
              duration: "14.2s",
              textZh:
                "已完成 `pnpm lint:i18n` 与 `pnpm audit:modules` 门禁校验，全部绿色通过。准备执行远端推送，由于包含 `--force-with-lease` 属于写入远端仓库操作，需暂停并向用户请求工具批准。",
              textEn:
                "`pnpm lint:i18n` and `pnpm audit:modules` passed cleanly. Pausing for explicit approval before pushing to remote.",
            },
            tools: [
              {
                id: "tl-1",
                kind: "terminal",
                command: "pnpm lint:i18n && pnpm audit:modules",
                meta: "exit 0 · +12 lines",
                status: "success",
                semantic: "readOnly",
                output:
                  "✓ i18n check passed (0 new untranslated keys)\n✓ module boundaries verified (0 violations)",
              },
              {
                id: "tl-2",
                kind: "terminal",
                command: "pnpm typecheck",
                meta: "exit 0 · 8.4s",
                status: "success",
                semantic: "readOnly",
                output: "✓ tsc --noEmit exited with code 0",
              },
              {
                id: "tl-3",
                kind: "terminal",
                command: "git push origin hotfix/sync-v2.8 --force-with-lease",
                meta: "awaiting approval",
                status: "approval",
                semantic: "writeCapable",
                streaming: true,
                output:
                  "$ git push origin hotfix/sync-v2.8 --force-with-lease\n⏸ Waiting for user confirmation in SessionDecisionDock…",
              },
            ],
          },
          markdownZh: `<p>本地门禁 <code>lint:i18n</code>、<code>audit:modules</code> 与 <code>typecheck</code> 已全部通过。正在等待你在下方确认远端推送操作<span class="anim-blink" style="display:inline-block;width:6px;height:14px;background:var(--foreground);vertical-align:-2px;margin-left:3px;border-radius:1px"></span></p>`,
          markdownEn: `<p>Local gates (<code>lint:i18n</code>, <code>audit:modules</code>, <code>typecheck</code>) are green. Awaiting your approval below before pushing to remote<span class="anim-blink" style="display:inline-block;width:6px;height:14px;background:var(--foreground);vertical-align:-2px;margin-left:3px;border-radius:1px"></span></p>`,
        },
      ],
    },

    {
      id: "sess-plan",
      titleZh: "设计多设备端到端同步协议 ADR-0278",
      titleEn: "Design multi-device E2E sync protocol ADR-0278",
      kind: "direct",
      bucket: "today",
      character: {
        name: "System Architect",
        glyph: "A",
        color: "#7c3aed",
        desc: "Protocol & storage architect",
      },
      model: "claude-opus-4-1",
      provider: "Anthropic",
      runtime: "Claude Code",
      effort: "max",
      permissionMode: "plan",
      workspace: "cognia-next",
      branch: "docs/adr-0278-sync",
      time: "13:10",
      unread: 0,
      runStatus: "idle",
      cost: "$0.064",
      contextPct: 33,
      contextUsed: "66.0k",
      contextLimit: "200k",
      previewZh: "计划已生成，等待你审阅并决定是否进入实现阶段…",
      previewEn: "Implementation plan drafted; awaiting approval to execute…",
      summary: {
        progressDone: 1,
        progressTotal: 5,
        progressLabelZh: "等待批准执行计划",
        progressLabelEn: "Awaiting plan approval",
        needsYou: 1,
        changesFiles: 0,
        changesAdd: 0,
        changesDel: 0,
        artifactsCount: 1,
        sourcesCount: 3,
        shared: false,
      },
      planSteps: [
        {
          done: true,
          zh: "梳理 Dexie schema v48 与 cognia-services sync 协议边界",
          en: "Audit Dexie schema v48 vs cognia-services sync wire contract",
        },
        {
          done: false,
          zh: "定义增量 CRDT 向量时钟与消息幂等去重键",
          en: "Specify incremental vector clock & idempotent message keys",
        },
        {
          done: false,
          zh: "在 crates/cognia-sync 增加离线队列持久化与退避重试",
          en: "Add offline persistence queue & backoff in crates/cognia-sync",
        },
        {
          done: false,
          zh: "补充 Web / Tauri / Capacitor 三端冲突解决单元测试",
          en: "Add conflict-resolution unit tests across Web/Tauri/Capacitor",
        },
        {
          done: false,
          zh: "产出双语 ADR-0278 文档并更新 SUBSYSTEMS.md 索引",
          en: "Write bilingual ADR-0278 docs and update SUBSYSTEMS.md",
        },
      ],
      messages: [
        {
          id: "mp-1",
          role: "user",
          time: "13:05",
          variantsZh: [
            "进入计划模式，帮我设计支持桌面 Tauri、浏览器与 Capacitor 移动端离线编辑的端到端同步方案 ADR-0278。",
          ],
          variantsEn: [
            "Enter Plan mode and design ADR-0278 for offline-first E2E sync across Tauri, Web, and Capacitor mobile.",
          ],
        },
        {
          id: "mp-2",
          role: "assistant",
          time: "13:10",
          duration: "8.9s",
          model: "claude-opus-4-1",
          provider: "Anthropic",
          tokensIn: "54,200",
          tokensOut: "2,410",
          tokensCached: "20,000",
          cost: "$0.064",
          finish: "stop",
          markdownZh: `
<h2>ADR-0278 同步架构草案</h2>
<p>当前处于<strong>只读计划模式</strong>，我已完成对现有 <code>lib/sync/companion-sync.ts</code> 与 <code>lib/db/schema.ts</code> 的调研，并整理出 5 步执行计划挂载在下方审批卡片中。确认无误后点击「批准并开始执行」将自动切出计划模式并开始编码。</p>
          `,
          markdownEn: `
<h2>ADR-0278 Sync Architecture Draft</h2>
<p>While in <strong>read-only Plan mode</strong>, I audited <code>lib/sync/companion-sync.ts</code> and <code>lib/db/schema.ts</code> and prepared a 5-step execution plan in the approval dock below. Approve to transition into execution.</p>
          `,
        },
      ],
    },

    {
      id: "sess-team",
      titleZh: "发布评审室 · v2.8 Release",
      titleEn: "Release Review Room · v2.8",
      kind: "team",
      bucket: "teams",
      character: {
        name: "Release Squad",
        glyph: "T",
        color: "#0284c7",
        desc: "3-agent release review room",
      },
      model: "claude-sonnet-4-5",
      provider: "Anthropic",
      runtime: "Team Room",
      effort: "medium",
      permissionMode: "default",
      workspace: "cognia-next",
      branch: "release/v2.8",
      time: "11:42",
      unread: 2,
      runStatus: "idle",
      cost: "$0.053",
      contextPct: 29,
      contextUsed: "58.2k",
      contextLimit: "200k",
      previewZh: "@Reviewer：静态导出检查通过，仅 1 处暗色对比度建议…",
      previewEn: "@Reviewer: Static export green; 1 dark-mode contrast note…",
      summary: {
        progressDone: 3,
        progressTotal: 3,
        progressLabelZh: "三方评审完成",
        progressLabelEn: "All 3 reviewers signed off",
        needsYou: 0,
        changesFiles: 5,
        changesAdd: 129,
        changesDel: 44,
        artifactsCount: 1,
        sourcesCount: 2,
        shared: true,
      },
      teamMembers: [
        {
          name: "Architect",
          roleZh: "架构边界与模块门禁",
          roleEn: "Architecture & module gates",
          model: "claude-opus-4-1",
          color: "#7c3aed",
          glyph: "A",
          online: true,
        },
        {
          name: "Reviewer",
          roleZh: "安全、PII 与回归审查",
          roleEn: "Security, PII & regression",
          model: "claude-sonnet-4-5",
          color: "#059669",
          glyph: "R",
          online: true,
        },
        {
          name: "QA",
          roleZh: "E2E 与三端兼容性",
          roleEn: "E2E & three-shell parity",
          model: "gpt-5.2-codex",
          color: "#d97706",
          glyph: "Q",
          online: true,
        },
      ],
      messages: [
        {
          id: "mt-1",
          role: "user",
          time: "11:36",
          speaker: "Alex Chen",
          variantsZh: [
            "@Architect @Reviewer @QA 请分别从模块边界、PII 安全和三端静态导出三个维度评审 v2.8 候选提交。",
          ],
          variantsEn: [
            "@Architect @Reviewer @QA please audit the v2.8 RC across module boundaries, PII safety, and static export parity.",
          ],
        },
        {
          id: "mt-2",
          role: "assistant",
          time: "11:38",
          duration: "4.1s",
          speaker: "Architect",
          speakerGlyph: "A",
          speakerColor: "#7c3aed",
          routedTag: "@Architect",
          model: "claude-opus-4-1",
          provider: "Anthropic",
          tokensIn: "21,000",
          tokensOut: "480",
          cost: "$0.024",
          markdownZh: `<p><strong>模块边界审计通过</strong>：<code>pnpm audit:modules</code> 与 <code>pnpm audit:public-entry</code> 均为 0 违规；所有新增的上下文面板贡献均声明在 <code>module.ui.ts</code>，未直接修改中心注册表。</p>`,
          markdownEn: `<p><strong>Module boundaries passed</strong>: <code>audit:modules</code> and <code>audit:public-entry</code> report 0 violations; all panel contributions live in <code>module.ui.ts</code>.</p>`,
        },
        {
          id: "mt-3",
          role: "assistant",
          time: "11:42",
          duration: "3.5s",
          speaker: "Reviewer",
          speakerGlyph: "R",
          speakerColor: "#059669",
          routedTag: "@Reviewer",
          model: "claude-sonnet-4-5",
          provider: "Anthropic",
          tokensIn: "23,400",
          tokensOut: "510",
          cost: "$0.018",
          markdownZh: `<p><strong>安全与 PII 复查通过</strong>：新增的出站总结请求全部经过 <code>hasNoLeakingPii</code> 门禁。唯一建议：将 <code>SessionSummaryCard</code> 中警告状态的文字由 <code>--warning</code> 调整为 <code>--warning-ink</code> 以满足 WCAG AA 4.5:1 对比度。</p>`,
          markdownEn: `<p><strong>Security & PII passed</strong>: all outbound summary calls pass through <code>hasNoLeakingPii</code>. One polish note: switch warning text in <code>SessionSummaryCard</code> to <code>--warning-ink</code> for WCAG AA contrast.</p>`,
        },
      ],
    },

    {
      id: "sess-archived",
      titleZh: "排查旧版 SQLite 向量索引迁移失败",
      titleEn: "Debug legacy SQLite vector index migration failure",
      kind: "direct",
      bucket: "archived",
      archived: true,
      character: {
        name: "Rust Debugger",
        glyph: "D",
        color: "#dc2626",
        desc: "Tauri & sqlite-vec diagnostics",
      },
      model: "claude-sonnet-4-5",
      provider: "Anthropic",
      runtime: "Built-in Agent",
      effort: "medium",
      permissionMode: "default",
      workspace: "cognia-next",
      branch: "fix/vec-index-v47",
      time: "3天前",
      unread: 0,
      runStatus: "error",
      cost: "$0.019",
      contextPct: 18,
      contextUsed: "36.2k",
      contextLimit: "200k",
      previewZh: "错误：Anthropic API rate_limit_error (HTTP 429)…",
      previewEn: "Error: Anthropic API rate_limit_error (HTTP 429)…",
      hasDiagnosticError: true,
      provenance: { imported: true },
      summary: {
        progressDone: 1,
        progressTotal: 2,
        progressLabelZh: "等待重试诊断",
        progressLabelEn: "Waiting for retry",
        needsYou: 0,
        changesFiles: 1,
        changesAdd: 12,
        changesDel: 4,
        artifactsCount: 0,
        sourcesCount: 1,
        shared: false,
      },
      messages: [
        {
          id: "ma-1",
          role: "user",
          time: "12/16 19:02",
          variantsZh: [
            "sqlite-vec 在 Windows WebView2 升级到 schema v47 时报错 `no such module: vec0`，帮我排查 `crates/cognia-vector` 的动态库加载路径。",
          ],
          variantsEn: [
            "sqlite-vec throws `no such module: vec0` on Windows upgrade to v47; inspect `crates/cognia-vector` loader.",
          ],
        },
        {
          id: "ma-2",
          role: "assistant",
          time: "12/16 19:04",
          duration: "3.2s",
          model: "claude-sonnet-4-5",
          provider: "Anthropic",
          tokensIn: "18,400",
          tokensOut: "390",
          cost: "$0.019",
          markdownZh: `<p>已定位到 Windows 打包资源路径缺少 <code>sqlite_vec_ext</code> 显式注册调用。正在生成 Rust 回归测试时触发了模型服务商限流，见下方诊断卡片。</p>`,
          markdownEn: `<p>Found missing explicit <code>sqlite_vec_ext</code> registration on Windows resource path. Provider rate limit interrupted test generation — see diagnostic card below.</p>`,
        },
      ],
    },

    // Additional realistic sidebar rows
    {
      id: "sess-ui",
      titleZh: "核对 DESIGN.md 表面阶梯与 Chrome 预算",
      titleEn: "Audit DESIGN.md surface ladder & chrome budget",
      kind: "direct",
      bucket: "yesterday",
      folderId: "folder-refactor",
      character: {
        name: "Design Reviewer",
        glyph: "U",
        color: "#db2777",
        desc: "UI systems specialist",
      },
      model: "gemini-2.5-pro",
      provider: "Google",
      runtime: "Built-in Agent",
      effort: "medium",
      permissionMode: "default",
      workspace: "cognia-next",
      branch: "dev",
      time: "昨天",
      unread: 0,
      runStatus: "idle",
      cost: "$0.021",
      contextPct: 22,
      contextUsed: "44.0k",
      contextLimit: "200k",
      previewZh: "常驻控件已从 65 个收敛至 32 个，各区域符合上限…",
      previewEn: "Permanent chrome reduced from 65 to 32 controls within ceiling…",
      summary: {
        progressDone: 2,
        progressTotal: 2,
        progressLabelZh: "全部核对完成",
        progressLabelEn: "Audit complete",
        needsYou: 0,
        changesFiles: 1,
        changesAdd: 18,
        changesDel: 6,
        artifactsCount: 0,
        sourcesCount: 1,
        shared: false,
      },
      messages: [
        {
          id: "mu-1",
          role: "user",
          time: "昨天 17:40",
          variantsZh: [
            "核对一下主对话页的常驻控件数量是否满足 `lib/ui/chrome-budget.ts` 的上限要求。",
          ],
          variantsEn: [
            "Verify permanent chrome count on the main chat page against `lib/ui/chrome-budget.ts`.",
          ],
        },
        {
          id: "mu-2",
          role: "assistant",
          time: "昨天 17:41",
          duration: "2.9s",
          model: "gemini-2.5-pro",
          provider: "Google",
          tokensIn: "14,200",
          tokensOut: "410",
          cost: "$0.021",
          markdownZh: `<p>核对完成：TitleBar、GuildRail、ChatHeader 与 Composer 底部工具栏的常驻控件合计 <strong>32</strong> 个，均满足 <code>DESIGN.md</code> 中「频率赢得常驻、上下文按需显隐」三条原则。</p>`,
          markdownEn: `<p>Verified: TitleBar, GuildRail, ChatHeader, and Composer footer mount exactly <strong>32</strong> permanent controls, honoring every ceiling in <code>DESIGN.md</code>.</p>`,
        },
      ],
    },
    {
      id: "sess-e2e",
      titleZh: "修复静态导出 out/ 下 Mobile Sheet 焦点陷阱",
      titleEn: "Fix Mobile Sheet focus trap in static export out/",
      kind: "direct",
      bucket: "prev7",
      character: {
        name: "QA Engineer",
        glyph: "Q",
        color: "#d97706",
        desc: "Playwright & accessibility",
      },
      model: "gpt-5.2-codex",
      provider: "OpenAI",
      runtime: "Codex",
      effort: "high",
      permissionMode: "acceptEdits",
      workspace: "cognia-next",
      branch: "fix/mobile-sheet-a11y",
      time: "12/14",
      unread: 0,
      runStatus: "idle",
      cost: "$0.031",
      contextPct: 14,
      contextUsed: "28.4k",
      contextLimit: "200k",
      previewZh: "已补齐 aria-modal 与 Escape 恢复焦点测试…",
      previewEn: "Added aria-modal and Escape focus restoration tests…",
      provenance: { scheduled: true },
      summary: {
        progressDone: 3,
        progressTotal: 3,
        progressLabelZh: "E2E 已绿",
        progressLabelEn: "E2E green",
        needsYou: 0,
        changesFiles: 2,
        changesAdd: 31,
        changesDel: 7,
        artifactsCount: 0,
        sourcesCount: 1,
        shared: false,
      },
      messages: [
        {
          id: "me-1",
          role: "user",
          time: "12/14 10:15",
          variantsZh: ["在 Capacitor 移动端打开对话设置 Sheet 后按 Esc 焦点没有回到触发按钮。"],
          variantsEn: [
            "Closing the Session Settings sheet on mobile via Esc does not restore focus to the trigger.",
          ],
        },
        {
          id: "me-2",
          role: "assistant",
          time: "12/14 10:17",
          duration: "3.4s",
          model: "gpt-5.2-codex",
          provider: "OpenAI",
          tokensIn: "16,800",
          tokensOut: "520",
          cost: "$0.031",
          markdownZh: `<p>已在 <code>MobileSheet</code> 关闭回调里恢复 <code>triggerRef.current?.focus()</code> 并补充 Playwright 回归断言。</p>`,
          markdownEn: `<p>Restored <code>triggerRef.current?.focus()</code> on sheet close and added a Playwright regression test.</p>`,
        },
      ],
    },
  ],
  folders: [
    { id: "folder-refactor", nameZh: "前端性能与重构", nameEn: "Frontend Perf & Refactor" },
  ],
  workbenchFiles: [
    { path: "components/chat/chat-view.tsx", size: "58 KB", changed: false },
    { path: "components/chat/message-list.tsx", size: "39 KB", changed: true, add: 38, del: 14 },
    {
      path: "components/chat/message-parts/turn-process-fold.tsx",
      size: "11 KB",
      changed: true,
      add: 24,
      del: 5,
    },
    {
      path: "components/chat/minimap/conversation-timeline.tsx",
      size: "19 KB",
      changed: true,
      add: 22,
      del: 2,
    },
    { path: "components/chat/composer.tsx", size: "72 KB", changed: false },
    { path: "components/context-workbench/context-workbench.tsx", size: "89 KB", changed: false },
  ],
  contextSegments: [
    {
      labelZh: "系统提示与模块上下文",
      labelEn: "System & Module Context",
      tokens: "12.4k",
      pct: 15,
      color: "var(--chart-1)",
    },
    {
      labelZh: "工具定义与 MCP Schema",
      labelEn: "Tool & MCP Schemas",
      tokens: "16.8k",
      pct: 20,
      color: "var(--chart-2)",
    },
    {
      labelZh: "对话历史与代码引用",
      labelEn: "Transcript & File Refs",
      tokens: "38.2k",
      pct: 46,
      color: "var(--chart-3)",
    },
    {
      labelZh: "工作区记忆与 Skills",
      labelEn: "Memories & Active Skills",
      tokens: "9.4k",
      pct: 11,
      color: "var(--chart-4)",
    },
    {
      labelZh: "思考链与工具输出缓存",
      labelEn: "Reasoning & Tool Cache",
      tokens: "5.6k",
      pct: 8,
      color: "var(--chart-5)",
    },
  ],
}
