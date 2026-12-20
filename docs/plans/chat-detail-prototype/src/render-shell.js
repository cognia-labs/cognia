/* ============================================================================
 * Render Module 1: Prototype Bar, Desktop App Shell Chrome, Portal Popovers & Mobile
 * ============================================================================ */

window.RENDER_SHELL = (function () {
  const esc = (s) => window.escapeHtml(s)

  function titleOf(session, lang) {
    if (!session) return ""
    return lang === "zh" ? session.titleZh : session.titleEn
  }

  function previewOf(session, lang) {
    if (!session) return ""
    return lang === "zh" ? session.previewZh : session.previewEn
  }

  /* ---------- Prototype Top Control Bar ---------- */
  function renderProtoBar(state, t) {
    const ic = window.ICONS
    if (state.protoBarCollapsed) {
      return `<button class="proto-restore-pill" data-action="toggle-proto-bar" title="${esc(t.showProtoBar)}">
        ${ic("slidersHorizontal", 13)}
        <span>${esc(t.showProtoBar)}</span>
      </button>`
    }
    const scenarios = [
      "direct",
      "streaming",
      "plan",
      "team",
      "archived",
      "split",
      "welcome",
      "mobile",
    ]
    return `
      <div class="proto-bar" data-testid="proto-bar">
        <div class="proto-brand">
          ${window.CHAT_DATA.ICON_DATA_URI ? `<img src="${window.CHAT_DATA.ICON_DATA_URI}" alt="Cognia" />` : ic("sparkles", 15)}
          <span>${esc(t.protoTitle)}</span>
          <span class="proto-tag">${esc(t.protoTag)}</span>
        </div>
        <div class="proto-tabs" role="tablist">
          ${scenarios
            .map(
              (key) =>
                `<button class="proto-tab ${state.scenario === key ? "active" : ""}" data-action="set-scenario" data-scenario="${key}" role="tab" aria-selected="${state.scenario === key}">${esc(t.scenarios[key])}</button>`
            )
            .join("")}
        </div>
        <div class="proto-controls">
          ${
            state.scenario !== "mobile"
              ? `<button class="proto-btn" data-action="toggle-shell" title="Switch Tauri / Web shell">
                  ${ic(state.shell === "tauri" ? "monitor" : "globe", 12)}
                  <span>${esc(state.shell === "tauri" ? t.shellTauri : t.shellWeb)}</span>
                </button>`
              : ""
          }
          <button class="proto-btn" data-action="toggle-lang">
            ${ic("languages", 12)}
            <span>${state.lang === "zh" ? "中 / EN" : "EN / 中"}</span>
          </button>
          <button class="proto-btn" data-action="toggle-theme">
            ${ic(state.theme === "dark" ? "sun" : "moon", 12)}
            <span>${state.theme === "dark" ? "Light" : "Dark"}</span>
          </button>
          <button class="proto-btn" data-action="toggle-proto-bar" title="${esc(t.hideProtoBar)}">
            ${ic("eyeOff", 12)}
          </button>
        </div>
      </div>
    `
  }

  /* ---------- TitleBar (Tauri 40px bg-muted/40, no border) ---------- */
  function renderTitleBar(state, t, activeSession) {
    const ic = window.ICONS
    const projectedChat = Boolean(activeSession && state.scenario !== "welcome")
    const projectedWb = Boolean(
      state.workbenchOpen && state.workbenchMode !== "focus" && state.scenario !== "welcome"
    )
    const runningCount = state.sessions.filter(
      (s) => s.runStatus === "running" || s.runStatus === "approval"
    ).length
    const viewsOpen = state.openPopover === "views-menu"
    const summaryHasAlert =
      activeSession && activeSession.summary && activeSession.summary.needsYou > 0

    return `
      <header class="title-bar" data-testid="title-bar">
        <div class="title-bar-traffic" aria-hidden="true">
          <span class="traffic-dot close"></span>
          <span class="traffic-dot min"></span>
          <span class="traffic-dot max"></span>
        </div>

        <div class="title-bar-outlet-start" id="title-bar-outlet-start" style="width:${state.sidebarCollapsed ? 116 : Math.max(150, state.sidebarWidth - 22)}px" data-testid="title-bar-outlet-start">
          <span class="title-bar-brand-label truncate">
            ${window.CHAT_DATA.ICON_DATA_URI ? `<img src="${window.CHAT_DATA.ICON_DATA_URI}" alt="" />` : ic("sparkles", 14)}
            <span class="truncate">${state.sidebarCollapsed ? "Cognia" : esc(t.sidebar.title)}</span>
          </span>
        </div>

        <div class="title-bar-outlet-center" data-testid="title-bar-outlet-center">
          <div class="title-bar-nav">
            <button class="icon-btn" data-action="toast" data-msg="${esc(t.titleBar.back)}" title="${esc(t.titleBar.back)}">${ic("chevronLeft", 15)}</button>
            <button class="icon-btn" data-action="toast" data-msg="${esc(t.titleBar.forward)}" title="${esc(t.titleBar.forward)}">${ic("chevronRight", 15)}</button>
          </div>
          ${
            projectedChat
              ? window.RENDER_CHAT.renderChatHeaderIdentity(state, t, activeSession)
              : `<button class="title-bar-search-compact" style="flex:1;max-width:440px;justify-content:space-between" data-action="open-modal" data-modal="command-palette">
                  <span style="display:inline-flex;align-items:center;gap:6px">${ic("search", 12)} <span>${esc(t.titleBar.searchPlaceholder)}</span></span>
                  <span class="kbd">⌘K</span>
                </button>`
          }
        </div>

        <div class="title-bar-right-chrome" data-testid="title-bar-right-chrome">
          ${
            projectedChat
              ? `<button class="title-bar-search-compact" data-action="open-modal" data-modal="command-palette" title="${esc(t.titleBar.searchPlaceholder)}">
                  ${ic("search", 12)}
                  ${runningCount > 0 ? `<span class="status-dot running"></span><span class="tabular-nums">${runningCount}</span>` : ""}
                  <span class="kbd">⌘K</span>
                </button>
                <button class="icon-btn" data-action="toast" data-msg="${esc(t.titleBar.openInCodex)}" title="${esc(t.titleBar.openInCodex)}">${ic("externalLink", 15)}</button>
                <button class="icon-btn" data-action="open-modal" data-modal="export" title="${esc(t.titleBar.shareExport)}">${ic("share2", 15)}</button>
                <button class="icon-btn ${state.splitSessionId ? "active" : ""}" data-action="toggle-split" title="${esc(state.splitSessionId ? t.titleBar.exitSplit : t.titleBar.splitView)}">${ic("columns2", 15)}</button>
                <button class="icon-btn ${state.summaryOpen ? "active" : ""}" data-action="toggle-summary" data-anchor-id="summary-btn" title="${esc(t.titleBar.sessionSummary)}">
                  ${ic("listTodo", 15)}
                  ${summaryHasAlert ? '<span class="dot-warning"></span>' : ""}
                </button>`
              : ""
          }
          <span class="toolbar-divider"></span>
          <button class="icon-btn ${!state.sidebarCollapsed ? "active" : ""}" data-action="toggle-sidebar" title="${esc(t.titleBar.togglePrimary)}">${ic("panelLeft", 15)}</button>
          <button class="icon-btn ${state.terminalOpen ? "active" : ""}" data-action="toggle-terminal" title="${esc(t.titleBar.togglePanel)}">${ic("panelBottom", 15)}</button>
          <button class="icon-btn ${state.workbenchOpen ? "active" : ""}" data-action="toggle-workbench" title="${esc(t.titleBar.toggleSecondary)}">
            ${ic("panelRight", 15)}
            ${!state.workbenchOpen && state.unreadArtifact ? '<span class="dot-unread"></span>' : ""}
          </button>
          <button class="icon-btn ${viewsOpen ? "active" : ""}" data-action="toggle-popover" data-popover="views-menu" title="${esc(t.titleBar.viewsMenu)}">${ic("layoutDashboard", 15)}</button>
        </div>

        ${
          projectedWb
            ? `<div class="title-bar-outlet-end" id="title-bar-outlet-end" style="width:${state.workbenchWidth}px" data-testid="title-bar-outlet-end">
                ${window.RENDER_WORKBENCH.renderWorkbenchHeaderContent(state, t)}
              </div>`
            : ""
        }
      </header>
    `
  }

  /* ---------- GuildRail (56px bg-muted/40, no border on left) ---------- */
  function renderGuildRail(state, t) {
    const ic = window.ICONS
    const needsCount = state.sessions.reduce((acc, s) => acc + (s.summary?.needsYou || 0), 0)
    const moreOpen = state.openPopover === "rail-more"
    const wsOpen = state.openPopover === "rail-workspace"

    return `
      <nav class="guild-rail ${state.guildRailCollapsed ? "collapsed" : ""}" data-testid="guild-rail" aria-label="Primary navigation">
        <div class="guild-rail-scroll">
          <button class="rail-btn rail-workspace-btn ${wsOpen ? "active" : ""}" data-action="toggle-popover" data-popover="rail-workspace" title="${esc(t.rail.workspace)}">
            ${ic("layers", 17)}
          </button>

          <div class="rail-sep"></div>

          <button class="rail-btn active" data-action="set-scenario" data-scenario="direct" title="${esc(t.rail.conversations)}" data-testid="guild-conversations">
            ${ic("messagesSquare", 18)}
            ${needsCount > 0 ? `<span class="count-pill warning corner">${needsCount}</span>` : ""}
          </button>

          <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.canvas)}" title="${esc(t.rail.canvas)}">
            ${ic("pencilRuler", 18)}
          </button>

          <div class="rail-sep"></div>

          <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.inbox)}" title="${esc(t.rail.inbox)} (⌥1)">
            ${ic("inbox", 18)}
            <span class="dot-unread"></span>
          </button>
          <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.workflows)}" title="${esc(t.rail.workflows)} (⌥2)">
            ${ic("workflow", 18)}
          </button>
          <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.projects)}" title="${esc(t.rail.projects)} (⌥3)">
            ${ic("folderKanban", 18)}
          </button>
          <button class="rail-btn" data-action="open-workbench-panel" data-panel="memory" title="${esc(t.rail.memory)} (⌥4)">
            ${ic("brain", 18)}
          </button>
          <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.agents)}" title="${esc(t.rail.agents)} (⌥5)">
            ${ic("bot", 18)}
          </button>

          <button class="rail-btn ${moreOpen ? "active" : ""}" data-action="toggle-popover" data-popover="rail-more" title="${esc(t.rail.more)}">
            ${ic("ellipsis", 18)}
          </button>
        </div>

        <div class="rail-sep"></div>

        <button class="rail-btn" data-action="toast" data-msg="${esc(t.rail.account)}" title="${esc(t.rail.account)}">
          <span class="rail-avatar">AC</span>
        </button>

        <button class="rail-btn" data-action="open-modal" data-modal="session-settings" title="${esc(t.rail.settings)}" data-testid="guild-open-settings">
          ${ic("settings", 18)}
        </button>

        ${
          state.sidebarCollapsed
            ? `<button class="rail-btn" data-action="toggle-sidebar" title="${esc(t.titleBar.togglePrimary)}">
                ${ic("panelLeftOpen", 18)}
              </button>`
            : ""
        }
      </nav>
    `
  }

  /* ---------- ChannelList (Conversation Sidebar) ---------- */
  function renderSessionRow(state, t, s) {
    const ic = window.ICONS
    const isActive = s.id === state.activeSessionId && state.scenario !== "welcome"
    const isSelected = state.sidebarSelectedIds.includes(s.id)
    const isRenaming = state.renamingSessionId === s.id
    const title = titleOf(s, state.lang)
    const preview = previewOf(s, state.lang)

    let runBadge = ""
    if (s.runStatus === "running")
      runBadge = `<span class="status-dot running" title="Running"></span>`
    else if (s.runStatus === "approval")
      runBadge = `<span class="status-dot approval" title="Awaiting approval"></span>`
    else if (s.runStatus === "error")
      runBadge = `<span class="status-dot error" title="Error"></span>`

    return `
      <li class="session-row ${isActive ? "active" : ""} ${isSelected ? "selected" : ""}" data-action="${state.sidebarMultiSelect ? "toggle-sidebar-select" : "select-session"}" data-session-id="${s.id}" data-testid="session-row-${s.id}">
        <span class="session-row-grip">${ic("gripVertical", 12)}</span>
        <div class="session-row-leading">
          ${
            state.sidebarMultiSelect
              ? `<input type="checkbox" ${isSelected ? "checked" : ""} style="width:14px;height:14px;accent-color:var(--primary);pointer-events:none" />`
              : s.character
                ? `<span class="avatar-badge ${s.kind === "team" ? "" : "circle"}" style="background:${s.character.color}">${esc(s.character.glyph)}</span>`
                : ic(s.kind === "team" ? "users" : "messageSquare", 14)
          }
        </div>
        <div class="session-row-body">
          <div class="session-row-top">
            ${
              isRenaming
                ? `<input type="text" data-stop-prop="1" data-input="rename-session" data-session-id="${s.id}" value="${esc(state.renamingDraft)}" style="flex:1;min-width:0;height:20px;font-size:12px;border:1px solid var(--primary);border-radius:4px;padding:0 4px;background:var(--background)" />`
                : `<span class="session-row-title truncate">${esc(title)}</span>`
            }
            ${s.pinned ? `<span style="color:var(--muted-foreground)">${ic("pin", 11)}</span>` : ""}
            ${s.archived ? `<span style="color:var(--muted-foreground)">${ic("archive", 11)}</span>` : ""}
            ${runBadge}
            <span class="session-row-time tabular-nums">${esc(s.time)}</span>
            ${s.unread > 0 ? `<span class="count-pill">${s.unread}</span>` : ""}
          </div>
          ${
            state.sidebarShowMeta
              ? `<div class="session-row-meta truncate">
                  <span>${ic("cpu", 10)} ${esc(s.model)}</span>
                  <span>·</span>
                  <span class="font-mono">${esc(s.branch)}</span>
                </div>`
              : ""
          }
          ${state.sidebarShowPreview ? `<div class="session-row-preview truncate">${esc(preview)}</div>` : ""}
        </div>

        ${
          !state.sidebarMultiSelect && !isRenaming
            ? `<div class="session-row-actions" data-stop-prop="1">
                ${
                  s.provenance?.parentTitleZh
                    ? `<button class="icon-btn xs" data-action="open-modal" data-modal="branch" data-session-id="${s.id}" title="${esc(t.sidebar.rowBranch)}">${ic("gitBranch", 12)}</button>`
                    : ""
                }
                <button class="icon-btn xs" data-action="toggle-popover" data-popover="row-menu-${s.id}" title="${esc(t.transcript.actions.more)}">${ic("ellipsis", 13)}</button>
              </div>`
            : ""
        }
      </li>
    `
  }

  function renderChannelList(state, t, isMobileDrawer = false) {
    const ic = window.ICONS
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
        const hay =
          `${s.titleZh} ${s.titleEn} ${s.previewZh} ${s.previewEn} ${s.model} ${s.branch}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const sections = []
    if (state.sidebarShowArchived) {
      sections.push({ key: "archived", label: t.sidebar.archived, rows: filtered })
    } else {
      const pinned = filtered.filter((s) => s.pinned)
      const teams = filtered.filter((s) => !s.pinned && s.kind === "team")
      const folderGroups = state.folders.map((f) => ({
        folder: f,
        rows: filtered.filter((s) => !s.pinned && s.folderId === f.id),
      }))
      const inAnyFolder = new Set(folderGroups.flatMap((g) => g.rows.map((r) => r.id)))
      const today = filtered.filter(
        (s) => !s.pinned && s.kind !== "team" && !inAnyFolder.has(s.id) && s.bucket === "today"
      )
      const yesterday = filtered.filter(
        (s) => !s.pinned && s.kind !== "team" && !inAnyFolder.has(s.id) && s.bucket === "yesterday"
      )
      const prev7 = filtered.filter(
        (s) => !s.pinned && s.kind !== "team" && !inAnyFolder.has(s.id) && s.bucket === "prev7"
      )

      if (pinned.length)
        sections.push({ key: "pinned", label: t.sidebar.pinned, icon: "pin", rows: pinned })
      folderGroups.forEach((g) => {
        if (g.rows.length || g.folder.isNew) {
          sections.push({
            key: g.folder.id,
            label: state.lang === "zh" ? g.folder.nameZh : g.folder.nameEn,
            icon: "folder",
            rows: g.rows,
          })
        }
      })
      if (teams.length)
        sections.push({ key: "teams", label: t.sidebar.teams, icon: "users", rows: teams })
      if (today.length) sections.push({ key: "today", label: t.sidebar.today, rows: today })
      if (yesterday.length)
        sections.push({ key: "yesterday", label: t.sidebar.yesterday, rows: yesterday })
      if (prev7.length) sections.push({ key: "prev7", label: t.sidebar.prev7, rows: prev7 })
    }

    const displayOpen = state.openPopover === "sidebar-display"

    return `
      <aside id="conversation-sidebar" class="channel-list ${!isMobileDrawer && state.sidebarCollapsed ? "collapsed" : ""}" style="width:${isMobileDrawer ? 254 : state.sidebarWidth}px" data-testid="channel-list">
        ${
          state.shell === "web" || isMobileDrawer
            ? `<div class="channel-list-inline-header">
                <span>${esc(t.sidebar.title)}</span>
                <button class="icon-btn sm" data-action="new-chat" title="${esc(t.sidebar.newChat)}">${ic("squarePen", 15)}</button>
              </div>`
            : ""
        }

        <div class="channel-search-row" data-testid="channel-list-search-row">
          <div class="channel-search-shell">
            ${ic("search", 13)}
            <input type="text" value="${esc(state.sidebarSearch)}" placeholder="${esc(t.sidebar.searchPlaceholder)}" data-input="sidebar-search" aria-label="${esc(t.sidebar.searchPlaceholder)}" />
            ${
              state.sidebarSearch
                ? `<button class="icon-btn xs" data-action="clear-sidebar-search">${ic("x", 12)}</button>`
                : ""
            }
          </div>
          <div style="display:inline-flex;align-items:center;gap:1px">
            <button class="icon-btn sm ${displayOpen ? "active" : ""}" data-action="toggle-popover" data-popover="sidebar-display" title="${esc(t.sidebar.displayOptions)}">${ic("slidersHorizontal", 14)}</button>
            <button class="icon-btn sm ${state.sidebarShowArchived ? "active" : ""}" data-action="toggle-sidebar-archived" title="${esc(t.sidebar.archivedToggle)}">${ic("archive", 14)}</button>
            <button class="icon-btn sm" data-action="create-folder" title="${esc(t.sidebar.newFolder)}">${ic("folderPlus", 14)}</button>
            <button class="icon-btn sm ${state.sidebarMultiSelect ? "active" : ""}" data-action="toggle-sidebar-multiselect" title="${esc(t.sidebar.multiSelect)}">${ic("listChecks", 14)}</button>
            <button class="icon-btn sm" data-action="new-chat" title="${esc(t.sidebar.newChat)}">${ic("squarePen", 14)}</button>
          </div>
        </div>

        <div class="channel-filter-chips">
          ${["all", "running", "unread", "teams"]
            .map((f) => {
              const labelKey = "filter" + f.charAt(0).toUpperCase() + f.slice(1)
              return `<button class="filter-chip ${state.sidebarFilter === f ? "active" : ""}" data-action="set-sidebar-filter" data-filter="${f}">${esc(t.sidebar[labelKey])}</button>`
            })
            .join("")}
        </div>

        ${
          state.sidebarMultiSelect
            ? `<div class="channel-bulk-bar">
                <span class="tabular-nums" style="font-weight:600">${esc(t.sidebar.bulkSelected.replace("{n}", String(state.sidebarSelectedIds.length)))}</span>
                <div style="display:inline-flex;gap:3px">
                  <button class="btn xs btn-ghost" data-action="bulk-pin-sessions">${esc(t.sidebar.bulkPin)}</button>
                  <button class="btn xs btn-ghost" data-action="bulk-archive-sessions">${esc(t.sidebar.bulkArchive)}</button>
                  <button class="btn xs btn-ghost" style="color:var(--destructive)" data-action="bulk-delete-sessions">${esc(t.sidebar.bulkDelete)}</button>
                  <button class="btn xs btn-ghost" data-action="toggle-sidebar-multiselect">${esc(t.sidebar.bulkCancel)}</button>
                </div>
              </div>`
            : ""
        }

        <div class="channel-scroll" data-scroll-key="channel-scroll">
          ${
            sections.length === 0
              ? `<div style="padding:28px 14px;text-align:center;color:var(--muted-foreground);font-size:12px">${state.lang === "zh" ? "没有匹配的对话" : "No matching conversations"}</div>`
              : sections
                  .map((sec) => {
                    const collapsed = Boolean(state.collapsedSections[sec.key])
                    return `
                      <button class="channel-section-header" data-action="toggle-section" data-section="${sec.key}">
                        ${ic("chevronRight", 12, `channel-section-chevron ${collapsed ? "" : "open"}`)}
                        ${sec.icon ? ic(sec.icon, 11) : ""}
                        <span class="truncate">${esc(sec.label)}</span>
                        <span class="count-pill muted" style="margin-left:auto">${sec.rows.length}</span>
                      </button>
                      ${
                        collapsed
                          ? ""
                          : sec.rows.length === 0
                            ? `<div style="padding:4px 12px 8px;font-size:11px;color:var(--muted-foreground)">${state.lang === "zh" ? "空文件夹" : "Empty folder"}</div>`
                            : `<ul class="session-list">${sec.rows.map((r) => renderSessionRow(state, t, r)).join("")}</ul>`
                      }
                    `
                  })
                  .join("")
          }
        </div>
      </aside>
      ${!isMobileDrawer && !state.sidebarCollapsed ? `<div class="resize-handle" data-resize="sidebar" title="Drag to resize sidebar"></div>` : ""}
    `
  }

  /* ---------- Fixed Portal Layer for Clipped-Free Popovers ---------- */
  function renderPortalPopover(state, t) {
    const pop = state.openPopover
    if (!pop) return ""
    const ic = window.ICONS
    const anchor = state.popoverAnchor || { left: 64, top: 80, right: 92, bottom: 108 }

    function clampPos(w, h, preferRight = false) {
      let left = preferRight ? anchor.right - w : anchor.left
      let top = anchor.bottom + 6
      if (left + w > window.innerWidth - 10) left = window.innerWidth - w - 10
      if (left < 10) left = 10
      if (top + h > window.innerHeight - 10) top = Math.max(10, anchor.top - h - 6)
      return `left:${Math.round(left)}px;top:${Math.round(top)}px;width:${w}px`
    }

    if (pop === "views-menu") {
      return `
        <div class="popover-panel portal-popover-fixed" style="${clampPos(232, 230, true)}" data-stop-prop="1">
          <div class="menu-list">
            <div class="menu-section-label">${esc(t.titleBar.viewsMenu)}</div>
            <button class="menu-item" data-action="toggle-guild-rail"><span style="width:14px">${!state.guildRailCollapsed ? ic("check", 13) : ""}</span><span>${esc(t.titleBar.guildRail)}</span></button>
            <button class="menu-item" data-action="toggle-sidebar"><span style="width:14px">${!state.sidebarCollapsed ? ic("check", 13) : ""}</span><span>${esc(t.titleBar.primarySidebar)}</span><span class="kbd" style="margin-left:auto">⌘B</span></button>
            <button class="menu-item" data-action="toggle-workbench"><span style="width:14px">${state.workbenchOpen ? ic("check", 13) : ""}</span><span>${esc(t.titleBar.secondarySidebar)}</span></button>
            <button class="menu-item" data-action="toggle-terminal"><span style="width:14px">${state.terminalOpen ? ic("check", 13) : ""}</span><span>${esc(t.titleBar.bottomPanel)}</span><span class="kbd" style="margin-left:auto">⌃\`</span></button>
            <button class="menu-item" data-action="toggle-status-bar"><span style="width:14px">${!state.statusBarCollapsed ? ic("check", 13) : ""}</span><span>${esc(t.titleBar.statusBar)}</span></button>
            <div class="menu-sep"></div>
            <div class="menu-item" style="justify-content:space-between;cursor:default">
              <span>${esc(t.titleBar.zoom)}</span>
              <span style="display:inline-flex;align-items:center;gap:4px">
                <button class="icon-btn xs" data-action="set-zoom" data-delta="-10">${ic("minus", 12)}</button>
                <span class="font-mono tabular-nums" style="font-size:11px;min-width:34px;text-align:center">${state.zoom}%</span>
                <button class="icon-btn xs" data-action="set-zoom" data-delta="10">${ic("plus", 12)}</button>
                <button class="icon-btn xs" data-action="set-zoom" data-reset="1">${ic("rotateCcw", 11)}</button>
              </span>
            </div>
          </div>
        </div>
      `
    }

    if (pop === "rail-workspace") {
      return `
        <div class="popover-panel portal-popover-fixed" style="left:${Math.round(anchor.right + 8)}px;top:${Math.round(anchor.top)}px;width:248px" data-stop-prop="1">
          <div class="menu-list">
            <div class="menu-section-label">${state.lang === "zh" ? "切换工作区" : "Switch Workspace"}</div>
            ${window.CHAT_DATA.workspaces
              .map(
                (
                  ws
                ) => `<button class="menu-item" data-action="select-workspace" data-ws="${esc(ws.id)}">
                  <span style="width:14px">${state.activeWorkspace === ws.id ? ic("check", 13) : ""}</span>
                  <div style="flex:1;min-width:0">
                    <div style="font-weight:500">${esc(ws.name)}</div>
                    <div class="font-mono truncate" style="font-size:10px;color:var(--muted-foreground)">${esc(ws.branch)}</div>
                  </div>
                </button>`
              )
              .join("")}
          </div>
        </div>
      `
    }

    if (pop === "rail-more") {
      return `
        <div class="popover-panel portal-popover-fixed" style="left:${Math.round(anchor.right + 8)}px;top:${Math.max(16, Math.round(anchor.top - 40))}px;width:206px" data-stop-prop="1">
          <div class="menu-list">
            <div class="menu-section-label">${esc(t.rail.more)}</div>
            <button class="menu-item" data-action="toast" data-msg="Skills">${ic("sparkles", 14)}<span>Skills</span></button>
            <button class="menu-item" data-action="toast" data-msg="Scheduler">${ic("calendarClock", 14)}<span>Scheduler</span></button>
            <button class="menu-item" data-action="open-workbench-panel" data-panel="changes">${ic("gitBranch", 14)}<span>Source Control</span></button>
            <button class="menu-item" data-action="toast" data-msg="Plugins & MCP">${ic("plug", 14)}<span>Plugins & MCP</span></button>
          </div>
        </div>
      `
    }

    if (pop === "sidebar-display") {
      return `
        <div class="popover-panel portal-popover-fixed" style="${clampPos(204, 178, true)}" data-stop-prop="1">
          <div class="menu-list">
            <div class="menu-section-label">${esc(t.sidebar.displayOptions)}</div>
            <button class="menu-item" data-action="toggle-sidebar-preview"><span style="width:14px">${state.sidebarShowPreview ? ic("check", 13) : ""}</span><span>${state.lang === "zh" ? "显示消息预览" : "Show preview line"}</span></button>
            <button class="menu-item" data-action="toggle-sidebar-meta"><span style="width:14px">${state.sidebarShowMeta ? ic("check", 13) : ""}</span><span>${state.lang === "zh" ? "显示模型与分支" : "Show model & branch"}</span></button>
            <div class="menu-sep"></div>
            <button class="menu-item" data-action="set-density" data-density="comfortable"><span style="width:14px">${state.density === "comfortable" ? ic("check", 13) : ""}</span><span>${state.lang === "zh" ? "舒适密度" : "Comfortable"}</span></button>
            <button class="menu-item" data-action="set-density" data-density="compact"><span style="width:14px">${state.density === "compact" ? ic("check", 13) : ""}</span><span>${state.lang === "zh" ? "紧凑密度" : "Compact"}</span></button>
          </div>
        </div>
      `
    }

    if (pop.startsWith("row-menu-")) {
      const sid = pop.slice("row-menu-".length)
      return `
        <div class="popover-panel portal-popover-fixed" style="${clampPos(182, 205, true)}" data-stop-prop="1">
          <div class="menu-list">
            <button class="menu-item" data-action="start-rename-session" data-session-id="${esc(sid)}">${ic("pencil", 13)}<span>${esc(t.sidebar.rowRename)}</span></button>
            <button class="menu-item" data-action="toggle-pin-session" data-session-id="${esc(sid)}">${ic("pin", 13)}<span>${esc(t.sidebar.rowPin)}</span></button>
            <button class="menu-item" data-action="open-modal" data-modal="branch" data-session-id="${esc(sid)}">${ic("gitBranch", 13)}<span>${esc(t.sidebar.rowBranch)}</span></button>
            <button class="menu-item" data-action="open-split-session" data-session-id="${esc(sid)}">${ic("columns2", 13)}<span>${esc(t.sidebar.rowSplit)}</span></button>
            <button class="menu-item" data-action="toggle-archive-session" data-session-id="${esc(sid)}">${ic("archive", 13)}<span>${esc(t.sidebar.rowArchive)}</span></button>
            <div class="menu-sep"></div>
            <button class="menu-item danger" data-action="delete-session" data-session-id="${esc(sid)}">${ic("trash2", 13)}<span>${esc(t.sidebar.rowDelete)}</span></button>
          </div>
        </div>
      `
    }

    return ""
  }

  /* ---------- Bottom Terminal Dock ---------- */
  function renderTerminalDock(state) {
    if (!state.terminalOpen) return ""
    const ic = window.ICONS
    const activeTab =
      state.terminalTabs.find((x) => x.id === state.terminalTab) || state.terminalTabs[0]
    return `
      <div class="resize-handle-h" data-resize="terminal"></div>
      <section class="terminal-dock" style="height:${state.terminalMaximized ? 380 : state.terminalHeight}px" data-testid="terminal-dock">
        <div class="terminal-dock-header">
          ${ic("gripVertical", 12)}
          <div style="display:flex;align-items:center;gap:3px;flex:1;overflow-x:auto">
            ${state.terminalTabs
              .map(
                (tab) =>
                  `<button class="terminal-tab ${activeTab.id === tab.id ? "active" : ""}" data-action="set-terminal-tab" data-tab="${esc(tab.id)}">${ic("terminal", 11)}<span>${esc(tab.label)}</span></button>`
              )
              .join("")}
          </div>
          <button class="icon-btn xs" style="color:rgba(255,255,255,0.72)" data-action="add-terminal-tab" title="New shell">${ic("plus", 13)}</button>
          <button class="icon-btn xs" style="color:rgba(255,255,255,0.72)" data-action="clear-terminal-tab" title="Clear">${ic("eraser", 12)}</button>
          <button class="icon-btn xs" style="color:rgba(255,255,255,0.72)" data-action="toggle-terminal-max" title="Maximize">${ic(state.terminalMaximized ? "minimize2" : "maximize2", 12)}</button>
          <button class="icon-btn xs" style="color:rgba(255,255,255,0.72)" data-action="toggle-terminal" title="Close">${ic("x", 13)}</button>
        </div>
        <div class="terminal-body" data-scroll-key="terminal-body">${activeTab.html}</div>
      </section>
    `
  }

  /* ---------- StatusBar (24px Tauri quiet-line footer) ---------- */
  function renderStatusBar(state, t, activeSession) {
    const ic = window.ICONS
    const displayBranch =
      state.scenario === "welcome"
        ? "feat/chat-stream-v2"
        : activeSession?.branch || "feat/chat-stream-v2"
    if (state.shell === "web") {
      return `
        <div class="web-status-pill" data-testid="web-status-pill">
          <span class="status-dot success"></span>
          <span>${esc(t.statusBar.online)}</span>
          <span>·</span>
          <span class="font-mono">${esc(displayBranch)}</span>
        </div>
      `
    }
    return `
      <footer class="status-bar ${state.statusBarCollapsed ? "collapsed" : ""}" data-testid="status-bar">
        <button class="status-seg" data-action="toast" data-msg="${esc(t.statusBar.online)}"><span class="status-dot success"></span><span>${esc(t.statusBar.online)}</span></button>
        <button class="status-seg font-mono tabular-nums" data-action="toast" data-msg="Network telemetry">${ic("arrowDownUp", 11)}<span>↑12 ↓48 KB/s · 24ms</span></button>
        <button class="status-seg font-mono" data-action="open-workbench-panel" data-panel="changes">${ic("gitBranch", 11)}<span>${esc(displayBranch)}</span></button>
        <button class="status-seg" data-action="toast" data-msg="${esc(t.statusBar.synced)}">${ic("refreshCw", 10)}<span>${esc(t.statusBar.synced)}</span></button>

        <div class="status-spacer"></div>

        <button class="status-seg" data-action="toast" data-msg="${esc(t.statusBar.notifications)}">${ic("bell", 11)}<span class="tabular-nums">3</span></button>
        <button class="status-seg" style="color:var(--warning-ink)" data-action="set-scenario" data-scenario="streaming">${ic("alertTriangle", 11)}<span class="tabular-nums">1</span></button>
        <button class="status-seg" data-action="toast" data-msg="${esc(t.statusBar.jobs)}">${ic("listChecks", 11)}<span>${esc(t.statusBar.jobs)}</span></button>
        <button class="status-seg" data-action="open-workbench-panel" data-panel="runContext">${ic("bot", 11)}<span>${esc(t.statusBar.threads)}</span></button>
        <button class="status-seg font-mono tabular-nums" data-action="open-workbench-panel" data-panel="usage">${ic("activity", 11)}<span>${esc(t.statusBar.todayUsage)}</span></button>
        <button class="status-seg font-mono tabular-nums" data-action="open-workbench-panel" data-panel="usage"><span>${esc(t.statusBar.quota)}</span></button>
      </footer>
    `
  }

  /* ---------- Mobile Compact Shell (390x844 AppShellMobile) ---------- */
  function renderMobileShell(state, t, activeSession) {
    const ic = window.ICONS
    const moreOpen = state.openPopover === "mobile-more"
    const hasNeedsYou = Boolean(activeSession?.summary?.needsYou > 0)
    return `
      <div class="mobile-stage">
        <div class="mobile-phone-frame" data-testid="mobile-shell">
          <header class="mobile-topbar">
            <button class="icon-btn lg" data-action="toggle-mobile-drawer" aria-label="Menu">${ic("menu", 18)}</button>
            <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px">
              <span class="truncate" style="font-size:13.5px;font-weight:600">${esc(titleOf(activeSession, state.lang))}</span>
              <span class="truncate" style="font-size:10.5px;color:var(--muted-foreground);display:inline-flex;align-items:center;gap:4px">
                ${ic("layers", 10)} <span>${esc(state.activeWorkspace)} · ${esc(activeSession?.branch || "dev")}</span>
              </span>
            </div>
            <button class="icon-btn" data-action="open-modal" data-modal="command-palette" title="Search">${ic("search", 16)}</button>
            <button class="icon-btn" data-action="new-chat" title="${esc(t.sidebar.newChat)}">${ic("squarePen", 16)}</button>
            <div style="position:relative">
              <button class="icon-btn" data-action="toggle-popover" data-popover="mobile-more" title="More">
                ${ic("moreVertical", 16)}
                ${hasNeedsYou ? '<span class="dot-warning"></span>' : ""}
              </button>
              ${
                moreOpen
                  ? `<div class="popover-panel" style="top:34px;right:0;width:196px" data-stop-prop="1">
                      <div class="menu-list">
                        <button class="menu-item" data-action="toggle-mobile-sheet" data-sheet="summary">${ic("listTodo", 14)}<span>${esc(t.titleBar.sessionSummary)}</span></button>
                        <button class="menu-item" data-action="toggle-mobile-sheet" data-sheet="workbench">${ic("panelRightOpen", 14)}<span>${esc(t.workbench.title)}</span></button>
                        <button class="menu-item" data-action="toggle-in-chat-search">${ic("search", 14)}<span>${esc(t.transcript.searchPlaceholder)}</span></button>
                        <button class="menu-item" data-action="open-modal" data-modal="session-settings">${ic("settings2", 14)}<span>${esc(t.dialogs.settingsTitle)}</span></button>
                        <button class="menu-item" data-action="open-modal" data-modal="export">${ic("share2", 14)}<span>${esc(t.titleBar.shareExport)}</span></button>
                      </div>
                    </div>`
                  : ""
              }
            </div>
          </header>

          ${window.RENDER_CHAT.renderChatPane(state, t, activeSession, { isMobile: true, showInlineHeader: false, paneKey: "primary" })}

          ${
            state.mobileDrawerOpen
              ? `<div class="mobile-drawer-overlay" data-action="toggle-mobile-drawer">
                  <div class="mobile-drawer-panel" data-stop-prop="1">
                    ${renderGuildRail({ ...state, guildRailCollapsed: false }, t)}
                    ${renderChannelList({ ...state, sidebarCollapsed: false }, t, true)}
                  </div>
                </div>`
              : ""
          }

          ${
            state.mobileSheet
              ? `<div class="mobile-sheet-overlay" data-action="close-mobile-sheet">
                  <div class="mobile-sheet-card" data-stop-prop="1">
                    <div class="modal-header" style="padding:10px 14px">
                      <strong style="font-size:13.5px">${esc(state.mobileSheet === "summary" ? t.titleBar.sessionSummary : t.workbench.title)}</strong>
                      <button class="icon-btn sm" data-action="close-mobile-sheet">${ic("x", 15)}</button>
                    </div>
                    <div style="flex:1;overflow-y:auto;padding:12px">
                      ${
                        state.mobileSheet === "summary"
                          ? window.RENDER_CHAT.renderSessionSummaryCard(
                              state,
                              t,
                              activeSession,
                              true
                            )
                          : window.RENDER_WORKBENCH.renderWorkbenchPanelBody(
                              state,
                              t,
                              activeSession
                            )
                      }
                    </div>
                  </div>
                </div>`
              : ""
          }
        </div>
      </div>
    `
  }

  return {
    renderProtoBar,
    renderTitleBar,
    renderGuildRail,
    renderChannelList,
    renderPortalPopover,
    renderTerminalDock,
    renderStatusBar,
    renderMobileShell,
    titleOf,
  }
})()
