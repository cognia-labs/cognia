/* ============================================================================
 * Cognia Conversation Detail Page — Before / After Interactive Comparison Studio
 * ============================================================================ */

;(function () {
  const deepClone = (v) => JSON.parse(JSON.stringify(v))
  const esc = (s) => window.escapeHtml(s)

  const state = {
    viewMode: "after", // 'before' | 'after' | 'split'
    showPins: true,
    focusedOpt: "O1", // 'O1'..'O7' | null
    inspectorOpen: true,

    lang: "zh",
    theme: "light",
    shell: "tauri",
    scenario: "direct", // direct | streaming | plan | team | mobile
    zoom: 100,
    density: "comfortable",
    msgDisplay: "default",
    chatTextSize: "md",
    chatSpacing: "default",
    activeWorkspace: "cognia-next",

    guildRailCollapsed: false,
    sidebarCollapsed: false,
    sidebarWidth: 256,
    workbenchOpen: true,
    workbenchWidth: 420,
    workbenchMode: "narrow",
    workbenchPanel: "artifacts",
    highlightedFile: null,
    unreadArtifact: true,
    terminalOpen: false,
    terminalHeight: 190,
    terminalMaximized: false,
    terminalTab: "zsh",
    terminalTabs: [
      {
        id: "zsh",
        label: "zsh · cognia-next",
        html: `<div style="color:#86efac">✓ pnpm test passed (14/14)</div>`,
      },
    ],
    statusBarCollapsed: false,
    summaryOpen: false,
    afterSummaryDockOpen: true,
    afterCtxExpanded: true,
    afterEnvExpanded: false,
    afterFollowUpIdx: 0,
    afterSidebarSearchOpen: false,

    sidebarSearch: "",
    sidebarFilter: "all",
    sidebarShowArchived: false,
    sidebarMultiSelect: false,
    sidebarSelectedIds: [],
    sidebarShowPreview: true,
    sidebarShowMeta: false,
    collapsedSections: {},
    folders: deepClone(window.CHAT_DATA.folders),
    renamingSessionId: null,
    renamingDraft: "",

    sessions: deepClone(window.CHAT_DATA.sessions),
    activeSessionId: "sess-perf",
    splitSessionId: null,

    expandedIds: {
      "fold-m-2": true,
      "group-m-2": true,
      "reason-m-2": true,
      "sources-m-2": true,
      "fold-ml-2": true,
      "group-ml-2": true,
      "tl-3": true,
      "run-status-detail": true,
    },
    undoneCompactIds: {},
    inChatSearchOpen: false,
    inChatSearch: "",
    inChatHitIdx: 0,
    timelineExpanded: false,
    timelineBookmarksOnly: false,
    activeTurnId: "m-1",
    showJumpPill: false,
    msgMultiSelect: false,
    selectedMsgIds: [],
    editingMsgId: null,
    editingSessionId: null,
    editingMsgDraft: "",
    artifactViewMode: "preview",
    artifactVersion: 2,

    composerDrafts: { "sess-live": "如果 CI 通过请顺便生成本轮变更日志" },
    heroDraft: "",
    heroModel: "claude-sonnet-4-5",
    heroEffort: "ultracode",
    heroPermMode: "default",
    effortView: "slider",
    triggerSelectedIdx: 0,
    isDraggingFile: false,
    replyToText: "",
    stagedAttachments: [],
    webSearchEnabled: false,
    voiceListening: false,
    followUpsDismissed: false,
    planDismissed: false,
    planFeedback: "",
    decisionCollapsed: false,
    decisionResolved: false,
    denyReasonOpen: false,
    denyReasonDraft: "",
    askSelected: 0,
    diagnosticDismissed: false,
    welcomeStyle: "rich",
    asideDraft: "",
    asideMessages: [
      { role: "user", zh: "overscan 降到 3 会闪白吗？", en: "Will overscan=3 flicker?" },
      {
        role: "assistant",
        zh: "120Hz 屏建议维持 overscan=5~6。",
        en: "Keep overscan=5–6 on 120Hz displays.",
      },
    ],

    openPopover: null,
    popoverAnchor: null,
    activeModal: null,
    cmdQuery: "",
    cmdScope: 0,
    exportFormat: "html",
    exportTheme: "arknights",
    exportIncludeMeta: true,
    exportIncludeTime: true,
    exportIncludeTokens: true,
    exportIncludeBranches: false,
    branchDest: "session",
    branchMode: "direct",
    branchWorkingSet: "as-of",
    branchSummaryDraft: "",
    selectionToolbar: null,
    mobileDrawerOpen: false,
    mobileSheet: null,
    toasts: [],
  }

  function getSessionById(id) {
    return state.sessions.find((s) => s.id === id) || null
  }
  function getActiveSession() {
    return getSessionById(state.activeSessionId) || state.sessions[0]
  }

  function showToast(msg) {
    const id = Date.now() + Math.random()
    state.toasts.push({ id, msg: String(msg) })
    render()
    setTimeout(() => {
      state.toasts = state.toasts.filter((x) => x.id !== id)
      render()
    }, 2200)
  }

  function applyScenario(sc) {
    state.scenario = sc
    state.openPopover = null
    state.activeModal = null
    state.mobileSheet = null
    if (sc === "direct") {
      state.activeSessionId = "sess-perf"
      state.workbenchOpen = true
      state.workbenchPanel = "artifacts"
      state.summaryOpen = state.focusedOpt === "O4"
    } else if (sc === "streaming") {
      state.activeSessionId = "sess-live"
      state.decisionResolved = false
      state.decisionCollapsed = false
      state.workbenchOpen = false
      state.summaryOpen = false
    } else if (sc === "plan") {
      state.activeSessionId = "sess-plan"
      state.planDismissed = false
      state.workbenchOpen = true
      state.workbenchPanel = "runContext"
      state.summaryOpen = false
    } else if (sc === "team") {
      state.activeSessionId = "sess-team"
      state.workbenchOpen = true
      state.workbenchPanel = "teamMembers"
      state.summaryOpen = false
    } else if (sc === "mobile") {
      state.activeSessionId = "sess-perf"
      state.workbenchOpen = false
      state.summaryOpen = false
    }
  }

  function focusOptimization(optId) {
    const opt = window.COMPARE_OPTIMIZATIONS.find((o) => o.id === optId)
    if (!opt) return
    state.focusedOpt = optId
    state.inspectorOpen = true
    applyScenario(opt.scenario)
    if (optId === "O4") {
      state.workbenchOpen = false
      state.summaryOpen = true
      state.afterSummaryDockOpen = true
    } else {
      state.summaryOpen = false
    }
    if (optId === "O8") {
      state.expandedIds["sources-m-2"] = true
      state.openPopover = "toolbar-src-m-2"
    } else {
      state.openPopover = null
    }
    render()
    if (optId === "O8") {
      requestAnimationFrame(() => {
        document
          .querySelectorAll('.sources-block, [data-testid="after-msg-actions-m-2"]')
          .forEach((el) => {
            el.scrollIntoView({ behavior: "smooth", block: "end" })
          })
      })
    }
  }

  /* ---------- Comparison Studio Top Header ---------- */
  function renderStudioHeader() {
    const ic = window.ICONS
    const zh = state.lang === "zh"
    const scList = [
      { id: "direct", zh: "主对话", en: "Rich Chat" },
      { id: "streaming", zh: "流式审批", en: "Live Approval" },
      { id: "plan", zh: "计划模式", en: "Plan Mode" },
      { id: "team", zh: "团队评审", en: "Team Room" },
      { id: "mobile", zh: "移动端 390px", en: "Mobile 390px" },
    ]

    return `
      <div class="cmp-header" data-testid="compare-studio-header">
        <div class="cmp-bar-top">
          <div class="cmp-brand">
            ${window.CHAT_DATA.ICON_DATA_URI ? `<img src="${window.CHAT_DATA.ICON_DATA_URI}" alt="Cognia" />` : ic("sparkles", 16)}
            <span>${zh ? "Cognia 对话详情页 · 前后优化对照原型" : "Cognia Chat Detail · Before / After Compare"}</span>
          </div>

          <!-- Tactile Mode Switcher -->
          <div class="cmp-mode-group" role="tablist">
            <button type="button" class="cmp-mode-btn ${state.viewMode === "before" ? "active-before" : ""}" data-action="set-view-mode" data-mode="before">
              <span>${zh ? "现状 Before" : "Before (Current)"}</span>
            </button>
            <button type="button" class="cmp-mode-btn ${state.viewMode === "after" ? "active-after" : ""}" data-action="set-view-mode" data-mode="after">
              <span>${zh ? "优化后 After" : "After (Redesigned)"}</span>
            </button>
            <button type="button" class="cmp-mode-btn ${state.viewMode === "split" ? "active-split" : ""}" data-action="set-view-mode" data-mode="split">
              ${ic("columns2", 13)}
              <span>${zh ? "左右分屏对比" : "Side-by-Side"}</span>
            </button>
          </div>

          <span class="cmp-space-hint"><span class="kbd">Space</span> ${zh ? "一键闪切对比" : "Quick flip"}</span>

          <div style="margin-left:auto;display:flex;align-items:center;gap:5px;flex-wrap:wrap">
            <div class="cmp-shell-group" role="tablist" aria-label="Platform shell">
              <button type="button" class="cmp-shell-btn ${state.scenario !== "mobile" && state.shell === "tauri" ? "active" : ""}" data-action="set-platform" data-platform="tauri">${ic("monitor", 12)}<span>${zh ? "桌面 Tauri" : "Desktop"}</span></button>
              <button type="button" class="cmp-shell-btn ${state.scenario !== "mobile" && state.shell === "web" ? "active" : ""}" data-action="set-platform" data-platform="web">${ic("globe", 12)}<span>${zh ? "网页 Web" : "Web"}</span></button>
              <button type="button" class="cmp-shell-btn ${state.scenario === "mobile" ? "active" : ""}" data-action="set-platform" data-platform="mobile">${ic("smartphone", 12)}<span>${zh ? "移动 390px" : "Mobile"}</span></button>
            </div>
            <select class="select-native" style="height:26px;font-size:11.5px" data-change="cmp-scenario">
              ${scList.map((sc) => `<option value="${sc.id}" ${state.scenario === sc.id ? "selected" : ""}>${esc(zh ? sc.zh : sc.en)}</option>`).join("")}
            </select>
            <button type="button" class="proto-btn ${state.showPins ? "active" : ""}" data-action="toggle-pins">
              <span>${zh ? `标注 ${state.showPins ? "ON" : "OFF"}` : `Pins ${state.showPins ? "ON" : "OFF"}`}</span>
            </button>
            <button type="button" class="proto-btn ${state.inspectorOpen ? "active" : ""}" data-action="toggle-inspector">
              ${ic("info", 12)}
              <span>${zh ? "说明" : "Diff"}</span>
            </button>
            <button type="button" class="proto-btn" data-action="toggle-lang">${zh ? "中 / EN" : "EN / 中"}</button>
            <button type="button" class="proto-btn" data-action="toggle-theme">${ic(state.theme === "dark" ? "sun" : "moon", 12)}</button>
          </div>
        </div>

        <!-- O1–O8 Guided Optimization Tour Bar -->
        <div class="cmp-tour-bar" data-testid="compare-tour-bar">
          <span class="cmp-tour-label">${zh ? "8 项核心优化定位：" : "8 Optimizations:"}</span>
          ${window.COMPARE_OPTIMIZATIONS.map(
            (
              opt
            ) => `<button type="button" class="cmp-opt-chip ${state.focusedOpt === opt.id ? "active" : ""}" data-action="focus-opt" data-opt="${opt.id}">
              <span class="cmp-opt-num">${opt.id}</span>
              <span>${esc(zh ? opt.shortZh : opt.shortEn)}</span>
            </button>`
          ).join("")}
          ${
            state.focusedOpt
              ? `<button type="button" class="btn xs btn-ghost" style="margin-left:auto" data-action="clear-focus-opt">${zh ? "收起聚焦" : "Clear focus"}</button>`
              : ""
          }
        </div>
        ${renderDiffRibbon()}
      </div>
    `
  }

  /* ---------- Zero-Occlusion Collapsible Optimization Diff Ribbon ---------- */
  function renderDiffRibbon() {
    if (!state.inspectorOpen || !state.focusedOpt) return ""
    const list = window.COMPARE_OPTIMIZATIONS
    const idx = list.findIndex((o) => o.id === state.focusedOpt)
    const opt = list[idx]
    if (!opt) return ""
    const ic = window.ICONS
    const zh = state.lang === "zh"

    return `
      <div class="diff-ribbon" data-testid="diff-ribbon">
        <div class="diff-ribbon-col before">
          <span class="pin-badge before">${opt.id} Before</span>
          <div>${esc(zh ? opt.beforeZh : opt.beforeEn)}</div>
        </div>
        <div class="diff-ribbon-col after">
          <span class="pin-badge after">${opt.id} After</span>
          <div>${esc(zh ? opt.afterZh : opt.afterEn)}</div>
        </div>
        <div class="diff-ribbon-actions">
          <span class="diff-metric-pill">${ic("sparkles", 12)}<span>${esc(zh ? opt.metricZh : opt.metricEn)}</span></span>
          <div style="display:inline-flex;gap:4px;align-items:center">
            <button type="button" class="btn xs btn-outline" data-action="step-opt" data-delta="-1">${ic("chevronLeft", 12)}</button>
            <button type="button" class="btn xs btn-outline" data-action="step-opt" data-delta="1">${ic("chevronRight", 12)}</button>
            <button type="button" class="btn xs" style="background:${state.viewMode === "before" ? "#059669" : "#dc2626"};color:#fff" data-action="quick-flip">
              ${state.viewMode === "before" ? (zh ? "切到 After →" : "Flip to After →") : zh ? "← 切回 Before" : "← Flip to Before"}
            </button>
            <button type="button" class="icon-btn xs" data-action="toggle-inspector" title="Hide ribbon">${ic("x", 13)}</button>
          </div>
        </div>
      </div>
    `
  }

  /* ---------- Render Before Desktop (supports BOTH Tauri Global TitleBar AND Web 3-Column Inline Headers!) ---------- */
  function renderBeforeDesktop(t, session, isSplitCompare = false) {
    const isWeb = state.shell === "web"
    const html = `
      <div class="desktop-shell" data-mode="before">
        ${!isSplitCompare && isWeb ? window.RENDER_AFTER.renderWebBrowserBar(state) : ""}
        ${!isSplitCompare && !isWeb ? window.RENDER_SHELL.renderTitleBar(state, t, session) : ""}
        <div class="desktop-body">
          ${!isSplitCompare ? window.RENDER_SHELL.renderGuildRail(state, t) : ""}
          <div class="desktop-center-col">
            <div class="workspace-row">
              ${!isSplitCompare ? window.RENDER_SHELL.renderChannelList(state, t, false) : ""}
              <div class="chat-main-area">
                <div class="chat-pane-group">
                  ${window.RENDER_CHAT.renderChatPane(state, t, session, { isSecondarySplit: false, paneKey: isSplitCompare ? "split-before" : "primary", showInlineHeader: !isSplitCompare && isWeb })}
                </div>
                ${!isSplitCompare ? window.RENDER_WORKBENCH.renderWorkbenchDock(state, t, session) : ""}
              </div>
            </div>
          </div>
        </div>
        ${!isSplitCompare ? window.RENDER_SHELL.renderStatusBar(state, t, session) : ""}
      </div>
    `
    return html
  }

  /* ---------- Inject Red Before-Mode Pins & Spotlights Cleanly into the DOM ---------- */
  function decorateBeforeView(root) {
    const zh = state.lang === "zh"
    const map = [
      {
        id: "O1",
        sel: state.shell === "web" ? '[data-testid="chat-header"]' : '[data-testid="title-bar"]',
        pinTarget:
          state.shell === "web"
            ? '[data-testid="chat-header"] .chat-header-identity'
            : '[data-testid="title-bar-outlet-center"]',
      },
      {
        id: "O2",
        sel: '[data-testid="composer-root"]',
        pinTarget: '[data-testid="composer-footer"]',
      },
      { id: "O3", sel: '[data-testid="turn-process-fold"]', pinTarget: ".turn-process-trigger" },
      { id: "O4", sel: '[data-testid="session-summary-card"]', pinTarget: ".summary-card-header" },
      {
        id: "O5",
        sel: '[data-testid="channel-list"]',
        pinTarget: '[data-testid="channel-list-search-row"]',
      },
      {
        id: "O6",
        sel: '[data-testid="context-workbench"]',
        pinTarget:
          state.shell === "web"
            ? '[data-testid="context-workbench-header"]'
            : '[data-testid="title-bar-outlet-end"]',
      },
      { id: "O7", sel: '[data-testid="mobile-shell"]', pinTarget: ".mobile-topbar" },
      { id: "O8", sel: ".sources-block", pinTarget: ".sources-trigger" },
    ]

    map.forEach((m) => {
      const container = root.querySelector(
        `[data-mode="before"] ${m.sel}, .cmp-before-wrap ${m.sel}`
      )
      if (container && state.focusedOpt === m.id) {
        container.classList.add("spotlight-before")
      }
      if (state.showPins) {
        const target = root.querySelector(
          `[data-mode="before"] ${m.pinTarget}, .cmp-before-wrap ${m.pinTarget}`
        )
        if (target && !target.querySelector(`.pin-badge[data-opt="${m.id}"]`)) {
          const btn = document.createElement("button")
          btn.type = "button"
          btn.className = "pin-badge before"
          btn.setAttribute("data-action", "focus-opt")
          btn.setAttribute("data-opt", m.id)
          btn.textContent = `! ${m.id}`
          btn.title = zh ? `点击查看 ${m.id} 现状痛点` : `Inspect ${m.id} friction`
          target.appendChild(btn)
        }
      }
    })
  }

  function render() {
    const root = document.getElementById("app")
    if (!root) return

    const scrollSnapshot = {}
    root.querySelectorAll("[data-scroll-key]").forEach((el) => {
      scrollSnapshot[el.getAttribute("data-scroll-key")] = el.scrollTop
    })

    document.documentElement.classList.toggle("dark", state.theme === "dark")
    const t = window.CHAT_I18N[state.lang]
    const zh = state.lang === "zh"
    const session = getActiveSession()

    let stageHtml = ""
    if (state.scenario === "mobile") {
      if (state.viewMode === "split") {
        stageHtml = `
          <div class="cmp-mobile-dual">
            <div class="cmp-mobile-col cmp-before-wrap">
              <span class="pin-badge before" style="height:24px;padding:0 10px;font-size:11.5px">${zh ? "Before · 现状 390px（底部堆叠占 45% 屏高）" : "Before · Current 390px"}</span>
              ${window.RENDER_SHELL.renderMobileShell(state, t, session)
                .replace('<div class="mobile-stage">', "")
                .replace(/<\/div>\s*$/, "")}
            </div>
            <div class="cmp-mobile-col">
              <span class="pin-badge after" style="height:24px;padding:0 10px;font-size:11.5px">${zh ? "After · 优化后 390px（阅读视口 +115px · 一键模型弹层）" : "After · Redesigned 390px (+115px viewport)"}</span>
              ${window.RENDER_AFTER.renderAfterMobile(state, t, session)}
            </div>
          </div>
        `
      } else if (state.viewMode === "before") {
        stageHtml = `<div class="cmp-before-wrap" style="display:flex;flex:1;min-height:0">${window.RENDER_SHELL.renderMobileShell(state, t, session)}</div>`
      } else {
        stageHtml = `<div class="mobile-stage">${window.RENDER_AFTER.renderAfterMobile(state, t, session)}</div>`
      }
    } else if (state.viewMode === "split") {
      stageHtml = `
        <div class="cmp-split-stage" data-testid="compare-split-stage">
          <div class="cmp-split-col cmp-before-wrap">
            <div class="cmp-split-banner before">
              <span>${zh ? "Before · 现状复刻（未优化）" : "Before · Current Implementation"}</span>
              <span class="font-mono" style="font-size:10.5px;opacity:0.85">${zh ? "高堆叠 · 平权过程 · 浮动遮挡" : "Heavy stack · Flat process"}</span>
            </div>
            ${renderBeforeDesktop(t, session, true)}
          </div>
          <div class="cmp-split-col">
            <div class="cmp-split-banner after">
              <span>${zh ? "After · 优化方案（O1–O8）" : "After · Redesigned (O1–O8)"}</span>
              <span class="font-mono" style="font-size:10.5px;opacity:0.85">${zh ? "摘要过程卡 · 零遮挡状态条 · 轻量底部" : "Summary bar · Zero overlap · Slim footer"}</span>
            </div>
            ${window.RENDER_AFTER.renderAfterDesktop(state, t, session, true)}
          </div>
        </div>
      `
    } else if (state.viewMode === "before") {
      stageHtml = renderBeforeDesktop(t, session, false)
    } else {
      stageHtml = window.RENDER_AFTER.renderAfterDesktop(state, t, session, false)
    }

    const toastHtml = state.toasts.length
      ? `<div class="toast-stack">${state.toasts.map((x) => `<div class="toast-item">${window.ICONS("circleCheck", 14)}<span>${esc(x.msg)}</span></div>`).join("")}</div>`
      : ""

    root.innerHTML = `
      <div class="proto-root">
        ${renderStudioHeader()}
        ${stageHtml}
        ${window.RENDER_SHELL.renderPortalPopover(state, t)}
        ${window.RENDER_WORKBENCH.renderModals(state, t, session)}
        ${toastHtml}
      </div>
    `

    decorateBeforeView(root)

    root.querySelectorAll("[data-scroll-key]").forEach((el) => {
      const k = el.getAttribute("data-scroll-key")
      if (scrollSnapshot[k] != null) el.scrollTop = scrollSnapshot[k]
    })

    // Zero-stutter pure-CSS Jump Pill binding on EVERY message-scroller (never calls render() mid-scroll!)
    root.querySelectorAll(".message-scroller").forEach((scroller) => {
      const scKey = scroller.getAttribute("data-scroll-key")
      const sid = scroller.getAttribute("data-scroller-id")
      const pill =
        root.querySelector(`[data-jump-pill-for="${CSS.escape(scKey || "")}"]`) ||
        root.querySelector(`[data-jump-pill-for="${CSS.escape(sid || "")}"]`)
      if (!pill) return
      let rafPending = false
      const sync = () => {
        rafPending = false
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
        pill.classList.toggle("visible", dist > 120)
      }
      sync()
      scroller.addEventListener(
        "scroll",
        () => {
          if (!rafPending) {
            rafPending = true
            requestAnimationFrame(sync)
          }
        },
        { passive: true }
      )
    })
  }

  /* ---------- Event Delegation ---------- */
  document.addEventListener("click", (e) => {
    const stopEl = e.target.closest("[data-stop-prop]")
    const rawActionEl = e.target.closest("[data-action]")
    const actionEl = rawActionEl && (!stopEl || stopEl.contains(rawActionEl)) ? rawActionEl : null

    if (!actionEl) {
      if (!stopEl && !e.target.closest(".popover-panel")) {
        if (state.openPopover) {
          state.openPopover = null
          render()
        }
      }
      return
    }

    const action = actionEl.getAttribute("data-action")
    const session = getActiveSession()

    switch (action) {
      case "set-view-mode":
        state.viewMode = actionEl.getAttribute("data-mode")
        state.openPopover = null
        render()
        break
      case "quick-flip":
        state.viewMode = state.viewMode === "before" ? "after" : "before"
        render()
        break
      case "focus-opt":
        focusOptimization(actionEl.getAttribute("data-opt"))
        break
      case "clear-focus-opt":
        state.focusedOpt = null
        state.inspectorOpen = false
        state.summaryOpen = false
        render()
        break
      case "step-opt": {
        const list = window.COMPARE_OPTIMIZATIONS
        const cur = list.findIndex((x) => x.id === state.focusedOpt)
        const next = (cur + Number(actionEl.getAttribute("data-delta")) + list.length) % list.length
        focusOptimization(list[next].id)
        break
      }
      case "toggle-pins":
        state.showPins = !state.showPins
        render()
        break
      case "toggle-inspector":
        state.inspectorOpen = !state.inspectorOpen
        if (state.inspectorOpen && !state.focusedOpt) state.focusedOpt = "O1"
        render()
        break
      case "set-platform": {
        const plat = actionEl.getAttribute("data-platform")
        if (plat === "mobile") {
          applyScenario("mobile")
        } else {
          state.shell = plat
          if (state.scenario === "mobile") applyScenario("direct")
        }
        render()
        break
      }
      case "toggle-after-summary":
        if (state.workbenchOpen) {
          state.summaryOpen = !state.summaryOpen
        } else {
          state.afterSummaryDockOpen = !state.afterSummaryDockOpen
        }
        render()
        break
      case "toggle-after-ctx":
        state.afterCtxExpanded = state.afterCtxExpanded === false
        render()
        break
      case "toggle-after-env":
        state.afterEnvExpanded = !state.afterEnvExpanded
        render()
        break
      case "cycle-after-followup":
        state.afterFollowUpIdx = (state.afterFollowUpIdx + 1) % 3
        render()
        break
      case "toggle-after-sidebar-search":
        state.afterSidebarSearchOpen = !state.afterSidebarSearchOpen
        render()
        break
      case "set-sidebar-filter-close":
        state.sidebarFilter = actionEl.getAttribute("data-filter")
        state.openPopover = null
        render()
        break
      case "dismiss-followups":
        state.followUpsDismissed = true
        render()
        break
      case "toggle-theme":
        state.theme = state.theme === "dark" ? "light" : "dark"
        render()
        break
      case "toggle-lang":
        state.lang = state.lang === "zh" ? "en" : "zh"
        render()
        break
      case "toggle-popover": {
        const pop = actionEl.getAttribute("data-popover")
        if (state.openPopover === pop) {
          state.openPopover = null
          state.popoverAnchor = null
        } else {
          state.openPopover = pop
          const r = actionEl.getBoundingClientRect()
          state.popoverAnchor = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
        }
        render()
        break
      }
      case "set-workbench-panel":
        state.workbenchPanel = actionEl.getAttribute("data-panel")
        render()
        break
      case "set-workbench-panel-close":
        state.workbenchPanel = actionEl.getAttribute("data-panel")
        state.openPopover = null
        render()
        break
      case "open-workbench-panel":
        state.workbenchOpen = true
        state.summaryOpen = false
        state.workbenchPanel = actionEl.getAttribute("data-panel")
        state.openPopover = null
        render()
        break
      case "toggle-workbench":
        state.workbenchOpen = !state.workbenchOpen
        if (state.workbenchOpen) state.summaryOpen = false
        render()
        break
      case "toggle-sidebar":
        state.sidebarCollapsed = !state.sidebarCollapsed
        render()
        break
      case "toggle-summary":
        state.summaryOpen = !state.summaryOpen
        render()
        break
      case "toggle-expand": {
        const id = actionEl.getAttribute("data-id")
        state.expandedIds[id] = !state.expandedIds[id]
        render()
        break
      }
      case "select-session":
        state.activeSessionId = actionEl.getAttribute("data-session-id")
        render()
        break
      case "set-sidebar-filter":
        state.sidebarFilter = actionEl.getAttribute("data-filter")
        render()
        break
      case "open-modal":
        state.activeModal = actionEl.getAttribute("data-modal")
        state.openPopover = null
        render()
        break
      case "close-modal":
        state.activeModal = null
        render()
        break
      case "toggle-mobile-sheet":
        state.mobileSheet = actionEl.getAttribute("data-sheet")
        state.openPopover = null
        render()
        break
      case "close-mobile-sheet":
        state.mobileSheet = null
        render()
        break
      case "select-model":
        if (session) session.model = actionEl.getAttribute("data-model")
        state.openPopover = null
        render()
        break
      case "select-effort":
        if (session) session.effort = actionEl.getAttribute("data-effort")
        render()
        break
      case "cycle-permission-mode":
        if (session) {
          const order = ["default", "acceptEdits", "plan"]
          session.permissionMode =
            order[(order.indexOf(session.permissionMode || "default") + 1) % order.length]
        }
        render()
        break
      case "resolve-decision":
        state.decisionResolved = true
        if (session) {
          session.runStatus = "idle"
          if (session.summary) session.summary.needsYou = 0
        }
        showToast(state.lang === "zh" ? "决策已提交" : "Decision submitted")
        break
      case "approve-plan":
        state.planDismissed = true
        if (session) session.permissionMode = "acceptEdits"
        showToast(state.lang === "zh" ? "已批准计划" : "Plan approved")
        break
      case "reject-plan":
        state.planDismissed = true
        showToast(state.lang === "zh" ? "已拒绝计划" : "Plan rejected")
        break
      case "set-artifact-view":
        state.artifactViewMode = actionEl.getAttribute("data-mode")
        render()
        break
      case "close-popovers":
        state.openPopover = null
        render()
        break
      case "smooth-scroll-bottom": {
        const key = actionEl.getAttribute("data-target-scroll")
        const sc = document.querySelector(
          `.message-scroller[data-scroll-key="${CSS.escape(key || "")}"]`
        )
        if (sc) sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" })
        break
      }
      case "scroll-to-bottom": {
        const sc = document.querySelector(".message-scroller")
        if (sc) sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" })
        break
      }
      case "copy-text":
        try {
          navigator.clipboard?.writeText(actionEl.getAttribute("data-text") || "")
        } catch {}
        showToast(window.CHAT_I18N[state.lang].transcript.copied)
        break
      case "toast":
        showToast(actionEl.getAttribute("data-msg") || "Done")
        break
    }
  })

  document.addEventListener("change", (e) => {
    const key = e.target.getAttribute("data-change")
    if (!key) return
    if (key === "cmp-scenario") {
      applyScenario(e.target.value)
      render()
    } else if (key === "settings-model") {
      getActiveSession().model = e.target.value
      render()
    } else if (key === "settings-effort") {
      getActiveSession().effort = e.target.value
      render()
    } else if (key === "msg-display") {
      state.msgDisplay = e.target.value
      render()
    }
  })

  document.addEventListener("input", (e) => {
    const key = e.target.getAttribute("data-input")
    if (!key) return
    if (key === "sidebar-search") {
      state.sidebarSearch = e.target.value
      render()
    } else if (key.startsWith("composer-draft:")) {
      state.composerDrafts[key.slice("composer-draft:".length)] = e.target.value
    }
  })

  /* ---------- Spacebar Quick-Flip (Before <-> After) + Escape ---------- */
  document.addEventListener("keydown", (e) => {
    const tag = e.target && e.target.tagName
    const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
    if (e.code === "Space" && !isEditable && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      state.viewMode = state.viewMode === "before" ? "after" : "before"
      render()
      return
    }
    if (e.key === "Escape") {
      if (state.activeModal) {
        state.activeModal = null
        render()
      } else if (state.openPopover) {
        state.openPopover = null
        render()
      } else if (state.mobileSheet) {
        state.mobileSheet = null
        render()
      }
    }
  })

  window.__CMP_SET__ = function (patch) {
    if (patch.focusedOpt !== undefined && patch.focusedOpt !== state.focusedOpt) {
      if (patch.focusedOpt) focusOptimization(patch.focusedOpt)
      else state.focusedOpt = null
    }
    if (patch.scenario && patch.scenario !== state.scenario) {
      applyScenario(patch.scenario)
    }
    Object.assign(state, patch)
    render()
  }
  window.__CMP_GET__ = () => state

  render()
})()
