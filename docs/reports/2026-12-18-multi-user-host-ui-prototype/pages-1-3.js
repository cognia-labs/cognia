/* v3 Pages 01, 02, 03 + Shared Cognia Chrome Helpers (DevicesShell, SettingsShell, 6-Scenario Engine) */

window.PAGE_RENDERERS = window.PAGE_RENDERERS || {}

window.pin = function (code, text, extraClass) {
  return `<span class="issue-pin ${extraClass || ""}" data-issue-pin="${code}">${code} · ${text}</span>`
}

window.renderScenarioStrip = function (state, messages) {
  const sc = state.scenario || "normal"
  const msg = (messages && messages[sc]) || ""
  const pills = window.SCENARIOS.map(
    (s) =>
      `<button type="button" class="sc-pill ${sc === s.id ? "active" : ""}" data-act="set-scenario" data-val="${s.id}">${s.short}</button>`
  ).join("")
  if (sc === "normal") {
    return `<div class="scenario-bar"><span class="muted">场景态验证：<strong>① 正常稳态</strong>${msg ? ` · ${msg}` : ""}</span><div class="sc-pills">${pills}</div></div>`
  }
  return `<div class="scenario-bar sc-${sc}"><span><strong>${window.SCENARIOS.find((s) => s.id === sc).label}</strong>${msg ? ` — ${msg}` : ""}</span><div class="sc-pills">${pills}</div></div>`
}

window.renderModeCompare = function (singleRows, orgRows) {
  return `
    <div class="mode-cmp">
      <div class="mode-cmp-box">
        <div class="row-between">
          <strong class="text-xs">${ICONS.laptop} 个人单人模式（single-user · 本机 / 个人 Host）</strong>
          <span class="badge badge-secondary">ADR-0224 保留</span>
        </div>
        <div class="col-sm text-xs">
          ${singleRows.map(([k, v]) => `<div class="fact-row"><span class="fk">${k}</span><span class="fv">${v}</span></div>`).join("")}
        </div>
      </div>
      <div class="mode-cmp-box org">
        <div class="row-between">
          <strong class="text-xs">${ICONS.server} 组织多租户模式（multi-tenant · org-host-bj-01）</strong>
          <span class="badge badge-info">强隔离下限</span>
        </div>
        <div class="col-sm text-xs">
          ${orgRows.map(([k, v]) => `<div class="fact-row"><span class="fk">${k}</span><span class="fv">${v}</span></div>`).join("")}
        </div>
      </div>
    </div>
  `
}

/* Shared Authentic SettingsShell (Left Grouped SettingsSidebar + Right Detail Pane) */
window.renderSettingsShell = function ({
  activeNav,
  headerTitle,
  headerDesc,
  headerBadges,
  headerRight,
  bodyHtml,
  state,
  scenarioMsgs,
}) {
  const navGroups = [
    {
      label: "组织与身份",
      items: [
        { id: "org-people", label: "组织成员与封存", icon: "users", page: 8 },
        { id: "org-workspaces", label: "组织工作区与权限", icon: "folder", page: 8, sub: "shared" },
        { id: "account", label: "本地账户与切换屏障", icon: "key", page: 9, sub: "account" },
      ],
    },
    {
      label: "沙箱与计算",
      items: [
        { id: "sandbox", label: "沙箱执行策略与层级", icon: "shield", page: 10, sub: "sandbox" },
        {
          id: "remote-sandboxes",
          label: "远端沙箱提供方池",
          icon: "cloud",
          page: 10,
          sub: "remote",
        },
        { id: "computer-use", label: "托管云电脑与本地 CUA", icon: "box", page: 6 },
      ],
    },
    {
      label: "协作与数据治理",
      items: [
        { id: "companion", label: "协作平面与工作区根", icon: "radio", page: 11, sub: "companion" },
        { id: "data", label: "凭据盘点与分区备份", icon: "database", page: 11, sub: "data" },
      ],
    },
    {
      label: "无人值守与连接器",
      items: [
        {
          id: "connections",
          label: "IM 连接器与委派授权",
          icon: "plug",
          page: 12,
          sub: "connections",
        },
        { id: "scheduler", label: "定时任务与服务主体", icon: "clock", page: 12, sub: "scheduler" },
      ],
    },
  ]

  return `
    ${state && state.mode === "after" ? window.renderScenarioStrip(state, scenarioMsgs) : ""}
    <div class="fph">
      <div class="fph-row1">
        <div class="fph-left">
          <div class="fph-icon">${ICONS.settings}</div>
          <div>
            <h1 class="fph-title">${headerTitle} ${headerBadges || ""}</h1>
            <p class="fph-desc">${headerDesc}</p>
          </div>
        </div>
        <div class="fph-right">${headerRight || ""}</div>
      </div>
    </div>
    <div class="settings-shell">
      <aside class="settings-nav" aria-label="设置分组导航">
        ${navGroups
          .map(
            (g) => `
          <div class="settings-nav-group">
            <div class="settings-nav-group-label">${g.label}</div>
            ${g.items
              .map(
                (it) => `
              <button type="button" class="settings-nav-item ${activeNav === it.id ? "active" : ""}" data-nav-settings="${it.page}:${it.sub || ""}">
                ${ICONS[it.icon]}<span>${it.label}</span>
              </button>`
              )
              .join("")}
          </div>`
          )
          .join("")}
      </aside>
      <div class="settings-detail">${bodyHtml}</div>
    </div>
  `
}

