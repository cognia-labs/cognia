/* v3 Interactive Prototype Controller — 12 Real Cognia Pages + 3 Modes + 4 Roles + 6 Scenarios */

;(function () {
  const ROLE_LABELS = {
    "member-a": "成员 A（所有者）",
    "member-b": "同组 B（协作成员）",
    "org-admin": "组织管理员 M（配额/暂停/回收）",
    "platform-ops": "平台运维 Ops（密钥/模板/部署）",
  }

  window.roleLabel = function (role) {
    return ROLE_LABELS[role] || ROLE_LABELS["member-a"]
  }

  const VALID_SCENARIOS = window.SCENARIOS.map((s) => s.id)
  const qs = new URLSearchParams(window.location.search)
  const initialPage = Math.min(12, Math.max(1, parseInt(qs.get("page") || "1", 10) || 1))
  const initialMode = ["before", "xray", "after"].includes(qs.get("mode"))
    ? qs.get("mode")
    : "before"
  const initialRole = ROLE_LABELS[qs.get("role")] ? qs.get("role") : "member-a"
  const initialScenario = VALID_SCENARIOS.includes(qs.get("scenario"))
    ? qs.get("scenario")
    : "normal"
  const captureMode = qs.get("capture") === "1"

  const state = {
    pageId: initialPage,
    mode: initialMode,
    role: initialRole,
    scenario: initialScenario,
    dark: qs.get("dark") === "1",
    summaryOpen: false,
    // Page 1
    p1PickerOpen: true,
    p1CuOpen: true,
    p1HostDialog: qs.get("dialog") === "1",
    p1CuTarget: "local",
    p1PublishOpen: qs.get("publish") === "1",
    p1BoundaryOpen: true,
    // Page 2
    p2Sel: "run-1",
    p2Tab: "overview",
    p2SteerVal: "",
    p2WorkerLost: true,
    p2ReclaimOpen: qs.get("dialog") === "1",
    // Page 3
    p3Sub: qs.get("sub") || "overview",
    p3Timing: true,
    p3RunscDrift: qs.get("drift") === "1",
    // Page 4
    p4Sub: qs.get("sub") || "access",
    p4Dur: "never",
    p4Cap: "files.read",
    p4Promote: qs.get("dialog") === "1",
    p4AfterTab: qs.get("sub") || "outgoing",
    p4IssueOpen: qs.get("dialog") === "1",
    p4RevokedAssist: false,
    p4IncomingAccepted: false,
    // Page 5
    p5Resume: "retry",
    p5CapMode: "unlimited",
    p5Saturated: qs.get("sat") === "1",
    p5Reclaim: qs.get("dialog") === "1",
    // Page 6
    p6Sub: qs.get("sub") || "managed",
    p6ConfigOpen: qs.get("cfg") === "1",
    p6AfterTab: qs.get("sub") || "org-desktop",
    p6Tamper: qs.get("tamper") === "1",
    p6RetryErr: qs.get("retryerr") === "1",
    p6DiskMode: "encrypted",
    // Page 7
    p7Busy: qs.get("dialog") === "1",
    p7ViewMode: qs.get("view") || "crop",
    p7Preempt: qs.get("preempt") === "1",
    p7LockedCut: false,
    p7ChInput: false,
    p7ChUp: false,
    p7ChDown: false,
    p7ChClipW: false,
    p7ChClipR: false,
    // Page 8
    p8Sub: qs.get("sub") || "shared",
    p8AfterSub: qs.get("sub") || "people",
    p8Offboard: qs.get("dialog") === "1",
    // Page 9
    p9Sub: qs.get("sub") || "servers",
    p9AfterSub: qs.get("sub") || "servers",
    p9Switched: qs.get("switched") === "1",
    // Page 10
    p10Sub: qs.get("sub") || "sandbox",
    p10AfterSub: qs.get("sub") || "sandbox",
    p10Net: "on",
    // Page 11
    p11Sub: qs.get("sub") || "companion",
    p11AfterSub: qs.get("sub") || "companion",
    // Page 12
    p12Sub: qs.get("sub") || "connections",
    p12AfterSub: qs.get("sub") || "service-principals",
    p12Reassigned: qs.get("reassigned") === "1",
  }

  if (captureMode) document.body.classList.add("capture-mode")
  if (qs.get("nodrawer") === "1") document.body.classList.add("no-drawer")

  function currentPage() {
    return window.PAGES.find((p) => p.id === state.pageId) || window.PAGES[0]
  }

  function totalIssues() {
    return window.PAGES.reduce((acc, p) => acc + p.issues.length, 0)
  }

  function render() {
    document.documentElement.classList.toggle("dark", state.dark)
    document.body.classList.remove("mode-before", "mode-xray", "mode-after")
    document.body.classList.add(`mode-${state.mode}`)

    const page = currentPage()
    const renderer = window.PAGE_RENDERERS[page.id]

    const pageSel = document.getElementById("proto-page-select")
    if (pageSel && pageSel.options.length === 0) {
      window.PAGES.forEach((p) => {
        const opt = document.createElement("option")
        opt.value = String(p.id)
        opt.textContent = `${p.num} · ${p.short} (${p.issues.length})`
        pageSel.appendChild(opt)
      })
    }
    if (pageSel) pageSel.value = String(state.pageId)

    const scSel = document.getElementById("proto-scenario-select")
    if (scSel && scSel.options.length === 0) {
      window.SCENARIOS.forEach((s) => {
        const opt = document.createElement("option")
        opt.value = s.id
        opt.textContent = s.label
        scSel.appendChild(opt)
      })
    }
    if (scSel) scSel.value = state.scenario

    document.querySelectorAll("[data-set-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-set-mode") === state.mode)
    })

    const roleSel = document.getElementById("proto-role-select")
    if (roleSel) roleSel.value = state.role
    const roleWrap = document.getElementById("proto-role-wrap")
    if (roleWrap) roleWrap.style.opacity = state.mode === "after" ? "1" : "0.55"
    const scWrap = document.getElementById("proto-scenario-wrap")
    if (scWrap) scWrap.style.opacity = state.mode === "after" ? "1" : "0.55"

    const issueTotalEl = document.getElementById("proto-issue-count")
    if (issueTotalEl) issueTotalEl.textContent = String(totalIssues())

    document.getElementById("tb-title").textContent = page.short
    document.getElementById("tb-route").textContent = page.route

    const tbAccount = document.getElementById("tb-account-label")
    const tbAvatar = document.getElementById("tb-avatar")
    if (state.mode === "after") {
      const map = {
        "member-a": ["A", "成员 A · Acme"],
        "member-b": ["B", "同组 B · Acme"],
        "org-admin": ["M", "管理员 M · Acme"],
        "platform-ops": ["O", "运维 Ops"],
      }
      const [ch, lbl] = map[state.role] || map["member-a"]
      tbAvatar.textContent = ch
      tbAccount.textContent = lbl
    } else {
      tbAvatar.textContent = "A"
      tbAccount.textContent = "成员 A"
    }

    // Authentic 56px GuildRail (12 pages cleanly grouped: Chat | Core Devices/Runs/Servers | Settings Surfaces)
    const rail = document.getElementById("guild-rail")
    const mkBtn = (p) => `
      <button class="rail-btn ${p.id === page.id ? "active" : ""}" data-nav-page="${p.id}" title="${p.num} · ${p.short} (${p.route})">
        ${window.ICONS[p.icon]}
        ${state.mode === "xray" ? `<span class="rail-bug-dot"></span>` : ""}
      </button>`

    rail.innerHTML = `
      <div class="rail-org" title="Acme 组织工作区" data-nav-page="8">AC<span class="rail-org-dot"></span></div>
      <div class="rail-nub"></div>
      ${mkBtn(window.PAGES[0])}
      <div class="rail-nub"></div>
      ${window.PAGES.slice(1, 9).map(mkBtn).join("")}
      <div class="rail-nub"></div>
      ${window.PAGES.slice(9, 12).map(mkBtn).join("")}
      <div class="rail-spacer"></div>
      <button class="rail-avatar" data-act="open-account-page" title="本地账户与运行目标">${tbAvatar.textContent}</button>
    `

    const canvas = document.getElementById("route-canvas")
    canvas.innerHTML =
      state.mode === "after" ? renderer.renderAfter(state) : renderer.renderBefore(state)

    document.getElementById("xray-drawer-title").textContent =
      `${page.num} 源码级诊断（${page.issues.length} 项）`
    document.getElementById("xray-drawer-body").innerHTML =
      `<div class="box-muted text-2xs muted"><strong>核实源码路径：</strong><br/>${page.sources.map((s) => `<code class="mono">${s}</code>`).join("<br/>")}</div>` +
      page.issues
        .map(
          (iss) => `
          <div class="xray-card ${iss.severity === "P1" ? "" : "sev-p2"}" data-xray-card="${iss.code}">
            <div class="row-between">
              <span class="mono text-2xs font-semibold" style="color:var(--destructive);">${iss.code} · ${iss.severity}</span>
              <span class="mono text-2xs muted">${iss.refs}</span>
            </div>
            <div class="text-xs font-semibold">${iss.title}</div>
            <div class="text-2xs muted">${iss.desc}</div>
            <div class="text-2xs" style="color:var(--success-ink); background:var(--success-soft); padding:4px 7px; border-radius:5px; margin-top:2px;"><strong>优化目标：</strong>${iss.fix}</div>
          </div>`
        )
        .join("")

    const sbHost = document.getElementById("statusbar-host")
    sbHost.innerHTML =
      state.mode === "after"
        ? `<span class="dot ${state.scenario === "offline-revoked" ? "dot-red" : "dot-green"}"></span> org-host-bj-01 · multi-tenant · standing rev #482 (${state.scenario === "offline-revoked" ? "断号冻结" : "26s"})`
        : `<span class="dot dot-green"></span> org-host-bj-01`

    const modalRoot = document.getElementById("modal-root")
    if (state.summaryOpen) {
      modalRoot.innerHTML = renderSummaryModal()
      modalRoot.classList.remove("hidden")
    } else {
      modalRoot.innerHTML = ""
      modalRoot.classList.add("hidden")
    }
  }

  function renderSummaryModal() {
    return `
      <div class="modal-backdrop" data-act="close-summary">
        <div class="modal-box" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <strong style="font-size:15px;">全量 12 个相关页面 · ${totalIssues()} 项已核实问题总览（含 6 大核心场景态）</strong>
              <div class="text-xs muted">逐行核实现有源码并映射至《同组织多人使用常驻 Host 和云电脑的隔离与修复方案》</div>
            </div>
            <button class="btn btn-ghost btn-sm" data-act="close-summary">关闭</button>
          </div>
          <div class="modal-body">
            <table class="data-table">
              <thead><tr><th style="width:140px;">页面</th><th style="width:72px;">编号</th><th style="width:105px;">方案映射</th><th>现状问题</th><th>优化后方案</th></tr></thead>
              <tbody>
                ${window.PAGES.flatMap((p) =>
                  p.issues.map(
                    (iss, idx) => `
                    <tr>
                      ${idx === 0 ? `<td rowspan="${p.issues.length}" style="vertical-align:top;"><button class="btn btn-ghost btn-xs" style="height:auto; padding:2px 4px; text-align:left; white-space:normal;" data-jump-page="${p.id}"><strong>${p.num} · ${p.short}</strong><br/><span class="mono text-2xs muted">${p.route}</span></button></td>` : ""}
                      <td><span class="badge ${iss.severity === "P1" ? "badge-destructive" : "badge-warning"} mono">${iss.code}</span></td>
                      <td class="mono text-2xs">${iss.refs}</td>
                      <td><strong>${iss.title}</strong><div class="text-2xs muted">${iss.desc}</div></td>
                      <td class="text-xs" style="color:var(--success-ink);">${iss.fix}</td>
                    </tr>`
                  )
                ).join("")}
              </tbody>
            </table>
          </div>
          <div class="modal-foot"><button class="btn btn-primary btn-sm" data-act="close-summary">返回原型</button></div>
        </div>
      </div>
    `
  }

  document.addEventListener("click", (e) => {
    const navBtn = e.target.closest("[data-nav-page]")
    if (navBtn) {
      state.pageId = parseInt(navBtn.getAttribute("data-nav-page"), 10)
      render()
      return
    }
    const navDev = e.target.closest("[data-nav-device-tab]")
    if (navDev) {
      const [pStr, sub] = navDev.getAttribute("data-nav-device-tab").split(":")
      state.pageId = parseInt(pStr, 10)
      if (state.pageId === 3) state.p3Sub = sub || "overview"
      render()
      return
    }
    const navSet = e.target.closest("[data-nav-settings]")
    if (navSet) {
      const [pStr, sub] = navSet.getAttribute("data-nav-settings").split(":")
      state.pageId = parseInt(pStr, 10)
      if (state.pageId === 8 && sub) {
        state.p8Sub = sub
        state.p8AfterSub = sub
      }
      if (state.pageId === 9 && sub) {
        state.p9Sub = sub
        state.p9AfterSub = sub
      }
      if (state.pageId === 10 && sub) {
        state.p10Sub = sub
        state.p10AfterSub = sub
      }
      if (state.pageId === 11 && sub) {
        state.p11Sub = sub
        state.p11AfterSub = sub
      }
      if (state.pageId === 12 && sub) {
        state.p12Sub = sub
        state.p12AfterSub = sub === "connections" ? "service-principals" : sub
      }
      render()
      return
    }
    const jumpBtn = e.target.closest("[data-jump-page]")
    if (jumpBtn) {
      state.pageId = parseInt(jumpBtn.getAttribute("data-jump-page"), 10)
      state.mode = "xray"
      state.summaryOpen = false
      render()
      return
    }
    const modeBtn = e.target.closest("[data-set-mode]")
    if (modeBtn) {
      state.mode = modeBtn.getAttribute("data-set-mode")
      render()
      return
    }
    const pinEl = e.target.closest("[data-issue-pin]")
    if (pinEl) {
      const code = pinEl.getAttribute("data-issue-pin")
      const card = document.querySelector(`[data-xray-card="${code}"]`)
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" })
        card.style.boxShadow = "0 0 0 3px rgba(220,38,38,0.35)"
        setTimeout(() => (card.style.boxShadow = ""), 1200)
      }
      return
    }

    const actEl = e.target.closest("[data-act]")
    if (!actEl) return
    const act = actEl.getAttribute("data-act")
    const val = actEl.getAttribute("data-val")

    switch (act) {
      case "set-scenario":
        state.scenario = val
        state.mode = "after"
        break
      case "toggle-dark":
        state.dark = !state.dark
        break
      case "open-summary":
        state.summaryOpen = true
        break
      case "close-summary":
        state.summaryOpen = false
        break
      case "p1-toggle-picker":
        state.p1PickerOpen = !state.p1PickerOpen
        break
      case "p1-toggle-cu":
        state.p1CuOpen = !state.p1CuOpen
        break
      case "p1-toggle-host-dialog":
        state.p1HostDialog = !state.p1HostDialog
        break
      case "p1-toggle-publish":
        state.p1PublishOpen = !state.p1PublishOpen
        if (state.p1PublishOpen) {
          state.p1BoundaryOpen = false
          state.p1CuOpen = false
        }
        break
      case "p1-toggle-boundary":
        state.p1BoundaryOpen = !state.p1BoundaryOpen
        if (state.p1BoundaryOpen) state.p1PublishOpen = false
        break
      case "p2-select":
        state.p2Sel = val
        break
      case "p2-tab":
        state.p2Tab = val
        break
      case "p2-toggle-worker-lost":
        state.p2WorkerLost = !state.p2WorkerLost
        break
      case "p2-toggle-reclaim":
        state.p2ReclaimOpen = !state.p2ReclaimOpen
        break
      case "p3-toggle-timing":
        state.p3Timing = !state.p3Timing
        break
      case "p3-toggle-drift":
        state.p3RunscDrift = !state.p3RunscDrift
        break
      case "p4-sub":
        state.p4Sub = val
        break
      case "p4-toggle-promote":
        state.p4Promote = !state.p4Promote
        break
      case "p4-after-tab":
        state.p4AfterTab = val
        break
      case "p4-toggle-issue":
        state.p4IssueOpen = !state.p4IssueOpen
        break
      case "p4-toggle-revoke":
        state.p4RevokedAssist = !state.p4RevokedAssist
        break
      case "p4-toggle-incoming":
        state.p4IncomingAccepted = !state.p4IncomingAccepted
        break
      case "p5-toggle-sat":
        state.p5Saturated = !state.p5Saturated
        break
      case "p5-toggle-reclaim":
        state.p5Reclaim = !state.p5Reclaim
        break
      case "p6-sub":
        state.p6Sub = val
        break
      case "p6-toggle-cfg":
        state.p6ConfigOpen = !state.p6ConfigOpen
        break
      case "p6-after-tab":
        state.p6AfterTab = val
        break
      case "p6-toggle-tamper":
        state.p6Tamper = !state.p6Tamper
        break
      case "p6-toggle-retry-err":
        state.p6RetryErr = !state.p6RetryErr
        break
      case "p7-toggle-busy":
        state.p7Busy = !state.p7Busy
        break
      case "p7-viewmode":
        state.p7ViewMode = val
        break
      case "p7-sim-preempt":
        state.p7Preempt = !state.p7Preempt
        break
      case "p7-sim-lock":
        state.p7LockedCut = !state.p7LockedCut
        break
      case "p7-ch-input":
        state.p7ChInput = !state.p7ChInput
        break
      case "p7-ch-up":
        state.p7ChUp = !state.p7ChUp
        break
      case "p7-ch-down":
        state.p7ChDown = !state.p7ChDown
        break
      case "p7-ch-cw":
        state.p7ChClipW = !state.p7ChClipW
        break
      case "p7-ch-cr":
        state.p7ChClipR = !state.p7ChClipR
        break
      case "p8-sub":
        state.p8Sub = val
        break
      case "p8-after-sub":
        state.p8AfterSub = val
        break
      case "p8-toggle-offboard":
        state.p8Offboard = !state.p8Offboard
        break
      case "p9-sub":
        state.p9Sub = val
        break
      case "p9-after-sub":
        state.p9AfterSub = val
        break
      case "p9-sim-switch":
        state.p9Switched = !state.p9Switched
        break
      case "p10-sub":
        state.p10Sub = val
        break
      case "p10-after-sub":
        state.p10AfterSub = val
        break
      case "p11-sub":
        state.p11Sub = val
        break
      case "p11-after-sub":
        state.p11AfterSub = val
        break
      case "p12-sub":
        state.p12Sub = val
        break
      case "p12-after-sub":
        state.p12AfterSub = val
        break
      case "p12-toggle-reassign":
        state.p12Reassigned = !state.p12Reassigned
        break
      case "open-account-page":
        state.pageId = 9
        state.p9Sub = "account"
        state.p9AfterSub = "account"
        break
      default:
        return
    }
    render()
  })

  document.addEventListener("change", (e) => {
    if (e.target.id === "proto-page-select") {
      state.pageId = parseInt(e.target.value, 10)
      render()
      return
    }
    if (e.target.id === "proto-role-select") {
      state.role = e.target.value
      if (state.mode !== "after") state.mode = "after"
      render()
      return
    }
    if (e.target.id === "proto-scenario-select") {
      state.scenario = e.target.value
      if (state.mode !== "after") state.mode = "after"
      render()
      return
    }
    const bind = e.target.getAttribute("data-bind")
    if (bind) {
      state[bind] = e.target.value
      render()
    }
  })

  document.addEventListener("input", (e) => {
    const inp = e.target.getAttribute("data-input")
    if (inp) state[inp] = e.target.value
  })

  document.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return
    if (e.key === "ArrowRight") {
      state.pageId = state.pageId >= 12 ? 1 : state.pageId + 1
      render()
    } else if (e.key === "ArrowLeft") {
      state.pageId = state.pageId <= 1 ? 12 : state.pageId - 1
      render()
    } else if (e.key === "1") {
      state.mode = "before"
      render()
    } else if (e.key === "2") {
      state.mode = "xray"
      render()
    } else if (e.key === "3") {
      state.mode = "after"
      render()
    }
  })

  render()
})()
