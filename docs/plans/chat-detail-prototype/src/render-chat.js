/* ============================================================================
 * Render Module 2: ChatHeader, SessionSummaryCard, MessageList, Parts,
 *                  Composer, Popovers & Welcome EmptyChatState
 * ============================================================================ */

window.RENDER_CHAT = (function () {
  const esc = (s) => window.escapeHtml(s)

  function stripHtml(html) {
    return String(html || "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  }

  function getMatchedMessageIds(session, query) {
    const q = (query || "").trim().toLowerCase()
    if (!q || !session) return []
    return (session.messages || [])
      .filter((m) => {
        if (m.type) return false
        const txt =
          m.role === "user"
            ? (m.variantsZh || []).join(" ") + " " + (m.variantsEn || []).join(" ")
            : stripHtml(m.markdownZh) + " " + stripHtml(m.markdownEn)
        return txt.toLowerCase().includes(q)
      })
      .map((m) => m.id)
  }

  /* ---------- ChatHeader Identity & Provenance Chips ---------- */
  function renderChatHeaderIdentity(state, t, session) {
    const ic = window.ICONS
    if (!session) return ""
    const title = state.lang === "zh" ? session.titleZh : session.titleEn
    const p = session.provenance || {}
    return `
      <div class="chat-header-identity">
        ${
          session.character
            ? `<span class="avatar-badge md ${session.kind === "team" ? "" : "circle"}" style="background:${session.character.color}" title="${esc(session.character.name + " · " + session.character.desc)}">${esc(session.character.glyph)}</span>`
            : ""
        }
        <span class="chat-header-title truncate" title="${esc(title)}">${esc(title)}</span>
        ${
          p.parentTitleZh
            ? `<button class="provenance-chip" data-action="toast" data-msg="${esc(t.header.branchedFrom + " " + (state.lang === "zh" ? p.parentTitleZh : p.parentTitleEn))}">${ic("gitBranch", 11)}<span>${esc(t.header.branchedFrom)} ${esc(state.lang === "zh" ? p.parentTitleZh : p.parentTitleEn)}</span></button>`
            : ""
        }
        ${
          p.childCount
            ? `<button class="provenance-chip" data-action="open-modal" data-modal="branch">${ic("gitBranch", 11)}<span>${esc(t.header.childBranches.replace("{n}", String(p.childCount)))}</span></button>`
            : ""
        }
        ${
          p.backlinkCount
            ? `<button class="provenance-chip" data-action="open-workbench-panel" data-panel="sources">${ic("link", 11)}<span>${esc(t.header.backlinks.replace("{n}", String(p.backlinkCount)))}</span></button>`
            : ""
        }
        ${p.imported ? `<span class="provenance-chip">${ic("externalLink", 11)}<span>${esc(t.header.imported)}</span></span>` : ""}
        ${p.scheduled ? `<span class="provenance-chip">${ic("calendarClock", 11)}<span>${esc(t.header.scheduled)}</span></span>` : ""}
      </div>
    `
  }

  function renderInlineChatHeader(state, t, session, opts = {}) {
    const ic = window.ICONS
    const summaryHasAlert = session?.summary?.needsYou > 0
    return `
      <header class="chat-header-inline" data-testid="chat-header">
        ${
          !opts.isSecondarySplit
            ? `<button class="icon-btn" data-action="toggle-sidebar" title="${esc(t.titleBar.togglePrimary)}">
                ${ic(state.sidebarCollapsed ? "panelLeftOpen" : "panelLeftClose", 15)}
              </button>`
            : ""
        }
        ${renderChatHeaderIdentity(state, t, session)}
        <button class="icon-btn" data-action="toggle-in-chat-search" title="${esc(t.transcript.searchPlaceholder)} (⌘F)">${ic("search", 14)}</button>
        <button class="icon-btn" data-action="open-modal" data-modal="export" title="${esc(t.titleBar.shareExport)}">${ic("share2", 14)}</button>
        ${
          opts.isSecondarySplit
            ? `<button class="icon-btn active" data-action="exit-split" title="${esc(t.titleBar.exitSplit)}">${ic("x", 15)}</button>`
            : `<button class="icon-btn ${state.splitSessionId ? "active" : ""}" data-action="toggle-split" title="${esc(state.splitSessionId ? t.titleBar.exitSplit : t.titleBar.splitView)}">${ic("columns2", 14)}</button>
               <button class="icon-btn ${state.summaryOpen ? "active" : ""}" data-action="toggle-summary" title="${esc(t.titleBar.sessionSummary)}">
                 ${ic("listTodo", 15)}
                 ${summaryHasAlert ? '<span class="dot-warning"></span>' : ""}
               </button>
               <button class="icon-btn ${state.workbenchOpen ? "active" : ""}" data-action="toggle-workbench" title="${esc(t.titleBar.toggleSecondary)}">
                 ${ic(state.workbenchOpen ? "panelRightClose" : "panelRightOpen", 15)}
                 ${!state.workbenchOpen && state.unreadArtifact ? '<span class="dot-unread"></span>' : ""}
               </button>`
        }
      </header>
    `
  }

  /* ---------- SessionSummaryCard (floating gutter when wide, popover when narrow) ---------- */
  function renderSessionSummaryCard(state, t, session, inline = false) {
    if (!session || !session.summary) return ""
    const ic = window.ICONS
    const sum = session.summary
    const segs = Array.from({ length: sum.progressTotal }, (_, i) => {
      if (i < sum.progressDone) return '<span class="summary-progress-seg done"></span>'
      if (i === sum.progressDone && session.runStatus !== "idle")
        return '<span class="summary-progress-seg active"></span>'
      return '<span class="summary-progress-seg"></span>'
    }).join("")

    const cardHtml = `
      <section class="summary-card" data-testid="session-summary-card" data-stop-prop="1">
        <div class="summary-card-header">
          ${ic("folder", 13)}
          <span class="truncate" style="font-weight:500;color:var(--foreground)">${esc(state.activeWorkspace)}</span>
          <span class="summary-branch-pill truncate">${ic("gitBranch", 10)}<span class="truncate">${esc(session.branch)}</span></span>
          <button class="icon-btn xs" style="margin-left:auto" data-action="open-modal" data-modal="session-settings" title="${esc(t.summary.sessionSettings)}">${ic("settings2", 13)}</button>
          ${!inline ? `<button class="icon-btn xs" data-action="toggle-summary" title="${esc(t.summary.hideFloat)}">${ic("x", 13)}</button>` : ""}
        </div>

        <button class="summary-row" style="flex-direction:column;align-items:stretch;gap:3px" data-action="open-workbench-panel" data-panel="runContext">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="status-dot ${session.runStatus === "approval" ? "approval" : session.runStatus === "running" ? "running" : "success"}"></span>
            <span class="truncate" style="flex:1;font-weight:500">${esc(state.lang === "zh" ? sum.progressLabelZh : sum.progressLabelEn)}</span>
            <span class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground)">${sum.progressDone}/${sum.progressTotal}</span>
          </div>
          <div class="summary-progress-bar">${segs}</div>
        </button>

        ${
          sum.needsYou > 0
            ? `<button class="summary-row warning" data-action="scroll-to-composer">
                <span style="color:var(--warning-ink)">${ic("hand", 14)}</span>
                <span style="flex:1;font-weight:500">${esc(t.summary.needsYou)}</span>
                <span class="count-pill warning">${sum.needsYou}</span>
              </button>`
            : ""
        }

        <button class="summary-row" data-action="open-workbench-panel" data-panel="changes">
          <span style="color:var(--muted-foreground)">${ic("fileDiff", 14)}</span>
          <span style="flex:1">${esc(t.summary.changes)}</span>
          <span class="font-mono tabular-nums" style="font-size:11px;display:inline-flex;gap:5px">
            <span style="color:var(--muted-foreground)">${sum.changesFiles}f</span>
            <span style="color:var(--success-ink)">+${sum.changesAdd}</span>
            <span style="color:var(--destructive)">−${sum.changesDel}</span>
          </span>
        </button>

        <button class="summary-row" data-action="open-workbench-panel" data-panel="artifacts">
          <span style="color:var(--muted-foreground)">${ic("box", 14)}</span>
          <span style="flex:1">${esc(t.summary.artifacts)}</span>
          <span class="summary-art-stack">
            <span class="summary-art-chip">${ic("fileCode", 11)}</span>
            ${sum.artifactsCount > 1 ? `<span class="summary-art-chip">${ic("fileText", 11)}</span>` : ""}
          </span>
          <span class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground)">${sum.artifactsCount}</span>
        </button>

        <div class="summary-sources-group">
          <button class="summary-row" data-action="open-workbench-panel" data-panel="sources">
            <span style="color:var(--muted-foreground)">${ic("fileSearch", 14)}</span>
            <span style="flex:1">${esc(t.summary.sources)}</span>
            <span class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground)">${sum.sourcesCount}</span>
          </button>
          <button class="summary-row" data-action="open-modal" data-modal="export">
            <span style="color:var(--muted-foreground)">${ic(sum.shared ? "users" : "lock", 14)}</span>
            <span style="flex:1">${esc(t.summary.sharing)}</span>
            <span style="font-size:11px;color:var(--muted-foreground)">${esc(sum.shared ? t.summary.sharedTeam : t.summary.private)}</span>
          </button>
        </div>
      </section>
    `

    if (inline) return cardHtml
    return `<div class="summary-stage-host" data-testid="session-summary-stage-host">${cardHtml}</div>`
  }

  /* ---------- Interactive Artifact Mini-Preview ---------- */
  function renderArtifactInlinePreview(state, artifact, enlarged) {
    if (state.artifactViewMode === "source") {
      return `
        <pre style="margin:0;font-size:11.5px;line-height:1.55"><code><span class="tok-kw">export function</span> <span class="tok-fn">VirtualizerPerfBenchmark</span>() {
  <span class="tok-kw">const</span> metrics = [
    { label: <span class="tok-str">"Streaming FPS"</span>, before: <span class="tok-num">32</span>, after: <span class="tok-num">60</span>, unit: <span class="tok-str">"fps"</span> },
    { label: <span class="tok-str">"Layout ms/s"</span>, before: <span class="tok-num">412</span>, after: <span class="tok-num">28</span>, unit: <span class="tok-str">"ms"</span> },
    { label: <span class="tok-str">"Active DOM"</span>, before: <span class="tok-num">4820</span>, after: <span class="tok-num">610</span>, unit: <span class="tok-str">"nodes"</span> },
  ]
  <span class="tok-kw">return</span> &lt;<span class="tok-type">PerfComparisonBars</span> data={metrics} /&gt;
}</code></pre>
      `
    }
    const bars = [
      {
        label: state.lang === "zh" ? "流式滚动帧率 (FPS)" : "Streaming Scroll FPS",
        before: 32,
        after: 60,
        max: 60,
        unit: "fps",
      },
      {
        label: state.lang === "zh" ? "主线程 Layout 耗时 (ms/s)" : "Layout Time (ms/s)",
        before: 412,
        after: 28,
        max: 450,
        unit: "ms",
      },
      {
        label: state.lang === "zh" ? "活跃 DOM 节点" : "Active DOM Nodes",
        before: 4820,
        after: 610,
        max: 5000,
        unit: "",
      },
    ]
    return `
      <div style="display:flex;flex-direction:column;gap:${enlarged ? 14 : 10}px">
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:11.5px;color:var(--muted-foreground)">
          <span>${state.lang === "zh" ? "实时渲染预览 · 200 条消息压力测试" : "Live Preview · 200-Message Stress Benchmark"}</span>
          <span style="display:inline-flex;gap:10px">
            <span><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:var(--muted-foreground);opacity:0.45;margin-right:4px"></span>Before</span>
            <span><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:var(--success);margin-right:4px"></span>After</span>
          </span>
        </div>
        ${bars
          .map(
            (b) => `
          <div style="display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;justify-content:space-between;font-size:12px">
              <span style="font-weight:500">${esc(b.label)}</span>
              <span class="font-mono tabular-nums" style="font-size:11.5px;color:var(--muted-foreground)">${b.before}${b.unit} → <strong style="color:var(--success-ink)">${b.after}${b.unit}</strong></span>
            </div>
            <div style="display:flex;flex-direction:column;gap:3px">
              <div style="height:6px;border-radius:999px;background:var(--muted);overflow:hidden">
                <div style="height:100%;width:${Math.round((b.before / b.max) * 100)}%;background:color-mix(in oklab, var(--muted-foreground) 45%, transparent);border-radius:999px"></div>
              </div>
              <div style="height:6px;border-radius:999px;background:var(--muted);overflow:hidden">
                <div style="height:100%;width:${Math.max(4, Math.round((b.after / b.max) * 100))}%;background:var(--success);border-radius:999px"></div>
              </div>
            </div>
          </div>`
          )
          .join("")}
      </div>
    `
  }

  /* ---------- Message Parts inside TurnProcessFold (Valid HTML5, no nested buttons) ---------- */
  function renderToolRow(state, t, tool) {
    const ic = window.ICONS
    const isOpen = Boolean(state.expandedIds[tool.id])
    const isTerminal = tool.kind === "terminal"

    let bodyHtml = ""
    if (isOpen) {
      if (tool.diff) {
        bodyHtml = `
          <div class="tool-row-block">
            <div class="tool-row-block-header">
              <span>diff · ${esc(tool.pathDir + tool.pathFile)}</span>
              <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc(tool.diff.map((d) => d.s).join("\n"))}" title="${esc(t.transcript.copy)}">${ic("copy", 11)}</button>
            </div>
            <div class="tool-row-block-body">${tool.diff
              .map((line) =>
                line.t === "add"
                  ? `<span class="diff-line-add">${esc(line.s)}</span>`
                  : line.t === "del"
                    ? `<span class="diff-line-del">${esc(line.s)}</span>`
                    : `<span>${esc(line.s)}</span>`
              )
              .join("\n")}</div>
          </div>
        `
      } else {
        bodyHtml = `
          <div class="tool-row-block ${isTerminal ? "terminal" : ""}">
            <div class="tool-row-block-header">
              <span>${isTerminal ? "stdout" : "output"}</span>
              <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc(tool.output || "")}" title="${esc(t.transcript.copy)}">${ic("copy", 11)}</button>
            </div>
            <div class="tool-row-block-body">${esc(tool.output || "")}${tool.streaming ? ' <span class="anim-blink" style="display:inline-block;width:6px;height:12px;background:#e2e8f0;vertical-align:-2px"></span>' : ""}</div>
          </div>
        `
      }
    }

    return `
      <div class="tool-row-wrap">
        <div class="tool-row-shell">
          <button type="button" class="tool-row" data-action="toggle-expand" data-id="${tool.id}">
            <span class="status-dot ${tool.status || "success"}"></span>
            ${
              isTerminal
                ? `<span class="font-mono" style="font-size:11.5px;color:var(--muted-foreground)">$</span>
                   <span class="tool-target truncate ${tool.streaming ? "shimmer-label" : ""}">${esc(tool.command)}</span>`
                : `<span class="tool-verb ${tool.verb}">${esc(tool.verb)}</span>
                   ${ic("fileCode", 13)}
                   <span class="tool-target truncate"><span class="tool-target-dir">${esc(tool.pathDir)}</span>${esc(tool.pathFile)}</span>`
            }
            ${
              tool.semantic
                ? `<span class="badge badge-secondary" style="height:17px;font-size:9.5px">${esc(t.transcript[tool.semantic])}</span>`
                : ""
            }
            <span class="tool-meta truncate tabular-nums">
              ${
                tool.metaAdd != null
                  ? `<span class="diff-add">+${tool.metaAdd}</span> <span class="diff-del">−${tool.metaDel}</span>`
                  : esc(tool.meta || "")
              }
            </span>
            ${ic("chevronRight", 13, `tool-chevron ${isOpen ? "open" : ""}`)}
          </button>
          <div class="tool-hover-actions" data-stop-prop="1">
            <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc(isTerminal ? tool.command : tool.pathDir + tool.pathFile)}" title="${esc(t.transcript.copy)}">${ic("copy", 11)}</button>
            ${
              isTerminal
                ? `<button type="button" class="icon-btn xs" data-action="open-terminal-from-tool" title="Run in terminal dock">${ic("terminalSquare", 11)}</button>`
                : `<button type="button" class="icon-btn xs" data-action="open-workbench-panel" data-panel="${tool.verb === "edit" ? "changes" : "workspace"}" title="${esc(t.transcript.openInWorkbench)}">${ic("externalLink", 11)}</button>`
            }
          </div>
        </div>
        ${bodyHtml}
      </div>
    `
  }

  function renderTurnProcessFold(state, t, session, msg) {
    const pf = msg.processFold
    if (!pf) return ""
    const ic = window.ICONS
    const foldKey = `fold-${msg.id}`
    const isFoldOpen =
      state.expandedIds[foldKey] !== undefined
        ? state.expandedIds[foldKey]
        : Boolean(pf.defaultOpen)
    const reasonKey = `reason-${msg.id}`
    const isReasonOpen = Boolean(state.expandedIds[reasonKey])
    const groupKey = `group-${msg.id}`
    const isGroupOpen =
      state.expandedIds[groupKey] !== undefined ? state.expandedIds[groupKey] : true
    const saKey = pf.subagent ? `sa-${pf.subagent.id}` : ""
    const isSaOpen = Boolean(state.expandedIds[saKey])

    const allToolsOpen =
      pf.tools &&
      pf.tools.length > 0 &&
      pf.tools.every((tool) => Boolean(state.expandedIds[tool.id]))

    const workedLabel = t.transcript.workedFor
      .replace("{duration}", pf.duration)
      .replace("{tools}", String(pf.toolCount))

    return `
      <div class="turn-process-fold" data-testid="turn-process-fold">
        <button type="button" class="turn-process-trigger" data-action="toggle-expand" data-id="${foldKey}">
          ${msg.streaming ? ic("loader2", 13, "anim-spin") : ""}
          <span>${esc(workedLabel)}</span>
          ${ic("chevronRight", 13, `tool-chevron ${isFoldOpen ? "open" : ""}`)}
        </button>

        ${
          isFoldOpen
            ? `<div class="turn-process-body">
                ${
                  pf.reasoning
                    ? `<div class="tool-row-wrap">
                        <button type="button" class="tool-row" data-action="toggle-expand" data-id="${reasonKey}">
                          <span style="color:var(--muted-foreground)">${ic("brain", 14)}</span>
                          <span class="font-mono ${pf.reasoning.streaming ? "shimmer-label" : ""}" style="font-size:12px;flex:1">${esc(pf.reasoning.streaming ? t.transcript.thinkingLive : t.transcript.thoughtFor.replace("{duration}", pf.reasoning.duration))}</span>
                          ${ic("chevronRight", 13, `tool-chevron ${isReasonOpen ? "open" : ""}`)}
                        </button>
                        ${
                          isReasonOpen
                            ? `<div class="reasoning-body typeset-chat">${window.renderSimpleMarkdown(state.lang === "zh" ? pf.reasoning.textZh : pf.reasoning.textEn)}</div>`
                            : ""
                        }
                      </div>`
                    : ""
                }

                ${
                  pf.tools && pf.tools.length
                    ? `<div class="tool-row-wrap">
                        <div style="display:flex;align-items:center">
                          <button type="button" class="tool-row" style="flex:1" data-action="toggle-expand" data-id="${groupKey}">
                            <span class="status-dot ${pf.tools.some((x) => x.status === "approval") ? "approval" : "success"}"></span>
                            <span style="font-size:12px;color:var(--muted-foreground);flex:1">
                              <strong style="color:var(--foreground);font-weight:500">${esc(t.transcript.toolGroupSummary.replace("{n}", String(pf.tools.length)))}</strong>
                            </span>
                            ${ic("chevronRight", 13, `tool-chevron ${isGroupOpen ? "open" : ""}`)}
                          </button>
                          <button type="button" class="btn xs btn-ghost" data-action="toggle-all-tools" data-pane-session="${session.id}" data-msg-id="${msg.id}">${esc(allToolsOpen ? t.transcript.collapseAll : t.transcript.expandAll)}</button>
                        </div>
                        ${
                          isGroupOpen
                            ? `<div class="tool-group-children">${pf.tools.map((tool) => renderToolRow(state, t, tool)).join("")}</div>`
                            : ""
                        }
                      </div>`
                    : ""
                }

                ${
                  pf.subagent
                    ? `<div class="tool-row-wrap">
                        <button type="button" class="tool-row" data-action="toggle-expand" data-id="${saKey}">
                          <span class="status-dot success"></span>
                          ${ic("bot", 13)}
                          <span style="font-size:12px;font-weight:500">${esc(pf.subagent.name)}</span>
                          <span class="truncate" style="font-size:11.5px;color:var(--muted-foreground);flex:1">${esc(state.lang === "zh" ? pf.subagent.logPreviewZh : pf.subagent.logPreviewEn)}</span>
                          <span class="badge badge-secondary" style="height:17px;font-size:9.5px">d${pf.subagent.depth}</span>
                          <span class="badge badge-outline font-mono" style="height:17px;font-size:9.5px">${esc(pf.subagent.tokens)}</span>
                          <span class="tool-meta tabular-nums">${pf.subagent.toolsCount} tools · ${esc(pf.subagent.duration)}</span>
                          ${ic("chevronRight", 13, `tool-chevron ${isSaOpen ? "open" : ""}`)}
                        </button>
                        ${
                          isSaOpen
                            ? `<div class="subagent-body">
                                <div class="subagent-summary">${esc(state.lang === "zh" ? pf.subagent.summaryZh : pf.subagent.summaryEn)}</div>
                                <div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--muted-foreground)">
                                  <span class="font-mono">subagent:scout · ${pf.subagent.toolsCount} calls · ${esc(pf.subagent.tokens)} tok</span>
                                  <button type="button" class="btn xs btn-ghost" data-action="open-workbench-panel" data-panel="runContext">${ic("externalLink", 11)}<span>${esc(t.transcript.openTranscript)}</span></button>
                                </div>
                              </div>`
                            : ""
                        }
                      </div>`
                    : ""
                }

                ${
                  pf.verdict
                    ? `<div class="tool-row" style="cursor:default">
                        <span style="color:var(--success-ink)">${ic("shieldCheck", 14)}</span>
                        <span class="badge badge-success">${ic("circleCheck", 11)}<span>${esc(t.transcript.verdictPassed)}</span></span>
                        <span class="truncate" style="font-size:11.5px;color:var(--muted-foreground);flex:1">${esc(state.lang === "zh" ? pf.verdict.summaryZh : pf.verdict.summaryEn)}</span>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
      </div>
    `
  }

  /* ---------- Single Message Renderer ---------- */
  function renderMessage(state, t, session, msg, searchHitKind, paneKey) {
    const ic = window.ICONS
    if (msg.type === "unread-divider") {
      return `<div class="unread-divider" role="separator"><span>${esc(t.transcript.unreadDivider)}</span></div>`
    }
    if (msg.type === "compact-boundary") {
      const undone = Boolean(state.undoneCompactIds[msg.id])
      return `
        <div class="compact-boundary" role="separator" data-testid="compact-boundary">
          <span class="compact-boundary-line"></span>
          ${ic("scissors", 12)}
          <span>${esc(undone ? (state.lang === "zh" ? "已恢复压缩前上下文" : "Compaction undone") : t.transcript.compactBoundary)}</span>
          <span class="font-mono tabular-nums" style="opacity:0.8">${esc(undone ? msg.beforeTokens : `${msg.beforeTokens} → ${msg.afterTokens}`)}</span>
          <span style="opacity:0.65">· ${esc(msg.checkpoint)}</span>
          ${
            !undone
              ? `<button type="button" class="btn xs btn-ghost" data-action="undo-compact" data-id="${msg.id}">${ic("undo2", 11)}<span>${esc(t.transcript.compactUndo)}</span></button>`
              : ""
          }
          <span class="compact-boundary-line"></span>
        </div>
      `
    }

    const isUser = msg.role === "user"
    const isChecked = state.selectedMsgIds.includes(msg.id)
    const isEditing = state.editingMsgId === msg.id && state.editingSessionId === session.id
    const metaPop = `${paneKey}:meta-${msg.id}`
    const reactPop = `${paneKey}:react-${msg.id}`
    const morePop = `${paneKey}:msg-more-${msg.id}`
    const metaOpen = state.openPopover === metaPop
    const reactOpen = state.openPopover === reactPop
    const moreOpen = state.openPopover === morePop
    const showHeader = session.kind === "team" || Boolean(msg.speaker) || Boolean(msg.streaming)

    const activeVariantIdx = msg.branchIndex ?? 0
    const userText = isUser
      ? (state.lang === "zh" ? msg.variantsZh : msg.variantsEn)[activeVariantIdx] || ""
      : ""
    const copyPayload = isUser
      ? userText
      : stripHtml(state.lang === "zh" ? msg.markdownZh : msg.markdownEn)

    const artCollapsed = Boolean(state.expandedIds[`art-collapse-${msg.id}`])
    const artEnlarged = Boolean(state.expandedIds[`art-enlarge-${msg.id}`])
    const sourcesOpen = Boolean(state.expandedIds[`sources-${msg.id}`])

    const hitClass =
      searchHitKind === "active"
        ? "search-hit-active"
        : searchHitKind === "match"
          ? "search-hit"
          : ""

    return `
      <article class="msg-row ${hitClass} ${state.msgMultiSelect ? "multi-mode" : ""} ${isChecked ? "multi-checked" : ""}" data-msg-id="${msg.id}" id="turn-${paneKey}-${msg.id}">
        ${
          state.msgMultiSelect
            ? `<input type="checkbox" class="msg-select-box" ${isChecked ? "checked" : ""} data-action="toggle-msg-select" data-msg-id="${msg.id}" />`
            : ""
        }

        <div class="msg-shell ${isUser ? "is-user" : "is-assistant"}">
          ${
            showHeader
              ? `<div class="msg-header">
                  ${
                    msg.speakerGlyph
                      ? `<span class="avatar-badge sm circle" style="background:${msg.speakerColor || "#2563eb"}">${esc(msg.speakerGlyph)}</span>`
                      : ic(isUser ? "userRound" : "bot", 13)
                  }
                  <span class="msg-speaker">${esc(msg.speaker || (isUser ? (state.lang === "zh" ? "你" : "You") : session.character?.name || "Cognia"))}</span>
                  ${msg.routedTag ? `<span class="badge badge-info font-mono">${esc(msg.routedTag)}</span>` : ""}
                  ${msg.model && !isUser ? `<span class="badge badge-secondary font-mono">${esc(msg.model)}</span>` : ""}
                  <time class="tabular-nums">${esc(msg.time)}</time>
                  ${msg.streaming ? `<span style="color:var(--info-ink);display:inline-flex;align-items:center;gap:4px">${ic("loader2", 12, "anim-spin")}<span>Streaming</span></span>` : ""}
                </div>`
              : ""
          }

          ${
            isUser
              ? isEditing
                ? `<div class="msg-edit-box">
                    <textarea data-input="edit-msg-draft">${esc(state.editingMsgDraft)}</textarea>
                    <div style="display:flex;justify-content:flex-end;gap:6px">
                      <button type="button" class="btn sm btn-ghost" data-action="cancel-edit-msg">${esc(t.dialogs.cancel)}</button>
                      <button type="button" class="btn sm btn-primary" data-action="save-edit-msg" data-pane-session="${session.id}" data-msg-id="${msg.id}">${esc(t.composer.send)}</button>
                    </div>
                  </div>`
                : `<div class="user-bubble">
                    ${
                      msg.replyToZh
                        ? `<div class="reply-quote-box">${ic("reply", 12)}<span class="truncate">${esc(state.lang === "zh" ? msg.replyToZh : msg.replyToEn)}</span></div>`
                        : ""
                    }
                    ${
                      msg.attachments && msg.attachments.length
                        ? `<div class="user-attachments">
                            ${msg.attachments
                              .map(
                                (a) =>
                                  `<span class="attach-pill">${ic(a.type === "image" ? "image" : "fileCode", 13)}<span>${esc(a.name)}</span><span style="font-size:10px;color:var(--muted-foreground)">${esc(a.size)}</span></span>`
                              )
                              .join("")}
                          </div>`
                        : ""
                    }
                    ${
                      msg.mentions && msg.mentions.length
                        ? `<div style="margin-bottom:5px;display:flex;flex-wrap:wrap;gap:4px">${msg.mentions.map((m) => `<span class="mention-pill-inline">${esc(m)}</span>`).join("")}</div>`
                        : ""
                    }
                    <div>${esc(userText)}</div>
                  </div>`
              : `<div class="assistant-body">
                  ${renderTurnProcessFold(state, t, session, msg)}
                  <div class="typeset-chat">${state.lang === "zh" ? msg.markdownZh : msg.markdownEn}</div>

                  ${
                    msg.artifact
                      ? `<div class="artifact-card" data-testid="artifact-part">
                          <div class="artifact-card-header">
                            <div class="artifact-type-icon">${ic("fileCode", 16)}</div>
                            <div class="artifact-card-info">
                              <div class="artifact-card-title truncate">${esc(msg.artifact.title)}</div>
                              <div class="artifact-card-meta font-mono">
                                <span>${esc(msg.artifact.type)}</span>
                                <span>·</span>
                                <span>${esc(msg.artifact.lang)}</span>
                                <span>·</span>
                                <span>${msg.artifact.lines} lines</span>
                                <span>·</span>
                                <span>v${msg.artifact.version}</span>
                              </div>
                            </div>
                            <div style="display:inline-flex;align-items:center;gap:2px">
                              <button type="button" class="icon-btn sm" data-action="toggle-artifact-view" title="${esc(state.artifactViewMode === "source" ? t.transcript.viewPreview : t.transcript.viewSource)}">${ic(state.artifactViewMode === "source" ? "eye" : "codeXml", 14)}</button>
                              <button type="button" class="icon-btn sm" data-action="copy-text" data-text="${esc(window.CHAT_DATA.ARTIFACT_SOURCE)}" title="${esc(t.transcript.copy)}">${ic("copy", 14)}</button>
                              <button type="button" class="icon-btn sm" data-action="toast" data-msg="${esc(t.transcript.download + ": " + msg.artifact.title)}" title="${esc(t.transcript.download)}">${ic("download", 14)}</button>
                              <button type="button" class="icon-btn sm" data-action="toggle-expand" data-id="art-enlarge-${msg.id}" title="${esc(artEnlarged ? t.transcript.shrink : t.transcript.enlarge)}">${ic(artEnlarged ? "minimize2" : "maximize2", 14)}</button>
                              <button type="button" class="icon-btn sm" data-action="open-workbench-panel" data-panel="artifacts" title="${esc(t.transcript.openInWorkbench)}">${ic("panelRightOpen", 14)}</button>
                              <button type="button" class="icon-btn sm" data-action="toggle-expand" data-id="art-collapse-${msg.id}">${ic(artCollapsed ? "chevronRight" : "chevronDown", 14)}</button>
                            </div>
                          </div>
                          ${
                            artCollapsed
                              ? ""
                              : `<div class="artifact-card-body ${artEnlarged ? "enlarged" : ""}">${renderArtifactInlinePreview(state, msg.artifact, artEnlarged)}</div>`
                          }
                        </div>`
                      : ""
                  }

                  ${
                    msg.sources && msg.sources.length
                      ? `<div class="sources-block">
                          <button type="button" class="sources-trigger" data-action="toggle-expand" data-id="sources-${msg.id}">
                            ${ic("fileSearch", 13)}
                            <span>${esc(t.transcript.sourcesTitle.replace("{n}", String(msg.sources.length)))}</span>
                            ${ic("chevronRight", 13, `tool-chevron ${sourcesOpen ? "open" : ""}`)}
                          </button>
                          ${
                            sourcesOpen
                              ? `<div class="sources-list">
                                  ${msg.sources
                                    .map(
                                      (src) => `
                                    <div class="source-row">
                                      <span style="color:var(--muted-foreground);margin-top:2px">${ic(src.origin === "Web" ? "externalLink" : src.origin === "Memory" ? "brain" : "fileCode", 13)}</span>
                                      <div class="source-row-body">
                                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                                          <strong style="font-weight:500">${esc(src.title)}</strong>
                                          <span class="badge badge-secondary" style="height:16px;font-size:9.5px">${esc(src.origin)}</span>
                                          <span class="font-mono" style="font-size:10px;color:var(--muted-foreground)">${esc(src.score)}</span>
                                        </div>
                                        <div class="source-snippet">${esc(state.lang === "zh" ? src.snippetZh : src.snippetEn)}</div>
                                      </div>
                                      ${
                                        src.isMemory
                                          ? `<div style="display:inline-flex;gap:2px">
                                              <button type="button" class="icon-btn xs" data-action="toast" data-msg="Memory upvoted">${ic("thumbsUp", 11)}</button>
                                              <button type="button" class="icon-btn xs" data-action="toast" data-msg="Memory archived">${ic("archive", 11)}</button>
                                            </div>`
                                          : ""
                                      }
                                    </div>`
                                    )
                                    .join("")}
                                </div>`
                              : ""
                          }
                        </div>`
                      : ""
                  }
                </div>`
          }

          ${
            !isUser && msg.reactions && msg.reactions.length
              ? `<div class="reactions-row">
                  ${msg.reactions
                    .map(
                      (r) =>
                        `<button type="button" class="reaction-pill ${r.mine ? "mine" : ""}" data-action="toggle-reaction" data-pane-session="${session.id}" data-msg-id="${msg.id}" data-emoji="${esc(r.emoji)}"><span>${r.emoji}</span><span>${r.count}</span></button>`
                    )
                    .join("")}
                </div>`
              : ""
          }

          <div class="msg-actions-line ${metaOpen || reactOpen || moreOpen || msg.bookmarked || msg.branchTotal > 1 ? "always-visible" : ""}">
            ${
              msg.branchTotal > 1
                ? `<span class="branch-nav">
                    <button type="button" class="icon-btn xs" data-action="cycle-branch" data-pane-session="${session.id}" data-msg-id="${msg.id}" data-delta="-1" title="Previous branch">${ic("chevronLeft", 13)}</button>
                    <span class="tabular-nums">${activeVariantIdx + 1} / ${msg.branchTotal}</span>
                    <button type="button" class="icon-btn xs" data-action="cycle-branch" data-pane-session="${session.id}" data-msg-id="${msg.id}" data-delta="1" title="Next branch">${ic("chevronRight", 13)}</button>
                  </span>`
                : ""
            }
            <button type="button" class="icon-btn xs" data-action="copy-text" data-text="${esc(copyPayload)}" title="${esc(t.transcript.actions.copy)}">${ic("copy", 13)}</button>
            ${
              isUser
                ? `<button type="button" class="icon-btn xs" data-action="start-edit-msg" data-pane-session="${session.id}" data-msg-id="${msg.id}" title="${esc(t.transcript.actions.edit)}">${ic("pencil", 13)}</button>`
                : `<button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.regenerate)}" title="${esc(t.transcript.actions.regenerate)}">${ic("refreshCw", 13)}</button>
                   <button type="button" class="icon-btn xs" data-action="set-reply-to" data-pane-session="${session.id}" data-msg-id="${msg.id}" title="${esc(t.transcript.actions.reply)}">${ic("reply", 13)}</button>
                   <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.transcript.actions.readAloud)}" title="${esc(t.transcript.actions.readAloud)}">${ic("volume2", 13)}</button>`
            }
            <button type="button" class="icon-btn xs" data-action="open-modal" data-modal="branch" data-pane-session="${session.id}" data-msg-id="${msg.id}" title="${esc(t.transcript.actions.branch)}">${ic("gitBranch", 13)}</button>
            <button type="button" class="icon-btn xs" style="${msg.bookmarked ? "color:#eab308" : ""}" data-action="toggle-bookmark" data-pane-session="${session.id}" data-msg-id="${msg.id}" title="${esc(t.transcript.actions.bookmark)}">${ic("bookmark", 13)}</button>
            ${
              msg.hasCheckpoint
                ? `<button type="button" class="icon-btn xs" data-action="open-modal" data-modal="checkpoint" data-msg-id="${msg.id}" title="${esc(t.transcript.actions.rewind)}">${ic("history", 13)}</button>`
                : ""
            }

            ${
              !isUser
                ? `<div style="position:relative">
                    <button type="button" class="icon-btn xs" data-action="toggle-popover" data-popover="${reactPop}" title="React">${ic("smilePlus", 13)}</button>
                    ${
                      reactOpen
                        ? `<div class="popover-panel" style="bottom:28px;left:0;display:flex;gap:2px;padding:4px" data-stop-prop="1">
                            ${["👍", "🔥", "🎯", "👀", "❤️"]
                              .map(
                                (e) =>
                                  `<button type="button" class="icon-btn sm" style="font-size:14px" data-action="toggle-reaction" data-pane-session="${session.id}" data-msg-id="${msg.id}" data-emoji="${e}">${e}</button>`
                              )
                              .join("")}
                          </div>`
                        : ""
                    }
                  </div>`
                : ""
            }

            <div style="position:relative">
              <button type="button" class="icon-btn xs" data-action="toggle-popover" data-popover="${morePop}" title="${esc(t.transcript.actions.more)}">${ic("ellipsis", 13)}</button>
              ${
                moreOpen
                  ? `<div class="popover-panel" style="bottom:28px;${isUser ? "right:0" : "left:0"};width:176px" data-stop-prop="1">
                      <div class="menu-list">
                        <button type="button" class="menu-item" data-action="toggle-msg-multiselect" data-msg-id="${msg.id}">${ic("listChecks", 13)}<span>${esc(t.transcript.actions.select)}</span></button>
                        <button type="button" class="menu-item" data-action="toast" data-msg="${esc(t.transcript.actions.saveMemory)}">${ic("brain", 13)}<span>${esc(t.transcript.actions.saveMemory)}</span></button>
                        <button type="button" class="menu-item" data-action="open-modal" data-modal="export">${ic("share2", 13)}<span>${esc(t.titleBar.shareExport)}</span></button>
                      </div>
                    </div>`
                  : ""
              }
            </div>

            ${
              !isUser && msg.duration
                ? `<div style="position:relative;margin-left:auto">
                    <button type="button" class="meta-line-btn tabular-nums" data-action="toggle-popover" data-popover="${metaPop}">
                      <span>${esc(msg.time)} · ${esc(msg.duration)}</span>
                      ${ic("info", 12)}
                    </button>
                    ${
                      metaOpen
                        ? `<div class="popover-panel" style="bottom:28px;right:0;width:270px;padding:12px" data-stop-prop="1">
                            <div style="font-size:12px;font-weight:600;margin-bottom:8px">${esc(t.transcript.metaTitle)}</div>
                            <dl style="margin:0;display:grid;grid-template-columns:86px 1fr;gap:5px 8px;font-size:11.5px">
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaModel)}</dt><dd style="margin:0" class="font-mono">${esc(msg.model)}</dd>
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaProvider)}</dt><dd style="margin:0">${esc(msg.provider)}</dd>
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaDuration)}</dt><dd style="margin:0" class="font-mono">${esc(msg.duration)}</dd>
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaUsage)}</dt><dd style="margin:0" class="font-mono">↑${esc(msg.tokensIn || "0")} ↓${esc(msg.tokensOut || "0")}${msg.tokensCached ? ` (${esc(msg.tokensCached)} cached)` : ""}</dd>
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaCost)}</dt><dd style="margin:0" class="font-mono">${esc(msg.cost || "$0.00")}</dd>
                              <dt style="color:var(--muted-foreground)">${esc(t.transcript.metaFinish)}</dt><dd style="margin:0" class="font-mono">${esc(msg.finish || "stop")}</dd>
                            </dl>
                          </div>`
                        : ""
                    }
                  </div>`
                : ""
            }
          </div>
        </div>
      </article>
    `
  }

  /* ---------- ConversationTimeline Minimap (tracks actual activeTurnId!) ---------- */
  function renderConversationTimeline(state, t, session, paneKey) {
    const ic = window.ICONS
    const turns = (session.messages || []).filter(
      (m) => m.role === "user" || m.role === "assistant"
    )
    if (turns.length === 0) return ""
    const activeTurnId = state.activeTurnId || turns[0].id
    const filteredTurns = state.timelineBookmarksOnly ? turns.filter((m) => m.bookmarked) : turns

    if (state.timelineExpanded) {
      return `
        <aside class="timeline-expanded" data-testid="conversation-timeline-expanded">
          <div class="timeline-expanded-header">
            ${ic("listTree", 14)}
            <span style="flex:1">${esc(t.transcript.timelineTitle)}</span>
            <button type="button" class="icon-btn xs ${state.timelineBookmarksOnly ? "active" : ""}" style="${state.timelineBookmarksOnly ? "color:#eab308" : ""}" data-action="toggle-timeline-bookmarks" title="${esc(t.transcript.timelineBookmarksOnly)}">${ic("bookmark", 13)}</button>
            <button type="button" class="icon-btn xs" data-action="toggle-timeline">${ic("chevronRight", 14)}</button>
          </div>
          <div class="timeline-expanded-list" data-scroll-key="timeline-list">
            <div style="font-size:10px;font-weight:600;color:var(--muted-foreground);text-transform:uppercase;padding:4px 8px">${esc(t.sidebar.today)}</div>
            ${filteredTurns
              .map((m) => {
                const label =
                  m.role === "user"
                    ? (state.lang === "zh" ? m.variantsZh : m.variantsEn)[m.branchIndex ?? 0]
                    : stripHtml(state.lang === "zh" ? m.markdownZh : m.markdownEn)
                const isActive = m.id === activeTurnId
                return `
                  <button type="button" class="timeline-turn-item" data-action="jump-to-msg" data-pane-key="${paneKey}" data-msg-id="${m.id}">
                    <span class="timeline-turn-dot ${m.bookmarked ? "bookmarked" : isActive ? "active" : ""}"></span>
                    <div style="min-width:0;flex:1">
                      <div class="font-mono tabular-nums" style="font-size:10px;color:var(--muted-foreground)">${esc(m.time)} · ${m.role === "user" ? "User" : "Assistant"}</div>
                      <div class="truncate" style="font-size:11.5px;color:var(--foreground);${isActive ? "font-weight:600" : ""}">${esc(label.slice(0, 60))}</div>
                    </div>
                  </button>
                `
              })
              .join("")}
          </div>
        </aside>
      `
    }

    return `
      <aside class="timeline-rail" data-testid="conversation-timeline-rail" aria-label="${esc(t.transcript.timelineTitle)}">
        <button type="button" class="icon-btn xs" data-action="toggle-timeline" title="${esc(t.transcript.timelineTitle)}">${ic("chevronLeft", 13)}</button>
        <div class="timeline-track">
          ${turns
            .map((m, idx) => {
              const pct = turns.length === 1 ? 50 : 12 + (idx / (turns.length - 1)) * 76
              const label =
                m.role === "user"
                  ? (state.lang === "zh" ? m.variantsZh : m.variantsEn)[m.branchIndex ?? 0]
                  : stripHtml(state.lang === "zh" ? m.markdownZh : m.markdownEn)
              const isActive = m.id === activeTurnId
              return `
                <div class="timeline-tick-hit" style="top:${pct}%" data-action="jump-to-msg" data-pane-key="${paneKey}" data-msg-id="${m.id}">
                  <span class="timeline-tick ${m.bookmarked ? "bookmarked" : isActive ? "active" : ""}" style="top:50%"></span>
                  <div class="timeline-hover-card" style="top:50%">
                    <div class="font-mono tabular-nums" style="font-size:10px;color:var(--muted-foreground)">${esc(m.time)} · ${m.role === "user" ? "You" : "Cognia"}</div>
                    <div class="truncate" style="font-size:11.5px;margin-top:2px">${esc(label.slice(0, 48))}</div>
                  </div>
                </div>
              `
            })
            .join("")}
        </div>
      </aside>
    `
  }

  /* ---------- PlanApprovalDock ---------- */
  function renderPlanApprovalDock(state, t, session) {
    if (!session.planSteps || state.planDismissed) return ""
    const ic = window.ICONS
    return `
      <div class="chat-column">
        <section class="plan-approval-card" data-testid="plan-approval-dock">
          <div class="plan-approval-header">
            <span class="status-dot approval"></span>
            <strong style="font-size:12.5px;flex:1" class="truncate">${esc(t.plan.cardTitle)}</strong>
            <button type="button" class="icon-btn xs" data-action="open-workbench-panel" data-panel="runContext" title="${esc(t.plan.openInPanel)}">${ic("panelRightOpen", 13)}</button>
          </div>
          <div class="plan-approval-body">
            ${session.planSteps
              .map(
                (st, i) => `
              <div class="plan-step-row">
                <span class="font-mono" style="font-size:11px;color:var(--muted-foreground);width:18px">${i + 1}.</span>
                <span style="color:${st.done ? "var(--success-ink)" : "var(--muted-foreground)"}">${ic(st.done ? "circleCheck" : "listTodo", 14)}</span>
                <span style="flex:1;${st.done ? "text-decoration:line-through;color:var(--muted-foreground)" : ""}">${esc(state.lang === "zh" ? st.zh : st.en)}</span>
              </div>`
              )
              .join("")}
          </div>
          <div class="plan-approval-footer">
            <input type="text" class="plan-feedback-input" placeholder="${esc(t.plan.feedbackPlaceholder)}" data-input="plan-feedback" data-pane-session="${session.id}" value="${esc(state.planFeedback)}" />
            <button type="button" class="btn sm btn-primary" data-action="approve-plan" data-pane-session="${session.id}">${ic("sparkles", 13)}<span>${esc(t.plan.approve)}</span></button>
            <button type="button" class="btn sm btn-outline" data-action="send-plan-feedback" data-pane-session="${session.id}">${esc(t.plan.keepPlanning)}</button>
            <button type="button" class="btn sm btn-danger-outline" data-action="reject-plan" data-pane-session="${session.id}">${esc(t.plan.reject)}</button>
          </div>
        </section>
      </div>
    `
  }

  /* ---------- Multi-Band Composer ---------- */
  function renderComposer(state, t, session, opts = {}) {
    const ic = window.ICONS
    const isHero = Boolean(opts.isHero)
    const isMobile = Boolean(opts.isMobile)
    const paneKey = opts.paneKey || (isHero ? "hero" : "primary")
    const sid = isHero ? "__hero__" : session.id
    const isPlanMode = isHero ? state.heroPermMode === "plan" : session?.permissionMode === "plan"
    const isStreaming = !isHero && session?.runStatus === "approval" && !state.decisionResolved
    const hasRunStrip = isStreaming
    const hasDecision = isStreaming && Boolean(session?.decision)
    const hasDeck = hasRunStrip || hasDecision

    const currentEffort =
      window.CHAT_DATA.efforts.find(
        (e) => e.id === (isHero ? state.heroEffort : session?.effort)
      ) || window.CHAT_DATA.efforts[2]
    const currentModel =
      window.CHAT_DATA.models.find((m) => m.id === (isHero ? state.heroModel : session?.model)) ||
      window.CHAT_DATA.models[0]
    const permMode = isHero ? state.heroPermMode : session?.permissionMode || "default"

    const deckTone =
      hasDecision && session.decision.kind === "ask-user"
        ? "tone-info"
        : hasDecision && session.decision.destructive
          ? "tone-danger"
          : hasDecision
            ? "tone-warning"
            : ""

    const draftVal = isHero ? state.heroDraft : state.composerDrafts[sid] || ""
    const pKey = (name) => `${paneKey}:${name}`
    const showSlash = !isMobile && state.openPopover === pKey("slash-popover")
    const showMention = !isMobile && state.openPopover === pKey("mention-popover")
    const showAttach = state.openPopover === pKey("attach-menu")
    const showModel = state.openPopover === pKey("model-picker")
    const showEffort = state.openPopover === pKey("effort-picker")
    const showCtx = state.openPopover === pKey("context-usage")
    const showSandbox = state.openPopover === pKey("sandbox-shield")
    const showMore = state.openPopover === pKey("toolbar-more")
    const showFollowUpMenu = state.openPopover === pKey("followup-send-menu")

    const ctxPct = session?.contextPct ?? 12
    const ctxDash = 2 * Math.PI * 7.5
    const ctxOffset = ctxDash * (1 - ctxPct / 100)
    const ctxColor =
      ctxPct >= 80 ? "var(--destructive)" : ctxPct >= 60 ? "var(--warning)" : "var(--success)"

    return `
      <div class="composer-outer ${isHero ? "" : "composer-scrim"}" data-testid="composer-root">
        <div class="${isHero ? "" : "chat-column"}" style="${isHero ? "width:100%" : ""}">
          ${
            !isHero &&
            !opts.isSecondarySplit &&
            session?.followUpsZh &&
            !state.followUpsDismissed &&
            !hasDeck
              ? `<div class="followup-list" data-testid="follow-up-suggestions">
                  ${(state.lang === "zh" ? session.followUpsZh : session.followUpsEn)
                    .map(
                      (q, idx) => `
                    <button type="button" class="followup-row ${idx === 0 ? "highlighted" : ""}" data-action="use-followup" data-pane-session="${sid}" data-text="${esc(q)}">
                      ${ic("cornerDownLeft", 13)}
                      <span class="truncate" style="flex:1">${esc(q)}</span>
                      ${idx === 0 && !isMobile ? '<span class="kbd">Tab</span>' : ""}
                    </button>`
                    )
                    .join("")}
                </div>`
              : ""
          }

          ${
            !isHero && session?.skills && session.skills.length
              ? `<div class="skill-chip-row">
                  ${session.skills
                    .map(
                      (sk) =>
                        `<span class="skill-chip">${ic("sparkles", 11)}<span>${esc(sk)}</span><button type="button" class="icon-btn xs" style="width:15px;height:15px" data-action="remove-skill" data-pane-session="${sid}" data-skill="${esc(sk)}">${ic("x", 10)}</button></span>`
                    )
                    .join("")}
                </div>`
              : ""
          }

          ${
            isPlanMode
              ? `<div class="plan-mode-banner" data-testid="plan-mode-banner">
                  ${ic("notebookPen", 14)}
                  <span class="truncate" style="flex:1">${esc(t.plan.banner)}</span>
                  <button type="button" class="btn xs btn-ghost" style="color:var(--warning-ink)" data-action="toast" data-msg="${esc(t.plan.writePlan)}">${esc(t.plan.writePlan)}</button>
                  ${!isMobile ? '<span class="kbd" style="border-color:color-mix(in oklab, var(--warning) 45%, transparent);color:var(--warning-ink)">⇧Tab</span>' : ""}
                </div>`
              : ""
          }

          ${
            isHero
              ? `<div class="welcome-context-bar" data-testid="context-bar">
                  <span style="display:inline-flex;align-items:center;gap:5px;font-weight:500;color:var(--foreground);padding:0 4px">${ic("layers", 13)}<span>${esc(state.activeWorkspace)}</span></span>
                  ${ic("chevronRight", 12)}
                  <button type="button" class="ctx-chip-btn" data-action="toast" data-msg="Environment: Local MacBook Pro">${ic("laptop", 12)}<span>Local</span></button>
                  <span>·</span>
                  <button type="button" class="ctx-chip-btn font-mono" data-action="toast" data-msg="Repository branch: feat/chat-stream-v2">${ic("folder", 12)}<span>feat/chat-stream-v2</span></button>
                  <span>·</span>
                  <button type="button" class="ctx-chip-btn" data-action="toast" data-msg="Worktree: Auto isolation">${ic("gitBranch", 12)}<span>Worktree: Auto</span></button>
                </div>`
              : ""
          }

          <div class="composer-fused-shell ${hasDeck ? "has-deck " + deckTone : ""}" data-slot="composer-fused-shell">
            ${
              hasDeck
                ? `<div class="composer-upper-deck">
                    ${
                      hasRunStrip
                        ? `<div class="run-status-strip" data-testid="run-status-bar">
                            <button type="button" class="run-status-header" data-action="toggle-expand" data-id="run-status-detail">
                              ${ic("chevronRight", 13, `tool-chevron ${state.expandedIds["run-status-detail"] ? "open" : ""}`)}
                              ${ic("loader2", 13, "anim-spin")}
                              <strong style="font-weight:500">${esc(t.runStatus.running)}</strong>
                              <span class="font-mono tabular-nums" style="color:var(--muted-foreground)">00:42</span>
                              <span class="badge badge-secondary">${esc(t.runStatus.tasks)}</span>
                              ${
                                session.steerQueue && session.steerQueue.length
                                  ? `<span class="badge badge-info" style="margin-left:auto">${ic("messageSquare", 10)}<span>${esc(t.runStatus.queuedSteer.replace("{n}", String(session.steerQueue.length)))}</span></span>`
                                  : ""
                              }
                            </button>
                            ${
                              state.expandedIds["run-status-detail"] && session.steerQueue?.length
                                ? `<div class="run-status-detail">
                                    ${session.steerQueue
                                      .map(
                                        (sq) => `
                                      <div class="steer-queue-row">
                                        ${ic("gripVertical", 12)}
                                        <span class="truncate" style="flex:1">${esc(state.lang === "zh" ? sq.textZh : sq.textEn)}</span>
                                        <button type="button" class="btn xs btn-secondary" data-action="steer-now" data-pane-session="${sid}" data-id="${sq.id}">${ic("zap", 11)}<span>${esc(t.runStatus.steerNow)}</span></button>
                                        <button type="button" class="icon-btn xs" data-action="remove-steer" data-pane-session="${sid}" data-id="${sq.id}">${ic("x", 12)}</button>
                                      </div>`
                                      )
                                      .join("")}
                                  </div>`
                                : ""
                            }
                          </div>`
                        : ""
                    }
                    ${hasDecision ? renderDecisionDock(state, t, session, session.decision) : ""}
                  </div>`
                : ""
            }

            <div class="composer-box ${hasDeck || isHero ? "fused-top" : ""} ${isPlanMode ? "plan-mode" : ""} ${isMobile ? "mobile-pill" : ""}" data-testid="composer-box" data-drop-zone="${sid}">
              ${
                state.isDraggingFile
                  ? `<div class="composer-drag-overlay">${ic("uploadCloud", 18)}<span>${esc(t.composer.helperDrop)}</span></div>`
                  : ""
              }
              ${
                !opts.isSecondarySplit && (state.replyToText || state.stagedAttachments.length)
                  ? `<div class="composer-context-row">
                      ${
                        state.replyToText
                          ? `<span class="composer-context-chip">${ic("reply", 12)}<span class="truncate" style="max-width:220px">${esc(state.replyToText)}</span><button type="button" class="icon-btn xs" style="width:16px;height:16px" data-action="clear-reply-to">${ic("x", 11)}</button></span>`
                          : ""
                      }
                      ${state.stagedAttachments
                        .map(
                          (att, i) =>
                            `<span class="composer-context-chip">${ic("fileCode", 12)}<span>${esc(att)}</span><button type="button" class="icon-btn xs" style="width:16px;height:16px" data-action="remove-attachment" data-idx="${i}">${ic("x", 11)}</button></span>`
                        )
                        .join("")}
                    </div>`
                  : ""
              }

              <div class="composer-textarea-wrap">
                <textarea
                  class="composer-textarea ${isHero ? "hero-tall" : ""}"
                  rows="${isHero ? 3 : 2}"
                  placeholder="${esc(isPlanMode ? t.composer.placeholderPlan : isStreaming ? t.composer.placeholderStreaming : t.composer.placeholder)}"
                  data-input="${isHero ? "hero-draft" : `composer-draft:${sid}`}"
                  data-pane-key="${paneKey}"
                  data-pane-session="${sid}"
                >${esc(draftVal)}</textarea>

                ${
                  !isMobile
                    ? `<div class="composer-corner-actions">
                        ${draftVal.length >= 120 ? `<span class="composer-char-counter">${draftVal.length}</span>` : ""}
                        <button type="button" class="icon-btn xs" data-action="open-modal" data-modal="enhance" data-pane-session="${sid}" title="${esc(t.composer.enhance)}">${ic("wandSparkles", 13)}</button>
                        <button type="button" class="icon-btn xs" data-action="toast" data-msg="${esc(t.composer.saveTemplate)}" title="${esc(t.composer.saveTemplate)}">${ic("bookmarkPlus", 13)}</button>
                      </div>`
                    : ""
                }
              </div>

              <div class="composer-left-actions">
                <div style="position:relative">
                  <button type="button" class="icon-btn lg ${showAttach ? "active" : ""}" data-action="toggle-popover" data-popover="${pKey("attach-menu")}" title="${esc(t.composer.attach)}">${ic("plus", 16)}</button>
                  ${
                    showAttach
                      ? `<div class="popover-panel" style="bottom:38px;left:0;width:256px" data-stop-prop="1">
                          <div class="menu-list">
                            <div class="menu-section-label">${esc(t.composer.attachGroups.add)}</div>
                            <button type="button" class="menu-item" data-action="add-mock-attachment" data-name="screenshot-layout.png">${ic("filePlus", 14)}<span>${esc(t.composer.attachItems.file)}</span></button>
                            <button type="button" class="menu-item" data-action="add-mock-attachment" data-name="components/chat/">${ic("folderPlus", 14)}<span>${esc(t.composer.attachItems.folder)}</span></button>
                            <button type="button" class="menu-item" data-action="add-mock-attachment" data-name="desktop-capture.png">${ic("camera", 14)}<span>${esc(t.composer.attachItems.screenshot)}</span></button>
                            <button type="button" class="menu-item" data-action="toast" data-msg="Cloud Docs picker">${ic("cloud", 14)}<span style="flex:1">${esc(t.composer.attachItems.cloudDocs)}</span>${ic("chevronRight", 12)}</button>
                            <div class="menu-sep"></div>
                            <div class="menu-section-label">${esc(t.composer.attachGroups.turn)}</div>
                            <button type="button" class="menu-item" data-action="cycle-permission-mode" data-pane-session="${sid}">
                              ${ic("lightbulb", 14)}
                              <span style="flex:1">${esc(t.composer.attachItems.planMode)}</span>
                              ${isPlanMode ? '<span class="status-dot approval"></span>' : ""}
                            </button>
                            <button type="button" class="menu-item" data-action="toggle-web-search">
                              ${ic("globe", 14)}
                              <span style="flex:1">${esc(t.composer.attachItems.webSearch)}</span>
                              ${state.webSearchEnabled ? '<span class="status-dot success"></span>' : ""}
                            </button>
                            <button type="button" class="menu-item" data-action="insert-prefix" data-pane-session="${sid}" data-prefix="/goal ">${ic("target", 14)}<span>${esc(t.composer.attachItems.goal)}</span></button>
                            <div class="menu-sep"></div>
                            <div class="menu-section-label">${esc(t.composer.attachGroups.extend)}</div>
                            <button type="button" class="menu-item" data-action="toggle-popover" data-popover="${pKey("slash-popover")}">${ic("slash", 13)}<span>${esc(t.composer.attachItems.slash)}</span></button>
                            <button type="button" class="menu-item" data-action="toast" data-msg="MCP Services (4 connected)">${ic("plug", 14)}<span>${esc(t.composer.attachItems.mcp)}</span></button>
                          </div>
                        </div>`
                      : ""
                  }
                </div>

                ${
                  state.voiceListening
                    ? `<span class="badge badge-danger badge-pill" style="height:24px;padding:0 9px;gap:6px"><span class="status-dot error anim-pulse"></span><span>${esc(t.composer.listening)}</span></span>`
                    : ""
                }
                <button type="button" class="icon-btn lg ${state.voiceListening ? "active" : ""}" style="${state.voiceListening ? "background:var(--destructive);color:#fff" : ""}" data-action="toggle-voice" title="${esc(t.composer.voice)}">${ic("mic", 16)}</button>
                ${
                  !isMobile
                    ? `<button type="button" class="icon-btn sm" data-action="toggle-popover" data-popover="${pKey("slash-popover")}" title="/ Commands">${ic("slash", 13)}</button>
                       <button type="button" class="icon-btn sm" data-action="toggle-popover" data-popover="${pKey("mention-popover")}" title="@ Mention">${ic("atSign", 14)}</button>`
                    : ""
                }
              </div>

              <div class="composer-right-actions">
                ${
                  isStreaming && draftVal.trim()
                    ? `<div style="position:relative">
                        <div class="followup-send-split">
                          <button type="button" class="followup-send-main" data-action="send-followup-steer" data-pane-session="${sid}">
                            ${ic("cornerDownRight", 13)}
                            <span>${esc(t.composer.steer)}</span>
                          </button>
                          <button type="button" class="followup-send-caret" data-action="toggle-popover" data-popover="${pKey("followup-send-menu")}">
                            ${ic("chevronDown", 13)}
                          </button>
                        </div>
                        ${
                          showFollowUpMenu
                            ? `<div class="popover-panel" style="bottom:38px;right:0;width:236px" data-stop-prop="1">
                                <div class="menu-list">
                                  <button type="button" class="menu-item" data-action="send-followup-steer" data-pane-session="${sid}">${ic("cornerDownRight", 14)}<span style="flex:1">${esc(t.composer.steer)}</span><span class="kbd">↵</span></button>
                                  <button type="button" class="menu-item" data-action="send-followup-queue" data-pane-session="${sid}">${ic("listEnd", 14)}<span style="flex:1">${esc(t.composer.queue)}</span><span class="kbd">⇧↵</span></button>
                                  <button type="button" class="menu-item" data-action="stop-and-send" data-pane-session="${sid}">${ic("square", 12)}<span style="flex:1">${esc(t.composer.stopAndSend)}</span></button>
                                </div>
                              </div>`
                            : ""
                        }
                      </div>`
                    : ""
                }
                ${
                  isStreaming
                    ? `<button type="button" class="send-circle-btn stop" data-action="stop-streaming" data-pane-session="${sid}" title="${esc(t.composer.stop)}">${ic("square", 13)}</button>`
                    : `<button type="button" class="send-circle-btn" data-action="${isHero ? "send-hero" : "send-message"}" data-pane-session="${sid}" title="${esc(t.composer.send)}">${ic("arrowUp", 16)}</button>`
                }
              </div>

              ${showSlash ? renderSlashPopover(state, t, sid, draftVal) : ""}
              ${showMention ? renderMentionPopover(state, t, sid, draftVal) : ""}
            </div>
          </div>

          ${
            isMobile
              ? `<div class="mobile-composer-bar">
                  <button type="button" class="toolbar-chip" data-action="open-modal" data-modal="session-settings">${ic("sparkles", 12)}<span>${esc(currentModel.name)}</span></button>
                  <button type="button" class="toolbar-chip ${currentEffort.ultra ? "ultra" : ""}" data-action="open-modal" data-modal="session-settings">${ic("brain", 12)}<span>${esc(state.lang === "zh" ? currentEffort.labelZh : currentEffort.labelEn)}</span></button>
                  <button type="button" class="toolbar-chip ${permMode === "plan" ? "plan-active" : ""}" data-action="cycle-permission-mode" data-pane-session="${sid}">${ic(permMode === "plan" ? "notebookPen" : "shieldCheck", 12)}<span>${esc(permMode === "plan" ? t.composer.permPlan : permMode === "acceptEdits" ? t.composer.permAcceptEdits : t.composer.permDefault)}</span></button>
                </div>`
              : `<div class="composer-footer" data-testid="composer-footer">
                  <div style="position:relative;min-width:0;flex-shrink:1">
                    <button type="button" class="toolbar-chip" data-action="toggle-popover" data-popover="${pKey("model-picker")}">
                      ${ic("sparkles", 13)}
                      <span class="truncate">${esc(currentModel.name)}</span>
                      ${ic("chevronDown", 11)}
                    </button>
                    ${
                      showModel
                        ? `<div class="popover-panel" style="bottom:32px;left:0;width:296px" data-stop-prop="1">
                            <div class="menu-list">
                              <div class="menu-section-label">Built-in Providers</div>
                              ${window.CHAT_DATA.models
                                .filter((m) => m.group === "builtin")
                                .map(
                                  (
                                    m
                                  ) => `<button type="button" class="menu-item" data-action="select-model" data-pane-session="${sid}" data-model="${m.id}">
                                    <span style="width:14px">${m.id === currentModel.id ? ic("check", 13) : ""}</span>
                                    <span style="flex:1"><strong>${esc(m.name)}</strong> <span style="font-size:10.5px;color:var(--muted-foreground)">${esc(m.provider)}</span></span>
                                    <span class="font-mono" style="font-size:10px;color:var(--muted-foreground)">${esc(m.ctx)}</span>
                                  </button>`
                                )
                                .join("")}
                              <div class="menu-sep"></div>
                              <div class="menu-section-label">Cognia Gateway</div>
                              ${window.CHAT_DATA.models
                                .filter((m) => m.group === "gateway")
                                .map(
                                  (
                                    m
                                  ) => `<button type="button" class="menu-item" data-action="select-model" data-pane-session="${sid}" data-model="${m.id}">
                                    <span style="width:14px">${m.id === currentModel.id ? ic("check", 13) : ""}</span>
                                    ${ic("sparkles", 12)}
                                    <span style="flex:1">${esc(m.name)}</span>
                                    <span class="badge badge-info">${esc(m.badge)}</span>
                                  </button>`
                                )
                                .join("")}
                            </div>
                          </div>`
                        : ""
                    }
                  </div>

                  <div style="position:relative;flex-shrink:0">
                    <button type="button" class="toolbar-chip ${currentEffort.ultra ? "ultra" : ""}" data-action="toggle-popover" data-popover="${pKey("effort-picker")}" data-testid="effort-chip">
                      ${ic("brain", 13)}
                      <span>${esc(state.lang === "zh" ? currentEffort.labelZh : currentEffort.labelEn)}</span>
                    </button>
                    ${showEffort ? renderEffortPopover(state, t, currentEffort, sid) : ""}
                  </div>

                  <button type="button" class="toolbar-chip ${permMode === "plan" ? "plan-active" : ""}" data-action="cycle-permission-mode" data-pane-session="${sid}" title="Shift+Tab">
                    ${ic(permMode === "acceptEdits" ? "shieldAlert" : permMode === "plan" ? "notebookPen" : "shieldCheck", 13)}
                    <span class="hide-narrow">${esc(permMode === "plan" ? t.composer.permPlan : permMode === "acceptEdits" ? t.composer.permAcceptEdits : t.composer.permDefault)}</span>
                  </button>

                  <span class="toolbar-divider hide-narrow"></span>

                  <button type="button" class="toolbar-chip hide-narrow" data-action="open-modal" data-modal="session-settings">
                    ${ic("terminal", 12)}
                    <span>${esc(session?.runtime || "Claude Code")}</span>
                  </button>

                  ${
                    state.webSearchEnabled
                      ? `<button type="button" class="toolbar-chip" style="color:var(--info-ink)" data-action="toggle-web-search">${ic("globe", 12)}<span>Web</span></button>`
                      : ""
                  }

                  <div class="toolbar-status-cluster">
                    ${
                      !isHero && session?.cost
                        ? `<button type="button" class="toolbar-chip font-mono tabular-nums hide-narrow" data-action="open-workbench-panel" data-panel="usage">${esc(session.cost)}</button>`
                        : ""
                    }

                    ${
                      !isHero
                        ? `<div style="position:relative">
                            <button type="button" class="toolbar-chip font-mono tabular-nums" style="color:${ctxPct >= 80 ? "var(--destructive)" : ctxPct >= 60 ? "var(--warning-ink)" : "var(--success-ink)"}" data-action="toggle-popover" data-popover="${pKey("context-usage")}" data-testid="context-usage-trigger">
                              <span>${ctxPct}%</span>
                              <svg width="18" height="18" viewBox="0 0 20 20">
                                <circle cx="10" cy="10" r="7.5" fill="none" stroke="var(--border)" stroke-width="2.2" />
                                <circle cx="10" cy="10" r="7.5" fill="none" stroke="${ctxColor}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${ctxDash.toFixed(1)}" stroke-dashoffset="${ctxOffset.toFixed(1)}" transform="rotate(-90 10 10)" />
                              </svg>
                            </button>
                            ${showCtx ? renderContextUsagePopover(state, t, session, ctxPct) : ""}
                          </div>`
                        : ""
                    }

                    <div style="position:relative">
                      <button type="button" class="icon-btn sm" style="color:var(--success-ink)" data-action="toggle-popover" data-popover="${pKey("sandbox-shield")}" title="${esc(t.composer.sandboxOs)}">
                        ${ic("shield", 14)}
                      </button>
                      ${
                        showSandbox
                          ? `<div class="popover-panel" style="bottom:32px;right:0;width:264px;padding:12px;font-size:12px" data-stop-prop="1">
                              <div style="display:flex;align-items:center;gap:7px;font-weight:600;margin-bottom:6px">
                                <span style="color:var(--success-ink)">${ic("shieldCheck", 15)}</span>
                                <span>${esc(t.composer.sandboxOs)}</span>
                                <span class="badge badge-success" style="margin-left:auto">Seatbelt</span>
                              </div>
                              <p style="margin:0 0 8px;font-size:11.5px;color:var(--muted-foreground)">${state.lang === "zh" ? "文件写入限制在当前工作区目录，网络访问遵循白名单策略。" : "Writes restricted to active workspace root; network governed by allowlist."}</p>
                              <button type="button" class="btn xs btn-outline" style="width:100%" data-action="open-modal" data-modal="session-settings">${esc(t.dialogs.settingsTitle)}</button>
                            </div>`
                          : ""
                      }
                    </div>

                    <div style="position:relative">
                      <button type="button" class="icon-btn sm ${showMore ? "active" : ""}" data-action="toggle-popover" data-popover="${pKey("toolbar-more")}" title="${esc(t.composer.more)}">${ic("ellipsis", 14)}</button>
                      ${
                        showMore
                          ? `<div class="popover-panel" style="bottom:32px;right:0;width:240px" data-stop-prop="1">
                              <div class="menu-list">
                                <div class="menu-section-label">${esc(t.composer.more)}</div>
                                <button type="button" class="menu-item" data-action="open-modal" data-modal="session-settings">${ic("settings2", 13)}<span>${esc(t.dialogs.settingsTitle)}</span></button>
                                <button type="button" class="menu-item" data-action="open-modal" data-modal="branch">${ic("gitBranch", 13)}<span>${esc(t.dialogs.branchTitle)}</span></button>
                                <button type="button" class="menu-item" data-action="toggle-in-chat-search">${ic("search", 13)}<span>${esc(t.transcript.searchPlaceholder)}</span><span class="kbd" style="margin-left:auto">⌘F</span></button>
                                <button type="button" class="menu-item" data-action="toast" data-msg="${esc(t.composer.compactNow)}">${ic("scissors", 13)}<span>${esc(t.composer.compactNow)}</span></button>
                              </div>
                            </div>`
                          : ""
                      }
                    </div>
                  </div>
                </div>`
          }

          ${
            isHero
              ? `<div class="helper-hints-row">
                  <span class="helper-hint-pill">${esc(t.composer.helperSend)}</span>
                  <span class="helper-hint-pill">${esc(t.composer.helperDrop)}</span>
                  <span class="helper-hint-pill">${esc(t.composer.helperPrefixes)}</span>
                </div>`
              : ""
          }
        </div>
      </div>
    `
  }

  /* ---------- SessionDecisionDock (Tool Approval + AskUser) ---------- */
  function renderDecisionDock(state, t, session, dec) {
    const ic = window.ICONS
    const isAsk = dec.kind === "ask-user"

    if (state.decisionCollapsed) {
      return `
        <div class="decision-dock" data-testid="session-decision-dock" data-collapsed="true">
          <div class="decision-collapsed-bar ${isAsk ? "info" : ""}">
            <span class="badge ${isAsk ? "badge-info" : "badge-warning"}">${esc(isAsk ? t.decision.askUserTitle : t.decision.waitingApproval)}</span>
            <span class="truncate" style="flex:1;font-weight:500">${esc(isAsk ? (state.lang === "zh" ? dec.askQuestionZh : dec.askQuestionEn) : dec.toolTitle)}</span>
            ${
              !isAsk
                ? `<button type="button" class="btn xs btn-danger-outline" data-action="resolve-decision" data-pane-session="${session.id}" data-result="denied">${esc(t.decision.deny)}</button>`
                : ""
            }
            <button type="button" class="btn xs btn-outline" data-action="toggle-decision-collapse">${ic("chevronUp", 12)}<span>${esc(t.decision.expand)}</span></button>
          </div>
        </div>
      `
    }

    if (isAsk) {
      const opts = state.lang === "zh" ? dec.askOptionsZh : dec.askOptionsEn
      return `
        <div class="decision-dock" data-testid="session-decision-dock" data-kind="ask-user">
          <div class="decision-header">
            <div class="decision-icon-badge info">${ic("messageQuestion", 16)}</div>
            <div style="flex:1;min-width:0">
              <div style="font-size:13.5px;font-weight:600">${esc(t.decision.askUserTitle)}</div>
              <div style="font-size:12px;color:var(--muted-foreground);margin-top:2px">${esc(state.lang === "zh" ? dec.askQuestionZh : dec.askQuestionEn)}</div>
            </div>
            <button type="button" class="btn xs btn-ghost" data-action="toggle-decision-kind" data-pane-session="${session.id}">${esc(t.decision.switchToApproval)}</button>
            <button type="button" class="icon-btn xs" data-action="toggle-decision-collapse" title="${esc(t.decision.collapse)} (Esc)">${ic("chevronDown", 14)}</button>
          </div>
          <div class="decision-body" style="display:flex;flex-direction:column;gap:6px" role="radiogroup">
            ${opts
              .map(
                (o, i) => `
              <button type="button" role="radio" aria-checked="${state.askSelected === i}" class="radio-card-btn ${state.askSelected === i ? "selected" : ""}" data-action="select-ask-option" data-idx="${i}">
                <span class="radio-dot"></span>
                <span style="font-size:12.5px">${esc(o)}</span>
              </button>`
              )
              .join("")}
          </div>
          <div class="decision-footer">
            <span style="font-size:11px;color:var(--muted-foreground)">⌘/Ctrl + Enter</span>
            <div style="display:inline-flex;gap:6px">
              <button type="button" class="btn sm btn-ghost" data-action="resolve-decision" data-pane-session="${session.id}" data-result="dismissed">${esc(t.decision.dismiss)}</button>
              <button type="button" class="btn sm btn-primary" data-action="resolve-decision" data-pane-session="${session.id}" data-result="answered">${esc(t.decision.submitAnswer)}</button>
            </div>
          </div>
        </div>
      `
    }

    return `
      <div class="decision-dock" data-testid="session-decision-dock" data-kind="tool-approval">
        <div class="decision-header">
          <div class="decision-icon-badge ${dec.destructive ? "danger" : ""}">${ic("shieldAlert", 16)}</div>
          <div style="flex:1;min-width:0">
            <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px">
              <strong style="font-size:13.5px">${esc(dec.toolTitle)}</strong>
              ${dec.destructive ? `<span class="badge badge-danger">${esc(t.decision.destructive)}</span>` : ""}
              <span class="badge badge-secondary font-mono">${esc(dec.source)}</span>
              <span class="badge badge-outline font-mono">${esc(dec.rawName)}</span>
            </div>
            <div style="font-size:12px;color:var(--muted-foreground);margin-top:3px">${esc(state.lang === "zh" ? dec.reasonZh : dec.reasonEn)}</div>
          </div>
          <button type="button" class="btn xs btn-ghost" data-action="toggle-decision-kind" data-pane-session="${session.id}">${esc(t.decision.switchToAsk)}</button>
          <button type="button" class="icon-btn xs" data-action="toggle-decision-collapse" title="${esc(t.decision.collapse)} (Esc)">${ic("chevronDown", 14)}</button>
        </div>

        <div class="decision-body">
          <div class="decision-cmd-box">$ ${esc(dec.command)}</div>
          ${
            state.denyReasonOpen
              ? `<div style="margin-top:8px;padding:8px;border-radius:8px;background:var(--muted)">
                  <textarea rows="2" style="width:100%;border:1px solid var(--input);border-radius:6px;background:var(--background);padding:6px 8px;font-size:12px" placeholder="${esc(t.decision.denyReasonPlaceholder)}" data-input="deny-reason">${esc(state.denyReasonDraft)}</textarea>
                </div>`
              : ""
          }
        </div>

        <div class="decision-footer">
          <button type="button" class="btn sm btn-ghost" data-action="toggle-deny-reason">${esc(t.decision.denyWithReason)}</button>
          <div style="display:inline-flex;gap:6px">
            <button type="button" class="btn sm btn-danger-outline" data-action="resolve-decision" data-pane-session="${session.id}" data-result="denied">${esc(t.decision.deny)}</button>
            <button type="button" class="btn sm btn-outline" data-action="resolve-decision" data-pane-session="${session.id}" data-result="always">${esc(t.decision.allowAlways)}</button>
            <button type="button" class="btn sm btn-primary" data-action="resolve-decision" data-pane-session="${session.id}" data-result="once">${esc(t.decision.allowOnce)}</button>
          </div>
        </div>
      </div>
    `
  }

  /* ---------- Effort Selector Popover (interactive slider + tick dots + Auto + List mode) ---------- */
  function renderEffortPopover(state, t, current, sid) {
    const ic = window.ICONS
    const allLevels = window.CHAT_DATA.efforts
    const trackLevels = allLevels.filter((e) => e.id !== "off")
    const trackIdx = trackLevels.findIndex((e) => e.id === current.id)
    const isOff = current.id === "off"
    const pct = isOff ? 0 : Math.round((trackIdx / (trackLevels.length - 1)) * 100)
    const isUltra = Boolean(current.ultra)

    return `
      <div class="popover-panel effort-popover" style="bottom:34px;left:0" data-testid="effort-panel" data-stop-prop="1">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <span style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muted-foreground)">
            <span>${esc(t.composer.effort)}</span>
            <span title="${state.lang === "zh" ? "调整模型扩展推理预算；Ultracode 开启并行工作流套件" : "Adjust reasoning budget; Ultracode enables dynamic workflow suite"}">${ic("circleHelp", 12)}</span>
          </span>
          <div style="display:inline-flex;align-items:center;gap:6px">
            <strong style="font-size:13px;color:${isUltra ? "var(--effort-ultra)" : "var(--foreground)"}">${esc(state.lang === "zh" ? current.labelZh : current.labelEn)}</strong>
            <button type="button" class="icon-btn xs" data-action="toggle-effort-view" title="Toggle Slider / List">${ic(state.effortView === "list" ? "slidersHorizontal" : "listTodo", 12)}</button>
          </div>
        </div>

        ${
          state.effortView === "list"
            ? `<div style="display:flex;flex-direction:column;gap:2px" role="radiogroup">
                ${allLevels
                  .map(
                    (
                      e
                    ) => `<button type="button" class="menu-item" style="${e.ultra ? "color:var(--effort-ultra)" : ""}" data-action="select-effort" data-pane-session="${sid}" data-effort="${e.id}">
                      <span style="width:14px">${e.id === current.id ? ic("check", 13) : ""}</span>
                      <div style="flex:1">
                        <div style="font-weight:500">${esc(state.lang === "zh" ? e.labelZh : e.labelEn)}</div>
                        <div style="font-size:10.5px;color:var(--muted-foreground)">${esc(state.lang === "zh" ? e.descZh : e.descEn)}</div>
                      </div>
                    </button>`
                  )
                  .join("")}
              </div>`
            : `<div style="display:flex;justify-content:space-between;font-size:10px;color:var(--muted-foreground);margin-bottom:5px">
                <span>${esc(t.composer.effortFaster)}</span>
                <span>${esc(t.composer.effortSmarter)}</span>
              </div>
              <div class="effort-track ${isUltra ? "ultra" : ""}" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="${trackLevels.length - 1}" aria-valuenow="${Math.max(0, trackIdx)}" data-effort-track="${sid}">
                <div class="effort-fill-clip">
                  <div class="effort-fill ${isUltra ? "ultra" : ""}" style="width:${isOff ? 0 : Math.max(12, pct)}%"></div>
                  ${isUltra ? '<div class="effort-sweep-beam effort-ultra-sweep"></div>' : ""}
                </div>
                ${trackLevels
                  .map((lvl, i) => {
                    const pos = 8 + (i / (trackLevels.length - 1)) * 84
                    return `<span class="effort-track-dot ${lvl.ultra ? "ultra" : ""}" style="left:${pos}%"></span>`
                  })
                  .join("")}
                ${!isOff ? `<div class="effort-thumb" style="left:${8 + (trackIdx / (trackLevels.length - 1)) * 84}%"></div>` : ""}
              </div>
              <div class="effort-ticks">
                ${trackLevels
                  .map(
                    (e) =>
                      `<button type="button" class="effort-tick-btn ${e.ultra ? "ultra" : ""} ${e.id === current.id ? "active" : ""}" data-action="select-effort" data-pane-session="${sid}" data-effort="${e.id}">${esc(state.lang === "zh" ? e.labelZh : e.labelEn)}</button>`
                  )
                  .join("")}
              </div>
              <div style="margin-top:10px;display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
                <p style="margin:0;flex:1;font-size:11.5px;color:var(--muted-foreground);line-height:1.45">${esc(state.lang === "zh" ? current.descZh : current.descEn)}</p>
                <button type="button" class="btn xs ${isOff ? "btn-primary" : "btn-outline"}" data-action="select-effort" data-pane-session="${sid}" data-effort="${isOff ? "medium" : "off"}">${esc(t.composer.effortAuto)}</button>
              </div>`
        }
      </div>
    `
  }

  /* ---------- Context Usage Popover ---------- */
  function renderContextUsagePopover(state, t, session, ctxPct) {
    const ic = window.ICONS
    const fillCls = ctxPct >= 80 ? "danger" : ctxPct >= 60 ? "warn" : ""
    const detailOpen = Boolean(state.expandedIds["ctx-detail-panel"])

    return `
      <div class="popover-panel context-popover" style="bottom:32px;right:0" data-testid="context-usage-popover" data-stop-prop="1">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <strong>${esc(t.composer.contextTitle)}</strong>
          <span class="font-mono tabular-nums" style="font-weight:600">${ctxPct}%</span>
        </div>
        <div class="ctx-progress-track">
          <div class="ctx-progress-fill ${fillCls}" style="width:${ctxPct}%"></div>
          <span class="ctx-threshold-mark" style="left:80%" title="Auto-compact threshold (80%)"></span>
        </div>
        <div class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground);display:flex;justify-content:space-between">
          <span>${esc(session.contextUsed)} / ${esc(session.contextLimit)} tokens</span>
          <span>Auto-compact @ 80%</span>
        </div>

        <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:11px">
          <div><div style="color:var(--muted-foreground)">${esc(t.composer.contextLatest)}</div><div class="font-mono">↑44.9k ↓0.6k</div></div>
          <div><div style="color:var(--muted-foreground)">${esc(t.composer.contextSession)}</div><div class="font-mono">128.4k · ${esc(session.cost)}</div></div>
        </div>

        <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
          <button type="button" class="menu-item" style="padding:3px 0" data-action="toggle-expand" data-id="ctx-detail-panel">
            ${ic("chevronRight", 12, `tool-chevron ${detailOpen ? "open" : ""}`)}
            <span style="flex:1;font-size:11.5px;font-weight:500">${esc(t.composer.contextDetail)}</span>
            <span class="badge badge-secondary font-mono" style="font-size:9px">LIVE</span>
          </button>
          <div class="segment-bar">
            ${window.CHAT_DATA.contextSegments
              .map(
                (seg) =>
                  `<span style="width:${seg.pct}%;background:${seg.color}" title="${esc(state.lang === "zh" ? seg.labelZh : seg.labelEn)}: ${seg.tokens}"></span>`
              )
              .join("")}
          </div>
          ${
            detailOpen
              ? `<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;font-size:11px">
                  ${window.CHAT_DATA.contextSegments
                    .map(
                      (seg) => `<div style="display:flex;align-items:center;gap:6px">
                        <span style="width:7px;height:7px;border-radius:2px;background:${seg.color};flex-shrink:0"></span>
                        <span class="truncate" style="flex:1;color:var(--muted-foreground)">${esc(state.lang === "zh" ? seg.labelZh : seg.labelEn)}</span>
                        <span class="font-mono tabular-nums">${esc(seg.tokens)}</span>
                      </div>`
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>

        <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:6px">
          <button type="button" class="btn xs btn-outline" data-action="toast" data-msg="${esc(t.composer.compactNow)}">${ic("scissors", 11)}<span>${esc(t.composer.compactNow)}</span></button>
          <button type="button" class="btn xs btn-ghost" data-action="open-workbench-panel" data-panel="usage"><span>${esc(t.composer.viewFullUsage)}</span>${ic("arrowUpRight", 11)}</button>
        </div>
      </div>
    `
  }

  /* ---------- Slash (/) & Mention (@) Popovers (with live filter & ↑/↓ active index!) ---------- */
  function getFilteredSlash(draft) {
    const m = (draft || "").match(/^\/(\S*)$/)
    const q = m ? m[1].toLowerCase() : ""
    return window.CHAT_DATA.slashCommands.filter(
      (c) =>
        !q ||
        c.cmd.toLowerCase().includes(q) ||
        c.descZh.toLowerCase().includes(q) ||
        c.descEn.toLowerCase().includes(q)
    )
  }

  function getFilteredMentions(draft) {
    const m = (draft || "").match(/@(\S*)$/)
    const q = m ? m[1].toLowerCase() : ""
    return window.CHAT_DATA.mentionItems.filter(
      (item) => !q || item.label.toLowerCase().includes(q) || item.meta.toLowerCase().includes(q)
    )
  }

  function renderSlashPopover(state, t, sid, draftVal) {
    const ic = window.ICONS
    const filtered = getFilteredSlash(draftVal)
    const activeIdx = filtered.length
      ? ((state.triggerSelectedIdx % filtered.length) + filtered.length) % filtered.length
      : 0
    let flatIdx = 0

    return `
      <div class="popover-panel composer-trigger-popover" data-testid="composer-popover" data-stop-prop="1">
        <div class="trigger-pop-header">
          ${ic("search", 14)}
          <span style="flex:1;font-size:12px;color:var(--muted-foreground)">${state.lang === "zh" ? "斜杠命令 · 输入筛选" : "Slash commands · type to filter"} (${filtered.length})</span>
          <span style="display:inline-flex;gap:3px"><span class="kbd">↑</span><span class="kbd">↓</span><span class="kbd">↵</span></span>
          <button type="button" class="icon-btn xs" data-action="close-popovers">${ic("x", 12)}</button>
        </div>
        <div class="trigger-pop-list">
          ${
            filtered.length === 0
              ? `<div style="padding:14px;text-align:center;font-size:12px;color:var(--muted-foreground)">No matching commands</div>`
              : ["pinned", "recent", "chat", "goal", "system", "diagnostics"]
                  .map((grp) => {
                    const items = filtered.filter((c) => c.group === grp)
                    if (!items.length) return ""
                    return (
                      `<div class="trigger-group-title">${esc(grp)}</div>` +
                      items
                        .map((c) => {
                          const isCur = flatIdx++ === activeIdx
                          return `<button type="button" class="trigger-item ${isCur ? "active" : ""}" data-action="pick-slash" data-pane-session="${sid}" data-cmd="${esc(c.cmd)}">
                            <span class="font-mono" style="font-weight:600;color:var(--foreground);min-width:86px">${esc(c.cmd)}</span>
                            <span class="truncate" style="font-size:12px;color:var(--muted-foreground)">${esc(state.lang === "zh" ? c.descZh : c.descEn)}</span>
                          </button>`
                        })
                        .join("")
                    )
                  })
                  .join("")
          }
        </div>
      </div>
    `
  }

  function renderMentionPopover(state, t, sid, draftVal) {
    const ic = window.ICONS
    const iconMap = {
      file: "fileCode",
      agent: "bot",
      skill: "sparkles",
      memory: "brain",
      chat: "messageSquare",
      artifact: "box",
    }
    const filtered = getFilteredMentions(draftVal)
    const activeIdx = filtered.length
      ? ((state.triggerSelectedIdx % filtered.length) + filtered.length) % filtered.length
      : 0

    return `
      <div class="popover-panel composer-trigger-popover" data-testid="composer-popover" data-stop-prop="1">
        <div class="trigger-pop-header">
          ${ic("atSign", 14)}
          <span style="flex:1;font-size:12px;color:var(--muted-foreground)">${state.lang === "zh" ? "引用文件、智能体、技能、记忆或产物" : "Mention files, agents, skills, memories, or artifacts"} (${filtered.length})</span>
          <span style="display:inline-flex;gap:3px"><span class="kbd">↑</span><span class="kbd">↓</span><span class="kbd">↵</span></span>
          <button type="button" class="icon-btn xs" data-action="close-popovers">${ic("x", 12)}</button>
        </div>
        <div class="trigger-pop-list">
          ${
            filtered.length === 0
              ? `<div style="padding:14px;text-align:center;font-size:12px;color:var(--muted-foreground)">No matching items</div>`
              : filtered
                  .map(
                    (
                      item,
                      idx
                    ) => `<button type="button" class="trigger-item ${idx === activeIdx ? "active" : ""}" data-action="pick-mention" data-pane-session="${sid}" data-label="${esc(item.label)}">
                      <span style="color:var(--muted-foreground)">${ic(iconMap[item.kind] || "fileText", 14)}</span>
                      <span class="font-mono truncate" style="flex:1;font-size:12px">${esc(item.label)}</span>
                      <span style="font-size:11px;color:var(--muted-foreground)">${esc(item.meta)}</span>
                    </button>`
                  )
                  .join("")
          }
        </div>
      </div>
    `
  }

  /* ---------- EmptyChatState / Welcome Surface ---------- */
  function renderWelcomeSurface(state, t) {
    const ic = window.ICONS
    const isRich = state.welcomeStyle === "rich"

    return `
      <div class="chat-pane" data-testid="welcome-surface">
        ${state.shell === "web" ? `<header class="chat-header-inline"><button type="button" class="icon-btn" data-action="toggle-sidebar">${ic(state.sidebarCollapsed ? "panelLeftOpen" : "panelLeftClose", 15)}</button><span class="chat-header-title">${esc(t.sidebar.newChat)}</span></header>` : ""}
        <div class="welcome-surface">
          ${isRich ? '<div class="welcome-bloom"></div>' : ""}
          <div class="welcome-style-switch" data-testid="welcome-style-switch">
            <button type="button" class="welcome-style-btn ${!isRich ? "active" : ""}" data-action="set-welcome-style" data-style="minimal">${esc(t.welcome.minimal)}</button>
            <button type="button" class="welcome-style-btn ${isRich ? "active" : ""}" data-action="set-welcome-style" data-style="rich">${esc(t.welcome.rich)}</button>
          </div>

          <div class="welcome-inner">
            <div class="welcome-brand-lockup">
              ${window.CHAT_DATA.ICON_DATA_URI ? `<img src="${window.CHAT_DATA.ICON_DATA_URI}" alt="Cognia" />` : ic("sparkles", 24)}
              <span>COGNIA WORKBENCH</span>
            </div>

            <h1 class="welcome-greeting ${isRich ? "rich" : ""}">${esc(t.welcome.greeting)}</h1>

            ${isRich ? `<div class="welcome-dateline tabular-nums">${esc(t.welcome.dateline)}</div>` : ""}

            ${renderComposer(state, t, null, { isHero: true, paneKey: "hero" })}

            <div class="welcome-chips" data-testid="welcome-chips">
              ${t.welcome.starters
                .map(
                  (
                    s
                  ) => `<button type="button" class="welcome-chip" data-action="use-welcome-starter" data-text="${esc(s)}">
                    <span style="color:var(--primary)">${ic("sparkles", 13)}</span>
                    <span>${esc(s)}</span>
                  </button>`
                )
                .join("")}
            </div>

            ${
              isRich
                ? `<div class="welcome-glance-grid">
                    <div class="glance-card">
                      <div style="font-size:11px;color:var(--muted-foreground);display:flex;align-items:center;gap:5px">${ic("activity", 12)}<span>${state.lang === "zh" ? "今日 Token 用量" : "Today's Usage"}</span></div>
                      <strong class="font-mono tabular-nums" style="font-size:18px">142.8k</strong>
                      <span style="font-size:11px;color:var(--success-ink)">$0.38 · Cache hit 74%</span>
                    </div>
                    <div class="glance-card">
                      <div style="font-size:11px;color:var(--muted-foreground);display:flex;align-items:center;gap:5px">${ic("hand", 12)}<span>${state.lang === "zh" ? "待你处理" : "Needs Attention"}</span></div>
                      <strong class="font-mono tabular-nums" style="font-size:18px;color:var(--warning-ink)">1</strong>
                      <span style="font-size:11px;color:var(--muted-foreground)">hotfix/sync-v2.8 push</span>
                    </div>
                    <div class="glance-card">
                      <div style="font-size:11px;color:var(--muted-foreground);display:flex;align-items:center;gap:5px">${ic("gitBranch", 12)}<span>${state.lang === "zh" ? "活跃工作区" : "Active Workspace"}</span></div>
                      <strong class="font-mono" style="font-size:15px">${esc(state.activeWorkspace)}</strong>
                      <span style="font-size:11px;color:var(--muted-foreground)">3 modified · 14 tests green</span>
                    </div>
                  </div>`
                : ""
            }
          </div>
        </div>
      </div>
    `
  }

  /* ---------- Full ChatPane Assembly ---------- */
  function renderChatPane(state, t, session, opts = {}) {
    if (!session) return renderWelcomeSurface(state, t)
    const ic = window.ICONS
    const isMobile = Boolean(opts.isMobile)
    const isSecondary = Boolean(opts.isSecondarySplit)
    const paneKey = opts.paneKey || (isSecondary ? "secondary" : "primary")
    const isNarrow = Boolean(state.splitSessionId) || isMobile
    const showInlineHeader =
      opts.showInlineHeader !== undefined
        ? opts.showInlineHeader
        : state.shell === "web" || isSecondary

    const matchedIds = !isSecondary ? getMatchedMessageIds(session, state.inChatSearch) : []
    const activeMatchIdx = matchedIds.length
      ? ((state.inChatHitIdx % matchedIds.length) + matchedIds.length) % matchedIds.length
      : 0
    const activeMatchId = matchedIds[activeMatchIdx] || null

    return `
      <div class="chat-pane ${isSecondary ? "split-secondary" : ""} ${isNarrow ? "narrow-pane" : ""}" data-msg-display="${state.msgDisplay}" data-chat-text-size="${state.chatTextSize}" data-chat-spacing="${state.chatSpacing}" data-testid="chat-pane-${paneKey}">
        ${showInlineHeader ? renderInlineChatHeader(state, t, session, opts) : ""}

        ${
          state.inChatSearchOpen && !isSecondary
            ? `<div class="message-search-bar" data-testid="message-search-bar">
                ${ic("search", 14)}
                <input type="text" value="${esc(state.inChatSearch)}" placeholder="${esc(t.transcript.searchPlaceholder)}" data-input="in-chat-search" />
                <span class="font-mono tabular-nums" style="font-size:11px;color:var(--muted-foreground)">${matchedIds.length ? `${activeMatchIdx + 1} / ${matchedIds.length}` : "0 / 0"}</span>
                <button type="button" class="icon-btn xs" data-action="step-chat-search" data-delta="-1">${ic("chevronUp", 13)}</button>
                <button type="button" class="icon-btn xs" data-action="step-chat-search" data-delta="1">${ic("chevronDown", 13)}</button>
                <button type="button" class="icon-btn xs" data-action="toggle-in-chat-search">${ic("x", 13)}</button>
              </div>`
            : ""
        }

        <div class="chat-stage">
          ${!isMobile && !isSecondary && state.summaryOpen ? renderSessionSummaryCard(state, t, session, false) : ""}

          ${
            session.archived
              ? `<div class="chat-column">
                  <div class="chat-banner" role="status" data-testid="archived-conversation-banner">
                    <span style="color:var(--muted-foreground);margin-top:2px">${ic("archive", 16)}</span>
                    <div class="chat-banner-body">
                      <div class="chat-banner-title">${esc(t.banners.archivedTitle)}</div>
                      <div class="chat-banner-desc">${esc(t.banners.archivedBody)}</div>
                    </div>
                    <button type="button" class="btn sm btn-outline" data-action="toggle-archive-session" data-session-id="${session.id}">${ic("archiveRestore", 13)}<span>${esc(t.banners.unarchive)}</span></button>
                  </div>
                </div>`
              : ""
          }

          ${
            session.hasDiagnosticError && !state.diagnosticDismissed
              ? `<div class="chat-column">
                  <div class="chat-banner diagnostic" role="alert" data-testid="diagnostic-card">
                    <span style="color:var(--destructive);margin-top:2px">${ic("circleAlert", 16)}</span>
                    <div class="chat-banner-body">
                      <div class="chat-banner-title">
                        <span>${esc(t.banners.diagTitle)}</span>
                        <span class="badge badge-danger font-mono">PROVIDER_RATE_LIMITED</span>
                      </div>
                      <div class="chat-banner-desc">${esc(t.banners.diagBody)}</div>
                      <div class="chat-banner-actions">
                        <button type="button" class="btn xs btn-primary" data-action="toast" data-msg="${esc(t.banners.diagRetry)}">${ic("refreshCw", 11)}<span>${esc(t.banners.diagRetry)}</span></button>
                        <button type="button" class="btn xs btn-outline" data-action="open-modal" data-modal="session-settings">${esc(t.banners.diagSettings)}</button>
                        <button type="button" class="btn xs btn-outline" data-action="open-workbench-panel" data-panel="logs">${esc(t.banners.diagLogs)}</button>
                        <button type="button" class="btn xs btn-ghost" data-action="dismiss-diagnostic">${esc(t.banners.diagDismiss)}</button>
                      </div>
                    </div>
                  </div>
                </div>`
              : ""
          }

          <div class="transcript-stage">
            <div class="message-lane">
              <div class="message-scroller" role="log" data-scroller-id="${session.id}" data-scroll-key="scroller-${paneKey}-${session.id}">
                <div class="reading-column">
                  ${(session.messages || [])
                    .map((m) => {
                      const hitKind =
                        m.id === activeMatchId
                          ? "active"
                          : matchedIds.includes(m.id)
                            ? "match"
                            : null
                      return renderMessage(state, t, session, m, hitKind, paneKey)
                    })
                    .join("")}
                </div>
              </div>

              ${
                !isSecondary
                  ? `<div class="jump-pill-wrap composer-scrim ${state.showJumpPill ? "visible" : ""}" data-jump-pill-for="${session.id}">
                      <button type="button" class="jump-pill" data-action="scroll-to-bottom">
                        ${ic("arrowDown", 13)}
                        <span>${esc(t.transcript.jumpToBottom)}</span>
                      </button>
                    </div>`
                  : ""
              }

              ${
                state.msgMultiSelect && !isSecondary
                  ? `<div class="floating-select-bar" data-testid="floating-action-bar">
                      <span class="tabular-nums" style="font-weight:600;margin-right:4px">${esc(t.transcript.multiSelectCount.replace("{n}", String(state.selectedMsgIds.length)))}</span>
                      <button type="button" class="floating-select-btn" data-action="toast" data-msg="${esc(t.transcript.multiCopy)}">${ic("copy", 12)}<span>${esc(t.transcript.multiCopy)}</span></button>
                      <button type="button" class="floating-select-btn" data-action="open-modal" data-modal="branch">${ic("gitBranch", 12)}<span>${esc(t.transcript.multiBranch)}</span></button>
                      <button type="button" class="floating-select-btn" data-action="open-modal" data-modal="export">${ic("share2", 12)}<span>${esc(t.transcript.multiExport)}</span></button>
                      <button type="button" class="floating-select-btn" data-action="exit-msg-multiselect">${ic("x", 12)}<span>${esc(t.transcript.multiCancel)}</span></button>
                    </div>`
                  : ""
              }
            </div>

            ${!isMobile && !isSecondary ? renderConversationTimeline(state, t, session, paneKey) : ""}
          </div>

          ${!isSecondary ? renderPlanApprovalDock(state, t, session) : ""}
          ${renderComposer(state, t, session, { isMobile, isSecondarySplit: isSecondary, paneKey })}
        </div>
      </div>
    `
  }

  return {
    renderChatHeaderIdentity,
    renderInlineChatHeader,
    renderSessionSummaryCard,
    renderChatPane,
    renderWelcomeSurface,
    renderArtifactInlinePreview,
    getMatchedMessageIds,
    getFilteredSlash,
    getFilteredMentions,
  }
})()
