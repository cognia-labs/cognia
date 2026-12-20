/* ============================================================================
 * Cognia Conversation Detail Page — Interactive State Controller & Events
 * ============================================================================ */

;(function () {
  const deepClone = (v) => JSON.parse(JSON.stringify(v))
  const esc = (s) => window.escapeHtml(s)

  const initialTerminalTabs = () => [
    {
      id: "zsh",
      label: "zsh · cognia-next",
      html: `<div style="color:#94a3b8">alex@macbook-pro ~/Project/cognia-next <span style="color:#38bdf8">(feat/chat-stream-v2)</span></div>
<div><span style="color:#34d399">$</span> pnpm audit:modules &amp;&amp; pnpm lint:i18n</div>
<div style="color:#86efac">✓ module ownership &amp; direction checks passed (0 violations)</div>
<div style="color:#86efac">✓ i18n keys synchronized across en &amp; zh-CN</div>
<div><span style="color:#34d399">$</span> <span class="anim-blink" style="display:inline-block;width:7px;height:14px;background:#e2e8f0;vertical-align:-2px"></span></div>`,
    },
    {
      id: "dev",
      label: "pnpm dev :3000",
      html: `<div style="color:#38bdf8">▲ Next.js 16.0.0 (Turbopack)</div>
<div>- Local:   http://localhost:3000</div>
<div style="color:#86efac">✓ Ready in 1.1s</div>
<div style="color:#94a3b8">GET / 200 in 18ms · Static export bundle healthy</div>`,
    },
    {
      id: "test",
      label: "jest --watch",
      html: `<div style="color:#86efac">PASS components/chat/message-list.test.tsx (1.84s)</div>
<div style="color:#86efac">PASS components/chat/composer.test.tsx (2.12s)</div>
<div style="color:#e2e8f0">Tests: 48 passed, 48 total · Watch Usage: Press a to run all tests.</div>`,
    },
  ]

  const state = {
    lang: "zh",
    theme: "light",
    shell: "tauri",
    scenario: "direct",
    protoBarCollapsed: false,
    zoom: 100,
    density: "comfortable",
    msgDisplay: "default",
    chatTextSize: "md",
    chatSpacing: "default",
    activeWorkspace: "cognia-next",

    // Chrome visibility & sizes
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
    terminalHeight: 200,
    terminalMaximized: false,
    terminalTab: "zsh",
    terminalTabs: initialTerminalTabs(),
    statusBarCollapsed: false,
    summaryOpen: false,

    // Sidebar state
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

    // Active & split sessions
    sessions: deepClone(window.CHAT_DATA.sessions),
    activeSessionId: "sess-perf",
    splitSessionId: null,

    // Transcript state (keep tool diff/stdout collapsed initially so full Markdown + Table + Code + Artifact are immediately visible!)
    expandedIds: {
      "fold-m-2": true,
      "group-m-2": false,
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

    // Composer & decisions (per-session drafts!)
    composerDrafts: {},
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

    // Welcome
    welcomeStyle: "rich",

    // Aside sidechat
    asideDraft: "",
    asideMessages: [
      {
        role: "user",
        zh: "如果把 overscan 从 6 降到 3，快速滚轮会出现白屏吗？",
        en: "If we lower overscan from 6 to 3, will fast scrolling flash blank?",
      },
      {
        role: "assistant",
        zh: "实测在 120Hz ProMotion 屏幕上，overscan=4 是安全下限；overscan=3 在快速惯性滚动时边缘偶发 1 帧白边，建议维持 5~6。",
        en: "On 120Hz displays, overscan=4 is the lower bound; overscan=3 occasionally flashes 1 frame during fling scroll. Recommend keeping 5–6.",
      },
    ],

    // Overlays & controlled dialog form state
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
    branchSummaryDraft:
      "摘要：已完成 message-list.tsx 的 live-tail 分离，滚动帧率由 32fps 提升至 60fps，接下来探索移动端与 E2E 回归测试。",
    branchTargetSessionId: null,
    selectionToolbar: null,

    // Mobile
    mobileDrawerOpen: false,
    mobileSheet: null,

    // Toasts
    toasts: [],
  }

  function getSessionById(id) {
    if (!id || id === "__hero__") return null
    return state.sessions.find((s) => s.id === id) || null
  }

  function getActiveSession() {
    return getSessionById(state.activeSessionId) || state.sessions[0]
  }

  function resolveSession(el) {
    const sid = el && (el.getAttribute("data-pane-session") || el.getAttribute("data-session-id"))
    if (sid === "__hero__") return null
    return (sid && getSessionById(sid)) || getActiveSession()
  }

  function showToast(msg) {
    const id = Date.now() + Math.random()
    state.toasts.push({ id, msg: String(msg) })
    render()
    setTimeout(() => {
      state.toasts = state.toasts.filter((x) => x.id !== id)
      render()
    }, 2400)
  }

  function applyScenario(key) {
    state.scenario = key
    state.openPopover = null
    state.activeModal = null
    state.mobileDrawerOpen = false
    state.mobileSheet = null
    state.splitSessionId = null

    if (key === "direct") {
      state.activeSessionId = "sess-perf"
      state.activeTurnId = "m-1"
      state.sidebarShowArchived = false
      state.workbenchOpen = true
      state.workbenchPanel = "artifacts"
      state.summaryOpen = false
    } else if (key === "streaming") {
      state.activeSessionId = "sess-live"
      state.activeTurnId = "ml-2"
      state.sidebarShowArchived = false
      state.decisionResolved = false
      state.decisionCollapsed = false
      state.workbenchOpen = false
      state.summaryOpen = false // clean unobstructed view; amber dot on header summary button invites opening
      state.composerDrafts["sess-live"] =
        state.lang === "zh"
          ? "如果 CI 通过请顺便生成本轮变更日志"
          : "Also draft the changelog once CI turns green"
    } else if (key === "plan") {
      state.activeSessionId = "sess-plan"
      state.activeTurnId = "mp-2"
      state.sidebarShowArchived = false
      state.planDismissed = false
      state.workbenchOpen = true
      state.workbenchPanel = "runContext"
      state.summaryOpen = false
    } else if (key === "team") {
      state.activeSessionId = "sess-team"
      state.activeTurnId = "mt-3"
      state.sidebarShowArchived = false
      state.workbenchOpen = true
      state.workbenchPanel = "teamMembers"
      state.summaryOpen = false
    } else if (key === "archived") {
      state.activeSessionId = "sess-archived"
      state.activeTurnId = "ma-2"
      state.sidebarShowArchived = true
      state.diagnosticDismissed = false
      state.workbenchOpen = false
      state.summaryOpen = false
    } else if (key === "split") {
      state.activeSessionId = "sess-perf"
      state.splitSessionId = "sess-team"
      state.activeTurnId = "m-1"
      state.sidebarShowArchived = false
      state.workbenchOpen = false
      state.summaryOpen = false
    } else if (key === "welcome") {
      state.workbenchOpen = false
      state.summaryOpen = false
      state.sidebarShowArchived = false
    } else if (key === "mobile") {
      state.activeSessionId = "sess-perf"
      state.activeTurnId = "m-1"
      state.workbenchOpen = false
      state.summaryOpen = false
    }
    render({ resetPrimaryScroll: true })
  }

  function appendUserAndReply(session, text) {
    const clean = (text || "").trim()
    if (!clean || !session) return
    const now = new Date()
    const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`
    const userMsg = {
      id: "m-user-" + Date.now(),
      role: "user",
      time: hhmm,
      attachments: state.stagedAttachments.map((n) => ({
        name: n,
        size: "24 KB",
        type: n.endsWith(".png") ? "image" : "code",
      })),
      replyToZh: state.replyToText || undefined,
      replyToEn: state.replyToText || undefined,
      variantsZh: [clean],
      variantsEn: [clean],
    }
    session.messages.push(userMsg)
    if (session.archived) session.archived = false
    state.composerDrafts[session.id] = ""
    state.replyToText = ""
    state.stagedAttachments = []
    state.followUpsDismissed = true
    state.activeTurnId = userMsg.id
    render()
    scrollSessionToBottom(session.id)

    const replyId = "m-ai-" + (Date.now() + 1)
    const safeClean = esc(clean)
    const aiMsg = {
      id: replyId,
      role: "assistant",
      time: hhmm,
      streaming: true,
      duration: "1.4s",
      model: session.model,
      provider: session.provider,
      tokensIn: "46,200",
      tokensOut: "240",
      cost: "$0.008",
      finish: "stop",
      reactions: [],
      processFold: {
        duration: "1.4s",
        toolCount: 1,
        defaultOpen: false,
        reasoning: {
          duration: "0.6s",
          textZh: `正在结合当前工作区 (${state.activeWorkspace} · ${session.branch}) 分析你的请求：「${clean.slice(0, 60)}」…`,
          textEn: `Analyzing your request in ${state.activeWorkspace} (${session.branch}): "${clean.slice(0, 60)}"…`,
        },
        tools: [
          {
            id: "t-live-" + Date.now(),
            kind: "file",
            verb: "read",
            pathDir: "components/chat/",
            pathFile: "chat-view.tsx",
            meta: "64 lines",
            status: "success",
            semantic: "readOnly",
            output: "// Verified against live Cognia conversation workspace",
          },
        ],
      },
      markdownZh: `<p>已收到你的消息：<strong>${safeClean}</strong>。</p><p>该交互已在原型中即时落入当前会话轨道，并同步更新上下文计数与右侧时间轴锚点。</p>`,
      markdownEn: `<p>Received: <strong>${safeClean}</strong>.</p><p>This turn has been appended live to the transcript and synchronized with the timeline minimap.</p>`,
    }
    session.messages.push(aiMsg)
    state.activeTurnId = aiMsg.id
    render()
    scrollSessionToBottom(session.id)

    setTimeout(() => {
      aiMsg.streaming = false
      render()
    }, 850)
  }

  function scrollSessionToBottom(sessionId) {
    requestAnimationFrame(() => {
      const scroller = document.querySelector(`.message-scroller[data-scroller-id="${sessionId}"]`)
      if (scroller) scroller.scrollTop = scroller.scrollHeight
      if (sessionId === state.activeSessionId) state.showJumpPill = false
    })
  }

  function scrollSearchHitIntoView() {
    requestAnimationFrame(() => {
      const session = getActiveSession()
      const ids = window.RENDER_CHAT.getMatchedMessageIds(session, state.inChatSearch)
      if (!ids.length) return
      const idx = ((state.inChatHitIdx % ids.length) + ids.length) % ids.length
      const target = document.getElementById(`turn-primary-${ids[idx]}`)
      if (target) target.scrollIntoView({ behavior: "smooth", block: "center" })
    })
  }

  function render(opts = {}) {
    const root = document.getElementById("app")
    if (!root) return

    // Snapshot all scrollable containers BEFORE innerHTML swap (fixes P0-1!)
    const scrollSnapshot = {}
    if (!opts.resetPrimaryScroll) {
      root.querySelectorAll("[data-scroll-key]").forEach((el) => {
        scrollSnapshot[el.getAttribute("data-scroll-key")] = el.scrollTop
      })
    }

    document.documentElement.classList.toggle("dark", state.theme === "dark")
    document.documentElement.setAttribute("data-density", state.density)

    const activeEl = document.activeElement
    const activeInputKey = activeEl && activeEl.getAttribute("data-input")
    const selStart = activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null
    const selEnd = activeEl && "selectionEnd" in activeEl ? activeEl.selectionEnd : null

    const t = window.CHAT_I18N[state.lang]
    const activeSession = getActiveSession()
    const splitSession = state.splitSessionId ? getSessionById(state.splitSessionId) : null

    let stageHtml = ""
    if (state.scenario === "mobile") {
      stageHtml = window.RENDER_SHELL.renderMobileShell(state, t, activeSession)
    } else {
      stageHtml = `
        <div class="desktop-shell" style="${state.zoom !== 100 ? `zoom:${state.zoom / 100}` : ""}">
          ${state.shell === "tauri" ? window.RENDER_SHELL.renderTitleBar(state, t, activeSession) : ""}
          <div class="desktop-body">
            ${window.RENDER_SHELL.renderGuildRail(state, t)}
            <div class="desktop-center-col">
              <div class="workspace-row">
                ${window.RENDER_SHELL.renderChannelList(state, t, false)}
                <div class="chat-main-area">
                  <div class="chat-pane-group">
                    ${
                      state.scenario === "welcome"
                        ? window.RENDER_CHAT.renderWelcomeSurface(state, t)
                        : window.RENDER_CHAT.renderChatPane(state, t, activeSession, {
                            isSecondarySplit: false,
                            paneKey: "primary",
                          })
                    }
                    ${
                      splitSession && state.scenario !== "welcome"
                        ? window.RENDER_CHAT.renderChatPane(state, t, splitSession, {
                            isSecondarySplit: true,
                            paneKey: "secondary",
                          })
                        : ""
                    }
                  </div>
                  ${window.RENDER_WORKBENCH.renderWorkbenchDock(state, t, activeSession)}
                </div>
              </div>
              ${window.RENDER_SHELL.renderTerminalDock(state)}
            </div>
          </div>
          ${window.RENDER_SHELL.renderStatusBar(state, t, activeSession)}
        </div>
      `
    }

    const selBarHtml = state.selectionToolbar
      ? `<div class="text-selection-toolbar" style="left:${state.selectionToolbar.x}px;top:${state.selectionToolbar.y}px" data-stop-prop="1">
          <button type="button" class="btn xs btn-ghost" data-action="sel-quote">${window.ICONS("quote", 12)}<span>${state.lang === "zh" ? "引用" : "Quote"}</span></button>
          <button type="button" class="btn xs btn-ghost" data-action="sel-aside">${window.ICONS("messagesSquare", 12)}<span>${state.lang === "zh" ? "旁支" : "Aside"}</span></button>
          <button type="button" class="btn xs btn-ghost" data-action="sel-explain">${window.ICONS("sparkles", 12)}<span>${state.lang === "zh" ? "解释" : "Explain"}</span></button>
        </div>`
      : ""

    const toastHtml = state.toasts.length
      ? `<div class="toast-stack">${state.toasts.map((x) => `<div class="toast-item">${window.ICONS("circleCheck", 14)}<span>${esc(x.msg)}</span></div>`).join("")}</div>`
      : ""

    root.innerHTML = `
      <div class="proto-root">
        ${window.RENDER_SHELL.renderProtoBar(state, t)}
        ${stageHtml}
        ${window.RENDER_SHELL.renderPortalPopover(state, t)}
        ${window.RENDER_WORKBENCH.renderModals(state, t, activeSession)}
        ${selBarHtml}
        ${toastHtml}
      </div>
    `

    // Restore every scrollable container's scrollTop synchronously
    root.querySelectorAll("[data-scroll-key]").forEach((el) => {
      const k = el.getAttribute("data-scroll-key")
      if (scrollSnapshot[k] != null) el.scrollTop = scrollSnapshot[k]
    })

    // Restore input focus cleanly
    if (activeInputKey) {
      const nextEl = root.querySelector(`[data-input="${CSS.escape(activeInputKey)}"]`)
      if (nextEl) {
        nextEl.focus()
        if (selStart != null && "setSelectionRange" in nextEl) {
          try {
            nextEl.setSelectionRange(selStart, selEnd ?? selStart)
          } catch {}
        }
      }
    }

    // Bind scroll listener on primary scroller — PURE in-place DOM updates ONLY (NEVER call render()/innerHTML mid-scroll, preserving 100% native trackpad inertia!)
    const scroller = root.querySelector(
      `.message-scroller[data-scroll-key="scroller-primary-${state.activeSessionId}"]`
    )
    if (scroller) {
      let rafPending = false
      const syncJumpPillAndTimeline = () => {
        rafPending = false
        const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
        const shouldShow = distFromBottom > 120
        if (shouldShow !== state.showJumpPill) {
          state.showJumpPill = shouldShow
          const pillWrap = root.querySelector(
            `[data-jump-pill-for="${CSS.escape(state.activeSessionId)}"]`
          )
          if (pillWrap) pillWrap.classList.toggle("visible", shouldShow)
        }
        const rect = scroller.getBoundingClientRect()
        const midY = rect.top + rect.height * 0.35
        let foundId = state.activeTurnId
        scroller.querySelectorAll(".msg-row[data-msg-id]").forEach((row) => {
          const r = row.getBoundingClientRect()
          if (r.top <= midY) foundId = row.getAttribute("data-msg-id")
        })
        if (foundId && foundId !== state.activeTurnId) {
          state.activeTurnId = foundId
          root.querySelectorAll(".timeline-tick-hit").forEach((hit) => {
            const tick = hit.querySelector(".timeline-tick")
            if (!tick || tick.classList.contains("bookmarked")) return
            tick.classList.toggle("active", hit.getAttribute("data-msg-id") === foundId)
          })
        }
      }
      // Sync initial visibility once without triggering render
      syncJumpPillAndTimeline()
      scroller.addEventListener(
        "scroll",
        () => {
          if (!rafPending) {
            rafPending = true
            requestAnimationFrame(syncJumpPillAndTimeline)
          }
        },
        { passive: true }
      )
    }
  }

  /* ---------- Event Delegation (respects [data-stop-prop] boundaries!) ---------- */
  document.addEventListener("click", (e) => {
    const stopEl = e.target.closest("[data-stop-prop]")
    const rawActionEl = e.target.closest("[data-action]")
    const actionEl = rawActionEl && (!stopEl || stopEl.contains(rawActionEl)) ? rawActionEl : null

    if (!actionEl) {
      if (
        !stopEl &&
        !e.target.closest(".popover-panel") &&
        !e.target.closest(".text-selection-toolbar") &&
        !e.target.closest(".summary-card")
      ) {
        if (state.openPopover || state.selectionToolbar) {
          state.openPopover = null
          state.selectionToolbar = null
          render()
        }
      }
      return
    }

    const action = actionEl.getAttribute("data-action")
    const session = resolveSession(actionEl)

    switch (action) {
      case "set-scenario":
        applyScenario(actionEl.getAttribute("data-scenario"))
        break
      case "toggle-theme":
        state.theme = state.theme === "dark" ? "light" : "dark"
        render()
        break
      case "toggle-lang":
        state.lang = state.lang === "zh" ? "en" : "zh"
        render()
        break
      case "toggle-shell":
        state.shell = state.shell === "tauri" ? "web" : "tauri"
        render()
        break
      case "toggle-proto-bar":
        state.protoBarCollapsed = !state.protoBarCollapsed
        render()
        break
      case "toggle-sidebar":
        state.sidebarCollapsed = !state.sidebarCollapsed
        state.openPopover = null
        render()
        break
      case "toggle-guild-rail":
        state.guildRailCollapsed = !state.guildRailCollapsed
        render()
        break
      case "toggle-status-bar":
        state.statusBarCollapsed = !state.statusBarCollapsed
        render()
        break
      case "toggle-terminal":
        state.terminalOpen = !state.terminalOpen
        state.openPopover = null
        render()
        break
      case "toggle-terminal-max":
        state.terminalMaximized = !state.terminalMaximized
        render()
        break
      case "set-terminal-tab":
        state.terminalTab = actionEl.getAttribute("data-tab")
        render()
        break
      case "add-terminal-tab": {
        const n = state.terminalTabs.length + 1
        const id = "zsh-" + Date.now()
        state.terminalTabs.push({
          id,
          label: `zsh #${n}`,
          html: `<div style="color:#94a3b8">alex@macbook-pro ~/Project/${esc(state.activeWorkspace)}</div><div><span style="color:#34d399">$</span> <span class="anim-blink" style="display:inline-block;width:7px;height:14px;background:#e2e8f0;vertical-align:-2px"></span></div>`,
        })
        state.terminalTab = id
        render()
        break
      }
      case "clear-terminal-tab": {
        const tab = state.terminalTabs.find((x) => x.id === state.terminalTab)
        if (tab) {
          tab.html = `<div><span style="color:#34d399">$</span> <span class="anim-blink" style="display:inline-block;width:7px;height:14px;background:#e2e8f0;vertical-align:-2px"></span></div>`
          render()
        }
        break
      }
      case "open-terminal-from-tool":
        state.terminalOpen = true
        state.terminalTab = "test"
        render()
        break
      case "toggle-workbench":
        state.workbenchOpen = !state.workbenchOpen
        if (state.workbenchOpen) state.unreadArtifact = false
        state.openPopover = null
        render()
        break
      case "open-workbench-panel":
        state.workbenchOpen = true
        state.unreadArtifact = false
        state.workbenchPanel = actionEl.getAttribute("data-panel")
        state.openPopover = null
        state.activeModal = null
        render()
        break
      case "open-file": {
        const file = actionEl.getAttribute("data-file")
        state.highlightedFile = file
        state.workbenchOpen = true
        state.unreadArtifact = false
        state.workbenchPanel = "workspace"
        render()
        break
      }
      case "set-workbench-panel":
        state.workbenchPanel = actionEl.getAttribute("data-panel")
        render()
        break
      case "set-workbench-mode": {
        const mode = actionEl.getAttribute("data-mode")
        state.workbenchMode = mode
        if (mode === "narrow") state.workbenchWidth = 420
        if (mode === "wide") state.workbenchWidth = 580
        render()
        break
      }
      case "toggle-summary":
        state.summaryOpen = !state.summaryOpen
        render()
        break
      case "toggle-split":
        if (state.splitSessionId) {
          state.splitSessionId = null
          if (state.scenario === "split") state.scenario = "direct"
        } else {
          const other = state.sessions.find((s) => s.id !== state.activeSessionId && !s.archived)
          state.splitSessionId = other ? other.id : null
        }
        render()
        break
      case "exit-split":
        state.splitSessionId = null
        if (state.scenario === "split") state.scenario = "direct"
        render()
        break
      case "open-split-session":
        state.splitSessionId = actionEl.getAttribute("data-session-id")
        state.openPopover = null
        render()
        break
      case "set-zoom":
        if (actionEl.getAttribute("data-reset")) state.zoom = 100
        else
          state.zoom = Math.max(
            80,
            Math.min(130, state.zoom + Number(actionEl.getAttribute("data-delta")))
          )
        render()
        break
      case "select-workspace":
        state.activeWorkspace = actionEl.getAttribute("data-ws")
        state.openPopover = null
        showToast(
          (state.lang === "zh" ? "已切换工作区：" : "Workspace switched: ") + state.activeWorkspace
        )
        break
      case "toggle-popover": {
        const pop = actionEl.getAttribute("data-popover")
        if (state.openPopover === pop) {
          state.openPopover = null
          state.popoverAnchor = null
        } else {
          state.openPopover = pop
          state.triggerSelectedIdx = 0
          const r = actionEl.getBoundingClientRect()
          state.popoverAnchor = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
        }
        render()
        break
      }
      case "close-popovers":
        state.openPopover = null
        render()
        break
      case "open-modal":
        state.activeModal = actionEl.getAttribute("data-modal")
        if (state.activeModal === "branch") {
          state.branchTargetSessionId = (session && session.id) || state.activeSessionId
        }
        state.openPopover = null
        render()
        break
      case "close-modal":
        state.activeModal = null
        render()
        break
      case "select-session": {
        const sid = actionEl.getAttribute("data-session-id")
        state.activeSessionId = sid
        const target = getSessionById(sid)
        if (target) {
          target.unread = 0
          const firstTurn = (target.messages || []).find((m) => !m.type)
          state.activeTurnId = firstTurn ? firstTurn.id : null
        }
        if (state.scenario === "welcome") state.scenario = "direct"
        state.mobileDrawerOpen = false
        state.openPopover = null
        render({ resetPrimaryScroll: true })
        break
      }
      case "select-session-from-cmd": {
        const sid = actionEl.getAttribute("data-session-id")
        state.activeSessionId = sid
        state.activeModal = null
        if (state.scenario === "welcome") state.scenario = "direct"
        render({ resetPrimaryScroll: true })
        break
      }
      case "new-chat":
        state.scenario = "welcome"
        state.mobileDrawerOpen = false
        state.openPopover = null
        render()
        break
      case "create-folder": {
        const num = state.folders.length + 1
        state.folders.push({
          id: "folder-" + Date.now(),
          nameZh: `新建文件夹 ${num}`,
          nameEn: `New Folder ${num}`,
          isNew: true,
        })
        showToast(state.lang === "zh" ? "已创建文件夹" : "Folder created")
        break
      }
      case "start-rename-session": {
        const target = getSessionById(actionEl.getAttribute("data-session-id"))
        if (target) {
          state.renamingSessionId = target.id
          state.renamingDraft = state.lang === "zh" ? target.titleZh : target.titleEn
          state.openPopover = null
          render()
        }
        break
      }
      case "set-sidebar-filter":
        state.sidebarFilter = actionEl.getAttribute("data-filter")
        render()
        break
      case "clear-sidebar-search":
        state.sidebarSearch = ""
        render()
        break
      case "toggle-sidebar-archived":
        state.sidebarShowArchived = !state.sidebarShowArchived
        render()
        break
      case "toggle-sidebar-multiselect":
        state.sidebarMultiSelect = !state.sidebarMultiSelect
        state.sidebarSelectedIds = []
        render()
        break
      case "toggle-sidebar-select": {
        const sid = actionEl.getAttribute("data-session-id")
        state.sidebarSelectedIds = state.sidebarSelectedIds.includes(sid)
          ? state.sidebarSelectedIds.filter((x) => x !== sid)
          : [...state.sidebarSelectedIds, sid]
        render()
        break
      }
      case "bulk-pin-sessions":
        state.sessions.forEach((s) => {
          if (state.sidebarSelectedIds.includes(s.id)) s.pinned = true
        })
        state.sidebarMultiSelect = false
        state.sidebarSelectedIds = []
        showToast(state.lang === "zh" ? "已批量置顶" : "Pinned selected")
        break
      case "bulk-archive-sessions":
        state.sessions.forEach((s) => {
          if (state.sidebarSelectedIds.includes(s.id)) s.archived = true
        })
        state.sidebarMultiSelect = false
        state.sidebarSelectedIds = []
        showToast(state.lang === "zh" ? "已批量归档" : "Archived selected")
        break
      case "bulk-delete-sessions":
        if (
          state.sidebarSelectedIds.length &&
          state.sessions.length > state.sidebarSelectedIds.length
        ) {
          state.sessions = state.sessions.filter((s) => !state.sidebarSelectedIds.includes(s.id))
          if (!getSessionById(state.activeSessionId)) state.activeSessionId = state.sessions[0].id
        }
        state.sidebarMultiSelect = false
        state.sidebarSelectedIds = []
        showToast(state.lang === "zh" ? "已删除所选对话" : "Deleted selected")
        break
      case "toggle-sidebar-preview":
        state.sidebarShowPreview = !state.sidebarShowPreview
        render()
        break
      case "toggle-sidebar-meta":
        state.sidebarShowMeta = !state.sidebarShowMeta
        render()
        break
      case "set-density":
        state.density = actionEl.getAttribute("data-density")
        render()
        break
      case "toggle-section": {
        const k = actionEl.getAttribute("data-section")
        state.collapsedSections[k] = !state.collapsedSections[k]
        render()
        break
      }
      case "toggle-pin-session": {
        const s = getSessionById(actionEl.getAttribute("data-session-id"))
        if (s) s.pinned = !s.pinned
        state.openPopover = null
        render()
        break
      }
      case "toggle-archive-session": {
        const s = getSessionById(actionEl.getAttribute("data-session-id"))
        if (s) {
          s.archived = !s.archived
          showToast(
            s.archived
              ? state.lang === "zh"
                ? "已归档对话"
                : "Conversation archived"
              : state.lang === "zh"
                ? "已取消归档"
                : "Conversation restored"
          )
        }
        state.openPopover = null
        render()
        break
      }
      case "delete-session": {
        const sid = actionEl.getAttribute("data-session-id")
        if (state.sessions.length > 1) {
          state.sessions = state.sessions.filter((x) => x.id !== sid)
          if (state.activeSessionId === sid) state.activeSessionId = state.sessions[0].id
          if (state.splitSessionId === sid) state.splitSessionId = null
        }
        state.openPopover = null
        showToast(state.lang === "zh" ? "已删除对话" : "Conversation deleted")
        break
      }
      case "toggle-expand": {
        const id = actionEl.getAttribute("data-id")
        const cur = state.expandedIds[id]
        state.expandedIds[id] = cur === undefined ? true : !cur
        render()
        break
      }
      case "undo-compact": {
        const id = actionEl.getAttribute("data-id")
        state.undoneCompactIds[id] = true
        showToast(
          state.lang === "zh" ? "已恢复压缩前上下文快照" : "Restored pre-compaction context"
        )
        break
      }
      case "toggle-all-tools": {
        const msgId = actionEl.getAttribute("data-msg-id")
        const m = session?.messages.find((x) => x.id === msgId)
        if (m && m.processFold && m.processFold.tools) {
          state.expandedIds[`group-${msgId}`] = true
          const anyClosed = m.processFold.tools.some((tool) => !state.expandedIds[tool.id])
          m.processFold.tools.forEach((tool) => {
            state.expandedIds[tool.id] = anyClosed
          })
        }
        render()
        break
      }
      case "toggle-artifact-view":
        state.artifactViewMode = state.artifactViewMode === "source" ? "preview" : "source"
        render()
        break
      case "set-artifact-view":
        state.artifactViewMode = actionEl.getAttribute("data-mode")
        render()
        break
      case "cycle-branch": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        if (m && m.branchTotal > 1) {
          const delta = Number(actionEl.getAttribute("data-delta"))
          m.branchIndex = (m.branchIndex + delta + m.branchTotal) % m.branchTotal
          render()
        }
        break
      }
      case "toggle-bookmark": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        if (m) {
          m.bookmarked = !m.bookmarked
          render()
        }
        break
      }
      case "toggle-reaction": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        const emoji = actionEl.getAttribute("data-emoji")
        if (m) {
          m.reactions = m.reactions || []
          const existing = m.reactions.find((r) => r.emoji === emoji)
          if (existing) {
            if (existing.mine) {
              existing.count--
              existing.mine = false
              if (existing.count <= 0) m.reactions = m.reactions.filter((r) => r.emoji !== emoji)
            } else {
              existing.count++
              existing.mine = true
            }
          } else {
            m.reactions.push({ emoji, count: 1, mine: true })
          }
          state.openPopover = null
          render()
        }
        break
      }
      case "start-edit-msg": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        if (m) {
          state.editingMsgId = m.id
          state.editingSessionId = session.id
          state.editingMsgDraft =
            (state.lang === "zh" ? m.variantsZh : m.variantsEn)[m.branchIndex ?? 0] || ""
          render()
        }
        break
      }
      case "cancel-edit-msg":
        state.editingMsgId = null
        state.editingSessionId = null
        render()
        break
      case "save-edit-msg": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        if (m && state.editingMsgDraft.trim()) {
          const idx = m.branchIndex ?? 0
          if (state.lang === "zh") m.variantsZh[idx] = state.editingMsgDraft.trim()
          else m.variantsEn[idx] = state.editingMsgDraft.trim()
        }
        state.editingMsgId = null
        state.editingSessionId = null
        showToast(state.lang === "zh" ? "消息已更新并重新发送" : "Message updated & resent")
        break
      }
      case "set-reply-to": {
        const m = session?.messages.find((x) => x.id === actionEl.getAttribute("data-msg-id"))
        if (m) {
          const plain = (state.lang === "zh" ? m.markdownZh : m.markdownEn || "")
            .replace(/<[^>]+>/g, "")
            .trim()
          state.replyToText = plain.slice(0, 80)
          render()
        }
        break
      }
      case "clear-reply-to":
        state.replyToText = ""
        render()
        break
      case "toggle-msg-multiselect":
        state.msgMultiSelect = true
        state.selectedMsgIds = [actionEl.getAttribute("data-msg-id")]
        state.openPopover = null
        render()
        break
      case "toggle-msg-select": {
        const id = actionEl.getAttribute("data-msg-id")
        state.selectedMsgIds = state.selectedMsgIds.includes(id)
          ? state.selectedMsgIds.filter((x) => x !== id)
          : [...state.selectedMsgIds, id]
        render()
        break
      }
      case "exit-msg-multiselect":
        state.msgMultiSelect = false
        state.selectedMsgIds = []
        render()
        break
      case "toggle-in-chat-search":
        state.inChatSearchOpen = !state.inChatSearchOpen
        state.openPopover = null
        render()
        break
      case "step-chat-search": {
        const ids = window.RENDER_CHAT.getMatchedMessageIds(getActiveSession(), state.inChatSearch)
        if (ids.length) {
          const delta = Number(actionEl.getAttribute("data-delta"))
          state.inChatHitIdx = (state.inChatHitIdx + delta + ids.length) % ids.length
        }
        render()
        scrollSearchHitIntoView()
        break
      }
      case "toggle-timeline":
        state.timelineExpanded = !state.timelineExpanded
        render()
        break
      case "toggle-timeline-bookmarks":
        state.timelineBookmarksOnly = !state.timelineBookmarksOnly
        render()
        break
      case "jump-to-msg": {
        const paneKey = actionEl.getAttribute("data-pane-key") || "primary"
        const msgId = actionEl.getAttribute("data-msg-id")
        state.activeTurnId = msgId
        render()
        requestAnimationFrame(() => {
          const target = document.getElementById(`turn-${paneKey}-${msgId}`)
          if (target) target.scrollIntoView({ behavior: "smooth", block: "center" })
        })
        break
      }
      case "scroll-to-bottom": {
        const sc = document.querySelector(
          `.message-scroller[data-scroll-key="scroller-primary-${state.activeSessionId}"]`
        )
        if (sc) sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" })
        break
      }
      case "scroll-to-composer":
        state.decisionCollapsed = false
        state.summaryOpen = false
        render()
        break
      case "select-model": {
        const sid = actionEl.getAttribute("data-pane-session")
        if (sid === "__hero__") state.heroModel = actionEl.getAttribute("data-model")
        else if (session) session.model = actionEl.getAttribute("data-model")
        state.openPopover = null
        render()
        break
      }
      case "select-effort": {
        const sid = actionEl.getAttribute("data-pane-session")
        if (sid === "__hero__") state.heroEffort = actionEl.getAttribute("data-effort")
        else if (session) session.effort = actionEl.getAttribute("data-effort")
        render()
        break
      }
      case "toggle-effort-view":
        state.effortView = state.effortView === "list" ? "slider" : "list"
        render()
        break
      case "cycle-permission-mode": {
        const sid = actionEl.getAttribute("data-pane-session")
        const order = ["default", "acceptEdits", "plan"]
        if (sid === "__hero__") {
          state.heroPermMode = order[(order.indexOf(state.heroPermMode) + 1) % order.length]
        } else if (session) {
          session.permissionMode =
            order[(order.indexOf(session.permissionMode || "default") + 1) % order.length]
        }
        state.openPopover = null
        render()
        break
      }
      case "toggle-web-search":
        state.webSearchEnabled = !state.webSearchEnabled
        state.openPopover = null
        render()
        break
      case "toggle-voice":
        state.voiceListening = !state.voiceListening
        render()
        break
      case "add-mock-attachment":
        state.stagedAttachments.push(actionEl.getAttribute("data-name"))
        state.openPopover = null
        render()
        break
      case "remove-attachment":
        state.stagedAttachments.splice(Number(actionEl.getAttribute("data-idx")), 1)
        render()
        break
      case "remove-skill":
        if (session && session.skills) {
          session.skills = session.skills.filter((sk) => sk !== actionEl.getAttribute("data-skill"))
          render()
        }
        break
      case "pick-slash": {
        const sid = actionEl.getAttribute("data-pane-session")
        const val = actionEl.getAttribute("data-cmd") + " "
        if (sid === "__hero__") state.heroDraft = val
        else state.composerDrafts[sid] = val
        state.openPopover = null
        render()
        break
      }
      case "pick-mention": {
        const sid = actionEl.getAttribute("data-pane-session")
        const label = actionEl.getAttribute("data-label") + " "
        const prev = sid === "__hero__" ? state.heroDraft : state.composerDrafts[sid] || ""
        const next = prev.replace(/@\S*$/, "") + label
        if (sid === "__hero__") state.heroDraft = next
        else state.composerDrafts[sid] = next
        state.openPopover = null
        render()
        break
      }
      case "insert-prefix": {
        const sid = actionEl.getAttribute("data-pane-session") || state.activeSessionId
        const prefix = actionEl.getAttribute("data-prefix")
        if (sid === "__hero__")
          state.heroDraft = (state.heroDraft ? state.heroDraft + " " : "") + prefix
        else
          state.composerDrafts[sid] =
            (state.composerDrafts[sid] ? state.composerDrafts[sid] + " " : "") + prefix
        state.openPopover = null
        render()
        break
      }
      case "use-followup":
        appendUserAndReply(session, actionEl.getAttribute("data-text"))
        break
      case "use-welcome-starter":
        state.heroDraft = actionEl.getAttribute("data-text")
        render()
        break
      case "send-message": {
        const sid = actionEl.getAttribute("data-pane-session")
        appendUserAndReply(session, state.composerDrafts[sid] || "")
        break
      }
      case "send-hero": {
        const text = state.heroDraft.trim()
        if (!text) break
        const newId = "sess-new-" + Date.now()
        const newSession = {
          id: newId,
          titleZh: text.slice(0, 28),
          titleEn: text.slice(0, 32),
          kind: "direct",
          bucket: "today",
          character: {
            name: "Cognia Coder",
            glyph: "C",
            color: "#2563eb",
            desc: "Full-stack engineer",
          },
          model: state.heroModel,
          provider: "Anthropic",
          runtime: "Claude Code",
          effort: state.heroEffort,
          permissionMode: state.heroPermMode,
          workspace: state.activeWorkspace,
          branch: "feat/chat-stream-v2",
          time: "刚刚",
          unread: 0,
          runStatus: "idle",
          cost: "$0.008",
          contextPct: 6,
          contextUsed: "12.0k",
          contextLimit: "200k",
          previewZh: text,
          previewEn: text,
          summary: {
            progressDone: 1,
            progressTotal: 1,
            progressLabelZh: "新建会话",
            progressLabelEn: "New session",
            needsYou: 0,
            changesFiles: 0,
            changesAdd: 0,
            changesDel: 0,
            artifactsCount: 0,
            sourcesCount: 0,
            shared: false,
          },
          messages: [],
        }
        state.sessions.unshift(newSession)
        state.activeSessionId = newId
        state.scenario = "direct"
        state.heroDraft = ""
        appendUserAndReply(newSession, text)
        break
      }
      case "stop-streaming":
        state.decisionResolved = true
        if (session) session.runStatus = "idle"
        showToast(state.lang === "zh" ? "已停止生成" : "Generation stopped")
        break
      case "send-followup-steer": {
        const sid = actionEl.getAttribute("data-pane-session")
        const draft = (state.composerDrafts[sid] || "").trim()
        if (session && draft) {
          session.steerQueue = session.steerQueue || []
          session.steerQueue.unshift({ id: "sq-" + Date.now(), textZh: draft, textEn: draft })
          state.composerDrafts[sid] = ""
          state.openPopover = null
          showToast(state.lang === "zh" ? "已加入插队引导队列" : "Added to Steer queue")
        }
        break
      }
      case "send-followup-queue": {
        const sid = actionEl.getAttribute("data-pane-session")
        const draft = (state.composerDrafts[sid] || "").trim()
        if (session && draft) {
          session.steerQueue = session.steerQueue || []
          session.steerQueue.push({ id: "sq-" + Date.now(), textZh: draft, textEn: draft })
          state.composerDrafts[sid] = ""
          state.openPopover = null
          showToast(state.lang === "zh" ? "已加入消息队列" : "Queued for next turn")
        }
        break
      }
      case "stop-and-send": {
        const sid = actionEl.getAttribute("data-pane-session")
        state.decisionResolved = true
        if (session) session.runStatus = "idle"
        state.openPopover = null
        appendUserAndReply(session, state.composerDrafts[sid] || "")
        break
      }
      case "steer-now":
        if (session && session.steerQueue) {
          session.steerQueue = session.steerQueue.filter(
            (x) => x.id !== actionEl.getAttribute("data-id")
          )
          showToast(
            state.lang === "zh"
              ? "已中断当前步骤并立即执行插队指令"
              : "Interrupted & replaying steer now"
          )
        }
        break
      case "remove-steer":
        if (session && session.steerQueue) {
          session.steerQueue = session.steerQueue.filter(
            (x) => x.id !== actionEl.getAttribute("data-id")
          )
          render()
        }
        break
      case "toggle-decision-collapse":
        state.decisionCollapsed = !state.decisionCollapsed
        render()
        break
      case "toggle-decision-kind":
        if (session && session.decision) {
          session.decision.kind =
            session.decision.kind === "tool-approval" ? "ask-user" : "tool-approval"
          render()
        }
        break
      case "select-ask-option":
        state.askSelected = Number(actionEl.getAttribute("data-idx"))
        render()
        break
      case "toggle-deny-reason":
        state.denyReasonOpen = !state.denyReasonOpen
        render()
        break
      case "resolve-decision":
        state.decisionResolved = true
        if (session) {
          session.runStatus = "idle"
          if (session.summary) session.summary.needsYou = 0
        }
        showToast(
          state.lang === "zh" ? "决策已提交给 Agent 运行时" : "Decision submitted to runtime"
        )
        break
      case "approve-plan":
        state.planDismissed = true
        if (session) session.permissionMode = "acceptEdits"
        showToast(
          state.lang === "zh"
            ? "已批准计划并切换到执行模式"
            : "Plan approved — switching to execution"
        )
        break
      case "send-plan-feedback":
        if (state.planFeedback.trim()) {
          const fb = state.planFeedback.trim()
          state.planFeedback = ""
          appendUserAndReply(session, fb)
        } else {
          showToast(state.lang === "zh" ? "保持在计划模式继续完善" : "Keeping Plan mode active")
        }
        break
      case "reject-plan":
        state.planDismissed = true
        showToast(state.lang === "zh" ? "已拒绝当前计划" : "Plan rejected")
        break
      case "dismiss-diagnostic":
        state.diagnosticDismissed = true
        render()
        break
      case "set-welcome-style":
        state.welcomeStyle = actionEl.getAttribute("data-style")
        render()
        break
      case "set-cmd-scope":
        state.cmdScope = Number(actionEl.getAttribute("data-idx"))
        render()
        break
      case "run-cmd-from-palette":
        state.composerDrafts[state.activeSessionId] = actionEl.getAttribute("data-cmd") + " "
        state.activeModal = null
        render()
        break
      case "set-export-theme":
        state.exportTheme = actionEl.getAttribute("data-theme")
        render()
        break
      case "confirm-export":
        state.activeModal = null
        showToast(
          state.lang === "zh"
            ? `已导出为 ${state.exportFormat.toUpperCase()}`
            : `Exported as ${state.exportFormat.toUpperCase()}`
        )
        break
      case "set-branch-dest":
        state.branchDest = actionEl.getAttribute("data-dest")
        render()
        break
      case "set-branch-mode":
        state.branchMode = actionEl.getAttribute("data-mode")
        render()
        break
      case "confirm-branch": {
        state.activeModal = null
        const src = getSessionById(state.branchTargetSessionId) || getActiveSession()
        if (state.branchDest === "aside") {
          state.workbenchOpen = true
          state.workbenchPanel = "sidechat"
          showToast(
            state.lang === "zh" ? "已在右侧工作台创建旁支线程" : "Created Aside thread in workbench"
          )
        } else if (src) {
          const clone = deepClone(src)
          clone.id = "sess-branch-" + Date.now()
          clone.titleZh = "分支 · " + clone.titleZh
          clone.titleEn = "Branch · " + clone.titleEn
          clone.pinned = false
          state.sessions.unshift(clone)
          state.splitSessionId = clone.id
          showToast(
            state.lang === "zh" ? "已创建分支并在右侧分屏打开" : "Branch created in split pane"
          )
        }
        break
      }
      case "confirm-checkpoint":
        state.activeModal = null
        showToast(
          state.lang === "zh"
            ? "工作区文件已恢复至检查点状态"
            : "Workspace files restored to checkpoint"
        )
        break
      case "apply-enhanced-prompt":
        state.composerDrafts[state.activeSessionId] = actionEl.getAttribute("data-text")
        state.activeModal = null
        render()
        break
      case "send-aside":
        if (state.asideDraft.trim()) {
          state.asideMessages.push({
            role: "user",
            zh: state.asideDraft.trim(),
            en: state.asideDraft.trim(),
          })
          state.asideMessages.push({
            role: "assistant",
            zh: "已记录该旁支分析结论，点击上方「回灌到主对话」即可带回主线程。",
            en: "Noted in aside thread. Click 'Bring back to main' to merge into the main conversation.",
          })
          state.asideDraft = ""
          render()
        }
        break
      case "bring-aside-to-main":
        state.composerDrafts[state.activeSessionId] =
          state.lang === "zh"
            ? "[来自旁支结论] 建议维持 overscan=5~6 以兼顾 120Hz 滚动无白边。"
            : "[From Aside] Keep overscan=5–6 to prevent 120Hz fling flicker."
        showToast(
          state.lang === "zh"
            ? "已将旁支结论填入主输入框"
            : "Inserted aside conclusion into composer"
        )
        break
      case "toggle-mobile-drawer":
        state.mobileDrawerOpen = !state.mobileDrawerOpen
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
      case "sel-quote":
        state.replyToText = state.selectionToolbar?.text || ""
        state.selectionToolbar = null
        render()
        break
      case "sel-aside":
        state.workbenchOpen = true
        state.workbenchPanel = "sidechat"
        state.asideDraft = state.selectionToolbar?.text || ""
        state.selectionToolbar = null
        render()
        break
      case "sel-explain":
        appendUserAndReply(
          getActiveSession(),
          (state.lang === "zh" ? "请详细解释这段内容：" : "Explain this excerpt: ") +
            (state.selectionToolbar?.text || "")
        )
        state.selectionToolbar = null
        break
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

  document.addEventListener("input", (e) => {
    const key = e.target.getAttribute("data-input")
    if (!key) return
    const val = e.target.value

    if (key === "sidebar-search") {
      state.sidebarSearch = val
      render()
    } else if (key === "in-chat-search") {
      state.inChatSearch = val
      state.inChatHitIdx = 0
      render()
      scrollSearchHitIntoView()
    } else if (key.startsWith("composer-draft:")) {
      const sid = key.slice("composer-draft:".length)
      const paneKey = e.target.getAttribute("data-pane-key") || "primary"
      state.composerDrafts[sid] = val
      if (/^\/\S*$/.test(val)) {
        state.openPopover = `${paneKey}:slash-popover`
        state.triggerSelectedIdx = 0
        render()
      } else if (/@\S*$/.test(val)) {
        state.openPopover = `${paneKey}:mention-popover`
        state.triggerSelectedIdx = 0
        render()
      } else if (
        state.openPopover === `${paneKey}:slash-popover` ||
        state.openPopover === `${paneKey}:mention-popover`
      ) {
        state.openPopover = null
        render()
      }
    } else if (key === "hero-draft") {
      state.heroDraft = val
    } else if (key === "edit-msg-draft") {
      state.editingMsgDraft = val
    } else if (key === "plan-feedback") {
      state.planFeedback = val
    } else if (key === "deny-reason") {
      state.denyReasonDraft = val
    } else if (key === "cmd-query") {
      state.cmdQuery = val
      render()
    } else if (key === "aside-draft") {
      state.asideDraft = val
    } else if (key === "branch-summary") {
      state.branchSummaryDraft = val
    } else if (key === "rename-session") {
      state.renamingDraft = val
    }
  })

  document.addEventListener("change", (e) => {
    const key = e.target.getAttribute("data-change")
    if (!key) return
    const val = e.target.value
    const session = getActiveSession()
    if (key === "settings-model" && session) session.model = val
    else if (key === "settings-effort" && session) session.effort = val
    else if (key === "settings-perm" && session) session.permissionMode = val
    else if (key === "msg-display") state.msgDisplay = val
    else if (key === "chat-text-size") state.chatTextSize = val
    else if (key === "density") state.density = val
    else if (key === "export-format") state.exportFormat = val
    else if (key === "export-meta") state.exportIncludeMeta = e.target.checked
    else if (key === "export-time") state.exportIncludeTime = e.target.checked
    else if (key === "export-tokens") state.exportIncludeTokens = e.target.checked
    else if (key === "export-branches") state.exportIncludeBranches = e.target.checked
    else if (key === "branch-working-set") state.branchWorkingSet = val
    else if (key === "artifact-version") state.artifactVersion = Number(val)
    render()
  })

  /* ---------- Interactive Effort Track Pointer Drag & Keyboard ---------- */
  const trackLevels = () => window.CHAT_DATA.efforts.filter((x) => x.id !== "off")
  let draggingEffort = null

  function applyEffortFromClientX(trackEl, clientX) {
    const r = trackEl.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)))
    const lvls = trackLevels()
    const idx = Math.round(ratio * (lvls.length - 1))
    const chosen = lvls[idx]
    const sid = trackEl.getAttribute("data-effort-track")
    if (sid === "__hero__") state.heroEffort = chosen.id
    else {
      const s = getSessionById(sid)
      if (s) s.effort = chosen.id
    }
    render()
  }

  /* ---------- Keyboard Shortcuts ---------- */
  document.addEventListener("keydown", (e) => {
    const inp = e.target && e.target.getAttribute ? e.target.getAttribute("data-input") : null

    // Effort track arrow keys
    if (e.target && e.target.hasAttribute && e.target.hasAttribute("data-effort-track")) {
      const lvls = trackLevels()
      const sid = e.target.getAttribute("data-effort-track")
      const curId = sid === "__hero__" ? state.heroEffort : getSessionById(sid)?.effort
      const curIdx = Math.max(
        0,
        lvls.findIndex((x) => x.id === curId)
      )
      let nextIdx = null
      if (e.key === "ArrowRight") nextIdx = Math.min(lvls.length - 1, curIdx + 1)
      else if (e.key === "ArrowLeft") nextIdx = Math.max(0, curIdx - 1)
      else if (e.key === "Home") nextIdx = 0
      else if (e.key === "End") nextIdx = lvls.length - 1
      if (nextIdx != null) {
        e.preventDefault()
        if (sid === "__hero__") state.heroEffort = lvls[nextIdx].id
        else if (getSessionById(sid)) getSessionById(sid).effort = lvls[nextIdx].id
        render()
      }
      return
    }

    // Rename session Enter / Esc
    if (inp === "rename-session") {
      if (e.key === "Enter") {
        e.preventDefault()
        const s = getSessionById(state.renamingSessionId)
        if (s && state.renamingDraft.trim()) {
          if (state.lang === "zh") s.titleZh = state.renamingDraft.trim()
          else s.titleEn = state.renamingDraft.trim()
        }
        state.renamingSessionId = null
        render()
      } else if (e.key === "Escape") {
        state.renamingSessionId = null
        render()
      }
      return
    }

    // Slash / Mention popover arrow & Enter navigation
    if (
      inp &&
      inp.startsWith("composer-draft:") &&
      state.openPopover &&
      (state.openPopover.endsWith(":slash-popover") ||
        state.openPopover.endsWith(":mention-popover"))
    ) {
      const sid = inp.slice("composer-draft:".length)
      const isSlash = state.openPopover.endsWith(":slash-popover")
      const items = isSlash
        ? window.RENDER_CHAT.getFilteredSlash(state.composerDrafts[sid] || "")
        : window.RENDER_CHAT.getFilteredMentions(state.composerDrafts[sid] || "")
      if (e.key === "ArrowDown" && items.length) {
        e.preventDefault()
        state.triggerSelectedIdx = (state.triggerSelectedIdx + 1) % items.length
        render()
        return
      }
      if (e.key === "ArrowUp" && items.length) {
        e.preventDefault()
        state.triggerSelectedIdx = (state.triggerSelectedIdx - 1 + items.length) % items.length
        render()
        return
      }
      if (e.key === "Enter" && !e.shiftKey && items.length) {
        e.preventDefault()
        const picked =
          items[((state.triggerSelectedIdx % items.length) + items.length) % items.length]
        if (isSlash) state.composerDrafts[sid] = picked.cmd + " "
        else
          state.composerDrafts[sid] =
            (state.composerDrafts[sid] || "").replace(/@\S*$/, "") + picked.label + " "
        state.openPopover = null
        render()
        return
      }
    }

    // Tab to accept first follow-up suggestion when composer is empty
    if (e.key === "Tab" && !e.shiftKey && inp && inp.startsWith("composer-draft:")) {
      const sid = inp.slice("composer-draft:".length)
      const s = getSessionById(sid)
      if (
        s &&
        !(state.composerDrafts[sid] || "").trim() &&
        !state.followUpsDismissed &&
        s.followUpsZh?.length
      ) {
        e.preventDefault()
        state.composerDrafts[sid] = (state.lang === "zh" ? s.followUpsZh : s.followUpsEn)[0]
        render()
        return
      }
    }

    // Cmd/Ctrl+Enter to submit AskUser decision
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      const s = getActiveSession()
      if (
        s &&
        s.runStatus === "approval" &&
        !state.decisionResolved &&
        s.decision?.kind === "ask-user"
      ) {
        e.preventDefault()
        state.decisionResolved = true
        s.runStatus = "idle"
        if (s.summary) s.summary.needsYou = 0
        showToast(state.lang === "zh" ? "回答已提交" : "Answer submitted")
        return
      }
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault()
      state.activeModal = state.activeModal === "command-palette" ? null : "command-palette"
      state.openPopover = null
      render()
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
      e.preventDefault()
      state.sidebarCollapsed = !state.sidebarCollapsed
      render()
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault()
      state.inChatSearchOpen = !state.inChatSearchOpen
      render()
      return
    }
    if (e.ctrlKey && e.key === "`") {
      e.preventDefault()
      state.terminalOpen = !state.terminalOpen
      render()
      return
    }
    if (e.shiftKey && e.key === "Tab") {
      e.preventDefault()
      const order = ["default", "acceptEdits", "plan"]
      if (state.scenario === "welcome") {
        state.heroPermMode = order[(order.indexOf(state.heroPermMode) + 1) % order.length]
      } else {
        const s = getActiveSession()
        if (s)
          s.permissionMode =
            order[(order.indexOf(s.permissionMode || "default") + 1) % order.length]
      }
      render()
      return
    }
    if (e.key === "Escape") {
      const s = getActiveSession()
      if (state.activeModal) {
        state.activeModal = null
        render()
      } else if (state.openPopover) {
        state.openPopover = null
        render()
      } else if (state.inChatSearchOpen) {
        state.inChatSearchOpen = false
        render()
      } else if (state.summaryOpen) {
        state.summaryOpen = false
        render()
      } else if (state.workbenchMode === "focus") {
        state.workbenchMode = "narrow"
        render()
      } else if (
        s &&
        s.runStatus === "approval" &&
        !state.decisionResolved &&
        !state.decisionCollapsed
      ) {
        state.decisionCollapsed = true
        render()
      }
      return
    }

    // Enter handling for composer, streaming steer/queue, plan-feedback, aside-draft
    if (e.key === "Enter" && !e.isComposing) {
      if (inp && inp.startsWith("composer-draft:")) {
        const sid = inp.slice("composer-draft:".length)
        const s = getSessionById(sid)
        const isStreaming = s && s.runStatus === "approval" && !state.decisionResolved
        const draft = (state.composerDrafts[sid] || "").trim()
        if (isStreaming && draft) {
          e.preventDefault()
          s.steerQueue = s.steerQueue || []
          if (e.shiftKey) {
            s.steerQueue.push({ id: "sq-" + Date.now(), textZh: draft, textEn: draft })
            showToast(state.lang === "zh" ? "已加入消息队列" : "Queued for next turn")
          } else {
            s.steerQueue.unshift({ id: "sq-" + Date.now(), textZh: draft, textEn: draft })
            showToast(state.lang === "zh" ? "已加入插队引导队列" : "Added to Steer queue")
          }
          state.composerDrafts[sid] = ""
          render()
          return
        }
        if (!e.shiftKey) {
          e.preventDefault()
          appendUserAndReply(s, state.composerDrafts[sid] || "")
        }
      } else if (inp === "hero-draft" && !e.shiftKey) {
        e.preventDefault()
        const btn = document.querySelector('[data-action="send-hero"]')
        if (btn) btn.click()
      } else if (inp === "plan-feedback" && !e.shiftKey) {
        e.preventDefault()
        const s = resolveSession(e.target)
        if (state.planFeedback.trim()) {
          const fb = state.planFeedback.trim()
          state.planFeedback = ""
          appendUserAndReply(s, fb)
        }
      } else if (inp === "aside-draft" && !e.shiftKey) {
        e.preventDefault()
        const btn = document.querySelector('[data-action="send-aside"]')
        if (btn) btn.click()
      }
    }
  })

  /* ---------- Drag-and-Drop Attachment Overlay ---------- */
  document.addEventListener("dragover", (e) => {
    if (e.target.closest("[data-drop-zone]")) {
      e.preventDefault()
      if (!state.isDraggingFile) {
        state.isDraggingFile = true
        render()
      }
    }
  })
  document.addEventListener("dragleave", (e) => {
    if (state.isDraggingFile && !e.relatedTarget) {
      state.isDraggingFile = false
      render()
    }
  })
  document.addEventListener("drop", (e) => {
    const zone = e.target.closest("[data-drop-zone]")
    if (!zone) return
    e.preventDefault()
    state.isDraggingFile = false
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : []
    if (files.length) files.forEach((f) => state.stagedAttachments.push(f.name))
    else state.stagedAttachments.push("dropped-file.txt")
    render()
  })

  /* ---------- Text Selection Floating Toolbar ---------- */
  document.addEventListener("mouseup", (e) => {
    if (e.target.closest(".text-selection-toolbar")) return
    const sel = window.getSelection()
    const txt = sel ? sel.toString().trim() : ""
    if (txt.length >= 6 && e.target.closest(".typeset-chat")) {
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      state.selectionToolbar = {
        x: Math.max(16, Math.min(window.innerWidth - 220, rect.left + rect.width / 2 - 90)),
        y: Math.max(48, rect.top - 42),
        text: txt.slice(0, 120),
      }
      render()
    }
  })

  /* ---------- Pointer Handlers: Effort Slider Drag + Panel Resizing ---------- */
  let resizing = null
  document.addEventListener("mousedown", (e) => {
    const trackEl = e.target.closest("[data-effort-track]")
    if (trackEl) {
      e.preventDefault()
      draggingEffort = trackEl.getAttribute("data-effort-track")
      applyEffortFromClientX(trackEl, e.clientX)
      return
    }

    const h = e.target.closest("[data-resize]")
    if (!h) return
    e.preventDefault()
    resizing = {
      kind: h.getAttribute("data-resize"),
      startX: e.clientX,
      startY: e.clientY,
      startSidebar: state.sidebarWidth,
      startWb: state.workbenchWidth,
      startTerm: state.terminalHeight,
    }
    h.classList.add("dragging")
  })

  document.addEventListener("mousemove", (e) => {
    if (draggingEffort) {
      const trackEl = document.querySelector(`[data-effort-track="${CSS.escape(draggingEffort)}"]`)
      if (trackEl) applyEffortFromClientX(trackEl, e.clientX)
      return
    }
    if (!resizing) return
    if (resizing.kind === "sidebar") {
      state.sidebarWidth = Math.max(
        220,
        Math.min(420, resizing.startSidebar + (e.clientX - resizing.startX))
      )
      const el = document.getElementById("conversation-sidebar")
      if (el) el.style.width = state.sidebarWidth + "px"
      const outlet = document.getElementById("title-bar-outlet-start")
      if (outlet) outlet.style.width = Math.max(150, state.sidebarWidth - 22) + "px"
    } else if (resizing.kind === "workbench") {
      state.workbenchWidth = Math.max(
        340,
        Math.min(720, resizing.startWb - (e.clientX - resizing.startX))
      )
      const el = document.querySelector(".workbench-dock")
      if (el) el.style.width = state.workbenchWidth + "px"
      const outletEnd = document.getElementById("title-bar-outlet-end")
      if (outletEnd) outletEnd.style.width = state.workbenchWidth + "px"
    } else if (resizing.kind === "terminal") {
      state.terminalHeight = Math.max(
        120,
        Math.min(420, resizing.startTerm - (e.clientY - resizing.startY))
      )
      const el = document.querySelector(".terminal-dock")
      if (el) el.style.height = state.terminalHeight + "px"
    }
  })

  document.addEventListener("mouseup", () => {
    if (draggingEffort) {
      draggingEffort = null
      return
    }
    if (!resizing) return
    resizing = null
    document.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"))
  })

  /* ---------- Programmatic Hook ---------- */
  window.__PROTO_SET__ = function (patch) {
    if (patch.scenario && patch.scenario !== state.scenario) {
      applyScenario(patch.scenario)
    }
    Object.assign(state, patch)
    render()
  }
  window.__PROTO_GET__ = () => state

  render()
})()
