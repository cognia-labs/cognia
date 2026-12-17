/* ==========================================================================
   Main Controller for Full-Ecosystem Account & Sign-In Redesign Prototype
   ========================================================================== */
;(function () {
  "use strict"
  const { SVG, STATE, esc, activeProfile } = window.R

  function toast(msg) {
    const id = Date.now() + Math.random()
    STATE.toasts.push({ id, msg })
    renderToasts()
    setTimeout(() => {
      STATE.toasts = STATE.toasts.filter((t) => t.id !== id)
      renderToasts()
    }, 3400)
  }
  function renderToasts() {
    const el = document.getElementById("rd-toasts")
    if (el)
      el.innerHTML = STATE.toasts.map((t) => `<div class="toast">${esc(t.msg)}</div>`).join("")
  }

  function renderDock() {
    const S = STATE
    const surfaces = [
      ["overview", "① 账户总览重构（修 G1/G8/G9/G10/G11/G13/G14）"],
      ["manage", "② 本地账户管理弹窗（修 G4/G5/G6/G7）"],
      ["signin", "③ 云端登录流 · 6 模式 × 4 端（修 G2/G5/G15/G16）"],
      ["mobile", "④ 手机端 /me 全套（修 G1/G3/G9/G17）"],
    ]
    return `
      <header class="dock">
        <div class="dock-row">
          <span class="dock-title">Cognia 账号体系全量重构原型 <span class="dock-pill">G1–G17 Full Closure</span></span>
          <span class="dock-sep"></span>
          <span class="dock-label">端形态：</span>
          ${[
            ["web-unpaired", "Web 未配对"],
            ["desktop", "Tauri 桌面"],
            ["mobile", "Capacitor 手机"],
            ["cli", "CLI 无头"],
          ]
            .map(
              ([id, lbl]) =>
                `<button type="button" class="dock-btn ${S.shell === id ? "active" : ""}" data-action="set-shell" data-shell="${id}">${lbl}</button>`
            )
            .join("")}
          <span class="dock-sep"></span>
          <button type="button" class="dock-btn" data-action="toggle-theme">${S.theme === "light" ? "☀ Light" : "☾ Dark"}</button>
        </div>
        <div class="dock-row">
          ${surfaces.map(([id, lbl]) => `<button type="button" class="dock-btn ${S.surface === id ? "active" : ""}" data-action="goto-surface" data-surface="${id}">${lbl}</button>`).join("")}
        </div>
      </header>
    `
  }

  function renderDesktopChrome(innerHtml, crumb) {
    const S = STATE
    const prof = activeProfile()
    return `
      <aside class="icon-rail">
        <div class="rail-logo" data-action="goto-surface" data-surface="overview">C</div>
        <button type="button" class="rail-btn ${S.surface === "overview" ? "active" : ""}" data-action="goto-surface" data-surface="overview" title="账户总览">${SVG.userRound}</button>
        <button type="button" class="rail-btn ${S.surface === "manage" ? "active" : ""}" data-action="goto-surface" data-surface="manage" title="本地账户管理">${SVG.usersRound}</button>
        <button type="button" class="rail-btn ${S.surface === "signin" ? "active" : ""}" data-action="goto-surface" data-surface="signin" title="云端登录流">${SVG.cloud}</button>
        <button type="button" class="rail-btn ${S.surface === "mobile" ? "active" : ""}" data-action="goto-surface" data-surface="mobile" title="手机 /me">${SVG.smartphone}</button>
        <div class="rail-spacer"></div>
        <span class="avatar" style="width:28px;height:28px;background:${prof.color};font-size:11px;margin-bottom:4px;">${esc(prof.name.slice(0, 1).toUpperCase())}</span>
        <button type="button" class="rail-btn active">${SVG.settings}</button>
      </aside>
      <nav class="settings-nav">
        <div>
          <div class="settings-nav-title">账号与身份重构</div>
          <button type="button" class="settings-nav-item ${S.surface === "overview" ? "active" : ""}" data-action="goto-surface" data-surface="overview">${SVG.userRound} 账户总览（四对象分层）</button>
          <button type="button" class="settings-nav-item ${S.surface === "manage" ? "active" : ""}" data-action="goto-surface" data-surface="manage">${SVG.usersRound} 本地账户与同步管理</button>
          <button type="button" class="settings-nav-item ${S.surface === "signin" ? "active" : ""}" data-action="goto-surface" data-surface="signin">${SVG.cloud} 统一登录流（6模式×4端）</button>
          <button type="button" class="settings-nav-item ${S.surface === "mobile" ? "active" : ""}" data-action="goto-surface" data-surface="mobile">${SVG.smartphone} 手机端 /me 重构</button>
        </div>
      </nav>
      <div class="settings-main">
        <div class="settings-header">
          <div class="flex items-center gap-2 text-sm">
            <b>设置</b> <span class="text-muted">&rsaquo;</span> <span class="text-muted">${crumb}</span>
          </div>
          <span class="badge badge-outline">${S.shell} · ${S.serviceVersion === "candidate-7e48c82" ? "新服务 7e48c82" : "锁定服务 8dccf4d"}</span>
        </div>
        <div class="settings-scroll">${innerHtml}</div>
      </div>
    `
  }

  function render() {
    const S = STATE
    document.documentElement.classList.toggle("dark", S.theme === "dark")
    let stageHtml = ""
    if (S.surface === "overview")
      stageHtml = renderDesktopChrome(window.R_OVERVIEW.renderOverview(), "账户总览")
    else if (S.surface === "manage")
      stageHtml = renderDesktopChrome(window.R_MANAGE.renderManagePage(), "本地账户管理")
    else if (S.surface === "signin") stageHtml = window.R_SIGNIN.renderSignInSurface()
    else stageHtml = window.R_MOBILE.renderMobileSurface()

    document.getElementById("app").innerHTML = `
      <div class="root">
        ${renderDock()}
        <div class="stage">
          ${stageHtml}
          ${window.R_MANAGE.renderModals()}
          ${window.R_MOBILE.renderMobileModal()}
        </div>
        <div class="toast-wrap" id="rd-toasts"></div>
      </div>
    `
    renderToasts()
  }

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]")
    if (!el) return
    if (el.tagName === "SELECT" || (el.tagName === "INPUT" && el.type !== "checkbox")) return
    const act = el.dataset.action
    const S = STATE
    if (act === "close-modals" && el.classList.contains("modal-backdrop") && e.target !== el) return

    switch (act) {
      case "toggle-theme":
        S.theme = S.theme === "light" ? "dark" : "light"
        break
      case "toast":
        toast(el.dataset.msg || "OK")
        return
      case "goto-surface":
        S.surface = el.dataset.surface
        S.profileMenuOpen = false
        break
      case "set-shell":
        S.shell = el.dataset.shell
        if (S.shell === "web-unpaired") S.paired = false
        if (S.shell === "desktop") S.paired = true
        if (S.shell === "mobile") {
          S.surface = "mobile"
          S.signInTransport = "mobile-inapp"
        }
        if (S.shell === "cli") {
          S.surface = "signin"
          S.signInTransport = "cli-device"
          S.signInView = "device-code"
        }
        break
      case "set-cloud-status":
        S.cloudStatus = el.dataset.status
        S.partialOutcome = null
        break
      case "trigger-partial":
        S.partialOutcome = el.dataset.kind
        break
      case "clear-partial":
        S.partialOutcome = null
        toast("已按同身份完成补写 / 重试，状态一致")
        break
      case "open-manage":
        S.surface = "manage"
        if (el.dataset.tab) S.manageTab = el.dataset.tab
        break
      case "select-manage-prof":
        S.manageSelectedId = el.dataset.id
        break
      case "set-manage-tab":
        S.manageTab = el.dataset.tab
        break
      case "set-svc":
        S.serviceVersion = el.dataset.ver
        break
      case "toggle-prof-remember": {
        const p = activeProfile()
        p.rememberOnDevice = !p.rememberOnDevice
        toast(
          p.rememberOnDevice
            ? "已开启自动解锁（总览同步标明空闲锁定未生效）"
            : "已关闭自动解锁（恢复空闲锁定）"
        )
        break
      }
      case "toggle-sync-scope":
        S.syncScopeOpen = !S.syncScopeOpen
        break
      case "resolve-ext": {
        const it = S.externalLinks.find((x) => x.id === el.dataset.id)
        if (it) {
          it.status = "ok"
          it.detail = "已手动确认处理，连接正常"
          toast(`已处理：${it.name}`)
        }
        break
      }
      case "open-signout-modal":
        S.signOutModalOpen = true
        break
      case "confirm-signout":
        S.signOutModalOpen = false
        S.cloudStatus = "signed-out"
        toast("退出完成：本机凭据已清 · 绑定已停用 · 远端令牌已撤销")
        break
      case "open-sync-self-remove":
        S.syncSelfRemoveModal = true
        break
      case "toggle-self-remove-lock":
        S.syncSelfRemoveLockLocal = !S.syncSelfRemoveLockLocal
        break
      case "confirm-sync-self-remove":
        S.syncSelfRemoveModal = false
        toast(
          S.syncSelfRemoveLockLocal
            ? "本机已退出同步并锁定本地档案（本地数据完好保留）"
            : "本机已退出同步（本地数据完好保留）"
        )
        break
      case "sim-g6-409":
        S.deletionPhase = "period-mismatch"
        S.deletionDays = 7
        break
      case "del-reconfirm-7d":
        S.deletionPhase = "pending"
        toast("服务端二次核对 7 天一致，已受理注销")
        break
      case "del-reset":
        S.deletionPhase = "idle"
        S.deletionDays = 30
        break
      case "close-modals":
        S.signOutModalOpen = false
        S.syncSelfRemoveModal = false
        break

      // Sign-in surface actions
      case "set-transport":
        S.signInTransport = el.dataset.tr
        S.signInView = S.signInTransport === "cli-device" ? "device-code" : "handoff"
        S.fallbackOpen = S.signInTransport === "desktop"
        break
      case "signin-view":
        S.signInView = el.dataset.view
        S.profileMenuOpen = false
        break
      case "toggle-invite":
        S.pendingInvite = S.pendingInvite ? null : { orgName: "Acme AI Labs" }
        break
      case "toggle-prof-menu":
        S.profileMenuOpen = !S.profileMenuOpen
        break
      case "pick-signin-profile":
        S.activeProfileId = el.dataset.id
        S.profileMenuOpen = false
        break
      case "pick-srv-official":
        S.server = {
          kind: "official",
          name: "Cognia 官方云",
          host: "id.cognia.app",
          providers: ["feishu", "github", "google", "apple"],
          hasLogto: false,
          passkeyRecovery: true,
        }
        S.signInView = "signin"
        break
      case "pick-srv-custom":
        S.server = { ...S.savedServers[0] }
        S.signInView = "signin"
        break
      case "pick-srv-offline-build":
        S.server = {
          kind: "offline-build",
          name: "纯本地离线构建",
          host: "local-only (无云服务)",
          providers: [],
          hasLogto: false,
          passkeyRecovery: false,
        }
        S.signInView = "signin"
        break
      case "toggle-picker-adv":
        S.pickerAdvanced = !S.pickerAdvanced
        break
      case "start-login":
        S.activeProvider = el.dataset.provider
        S.signInView = S.signInTransport === "cli-device" ? "device-code" : "handoff"
        break
      case "toggle-fallback":
        S.fallbackOpen = !S.fallbackOpen
        break
      case "paste-sample-cb":
        S.callbackInput = "cognia://logto/callback?code=ac_9f2a8b14e7c3&state=st_77d10a"
        break
      case "sim-handoff-ok":
        S.cloudStatus = "active"
        S.signInView = S.server.kind === "custom" ? "choose-org" : "signin"
        if (S.server.kind !== "custom") {
          S.surface = "overview"
          toast("登录成功，已进入账户总览")
        }
        break

      // Mobile actions
      case "set-mob-sub":
        S.mobileSub = el.dataset.sub
        break
      case "toggle-paired":
        S.paired = !S.paired
        break
      case "open-mob-disconnect":
        S.mobileDisconnectOpen = true
        S.mobileDisconnectSubmitting = false
        break
      case "close-mob-disconnect":
        S.mobileDisconnectOpen = false
        break
      case "confirm-mob-disconnect":
        S.mobileDisconnectSubmitting = true
        render()
        setTimeout(() => {
          S.mobileDisconnectSubmitting = false
          S.mobileDisconnectOpen = false
          S.paired = false
          render()
          toast("已断开「Alice's MacBook Pro」配对（本机数据与 Cognia 云账号保留）")
        }, 700)
        return
      default:
        return
    }
    render()
  })

  document.addEventListener("change", (e) => {
    if (e.target.dataset.action === "switch-profile") {
      STATE.activeProfileId = e.target.value
      render()
    }
  })

  document.addEventListener("input", (e) => {
    if (e.target.dataset.bind === "callbackInput") {
      const pos = e.target.selectionStart
      STATE.callbackInput = e.target.value
      render()
      const next = document.getElementById("rd-cb-inp")
      if (next) {
        next.focus()
        try {
          next.setSelectionRange(pos, pos)
        } catch {}
      }
    }
  })

  render()
})()
