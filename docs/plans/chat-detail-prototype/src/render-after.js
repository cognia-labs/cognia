/* ============================================================================
 * Render Module (AFTER Redesign v2) — Calm Codex-Grade Refinement
 *   O1: 3-Shell Top Bars (Tauri / Web / Mobile)
 *   O2: Native Quiet Composer + Single-Line Follow-Up + Fused Approval
 *   O3: Borderless Typographic Process Line (Zero Pill Farm)
 *   O4: Pure Codex Right Summary Sidebar <-> Popover Card Fallback
 *   O5: Codex-Calm Left Sidebar (Flat Ghost New Chat, Zero Stacked Boxes)
 *   O6: Quiet 3-Tab Single-Rail Workbench (+48px Width)
 *   O7: Mobile 390px Lean Top Bar & Viewport
 *   O8: Sources Integrated Directly Inside the Message Action Toolbar!
 * ============================================================================ */

window.RENDER_AFTER = (function () {
  const esc = (s) => window.escapeHtml(s)

  function pin(state, id, labelZh, labelEn) {
    if (!state.showPins) return ""
    return `<button type="button" class="pin-badge after" data-action="focus-opt" data-opt="${id}" title="${esc(state.lang === "zh" ? labelZh : labelEn)}">✓ ${id}</button>`
  }

  function spot(state, id) {
    return state.focusedOpt === id ? "spotlight-after" : ""
  }

  /* ---------- O1: Shared Center Identity & Clean Right Actions ---------- */
  function renderAfterCenterIdentity(state, t, session) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const title = session ? (zh ? session.titleZh : session.titleEn) : ""
    const p = session?.provenance || {}
    const lineageCount = (p.parentTitleZh ? 1 : 0) + (p.childCount || 0) + (p.backlinkCount || 0)
    const lineageOpen = state.openPopover === "after-lineage"

    return `
      <div class="chat-header-identity" style="gap:8px">
        ${session.character ? `<span class="avatar-badge md ${session.kind === "team" ? "" : "circle"}" style="background:${session.character.color}">${esc(session.character.glyph)}</span>` : ""}
        <span class="chat-header-title truncate" style="min-width:150px;font-weight:600" title="${esc(title)}">${esc(title)}</span>
        ${
          lineageCount > 0
            ? `<div style="position:relative;flex-shrink:0">
                <button type="button" class="after-lineage-pill" data-action="toggle-popover" data-popover="after-lineage">
                  ${ic("gitBranch", 11)}
                  <span>${zh ? `溯源 · ${lineageCount}` : `Lineage · ${lineageCount}`}</span>
                  ${ic("chevronDown", 10)}
                </button>
                ${
                  lineageOpen
                    ? `<div class="popover-panel" style="top:28px;left:0;width:270px;padding:10px" data-stop-prop="1">
                        <div class="menu-section-label">${zh ? "分支与引用关系" : "Branch & Citation Lineage"}</div>
                        ${p.parentTitleZh ? `<button type="button" class="menu-item" data-action="toast" data-msg="Parent: ${esc(zh ? p.parentTitleZh : p.parentTitleEn)}">${ic("cornerUpLeft", 13)}<span class="truncate">${zh ? "分叉自：" : "From: "}<strong>${esc(zh ? p.parentTitleZh : p.parentTitleEn)}</strong></span></button>` : ""}
                        ${p.childCount ? `<button type="button" class="menu-item" data-action="open-modal" data-modal="branch">${ic("gitBranch", 13)}<span>${zh ? `已派生 ${p.childCount} 个子分支` : `${p.childCount} child branches`}</span></button>` : ""}
                        ${p.backlinkCount ? `<button type="button" class="menu-item" data-action="open-workbench-panel" data-panel="sources">${ic("link", 13)}<span>${zh ? `被 ${p.backlinkCount} 个其他对话引用` : `Cited by ${p.backlinkCount} chats`}</span></button>` : ""}
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
        ${pin(state, "O1", "三端顶部栏减负", "3-Shell Top Bar")}
      </div>
    `
  }

  function renderAfterHeaderActionCluster(state, t, session, isWebInline) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const sessMenuOpen = state.openPopover === "after-session-menu"
    const summaryActive = state.workbenchOpen ? state.summaryOpen : state.afterSummaryDockOpen
    return `
      <button type="button" class="title-bar-search-compact" data-action="open-modal" data-modal="command-palette">${ic("search", 12)}<span class="kbd">⌘K</span></button>
      <button type="button" class="icon-btn ${summaryActive ? "active" : ""}" data-action="toggle-after-summary" title="${state.workbenchOpen ? (zh ? "展开摘要卡片" : "Summary Card") : zh ? "切换右侧 Summary 侧栏" : "Toggle Right Summary"}">
        ${ic("listTodo", 15)}
        ${session?.summary?.needsYou > 0 ? '<span class="dot-warning"></span>' : ""}
      </button>
      <div style="position:relative">
        <button type="button" class="icon-btn ${sessMenuOpen ? "active" : ""}" data-action="toggle-popover" data-popover="after-session-menu" title="${zh ? "对话操作" : "Session Actions"}">${ic("ellipsis", 15)}</button>
        ${
          sessMenuOpen
            ? `<div class="popover-panel" style="top:32px;right:0;width:206px" data-stop-prop="1">
                <div class="menu-list">
                  <button type="button" class="menu-item" data-action="open-modal" data-modal="export">${ic("share2", 13)}<span>${esc(t.titleBar.shareExport)}</span></button>
                  <button type="button" class="menu-item" data-action="toggle-split">${ic("columns2", 13)}<span>${esc(state.splitSessionId ? t.titleBar.exitSplit : t.titleBar.splitView)}</span></button>
                  <button type="button" class="menu-item" data-action="toggle-in-chat-search">${ic("search", 13)}<span>${esc(t.transcript.searchPlaceholder)}</span><span class="kbd" style="margin-left:auto">⌘F</span></button>
                  ${!isWebInline ? `<button type="button" class="menu-item" data-action="toast" data-msg="${esc(t.titleBar.openInCodex)}">${ic("externalLink", 13)}<span>${esc(t.titleBar.openInCodex)}</span></button>` : ""}
                  <div class="menu-sep"></div>
                  <button type="button" class="menu-item" data-action="open-modal" data-modal="session-settings">${ic("settings2", 13)}<span>${esc(t.dialogs.settingsTitle)}</span></button>
                </div>
              </div>`
            : ""
        }
      </div>
      <span class="toolbar-divider"></span>
      <button type="button" class="icon-btn ${state.workbenchOpen ? "active" : ""}" data-action="toggle-workbench" title="${esc(t.titleBar.toggleSecondary)}">${ic("panelRight", 15)}</button>
      ${!isWebInline ? `<button type="button" class="icon-btn" data-action="toggle-popover" data-popover="views-menu" title="${esc(t.titleBar.viewsMenu)}">${ic("layoutDashboard", 15)}</button>` : ""}
    `
  }

  /* ---------- O1 (Tauri): 40px Global Projected TitleBar ---------- */
  function renderAfterTitleBar(state, t, session) {
    const ic = window.ICONS
    const projectedChat = Boolean(session && state.scenario !== "welcome")
    const showRightWb = Boolean(
      state.workbenchOpen && state.workbenchMode !== "focus" && state.scenario !== "welcome"
    )
    const showRightSum = Boolean(
      !state.workbenchOpen && state.afterSummaryDockOpen && state.scenario !== "welcome"
    )

    return `
      <header class="title-bar ${spot(state, "O1")}" data-testid="after-title-bar">
        <div class="title-bar-traffic" aria-hidden="true">
          <span class="traffic-dot close"></span>
          <span class="traffic-dot min"></span>
          <span class="traffic-dot max"></span>
        </div>

        <div class="title-bar-outlet-start" style="width:${state.sidebarCollapsed ? 108 : Math.max(150, state.sidebarWidth - 22)}px">
          <span class="title-bar-brand-label truncate">
            ${window.CHAT_DATA.ICON_DATA_URI ? `<img src="${window.CHAT_DATA.ICON_DATA_URI}" alt="" />` : ic("sparkles", 14)}
            <span>Cognia</span>
          </span>
        </div>

        <div class="title-bar-outlet-center" style="gap:8px">
          ${projectedChat ? renderAfterCenterIdentity(state, t, session) : ""}
        </div>

        <div class="title-bar-right-chrome">
          ${projectedChat ? renderAfterHeaderActionCluster(state, t, session, false) : ""}
        </div>

        ${
          showRightWb
            ? `<div class="title-bar-outlet-end ${spot(state, "O6")}" style="width:${state.workbenchWidth}px">
                ${renderAfterWorkbenchHeader(state, t)}
              </div>`
            : showRightSum
              ? `<div class="title-bar-outlet-end ${spot(state, "O4")}" style="width:280px;justify-content:space-between">
                <span style="font-size:13px;font-weight:600;color:var(--foreground);display:inline-flex;align-items:center;gap:6px">
                  <span>Summary</span>
                  ${pin(state, "O4", "Codex 风格摘要侧栏", "Codex Summary Rail")}
                </span>
                <span style="display:inline-flex;align-items:center;gap:2px">
                  <button type="button" class="icon-btn xs" data-action="open-modal" data-modal="session-settings" title="${esc(t.dialogs.settingsTitle)}">${ic("slidersHorizontal", 13)}</button>
                  <button type="button" class="icon-btn xs" data-action="toggle-after-summary" title="Collapse Summary">${ic("panelRightClose", 14)}</button>
                </span>
              </div>`
              : ""
        }
      </header>
    `
  }

  /* ---------- O1 (Web): Browser Chrome Hint ---------- */
  function renderWebBrowserBar(state) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    return `
      <div class="web-browser-chrome" data-testid="web-browser-chrome">
        <span style="display:inline-flex;gap:5px"><span class="traffic-dot close" style="width:9px;height:9px"></span><span class="traffic-dot min" style="width:9px;height:9px"></span><span class="traffic-dot max" style="width:9px;height:9px"></span></span>
        <span class="web-url-pill">${ic("lock", 10)}<span>https://app.cognia.dev/chat/sess-perf</span></span>
        <span style="margin-left:auto;font-size:10.5px;color:var(--muted-foreground)">${zh ? "Web 网页壳：无全局 TitleBar，三列各自 40px 行内顶栏" : "Web Shell: No global TitleBar — 3 aligned 40px column headers"}</span>
      </div>
    `
  }

  /* ---------- O4: Information-Rich Codex-Style Right Summary Sidebar ----------
   *   Grounded 100% in real Cognia data models:
   *     - Context Window & Breakdown (lib/usage/context-breakdown.ts + SegmentBar)
   *     - Progress / Active Plan Steps (useSessionTasks)
   *     - Changes (useSessionResourceChanges + multi-repo Git Diff)
   *     - Subagents (agent-activity)
   *     - Artifacts (useArtifactStore)
   *     - Sources (collectSessionSources)
   *     - Environment (Runtime · Sandbox · Skills · MCP servers)
   * -------------------------------------------------------------------------- */
  function renderCodexSummarySidebar(state, t, session, isWebInline) {
    if (!session || state.workbenchOpen || !state.afterSummaryDockOpen) return ""
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const sum = session.summary
    const ctxPct = session.contextPct ?? 41
    const ctxOpen = state.afterCtxExpanded !== false
    const envOpen = Boolean(state.afterEnvExpanded)
    const prefsOpen = state.openPopover === "codex-summary-prefs"

    const repos = [
      {
        name: "cognia-next",
        branch: session.branch,
        add: sum.changesAdd || 84,
        del: sum.changesDel || 21,
      },
      { name: "cognia-services", branch: "main", add: 12, del: 4 },
      { name: "cognia-docs", branch: "main", add: 0, del: 0 },
    ]
    const sources = window.CHAT_DATA.sessions[0].messages[2].sources

    // Context breakdown mirroring lib/usage/context-breakdown.ts (200k window)
    const breakdownRows = [
      {
        cls: "c-msg",
        label: zh ? "对话消息" : "Messages",
        tokens: "46.2k",
        pct: 23.1,
        width: 23.1,
      },
      {
        cls: "c-tools",
        label: zh ? "内置与 MCP 工具" : "Tools & MCP",
        tokens: "18.4k",
        pct: 9.2,
        width: 9.2,
      },
      {
        cls: "c-mem",
        label: zh ? "记忆与技能" : "Memory & Skills",
        tokens: "11.6k",
        pct: 5.8,
        width: 5.8,
      },
      {
        cls: "c-sys",
        label: zh ? "系统提示词" : "System prompt",
        tokens: "6.2k",
        pct: 3.1,
        width: 3.1,
      },
    ]
    const tasks = [
      { done: true, label: zh ? "分离 live-tail 流式渲染" : "Split live-tail streaming" },
      { done: true, label: zh ? "默认折叠已完成工具过程" : "Fold settled tool traces" },
      { done: true, label: zh ? "生成 VirtualizerPerf 对比产物" : "Generate perf artifact" },
      { done: false, label: zh ? "补齐 500 条消息滚动回归测试" : "Add 500-msg scroll test" },
    ]
    const mcpServers = [
      { name: "filesystem", tools: 11, ok: true },
      { name: "git-diff", tools: 8, ok: true },
      { name: "playwright-e2e", tools: 6, ok: true },
    ]

    return `
      <aside class="codex-summary-sidebar ${spot(state, "O4")}" data-testid="codex-summary-sidebar">
        ${
          isWebInline
            ? `<div class="codex-summary-header">
                <span style="display:inline-flex;align-items:center;gap:6px"><span>Summary</span>${pin(state, "O4", "Codex 风格信息侧栏", "Codex Summary Rail")}</span>
                <span style="display:inline-flex;align-items:center;gap:2px;position:relative">
                  <button type="button" class="icon-btn xs ${prefsOpen ? "active" : ""}" data-action="toggle-popover" data-popover="codex-summary-prefs" title="${zh ? "自定义显示区块" : "Customize sections"}">${ic("slidersHorizontal", 13)}</button>
                  <button type="button" class="icon-btn xs" data-action="toggle-after-summary">${ic("panelRightClose", 14)}</button>
                </span>
              </div>`
            : ""
        }
        <div class="codex-summary-scroll" data-scroll-key="codex-summary-scroll">
          ${
            sum.needsYou > 0
              ? `<button type="button" class="codex-sum-alert-banner" data-action="scroll-to-composer">
                  ${ic("hand", 14)}
                  <span style="flex:1">${zh ? `等待你确认 (${sum.needsYou})` : `Needs your approval (${sum.needsYou})`}</span>
                  ${ic("chevronRight", 13)}
                </button>`
              : ""
          }

          <!-- 1. Context Window & Token Breakdown (lib/usage/context-breakdown.ts) -->
          <section class="codex-sum-section" data-testid="codex-summary-context">
            <div class="codex-sum-section-head">
              <span>${zh ? "上下文" : "Context"}</span>
              <span style="display:inline-flex;align-items:center;gap:5px">
                <span class="codex-ctx-badge">LIVE</span>
                <span class="font-mono tabular-nums" style="font-size:11px;color:var(--foreground)">${ctxPct}%</span>
              </span>
            </div>
            <button type="button" class="codex-ctx-trigger" data-action="toggle-after-ctx" data-testid="codex-ctx-toggle">
              <div class="codex-ctx-top">
                <span class="font-mono tabular-nums" style="color:var(--muted-foreground)">82.4k / 200k tokens</span>
                <span style="display:inline-flex;align-items:center;gap:4px;color:var(--muted-foreground);font-size:11px">
                  <span class="font-mono tabular-nums">${esc(session.cost || "$0.042")}</span>
                  ${ic("chevronRight", 12, `tool-chevron ${ctxOpen ? "open" : ""}`)}
                </span>
              </div>
              <div class="codex-ctx-bar" aria-label="Context composition">
                ${breakdownRows.map((r) => `<span class="codex-ctx-seg ${r.cls}" style="width:${r.width}%"></span>`).join("")}
              </div>
            </button>
            ${
              ctxOpen
                ? `<div class="codex-ctx-list" data-testid="codex-ctx-breakdown">
                    ${breakdownRows
                      .map(
                        (r) => `<div class="codex-ctx-row">
                          <span class="codex-ctx-dot ${r.cls}"></span>
                          <span class="truncate" style="flex:1">${esc(r.label)}</span>
                          <span class="font-mono tabular-nums" style="color:var(--muted-foreground)">${r.tokens}</span>
                          <span class="font-mono tabular-nums" style="width:32px;text-align:right;color:var(--muted-foreground)">${r.pct.toFixed(0)}%</span>
                        </div>`
                      )
                      .join("")}
                    <div class="codex-ctx-row">
                      <span class="codex-ctx-dot c-free"></span>
                      <span class="truncate" style="flex:1;color:var(--muted-foreground)">${zh ? "剩余空间" : "Free space"}</span>
                      <span class="font-mono tabular-nums" style="color:var(--muted-foreground)">117.6k</span>
                      <span class="font-mono tabular-nums" style="width:32px;text-align:right;color:var(--muted-foreground)">59%</span>
                    </div>
                    <div class="codex-ctx-foot">
                      <span>${zh ? "自动压缩阈值 83.5% · 缓存 68%" : "Auto-compact 83.5% · Cache 68%"}</span>
                      <button type="button" class="codex-inline-link" data-action="toast" data-msg="${zh ? "已触发上下文压缩" : "Compaction triggered"}">${zh ? "压缩" : "Compact"}</button>
                    </div>
                  </div>`
                : ""
            }
          </section>

          <!-- 2. Progress / Plan Steps (useSessionTasks · Claude Cowork / Codex style) -->
          <section class="codex-sum-section" data-testid="codex-summary-progress">
            <div class="codex-sum-section-head">
              <span>${zh ? "任务进度" : "Progress"}</span>
              <span class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground)">3 / 4</span>
            </div>
            ${tasks
              .map(
                (tk) => `<div class="codex-prog-row ${tk.done ? "done" : ""}">
                  <span style="color:${tk.done ? "var(--success-ink)" : "var(--muted-foreground)"};flex-shrink:0">${ic(tk.done ? "circleCheck" : "loader2", 12, tk.done ? "" : "anim-spin")}</span>
                  <span class="truncate" style="flex:1">${esc(tk.label)}</span>
                </div>`
              )
              .join("")}
          </section>

          <!-- 3. Changes (Multi-Repo Git Diff) -->
          <section class="codex-sum-section">
            <div class="codex-sum-section-head"><span>${zh ? "代码变更" : "Changes"}</span></div>
            ${repos
              .map(
                (
                  r
                ) => `<button type="button" class="codex-sum-row" data-action="open-workbench-panel" data-panel="changes">
                  <span style="color:var(--muted-foreground)">${ic("gitBranch", 13)}</span>
                  <span class="truncate" style="flex:1"><span>${esc(r.name)}</span> <span class="sub-muted">· ${esc(r.branch)}</span></span>
                  ${
                    r.add || r.del
                      ? `<span class="diff-stat"><span style="color:var(--success-ink)">+${r.add}</span><span style="color:var(--destructive)">-${r.del}</span></span>`
                      : ""
                  }
                </button>`
              )
              .join("")}
          </section>

          <!-- 4. Subagents -->
          <section class="codex-sum-section">
            <div class="codex-sum-section-head"><span>${zh ? "子代理" : "Subagents"}</span></div>
            <button type="button" class="codex-sum-row" data-action="open-workbench-panel" data-panel="runContext">
              <span class="codex-agent-dots">
                <span class="codex-agent-dot" style="background:#38bdf8"></span>
                <span class="codex-agent-dot" style="background:#34d399"></span>
              </span>
              <span style="flex:1">${session.runStatus !== "idle" ? (zh ? "2 个运行中" : "2 working") : zh ? "scout · 14/14 验证通过" : "scout · 14/14 verified"}</span>
              <span class="sub-muted font-mono">12.4k</span>
            </button>
          </section>

          <!-- 5. Artifacts -->
          <section class="codex-sum-section">
            <div class="codex-sum-section-head"><span>${zh ? "产物" : "Artifacts"}</span></div>
            <button type="button" class="codex-sum-row" data-action="open-workbench-panel" data-panel="artifacts">
              <span style="color:var(--muted-foreground)">${ic("fileCode", 13)}</span>
              <span class="truncate" style="flex:1">VirtualizerPerfBenchmark.tsx</span>
              <span class="sub-muted font-mono">v2</span>
            </button>
          </section>

          <!-- 6. Sources -->
          <section class="codex-sum-section">
            <div class="codex-sum-section-head">
              <span>${zh ? "来源" : "Sources"}</span>
              <button type="button" class="icon-btn xs" data-action="toast" data-msg="${zh ? "添加来源" : "Add source"}">${ic("plus", 12)}</button>
            </div>
            ${sources
              .slice(0, 3)
              .map(
                (
                  src
                ) => `<button type="button" class="codex-sum-row" data-action="open-workbench-panel" data-panel="sources">
                  <span style="color:var(--muted-foreground)">${ic(src.origin === "Web" ? "globe" : src.origin === "Memory" ? "brain" : "fileCode", 13)}</span>
                  <span class="truncate" style="flex:1">${esc(src.shortLabel || src.title)}</span>
                </button>`
              )
              .join("")}
            <button type="button" class="codex-sum-row" style="color:var(--muted-foreground)" data-action="open-workbench-panel" data-panel="sources">
              ${ic("link", 12)}
              <span>${zh ? "查看全部 (4)" : "View all (4)"}</span>
            </button>
          </section>

          <!-- 7. Environment (Runtime · Sandbox · Skills · MCP — OpenCode / Claude Cowork pattern) -->
          <section class="codex-sum-section" style="margin-bottom:4px" data-testid="codex-summary-env">
            <div class="codex-sum-section-head">
              <span>${zh ? "运行环境" : "Environment"}</span>
              <span class="font-mono" style="font-size:10.5px;color:var(--success-ink)">${zh ? "OS 沙箱" : "OS Sandbox"}</span>
            </div>
            <button type="button" class="codex-sum-row" data-action="toggle-after-env" data-testid="codex-env-toggle">
              <span style="color:var(--muted-foreground)">${ic("terminal", 13)}</span>
              <span class="truncate" style="flex:1">${esc(session.runtime || "Claude Code")} · ${(session.skills || []).length} ${zh ? "技能" : "skills"} · ${mcpServers.length} MCP</span>
              ${ic("chevronRight", 12, `tool-chevron ${envOpen ? "open" : ""}`)}
            </button>
            ${
              envOpen
                ? `<div class="codex-env-list" data-testid="codex-env-details">
                    ${(session.skills || ["streamdown", "perf-trace"])
                      .map(
                        (sk) => `<div class="codex-env-item">
                          <span class="truncate">✦ ${esc(sk)}</span>
                          <span class="font-mono" style="font-size:10px">skill</span>
                        </div>`
                      )
                      .join("")}
                    ${mcpServers
                      .map(
                        (m) => `<div class="codex-env-item">
                          <span style="display:inline-flex;align-items:center;gap:6px" class="truncate"><span class="codex-status-pip"></span><span>${esc(m.name)}</span></span>
                          <span class="font-mono" style="font-size:10px">${m.tools} tools</span>
                        </div>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
          </section>
        </div>
      </aside>
    `
  }

  /* ---------- O5: Codex-Calm Left Sidebar (Flat Ghost New Chat + Quiet Filter/Search, ZERO 3-box Stack!) ---------- */
  function renderAfterSidebar(state, t, isWebShell) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const filterMenuOpen = state.openPopover === "after-sidebar-filter"

    const q = (state.sidebarSearch || "").trim().toLowerCase()
    const filtered = state.sessions.filter((s) => {
      if (state.sidebarShowArchived ? !s.archived : s.archived) return false
      if (
        state.sidebarFilter === "running" &&
        s.runStatus !== "running" &&
        s.runStatus !== "approval"
      )
        return false
      if (state.sidebarFilter === "unread" && !(s.unread > 0)) return false
      if (state.sidebarFilter === "teams" && s.kind !== "team") return false
      if (q) {
        const hay = `${s.titleZh} ${s.titleEn} ${s.previewZh} ${s.previewEn}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const pinned = filtered.filter((s) => s.pinned)
    const rest = filtered.filter((s) => !s.pinned)

    function rowHtml(s) {
      const isActive = s.id === state.activeSessionId && state.scenario !== "welcome"
      const title = zh ? s.titleZh : s.titleEn
      const preview = zh ? s.previewZh : s.previewEn
      return `
        <li class="session-row ${isActive ? "active" : ""}" data-action="select-session" data-session-id="${s.id}">
          <div class="session-row-leading">
            ${
              s.runStatus === "approval" || s.runStatus === "running"
                ? `<span class="status-dot ${s.runStatus}"></span>`
                : `<span class="avatar-badge sm ${s.kind === "team" ? "" : "circle"}" style="background:${s.character?.color || "#52525b"}">${esc(s.character?.glyph || "C")}</span>`
            }
          </div>
          <div class="session-row-body">
            <div class="session-row-top">
              <span class="session-row-title truncate">${esc(title)}</span>
              <span class="session-row-time tabular-nums">${esc(s.time)}</span>
              ${s.unread > 0 ? `<span class="count-pill">${s.unread}</span>` : ""}
            </div>
            <div class="session-row-preview truncate">${esc(preview)}</div>
          </div>
        </li>
      `
    }

    return `
      <aside class="channel-list ${state.sidebarCollapsed ? "collapsed" : ""} ${spot(state, "O5")}" style="width:${state.sidebarWidth}px" data-testid="after-channel-list">
        <div class="codex-sidebar-top ${isWebShell ? "web-aligned" : ""}">
          <span style="font-size:13px;font-weight:600;padding-left:6px;display:inline-flex;align-items:center;gap:6px">
            <span>${esc(t.sidebar.title)}</span>
            ${pin(state, "O5", "侧栏极简降噪", "Codex-Calm Sidebar")}
          </span>
          <div style="display:inline-flex;align-items:center;gap:1px;position:relative">
            <button type="button" class="icon-btn sm ${state.sidebarFilter !== "all" || filterMenuOpen ? "active" : ""}" data-action="toggle-popover" data-popover="after-sidebar-filter" title="${zh ? "筛选与显示" : "Filter & Display"}">${ic("slidersHorizontal", 14)}</button>
            <button type="button" class="icon-btn sm ${state.afterSidebarSearchOpen ? "active" : ""}" data-action="toggle-after-sidebar-search" title="${esc(t.sidebar.searchPlaceholder)}">${ic("search", 14)}</button>
            ${
              filterMenuOpen
                ? `<div class="popover-panel" style="top:30px;right:0;width:190px" data-stop-prop="1">
                    <div class="menu-list">
                      <div class="menu-section-label">${zh ? "按状态筛选" : "Filter"}</div>
                      ${["all", "running", "unread", "teams"]
                        .map((f) => {
                          const labelKey = "filter" + f.charAt(0).toUpperCase() + f.slice(1)
                          return `<button type="button" class="menu-item" data-action="set-sidebar-filter-close" data-filter="${f}">
                            <span style="width:14px">${state.sidebarFilter === f ? ic("check", 12) : ""}</span>
                            <span>${esc(t.sidebar[labelKey])}</span>
                          </button>`
                        })
                        .join("")}
                      <div class="menu-sep"></div>
                      <button type="button" class="menu-item" data-action="toggle-sidebar-archived">${ic("archive", 13)}<span>${esc(t.sidebar.archivedToggle)}</span></button>
                      <button type="button" class="menu-item" data-action="create-folder">${ic("folderPlus", 13)}<span>${esc(t.sidebar.newFolder)}</span></button>
                    </div>
                  </div>`
                : ""
            }
          </div>
        </div>

        ${
          state.afterSidebarSearchOpen
            ? `<div class="codex-sidebar-search-inline">
                <div class="channel-search-shell">
                  ${ic("search", 13)}
                  <input type="text" value="${esc(state.sidebarSearch)}" placeholder="${esc(t.sidebar.searchPlaceholder)}" data-input="sidebar-search" />
                </div>
              </div>`
            : ""
        }

        <button type="button" class="codex-ghost-nav-row" data-action="new-chat">
          <span style="color:var(--muted-foreground)">${ic("squarePen", 15)}</span>
          <span style="flex:1">${esc(t.sidebar.newChat)}</span>
          <span style="font-size:11px;color:var(--muted-foreground);font-family:var(--font-mono)">⌘N</span>
        </button>

        <div class="channel-scroll" data-scroll-key="after-channel-scroll">
          ${
            pinned.length
              ? `<div class="channel-section-header">${ic("pin", 11)}<span>${esc(t.sidebar.pinned)}</span><span class="count-pill muted" style="margin-left:auto">${pinned.length}</span></div>
                 <ul class="session-list">${pinned.map(rowHtml).join("")}</ul>`
              : ""
          }
          <div class="channel-section-header">${ic("folder", 11)}<span>${esc(state.activeWorkspace)}</span><span class="count-pill muted" style="margin-left:auto">${rest.length}</span></div>
          <ul class="session-list">${rest.map(rowHtml).join("")}</ul>
        </div>
      </aside>
    `
  }

  /* ---------- O3: Real Coding-Agent Execution Trace (Cursor / Claude Code / Codex Pattern)
   *   - Streaming: quiet chronological plain steps (no heavy cards/chips)
   *   - Settled:   1 quiet borderless line folding Thinking + Read/Grep/Scout/Test
   *              + 1 quiet borderless inline row for actual File Edit (+38 -14)
   * ------------------------------------------------------------------------ */
  function renderAfterProcessLine(state, t, session, msg) {
    const pf = msg.processFold
    if (!pf) return ""
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const key = `after-proc-${msg.id}`
    const isExpanded = Boolean(state.expandedIds[key])
    const edits = (pf.tools || []).filter((x) => x.verb === "edit" || x.verb === "write")
    const nonEdits = (pf.tools || []).filter((x) => x.verb !== "edit" && x.verb !== "write")

    // Live streaming view — exact Codex quiet chronological stream ([image-1]!)
    if (msg.streaming) {
      return `
        <div class="after-process-wrap ${spot(state, "O3")}" data-testid="after-process-line">
          <div style="display:flex;flex-direction:column;gap:5px;font-size:12.5px;color:var(--muted-foreground)">
            <div style="display:flex;align-items:center;gap:7px">
              ${ic("loader2", 13, "anim-spin")}
              <span class="shimmer-label">${zh ? "正在思考并校验发版门禁…" : "Thinking & checking release gates…"}</span>
            </div>
            ${(pf.tools || [])
              .map(
                (
                  tool
                ) => `<div style="display:flex;align-items:center;gap:7px;padding-left:2px;font-size:12px">
                  <span style="opacity:0.75">${ic(tool.kind === "terminal" ? "terminal" : "fileCode", 12)}</span>
                  <span class="truncate">${esc(tool.kind === "terminal" ? tool.command : tool.pathDir + tool.pathFile)}</span>
                </div>`
              )
              .join("")}
          </div>
        </div>
      `
    }

    const exploreSummary = zh
      ? `已探索 2 个文件，运行 1 条命令 · ${pf.duration}`
      : `Explored 2 files, ran 1 command · ${pf.duration}`

    return `
      <div class="after-process-wrap ${spot(state, "O3")}" data-testid="after-process-line">
        <!-- Row 1: Quiet single borderless disclosure for Thinking + Read-Only Exploration -->
        <div style="display:flex;align-items:center;gap:6px">
          <button type="button" class="after-process-line" data-action="toggle-expand" data-id="${key}">
            <span>${esc(exploreSummary)}</span>
            ${ic("chevronRight", 13, `tool-chevron ${isExpanded ? "open" : ""}`)}
          </button>
          ${pin(state, "O3", "主流 Agent 读折写显", "Read-Fold / Edit-Show")}
        </div>

        <!-- Expanded chronological detail (Markdown thinking + read/grep/scout/test) -->
        ${
          isExpanded
            ? `<div class="after-process-expanded">
                ${
                  pf.reasoning
                    ? `<div style="font-size:11.5px;color:var(--muted-foreground);margin-bottom:2px">${zh ? `思考了 ${pf.reasoning.duration}` : `Thought for ${pf.reasoning.duration}`}</div>
                       <div class="reasoning-body typeset-chat" style="margin:0 0 8px;border-left:none;padding:0">${window.renderSimpleMarkdown(zh ? pf.reasoning.textZh : pf.reasoning.textEn)}</div>`
                    : ""
                }
                ${nonEdits
                  .map(
                    (
                      tool
                    ) => `<div style="display:flex;align-items:center;gap:7px;padding:2.5px 0;font-size:12px;color:var(--muted-foreground)">
                      <span style="opacity:0.7">${ic(tool.kind === "terminal" ? "terminal" : "fileCode", 12)}</span>
                      <span class="font-mono truncate" style="flex:1;font-size:11.5px">${tool.kind === "terminal" ? esc(tool.command) : esc(tool.pathDir + tool.pathFile)}</span>
                      <span class="font-mono" style="font-size:11px;opacity:0.75">${esc(tool.meta || "")}</span>
                    </div>`
                  )
                  .join("")}
                ${
                  pf.subagent
                    ? `<div style="display:flex;align-items:center;gap:7px;padding:2.5px 0;font-size:12px;color:var(--muted-foreground)">
                        <span class="codex-agent-dots"><span class="codex-agent-dot" style="background:#38bdf8;width:9px;height:9px"></span></span>
                        <span class="truncate" style="flex:1">${esc(pf.subagent.name)} · ${esc(zh ? pf.subagent.logPreviewZh : pf.subagent.logPreviewEn)}</span>
                        <span class="font-mono" style="font-size:11px;opacity:0.75">${esc(pf.subagent.duration)}</span>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }

        <!-- Row 2: Quiet inline row for actual file edits (so user immediately sees what files changed!) -->
        ${edits
          .map(
            (ed) => `<div style="margin-top:2px">
              <button type="button" class="after-process-line" data-action="open-workbench-panel" data-panel="changes">
                <span style="opacity:0.75">${ic("pencil", 12)}</span>
                <span>${zh ? "已修改" : "Edited"}</span>
                <span class="font-mono" style="color:var(--foreground);font-size:12px">${esc(ed.pathFile)}</span>
                <span class="font-mono" style="font-size:11.5px"><span style="color:var(--success-ink)">+${ed.metaAdd}</span> <span style="color:var(--destructive)">−${ed.metaDel}</span></span>
              </button>
            </div>`
          )
          .join("")}
      </div>
    `
  }

  /* ---------- O8: Message Footer Toolbar WITH Integrated Sources Trigger & Clean Popover! ---------- */
  function renderAfterAssistantFooter(state, t, session, msg) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const srcPopKey = `toolbar-src-${msg.id}`
    const srcOpen = state.openPopover === srcPopKey
    const metaPopKey = `after-meta-${msg.id}`
    const metaOpen = state.openPopover === metaPopKey
    const hasSources = Boolean(msg.sources && msg.sources.length)

    const iconFor = (origin) =>
      origin === "Web"
        ? "globe"
        : origin === "Memory"
          ? "brain"
          : origin === "Workspace"
            ? "fileCode"
            : "fileText"

    const hasReactions = Boolean(msg.reactions && msg.reactions.length)

    return `
      <div class="msg-actions-line always-visible ${hasSources ? spot(state, "O8") : ""}" data-testid="after-msg-actions-${msg.id}">
        <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc((zh ? msg.markdownZh : msg.markdownEn || "").replace(/<[^>]+>/g, " ").trim())}" title="${esc(t.transcript.actions.copy)}">${ic("copy", 13)}</button>
        <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.regenerate)}" title="${esc(t.transcript.actions.regenerate)}">${ic("refreshCw", 13)}</button>
        <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.reply)}" title="${esc(t.transcript.actions.reply)}">${ic("reply", 13)}</button>
        <button type="button" class="icon-btn xs" data-action="open-modal" data-modal="branch" title="${esc(t.transcript.actions.branch)}">${ic("gitBranch", 13)}</button>
        <button type="button" class="icon-btn xs" style="${msg.bookmarked ? "color:#eab308" : ""}" data-action="toast" data-msg="${esc(t.transcript.actions.bookmark)}" title="${esc(t.transcript.actions.bookmark)}">${ic("bookmark", 13)}</button>
        ${msg.hasCheckpoint ? `<button type="button" class="icon-btn xs" data-action="open-modal" data-modal="checkpoint" title="${esc(t.transcript.actions.rewind)}">${ic("history", 13)}</button>` : ""}
        <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.more)}" title="${esc(t.transcript.actions.more)}">${ic("ellipsis", 13)}</button>

        ${
          hasSources
            ? `<span class="toolbar-sources-sep"></span>
               <div class="toolbar-sources-wrap" data-testid="toolbar-sources-wrap">
                 <button type="button" class="toolbar-sources-btn ${srcOpen ? "open" : ""}" data-action="toggle-popover" data-popover="${srcPopKey}" data-testid="toolbar-sources-trigger">
                   <span class="toolbar-sources-dots">
                     <span class="toolbar-sources-dot">${ic("fileCode", 8)}</span>
                     <span class="toolbar-sources-dot">${ic("globe", 8)}</span>
                     <span class="toolbar-sources-dot">${ic("brain", 8)}</span>
                   </span>
                   <span>${msg.sources.length} ${zh ? "来源" : "sources"}</span>
                 </button>
                 ${pin(state, "O8", "来源与表态融入消息工具栏", "Toolbar Sources & Reactions")}
                 ${
                   srcOpen
                     ? `<div class="toolbar-sources-popover" data-stop-prop="1" data-testid="toolbar-sources-popover">
                         <div class="src-pop-header" data-testid="src-pop-header">
                           <span>${zh ? `引用了 ${msg.sources.length} 条来源` : `${msg.sources.length} Sources`}</span>
                           <button type="button" class="btn xs btn-ghost" data-action="open-workbench-panel" data-panel="sources"><span>${zh ? "在右侧展开" : "Open panel"}</span>${ic("arrowUpRight", 11)}</button>
                         </div>
                         <div class="src-pop-body" data-testid="src-pop-body">
                           ${msg.sources
                             .map(
                               (src) => `
                             <div class="src-pop-item">
                               <div class="src-pop-item-top">
                                 <span style="color:var(--muted-foreground)">${ic(iconFor(src.origin), 13)}</span>
                                 <strong class="truncate" style="flex:1;font-weight:500">${esc(src.shortLabel || src.title)}</strong>
                                 <span style="font-size:10.5px;color:var(--muted-foreground)">${esc(src.domain || src.origin)}</span>
                               </div>
                               <div class="src-pop-snippet">${esc(zh ? src.snippetZh : src.snippetEn)}</div>
                               ${
                                 src.isMemory
                                   ? `<div class="src-pop-actions">
                                       <button type="button" class="btn xs btn-ghost" data-action="toast" data-msg="${zh ? "已标记有帮助" : "Helpful"}">${ic("thumbsUp", 11)}<span>${zh ? "有帮助" : "Helpful"}</span></button>
                                       <button type="button" class="btn xs btn-ghost" data-action="toast" data-msg="${zh ? "已标记过时" : "Outdated"}">${zh ? "已过时" : "Outdated"}</button>
                                       <button type="button" class="btn xs btn-ghost" data-action="toast" data-msg="${zh ? "已归档" : "Archived"}">${zh ? "归档" : "Archive"}</button>
                                     </div>`
                                   : ""
                               }
                             </div>`
                             )
                             .join("")}
                         </div>
                       </div>`
                     : ""
                 }
               </div>`
            : ""
        }

        ${
          hasReactions
            ? `<span class="toolbar-sources-sep"></span>
               <div class="toolbar-reactions-inline" data-testid="toolbar-reactions-inline">
                 ${msg.reactions.map((r) => `<button type="button" class="reaction-pill ${r.mine ? "mine" : ""}" data-action="toast" data-msg="${r.emoji}"><span>${r.emoji}</span><span>${r.count}</span></button>`).join("")}
               </div>`
            : ""
        }

        ${
          msg.duration
            ? `<div style="position:relative;margin-left:auto">
                <button type="button" class="meta-line-btn tabular-nums" data-action="toggle-popover" data-popover="${metaPopKey}">
                  <span>${esc(msg.time)} · ${esc(msg.duration)}</span>
                  ${ic("info", 12)}
                </button>
                ${
                  metaOpen
                    ? `<div class="popover-panel" style="bottom:28px;right:0;width:260px;padding:12px" data-stop-prop="1">
                        <div style="font-size:12px;font-weight:600;margin-bottom:6px">${esc(t.transcript.metaTitle)}</div>
                        <dl style="margin:0;display:grid;grid-template-columns:80px 1fr;gap:4px 8px;font-size:11.5px">
                          <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaModel)}</dt><dd style="margin:0" class="font-mono">${esc(msg.model)}</dd>
                          <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaUsage)}</dt><dd style="margin:0" class="font-mono">↑${esc(msg.tokensIn || "0")} ↓${esc(msg.tokensOut || "0")}</dd>
                          <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaCost)}</dt><dd style="margin:0" class="font-mono">${esc(msg.cost || "$0.00")}</dd>
                        </dl>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
      </div>
    `
  }

  /* ---------- O2: Native Calm Composer + Quiet Single-Line Follow-Up ---------- */
  function renderAfterComposer(state, t, session, opts = {}) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const isMobile = Boolean(opts.isMobile)
    const sid = session.id
    const isStreaming = session?.runStatus === "approval" && !state.decisionResolved
    const isPlanMode = session?.permissionMode === "plan"
    const hasBlockingCard = isStreaming || (Boolean(session?.planSteps) && !state.planDismissed)
    const currentModel =
      window.CHAT_DATA.models.find((m) => m.id === session.model) || window.CHAT_DATA.models[0]
    const currentEffort =
      window.CHAT_DATA.efforts.find((e) => e.id === session.effort) || window.CHAT_DATA.efforts[2]
    const draftVal = state.composerDrafts[sid] || ""
    const ctxPct = session?.contextPct ?? 41
    const ctxDash = 2 * Math.PI * 7.5
    const ctxOffset = ctxDash * (1 - ctxPct / 100)
    const ctxColor =
      ctxPct >= 80 ? "var(--destructive)" : ctxPct >= 60 ? "var(--warning)" : "var(--success)"

    const followUps = zh ? session.followUpsZh : session.followUpsEn
    const fIdx = followUps?.length ? state.afterFollowUpIdx % followUps.length : 0

    return `
      <div class="composer-outer composer-scrim ${spot(state, isMobile ? "O7" : "O2")}" style="padding:4px 0 12px" data-testid="after-composer-root">
        <div class="chat-column">
          ${
            !hasBlockingCard && followUps?.length && !state.followUpsDismissed
              ? `<div class="after-followup-single">
                  <button type="button" class="after-followup-main" data-action="use-followup" data-pane-session="${sid}" data-text="${esc(followUps[fIdx])}">
                    ${ic("cornerDownLeft", 13)}
                    <span class="truncate" style="flex:1">${esc(followUps[fIdx])}</span>
                    ${!isMobile ? '<span class="kbd" style="height:16px;font-size:9.5px">Tab</span>' : ""}
                  </button>
                  <button type="button" class="btn xs btn-ghost font-mono tabular-nums" data-action="cycle-after-followup" title="${zh ? "切换下一条追问建议" : "Next suggestion"}">${fIdx + 1}/${followUps.length} ${ic("chevronDown", 11)}</button>
                  <button type="button" class="icon-btn xs" data-action="dismiss-followups" title="Dismiss">${ic("x", 12)}</button>
                  ${!isMobile ? pin(state, "O2", "底部轻量收敛", "Calm Bottom Stack") : pin(state, "O7", "移动端视口优化", "Mobile 390px UX")}
                </div>`
              : ""
          }

          ${
            isStreaming && session.decision
              ? `<div class="composer-fused-shell has-deck ${session.decision.destructive ? "tone-danger" : "tone-warning"}" style="margin-bottom:8px">
                  <div class="after-decision-run-strip">
                    ${ic("loader2", 12, "anim-spin")}
                    <strong style="font-weight:600">${esc(t.runStatus.running)}</strong>
                    <span class="font-mono tabular-nums" style="color:var(--muted-foreground)">00:42 · ${esc(t.runStatus.tasks)}</span>
                    ${session.steerQueue?.length ? `<span class="badge badge-info" style="margin-left:auto">${ic("zap", 10)}<span>${esc(t.runStatus.queuedSteer.replace("{n}", String(session.steerQueue.length)))}</span></span>` : ""}
                    ${pin(state, "O2", "合并运行条与审批卡 +150px", "Fused Run + Approval")}
                  </div>
                  <div style="padding:10px 14px;display:flex;flex-direction:column;gap:8px;background:var(--popover)">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <span style="color:var(--destructive)">${ic("shieldAlert", 15)}</span>
                      <strong style="font-size:13px">${esc(session.decision.toolTitle)}</strong>
                      <span class="badge badge-danger">${esc(t.decision.destructive)}</span>
                      <span class="badge badge-secondary font-mono" style="margin-left:auto">${esc(session.decision.source)}</span>
                    </div>
                    <div class="decision-cmd-box" style="padding:6px 10px">$ ${esc(session.decision.command)}</div>
                    <div style="display:flex;align-items:center;justify-content:flex-end;gap:6px">
                      <button type="button" class="btn sm btn-danger-outline" data-action="resolve-decision" data-pane-session="${sid}" data-result="denied">${esc(t.decision.deny)}</button>
                      <button type="button" class="btn sm btn-outline" data-action="resolve-decision" data-pane-session="${sid}" data-result="always">${esc(t.decision.allowAlways)}</button>
                      <button type="button" class="btn sm btn-primary" data-action="resolve-decision" data-pane-session="${sid}" data-result="once">${esc(t.decision.allowOnce)}</button>
                    </div>
                  </div>
                </div>`
              : ""
          }

          ${
            session.planSteps && !state.planDismissed
              ? `<div class="plan-approval-card" style="margin-bottom:8px">
                  <div class="plan-approval-header" style="padding:7px 12px">
                    <span class="status-dot approval"></span>
                    <strong style="font-size:12.5px;flex:1">${esc(t.plan.cardTitle)}</strong>
                    <span class="badge badge-warning">Plan · ⇧Tab</span>
                    <button type="button" class="btn xs btn-primary" data-action="approve-plan" data-pane-session="${sid}">${ic("sparkles", 11)}<span>${esc(t.plan.approve)}</span></button>
                    <button type="button" class="btn xs btn-danger-outline" data-action="reject-plan" data-pane-session="${sid}">${esc(t.plan.reject)}</button>
                  </div>
                  <div class="plan-approval-body" style="max-height:130px;padding:7px 12px">
                    ${session.planSteps.map((st, i) => `<div style="display:flex;gap:6px;padding:2.5px 0;font-size:12px"><span class="font-mono" style="color:var(--muted-foreground)">${i + 1}.</span><span style="${st.done ? "text-decoration:line-through;color:var(--muted-foreground)" : ""}">${esc(zh ? st.zh : st.en)}</span></div>`).join("")}
                  </div>
                </div>`
              : ""
          }

          <!-- Preserve Cognia's authentic calm ComposerBox! -->
          <div class="composer-box ${hasBlockingCard ? "after-composer-slim" : ""} ${isPlanMode ? "plan-mode" : ""} ${isMobile ? "mobile-pill" : ""}">
            ${
              hasBlockingCard
                ? `<button type="button" class="icon-btn sm" data-action="add-mock-attachment" data-name="note.md">${ic("plus", 15)}</button>
                   <div class="composer-textarea-wrap">
                     <textarea class="composer-textarea" rows="1" placeholder="${esc(isStreaming ? t.composer.placeholderStreaming : t.plan.feedbackPlaceholder)}" data-input="composer-draft:${sid}" data-pane-session="${sid}">${esc(draftVal)}</textarea>
                   </div>
                   ${
                     isStreaming
                       ? `<button type="button" class="btn sm btn-secondary" data-action="send-followup-steer" data-pane-session="${sid}">${ic("cornerDownRight", 13)}<span>${esc(t.composer.steer)}</span></button>
                          <button type="button" class="send-circle-btn stop" style="width:30px;height:30px" data-action="stop-streaming" data-pane-session="${sid}">${ic("square", 12)}</button>`
                       : `<button type="button" class="send-circle-btn" style="width:30px;height:30px" data-action="send-message" data-pane-session="${sid}">${ic("arrowUp", 14)}</button>`
                   }`
                : `<div class="composer-textarea-wrap">
                     <textarea class="composer-textarea" rows="${isMobile ? 1 : 2}" style="${isMobile ? "min-height:28px" : ""}" placeholder="${esc(t.composer.placeholder)}" data-input="composer-draft:${sid}" data-pane-session="${sid}">${esc(draftVal)}</textarea>
                     ${!isMobile ? `<div class="composer-corner-actions"><button type="button" class="icon-btn xs" data-action="open-modal" data-modal="enhance" title="${esc(t.composer.enhance)}">${ic("wandSparkles", 13)}</button><button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.composer.saveTemplate)}" title="${esc(t.composer.saveTemplate)}">${ic("bookmarkPlus", 13)}</button></div>` : ""}
                   </div>
                   <div class="composer-left-actions">
                     <button type="button" class="icon-btn lg" data-action="add-mock-attachment" data-name="trace.json" title="${esc(t.composer.attach)}">${ic("plus", 16)}</button>
                     <button type="button" class="icon-btn lg" data-action="toggle-voice" title="${esc(t.composer.voice)}">${ic("mic", 16)}</button>
                     ${
                       !isMobile
                         ? `<button type="button" class="icon-btn sm" data-action="toast" data-msg="/ Commands">${ic("slash", 13)}</button>
                            <button type="button" class="icon-btn sm" data-action="toast" data-msg="@ Mention">${ic("atSign", 14)}</button>`
                         : `<button type="button" class="after-mobile-model-pill" data-action="toggle-mobile-sheet" data-sheet="quick-picker">
                              <span>${esc(currentModel.name.replace("Claude ", ""))}</span>
                              <span style="color:var(--effort-ultra)">· ${esc(zh ? currentEffort.labelZh : currentEffort.labelEn)}</span>
                              ${ic("chevronDown", 10)}
                            </button>`
                     }
                   </div>
                   <div class="composer-right-actions">
                     <button type="button" class="send-circle-btn" style="${isMobile ? "width:32px;height:32px" : ""}" data-action="send-message" data-pane-session="${sid}">${ic("arrowUp", 16)}</button>
                   </div>`
            }
          </div>

          ${
            !isMobile
              ? `<div class="composer-footer" style="margin-top:6px">
                  <button type="button" class="toolbar-chip" data-action="open-modal" data-modal="session-settings">${ic("sparkles", 12)}<span>${esc(currentModel.name)}</span>${ic("chevronDown", 10)}</button>
                  <button type="button" class="toolbar-chip ${currentEffort.ultra ? "ultra" : ""}" data-action="open-modal" data-modal="session-settings">${ic("brain", 12)}<span>${esc(zh ? currentEffort.labelZh : currentEffort.labelEn)}</span></button>
                  <button type="button" class="toolbar-chip ${isPlanMode ? "plan-active" : ""}" data-action="cycle-permission-mode" data-pane-session="${sid}">${ic(isPlanMode ? "notebookPen" : "shieldCheck", 12)}<span>${esc(isPlanMode ? t.composer.permPlan : t.composer.permDefault)}</span></button>
                  <span class="toolbar-divider"></span>
                  <button type="button" class="toolbar-chip" data-action="open-modal" data-modal="session-settings">${ic("terminal", 12)}<span>${esc(session.runtime || "Claude Code")}</span></button>
                  ${
                    session.skills?.length
                      ? `<button type="button" class="toolbar-chip" data-action="toast" data-msg="Active skills: ${esc(session.skills.join(", "))}">${ic("sparkles", 11)}<span>${session.skills.length} ${zh ? "技能" : "skills"}</span></button>`
                      : ""
                  }
                  <div class="toolbar-status-cluster">
                    <button type="button" class="toolbar-chip font-mono tabular-nums" data-action="open-workbench-panel" data-panel="usage">${esc(session.cost)}</button>
                    <button type="button" class="toolbar-chip font-mono tabular-nums" style="color:${ctxColor}" data-action="open-workbench-panel" data-panel="usage">${ctxPct}%
                      <svg width="16" height="16" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.5" fill="none" stroke="var(--border)" stroke-width="2.4"/><circle cx="10" cy="10" r="7.5" fill="none" stroke="${ctxColor}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${ctxDash.toFixed(1)}" stroke-dashoffset="${ctxOffset.toFixed(1)}" transform="rotate(-90 10 10)"/></svg>
                    </button>
                    <span class="icon-btn sm" style="color:var(--success-ink);cursor:default" title="${esc(t.composer.sandboxOs)}">${ic("shield", 13)}</span>
                  </div>
                </div>`
              : ""
          }
        </div>
      </div>
    `
  }

  /* ---------- O6: Quiet 3-Tab Single-Rail Workbench (Zero Colored Noise!) ---------- */
  function renderAfterWorkbenchHeader(state, t) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const primaryTabs = [
      { id: "artifacts", label: t.workbench.panels.artifacts },
      { id: "changes", label: zh ? "变更" : "Changes" },
      { id: "workspace", label: zh ? "文件" : "Files" },
    ]
    const overflowTabs = [
      "runContext",
      "sources",
      "sidechat",
      "usage",
      "teamMembers",
      "memory",
      "logs",
    ]
    const moreOpen = state.openPopover === "after-wb-more"
    const activeInOverflow = overflowTabs.includes(state.workbenchPanel)

    return `
      <div class="after-wb-nav" role="tablist">
        ${primaryTabs
          .map(
            (tab) =>
              `<button type="button" class="wb-tab ${state.workbenchPanel === tab.id ? "active" : ""}" data-action="set-workbench-panel" data-panel="${tab.id}">${esc(tab.label)}</button>`
          )
          .join("")}
        ${activeInOverflow ? `<button type="button" class="wb-tab active" data-action="toggle-popover" data-popover="after-wb-more">${esc(t.workbench.panels[state.workbenchPanel])}</button>` : ""}
        <div style="position:relative;flex-shrink:0">
          <button type="button" class="icon-btn xs ${moreOpen ? "active" : ""}" data-action="toggle-popover" data-popover="after-wb-more" title="${zh ? "更多面板" : "More panels"}">${ic("ellipsis", 14)}</button>
          ${
            moreOpen
              ? `<div class="popover-panel" style="top:30px;right:0;width:168px" data-stop-prop="1">
                  <div class="menu-list">
                    ${overflowTabs
                      .map(
                        (
                          pid
                        ) => `<button type="button" class="menu-item" data-action="set-workbench-panel-close" data-panel="${pid}">
                          <span style="width:14px">${state.workbenchPanel === pid ? ic("check", 12) : ""}</span>
                          <span>${esc(t.workbench.panels[pid])}</span>
                        </button>`
                      )
                      .join("")}
                  </div>
                </div>`
              : ""
          }
        </div>
      </div>
      ${pin(state, "O6", "去48px竖轨", "+48px")}
      <button type="button" class="icon-btn xs" data-action="toggle-workbench" title="${esc(t.workbench.close)}">${ic("x", 14)}</button>
    `
  }

  function renderAfterWorkbenchDock(state, t, session, isSplitCompare = false) {
    if (!state.workbenchOpen || isSplitCompare) return ""
    const projectedIntoTitleBar = state.shell === "tauri" && state.workbenchMode !== "focus"
    return `
      <section class="workbench-dock ${spot(state, "O6")}" style="width:${state.workbenchWidth}px" data-testid="after-workbench">
        <div class="workbench-main">
          ${!projectedIntoTitleBar ? `<header class="workbench-header">${renderAfterWorkbenchHeader(state, t)}</header>` : ""}
          <div class="workbench-content" data-scroll-key="after-wb-content">
            ${window.RENDER_WORKBENCH.renderWorkbenchPanelBody(state, t, session)}
          </div>
        </div>
      </section>
    `
  }

  /* ---------- Full After Chat Pane (with Full Message Actions + Toolbar Sources + Minimap!) ---------- */
  function renderAfterChatPane(state, t, session, opts = {}) {
    if (!session) return window.RENDER_CHAT.renderWelcomeSurface(state, t)
    const zh = state.lang === "zh"
    const isMobile = Boolean(opts.isMobile)
    const isWebInlineHeader = !isMobile && !opts.isSplitCompare && state.shell === "web"
    const ic = window.ICONS
    const scrollerKey = opts.scrollKey || "after-scroller-" + session.id

    return `
      <div class="chat-pane" data-msg-display="${state.msgDisplay}" data-chat-text-size="${state.chatTextSize}">
        ${
          isWebInlineHeader
            ? `<header class="chat-header-inline ${spot(state, "O1")}" data-testid="after-web-chat-header">
                <button type="button" class="icon-btn" data-action="toggle-sidebar" title="${esc(t.titleBar.togglePrimary)}">
                  ${ic(state.sidebarCollapsed ? "panelLeftOpen" : "panelLeftClose", 15)}
                </button>
                ${renderAfterCenterIdentity(state, t, session)}
                ${renderAfterHeaderActionCluster(state, t, session, true)}
              </header>`
            : ""
        }

        <div class="chat-stage">
          ${!isMobile && state.workbenchOpen && state.summaryOpen ? window.RENDER_CHAT.renderSessionSummaryCard(state, t, session, false) : ""}

          <div class="transcript-stage">
            <div class="message-lane">
              <div class="message-scroller" role="log" data-scroll-key="${scrollerKey}" data-smooth-scroller="1">
                <div class="reading-column" style="${isMobile ? "padding:12px 14px 16px" : "padding:18px 20px 24px"}">
                  ${(session.messages || [])
                    .map((msg) => {
                      if (msg.type === "unread-divider") {
                        return `<div class="unread-divider"><span>${esc(t.transcript.unreadDivider)}</span></div>`
                      }
                      if (msg.type === "compact-boundary") {
                        return `<div class="compact-boundary"><span class="compact-boundary-line"></span>${ic("scissors", 11)}<span>${esc(t.transcript.compactBoundary)}</span><span class="font-mono">${esc(msg.beforeTokens)} → ${esc(msg.afterTokens)}</span><span class="compact-boundary-line"></span></div>`
                      }
                      if (msg.role === "user") {
                        const text =
                          (zh ? msg.variantsZh : msg.variantsEn)[msg.branchIndex ?? 0] || ""
                        return `
                          <article class="msg-row" data-msg-id="${msg.id}">
                            <div class="msg-shell is-user">
                              <div class="user-bubble">
                                ${msg.attachments?.length ? `<div class="user-attachments">${msg.attachments.map((a) => `<span class="attach-pill">${ic(a.type === "image" ? "image" : "fileCode", 12)}<span>${esc(a.name)}</span></span>`).join("")}</div>` : ""}
                                ${msg.mentions?.length ? `<div style="margin-bottom:5px;display:flex;gap:4px">${msg.mentions.map((m) => `<span class="mention-pill-inline">${esc(m)}</span>`).join("")}</div>` : ""}
                                <div>${esc(text)}</div>
                              </div>
                              <div class="msg-actions-line ${msg.branchTotal > 1 ? "always-visible" : ""}">
                                ${
                                  msg.branchTotal > 1
                                    ? `<span class="branch-nav"><button type="button" class="icon-btn xs" data-action="toast" data-msg="Branch">${ic("chevronLeft", 13)}</button><span class="tabular-nums">${(msg.branchIndex ?? 0) + 1} / ${msg.branchTotal}</span><button type="button" class="icon-btn xs" data-action="toast" data-msg="Branch">${ic("chevronRight", 13)}</button></span>`
                                    : ""
                                }
                                <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc(text)}">${ic("copy", 13)}</button>
                                <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.edit)}">${ic("pencil", 13)}</button>
                                <button type="button" class="icon-btn xs" data-action="open-modal" data-modal="branch">${ic("gitBranch", 13)}</button>
                              </div>
                            </div>
                          </article>
                        `
                      }
                      return `
                        <article class="msg-row" data-msg-id="${msg.id}">
                          <div class="msg-shell is-assistant">
                            ${msg.speaker ? `<div class="msg-header"><span class="avatar-badge sm circle" style="background:${msg.speakerColor}">${esc(msg.speakerGlyph)}</span><span class="msg-speaker">${esc(msg.speaker)}</span><span class="badge badge-secondary font-mono">${esc(msg.model)}</span></div>` : ""}
                            <div class="assistant-body">
                              ${renderAfterProcessLine(state, t, session, msg)}
                              <div class="typeset-chat">${zh ? msg.markdownZh : msg.markdownEn}</div>
                              ${
                                msg.artifact && !isMobile
                                  ? `<div class="artifact-card">
                                      <div class="artifact-card-header">
                                        <div class="artifact-type-icon">${ic("fileCode", 15)}</div>
                                        <div class="artifact-card-info">
                                          <div class="artifact-card-title">${esc(msg.artifact.title)}</div>
                                          <div class="artifact-card-meta font-mono">${esc(msg.artifact.type)} · ${msg.artifact.lines} lines · v${msg.artifact.version}</div>
                                        </div>
                                        <button type="button" class="btn xs btn-outline" data-action="open-workbench-panel" data-panel="artifacts">${ic("panelRightOpen", 12)}<span>${esc(t.transcript.openInWorkbench)}</span></button>
                                      </div>
                                      <div class="artifact-card-body">${window.RENDER_CHAT.renderArtifactInlinePreview(state, msg.artifact, false)}</div>
                                    </div>`
                                  : ""
                              }
                            </div>
                            ${renderAfterAssistantFooter(state, t, session, msg)}
                          </div>
                        </article>
                      `
                    })
                    .join("")}
                </div>
              </div>
              <div class="jump-pill-wrap composer-scrim" data-jump-pill-for="${scrollerKey}">
                <button type="button" class="jump-pill" data-action="smooth-scroll-bottom" data-target-scroll="${scrollerKey}">
                  ${ic("arrowDown", 13)}
                  <span>${esc(t.transcript.jumpToBottom)}</span>
                </button>
              </div>
            </div>
          </div>
          ${renderAfterComposer(state, t, session, { isMobile })}
        </div>
      </div>
    `
  }

  /* ---------- Full After Desktop (Tauri vs Web!) ---------- */
  function renderAfterDesktop(state, t, session, isSplitCompare = false) {
    const isWeb = state.shell === "web"
    return `
      <div class="desktop-shell">
        ${!isSplitCompare && isWeb ? renderWebBrowserBar(state) : ""}
        ${!isSplitCompare && !isWeb ? renderAfterTitleBar(state, t, session) : ""}
        <div class="desktop-body">
          ${!isSplitCompare ? window.RENDER_SHELL.renderGuildRail(state, t) : ""}
          <div class="desktop-center-col">
            <div class="workspace-row">
              ${!isSplitCompare ? renderAfterSidebar(state, t, isWeb) : ""}
              <div class="chat-main-area">
                <div class="chat-pane-group">
                  ${renderAfterChatPane(state, t, session, { isSplitCompare, scrollKey: isSplitCompare ? "split-after-scroll" : "after-scroller-" + session.id })}
                </div>
                ${!isSplitCompare && !state.workbenchOpen ? renderCodexSummarySidebar(state, t, session, isWeb) : ""}
                ${renderAfterWorkbenchDock(state, t, session, isSplitCompare)}
              </div>
            </div>
          </div>
        </div>
        ${!isSplitCompare ? window.RENDER_SHELL.renderStatusBar(state, t, session) : ""}
      </div>
    `
  }

  /* ---------- Full After Mobile (390px) ---------- */
  function renderAfterMobile(state, t, session) {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    return `
      <div class="mobile-phone-frame ${spot(state, "O7")}" data-testid="after-mobile-shell">
        <header class="mobile-topbar ${spot(state, "O1")}">
          <button type="button" class="icon-btn lg" data-action="toggle-mobile-drawer">${ic("menu", 18)}</button>
          <button type="button" style="flex:1;min-width:0;border:none;background:transparent;text-align:left;padding:0;display:flex;flex-direction:column;gap:1px" data-action="toggle-mobile-sheet" data-sheet="summary">
            <span class="truncate" style="font-size:13.5px;font-weight:600;color:var(--foreground)">${esc(zh ? session.titleZh : session.titleEn)}</span>
            <span class="truncate font-mono" style="font-size:10px;color:var(--muted-foreground);display:inline-flex;align-items:center;gap:4px">
              <span>${esc(state.activeWorkspace)}</span>
              <span style="color:var(--success-ink)">+${session.summary.changesAdd}</span>
              <span style="color:var(--destructive)">−${session.summary.changesDel}</span>
              ${ic("chevronDown", 9)}
            </span>
          </button>
          <button type="button" class="icon-btn" data-action="new-chat" title="${esc(t.sidebar.newChat)}">${ic("squarePen", 16)}</button>
          <button type="button" class="icon-btn" data-action="toggle-mobile-sheet" data-sheet="workbench" title="More & Workbench">${ic("moreVertical", 16)}</button>
        </header>

        ${renderAfterChatPane(state, t, session, { isMobile: true, scrollKey: "after-mobile-scroll" })}

        ${
          state.mobileSheet === "quick-picker"
            ? `<div class="mobile-sheet-overlay" data-action="close-mobile-sheet">
                <div class="mobile-sheet-card" data-stop-prop="1">
                  <div class="modal-header" style="padding:10px 14px">
                    <strong style="font-size:13px">${zh ? "快捷切换模型与思考深度" : "Quick Model & Effort Picker"}</strong>
                    <button type="button" class="icon-btn sm" data-action="close-mobile-sheet">${ic("x", 15)}</button>
                  </div>
                  <div style="padding:12px;display:flex;flex-direction:column;gap:10px">
                    <div class="menu-section-label">${zh ? "模型" : "Model"}</div>
                    <div style="display:flex;flex-wrap:wrap;gap:6px">
                      ${window.CHAT_DATA.models
                        .slice(0, 4)
                        .map(
                          (m) =>
                            `<button type="button" class="btn xs ${session.model === m.id ? "btn-primary" : "btn-outline"}" data-action="select-model" data-pane-session="${session.id}" data-model="${m.id}">${esc(m.name)}</button>`
                        )
                        .join("")}
                    </div>
                    <div class="menu-section-label">${zh ? "思考深度" : "Effort"}</div>
                    <div style="display:flex;flex-wrap:wrap;gap:6px">
                      ${window.CHAT_DATA.efforts
                        .filter((e) => e.id !== "off")
                        .map(
                          (e) =>
                            `<button type="button" class="btn xs ${session.effort === e.id ? "btn-primary" : "btn-outline"}" style="${e.ultra && session.effort !== e.id ? "color:var(--effort-ultra)" : ""}" data-action="select-effort" data-pane-session="${session.id}" data-effort="${e.id}">${esc(zh ? e.labelZh : e.labelEn)}</button>`
                        )
                        .join("")}
                    </div>
                  </div>
                </div>
              </div>`
            : ""
        }
      </div>
    `
  }

  return {
    renderAfterDesktop,
    renderAfterMobile,
    renderAfterChatPane,
    renderWebBrowserBar,
  }
})()