/* Shared Authentic /devices Shell (FeaturePageHeader + Grouped DeviceListPane + DeviceHero + Jump Nav) */
window.renderDevicesShell = function ({
  activeDevice,
  activeSection,
  isAfter,
  bodyHtml,
  state,
  scenarioMsgs,
  noticesHtml,
}) {
  const sc = (state && state.scenario) || "normal"
  const devMeta = {
    "org-host-bj": {
      name: "org-host-bj-01",
      kindBadge: isAfter ? "multi-tenant · Acme 独立域" : "常驻主机",
      status: isAfter && sc === "offline-revoked" ? "已失联 · 冻结新增" : "已连接",
      statusCls: isAfter && sc === "offline-revoked" ? "badge-destructive" : "badge-success",
      plate: "plate-remote",
      icon: ICONS.server,
      sub: "https://host-bj-01.acme.internal · v0.20.1 · Ubuntu 24.04 · 16c / 32 GiB",
    },
    "iphone-alice": {
      name: "成员 A 的 iPhone 16",
      kindBadge: "受限设备",
      status: "在线 · WAN 自动",
      statusCls: "badge-success",
      plate: "plate-paired",
      icon: ICONS.smartphone,
      sub: "iOS v0.20.1 · 指纹 fp:8a1c…49e2 · 上次联系：2 分钟前",
    },
    "mac-local": {
      name: "MacBook Pro (本机)",
      kindBadge: isAfter ? "single-user · 本机" : "本机",
      status: "在线",
      statusCls: "badge-success",
      plate: "plate-local",
      icon: ICONS.laptop,
      sub: "macOS arm64 · v0.20.1 · 本地运行时 (client.local)",
    },
  }[activeDevice]

  const jumpTabs = isAfter
    ? [
        { id: "overview", label: "能力证明 (5)", page: 3 },
        { id: "secrets", label: "密钥/运行时/系统", page: 3, sub: "infra" },
        { id: "org-models", label: "配额与管控", page: 5 },
        { id: "sandbox", label: "专属云桌面", page: 6 },
        { id: "grants", label: "授权账本与设备", page: 4 },
      ]
    : [
        { id: "overview", label: "常驻任务", page: 3 },
        { id: "secrets", label: "密钥/运行时/系统", page: 3, sub: "infra" },
        { id: "org-models", label: "组织模型", page: 5 },
        { id: "sandbox", label: "沙箱连接", page: 6 },
        { id: "access", label: "访问授权", page: 4 },
        { id: "remote-desktop", label: "远程桌面", page: 7 },
      ]

  return `
    ${isAfter && state ? window.renderScenarioStrip(state, scenarioMsgs) : ""}
    <div class="fph">
      <div class="fph-row1">
        <div class="fph-left">
          <div class="fph-icon">${ICONS.server}</div>
          <div>
            <h1 class="fph-title">设备</h1>
            <p class="fph-desc">此账户可触达的每一台机器：它能做什么，以及在这里被允许做什么。</p>
          </div>
        </div>
        <div class="fph-right">
          <span class="text-xs muted">4 台中 ${isAfter && sc === "offline-revoked" ? "2" : "3"} 台在线</span>
          <button class="btn btn-ghost btn-icon" title="刷新">${ICONS.refresh}</button>
          <div class="${isAfter ? "" : "issue-target"}" style="display:inline-flex;">
            ${isAfter ? "" : pin("P3-3", "配对后切 Host 弹窗消失", "pin-below")}
            <button class="btn btn-outline btn-sm">${ICONS.server} org-host-bj-01 ${ICONS.chevronDown}</button>
          </div>
          <span class="badge badge-warning">● 1 台需要处理</span>
          <button class="btn btn-outline btn-sm">添加主机</button>
          <button class="btn btn-primary btn-sm">${ICONS.smartphone} 配对设备</button>
        </div>
      </div>
    </div>

    ${noticesHtml || ""}

    <div class="split">
      <aside class="pane-left" style="width:248px;">
        <div class="dev-rail-head">
          <input class="input input-sm input-soft" placeholder="搜索设备" />
          <div class="dev-filter-pills">
            <span class="dev-pill active">全部 4</span>
            <span class="dev-pill">远程主机 2</span>
            <span class="dev-pill">配对设备 1</span>
            <span class="dev-pill">本机 1</span>
          </div>
        </div>
        <div class="pane-scroll">
          <div class="group-label">远程主机</div>
          <button class="list-row ${activeDevice === "org-host-bj" ? "active" : ""}" data-nav-page="3">
            <div style="flex:1; min-width:0;">
              <div class="row-between">
                <span class="row text-xs font-medium"><span class="dot ${isAfter && sc === "offline-revoked" ? "dot-red" : "dot-green"}"></span> org-host-bj-01</span>
                <span class="badge badge-muted">${isAfter ? "multi-tenant" : "常驻"}</span>
              </div>
              <div class="text-2xs muted" style="margin-top:2px; padding-left:14px;">${isAfter ? "组织多租户 · 主归属" : "远程主机 · 已连接"}</div>
            </div>
          </button>
          <button class="list-row" data-nav-page="9">
            <div style="flex:1; min-width:0;">
              <div class="row-between">
                <span class="row text-xs font-medium"><span class="dot dot-green"></span> org-host-sh-02</span>
                <span class="badge badge-muted">${isAfter ? "multi-tenant" : "常驻"}</span>
              </div>
              <div class="text-2xs muted" style="margin-top:2px; padding-left:14px;">${isAfter ? "组织多租户 · 备选节点" : "远程主机 · 已连接"}</div>
            </div>
          </button>

          <div class="group-label">配对设备</div>
          <button class="list-row ${activeDevice === "iphone-alice" ? "active" : ""}" data-nav-page="4">
            <div style="flex:1; min-width:0;">
              <div class="row-between">
                <span class="row text-xs font-medium"><span class="dot dot-amber"></span> 成员 A 的 iPhone 16</span>
                <span class="badge badge-warning">受限</span>
              </div>
              <div class="text-2xs muted" style="margin-top:2px; padding-left:14px;">受限设备 · 2 项授权</div>
            </div>
          </button>

          <div class="group-label">本机</div>
          <button class="list-row ${activeDevice === "mac-local" ? "active" : ""}" data-nav-page="6">
            <div style="flex:1; min-width:0;">
              <div class="row-between">
                <span class="row text-xs font-medium"><span class="dot dot-green"></span> MacBook Pro (本机)</span>
                <span class="badge badge-muted">${isAfter ? "single-user" : "本机"}</span>
              </div>
              <div class="text-2xs muted" style="margin-top:2px; padding-left:14px;">Tauri 桌面端 · 本机隔离</div>
            </div>
          </button>
        </div>
      </aside>

      <div class="pane-main">
        <div class="dev-masthead ${!isAfter && activeDevice === "org-host-bj" && activeSection === "overview" ? "issue-target" : ""}">
          ${!isAfter && activeDevice === "org-host-bj" && activeSection === "overview" ? pin("P3-1", "未区分 single-user / multi-tenant 档位", "pin-below") : ""}
          <div class="dev-hero-top">
            <div class="row" style="gap:12px;">
              <div class="kind-plate ${devMeta.plate}">${devMeta.icon}</div>
              <div>
                <div class="row-wrap">
                  <strong style="font-size:15px; letter-spacing:-0.015em;">${devMeta.name}</strong>
                  <span class="badge ${isAfter && activeDevice === "org-host-bj" ? "badge-info" : activeDevice === "iphone-alice" ? "badge-warning" : "badge-secondary"}">${devMeta.kindBadge}</span>
                  <span class="badge ${devMeta.statusCls}">${devMeta.status}</span>
                  ${isAfter && activeDevice === "org-host-bj" ? `<span class="badge badge-success">物理卷独占锁 ✓</span><span class="badge badge-outline">Control Unix Socket ✓</span>` : ""}
                </div>
                <div class="text-xs muted mono" style="margin-top:2px;">${devMeta.sub}</div>
              </div>
            </div>
            <div class="row">
              ${
                activeDevice === "iphone-alice"
                  ? `<button class="btn btn-outline btn-xs">暂停设备</button><button class="btn btn-outline btn-xs" style="color:var(--destructive);">吊销</button>`
                  : `<button class="btn btn-outline btn-xs">重连</button><button class="btn btn-ghost btn-xs">移除</button>`
              }
            </div>
          </div>

          <div class="jump-strip">
            ${jumpTabs
              .map(
                (t) =>
                  `<button class="jump-chip ${activeSection === t.id ? "active" : ""}" data-nav-device-tab="${t.page}:${t.sub || ""}">${t.label}</button>`
              )
              .join("")}
          </div>
        </div>

        <div class="pad" style="padding-top:12px;">
          ${bodyHtml}
        </div>
      </div>
    </div>
  `
}

/* ==========================================================================
   PAGE 01 · 对话工作台与个人 Agent 选择器 (/)
   ========================================================================== */
