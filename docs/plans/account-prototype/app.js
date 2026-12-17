/* ==========================================================================
   Main Prototype Controller, Cognia Shell Renderer & Full Event Wiring
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA
  const VA = window.COGNIA_VIEWS_ACCOUNT
  const VM = window.COGNIA_VIEWS_MANAGE
  const VS = window.COGNIA_VIEWS_SYNC
  const VU = window.COGNIA_VIEWS_AUTH
  const VR = window.COGNIA_VIEWS_RELATED

  let dangerTimer = null
  let toastSeq = 0

  function pushToast(text, kind) {
    const id = ++toastSeq
    C.STATE.toasts.push({ id, text, kind: kind || "info" })
    renderToastsOnly()
    setTimeout(() => {
      C.STATE.toasts = C.STATE.toasts.filter((x) => x.id !== id)
      renderToastsOnly()
    }, 4200)
  }

  function renderToastsOnly() {
    const el = document.getElementById("toast-stack")
    if (!el) return
    el.innerHTML = C.STATE.toasts
      .map(
        (it) => `
      <div class="toast-item toast-${it.kind}">
        <span>${C.escapeHtml(it.text)}</span>
        <button type="button" class="btn btn-ghost btn-icon-sm" data-action="dismiss-toast" data-id="${it.id}">${C.icon("x")}</button>
      </div>
    `
      )
      .join("")
  }

  function renderPrototypeDock() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    if (S.dockCollapsed) {
      return `
        <div class="proto-dock-collapsed">
          <button type="button" class="proto-btn" data-action="toggle-dock">
            ${zh ? "展开原型控制台" : "Show Prototype Controls"}
          </button>
        </div>
      `
    }

    const routes = [
      { id: "settings-account", label: zh ? "① 账户总览" : "① Account Overview", gap: true },
      {
        id: "manage-dialog",
        label: zh ? "③ 本地账户管理弹窗 (4 Tabs)" : "③ Manage Dialog (4 Tabs)",
        gap: true,
      },
      {
        id: "cloud-signin",
        label: zh ? "④ 云端登录页 / Gate (10 态)" : "④ Cloud Sign-In (10 Views)",
        gap: true,
      },
      {
        id: "lock-screen",
        label: zh ? "锁屏 & 首次建档 Gate (6 态)" : "Lock & First-Run Gate",
        gap: true,
      },
      {
        id: "settings-subscription",
        label: zh ? "② 模型订阅 / 账号中心" : "② Subscription",
        gap: true,
      },
      { id: "settings-security", label: zh ? "安全与隐私" : "Security", gap: true },
      { id: "settings-data", label: zh ? "数据与凭据总览" : "Credentials", gap: false },
      {
        id: "settings-connectivity",
        label: zh ? "连接 & /devices" : "Connectivity & Devices",
        gap: false,
      },
      { id: "settings-external", label: zh ? "外部服务 & 冲突" : "External Services", gap: true },
      { id: "mobile-me", label: zh ? "手机 /me 全套 (4 页)" : "Mobile /me (4 Pages)", gap: true },
    ]

    return `
      <header class="proto-dock">
        <div class="proto-dock-row">
          <span class="proto-brand">
            Cognia 账号现状全量复刻
            <span class="proto-brand-pill">Current As-Is · Zero Omission</span>
          </span>
          <span class="proto-sep"></span>

          <div class="proto-group">
            <span class="proto-label">${zh ? "一键场景:" : "Preset:"}</span>
            <select class="proto-select" data-action="apply-scenario">
              <option value="">${zh ? "选择典型场景…" : "Pick a scenario…"}</option>
              <option value="web-unpaired-screenshot">${zh ? "截图原貌：Web 未配对 + 未登录 (复现 G1)" : "Screenshots ①-④: Web Unpaired (G1)"}</option>
              <option value="official-signed-in-sync">${zh ? "官方账号已登录 + 端到端同步已登记 (桌面)" : "Official Signed-In + Sync Enrolled (Desktop)"}</option>
              <option value="self-hosted-org">${zh ? "自托管组织多租户 + 多组织切换" : "Self-Hosted Org + Multi-Org Switch"}</option>
              <option value="mobile-paired">${zh ? "手机端 /me + 已配对双主机 (G3/G17)" : "Mobile /me + Paired Hosts (G3/G17)"}</option>
              <option value="gaps-lab">${zh ? "全缺口审查模式 (G1–G17 标注开启)" : "All Gaps Inspection Lab (G1–G17)"}</option>
            </select>
          </div>

          <div class="proto-group">
            <span class="proto-label">${zh ? "端形态:" : "Shell:"}</span>
            ${[
              ["web-unpaired", zh ? "Web 未配对" : "Web Unpaired"],
              ["web-paired", zh ? "Web 已配对" : "Web Paired"],
              ["desktop", zh ? "Tauri 桌面" : "Desktop"],
              ["mobile", zh ? "手机壳" : "Mobile"],
            ]
              .map(
                ([id, lbl]) => `
              <button type="button" class="proto-btn ${S.platform === id ? "active" : ""}" data-action="set-platform" data-platform="${id}">${lbl}</button>
            `
              )
              .join("")}
          </div>

          <span class="proto-sep"></span>

          <div class="proto-group">
            <button type="button" class="proto-btn" data-action="toggle-locale">${S.locale === "zh-CN" ? "语言: 中文" : "Lang: EN"}</button>
            <button type="button" class="proto-btn" data-action="toggle-theme">${S.theme === "light" ? "☀ Light" : "☾ Dark"}</button>
            <button type="button" class="proto-btn ${S.showGaps ? "gap-active" : ""}" data-action="toggle-gaps">
              ${S.showGaps ? (zh ? "G1–G17 缺口标注: 开" : "Gaps G1–G17: ON") : zh ? "G1–G17 缺口标注: 关" : "Gaps G1–G17: OFF"}
            </button>
            <button type="button" class="proto-btn" data-action="toggle-dock" title="Hide dock">${zh ? "收起" : "Hide"}</button>
          </div>
        </div>

        <div class="proto-dock-row">
          <div class="proto-nav-tabs">
            ${routes
              .map((r) => {
                const active =
                  r.id === "manage-dialog"
                    ? S.manageDialogOpen
                    : !S.manageDialogOpen && S.activeRoute === r.id
                return `
                <button type="button" class="proto-nav-tab ${active ? "active" : ""}" data-action="dock-nav" data-target="${r.id}">
                  ${r.label}
                  ${S.showGaps && r.gap ? `<span class="gap-dot"></span>` : ""}
                </button>
              `
              })
              .join("")}
          </div>
        </div>
      </header>
    `
  }

  function renderDesktopShell() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const acc = C.getActiveAccount()
    const displayName =
      S.cloudStatus === "active" ? S.cloudUser.displayName : acc ? acc.displayName : "?"
    const init = displayName.trim().slice(0, 1).toUpperCase() || "?"
    const needsReauth = S.cloudStatus === "reauth-required"

    const routeLabels = {
      "settings-account": C.t("account"),
      "settings-subscription": C.t("subscription"),
      "settings-security": C.t("security"),
      "settings-data": C.t("data"),
      "settings-connectivity": C.t("connectivity"),
      "settings-external": C.t("externalServices"),
    }

    const settingsNavGroups = [
      {
        title: zh ? "身份与账户" : "Identity & Account",
        items: [
          { id: "settings-account", icon: "userRound", label: C.t("account") },
          { id: "settings-subscription", icon: "zap", label: C.t("subscription") },
          { id: "settings-security", icon: "shieldCheck", label: C.t("security") },
        ],
      },
      {
        title: zh ? "设备、数据与外部授权" : "Devices, Data & Integrations",
        items: [
          { id: "settings-connectivity", icon: "radioTower", label: C.t("connectivity") },
          { id: "settings-data", icon: "database", label: C.t("data") },
          { id: "settings-external", icon: "cable", label: C.t("externalServices") },
        ],
      },
      {
        title: zh ? "关联入口快捷跳转" : "Other Entry Points",
        items: [
          {
            id: "cloud-signin",
            icon: "cloud",
            label: zh ? "云端登录页 (Gate)" : "Cloud Sign-In Screen",
          },
          {
            id: "lock-screen",
            icon: "lockKeyhole",
            label: zh ? "本地锁屏 / 建档" : "Lock & First-Run Gate",
          },
          { id: "mobile-me", icon: "smartphone", label: zh ? "手机端「我的」" : "Mobile /me Hub" },
        ],
      },
    ]

    let content = ""
    if (S.activeRoute === "settings-account") content = VA.renderAccountOverview()
    else if (S.activeRoute === "settings-subscription") content = VA.renderSubscriptionSection()
    else if (S.activeRoute === "settings-security") content = VR.renderSecuritySection()
    else if (S.activeRoute === "settings-data") content = VR.renderDataCredentialsSection()
    else if (S.activeRoute === "settings-connectivity")
      content = VR.renderConnectivityDevicesSection()
    else if (S.activeRoute === "settings-external") content = VR.renderExternalServicesSection()

    return `
      <!-- Left Icon Rail (matches Screenshot ①) -->
      <aside class="icon-rail">
        <div class="rail-logo" data-action="goto-route" data-route="settings-account" title="Cognia">C</div>
        <button type="button" class="rail-btn" data-action="goto-route" data-route="settings-account" title="${zh ? "对话" : "Chat"}">${C.icon("messageSquare")}</button>
        <button type="button" class="rail-btn ${S.activeRoute === "settings-connectivity" ? "active" : ""}" data-action="goto-route" data-route="settings-connectivity" title="${zh ? "设备控制台 /devices" : "Devices"}">${C.icon("server")}</button>
        <button type="button" class="rail-btn ${S.activeRoute === "settings-external" ? "active" : ""}" data-action="goto-route" data-route="settings-external" title="${zh ? "外部服务" : "External Services"}">${C.icon("cable")}</button>
        <div class="rail-spacer"></div>
        <button type="button" class="rail-btn" data-action="open-approve-dialog" title="${zh ? "通知 / 设备审批" : "Notifications"}">
          ${C.icon("bell")}
          ${S.accountSyncBuildFlag && S.syncIncomingCount > 0 ? `<span class="rail-reauth-dot" style="background:var(--info);"></span>` : ""}
        </button>
        <!-- RailAccountMenu Trigger (bottom of rail) -->
        <button type="button" class="rail-btn rail-avatar-wrap" data-action="toggle-rail-menu" title="${zh ? "侧栏账户菜单 (RailAccountMenu)" : "Rail Account Menu"}">
          <span class="rail-avatar" style="background:${acc ? acc.color : "#7c8cf8"};">${C.escapeHtml(init)}</span>
          ${needsReauth ? `<span class="rail-reauth-dot"></span>` : ""}
        </button>
        <button type="button" class="rail-btn active" data-action="goto-route" data-route="settings-account" title="${C.t("settings")}">${C.icon("settings")}</button>
      </aside>

      <!-- Settings Secondary Navigation -->
      <nav class="settings-nav" aria-label="Settings navigation">
        ${settingsNavGroups
          .map(
            (g) => `
          <div>
            <div class="settings-nav-group-title">${g.title}</div>
            ${g.items
              .map(
                (it) => `
              <button type="button" class="settings-nav-item ${S.activeRoute === it.id ? "active" : ""}" data-action="goto-route" data-route="${it.id}">
                ${C.icon(it.icon)} <span class="truncate">${it.label}</span>
              </button>
            `
              )
              .join("")}
          </div>
        `
          )
          .join("")}
      </nav>

      <!-- Main Settings Pane -->
      <div class="settings-main">
        <header class="settings-header">
          <div class="settings-breadcrumb">
            <button type="button" class="btn btn-ghost btn-icon-sm" data-action="goto-route" data-route="settings-account">${C.icon("arrowLeft")}</button>
            <span class="crumb-root">${C.t("settings")}</span>
            <span class="crumb-sep">&rsaquo;</span>
            <span class="crumb-cur">${routeLabels[S.activeRoute] || C.t("account")}</span>
          </div>
          <div class="settings-header-actions">
            <!-- HeaderAccountSwitcher preview (Subscription session override in chat header) -->
            <button type="button" class="btn btn-ghost btn-xs" data-action="goto-route" data-route="settings-subscription" title="HeaderAccountSwitcher (model subscription account in chat)">
              ${C.icon("userRound")} <span>${S.anthropic.signedIn ? "Claude Max (Work)" : zh ? "未选模型账号" : "No model account"}</span>
            </button>
            <!-- AccountBarButton preview -->
            <button type="button" class="btn btn-ghost btn-xs" data-action="open-manage-dialog" data-tab="profile" title="AccountBarButton (Local account switcher)">
              <span class="avatar" style="width:18px;height:18px;background:${acc ? acc.color : "#7c8cf8"};font-size:10px;">${C.escapeHtml(init)}</span>
              <span>${C.escapeHtml(acc ? acc.displayName : "")}</span>
            </button>
            <button type="button" class="btn btn-ghost btn-icon-sm" data-action="toast-demo" data-msg="${zh ? "设置搜索 / 跳转 (如 ?focus=account-sync 直接打开身份页)" : "Settings finder (?focus=account-sync jumps to Identity tab)"}" title="Search settings">${C.icon("search")}</button>
            <button type="button" class="btn btn-ghost btn-icon-sm" data-action="toggle-rail-menu" title="More">${C.icon("moreVertical")}</button>
          </div>
        </header>

        <div class="settings-scroll" id="settings-scroll">
          ${content}
        </div>
      </div>
    `
  }

  function renderGapDrawer() {
    const id = C.STATE.activeGapId
    if (!id || !C.GAPS[id]) return ""
    const g = C.GAPS[id]
    const allIds = Object.keys(C.GAPS)
    return `
      <aside class="gap-drawer" role="dialog" aria-label="Gap details">
        <h4>
          <span>${g.id} · ${C.escapeHtml(g.severity)}</span>
          <button type="button" class="proto-btn" data-action="close-gap">${C.icon("x")}</button>
        </h4>
        <div style="font-weight:600;color:#fff;margin-bottom:6px;">${C.escapeHtml(g.title)}</div>
        <p><strong style="color:#fca5a5;">现状问题：</strong>${C.escapeHtml(g.whatHappens)}</p>
        <p><strong style="color:#86efac;">建议优化：</strong>${C.escapeHtml(g.fix)}</p>
        <div class="gap-meta">源码定位：${C.escapeHtml(g.evidence)}</div>
        <div class="flex flex-wrap gap-1 mt-3">
          ${allIds
            .map(
              (gid) => `
            <button type="button" class="proto-btn ${gid === id ? "gap-active" : ""}" style="height:22px;padding:0 6px;font-size:10.5px;" data-action="open-gap" data-gap="${gid}">${gid}</button>
          `
            )
            .join("")}
        </div>
      </aside>
    `
  }

  function render() {
    const S = C.STATE
    document.documentElement.classList.toggle("dark", S.theme === "dark")
    document.body.classList.toggle("show-gaps", S.showGaps)

    const scrollEl = document.getElementById("settings-scroll")
    const savedScroll = scrollEl ? scrollEl.scrollTop : 0

    let stageHtml = ""
    if (S.activeRoute === "cloud-signin") stageHtml = VU.renderCloudSignInView()
    else if (S.activeRoute === "lock-screen") stageHtml = VU.renderLockAndGateView()
    else if (S.activeRoute === "mobile-me") stageHtml = VR.renderMobileMeView()
    else stageHtml = renderDesktopShell()

    const root = document.getElementById("app")
    root.innerHTML = `
      <div class="proto-root">
        ${renderPrototypeDock()}
        <div class="app-stage">
          ${stageHtml}
          ${VR.renderRailAccountPopover()}
          ${VM.renderAccountManageDialog()}
          ${VS.renderSyncDialogs()}
          ${VA.renderAvatarCropDialog()}
          ${VA.renderSubscriptionModal()}
          ${VR.renderExternalModals()}
          ${VR.renderMobileDialogs()}
        </div>
        ${renderGapDrawer()}
        <div class="toast-stack" id="toast-stack"></div>
      </div>
    `

    renderToastsOnly()
    const nextScroll = document.getElementById("settings-scroll")
    if (nextScroll && savedScroll > 0) nextScroll.scrollTop = savedScroll
  }

  // Event delegation — every click, input, change, submit handled cleanly
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]")
    if (!el) {
      if (C.STATE.railMenuOpen && !e.target.closest(".rail-popover")) {
        C.STATE.railMenuOpen = false
        render()
      }
      return
    }
    const tag = el.tagName
    if (tag === "FORM" || tag === "SELECT" || tag === "TEXTAREA") return
    if (tag === "INPUT" && el.type !== "checkbox" && el.type !== "radio") return
    const act = el.dataset.action
    const S = C.STATE
    const zh = S.locale === "zh-CN"

    // Backdrop close checks (only when clicking the backdrop itself)
    if (act.endsWith("-backdrop") && e.target !== el) return

    switch (act) {
      case "toggle-dock":
        S.dockCollapsed = !S.dockCollapsed
        break
      case "toggle-locale":
        S.locale = S.locale === "zh-CN" ? "en" : "zh-CN"
        break
      case "toggle-theme":
        S.theme = S.theme === "light" ? "dark" : "light"
        break
      case "set-theme":
        S.theme = el.dataset.theme
        break
      case "toggle-gaps":
        S.showGaps = !S.showGaps
        if (!S.showGaps) S.activeGapId = null
        break
      case "open-gap":
        S.activeGapId = el.dataset.gap
        break
      case "close-gap":
        S.activeGapId = null
        break
      case "dismiss-toast":
        S.toasts = S.toasts.filter((x) => String(x.id) !== el.dataset.id)
        renderToastsOnly()
        return
      case "toast-demo":
        pushToast(el.dataset.msg || "OK", "info")
        return

      case "set-platform":
        S.platform = el.dataset.platform
        S.paired = S.platform === "web-paired" || S.platform === "desktop"
        if (S.platform === "mobile") S.activeRoute = "mobile-me"
        else if (S.activeRoute === "mobile-me") S.activeRoute = "settings-account"
        break

      case "dock-nav":
        S.railMenuOpen = false
        if (el.dataset.target === "manage-dialog") {
          if (["cloud-signin", "lock-screen", "mobile-me"].includes(S.activeRoute))
            S.activeRoute = "settings-account"
          S.manageDialogOpen = true
        } else {
          S.manageDialogOpen = false
          S.activeRoute = el.dataset.target
        }
        break

      case "goto-route":
        S.railMenuOpen = false
        S.manageDialogOpen = false
        S.activeRoute = el.dataset.route
        break

      case "toggle-rail-menu":
        S.railMenuOpen = !S.railMenuOpen
        break

      case "open-manage-dialog":
        S.railMenuOpen = false
        S.manageDialogOpen = true
        if (el.dataset.tab) S.manageTab = el.dataset.tab
        S.manageSelectedId = S.activeAccountId
        break

      case "close-manage-dialog":
      case "close-manage-backdrop":
        S.manageDialogOpen = false
        break

      case "set-manage-tab":
        S.manageTab = el.dataset.tab
        break
      case "select-manage-account":
        S.manageSelectedId = el.dataset.id
        S.dangerPhase = "idle"
        S.dangerTyped = ""
        S.manageSwitchPromptId = null
        break
      case "toggle-create-account":
        S.manageCreateOpen = !S.manageCreateOpen
        break
      case "begin-switch-account":
        S.manageSwitchPromptId = el.dataset.id
        break
      case "cancel-switch-account":
        S.manageSwitchPromptId = null
        break

      case "save-account-name": {
        const inp = document.getElementById("acc-edit-name")
        const acc = S.accounts.find((a) => a.id === el.dataset.id)
        if (acc && inp && inp.value.trim()) {
          acc.displayName = inp.value.trim()
          acc.updatedAt = "2026-12-17"
          pushToast(
            zh
              ? `本地账户已重命名为「${acc.displayName}」（注意：未改应用个人资料与云端名 — G9）`
              : `Renamed local account to "${acc.displayName}"`,
            "success"
          )
        }
        break
      }

      case "lock-now":
        S.manageDialogOpen = false
        S.railMenuOpen = false
        S.activeRoute = "lock-screen"
        S.lockView = "password"
        pushToast(zh ? "本地账户已锁定" : "Account locked", "success")
        break

      case "open-avatar-crop":
        S.avatarCropOpen = true
        break
      case "close-avatar-crop":
      case "close-avatar-crop-backdrop":
        S.avatarCropOpen = false
        break
      case "confirm-avatar-crop": {
        const svg =
          "data:image/svg+xml;utf8," +
          encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><rect width="128" height="128" fill="url(#g)"/><text x="64" y="76" font-size="44" font-family="sans-serif" font-weight="700" fill="#fff" text-anchor="middle">AC</text></svg>`
          )
        S.profile.avatarDataUrl = svg
        S.avatarCropOpen = false
        pushToast(
          zh ? "头像已保存（缩放至 128px 并存本地）" : "Avatar saved locally (128px)",
          "success"
        )
        break
      }
      case "clear-profile-avatar":
        S.profile.avatarDataUrl = null
        break
      case "reset-profile":
        S.profile = {
          displayName: "",
          pronouns: "",
          statusMessage: "",
          timezone: "Asia/Shanghai",
          bio: "",
          avatarDataUrl: null,
        }
        pushToast(zh ? "个人资料已恢复默认" : "Profile reset to default", "success")
        break

      case "copy-text":
        if (navigator.clipboard && el.dataset.text)
          navigator.clipboard.writeText(el.dataset.text).catch(() => {})
        pushToast(zh ? "已复制到剪贴板" : "Copied to clipboard", "success")
        return

      case "anthropic-refresh":
        pushToast(zh ? "Anthropic 订阅会话已刷新" : "Session refreshed", "success")
        return
      case "anthropic-signout":
        S.anthropic.signedIn = false
        pushToast(zh ? "已停用模型订阅账号" : "Deactivated", "success")
        break

      // Subscription AccountCenter
      case "set-sub-panel":
        S.subscriptionPanel = el.dataset.panel
        break
      case "set-sub-filter":
        S.subscriptionFilter = el.dataset.filter
        break
      case "select-sub-account":
        S.subscriptionSelectedId = el.dataset.id
        break
      case "sub-toggle-active": {
        const target = S.subscriptionAccounts.find((a) => a.id === el.dataset.id)
        if (target) {
          const next = !target.active
          S.subscriptionAccounts.forEach((a) => {
            if (a.provider === target.provider) a.active = false
          })
          target.active = next
          if (target.provider === "anthropic") S.anthropic.signedIn = next
        }
        break
      }
      case "sub-set-default": {
        const target = S.subscriptionAccounts.find((a) => a.id === el.dataset.id)
        if (target) {
          S.subscriptionAccounts.forEach((a) => {
            if (a.provider === target.provider) a.isDefault = false
          })
          target.isDefault = true
        }
        break
      }
      case "sub-reauth": {
        const target = S.subscriptionAccounts.find((a) => a.id === el.dataset.id)
        if (target) {
          target.health = "ready"
          target.reauthReason = null
          pushToast(zh ? "重新认证成功" : "Reauthenticated", "success")
        }
        break
      }
      case "open-sub-modal":
        S.subscriptionModal = { kind: el.dataset.kind, accountId: el.dataset.id || null }
        break
      case "close-sub-modal":
      case "close-sub-modal-backdrop":
        S.subscriptionModal = null
        break
      case "confirm-sub-rename": {
        const inp = document.getElementById("sub-rename-input")
        const target = S.subscriptionAccounts.find((a) => a.id === el.dataset.id)
        if (target && inp) target.label = inp.value.trim() || target.email || target.id
        S.subscriptionModal = null
        break
      }
      case "confirm-sub-remove":
        S.subscriptionAccounts = S.subscriptionAccounts.filter((a) => a.id !== el.dataset.id)
        S.subscriptionModal = null
        pushToast(zh ? "已从 Cognia 移除订阅账号" : "Account removed from Cognia", "success")
        break
      case "add-sub-demo":
        S.subscriptionAccounts.push({
          id: "sub-new-" + Date.now(),
          provider: el.dataset.provider,
          label: `${el.dataset.provider.toUpperCase()} Account #2`,
          email: "new@cognia.dev",
          plan: "PRO",
          authMode: "oauth",
          credentialSource: "os-keychain",
          health: "ready",
          active: false,
          isDefault: false,
          expiresAt: "2027-01-15 12:00:00",
          lastRotation: "2026-12-17 16:30:00",
          reauthReason: null,
          usage5h: 5,
          usage7d: 14,
        })
        S.subscriptionModal = null
        break

      // Security Tab
      case "toggle-remember-device": {
        const acc = S.accounts.find((a) => a.id === el.dataset.id)
        if (acc) {
          if (acc.rememberOnDevice) {
            acc.rememberOnDevice = false
            S.rememberConfirmOpen = false
          } else S.rememberConfirmOpen = !S.rememberConfirmOpen
        }
        break
      }
      case "cancel-remember-device":
        S.rememberConfirmOpen = false
        break
      case "qu-start-enroll":
        S.quickUnlockDraft = { kind: el.dataset.method }
        break
      case "qu-cancel":
        S.quickUnlockDraft = null
        break
      case "qu-commit": {
        const acc = S.accounts.find((a) => a.id === el.dataset.id)
        if (acc) {
          acc.quickUnlock = (acc.quickUnlock || []).filter((x) => x.method !== el.dataset.method)
          acc.quickUnlock.push({ method: el.dataset.method, lockedOut: false })
          S.quickUnlockDraft = null
          S.quickUnlockPassword = ""
          pushToast(
            zh
              ? `已启用快速解锁：${el.dataset.method}`
              : `Enrolled quick unlock: ${el.dataset.method}`,
            "success"
          )
        }
        break
      }
      case "qu-remove": {
        const acc = S.accounts.find((a) => a.id === el.dataset.id)
        if (acc)
          acc.quickUnlock = (acc.quickUnlock || []).filter((x) => x.method !== el.dataset.method)
        break
      }
      case "qu-reenable": {
        const acc = S.accounts.find((a) => a.id === el.dataset.id)
        const item = acc && (acc.quickUnlock || []).find((x) => x.method === el.dataset.method)
        if (item) {
          item.lockedOut = false
          pushToast(zh ? "已重新启用" : "Re-enabled", "success")
        }
        break
      }

      // Identity Tab
      case "set-cloud-status":
        S.cloudStatus = el.dataset.status
        break
      case "toggle-deployment-mode":
        S.deploymentMode = S.deploymentMode === "official" ? "self-hosted" : "official"
        if (S.deploymentMode === "self-hosted" && !S.storedGateway)
          S.storedGateway = { baseUrl: "https://cognia.acme.internal", fingerprint: "" }
        break
      case "open-cloud-signin":
        S.manageDialogOpen = false
        S.activeRoute = "cloud-signin"
        S.cloudScreenView = S.deploymentMode === "official" ? "official" : "sign-in"
        S.cloudScreenError = null
        break
      case "cloud-sign-out":
        S.cloudStatus = "signed-out"
        pushToast(
          zh
            ? "已退出云账号（本地档案归属保留 — G2 背景）"
            : "Signed out locally (profile binding preserved)",
          "success"
        )
        break
      case "simulate-g13":
        S.cloudStatus = "active"
        pushToast(
          zh
            ? "G13 复现：写身份投影缓存失败并报错，但凭据与绑定已写入，重读为 active！"
            : "G13: Projection write threw error, yet session reads back active!",
          "error"
        )
        break
      case "simulate-g14":
        pushToast(
          zh
            ? "G14 复现：本机凭据已清但写入绑定停用时间失败；远端撤销调用 0 次，界面仍显示原用户！"
            : "G14: Tokens cleared, binding write failed, 0 revocations, UI still shows old user!",
          "error"
        )
        return
      case "switch-org":
        S.cloudUser.orgId = el.dataset.org
        pushToast(zh ? "已切换组织上下文" : "Switched organization", "success")
        break
      case "toggle-service-version":
        S.serviceVersion =
          S.serviceVersion === "pinned-8dccf4d" ? "candidate-7e48c82" : "pinned-8dccf4d"
        break
      case "refresh-access":
        pushToast(zh ? "已刷新云端登录记录" : "Refreshed cloud logins", "info")
        return
      case "access-ask-end":
        S.accessConfirm = {
          kind: "single",
          id: el.dataset.id,
          label: zh ? "要退出这条云端登录吗？" : "Sign out this login?",
        }
        break
      case "access-ask-others":
        S.accessConfirm = {
          kind: "others",
          label: zh ? "要退出其他所有云端登录吗？" : "Sign out all other cloud logins?",
        }
        break
      case "access-confirm-cancel":
        S.accessConfirm = null
        break
      case "access-confirm-run":
        if (S.accessConfirm) {
          if (S.accessConfirm.kind === "others")
            S.cloudSessions = S.cloudSessions.filter((r) => r.current)
          else S.cloudSessions = S.cloudSessions.filter((r) => r.id !== S.accessConfirm.id)
          S.accessConfirm = null
          pushToast(zh ? "已退出所选登录" : "Selected logins signed out", "success")
        }
        break
      case "access-enroll-pk":
        S.recoveryPasskeys.push({
          id: "pk-" + Date.now(),
          name: "Hardware Security Key",
          createdAt: "Dec 17, 2026, 16:35",
        })
        pushToast(zh ? "已保存账号恢复通行密钥" : "Passkey saved", "success")
        break
      case "access-remove-pk":
        S.recoveryPasskeys = S.recoveryPasskeys.filter((p) => p.id !== el.dataset.id)
        break
      case "link-provider":
        if (!S.linkedProviders.includes(el.dataset.provider))
          S.linkedProviders.push(el.dataset.provider)
        pushToast(
          zh ? `已添加 ${el.dataset.provider} 作为备用登录方式` : `Linked ${el.dataset.provider}`,
          "success"
        )
        break
      case "unlink-provider":
        if (S.linkedProviders.length > 1)
          S.linkedProviders = S.linkedProviders.filter((p) => p !== el.dataset.provider)
        break

      // Deletion (G6)
      case "del-start":
        S.deletionStatus = "confirming"
        S.deletionError = null
        break
      case "del-back":
        S.deletionStatus = "none"
        S.deletionError = null
        break
      case "del-confirm":
        if (
          S.serviceVersion === "candidate-7e48c82" &&
          S.deletionCoolingDays !== S.deletionServerDays
        ) {
          S.deletionError = C.t("ai.delPeriodChanged")
          S.deletionCoolingDays = S.deletionServerDays
          pushToast("HTTP 409 period_changed (7d)", "warning")
        } else {
          S.deletionStatus = "pending"
          S.deletionPurgeDate =
            S.serviceVersion === "pinned-8dccf4d"
              ? "2026-12-24 16:30:00 (实际 7 天! — G6)"
              : "2027-01-16 16:30:00"
          pushToast(zh ? "已安排注销账号" : "Account deletion scheduled", "warning")
        }
        break
      case "del-cancel":
        S.deletionStatus = "none"
        S.deletionError = null
        pushToast(zh ? "已撤销注销" : "Account deletion cancelled", "success")
        break

      // Cloud Deployment Card
      case "dep-check":
        S.deploymentCheckResult = S.deploymentDraftUrl.trim().startsWith("http")
          ? "ready"
          : "unavailable"
        break
      case "dep-use":
        S.storedGateway = {
          baseUrl: S.deploymentDraftUrl.trim(),
          fingerprint: S.deploymentDraftFp.trim(),
        }
        S.deploymentMode = "self-hosted"
        S.deploymentEditing = false
        S.deploymentCheckResult = null
        break
      case "dep-edit":
        S.deploymentEditing = true
        S.deploymentDraftUrl = S.storedGateway ? S.storedGateway.baseUrl : ""
        break
      case "dep-cancel":
        S.deploymentEditing = false
        S.deploymentCheckResult = null
        break
      case "dep-forget":
        S.storedGateway = null
        S.deploymentMode = "official"
        S.deploymentEditing = false
        break

      // Danger Tab
      case "danger-start":
        S.dangerPhase = "confirming"
        S.dangerTyped = ""
        break
      case "danger-undo":
        if (dangerTimer) {
          clearTimeout(dangerTimer)
          dangerTimer = null
        }
        S.dangerPhase = "idle"
        S.dangerTyped = ""
        pushToast(zh ? "已撤销删除" : "Deletion undone", "info")
        break
      case "danger-schedule": {
        const targetId = el.dataset.id
        S.dangerPhase = "scheduled"
        pushToast(
          zh ? "已排定 8 秒后删除本地账户（点撤销可保留）" : "Scheduled deletion in 8s",
          "warning"
        )
        dangerTimer = setTimeout(() => {
          dangerTimer = null
          if (S.accounts.length > 1) {
            S.accounts = S.accounts.filter((a) => a.id !== targetId)
            if (S.activeAccountId === targetId) S.activeAccountId = S.accounts[0].id
            S.manageSelectedId = S.accounts[0].id
          }
          S.dangerPhase = "idle"
          S.dangerTyped = ""
          render()
          pushToast(
            zh
              ? "本地账户已永久删除（官方云账号未注销）"
              : "Local account deleted (cloud account intact)",
            "success"
          )
        }, 8000)
        break
      }

      // Account Sync
      case "toggle-sync-flag":
        S.accountSyncBuildFlag = !S.accountSyncBuildFlag
        break
      case "set-sync-view":
        S.syncView = el.dataset.view
        S.syncSetupPhase = "form"
        S.syncJoinMode = "choose"
        break
      case "sync-setup-start":
        S.syncSetupPhase = "recovery-key"
        S.syncRkDownloaded = false
        S.syncRkAck = false
        S.syncRkTyped = ["", "", "", ""]
        break
      case "sync-rk-download":
        S.syncRkDownloaded = true
        pushToast(zh ? "已下载同步恢复套件 .txt" : "Downloaded sync recovery kit", "success")
        break
      case "sync-rk-commit":
        S.syncSetupPhase = "form"
        S.syncView = "enrolled"
        pushToast(zh ? "此设备已设置同步" : "Sync is set up on this device", "success")
        break
      case "sync-rk-cancel":
        S.syncSetupPhase = "form"
        break
      case "set-sync-join-mode":
        S.syncJoinMode = el.dataset.mode
        S.syncJoinPhase = "start"
        break
      case "set-sync-join-phase":
        S.syncJoinPhase = el.dataset.phase
        break
      case "toggle-sync-class":
        S.syncClasses[el.dataset.cls] = !S.syncClasses[el.dataset.cls]
        break
      case "sync-now":
        S.syncPendingCount = 0
        pushToast(zh ? "已执行端到端同步" : "Synced now", "success")
        break
      case "sync-rotate-keys":
        pushToast(zh ? "同步纪元密钥已轮换" : "Keys rotated", "success")
        return
      case "sync-replace-rk":
        S.syncSetupPhase = "recovery-key"
        break
      case "open-approve-dialog":
        S.syncApproveDialogOpen = true
        S.syncApprovePhase = "review"
        break
      case "close-approve-dialog":
      case "close-approve-dialog-backdrop":
        S.syncApproveDialogOpen = false
        break
      case "approve-begin":
        S.syncApprovePhase = "code"
        break
      case "approve-deny":
        S.syncIncomingCount = 0
        S.syncApproveDialogOpen = false
        pushToast(zh ? "已拒绝设备加入请求" : "Request turned down", "info")
        break
      case "approve-confirm":
        S.syncDevices.push({
          deviceId: "dev-" + Date.now(),
          name: "iPad Pro (Safari)",
          platform: "web",
          self: false,
          addedVia: "approval",
          addedBy: "Alice's MacBook Pro",
        })
        S.syncIncomingCount = 0
        S.syncApproveDialogOpen = false
        pushToast(zh ? "已添加 iPad Pro 到同步空间" : "iPad Pro added to sync", "success")
        break
      case "open-join-choice":
        S.syncJoinChoiceDialogOpen = true
        break
      case "close-join-choice":
      case "close-join-choice-backdrop":
        S.syncJoinChoiceDialogOpen = false
        break
      case "set-join-choice-mode":
        S.syncJoinChoiceMode = el.dataset.mode
        break
      case "confirm-join-choice":
        S.syncJoinChoiceDialogOpen = false
        S.syncEngineStatus = "running"
        pushToast(
          zh
            ? `已备份并按「${S.syncJoinChoiceMode}」方式启动同步`
            : `Backed up and joined via ${S.syncJoinChoiceMode}`,
          "success"
        )
        break
      case "sync-ask-remove-device":
        S.syncRemoveConfirmDeviceId = el.dataset.id
        break
      case "close-sync-remove":
      case "close-sync-remove-backdrop":
        S.syncRemoveConfirmDeviceId = null
        break
      case "confirm-sync-remove":
        S.syncDevices = S.syncDevices.filter((d) => d.deviceId !== el.dataset.id)
        S.syncRemoveConfirmDeviceId = null
        pushToast(
          zh ? "已从同步设备列表移除（该设备下次连接时删除同步密钥）" : "Removed from sync",
          "success"
        )
        break

      // Cloud Sign-In Screen
      case "set-cloud-screen-view":
        S.cloudScreenView = el.dataset.view
        S.cloudScreenError = null
        break
      case "toggle-g2-error":
        S.cloudScreenError = S.cloudScreenError === "g2" ? null : "g2"
        break
      case "simulate-g16":
        S.cloudScreenView = "sign-in"
        S.cloudScreenError = "g16"
        break
      case "cycle-cloud-reauth": {
        const order = [null, "expired", "revoked", "binding-missing", "binding-mismatch"]
        S.cloudScreenReauth = order[(order.indexOf(S.cloudScreenReauth) + 1) % order.length]
        break
      }
      case "toggle-cloud-advanced":
        S.cloudScreenAdvancedOpen = !S.cloudScreenAdvancedOpen
        break
      case "cloud-signin-provider":
        S.cloudStatus = "active"
        S.deploymentMode = "official"
        S.activeRoute = "settings-account"
        S.manageDialogOpen = true
        S.manageTab = "identity"
        pushToast(
          zh
            ? `已通过 ${el.dataset.provider} 登录 Cognia 官方账号`
            : `Signed in via ${el.dataset.provider}`,
          "success"
        )
        break
      case "cloud-signin-org-provider":
        S.cloudScreenView = "choose"
        break
      case "choose-org":
        S.cloudUser.orgId = el.dataset.org
        S.cloudStatus = "active"
        S.deploymentMode = "self-hosted"
        S.activeRoute = "settings-account"
        S.manageDialogOpen = true
        S.manageTab = "identity"
        break
      case "cloud-continue-offline":
        S.activeRoute = "settings-account"
        pushToast(zh ? "已选择离线继续，回到账户设置" : "Continuing offline", "info")
        break
      case "cloud-cancel-signin":
        S.cloudScreenView = "official"
        break

      // Lock Screen & Gate
      case "set-lock-view":
        S.lockView = el.dataset.view
        S.lockSubmittingStage = -1
        break
      case "set-lock-quick-method":
        S.lockQuickMethod = el.dataset.method
        S.lockPinDigits = ""
        S.lockPatternNodes = []
        break
      case "toggle-lock-pw-vis":
        S.lockPasswordVisible = !S.lockPasswordVisible
        break
      case "toggle-lock-remember":
        S.lockRemember = !S.lockRemember
        break
      case "toggle-fr-ack":
        S.firstRunRecoveryAck = !S.firstRunRecoveryAck
        break
      case "download-local-rk":
        pushToast(
          zh ? "已下载本地保险库恢复密钥 .txt" : "Downloaded Local Vault Recovery Key",
          "success"
        )
        return
      case "first-run-continue":
        S.activeRoute = "cloud-signin"
        S.cloudScreenView = "official"
        break
      case "cycle-lock-watchdog": {
        const order = ["none", "slow", "stuck"]
        S.lockWatchdog = order[(order.indexOf(S.lockWatchdog) + 1) % order.length]
        if (S.lockWatchdog !== "none") S.lockSubmittingStage = 2
        else S.lockSubmittingStage = -1
        break
      }
      case "toggle-lock-autofail":
        S.lockAutoUnlockFail = S.lockAutoUnlockFail ? null : "secret-missing"
        break
      case "lock-reset-demo":
        S.lockSubmittingStage = -1
        S.lockWatchdog = "none"
        break
      case "reset-local-storage":
        S.lockView = "first-run"
        pushToast(zh ? "已重置本地数据，进入首次建档" : "Local storage reset", "warning")
        break
      case "pin-key": {
        const k = el.dataset.key
        if (k === "C") S.lockPinDigits = ""
        else if (k === "⌫") S.lockPinDigits = S.lockPinDigits.slice(0, -1)
        else if (S.lockPinDigits.length < 6) S.lockPinDigits += k
        break
      }
      case "pattern-node": {
        const n = Number(el.dataset.node)
        if (!S.lockPatternNodes.includes(n)) S.lockPatternNodes.push(n)
        break
      }
      case "pattern-clear":
        S.lockPatternNodes = []
        break
      case "simulate-unlock": {
        S.lockSubmittingStage = 0
        render()
        ;[1, 2, 3].forEach((st, i) => {
          setTimeout(
            () => {
              if (C.STATE.activeRoute !== "lock-screen") return
              C.STATE.lockSubmittingStage = st
              render()
              if (st === 3) {
                setTimeout(() => {
                  C.STATE.lockSubmittingStage = -1
                  C.STATE.activeRoute = "settings-account"
                  render()
                  pushToast(zh ? "本地档案已解锁" : "Profile unlocked", "success")
                }, 350)
              }
            },
            (i + 1) * 320
          )
        })
        return
      }

      // Security, Connectivity, External, Mobile
      case "toggle-security-policy":
        S.securityPolicy[el.dataset.key] = !S.securityPolicy[el.dataset.key]
        break
      case "test-biometric":
        pushToast(zh ? "生物识别验证成功" : "Biometric verification succeeded", "success")
        return
      case "set-conn-panel":
        S.connectivityPanel = el.dataset.panel
        break
      case "toggle-paired":
        S.paired = !S.paired
        if (S.platform.startsWith("web")) S.platform = S.paired ? "web-paired" : "web-unpaired"
        break
      case "switch-runtime-host":
        S.companionHosts.forEach((h) => {
          h.active = h.hostId === el.dataset.id
        })
        pushToast(zh ? "已切换运行目标 Host" : "Switched runtime target Host", "success")
        break
      case "open-ext-site":
        S.externalSiteModalOpen = true
        break
      case "close-ext-site":
      case "close-ext-site-backdrop":
        S.externalSiteModalOpen = false
        break
      case "open-identity-merge":
        S.identityMergeModalOpen = true
        break
      case "close-identity-merge":
      case "close-identity-merge-backdrop":
        S.identityMergeModalOpen = false
        break

      case "set-mobile-sub":
        S.mobileSubRoute = el.dataset.sub
        break
      case "set-mobile-sub-cloud":
        S.mobileSubRoute = "cloud-account"
        break
      case "open-mobile-signout":
        S.mobileSignOutDialogOpen = true
        S.mobileSignOutPending = false
        break
      case "close-mobile-signout-backdrop":
        S.mobileSignOutDialogOpen = false
        break
      case "cancel-mobile-signout":
        if (S.mobileSignOutPending) {
          S.mobileSignOutDialogOpen = false
          pushToast(
            zh
              ? "G17 复现：弹窗已关闭，但后台移除已完成 → 提示已断开并跳转 /pair！"
              : "G17: Dialog closed, but background removal still completed & routed!",
            "warning"
          )
        } else {
          S.mobileSignOutDialogOpen = false
        }
        break
      case "confirm-mobile-signout":
        if (!S.paired) {
          S.mobileSignOutDialogOpen = false
          pushToast(
            zh
              ? "G3 复现：当前无任何配对主机（移除调用 0 次），仍提示「已断开，桌面配对已清除」！"
              : "G3: 0 hosts paired, yet toasted 'Disconnected — desktop pairing cleared'!",
            "error"
          )
        } else {
          S.mobileSignOutPending = true
          render()
          setTimeout(() => {
            if (C.STATE.mobileSignOutDialogOpen) {
              C.STATE.mobileSignOutPending = false
              C.STATE.mobileSignOutDialogOpen = false
              C.STATE.mobileFallbackDialogOpen = true
              render()
            }
          }, 900)
          return
        }
        break
      case "close-mobile-fallback":
      case "close-mobile-fallback-backdrop":
        S.mobileFallbackDialogOpen = false
        break
      case "confirm-mobile-fallback":
        S.mobileFallbackDialogOpen = false
        S.paired = false
        pushToast(
          zh
            ? "已断开原桌面主机（本机数据与 Cognia 云账号保留）"
            : "Disconnected desktop Host (local & cloud intact)",
          "success"
        )
        break
      default:
        return
    }

    render()
  })

  // Form submit handlers
  document.addEventListener("submit", (e) => {
    const form = e.target.closest("form[data-action]")
    if (!form) return
    e.preventDefault()
    const act = form.dataset.action
    const S = C.STATE
    const zh = S.locale === "zh-CN"

    if (act === "submit-create-account") {
      const name = (document.getElementById("new-acc-name")?.value || "").trim()
      const pw = document.getElementById("new-acc-pw")?.value || ""
      if (!name || pw.length < 8) {
        pushToast(
          zh ? "请输入账户名且密码至少 8 位" : "Enter a name and password (min 8 chars)",
          "error"
        )
        return
      }
      const id = "acc-" + Date.now()
      S.accounts.push({
        id,
        displayName: name,
        avatarDataUrl: null,
        color: "#10b981",
        createdAt: "2026-12-17",
        updatedAt: "2026-12-17",
        deviceManaged: false,
        rememberOnDevice: false,
        quickUnlock: [],
      })
      S.manageSelectedId = id
      S.manageCreateOpen = false
      pushToast(zh ? `已创建本地账户「${name}」` : `Created local account "${name}"`, "success")
      render()
    } else if (act === "confirm-switch-account") {
      S.activeAccountId = form.dataset.id
      S.unlockedAccountId = form.dataset.id
      S.manageSwitchPromptId = null
      pushToast(zh ? "已切换活动本地账户" : "Switched active local account", "success")
      render()
    } else if (act === "change-password-form") {
      pushToast(zh ? "本地账户密码已修改" : "Password changed", "success")
    } else if (act === "rotate-local-rk") {
      pushToast(
        zh
          ? "已生成新的本地保险库恢复密钥，旧密钥立即失效"
          : "New Local Vault Recovery Key generated",
        "success"
      )
    } else if (act === "confirm-remember-device") {
      const acc = S.accounts.find((a) => a.id === form.dataset.id)
      if (acc) acc.rememberOnDevice = true
      S.rememberConfirmOpen = false
      pushToast(
        zh
          ? "已开启本设备自动解锁（空闲锁定将不再生效）"
          : "Automatic unlock enabled on this device",
        "success"
      )
      render()
    } else if (act === "first-run-create") {
      S.lockView = "first-run-recovery"
      render()
    } else if (act === "simulate-unlock") {
      S.lockSubmittingStage = 0
      render()
      ;[1, 2, 3].forEach((st, i) => {
        setTimeout(
          () => {
            if (C.STATE.activeRoute !== "lock-screen") return
            C.STATE.lockSubmittingStage = st
            render()
            if (st === 3) {
              setTimeout(() => {
                C.STATE.lockSubmittingStage = -1
                C.STATE.activeRoute = "settings-account"
                render()
                pushToast(zh ? "本地档案已解锁" : "Profile unlocked", "success")
              }, 350)
            }
          },
          (i + 1) * 320
        )
      })
    } else if (
      act === "cloud-code-submit" ||
      act === "cloud-manual-submit" ||
      act === "cloud-redeem-inv" ||
      act === "cloud-claim-org"
    ) {
      S.cloudStatus = "active"
      S.activeRoute = "settings-account"
      S.manageDialogOpen = true
      S.manageTab = "identity"
      pushToast(zh ? "登录完成" : "Sign-in completed", "success")
      render()
    }
  })

  // Select / Input live binding without losing caret focus on text inputs
  document.addEventListener("change", (e) => {
    const el = e.target
    const S = C.STATE
    if (el.dataset.action === "apply-scenario" && el.value) {
      C.applyScenario(el.value)
      render()
      return
    }
    if (el.dataset.action === "quick-switch-account") {
      S.activeAccountId = el.value
      S.unlockedAccountId = el.value
      render()
      return
    }
    if (el.dataset.action === "set-autolock") {
      S.autoLockMinutes = Number(el.value)
      render()
      return
    }
    if (el.dataset.action === "set-sync-view-select") {
      S.syncView = el.value
      S.syncSetupPhase = "form"
      render()
      return
    }
    if (el.dataset.action === "set-sync-engine-status") {
      S.syncEngineStatus = el.value
      render()
      return
    }
    if (el.dataset.action === "sync-rk-ack") {
      S.syncRkAck = el.checked
      render()
      return
    }
    if (el.dataset.bind) {
      const path = el.dataset.bind.split(".")
      if (path.length === 2) S[path[0]][path[1]] = el.value
      else S[path[0]] = el.value
      render()
    }
  })

  document.addEventListener("input", (e) => {
    const el = e.target
    const S = C.STATE
    if (el.dataset.action === "preview-strength") {
      const meter = document.getElementById("sec-pw-meter")
      if (meter) {
        const { score, label } = C.passwordStrength(el.value)
        meter.innerHTML = el.value
          ? `<div class="strength-bars">${[1, 2, 3, 4].map((n) => `<div class="strength-bar ${score >= n ? "s" + score : ""}"></div>`).join("")}</div><div class="text-11 text-muted mt-1">${label}</div>`
          : ""
      }
      return
    }
    if (el.dataset.action === "sync-rk-char") {
      S.syncRkTyped[Number(el.dataset.idx)] = el.value.slice(-1)
      render()
      return
    }
    if (el.dataset.bind) {
      const id = el.id
      const pos = el.selectionStart
      const path = el.dataset.bind.split(".")
      if (path.length === 2) S[path[0]][path[1]] = el.value
      else S[path[0]] = el.value
      // Preserve live preview updates without breaking focus
      render()
      if (id) {
        const next = document.getElementById(id)
        if (next) {
          next.focus()
          try {
            next.setSelectionRange(pos, pos)
          } catch {}
        }
      }
    }
  })

  // Boot with exact Screenshot ①-④ baseline so user immediately recognizes current app!
  C.applyScenario("web-unpaired-screenshot")
  render()
})()
