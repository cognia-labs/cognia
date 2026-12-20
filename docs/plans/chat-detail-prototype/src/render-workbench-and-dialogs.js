/* ============================================================================
 * Render Module 3: Right ContextWorkbench Dock (10 Panels) + 6 Interactive Dialogs
 * ============================================================================ */

window.RENDER_WORKBENCH = (function () {
  const esc = (s) => window.escapeHtml(s)

  const PANELS = [
    { id: "artifacts", icon: "library" },
    { id: "changes", icon: "gitCompare" },
    { id: "workspace", icon: "searchCode" },
    { id: "runContext", icon: "listChecks" },
    { id: "sources", icon: "fileSearch" },
    { id: "sidechat", icon: "messagesSquare" },
    { id: "usage", icon: "chartPie" },
    { id: "teamMembers", icon: "users" },
    { id: "memory", icon: "brain" },
    { id: "logs", icon: "activity" },
  ]

  function visibleTabPanels(state) {
    const base = ["artifacts", "changes", "workspace"]
    if (!base.includes(state.workbenchPanel)) base.unshift(state.workbenchPanel)
    return base.map((id) => PANELS.find((p) => p.id === id)).filter(Boolean)
  }

  function renderWorkbenchHeaderContent(state, t) {
    const ic = window.ICONS
    const isFocus = state.workbenchMode === "focus"
    const tabs = visibleTabPanels(state)
    return `
      <div class="workbench-tabs" role="tablist">
        ${tabs
          .map(
            (
              item
            ) => `<button type="button" class="wb-tab ${state.workbenchPanel === item.id ? "active" : ""}" data-action="set-workbench-panel" data-panel="${item.id}" role="tab" aria-selected="${state.workbenchPanel === item.id}">
              ${ic(item.icon, 12)}
              <span>${esc(t.workbench.panels[item.id])}</span>
            </button>`
          )
          .join("")}
      </div>
      <div style="display:inline-flex;align-items:center;gap:1px;flex-shrink:0">
        <button type="button" class="icon-btn xs ${state.workbenchMode === "narrow" ? "active" : ""}" data-action="set-workbench-mode" data-mode="narrow" title="${esc(t.workbench.narrow)}">${ic("panelRight", 13)}</button>
        <button type="button" class="icon-btn xs ${state.workbenchMode === "wide" ? "active" : ""}" data-action="set-workbench-mode" data-mode="wide" title="${esc(t.workbench.wide)}">${ic("rows3", 13)}</button>
        <button type="button" class="icon-btn xs ${isFocus ? "active" : ""}" data-action="set-workbench-mode" data-mode="${isFocus ? "narrow" : "focus"}" title="${esc(t.workbench.focus)}">${ic("focus", 13)}</button>
        <button type="button" class="icon-btn xs" data-action="toggle-workbench" title="${esc(t.workbench.close)}">${ic("x", 14)}</button>
      </div>
    `
  }

  function renderWorkbenchPanelBody(state, t, session) {
    const ic = window.ICONS
    const p = state.workbenchPanel
    const zh = state.lang === "zh"

    if (p === "artifacts") {
      return `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div>
              <div style="font-size:13.5px;font-weight:600">VirtualizerPerfBenchmark.tsx</div>
              <div class="font-mono" style="font-size:11px;color:var(--muted-foreground)">React Component · TypeScript · 86 lines · v${state.artifactVersion}</div>
            </div>
            <div style="display:inline-flex;gap:4px">
              <button type="button" class="btn xs ${state.artifactViewMode === "preview" ? "btn-primary" : "btn-outline"}" data-action="set-artifact-view" data-mode="preview">${ic("eye", 12)}<span>${esc(t.transcript.viewPreview)}</span></button>
              <button type="button" class="btn xs ${state.artifactViewMode === "source" ? "btn-primary" : "btn-outline"}" data-action="set-artifact-view" data-mode="source">${ic("codeXml", 12)}<span>${esc(t.transcript.viewSource)}</span></button>
              <select class="select-native" style="height:24px;font-size:11px" data-change="artifact-version">
                <option value="2" ${state.artifactVersion === 2 ? "selected" : ""}>v2 (latest)</option>
                <option value="1" ${state.artifactVersion === 1 ? "selected" : ""}>v1 (initial)</option>
              </select>
            </div>
          </div>
          <div style="padding:14px;border-radius:12px;border:1px solid var(--border);background:var(--card)">
            ${window.RENDER_CHAT.renderArtifactInlinePreview(state, { title: "VirtualizerPerfBenchmark.tsx" }, true)}
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn sm btn-outline" data-action="copy-text" data-text="${esc(window.CHAT_DATA.ARTIFACT_SOURCE)}">${ic("copy", 13)}<span>${esc(t.transcript.copy)}</span></button>
            <button type="button" class="btn sm btn-outline" data-action="toast" data-msg="Downloaded VirtualizerPerfBenchmark.tsx">${ic("download", 13)}<span>${esc(t.transcript.download)}</span></button>
          </div>
        </div>
      `
    }

    if (p === "changes") {
      const files = window.CHAT_DATA.workbenchFiles.filter((f) => f.changed)
      return `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px">
            <strong>${zh ? "本对话修改的文件" : "Conversation File Changes"} (${files.length})</strong>
            <span class="font-mono"><span style="color:var(--success-ink)">+84</span> <span style="color:var(--destructive)">−21</span></span>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${files
              .map(
                (f, i) => `
              <div style="border:1px solid ${state.highlightedFile === f.path ? "var(--primary)" : "var(--border)"};border-radius:9px;overflow:hidden;background:var(--card)">
                <div style="display:flex;align-items:center;gap:6px;padding:7px 10px;border-bottom:1px solid var(--border-subtle);font-size:11.5px">
                  ${ic("fileDiff", 13)}
                  <span class="font-mono truncate" style="flex:1">${esc(f.path)}</span>
                  <span class="font-mono" style="color:var(--success-ink)">+${f.add}</span>
                  <span class="font-mono" style="color:var(--destructive)">−${f.del}</span>
                </div>
                ${
                  i === 0 || state.highlightedFile === f.path
                    ? `<div class="tool-row-block-body font-mono" style="font-size:11px;max-height:170px">
<span>  const shouldVirtualize = visible.length &gt;= VIRTUALIZE_THRESHOLD</span>
<span class="diff-line-del">- const rows = visible</span>
<span class="diff-line-add">+ const isTailLive = status === 'streaming' &amp;&amp; last?.role === 'assistant'</span>
<span class="diff-line-add">+ const rows = isTailLive ? visible.slice(0, -1) : visible</span>
<span class="diff-line-add">+ const liveTail = isTailLive ? last : null</span>
                      </div>`
                    : ""
                }
              </div>`
              )
              .join("")}
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn sm btn-outline" data-action="open-modal" data-modal="checkpoint">${ic("history", 13)}<span>${zh ? "回滚检查点…" : "Restore checkpoint…"}</span></button>
          </div>
        </div>
      `
    }

    if (p === "workspace") {
      return `
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted-foreground)">
            ${ic("folder", 14)}
            <strong style="color:var(--foreground)">${esc(state.activeWorkspace)}</strong>
            <span class="badge badge-secondary font-mono">${esc(session?.branch || "feat/chat-stream-v2")}</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:3px">
            ${window.CHAT_DATA.workbenchFiles
              .map(
                (
                  f
                ) => `<button type="button" class="menu-item" style="${state.highlightedFile === f.path ? "background:var(--accent);font-weight:600" : ""}" data-action="open-file" data-file="${esc(f.path)}">
                  ${ic("fileCode", 13)}
                  <span class="font-mono truncate" style="flex:1;font-size:11.5px">${esc(f.path)}</span>
                  ${f.changed ? `<span class="badge badge-warning">M</span>` : `<span style="font-size:10.5px;color:var(--muted-foreground)">${esc(f.size)}</span>`}
                </button>`
              )
              .join("")}
          </div>
          ${
            state.highlightedFile
              ? `<div class="sheet-section" style="margin-top:4px;padding:10px 12px">
                  <div class="font-mono" style="font-size:11px;color:var(--muted-foreground)">${esc(state.highlightedFile)}</div>
                  <pre style="margin:0;font-size:11px;line-height:1.5;overflow-x:auto"><code>// Previewing ${esc(state.highlightedFile)}
export const VIRTUALIZE_THRESHOLD = 48
// Live streaming tail renders outside the virtualizer range</code></pre>
                </div>`
              : ""
          }
        </div>
      `
    }

    if (p === "runContext") {
      const steps = session?.planSteps || [
        {
          done: true,
          zh: "定位 ResizeObserver 虚拟化重算瓶颈",
          en: "Isolate ResizeObserver virtualizer thrashing",
        },
        {
          done: true,
          zh: "拆分 conversation-live-tail 渲染通道",
          en: "Split conversation-live-tail rendering lane",
        },
        {
          done: true,
          zh: "运行 message-list 单元测试（14/14）",
          en: "Run message-list unit tests (14/14)",
        },
        {
          done: false,
          zh: "补充 500 条消息 Playwright 压力测试",
          en: "Add 500-msg Playwright stress test",
        },
      ]
      return `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="sheet-section">
            <div class="sheet-section-title">${ic("listTodo", 14)}<span>${zh ? "会话任务清单" : "Session Task Checklist"}</span></div>
            ${steps
              .map(
                (s) => `<div style="display:flex;align-items:flex-start;gap:8px;font-size:12px">
                  <span style="color:${s.done ? "var(--success-ink)" : "var(--muted-foreground)"}">${ic(s.done ? "circleCheck" : "listTodo", 14)}</span>
                  <span style="${s.done ? "text-decoration:line-through;color:var(--muted-foreground)" : ""}">${esc(zh ? s.zh : s.en)}</span>
                </div>`
              )
              .join("")}
          </div>
          <div class="sheet-section">
            <div class="sheet-section-title">${ic("bot", 14)}<span>${zh ? "子代理执行树" : "Subagent Tree"}</span></div>
            <div style="display:flex;align-items:center;gap:8px;font-size:12px">
              <span class="status-dot success"></span>
              <strong>scout</strong>
              <span class="badge badge-secondary">depth 1</span>
              <span class="font-mono" style="margin-left:auto;color:var(--muted-foreground)">12.4k · 2.4s</span>
            </div>
          </div>
        </div>
      `
    }

    if (p === "sources") {
      const allSources =
        (session?.messages || []).flatMap((m) => m.sources || []).length > 0
          ? (session.messages || []).flatMap((m) => m.sources || [])
          : window.CHAT_DATA.sessions[0].messages[2].sources
      return `
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="font-size:12px;font-weight:600">${zh ? "本会话引用与检索来源" : "Session Sources & Grounding"} (${allSources.length})</div>
          ${allSources
            .map(
              (src) => `<div class="sheet-section" style="padding:10px 12px;gap:5px">
                <div style="display:flex;align-items:center;gap:6px">
                  ${ic(src.origin === "Web" ? "externalLink" : src.origin === "Memory" ? "brain" : "fileCode", 13)}
                  <strong style="font-size:12px;flex:1" class="truncate">${esc(src.title)}</strong>
                  <span class="badge badge-secondary">${esc(src.origin)}</span>
                  <span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground)">${esc(src.score)}</span>
                </div>
                <div style="font-size:11.5px;color:var(--muted-foreground)">${esc(zh ? src.snippetZh : src.snippetEn)}</div>
              </div>`
            )
            .join("")}
        </div>
      `
    }

    if (p === "sidechat") {
      return `
        <div style="display:flex;flex-direction:column;gap:10px;height:100%">
          <div style="display:flex;align-items:center;justify-content:space-between">
            <span class="badge badge-info">${ic("gitBranch", 11)}<span>${zh ? "旁支探索线程" : "Aside Exploration Thread"}</span></span>
            <button type="button" class="btn xs btn-outline" data-action="bring-aside-to-main">${ic("cornerUpLeft", 11)}<span>${zh ? "回灌到主对话" : "Bring back to main"}</span></button>
          </div>
          <div style="flex:1;display:flex;flex-direction:column;gap:8px">
            ${state.asideMessages
              .map(
                (
                  am
                ) => `<div style="padding:9px 11px;border-radius:10px;font-size:12px;background:${am.role === "user" ? "var(--muted)" : "var(--card)"};border:1px solid var(--border)">
                  <div style="font-size:10px;color:var(--muted-foreground);margin-bottom:3px">${am.role === "user" ? (zh ? "你" : "You") : "Cognia Aside"}</div>
                  <div>${esc(zh ? am.zh : am.en)}</div>
                </div>`
              )
              .join("")}
          </div>
          <div style="display:flex;gap:6px">
            <input type="text" class="plan-feedback-input" style="flex:1" placeholder="${zh ? "在旁支中追问（回车发送）…" : "Ask in aside (Enter to send)…"}" data-input="aside-draft" value="${esc(state.asideDraft)}" />
            <button type="button" class="btn sm btn-primary" data-action="send-aside">${ic("arrowUp", 13)}</button>
          </div>
        </div>
      `
    }

    if (p === "usage") {
      return `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <div class="sheet-section" style="padding:10px 12px">
              <span style="font-size:11px;color:var(--muted-foreground)">${zh ? "当前上下文" : "Active Context"}</span>
              <strong class="font-mono tabular-nums" style="font-size:18px">${esc(session?.contextUsed || "82.4k")} / ${esc(session?.contextLimit || "200k")}</strong>
            </div>
            <div class="sheet-section" style="padding:10px 12px">
              <span style="font-size:11px;color:var(--muted-foreground)">${zh ? "会话累计费用" : "Session Cost"}</span>
              <strong class="font-mono tabular-nums" style="font-size:18px;color:var(--success-ink)">${esc(session?.cost || "$0.042")}</strong>
            </div>
          </div>
          <div class="sheet-section">
            <div class="sheet-section-title">${ic("chartPie", 14)}<span>${esc(t.composer.contextDetail)}</span></div>
            <div class="segment-bar" style="height:8px">
              ${window.CHAT_DATA.contextSegments.map((s) => `<span style="width:${s.pct}%;background:${s.color}"></span>`).join("")}
            </div>
            ${window.CHAT_DATA.contextSegments
              .map(
                (s) => `<div style="display:flex;align-items:center;gap:8px;font-size:12px">
                  <span style="width:8px;height:8px;border-radius:2px;background:${s.color}"></span>
                  <span style="flex:1;color:var(--muted-foreground)">${esc(zh ? s.labelZh : s.labelEn)}</span>
                  <span class="font-mono tabular-nums">${esc(s.tokens)} (${s.pct}%)</span>
                </div>`
              )
              .join("")}
          </div>
        </div>
      `
    }

    if (p === "teamMembers") {
      const members = window.CHAT_DATA.sessions.find((s) => s.id === "sess-team").teamMembers
      return `
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="font-size:12px;font-weight:600">${zh ? "协作室智能体成员" : "Team Room Agents"} (${members.length})</div>
          ${members
            .map(
              (
                m
              ) => `<div class="sheet-section" style="padding:10px 12px;flex-direction:row;align-items:center">
                <span class="avatar-badge md circle" style="background:${m.color}">${esc(m.glyph)}</span>
                <div style="flex:1;min-width:0">
                  <div style="font-size:12.5px;font-weight:600">@${esc(m.name)}</div>
                  <div style="font-size:11px;color:var(--muted-foreground)">${esc(zh ? m.roleZh : m.roleEn)}</div>
                  <div class="font-mono" style="font-size:10px;color:var(--muted-foreground);margin-top:2px">${esc(m.model)}</div>
                </div>
                <button type="button" class="btn xs btn-outline" data-action="insert-prefix" data-pane-session="${session?.id || ""}" data-prefix="@${esc(m.name)} ">@</button>
              </div>`
            )
            .join("")}
        </div>
      `
    }

    if (p === "memory") {
      return `
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="font-size:12px;font-weight:600">${zh ? "本会话召回的持久记忆" : "Recalled Persistent Memories"}</div>
          <div class="sheet-section" style="padding:10px 12px">
            <div style="display:flex;align-items:center;gap:6px"><span class="badge badge-info">project</span><strong style="font-size:12px">ADR-0270 Chrome Budget</strong></div>
            <div style="font-size:11.5px;color:var(--muted-foreground)">${zh ? "常驻外框上限 32 个控件，面板开关唯一入口在 TitleBar Views 菜单。" : "32 permanent controls ceiling; panel visibility lives in TitleBar Views menu."}</div>
          </div>
          <div class="sheet-section" style="padding:10px 12px">
            <div style="display:flex;align-items:center;gap:6px"><span class="badge badge-success">convention</span><strong style="font-size:12px">Static Export Invariant</strong></div>
            <div style="font-size:11.5px;color:var(--muted-foreground)">${zh ? "永远不要移除 next.config.ts 的 output: export；out/ 同时服务 Web、Tauri 与 Capacitor。" : "Never remove output: export; out/ feeds Web, Tauri, and Capacitor."}</div>
          </div>
        </div>
      `
    }

    return `
      <div style="display:flex;flex-direction:column;gap:6px" class="font-mono">
        <div style="font-size:11.5px;color:var(--muted-foreground)">[14:19:02.114] <span style="color:var(--info-ink)">INFO</span> pii.gate hasNoLeakingPii=true (0 redactions)</div>
        <div style="font-size:11.5px;color:var(--muted-foreground)">[14:19:02.408] <span style="color:var(--info-ink)">INFO</span> sidecar.turn started model=claude-sonnet-4-5 effort=ultracode</div>
        <div style="font-size:11.5px;color:var(--muted-foreground)">[14:19:04.512] <span style="color:var(--success-ink)">TOOL</span> edit components/chat/message-list.tsx (+38 -14)</div>
        <div style="font-size:11.5px;color:var(--muted-foreground)">[14:19:06.890] <span style="color:var(--success-ink)">TOOL</span> bash jest message-list.test.tsx exit=0</div>
        <div style="font-size:11.5px;color:var(--muted-foreground)">[14:19:08.522] <span style="color:var(--success-ink)">DONE</span> turn settled tokens=46020 cost=$0.042</div>
      </div>
    `
  }

  function renderWorkbenchDock(state, t, session) {
    const ic = window.ICONS
    if (!state.workbenchOpen) return ""

    const isFocus = state.workbenchMode === "focus"
    const projectedIntoTitleBar =
      state.shell === "tauri" && !isFocus && state.scenario !== "welcome"
    const widthStyle = isFocus ? "" : `width:${state.workbenchWidth}px`

    return `
      ${!isFocus ? `<div class="resize-handle" data-resize="workbench" title="Drag to resize workbench"></div>` : ""}
      <section class="workbench-dock ${isFocus ? "focus-takeover" : ""}" style="${widthStyle}" data-testid="context-workbench">
        <nav class="workbench-rail" aria-label="Workbench panels">
          ${PANELS.map(
            (
              item
            ) => `<button type="button" class="wb-rail-btn ${state.workbenchPanel === item.id ? "active" : ""}" data-action="set-workbench-panel" data-panel="${item.id}" title="${esc(t.workbench.panels[item.id])}">
              ${ic(item.icon, 16)}
            </button>`
          ).join("")}
        </nav>

        <div class="workbench-main">
          ${
            !projectedIntoTitleBar
              ? `<header class="workbench-header" data-testid="context-workbench-header">${renderWorkbenchHeaderContent(state, t)}</header>`
              : ""
          }
          <div class="workbench-content" data-scroll-key="workbench-content">
            ${renderWorkbenchPanelBody(state, t, session)}
          </div>
        </div>
      </section>
    `
  }

  /* ---------- Interactive Modals & Sheets (all 7 CommandPalette scopes + controlled forms!) ---------- */
  function renderModals(state, t, session) {
    if (!state.activeModal) return ""
    const ic = window.ICONS
    const zh = state.lang === "zh"

    if (state.activeModal === "command-palette") {
      const q = (state.cmdQuery || "").trim().toLowerCase()
      const matchedSessions = state.sessions.filter(
        (s) => !q || `${s.titleZh} ${s.titleEn} ${s.branch}`.toLowerCase().includes(q)
      )
      const matchedMessages = state.sessions
        .flatMap((s) =>
          (s.messages || [])
            .filter((m) => !m.type)
            .map((m) => {
              const text =
                m.role === "user"
                  ? (zh ? m.variantsZh : m.variantsEn)[m.branchIndex ?? 0] || ""
                  : (zh ? m.markdownZh : m.markdownEn || "").replace(/<[^>]+>/g, " ").trim()
              return {
                sessionId: s.id,
                sessionTitle: zh ? s.titleZh : s.titleEn,
                msgId: m.id,
                time: m.time,
                text,
              }
            })
            .filter((x) => !q || x.text.toLowerCase().includes(q))
        )
        .slice(0, 6)
      const matchedCmds = window.CHAT_DATA.slashCommands.filter(
        (c) => !q || `${c.cmd} ${c.descZh} ${c.descEn}`.toLowerCase().includes(q)
      )
      const matchedPages = window.CHAT_DATA.palettePages.filter(
        (p) => !q || `${p.titleZh} ${p.titleEn} ${p.path}`.toLowerCase().includes(q)
      )
      const matchedPeople = window.CHAT_DATA.palettePeople.filter(
        (p) => !q || `${p.name} ${p.role}`.toLowerCase().includes(q)
      )
      const matchedLibrary = window.CHAT_DATA.paletteLibrary.filter(
        (l) => !q || `${l.name} ${l.meta}`.toLowerCase().includes(q)
      )

      const s = state.cmdScope
      return `
        <div class="modal-backdrop" data-action="close-modal">
          <div class="modal-dialog wide" data-stop-prop="1" data-testid="command-palette">
            <div class="trigger-pop-header" style="padding:10px 14px">
              ${ic("search", 16)}
              <input type="text" style="flex:1;border:none;background:transparent;font-size:13.5px;outline:none" placeholder="${esc(t.dialogs.cmdPlaceholder)}" value="${esc(state.cmdQuery)}" data-input="cmd-query" autofocus />
              <span class="kbd">ESC</span>
            </div>
            <div class="cmd-scope-tabs" role="tablist">
              ${t.dialogs.cmdScopes
                .map(
                  (label, i) =>
                    `<button type="button" class="cmd-scope-tab ${s === i ? "active" : ""}" data-action="set-cmd-scope" data-idx="${i}">${esc(label)}</button>`
                )
                .join("")}
            </div>
            <div class="modal-body" style="padding:8px 10px;gap:6px;max-height:380px">
              ${
                s === 0 || s === 1
                  ? `<div class="trigger-group-title">${esc(t.sidebar.title)}</div>` +
                    matchedSessions
                      .map(
                        (
                          row
                        ) => `<button type="button" class="trigger-item" data-action="select-session-from-cmd" data-session-id="${row.id}">
                          ${ic("messageSquare", 14)}
                          <span class="truncate" style="flex:1">${esc(zh ? row.titleZh : row.titleEn)}</span>
                          <span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground)">${esc(row.branch)}</span>
                        </button>`
                      )
                      .join("")
                  : ""
              }
              ${
                s === 2
                  ? `<div class="trigger-group-title">${zh ? "消息内容" : "Messages"}</div>` +
                    matchedMessages
                      .map(
                        (
                          m
                        ) => `<button type="button" class="trigger-item" data-action="select-session-from-cmd" data-session-id="${m.sessionId}">
                          ${ic("scrollText", 14)}
                          <div style="flex:1;min-width:0">
                            <div class="truncate" style="font-size:12px">${esc(m.text.slice(0, 72))}</div>
                            <div style="font-size:10.5px;color:var(--muted-foreground)">${esc(m.sessionTitle)} · ${esc(m.time)}</div>
                          </div>
                        </button>`
                      )
                      .join("")
                  : ""
              }
              ${
                s === 0 || s === 3
                  ? `<div class="trigger-group-title">${zh ? "斜杠命令" : "Commands"}</div>` +
                    matchedCmds
                      .map(
                        (
                          c
                        ) => `<button type="button" class="trigger-item" data-action="run-cmd-from-palette" data-cmd="${esc(c.cmd)}">
                          ${ic("terminal", 14)}
                          <span class="font-mono" style="font-weight:600;min-width:86px">${esc(c.cmd)}</span>
                          <span class="truncate" style="font-size:12px;color:var(--muted-foreground)">${esc(zh ? c.descZh : c.descEn)}</span>
                        </button>`
                      )
                      .join("")
                  : ""
              }
              ${
                s === 4
                  ? `<div class="trigger-group-title">${zh ? "页面导航" : "Pages"}</div>` +
                    matchedPages
                      .map(
                        (
                          p
                        ) => `<button type="button" class="trigger-item" data-action="toast" data-msg="Navigate → ${esc(p.path)}">
                          ${ic("layoutDashboard", 14)}
                          <span style="flex:1">${esc(zh ? p.titleZh : p.titleEn)}</span>
                          <span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground)">${esc(p.path)}</span>
                        </button>`
                      )
                      .join("")
                  : ""
              }
              ${
                s === 5
                  ? `<div class="trigger-group-title">${zh ? "成员与智能体" : "People & Agents"}</div>` +
                    matchedPeople
                      .map(
                        (
                          p
                        ) => `<button type="button" class="trigger-item" data-action="toast" data-msg="${esc(p.name)}">
                          <span class="avatar-badge sm circle" style="background:${p.color}">${esc(p.glyph)}</span>
                          <span style="flex:1;font-weight:500">${esc(p.name)}</span>
                          <span style="font-size:11px;color:var(--muted-foreground)">${esc(p.role)}</span>
                        </button>`
                      )
                      .join("")
                  : ""
              }
              ${
                s === 6
                  ? `<div class="trigger-group-title">${zh ? "产物、记忆与技能" : "Artifacts, Memories & Skills"}</div>` +
                    matchedLibrary
                      .map(
                        (
                          l
                        ) => `<button type="button" class="trigger-item" data-action="open-workbench-panel" data-panel="artifacts">
                          ${ic("library", 14)}
                          <span style="flex:1;font-weight:500">${esc(l.name)}</span>
                          <span class="badge badge-secondary">${esc(l.meta)}</span>
                        </button>`
                      )
                      .join("")
                  : ""
              }
            </div>
          </div>
        </div>
      `
    }

    if (state.activeModal === "session-settings") {
      return `
        <div class="sheet-backdrop" data-action="close-modal">
          <div class="sheet-drawer" data-stop-prop="1" data-testid="session-settings-sheet">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${esc(t.dialogs.settingsTitle)}</h2>
                <p class="modal-desc">${esc(t.dialogs.settingsDesc)}</p>
              </div>
              <button type="button" class="icon-btn sm" data-action="close-modal">${ic("x", 16)}</button>
            </div>
            <div class="modal-body">
              <div class="sheet-section">
                <div class="sheet-section-title">${ic("sparkles", 14)}<span>${zh ? "模型与运行时" : "Model & Runtime"}</span></div>
                <div class="field-row">
                  <span>${esc(t.composer.model)}</span>
                  <select class="select-native" data-change="settings-model">
                    ${window.CHAT_DATA.models
                      .map(
                        (m) =>
                          `<option value="${m.id}" ${session?.model === m.id ? "selected" : ""}>${esc(m.name)}</option>`
                      )
                      .join("")}
                  </select>
                </div>
                <div class="field-row">
                  <span>${esc(t.composer.effort)}</span>
                  <select class="select-native" data-change="settings-effort">
                    ${window.CHAT_DATA.efforts
                      .map(
                        (e) =>
                          `<option value="${e.id}" ${session?.effort === e.id ? "selected" : ""}>${esc(zh ? e.labelZh : e.labelEn)}</option>`
                      )
                      .join("")}
                  </select>
                </div>
                <div class="field-row">
                  <span>${zh ? "权限模式" : "Permission Mode"}</span>
                  <select class="select-native" data-change="settings-perm">
                    <option value="default" ${session?.permissionMode === "default" ? "selected" : ""}>${esc(t.composer.permDefault)}</option>
                    <option value="acceptEdits" ${session?.permissionMode === "acceptEdits" ? "selected" : ""}>${esc(t.composer.permAcceptEdits)}</option>
                    <option value="plan" ${session?.permissionMode === "plan" ? "selected" : ""}>${esc(t.composer.permPlan)}</option>
                  </select>
                </div>
              </div>

              <div class="sheet-section">
                <div class="sheet-section-title">${ic("slidersHorizontal", 14)}<span>${zh ? "消息排版覆盖 (ADR-0218)" : "Message Display Overrides (ADR-0218)"}</span></div>
                <div class="field-row">
                  <span>${zh ? "气泡风格" : "Layout Style"}</span>
                  <select class="select-native" data-change="msg-display">
                    <option value="default" ${state.msgDisplay === "default" ? "selected" : ""}>${zh ? "默认（用户气泡 + 助手平铺）" : "Default (Flat prose)"}</option>
                    <option value="bubbles" ${state.msgDisplay === "bubbles" ? "selected" : ""}>${zh ? "双边气泡" : "Bubbles"}</option>
                    <option value="cards" ${state.msgDisplay === "cards" ? "selected" : ""}>${zh ? "卡片布局" : "Cards"}</option>
                  </select>
                </div>
                <div class="field-row">
                  <span>${zh ? "正文字号" : "Text Size"}</span>
                  <select class="select-native" data-change="chat-text-size">
                    <option value="sm" ${state.chatTextSize === "sm" ? "selected" : ""}>Small (13px)</option>
                    <option value="md" ${state.chatTextSize === "md" ? "selected" : ""}>Default (14px)</option>
                    <option value="lg" ${state.chatTextSize === "lg" ? "selected" : ""}>Large (15.5px)</option>
                  </select>
                </div>
                <div class="field-row">
                  <span>${zh ? "界面密度" : "Density"}</span>
                  <select class="select-native" data-change="density">
                    <option value="compact" ${state.density === "compact" ? "selected" : ""}>Compact</option>
                    <option value="comfortable" ${state.density === "comfortable" ? "selected" : ""}>Comfortable</option>
                    <option value="spacious" ${state.density === "spacious" ? "selected" : ""}>Spacious</option>
                  </select>
                </div>
              </div>

              <div class="sheet-section">
                <div class="sheet-section-title">${ic("folder", 14)}<span>${zh ? "执行工作区与沙箱" : "Workspace & Sandbox"}</span></div>
                <div class="field-row"><span>Workspace</span><span class="font-mono" style="font-size:11.5px">~/Project/${esc(state.activeWorkspace)}</span></div>
                <div class="field-row"><span>Git Branch</span><span class="badge badge-secondary font-mono">${esc(session?.branch || "feat/chat-stream-v2")}</span></div>
                <div class="field-row"><span>Sandbox</span><span class="badge badge-success">OS Seatbelt</span></div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn sm btn-outline" data-action="open-modal" data-modal="branch">${ic("gitBranch", 13)}<span>${esc(t.dialogs.branchTitle)}</span></button>
              <button type="button" class="btn sm btn-outline" data-action="open-modal" data-modal="export">${ic("share2", 13)}<span>${esc(t.titleBar.shareExport)}</span></button>
              <button type="button" class="btn sm btn-primary" data-action="close-modal">${esc(t.dialogs.confirm)}</button>
            </div>
          </div>
        </div>
      `
    }

    if (state.activeModal === "export") {
      const showThemes = state.exportFormat === "html" || state.exportFormat === "animated"
      return `
        <div class="modal-backdrop" data-action="close-modal">
          <div class="modal-dialog wide" data-stop-prop="1" data-testid="export-dialog">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${esc(t.dialogs.exportTitle)}</h2>
                <p class="modal-desc">${esc(t.dialogs.exportDesc)}</p>
              </div>
              <button type="button" class="icon-btn sm" data-action="close-modal">${ic("x", 16)}</button>
            </div>
            <div class="modal-body">
              <div class="field-row">
                <strong>${zh ? "导出格式" : "Format"}</strong>
                <select class="select-native" style="min-width:220px" data-change="export-format">
                  <option value="markdown" ${state.exportFormat === "markdown" ? "selected" : ""}>Markdown (.md)</option>
                  <option value="html" ${state.exportFormat === "html" ? "selected" : ""}>Styled HTML (.html)</option>
                  <option value="animated" ${state.exportFormat === "animated" ? "selected" : ""}>Animated Replay HTML</option>
                  <option value="json" ${state.exportFormat === "json" ? "selected" : ""}>Structured JSON (.json)</option>
                  <option value="jsonl" ${state.exportFormat === "jsonl" ? "selected" : ""}>JSONL Dataset (.jsonl)</option>
                  <option value="text" ${state.exportFormat === "text" ? "selected" : ""}>Plain Text (.txt)</option>
                </select>
              </div>
              ${
                showThemes
                  ? `<div class="sheet-section">
                      <div class="sheet-section-title">${zh ? "HTML 主题预设" : "HTML Theme Gallery"}</div>
                      <div style="display:flex;gap:6px;flex-wrap:wrap">
                        ${["arknights", "github", "notion", "paper", "terminal"]
                          .map(
                            (th) =>
                              `<button type="button" class="btn xs ${state.exportTheme === th ? "btn-primary" : "btn-outline"}" data-action="set-export-theme" data-theme="${th}">${th}</button>`
                          )
                          .join("")}
                      </div>
                    </div>`
                  : ""
              }
              <div class="sheet-section">
                <label class="field-row"><input type="checkbox" ${state.exportIncludeMeta ? "checked" : ""} data-change="export-meta" /> <span style="flex:1">${zh ? "包含模型与工具调用元数据" : "Include metadata & tool traces"}</span></label>
                <label class="field-row"><input type="checkbox" ${state.exportIncludeTime ? "checked" : ""} data-change="export-time" /> <span style="flex:1">${zh ? "包含消息时间戳" : "Include timestamps"}</span></label>
                <label class="field-row"><input type="checkbox" ${state.exportIncludeTokens ? "checked" : ""} data-change="export-tokens" /> <span style="flex:1">${zh ? "包含 Token 用量与费用" : "Include token usage & cost"}</span></label>
                ${
                  state.exportFormat === "jsonl"
                    ? `<label class="field-row"><input type="checkbox" ${state.exportIncludeBranches ? "checked" : ""} data-change="export-branches" /> <span style="flex:1">${zh ? "包含所有历史分支变体" : "Include all branch variants"}</span></label>`
                    : ""
                }
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn sm btn-outline" data-action="toast" data-msg="${zh ? "已复制公开分享链接" : "Share link copied"}">${ic("link", 13)}<span>${zh ? "生成分享链接" : "Share Link"}</span></button>
              <button type="button" class="btn sm btn-outline" data-action="toast" data-msg="${zh ? "已导出交互页" : "Interactive page exported"}">${ic("layoutDashboard", 13)}<span>${zh ? "交互页" : "Interactive Page"}</span></button>
              <button type="button" class="btn sm btn-primary" data-action="confirm-export">${ic("download", 13)}<span>${esc(t.dialogs.exportBtn)}</span></button>
            </div>
          </div>
        </div>
      `
    }

    if (state.activeModal === "branch") {
      return `
        <div class="modal-backdrop" data-action="close-modal">
          <div class="modal-dialog" data-stop-prop="1" data-testid="branch-dialog">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${esc(t.dialogs.branchTitle)}</h2>
                <p class="modal-desc">${esc(t.dialogs.branchDesc)}</p>
              </div>
              <button type="button" class="icon-btn sm" data-action="close-modal">${ic("x", 16)}</button>
            </div>
            <div class="modal-body">
              <div style="display:flex;flex-direction:column;gap:6px" role="radiogroup">
                <strong style="font-size:12px">${zh ? "分支去向" : "Destination"}</strong>
                <button type="button" role="radio" aria-checked="${state.branchDest === "session"}" class="radio-card-btn ${state.branchDest === "session" ? "selected" : ""}" data-action="set-branch-dest" data-dest="session">
                  <span class="radio-dot"></span>
                  <div><strong>${zh ? "新建独立对话（并在右侧分屏打开）" : "New standalone conversation (split pane)"}</strong><div style="font-size:11.5px;color:var(--muted-foreground)">${zh ? "出现在左侧对话栏，适合打算长期保留的方向。" : "Appears in sidebar; best for lasting directions."}</div></div>
                </button>
                <button type="button" role="radio" aria-checked="${state.branchDest === "aside"}" class="radio-card-btn ${state.branchDest === "aside" ? "selected" : ""}" data-action="set-branch-dest" data-dest="aside">
                  <span class="radio-dot"></span>
                  <div><strong>${zh ? "作为右侧工作台的旁支线程 (Aside)" : "As an Aside thread in the right workbench"}</strong><div style="font-size:11.5px;color:var(--muted-foreground)">${zh ? "停靠在本线程旁边，探索完成后可一键回灌主对话。" : "Stays beside this chat; bring conclusions back anytime."}</div></div>
                </button>
              </div>
              <div style="display:flex;flex-direction:column;gap:6px">
                <strong style="font-size:12px">${zh ? "上下文方式" : "Branch Mode"}</strong>
                <div style="display:flex;gap:8px">
                  <button type="button" class="btn sm ${state.branchMode === "direct" ? "btn-primary" : "btn-outline"}" style="flex:1" data-action="set-branch-mode" data-mode="direct">${zh ? "直接复制" : "Direct copy"}</button>
                  <button type="button" class="btn sm ${state.branchMode === "summary" ? "btn-primary" : "btn-outline"}" style="flex:1" data-action="set-branch-mode" data-mode="summary">${zh ? "总结后分支" : "Summarize & branch"}</button>
                </div>
                ${
                  state.branchMode === "summary"
                    ? `<textarea rows="3" data-input="branch-summary" style="width:100%;border:1px solid var(--input);border-radius:8px;background:var(--background);padding:8px;font-size:12px">${esc(state.branchSummaryDraft)}</textarea>`
                    : ""
                }
              </div>
              <div class="field-row">
                <strong style="font-size:12px">${zh ? "工作状态策略" : "Working Set Policy"}</strong>
                <select class="select-native" data-change="branch-working-set">
                  <option value="as-of" ${state.branchWorkingSet === "as-of" ? "selected" : ""}>${zh ? "沿用分支位置的历史状态" : "Historical state at branch point"}</option>
                  <option value="current" ${state.branchWorkingSet === "current" ? "selected" : ""}>${zh ? "沿用当前工作状态" : "Current working state"}</option>
                  <option value="initial" ${state.branchWorkingSet === "initial" ? "selected" : ""}>${zh ? "从空白状态开始" : "Start fresh"}</option>
                </select>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn sm btn-outline" data-action="close-modal">${esc(t.dialogs.cancel)}</button>
              <button type="button" class="btn sm btn-primary" data-action="confirm-branch">${ic("gitBranch", 13)}<span>${zh ? "创建分支" : "Create Branch"}</span></button>
            </div>
          </div>
        </div>
      `
    }

    if (state.activeModal === "checkpoint") {
      return `
        <div class="modal-backdrop" data-action="close-modal">
          <div class="modal-dialog" data-stop-prop="1" data-testid="checkpoint-dialog">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${esc(t.dialogs.checkpointTitle)}</h2>
                <p class="modal-desc">${esc(t.dialogs.checkpointDesc)}</p>
              </div>
              <button type="button" class="icon-btn sm" data-action="close-modal">${ic("x", 16)}</button>
            </div>
            <div class="modal-body">
              <div style="padding:10px 12px;border-radius:8px;background:var(--muted);font-size:12px;display:flex;flex-direction:column;gap:6px">
                <div style="display:flex;align-items:center;gap:6px"><span class="badge badge-warning">MODIFIED</span><span class="font-mono">components/chat/message-list.tsx</span><span class="font-mono" style="margin-left:auto;color:var(--destructive)">−38 +14</span></div>
                <div style="display:flex;align-items:center;gap:6px"><span class="badge badge-warning">MODIFIED</span><span class="font-mono">components/chat/message-parts/turn-process-fold.tsx</span><span class="font-mono" style="margin-left:auto;color:var(--destructive)">−24 +5</span></div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn sm btn-outline" data-action="close-modal">${esc(t.dialogs.cancel)}</button>
              <button type="button" class="btn sm btn-danger-outline" data-action="confirm-checkpoint">${ic("history", 13)}<span>${zh ? "确认恢复文件" : "Restore Files"}</span></button>
            </div>
          </div>
        </div>
      `
    }

    if (state.activeModal === "enhance") {
      const enhancedZh =
        "请基于当前工作区代码，按「根因定位 → 最小改动实现 → 单元测试与回归验证」三步完成优化，并输出修改前后的量化性能指标对比。"
      const enhancedEn =
        "Based on the active workspace, execute in 3 steps: (1) root-cause diagnosis, (2) minimal patch, (3) co-located unit tests + before/after benchmark table."
      return `
        <div class="modal-backdrop" data-action="close-modal">
          <div class="modal-dialog" data-stop-prop="1">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">${esc(t.dialogs.enhanceTitle)}</h2>
                <p class="modal-desc">${esc(t.dialogs.enhanceDesc)}</p>
              </div>
              <button type="button" class="icon-btn sm" data-action="close-modal">${ic("x", 16)}</button>
            </div>
            <div class="modal-body">
              <div class="sheet-section">
                <div class="sheet-section-title">${ic("wandSparkles", 14)}<span>${zh ? "优化后的提示词预览" : "Enhanced Prompt Preview"}</span></div>
                <div style="font-size:12.5px;line-height:1.55">${esc(zh ? enhancedZh : enhancedEn)}</div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn sm btn-outline" data-action="close-modal">${esc(t.dialogs.cancel)}</button>
              <button type="button" class="btn sm btn-primary" data-action="apply-enhanced-prompt" data-text="${esc(zh ? enhancedZh : enhancedEn)}">${esc(t.dialogs.apply)}</button>
            </div>
          </div>
        </div>
      `
    }

    return ""
  }

  return {
    renderWorkbenchDock,
    renderWorkbenchHeaderContent,
    renderWorkbenchPanelBody,
    renderModals,
  }
})()