window.PAGE_RENDERERS[1] = {
  renderBefore(state) {
    const pickerOpen = state.p1PickerOpen !== false
    const cuOpen = !!state.p1CuOpen
    const hostDialogOpen = !!state.p1HostDialog
    const cuTarget = state.p1CuTarget || "local"

    return `
      <div class="chat-shell">
        <aside class="chat-sidebar">
          <div class="chat-sidebar-head">
            <input class="input input-sm input-soft" placeholder="搜索对话…" />
            <div class="chat-seg">
              <button class="active">对话</button>
              <button>已归档</button>
            </div>
          </div>
          <div class="pane-scroll">
            <div class="group-label">今天</div>
            <button class="list-row active">
              <div class="col-sm" style="flex:1; min-width:0;">
                <span class="text-xs font-medium truncate">订单风控规则阈值排查</span>
                <span class="text-2xs muted truncate">Claude Code · 刚刚</span>
              </div>
            </button>
            <button class="list-row">
              <div class="col-sm" style="flex:1; min-width:0;">
                <span class="text-xs font-medium truncate">支付网关超时日志分析</span>
                <span class="text-2xs muted truncate">Codex CLI · 32 分钟前</span>
              </div>
            </button>
            <div class="group-label">昨天</div>
            <button class="list-row">
              <div class="col-sm" style="flex:1; min-width:0;">
                <span class="text-xs font-medium truncate">Q4 对账脚本性能优化</span>
                <span class="text-2xs muted truncate">Claude Code · 昨天 18:40</span>
              </div>
            </button>
          </div>
        </aside>

        <div class="chat-col">
          <div class="chat-col-head">
            <div class="row">
              <strong class="text-sm">订单风控规则阈值排查</strong>
              <span class="badge badge-secondary">Claude Code</span>
            </div>
            <div class="row">
              <button class="btn btn-outline btn-xs" data-act="p1-toggle-cu">${ICONS.monitor} Computer Use 目标</button>
              <button class="btn btn-ghost btn-icon">${ICONS.panelRight}</button>
              <button class="btn btn-ghost btn-icon">${ICONS.inbox}</button>
              <button class="btn btn-ghost btn-icon">${ICONS.search}</button>
              <button class="btn btn-ghost btn-icon">${ICONS.more}</button>
            </div>
          </div>

          <div class="chat-feed">
            <div class="bubble-user">帮我检查 risk-engine 仓库里最新的规则阈值配置，看看昨天为什么漏掉了一批高危交易。</div>
            <div class="bubble-ai">
              <div class="tool-pill">${ICONS.fileText} 已读取 rules/threshold.yaml · git log -n 3 · 2.4s</div>
              <div class="text-sm">
                已定位到原因：昨日 commit <code>a81f4c2</code> 将 <code>high_risk_score</code> 从 <code>0.75</code> 调高到了 <code>0.92</code>，导致 14 笔风险分在 0.80–0.90 区间的交易未被拦截。<br/>
                需要我回滚该阈值并执行回归测试吗？也可以顺便在桌面浏览器里打开风控控制台复核。
              </div>
            </div>

            ${
              hostDialogOpen
                ? `
              <div class="floating-popover issue-target col" style="max-width:440px;">
                ${pin("P1-2", "允许将已有对话重绑到其他 Host")}
                <div class="row-between">
                  <strong class="text-sm">此对话的远程主机</strong>
                  <button class="btn btn-ghost btn-xs" data-act="p1-toggle-host-dialog">✕</button>
                </div>
                <div class="text-xs muted">org-host-bj-01 · 工作区：默认工作区（不可达）</div>
                <div class="row">
                  <select class="select select-sm"><option>org-host-sh-02</option><option>org-host-bj-01</option></select>
                  <button class="btn btn-primary btn-sm">切换到其他主机，并将此对话重新绑定到该主机</button>
                </div>
              </div>
            `
                : ""
            }
          </div>

          <div class="composer-dock">
            <div class="composer-inner">
              ${
                pickerOpen || cuOpen
                  ? `
                <div class="grid-2" style="margin-bottom:10px; align-items:end;">
                  ${
                    pickerOpen
                      ? `
                    <div class="floating-popover col-sm issue-target">
                      ${pin("P1-1", "缺身份/私有/预算/30s续期")}
                      <div class="row text-xs font-semibold">${ICONS.bot} 此对话以 Claude Code 运行</div>
                      <div class="row text-2xs muted">${ICONS.lock} 对话会一直使用开始时的 Agent。</div>
                      <div class="text-xs" style="color:var(--success-ink);">本月还剩 4,820,000 / 5,000,000 个 token</div>
                      <div style="border-top:1px solid var(--border); padding-top:7px;" class="col-sm issue-target xray-pad">
                        ${pin("P1-3", "仅检 execution===sandboxed · null 放行", "pin-inside")}
                        <div class="text-2xs muted">用以下 Agent 新建对话</div>
                        <div class="row-between text-xs" style="padding:3px 4px;"><span class="row">${ICONS.bot} Claude Code</span><span class="badge badge-outline">默认</span></div>
                        <div class="row-between text-xs" style="padding:3px 4px;"><span class="row">${ICONS.bot} Codex CLI</span></div>
                        <div class="row-between text-xs muted" style="padding:3px 4px;"><span class="row">${ICONS.bot} OpenCode</span><span class="badge badge-outline">无密钥</span></div>
                      </div>
                    </div>
                  `
                      : `<div></div>`
                  }
                  ${
                    cuOpen
                      ? `
                    <div class="floating-popover col-sm issue-target">
                      ${pin("P1-4", "放行本机 + 旧 delegate RPC")}
                      <div class="text-xs font-semibold">Computer Use 目标</div>
                      <select class="select select-sm" data-bind="p1CuTarget">
                        <option value="local" ${cuTarget === "local" ? "selected" : ""}>这台电脑</option>
                        <option value="managed" ${cuTarget === "managed" ? "selected" : ""}>托管云桌面 · desk_91a (e2b-prod)</option>
                      </select>
                      <div class="text-2xs muted">选择 Agent 控制的桌面。托管云桌面需要有效的 Host 委托。</div>
                    </div>
                  `
                      : `<div></div>`
                  }
                </div>
              `
                  : ""
              }

              <div class="composer-box">
                <div class="composer-input">输入消息…</div>
                <div class="composer-toolbar">
                  <div class="row-wrap">
                    <button class="chip-btn">${ICONS.plus}</button>
                    <button class="chip-btn">Claude Sonnet 4.6 ${ICONS.chevronDown}</button>
                    <button class="chip-btn">${ICONS.brain} Auto</button>
                    <button class="chip-btn">${ICONS.shield} 默认</button>
                    <span class="issue-target" style="display:inline-flex;">
                      ${pin("P1-2", "多租户分区仍挂 Host 重绑", "pin-below")}
                      <button class="chip-btn" style="color:var(--warning-ink);" data-act="p1-toggle-host-dialog">
                        <span class="dot dot-amber"></span> org-host-bj-01 · 默认工作区 · 需要切换
                      </button>
                    </span>
                    <button class="chip-btn" data-act="p1-toggle-picker">${ICONS.bot} Claude Code ${ICONS.chevronDown}</button>
                  </div>
                  <div class="row">
                    <button class="chip-btn">${ICONS.more}</button>
                    <button class="send-circle">${ICONS.arrowUp}</button>
                  </div>
                </div>
              </div>
              <div class="composer-footer-hints">
                <span class="kbd-hint">↵ 发送 · ⇧↵ 换行</span>
                <span>拖放 / 粘贴文件、文件夹或链接</span>
                <span>试试 / @ ! #</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  },

  renderAfter(state) {
    const role = state.role
    const sc = state.scenario || "normal"
    const isAdmin = role === "org-admin"
    const isPeer = role === "member-b"
    const publishOpen = !!state.p1PublishOpen
    const boundaryOpen = state.p1BoundaryOpen !== false && !publishOpen && sc === "normal"

    const scBanner = window.renderScenarioStrip(state, {
      normal: "personalExecution 证明有效 · 授权余 26s",
      unconfigured:
        "P1 阶段：COGNIA_EXECUTION=disabled，仅开放受控无工具模型对话，私人执行与桌面入口已显式禁用",
      "quota-pressure":
        "私有卷已用 4.96/5.0 GiB (只读保护) · 后台并发满载排队中 · 本人交互车道绿色畅通",
      "offline-revoked":
        "collab standing 变更流失联 >30s：授权已过期，自动冻结发送与续票（绝不凭本地缓存放行）",
      "recovery-edge":
        "org-host-bj-01 刚重启：中断轮次标记 host_restarted（resumeAfterRestart=off 禁重跑副作用）",
      "mode-compare": "左侧展示个人单人 Host 对话体验，右侧展示组织多租户强隔离边界",
    })

    if (sc === "mode-compare") {
      return `
        ${scBanner}
        <div class="pane-main"><div class="pad">
          <div class="row-between"><strong class="text-sm">对话工作台 · 个人单人 Host vs 组织多租户 Host 边界对照</strong><span class="after-chip">双档并存 · 零静默混用</span></div>
          ${window.renderModeCompare(
            [
              ["Agent 执行位置", "允许本地进程 / 本机 Docker CUA / 个人远程 Host"],
              ["Host 切换", "允许随时把对话切到本人其他已配对个人机器"],
              ["Computer Use 目标", "允许选择「这台电脑」与本地 Docker CUA"],
              ["工作区挂载", "直接读写本机项目目录与个人 ~/.ssh"],
              ["定时/中断恢复", "可按个人偏好配置自动重跑"],
            ],
            [
              ["Agent 执行位置", "强制 runsc / Firecracker 非 root 沙箱 · 禁 local-process"],
              ["Host 切换", "锁定单一可写 homeHostId + placementEpoch · 禁静默切机"],
              ["Computer Use 目标", "禁用本机透传与旧 delegate · 仅本人专属云桌面/干净 Guest"],
              ["工作区挂载", "项目只读快照 + 独立私人写层 · 显式 PII 门禁发布"],
              ["中断恢复", "服务端锁死 host_restarted · 须本人核验幂等后手动重发"],
            ]
          )}
        </div></div>
      `
    }

    const sendDisabled = sc === "offline-revoked" || isAdmin
    return `
      ${scBanner}
      <div class="chat-shell">
        <aside class="chat-sidebar">
          <div class="chat-sidebar-head">
            <input class="input input-sm input-soft" placeholder="搜索对话…" />
            <div class="chat-seg">
              <button class="active">私人分区</button>
              <button>共享项目</button>
            </div>
          </div>
          <div class="pane-scroll">
            <div class="group-label">我的私人对话 · 仅本人可见</div>
            <button class="list-row active">
              <div class="col-sm" style="flex:1; min-width:0;">
                <div class="row-between"><span class="text-xs font-medium truncate">订单风控规则阈值排查</span>${ICONS.lock}</div>
                <span class="text-2xs muted mono truncate">org-host-bj-01 · gen #3</span>
              </div>
            </button>
            <button class="list-row">
              <div class="col-sm" style="flex:1; min-width:0;">
                <span class="text-xs font-medium truncate">支付网关超时日志分析</span>
                <span class="text-2xs muted mono truncate">org-host-bj-01 · 32m</span>
              </div>
            </button>
            <div class="group-label">共享项目（只读快照 + 私人写层）</div>
            <button class="list-row">
              <div class="col-sm" style="flex:1; min-width:0;">
                <span class="text-xs font-medium truncate">acme-core · 发布回归联调</span>
                <span class="text-2xs muted truncate">commit a81f4c2 · 已发布 2 项</span>
              </div>
            </button>
          </div>
        </aside>

        <div class="chat-col">
          <div class="chat-col-head">
            <div class="row">
              <strong class="text-sm">${isPeer ? "acme-core · 协作回归运行（无原主凭据）" : "订单风控规则阈值排查"}</strong>
              <span class="badge badge-success">${ICONS.lock} ${isPeer ? "显式协作副本" : "私人分区"}</span>
              <span class="text-2xs muted mono">homeHost: org-host-bj-01 (已锁定)</span>
            </div>
            <div class="row">
              ${
                sc === "offline-revoked"
                  ? `<span class="badge badge-destructive">● 授权已过期 (0s) · 冻结</span>`
                  : `<span class="after-chip"><span class="dot dot-green"></span> 实时授权 26s/30s</span>`
              }
              <button class="btn btn-outline btn-xs" data-act="p1-toggle-publish" ${sc === "offline-revoked" ? "disabled" : ""}>${ICONS.upload} 发布变更到项目…</button>
              <button class="btn btn-ghost btn-icon">${ICONS.panelRight}</button>
            </div>
          </div>

          <div style="padding:5px 16px; background:var(--muted); border-bottom:1px solid var(--border); font-size:11px;" class="row-between">
            <span class="row muted">${ICONS.gitBranch} 输入快照：<code class="mono">risk-engine@a81f4c2（只读）</code> + 独立私人写层 · ${sc === "unconfigured" ? "<code>execution_disabled</code> (仅无工具对话)" : "<code>personalExecution</code> 证明有效 (runsc · UID 10001 · Off)"}</span>
            <button class="btn btn-ghost btn-xs" data-act="p1-toggle-boundary">${boundaryOpen ? "收起边界卡" : "展开执行边界"}</button>
          </div>

          <div class="chat-feed">
            ${
              isAdmin
                ? `
              <div class="alert alert-warning">
                <div><div class="alert-title">组织管理员默认无权查看成员私人对话（G3 / §3.2）</div><div>如需排查，请由所有者在可信设备发起短时授权；额度与暂停/回收请前往「设备 → 配额与管控」。</div></div>
              </div>
            `
                : sc === "unconfigured"
                  ? `
              <div class="alert alert-info">
                <div>
                  <div class="alert-title">当前处于 P1 组织数据档（COGNIA_EXECUTION=disabled）</div>
                  <div class="text-xs">可进行受控无工具模型对话（经 PII 门禁与跨 Host Token 预留）；沙箱工具调用、Agent 代码执行与专属云桌面在通过 W5/W7 路径证明前保持显式禁用。</div>
                </div>
              </div>
            `
                  : sc === "quota-pressure"
                    ? `
              <div class="alert alert-warning">
                <div>
                  <div class="alert-title">私人加密卷写时硬限已触发（4.96 / 5.00 GiB · inode 94%）</div>
                  <div class="text-xs">新写入已现场拒绝以防止挤爆宿主机；你仍拥有<strong>只读浏览</strong>与<strong>独立受控流式导出</strong>权限，清理临时文件或申请调额后即可恢复写入。</div>
                </div>
              </div>
            `
                    : sc === "offline-revoked"
                      ? `
              <div class="alert alert-destructive">
                <div>
                  <div class="alert-title">standing 变更流断号且 30s 授权已届满 — 已冻结全部新敏感操作</div>
                  <div class="text-xs">为防止离组/撤权窗口逃逸，系统拒绝凭本地缓存或旧心跳续期。正在尝试重同步权威快照，恢复后自动解锁；你仍可主动断开本地连接。</div>
                </div>
              </div>
            `
                      : sc === "recovery-edge"
                        ? `
              <div class="alert alert-info">
                <div>
                  <div class="alert-title">上一轮次因宿主机重启已安全中止（host_restarted）</div>
                  <div class="text-xs">组织多租户档已永久关闭 <code>resumeAfterRestart</code>，未自动重放可能含文件修改/外部调用的工具步骤。请核对私人写层 diff 后由本人决定是否手动继续。</div>
                </div>
              </div>
            `
                        : `
              <div class="bubble-user">帮我检查 risk-engine 仓库里最新的规则阈值配置，看看昨天为什么漏掉了一批高危交易。</div>
              <div class="bubble-ai">
                <div class="tool-pill">${ICONS.shieldCheck} 已在独立 gVisor 沙箱（UID 10001 · Off 出网）中读取只读快照 · 2.1s</div>
                <div class="text-sm">已定位到 <code>rules/threshold.yaml</code> 第 48 行阈值由 <code>0.75</code> 调高至 <code>0.92</code>。已在你的<strong>私人写层</strong>完成修复并通过 24 项回归测试——确认无误后点击右上角<strong>「发布变更到项目…」</strong>即可经密钥/PII 扫描发布至共享仓库。</div>
              </div>
            `
            }

            ${
              publishOpen
                ? `
              <div class="floating-popover col" style="border-color:var(--success-border);">
                <div class="row-between">
                  <strong class="text-xs">${ICONS.upload} 显式发布到共享项目 risk-engine（生成独立共享副本）</strong>
                  <button class="btn btn-ghost btn-xs" data-act="p1-toggle-publish">✕</button>
                </div>
                <div class="grid-2 text-xs">
                  <label class="box row"><input type="checkbox" checked /> <code>rules/threshold.yaml</code> <span class="badge badge-success" style="margin-left:auto;">+1 -1</span></label>
                  <label class="box row"><input type="checkbox" checked /> <code>tests/threshold.spec.ts</code> <span class="badge badge-success" style="margin-left:auto;">+18</span></label>
                </div>
                <div class="row-between box-muted text-2xs">
                  <span>✓ 目标写权已实时复核 · ✓ 版本无冲突 · ✓ <strong>PII / 密钥扫描通过（0 风险项）</strong></span>
                  <button class="btn btn-primary btn-xs">确认发布共享副本</button>
                </div>
                <span class="text-2xs muted">提示：已发布副本将受目标项目空间策略管理，后续撤销个人授权不自动撤回已发布文件。</span>
              </div>
            `
                : ""
            }
          </div>

          <div class="composer-dock">
            <div class="composer-inner">
              ${
                boundaryOpen
                  ? `
                <div class="grid-2" style="margin-bottom:10px; align-items:end;">
                  <div class="floating-popover col-sm">
                    <div class="row-between">
                      <span class="row text-xs font-semibold">${ICONS.shieldCheck} 执行边界与跨 Host 预算</span>
                      <span class="after-chip mono">rev #482 · 26s</span>
                    </div>
                    <div class="grid-2 text-2xs">
                      <div class="box-muted"><strong>身份与分区</strong><div class="mono">成员 A · pb_alice_ep7_gen3</div></div>
                      <div class="box-muted"><strong>锁定执行 Host</strong><div class="mono">org-host-bj-01（禁静默切换）</div></div>
                      <div class="box-muted"><strong>跨 Host Token / 并发</strong><div class="mono">余 4.82M · 任务 1/2</div></div>
                      <div class="box-muted"><strong>私人加密卷（写时硬限）</strong><div class="mono">1.8 / 5.0 GiB · inode 14%</div></div>
                    </div>
                    <div class="col-sm" style="border-top:1px solid var(--border); padding-top:6px;">
                      <div class="row-between text-xs"><span class="row">${ICONS.bot} Claude Code <span class="badge badge-outline">默认</span></span><span class="badge badge-success">证明有效</span></div>
                      <div class="row-between text-xs muted"><span class="row">${ICONS.bot} OpenCode</span><span class="mono text-2xs">org_credential_missing</span></div>
                      <div class="row-between text-xs muted"><span class="row">${ICONS.terminal} 宿主机进程 (hostProcess)</span><span class="mono text-2xs" style="color:var(--destructive);">org_host_process_forbidden</span></div>
                    </div>
                  </div>
                  <div class="floating-popover col-sm">
                    <div class="row-between">
                      <span class="text-xs font-semibold">Computer Use 目标（组织模式）</span>
                      <span class="after-chip">禁本机透传</span>
                    </div>
                    <label class="box row-between" style="cursor:pointer; border-color:var(--primary);">
                      <div><div class="text-xs font-medium">我的专属云桌面 · alloc_9f2a</div><div class="text-2xs muted">剩余 42m · 加密持久卷 · 费用上限 $0.68</div></div>
                      <input type="radio" name="cu-after" checked />
                    </label>
                    <label class="box row-between" style="cursor:pointer;">
                      <div><div class="text-xs font-medium">独立协助 Guest · assist_31c</div><div class="text-2xs muted">剩余 9m · 无私人文件与登录态</div></div>
                      <input type="radio" name="cu-after" />
                    </label>
                    <div class="box-muted row-between text-xs muted">
                      <span>这台电脑（本地 Docker CUA）</span>
                      <span class="badge badge-destructive">组织已禁用</span>
                    </div>
                  </div>
                </div>
              `
                  : ""
              }

              <div class="composer-box" style="${sendDisabled ? "opacity:0.65;" : ""}">
                <div class="composer-input">${sendDisabled ? "当前状态已冻结发送，请查看上方边界提示…" : "在你的私人分区中输入指令…"}</div>
                <div class="composer-toolbar">
                  <div class="row-wrap">
                    <button class="chip-btn" ${sendDisabled ? "disabled" : ""}>${ICONS.plus}</button>
                    <button class="chip-btn">Claude Sonnet 4.6（受限路由票据）</button>
                    <button class="chip-btn">${ICONS.brain} Auto</button>
                    <button class="chip-btn" style="color:var(--success-ink); background:var(--success-soft); border-color:var(--success-border);" data-act="p1-toggle-boundary">
                      ${ICONS.lock} 私人 · org-host-bj-01 ${ICONS.chevronDown}
                    </button>
                    <button class="chip-btn" ${sc === "unconfigured" ? "disabled" : ""}>${ICONS.bot} ${sc === "unconfigured" ? "无工具模型对话" : "Claude Code"}</button>
                  </div>
                  <div class="row">
                    <span class="text-2xs muted">PII 门禁 ✓ · ${sc === "quota-pressure" ? "磁盘只读保护" : "余 4.82M"}</span>
                    <button class="send-circle" ${sendDisabled ? "disabled" : ""}>${ICONS.arrowUp}</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  },
}

/* ==========================================================================
   PAGE 02 · 运行中心与任务控制 (/agent-runs)
   ========================================================================== */
window.PAGE_RENDERERS[2] = {
  renderBefore(state) {
    const sel = state.p2Sel || "run-1"
    const tab = state.p2Tab || "overview"
    const runs = [
      {
        id: "run-1",
        title: "风控规则自动回归与页面验收",
        kind: "DELEGATION",
        status: "运行中",
        cls: "badge-info",
        ago: "2 分钟前",
        origin: "本机",
      },
      {
        id: "run-2",
        title: "Playwright 浏览器表单核对",
        kind: "CHILD",
        status: "运行中",
        cls: "badge-info",
        ago: "1 分钟前",
        origin: "本机",
      },
      {
        id: "run-3",
        title: "周报数据汇总定时任务",
        kind: "SCHEDULED",
        status: "等待中",
        cls: "badge-info",
        ago: "14 分钟前",
        origin: "网关 API",
      },
      {
        id: "run-4",
        title: "生产工单批量导出脚本",
        kind: "CHAT",
        status: "已结束",
        cls: "badge-muted",
        ago: "1 小时前",
        origin: "本机",
      },
    ]
    const cur = runs.find((r) => r.id === sel) || runs[0]

    return `
      <div class="fph">
        <div class="fph-row1">
          <div class="fph-left">
            <div class="fph-icon">${ICONS.activity}</div>
            <div>
              <h1 class="fph-title">运行中心</h1>
              <p class="fph-desc">把对话轮次、工作流、目标、小队、委派与后台任务的全部运行集中在一处。</p>
            </div>
          </div>
        </div>
        <div class="fph-row2">
          <div class="fph-tabs">
            <button class="fph-tab active">全部 <span class="tab-count">4</span></button>
            <button class="fph-tab">进行中 <span class="tab-count">2</span></button>
            <button class="fph-tab">等待中 <span class="tab-count">1</span></button>
            <button class="fph-tab">失败 <span class="tab-count">0</span></button>
            <button class="fph-tab">已结束 <span class="tab-count">1</span></button>
          </div>
          <div class="row">
            <select class="select select-sm" style="width:116px;"><option>全部类型</option><option>对话</option><option>委派</option><option>子任务</option><option>定时</option></select>
            <select class="select select-sm" style="width:106px;"><option>全部来源</option><option>本机</option><option>网关 API</option></select>
          </div>
        </div>
      </div>

      <div class="split">
        <aside class="pane-left issue-target xray-pad" style="width:288px;">
          ${pin("P2-1", "无归属/私有/服务主体/Host标识", "pin-inside-left")}
          <div class="pane-scroll">
            ${runs
              .map(
                (r) => `
              <button class="list-row ${r.id === cur.id ? "active" : ""}" data-act="p2-select" data-val="${r.id}">
                <div class="col-sm" style="flex:1; min-width:0;">
                  <div class="row-between">
                    <span class="text-xs font-medium truncate">${r.title}</span>
                    <span class="badge ${r.cls}">${r.status}</span>
                  </div>
                  <div class="text-2xs muted">${r.kind} · ${r.ago} · ${r.origin}</div>
                </div>
              </button>`
              )
              .join("")}
          </div>
        </aside>

        <div class="pane-main">
          <div class="pad">
            <div class="row-between">
              <div class="row">
                <strong style="font-size:15px;">${cur.title}</strong>
                <span class="badge ${cur.cls}">${cur.status}</span>
              </div>
              <div class="row">
                <button class="btn btn-ghost btn-xs">查看对话记录</button>
                <button class="btn btn-ghost btn-xs">性能采样证据</button>
              </div>
            </div>

            <div class="col-sm issue-target" style="padding:8px; border-radius:8px;">
              ${pin("P2-2", "无四阶段停止回执 · 无权按钮直接消失")}
              <div class="row-wrap">
                <button class="btn btn-outline btn-xs">批准</button>
                <button class="btn btn-destructive btn-xs">拒绝</button>
                <button class="btn btn-outline btn-xs">暂停</button>
                <button class="btn btn-outline btn-xs">重试</button>
                <button class="btn btn-destructive btn-xs">停止</button>
              </div>
              <div class="row issue-target" style="padding:3px;">
                ${pin("P2-1", "operatorIds 扁平放行 steer/approve", "pin-below")}
                <input class="input input-sm" placeholder="不中断运行，直接给出新的指示…" value="${state.p2SteerVal || ""}" data-input="p2SteerVal" />
                <button class="btn btn-secondary btn-sm">介入</button>
              </div>
            </div>

            <div class="fph-tabs" style="border-bottom:1px solid var(--border); padding-bottom:2px;">
              ${[
                ["overview", "概览"],
                ["activity", "活动 6"],
                ["changes", "文件变更 3"],
                ["tests", "测试 2"],
                ["artifacts", "产物 1"],
                ["approvals", "审批 1"],
              ]
                .map(
                  ([id, label]) =>
                    `<button class="fph-tab ${tab === id ? "active" : ""}" data-act="p2-tab" data-val="${id}">${label}</button>`
                )
                .join("")}
            </div>

            <div class="grid-3 text-xs">
              <div><span class="muted">类型</span><div class="font-medium">${cur.kind}</div></div>
              <div><span class="muted">开始于</span><div class="font-medium mono">14:20:04 (已运行 2m 18s)</div></div>
              <div><span class="muted">模型费用</span><div class="font-medium mono">$0.19</div></div>
            </div>

            <div class="sheet-chapter issue-target">
              ${pin("P2-4", "T01 15/15 测试失败 + 失效 3s 死循环轮询")}
              <div class="sheet-head">
                <span class="sheet-title">桌面验收结果</span>
                <span class="badge badge-warning">等待清理</span>
              </div>
              <p class="sheet-desc">真实 provider 验证通过前，新的验收执行保持不可用。检查点和失败截图仅所属账户可见，不生成分享链接。</p>
              <div class="box col-sm">
                <div class="row-between text-xs">
                  <span>验收 commit: <code>a81f4c2</code> · 来源任务：<code>task_041</code> · 编码运行：<code>run_89</code></span>
                  <div class="row"><button class="btn btn-ghost btn-xs">打开验收运行</button><button class="btn btn-ghost btn-xs">打开来源对话</button></div>
                </div>
                <div class="text-xs">Agent 判定：<strong>passed</strong> · 桌面或证据正在等待清理。</div>
                <div class="row-wrap">
                  <button class="btn btn-outline btn-xs">查看检查点截图 · 14:22:08</button>
                  <button class="btn btn-outline btn-xs">查看失败截图 · 14:23:11</button>
                </div>
                <div style="border-top:1px solid var(--border); padding-top:8px;" class="row-between">
                  <div>
                    <div class="text-xs font-medium">独立人工审核</div>
                    <div class="text-2xs muted">你的决定独立于 agent 判定记录，不会合并代码或完成原任务。</div>
                  </div>
                  <div class="row">
                    <button class="btn btn-outline btn-xs">记录批准</button>
                    <button class="btn btn-outline btn-xs">记录拒绝</button>
                    <button class="btn btn-destructive-outline btn-xs">删除验收</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  },

  renderAfter(state) {
    const role = state.role
    const sc = state.scenario || "normal"
    const isAdmin = role === "org-admin"
    const isPeer = role === "member-b"
    const workerLost = sc === "recovery-edge" || !!state.p2WorkerLost
    const reclaimOpen = !!state.p2ReclaimOpen

    return `
      ${window.renderScenarioStrip(state, {
        normal: "角色分级投影 + 四阶段停止回执",
        unconfigured: "组织执行档 P2 尚未开放：当前无活跃沙箱运行，旧自动验收委托默认关闭",
        "quota-pressure":
          "成员 A 后台并发触顶排队中（队列位置 #2）；成员 B 交互任务优先进入保护车道",
        "offline-revoked":
          "standing 断号 >30s：介入/批准/重试全部置灰冻结，仅保留「安全停止」不可扩权通道",
        "recovery-edge":
          "Worker 失联进入「停止待确认」单列并继续保持 1000m/2GiB 占额，等待独立监护强停",
        "mode-compare":
          "个人单人 Host 允许直接操作全部本地运行；组织多租户按所有者/协作者/管理员严格分权投影",
      })}
      <div class="fph">
        <div class="fph-row1">
          <div class="fph-left">
            <div class="fph-icon">${ICONS.activity}</div>
            <div>
              <h1 class="fph-title">运行中心 <span class="after-chip">${isAdmin ? "管理员最小投影" : isPeer ? "协作成员投影" : "本人私人 + 协作"}</span></h1>
              <p class="fph-desc">${isAdmin ? "仅展示随机资源引用、成员、用量、费用、状态与清理码；禁止触碰私人对话与文件。" : "按身份、归属 Host、私人/协作与服务主体清晰分层，停止与额度释放严格分开记账。"}</p>
            </div>
          </div>
          <div class="fph-right">
            <button class="btn btn-outline btn-xs" data-act="p2-toggle-worker-lost">${workerLost ? "✓ 演示：模拟 Worker 已确认停止" : "⚡ 演示：模拟 Worker 失联"}</button>
          </div>
        </div>
        <div class="fph-row2">
          <div class="fph-tabs">
            <button class="fph-tab active">全部 <span class="tab-count">3</span></button>
            <button class="fph-tab">${isAdmin ? "成员运行 (最小投影)" : "我的私人运行"} <span class="tab-count">1</span></button>
            <button class="fph-tab">显式协作 <span class="tab-count">1</span></button>
            <button class="fph-tab">服务主体 <span class="tab-count">1</span></button>
            <button class="fph-tab">停止待确认 <span class="tab-count">${workerLost ? "1" : "0"}</span></button>
          </div>
          <span class="text-2xs muted mono">standing rev #482 · ${sc === "offline-revoked" ? "断号冻结" : "26s"}</span>
        </div>
      </div>

      ${
        sc === "mode-compare"
          ? `
        <div class="pane-main"><div class="pad">
          ${window.renderModeCompare(
            [
              ["列表范围", "展示本机及本人配对个人 Host 的全部运行详情"],
              ["介入与审批", "本人设备直接 steer / approve / retry"],
              ["桌面验收", "个人本地模式允许使用原本地验收流程"],
              ["停止语义", "本机进程直接 SIGTERM 退出"],
            ],
            [
              ["列表范围", "私人仅本人可见；同组仅安全投影；管理员仅随机 res_* 最小投影"],
              ["介入与审批", "私人禁跨人原地介入；协作须新建无原主凭据副本"],
              ["桌面验收", "关闭旧自动验收委托，仅开放人工固定版本交付 + 双端写权复核"],
              ["停止语义", "四阶段回执（已请求→断流→Worker 确认→条件释放额度）"],
            ]
          )}
        </div></div>
      `
          : `
        <div class="split">
          <aside class="pane-left" style="width:292px;">
            <div class="pane-scroll">
              <button class="list-row active">
                <div class="col-sm" style="flex:1; min-width:0;">
                  <div class="row-between">
                    <span class="text-xs font-medium truncate">${isAdmin ? "res_91f0a2c8 · 成员 A" : "风控规则回归验证"}</span>
                    <span class="badge ${workerLost ? "badge-destructive" : sc === "quota-pressure" ? "badge-warning" : "badge-info"}">${workerLost ? "停止待确认" : sc === "quota-pressure" ? "排队 #2" : "运行中"}</span>
                  </div>
                  <div class="row-wrap"><span class="badge badge-outline">${isAdmin ? "最小投影" : "私人"}</span><span class="text-2xs muted mono">org-host-bj-01 · ${workerLost ? "占额保留" : "1000m/2G"}</span></div>
                </div>
              </button>
              <button class="list-row">
                <div class="col-sm" style="flex:1; min-width:0;">
                  <div class="row-between"><span class="text-xs font-medium truncate">acme-core · 发布前安全投影</span><span class="badge badge-info">协作运行</span></div>
                  <div class="row-wrap"><span class="badge badge-outline">无原主凭据</span><span class="text-2xs muted">操作人：成员 B · 剩余授权 11m</span></div>
                </div>
              </button>
              <button class="list-row">
                <div class="col-sm" style="flex:1; min-width:0;">
                  <div class="row-between"><span class="text-xs font-medium truncate">svc_alert_bot · 责任人 成员 C</span><span class="badge badge-warning">责任人离组已暂停</span></div>
                  <div class="row-wrap"><span class="badge badge-outline">服务主体</span><span class="text-2xs muted mono">$1.20 / $20</span></div>
                </div>
              </button>
            </div>
          </aside>

          <div class="pane-main">
            <div class="pad">
              <div class="row-between">
                <div>
                  <div class="row">
                    <strong style="font-size:15px;">${isAdmin ? "res_91f0a2c8（成员 A · 最小投影）" : "风控规则回归验证"}</strong>
                    <span class="badge ${workerLost ? "badge-destructive" : "badge-success"}">${workerLost ? "停止待确认（保持占额）" : "runsc 隔离中"}</span>
                  </div>
                  <div class="text-2xs muted mono" style="margin-top:2px;">Host: org-host-bj-01 · 授权剩余 ${sc === "offline-revoked" ? "0s (已冻结)" : "14s"} · rev #482 ${isAdmin ? "· 内容字段已按 RLS 最小投影脱敏" : ""}</div>
                </div>
                <div class="row">
                  ${
                    isAdmin
                      ? `
                    <button class="btn btn-outline btn-sm">暂停计算</button>
                    <button class="btn btn-destructive btn-sm" data-act="p2-toggle-reclaim">回收计算</button>
                    <button class="btn btn-outline btn-sm" disabled title="admin_private_content_forbidden">查看内容（禁）</button>
                  `
                      : isPeer
                        ? `
                    <button class="btn btn-outline btn-sm" disabled title="private_run_steer_forbidden">介入（私人运行禁原地委派）</button>
                    <button class="btn btn-primary btn-sm" ${sc === "offline-revoked" ? "disabled" : ""}>新建无原主凭据协作副本</button>
                  `
                        : `
                    <button class="btn btn-outline btn-sm" ${sc === "offline-revoked" ? "disabled" : ""}>签发短期投影授权…</button>
                    <button class="btn btn-destructive btn-sm">安全停止</button>
                  `
                  }
                </div>
              </div>

              ${
                reclaimOpen && isAdmin
                  ? `
                <div class="alert alert-destructive" style="flex-direction:column; gap:8px;">
                  <strong>确认回收计算 res_91f0a2c8（成员 A）？</strong>
                  <div class="text-xs" style="color:var(--foreground);">
                    • 将撤销 session 并终止计算，内存未保存状态可能丢失（常规回收向本人发送 5 分钟保存窗口通知）。<br/>
                    • <strong>不会删除或接管</strong>成员 A 的加密持久卷；供应商销毁回执到达前继续保留在途费用占额。
                  </div>
                  <div class="row">
                    <button class="btn btn-destructive btn-xs">通知本人并回收计算</button>
                    <button class="btn btn-outline btn-xs">紧急冻结（仅暂停）</button>
                    <button class="btn btn-ghost btn-xs" data-act="p2-toggle-reclaim">取消</button>
                  </div>
                </div>
              `
                  : ""
              }

              <div class="card col">
                <div class="row-between">
                  <strong class="text-xs">停止与额度释放回执（ADR-0244 · 已请求与已确认严格分离）</strong>
                  <span class="text-2xs muted">点击右上角按钮切换 Worker 在线/失联演示</span>
                </div>
                <div class="grid-4">
                  <div class="box" style="border-color:var(--success-border); background:var(--success-soft);"><div class="text-2xs muted">① 停止请求</div><strong class="text-xs" style="color:var(--success-ink);">✓ 已受理 14:28:01</strong></div>
                  <div class="box" style="border-color:var(--success-border); background:var(--success-soft);"><div class="text-2xs muted">② 通道与票据隔离</div><strong class="text-xs" style="color:var(--success-ink);">✓ WS/模型代理已断</strong></div>
                  <div class="box" style="${workerLost ? "border-color:var(--destructive-border); background:var(--destructive-soft);" : "border-color:var(--success-border); background:var(--success-soft);"}"><div class="text-2xs muted">③ Worker 停止回执</div><strong class="text-xs" style="color:${workerLost ? "var(--destructive)" : "var(--success-ink)"};">${workerLost ? "⏳ 失联 · 等待监护 14s 强停" : "✓ Worker 进程树已退出"}</strong></div>
                  <div class="box" style="${workerLost ? "" : "border-color:var(--success-border); background:var(--success-soft);"}"><div class="text-2xs muted">④ 计算额度释放</div><strong class="text-xs" style="color:${workerLost ? "var(--muted-foreground)" : "var(--success-ink)"};">${workerLost ? "🔒 保留 1000m / 2GiB 占额" : "✓ 已核实并条件释放"}</strong></div>
                </div>
              </div>

              <div class="grid-2">
                <div class="card col-sm">
                  <div class="row-between"><strong class="text-xs">人工固定版本交付（替代禁用中的自动验收委托）</strong><span class="badge badge-success">双端复核 ✓</span></div>
                  <div class="text-2xs muted">源提交 <code>a81f4c2</code> · 接收方已核验写权 · 旧 <code>acceptance_start/attach</code> 在组织档默认关闭。</div>
                </div>
                <div class="card col-sm">
                  <div class="row-between"><strong class="text-xs">结果删除两阶段事务回执（T01 已修复）</strong><span class="badge badge-info">cleanupPending: false</span></div>
                  <div class="text-2xs muted">按原 Host <code>org-host-bj-01</code> + 操作号核验；<code>preparing</code> 仅 abort、<code>committed</code> 恢复 commit；撤权后由有界清理主体幂等收尾并立即停止前端轮询。</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      `
      }
    `
  },
}

/* ==========================================================================
   PAGE 03 · 设备与常驻 Host 全量控制台 (/devices · org-host-bj-01)
   ========================================================================== */
window.PAGE_RENDERERS[3] = {
  renderBefore(state) {
    const sub = state.p3Sub || "overview" // "overview" | "infra"
    const timingOn = state.p3Timing !== false

    const bodyHtml =
      sub === "infra"
        ? `
      <div class="sheet-chapters">
        <!-- Authentic HostSecretsSection (components/devices/host-secrets/host-secrets-section.tsx) -->
        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 10px;">
          ${pin("P3-2", "主机级个人 Provider/Git 密钥未与组织成员分区隔离 · 单租约可读/写全局列表", "pin-inside")}
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.key} 此主机上的密钥（HostSecretsSection）</span>
            <span class="text-xs muted">仅列名称，不回传明文</span>
          </div>
          <div class="grid-3">
            <div class="box row-between"><div class="text-xs"><strong>Anthropic</strong><div class="text-2xs muted">Provider · 成员 A 封存</div></div><button class="btn btn-ghost btn-xs">${ICONS.trash}</button></div>
            <div class="box row-between"><div class="text-xs"><strong>github.com</strong><div class="text-2xs muted">Git Token · 成员 A 封存</div></div><button class="btn btn-ghost btn-xs">${ICONS.trash}</button></div>
            <div class="box row-between"><div class="text-xs"><strong>飞书告警 Bot</strong><div class="text-2xs muted">连接器凭据 · 随连接管理</div></div><span class="badge badge-outline">只读</span></div>
          </div>
        </section>

        <!-- Authentic HostRuntimesSection (components/devices/host-runtimes/host-runtimes-section.tsx) -->
        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 10px;">
          ${pin("P3-1", "Brain 无头运行时未区分控制面共享与成员独立隔离进程", "pin-inside")}
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.box} 主机运行时（HostRuntimesSection）</span>
            <span class="text-xs" style="color:var(--destructive);">1 项启动失败（1 项必需）</span>
          </div>
          <div class="col-sm">
            <div class="box row-between" style="border-color:var(--destructive-border); background:var(--destructive-soft);">
              <div class="text-xs"><strong style="color:var(--destructive);">connector-lark-sync</strong> <span class="badge badge-destructive">失败 · 必需</span><div class="text-2xs muted">错误：OAuth 令牌已失效 · 上次重试 2 分钟前</div></div>
              <button class="btn btn-outline btn-xs">直接重启</button>
            </div>
            <div class="box row-between">
              <div class="text-xs"><strong>scheduler-loop</strong> <span class="badge badge-success">运行中</span><div class="text-2xs muted">已运行 14 小时 · 支持热重启</div></div>
              <button class="btn btn-ghost btn-xs">重启…</button>
            </div>
            <div class="box row-between">
              <div class="text-xs"><strong>plugin-host-bridge</strong> <span class="badge badge-success">运行中</span><div class="text-2xs muted">不支持单独停止，仅重启 Host 生效</div></div>
              <span class="badge badge-muted">不可热启</span>
            </div>
          </div>
        </section>

        <!-- Authentic HostSystemSection + ShellTiersSection -->
        <div class="grid-2" style="padding-top:10px;">
          <section class="box col-sm">
            <div class="row-between"><strong class="text-xs">${ICONS.server} 主机系统（HostSystemSection）</strong><button class="btn btn-ghost btn-xs">${ICONS.refresh}</button></div>
            <div class="fact-row"><span class="fk">操作系统</span><span class="fv">Ubuntu 24.04.1 LTS</span></div>
            <div class="fact-row"><span class="fk">内核版本</span><span class="fv mono">6.8.0-45-generic</span></div>
            <div class="fact-row"><span class="fk">主机名 / 架构</span><span class="fv mono">bj-host-01 · x86_64</span></div>
            <div class="fact-row"><span class="fk">CPU / 核心</span><span class="fv mono">EPYC 7763 · 16 核</span></div>
            <div class="fact-row"><span class="fk">内存占用</span><span class="fv mono">18.4 / 32.0 GiB</span></div>
          </section>
          <section class="box col-sm issue-target xray-pad">
            ${pin("P3-1", "host 档位直接可用且未按组织禁执行档收口", "pin-inside")}
            <div class="row-between"><strong class="text-xs">${ICONS.layers} Shell 档位（ShellTiersSection）</strong><span class="text-2xs muted">3/4 可用</span></div>
            <div class="fact-row"><span class="fk mono">host</span><span class="badge badge-success">可用</span></div>
            <div class="fact-row"><span class="fk mono">container</span><span class="badge badge-success">可用</span></div>
            <div class="fact-row"><span class="fk mono">gvisor (runsc)</span><span class="badge badge-success">可用</span></div>
            <div class="fact-row"><span class="fk mono">vm (microvm)</span><span class="badge badge-muted">不可用 · 未检出 KVM</span></div>
          </section>
        </div>
      </div>
    `
        : `
      <div class="stat-strip">
        <div class="stat-cell"><div class="k">已上报能力</div><div class="v">14<small>/16</small></div></div>
        <div class="stat-cell"><div class="k">已授权项</div><div class="v">5<small>/5</small></div></div>
        <div class="stat-cell"><div class="k">可用 Shell 档位</div><div class="v">3<small>/4</small></div></div>
        <div class="stat-cell"><div class="k">可参与调度维度</div><div class="v">4<small>/4</small></div></div>
      </div>

      <div class="sheet-chapters">
        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 8px;">
          ${pin("P3-2", "多租户 Host 仍开放个人任务迁移、密钥复制与断连强行收回", "pin-inside")}
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.server} 常驻任务</span>
            <span class="text-xs muted">2 项在此运行 · 个人任务迁移占位</span>
          </div>
          <div class="col-sm">
            <div class="box row-between" style="padding:6px 10px;"><span class="row text-xs font-medium">飞书告警汇总机器人 <span class="badge badge-outline">Bot</span></span><button class="btn btn-ghost btn-xs">收回</button></div>
            <div class="box row-between" style="padding:6px 10px; border-color:var(--warning-border);"><span class="row text-xs font-medium">夜间账单对账 <span class="badge badge-outline">定时任务</span> <span class="text-2xs" style="color:var(--warning-ink);">收回中 · 无法连接主机</span></span><div class="row"><button class="btn btn-outline btn-xs">继续</button><button class="btn btn-destructive-outline btn-xs">仍然收回</button></div></div>
          </div>
          <div><button class="btn btn-secondary btn-xs">将任务迁移到 org-host-bj-01…</button></div>
        </section>

        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 8px;">
          ${pin("P3-2", "组织档未禁用 host-updates 且缺最低隔离版本防降级", "pin-inside")}
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.arrowUpCircle} 主机更新</span>
            <span class="text-xs muted mono">v0.18.4</span>
          </div>
          <div class="row-wrap" style="gap:20px;">
            <span class="text-xs"><span class="muted">当前版本</span> <strong class="mono">v0.18.4</strong></span>
            <span class="row text-xs"><span class="muted">更新频道</span><select class="select select-sm" style="width:94px;"><option>稳定版</option><option>测试版</option></select></span>
            <div class="row"><button class="switch on"></button><span class="text-xs">自动更新</span></div>
            <div class="row" style="margin-left:auto;"><button class="btn btn-outline btn-xs">立即检查</button><button class="btn btn-secondary btn-xs">立即更新</button></div>
          </div>
        </section>

        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 8px;">
          ${pin("P3-3", "调度权威存浏览器 localStorage + 工作区暴露宿主机绝对路径", "pin-inside")}
          <div class="sheet-head"><span class="sheet-title">${ICONS.layers} 执行路由与工作区环境</span></div>
          <div class="row-between">
            <div><span class="text-xs font-medium">定时调度权威</span> <span class="text-2xs muted">（设置后仅这台机器武装定时任务；保持关闭则各自武装）</span></div>
            <button class="switch ${timingOn ? "on" : ""}" data-act="p3-toggle-timing"></button>
          </div>
          <div class="row-between text-xs mono" style="border-top:1px solid var(--border); padding-top:6px;">
            <span>/var/lib/cognia/workspaces/persons/usr_alice/risk-engine · main</span>
            <button class="btn btn-ghost btn-xs">清理</button>
          </div>
        </section>

        <section class="sheet-chapter issue-target xray-pad" style="padding:20px 0 8px;">
          ${pin("P3-1", "F14: 静态能力并集 ≠ 成员各路径实际可用证明", "pin-inside")}
          <div class="sheet-head"><span class="sheet-title">${ICONS.layers} 能力</span><span class="text-xs muted">已上报 14/16 · 上报于 3 分钟前</span></div>
          <div class="grid-3 text-xs">
            <div class="row-between"><span class="mono">sandbox.remote-vm</span><span style="color:var(--success-ink);">已上报</span></div>
            <div class="row-between"><span class="mono">sandbox.docker</span><span style="color:var(--success-ink);">已上报</span></div>
            <div class="row-between"><span class="mono">host.admin</span><span style="color:var(--success-ink);">已上报</span></div>
          </div>
        </section>
      </div>
    `
    return window.renderDevicesShell({
      activeDevice: "org-host-bj",
      activeSection: sub,
      isAfter: false,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const sub = state.p3Sub || "overview"
    const sc = state.scenario || "normal"
    const drift = !!state.p3RunscDrift || sc === "recovery-edge"
    const uncfg = sc === "unconfigured"

    const noticesHtml =
      sc === "offline-revoked"
        ? `<div class="alert alert-destructive" style="border-radius:0; border-left:none; border-right:none; border-top:none;"><div><strong>Host 失联或 standing 变更流出现 prev 断号</strong> · 已自动冻结新增执行与续票，正在重同步权威快照；现有运行最迟在 30s 授权到期时由节点监护强停。</div></div>`
        : sc === "quota-pressure"
          ? `<div class="alert alert-warning" style="border-radius:0; border-left:none; border-right:none; border-top:none;"><div><strong>节点存储 / 内存接近保护低水位（磁盘剩余 12% · 内存 27.6/32 GiB）</strong> · 已停止新增与扩容，为清理服务、日志与交互车道保留空间（绝不自动删除私人资料）。</div></div>`
          : ""

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["部署档位", "single-user（本机或个人专属 VPS）"],
              ["常驻任务迁移", "允许从本机迁入定时/Bot 与封存个人 Provider/Git 密钥"],
              ["Host 自更新", "允许一键检查/自动更新（host-updates）"],
              ["Shell 档位", "host / container / gvisor 按本人偏好可选"],
              ["工作区路径", "展示本机真实路径与本地调度权威开关"],
            ],
            [
              ["部署档位", "multi-tenant · 单组织信任域 + 物理卷独占锁 + Control Unix Socket"],
              ["常驻与密钥", "禁用个人迁移，改为组织服务主体；成员密钥独立分区信封加密"],
              ["Host 自更新", "默认停用叠加层，自动回滚强制核验最低隔离版本地板 v0.20.0+"],
              ["Shell 档位", "禁用 host 档；仅放行经合成探针验证的 runsc / Firecracker"],
              ["工作区与调度", "可信卷目录短期不透明句柄隐藏私人根；调度权威归 collab 持有"],
            ]
          )
        : sub === "infra"
          ? `
      <div class="sheet-chapters">
        <!-- Upgraded HostSecretsSection (Per-Partition vs Org Service Principal vs Platform Ops) -->
        <section class="sheet-chapter" style="padding:4px 0 12px;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.key} 密钥归属与隔离（HostSecretsSection · F05/§6）</span>
            <span class="after-chip">零父环境继承 · 分区信封密钥</span>
          </div>
          <div class="grid-3">
            <div class="box col-sm">
              <div class="row-between"><strong class="text-xs">成员个人私有密钥</strong><span class="badge badge-success">仅本人可解封</span></div>
              <div class="text-2xs muted">独立分区信封密钥（<code>pb_alice_ep7_gen3</code>），不注入其他成员 Brain 或宿主全局环境。</div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><strong class="text-xs">团队服务主体凭据</strong><span class="badge badge-info">独立预算与责任人</span></div>
              <div class="text-2xs muted"><code>svc_alert_bot</code> 专用凭据，离组即自动暂停，绝不使用 Host 主凭据代跑。</div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><strong class="text-xs">平台模型 / 云账单密钥</strong><span class="badge badge-warning">仅平台运维</span></div>
              <div class="text-2xs muted">成员与管理员只通过受限路由票据代理调用，永不可读出或替换。</div>
            </div>
          </div>
        </section>

        <!-- Upgraded HostRuntimesSection (Control Plane vs Isolated Person Brains) -->
        <section class="sheet-chapter">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.box} 主机运行时分层（HostRuntimesSection · §4.2）</span>
            <span class="text-xs muted">受信 Supervisor 独立 UID/MountNS/cgroup</span>
          </div>
          <div class="grid-2">
            <div class="box col-sm">
              <div class="row-between"><strong class="text-xs">控制面无头运行时（平台只读监控）</strong><span class="badge badge-success">3/3 运行中</span></div>
              <div class="fact-row"><span class="fk mono">collab-standing-watcher</span><span class="badge badge-success">必需 · rev #482</span></div>
              <div class="fact-row"><span class="fk mono">quota-reconciler</span><span class="badge badge-success">必需 · 正常</span></div>
              <div class="fact-row"><span class="fk mono">independent-watchdog</span><span class="badge badge-success">必需 · 独立监护</span></div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><strong class="text-xs">按成员隔离的 Person Brain（仅看本人）</strong><span class="badge badge-info">UID 10001</span></div>
              <div class="fact-row"><span class="fk mono">pb_alice_ep7_gen3</span><span class="badge badge-success">活跃 · 独立 cgroup</span></div>
              <div class="fact-row"><span class="fk">父环境清理 (env_clear)</span><span class="fv" style="color:var(--success-ink);">✓ 无 MASTER_KEY / Docker Sock</span></div>
              <div class="fact-row"><span class="fk">成员上传全局插件桥</span><span class="badge badge-destructive">组织已禁用</span></div>
            </div>
          </div>
        </section>

        <!-- Upgraded HostSystemSection + ShellTiersSection -->
        <div class="grid-2" style="padding-top:12px;">
          <section class="box col-sm">
            <div class="row-between"><strong class="text-xs">${ICONS.server} 物理机硬件与容量基准（HostSystemSection）</strong><span class="badge badge-outline mono">pool: bj01</span></div>
            <div class="fact-row"><span class="fk">OS / 内核</span><span class="fv mono">Ubuntu 24.04 · 6.8.0-45</span></div>
            <div class="fact-row"><span class="fk">总算力 / 系统保留</span><span class="fv mono">16 核 / 留 4000m</span></div>
            <div class="fact-row"><span class="fk">实时内存 / 交互保留</span><span class="fv mono">${sc === "quota-pressure" ? "27.6 / 32.0 GiB (高水位)" : "14.2 / 32.0 GiB"} · 留 8 GiB</span></div>
            <div class="fact-row"><span class="fk">磁盘 / inode 低水位</span><span class="fv mono">${sc === "quota-pressure" ? "余 12% (停扩容)" : "余 64% · inode 19%"}</span></div>
          </section>
          <section class="box col-sm">
            <div class="row-between"><strong class="text-xs">${ICONS.layers} 组织允许的 Shell 档位（ShellTiersSection）</strong><span class="after-chip">禁宿主机回退</span></div>
            <div class="fact-row"><span class="fk mono">host (local-process)</span><span class="badge badge-destructive">组织硬禁用</span></div>
            <div class="fact-row"><span class="fk mono">container (runc)</span><span class="badge badge-warning">仅只读受控模板</span></div>
            <div class="fact-row"><span class="fk mono">gvisor (runsc · UID 10001)</span><span class="badge ${drift ? "badge-destructive" : "badge-success"}">${drift ? "探针漂移已关停" : "已验证 ✓"}</span></div>
            <div class="fact-row"><span class="fk mono">vm (Firecracker)</span><span class="badge badge-success">云桌面档已验证 ✓</span></div>
          </section>
        </div>
      </div>
    `
          : `
      <div class="stat-strip">
        <div class="stat-cell"><div class="k">已通过路径证明</div><div class="v">${uncfg ? "1" : drift ? "2" : "3"}<small>/5</small></div></div>
        <div class="stat-cell"><div class="k">组织部署档位</div><div class="v" style="font-size:15px;">multi-tenant · ${uncfg ? "P1 禁执行" : "P2"}</div></div>
        <div class="stat-cell"><div class="k">物理卷独占锁</div><div class="v" style="font-size:15px; color:var(--success-ink);">bj01-g9 ✓</div></div>
        <div class="stat-cell"><div class="k">组织自更新叠加层</div><div class="v" style="font-size:15px;">已停用 (防降级 ≥0.20)</div></div>
      </div>

      <div class="sheet-chapters">
        <section class="sheet-chapter">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.shieldCheck} 五条能力路径实效证明 <span class="after-chip">F14 定时合成探针</span></span>
            <div class="row">
              <button class="btn btn-outline btn-xs" data-nav-device-tab="3:infra">查看密钥 / 运行时 / 系统硬件 →</button>
              <button class="btn btn-outline btn-xs" data-act="p3-toggle-drift">${drift ? "恢复本地 runsc 探针" : "⚡ 演示：runsc 探针漂移"}</button>
            </div>
          </div>
          <p class="sheet-desc">每条路径独立签发绑定部署代际、镜像、内核、网络与配额的时效证明；过期或漂移立即关闭对应入口，绝不降级到远程 VM 或宿主机。</p>
          <div class="grid-3">
            ${[
              [
                "① 进程就绪",
                "processReady",
                true,
                "OIDC + 单组织 Host 凭据 + 7 项变量三方一致 · 剩 11m",
              ],
              [
                "② 个人 Agent 执行",
                "personalExecution",
                !uncfg && !drift,
                uncfg
                  ? "COGNIA_EXECUTION=disabled · P1 禁执行"
                  : drift
                    ? "探针失败：本地 runsc 不可达 → 自动关闭，拒绝降级"
                    : "本地 runsc + UID 10001 + 固定挂载 + Off 出网 · 剩 11m",
              ],
              [
                "③ 项目执行",
                "workspaceExecution",
                !uncfg,
                uncfg ? "待 P2 开放执行档" : "ACL + 固定快照 + 私有写层 + Worker 回执 · 剩 11m",
              ],
              [
                "④ 成员专属云桌面",
                "memberDesktop",
                false,
                "待 P3 放行：provider 冻结/加密持久盘/真实账单契约未验",
              ],
              [
                "⑤ 临时协助与传输",
                "assistance",
                false,
                "待 P4 放行：依赖 ④ 及单窗口裁剪/单控/逐接收人断流证明",
              ],
            ]
              .map(
                ([name, key, ok, desc]) => `
              <div class="box col-sm" style="${!ok && key === "personalExecution" && drift ? "border-color:var(--destructive-border); background:var(--destructive-soft);" : ""}">
                <div class="row-between"><strong class="text-xs">${name}</strong><span class="badge ${ok ? "badge-success" : key === "personalExecution" && drift ? "badge-destructive" : "badge-muted"}">${ok ? "已验证" : key === "personalExecution" && drift ? "漂移已关停" : "未放行"}</span></div>
                <span class="mono text-2xs muted">${key}</span>
                <div class="text-2xs ${!ok && key === "personalExecution" && drift ? "" : "muted"}" style="${!ok && key === "personalExecution" && drift ? "color:var(--destructive);" : ""}">${desc}</div>
              </div>
            `
              )
              .join("")}
          </div>
        </section>

        <section class="sheet-chapter">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.bot} 组织服务主体（替代个人常驻迁移）</span>
            <span class="text-2xs muted">调度权威由 collab 统一持有（非浏览器 localStorage）</span>
          </div>
          <div class="box row-between">
            <div>
              <div class="row text-xs font-medium">svc_alert_bot · 飞书告警汇总机器人 <span class="badge ${sc === "recovery-edge" ? "badge-warning" : "badge-success"}">${sc === "recovery-edge" ? "责任人离组已暂停" : "运行中"}</span></div>
              <div class="text-2xs muted">责任人：成员 C · 预算 $4.20 / $20.00 · 天花板：只读项目 + IM 通知（禁无人自动批准高危操作）</div>
            </div>
            <button class="btn btn-outline btn-xs" data-nav-page="12">管理服务主体</button>
          </div>
        </section>

        <section class="sheet-chapter">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.folder} 卷目录与短期不透明挂载句柄</span>
            <span class="after-chip">F08 四类物理卷分根 · 零裸路径</span>
          </div>
          <div class="grid-2">
            <div class="box row-between">
              <div><strong class="text-xs">个人私有卷（独立信封密钥）</strong><div class="mono text-2xs muted">handle: vol_hnd_91c2… · gen #3</div></div>
              <span class="badge ${sc === "quota-pressure" ? "badge-destructive" : "badge-outline"} mono">${sc === "quota-pressure" ? "4.96/5.0G 只读" : "1.8/5.0G · 硬限"}</span>
            </div>
            <div class="box row-between">
              <div><strong class="text-xs">共享项目卷 · acme-core</strong><div class="mono text-2xs muted">handle: vol_hnd_44af… · 只读快照</div></div>
              <span class="badge badge-outline">不可寻址私人根</span>
            </div>
          </div>
        </section>
      </div>
    `

    return window.renderDevicesShell({
      activeDevice: "org-host-bj",
      activeSection: sub,
      isAfter: true,
      bodyHtml,
      state,
      noticesHtml,
      scenarioMsgs: {
        normal: "F14 五路径证明 + 完整 Host 硬件/运行时/密钥视图",
        unconfigured:
          "COGNIA_EXECUTION=disabled · 仅 processReady 亮绿，其余路径明确标注未放行原因",
        "quota-pressure": "物理节点接近磁盘/内存低水位：停扩容保护清理与交互容量",
        "offline-revoked": "Host 失联与 standing 断号：顶栏告警 + 冻结新增",
        "recovery-edge": "runsc 探针漂移已自动关停个人执行入口，服务主体因责任人离组暂停",
        "mode-compare": "个人 single-user Host 与组织 multi-tenant Host 全章节差异对照",
      },
    })
  },
}
