/* ==========================================================================
   Views: Settings → Account (AccountOverviewSection + ProfileSection)
          Settings → Subscription (Host Unavailable + AccountCenter)
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA

  const TIMEZONES = [
    { value: "Asia/Shanghai", label: "China Standard Time (Shanghai) (+08:00)" },
    { value: "UTC", label: "Coordinated Universal Time (UTC) (+00:00)" },
    { value: "America/Los_Angeles", label: "Pacific Time (Los Angeles) (-08:00)" },
    { value: "America/New_York", label: "Eastern Time (New York) (-05:00)" },
    { value: "Europe/London", label: "Greenwich Mean Time (London) (+00:00)" },
    { value: "Asia/Tokyo", label: "Japan Standard Time (Tokyo) (+09:00)" },
  ]

  function renderProfileSection(showEmail) {
    const S = C.STATE
    const p = S.profile
    const derivedName = S.anthropic.signedIn ? S.anthropic.email.split("@")[0] : null
    const resolvedDisplayName = p.displayName.trim() || derivedName
    const previewName = resolvedDisplayName || C.t("sp.fallbackName")
    const hasAny = Boolean(
      p.displayName ||
      p.bio ||
      p.pronouns ||
      p.statusMessage ||
      p.avatarDataUrl ||
      p.timezone !== "Asia/Shanghai"
    )
    const initials = previewName.slice(0, 2).toUpperCase()

    return `
      <div class="flex-col gap-4" data-testid="profile-section">
        <div class="settings-block-title-wrap">
          <span class="settings-block-icon">${C.icon("userRound")}</span>
          <div>
            <div class="settings-block-title">${C.t("sp.title")} ${C.gapPin("G9")}</div>
            <div class="settings-block-desc">${C.t("sp.description")}</div>
          </div>
        </div>

        <!-- How you appear preview -->
        <div class="flex-col gap-1-5">
          <span class="text-xs font-medium text-muted">${C.t("sp.previewTitle")}</span>
          <div class="surface-muted flex items-center gap-3 ${!resolvedDisplayName ? "gap-highlight" : ""}">
            ${
              p.avatarDataUrl
                ? `<span class="avatar" style="width:48px;height:48px;"><img src="${p.avatarDataUrl}" alt="" style="width:100%;height:100%;object-fit:cover;" /></span>`
                : resolvedDisplayName
                  ? `<span class="avatar" style="width:48px;height:48px;background:#6366f1;font-size:15px;">${C.escapeHtml(initials)}</span>`
                  : `<span class="avatar avatar-placeholder" style="width:48px;height:48px;">${C.icon("userRound")}</span>`
            }
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="text-sm font-semibold truncate">${C.escapeHtml(previewName)}</span>
                ${p.pronouns ? `<span class="text-xs text-muted">${C.escapeHtml(p.pronouns)}</span>` : ""}
              </div>
              <div class="text-xs text-muted truncate">${p.statusMessage ? C.escapeHtml(p.statusMessage) : C.t("sp.previewHint")}</div>
            </div>
          </div>
        </div>

        <!-- Avatar picker -->
        <div class="flex-col gap-1">
          <div class="flex items-center gap-4">
            ${
              p.avatarDataUrl
                ? `<span class="avatar" style="width:64px;height:64px;"><img src="${p.avatarDataUrl}" alt="" style="width:100%;height:100%;object-fit:cover;" /></span>`
                : resolvedDisplayName
                  ? `<span class="avatar" style="width:64px;height:64px;background:#6366f1;font-size:20px;">${C.escapeHtml(initials)}</span>`
                  : `<span class="avatar avatar-placeholder" style="width:64px;height:64px;">${C.icon("userRound")}</span>`
            }
            <div class="flex-col gap-2">
              <div class="flex items-center gap-2">
                <button type="button" class="btn btn-outline btn-sm" data-action="open-avatar-crop">
                  ${C.icon("imagePlus")} ${C.t("sp.avatarUpload")}
                </button>
                ${p.avatarDataUrl ? `<button type="button" class="btn btn-ghost btn-sm" data-action="clear-profile-avatar">${C.icon("trash")} ${C.t("sp.avatarClear")}</button>` : ""}
              </div>
              <div class="text-xs text-muted">${C.t("sp.avatarHint")}</div>
            </div>
          </div>
          ${showEmail && S.anthropic.signedIn ? `<div class="text-xs text-muted mt-1">${C.t("sp.emailReadOnly", { email: S.anthropic.email })}</div>` : ""}
        </div>

        <!-- Two-column profile form -->
        <div class="grid-2">
          <div>
            <label class="field-label" for="prof-name">${C.t("sp.displayNameLabel")}</label>
            <input id="prof-name" class="input" maxlength="40" value="${C.escapeHtml(p.displayName)}" placeholder="${C.escapeHtml(C.t("sp.displayNamePlaceholder"))}" data-bind="profile.displayName" />
            <p class="field-hint">${C.t("sp.displayNameHint")}</p>
          </div>
          <div>
            <label class="field-label" for="prof-pronouns">${C.t("sp.pronounsLabel")}</label>
            <input id="prof-pronouns" class="input" maxlength="32" value="${C.escapeHtml(p.pronouns)}" placeholder="${C.escapeHtml(C.t("sp.pronounsPlaceholder"))}" data-bind="profile.pronouns" />
            <p class="field-hint">${C.t("sp.pronounsHint")}</p>
          </div>
          <div>
            <label class="field-label" for="prof-status">${C.t("sp.statusLabel")}</label>
            <input id="prof-status" class="input" maxlength="80" value="${C.escapeHtml(p.statusMessage)}" placeholder="${C.escapeHtml(C.t("sp.statusPlaceholder"))}" data-bind="profile.statusMessage" />
          </div>
          <div>
            <label class="field-label" for="prof-tz">${C.t("sp.timezoneLabel")}</label>
            <select id="prof-tz" class="select" data-bind="profile.timezone">
              ${TIMEZONES.map((tz) => `<option value="${tz.value}" ${p.timezone === tz.value ? "selected" : ""}>${tz.label}</option>`).join("")}
            </select>
            <p class="field-hint">${C.t("sp.timezoneHint")}</p>
          </div>
        </div>

        <div>
          <label class="field-label" for="prof-bio">${C.t("sp.bioLabel")}</label>
          <textarea id="prof-bio" class="textarea" maxlength="280" rows="3" placeholder="${C.escapeHtml(C.t("sp.bioPlaceholder"))}" data-bind="profile.bio">${C.escapeHtml(p.bio)}</textarea>
          <div class="text-xs text-muted" style="text-align:right;margin-top:4px;">${p.bio.length} / 280</div>
        </div>

        ${hasAny ? `<div><button type="button" class="btn btn-outline btn-sm" data-action="reset-profile">${C.t("sp.reset")}</button></div>` : ""}
      </div>
    `
  }

  function renderAccountOverview() {
    const S = C.STATE
    const activeAcc = C.getActiveAccount()
    const isDesktop = S.platform === "desktop"
    const localAccountsReady = S.platform !== "mobile"
    const anth = S.anthropic
    const planLabel = anth.signedIn ? anth.plan.toUpperCase() : C.t("sa.fallbackPlan")
    const canLock = Boolean(
      S.unlockedAccountId && activeAcc && !activeAcc.deviceManaged && !activeAcc.rememberOnDevice
    )

    return `
      <div class="settings-container" data-testid="account-overview-section">
        <div class="page-head">
          <h2>${C.t("sa.title")}</h2>
          <p>${C.t("sa.description")}</p>
        </div>

        <div class="settings-stack">
          <!-- Block 1: Plan & Session (currently reads Anthropic subscription! — G1) -->
          <section class="settings-block gap-highlight" data-testid="account-session-block">
            <div class="settings-block-head">
              <div class="settings-block-title-wrap">
                <span class="settings-block-icon">${C.icon("keyRound")}</span>
                <div>
                  <div class="settings-block-title">
                    ${C.t("sa.sessionTitle")}
                    ${C.gapPin("G1")}
                  </div>
                  <div class="settings-block-desc">${C.t("sa.sessionDescription")}</div>
                </div>
              </div>
              ${
                anth.signedIn
                  ? `
                <div class="flex items-center gap-2">
                  <button type="button" class="btn btn-outline btn-sm" data-action="anthropic-refresh">${C.icon("refresh")} ${C.t("sa.refresh")}</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-action="anthropic-signout">${C.icon("logOut")} ${C.t("sa.signOut")}</button>
                </div>
              `
                  : ""
              }
            </div>

            <div class="settings-block-body">
              <div class="flex flex-wrap items-center gap-3">
                <span class="badge badge-outline" style="font-size:10.5px;">${C.escapeHtml(planLabel)}</span>
                ${
                  anth.signedIn
                    ? `
                  <span class="text-11 text-muted">${C.t("sa.expiresLabel")}: ${anth.expiresAt}</span>
                  <span class="flex items-center gap-1">
                    <span class="text-xs text-muted">${C.escapeHtml(anth.email)}</span>
                    <button type="button" class="btn btn-ghost btn-icon-sm" data-action="copy-text" data-text="${C.escapeHtml(anth.email)}" title="Copy">${C.icon("copy")}</button>
                  </span>
                `
                    : `
                  <span class="flex items-center gap-2">
                    <span class="text-xs text-muted">${C.t("sa.notSignedIn")}</span>
                    <button type="button" class="btn btn-link text-xs" data-action="goto-route" data-route="settings-subscription">
                      ${C.icon("plugZap")} ${C.t("sa.connect")}
                    </button>
                  </span>
                `
                }
              </div>

              ${!S.accountSyncBuildFlag ? `<p class="text-xs text-muted" style="margin:0;">${C.t("sa.syncNotInBuild")} ${C.gapPin("G11")}</p>` : ""}

              ${
                anth.signedIn
                  ? `
                <div class="flex-col gap-2 border-t pt-3">
                  <div class="flex-col gap-1">
                    <div class="flex justify-between text-11">
                      <span class="font-medium">${C.t("sa.usageFiveHour")}</span>
                      <span class="text-muted">${anth.fiveHourPct}% · ${C.t("sa.usageReset", { remaining: anth.fiveHourLeft })}</span>
                    </div>
                    <div class="progress-track"><div class="progress-bar" style="width:${anth.fiveHourPct}%"></div></div>
                  </div>
                  <div class="flex-col gap-1">
                    <div class="flex justify-between text-11">
                      <span class="font-medium">${C.t("sa.usageSevenDay")}</span>
                      <span class="text-muted">${anth.sevenDayPct}% · ${C.t("sa.usageReset", { remaining: anth.sevenDayLeft })}</span>
                    </div>
                    <div class="progress-track"><div class="progress-bar" style="width:${anth.sevenDayPct}%"></div></div>
                  </div>
                </div>
              `
                  : ""
              }
            </div>
          </section>

          <!-- Block 2: Local Accounts -->
          ${
            localAccountsReady
              ? `
            <section class="settings-block" data-testid="account-local-block">
              <div class="settings-block-head">
                <div class="settings-block-title-wrap">
                  <span class="settings-block-icon">${C.icon("usersRound")}</span>
                  <div>
                    <div class="settings-block-title">${C.t("sa.localAccountsTitle")}</div>
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  ${
                    canLock
                      ? `
                    <button type="button" class="btn btn-ghost btn-sm" data-action="lock-now">
                      ${C.icon("lock")} ${C.t("sa.lockNow")}
                    </button>
                  `
                      : ""
                  }
                  <button type="button" class="btn btn-outline btn-sm" data-action="open-manage-dialog" data-tab="identity">
                    ${C.t("sa.localAccountsManage")}
                  </button>
                </div>
              </div>
              <div class="settings-block-body">
                <p class="text-xs text-muted" style="margin:0;">
                  ${C.t("sa.localAccountsSummary", {
                    name: activeAcc ? activeAcc.displayName : C.t("sp.fallbackName"),
                    count: S.accounts.length,
                    s: S.accounts.length === 1 ? "" : "s",
                  })}
                </p>
                ${
                  S.accounts.length > 1
                    ? `
                  <div class="settings-field stacked">
                    <div class="settings-field-meta"><label class="settings-field-label">${C.t("sa.switchAccountAria")}</label></div>
                    <select class="select" data-action="quick-switch-account">
                      ${S.accounts.map((a) => `<option value="${a.id}" ${a.id === S.activeAccountId ? "selected" : ""}>${C.escapeHtml(a.displayName)}</option>`).join("")}
                    </select>
                  </div>
                `
                    : ""
                }
              </div>
            </section>
          `
              : ""
          }

          <!-- Block 3: Embedded Profile Editor -->
          <section class="settings-block">
            ${renderProfileSection(false)}
          </section>

          <!-- Block 4: Jump-offs to Manage Account -->
          <section class="settings-block" data-testid="account-links-block">
            <div class="settings-block-head">
              <div class="settings-block-title-wrap">
                <span class="settings-block-icon">${C.icon("link")}</span>
                <div>
                  <div class="settings-block-title">${C.t("sa.manageTitle")}</div>
                  <div class="settings-block-desc">${C.t("sa.manageDescription")}</div>
                </div>
              </div>
            </div>
            <div class="settings-block-body">
              <div class="settings-field">
                <div class="settings-field-meta">
                  <span class="settings-field-label">${C.t("sa.subscriptionTitle")}</span>
                  <p class="settings-field-desc">${C.escapeHtml(planLabel)}</p>
                </div>
                <button type="button" class="btn btn-outline btn-sm" data-action="goto-route" data-route="settings-subscription">${C.t("sa.subscriptionManage")}</button>
              </div>

              ${
                isDesktop
                  ? `
                <div class="settings-field ${activeAcc && activeAcc.rememberOnDevice && S.autoLockMinutes > 0 ? "gap-highlight" : ""}">
                  <div class="settings-field-meta">
                    <span class="settings-field-label">${C.t("sa.securityTitle")} ${activeAcc && activeAcc.rememberOnDevice && S.autoLockMinutes > 0 ? C.gapPin("G10") : ""}</span>
                    <p class="settings-field-desc">
                      ${S.autoLockMinutes > 0 ? C.t("sa.securityAutoLockOn", { minutes: S.autoLockMinutes }) : C.t("sa.securityAutoLockOff")}
                    </p>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm" data-action="goto-route" data-route="settings-security">${C.t("sa.securityManage")}</button>
                </div>
              `
                  : ""
              }

              <div class="settings-field">
                <div class="settings-field-meta">
                  <span class="settings-field-label">${C.t("sa.devicesTitle")}</span>
                  <p class="settings-field-desc">
                    ${S.paired ? C.t("sa.devicePaired", { id: S.shortDeviceId }) : C.t("sa.deviceUnpaired")}
                  </p>
                </div>
                <button type="button" class="btn btn-outline btn-sm" data-action="goto-route" data-route="settings-connectivity">
                  ${S.paired ? C.t("sa.devicesManage") : C.t("sa.pair")}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    `
  }

  function renderAvatarCropDialog() {
    if (!C.STATE.avatarCropOpen) return ""
    const zh = C.STATE.locale === "zh-CN"
    return `
      <div class="modal-backdrop" data-action="close-avatar-crop-backdrop">
        <div class="modal-card modal-card-sm">
          <button type="button" class="modal-close" data-action="close-avatar-crop">${C.icon("x")}</button>
          <div class="modal-header">
            <h3 class="modal-title">${zh ? "编辑头像" : "Edit avatar"}</h3>
            <p class="modal-desc">${zh ? "拖动调整位置，使用滑块缩放。圆形区域为头像显示范围。" : "Drag to reposition and use the slider to zoom. The circle shows your avatar."}</p>
          </div>
          <div class="modal-body flex-col gap-4">
            <div style="height:190px;border-radius:12px;background:var(--muted);display:flex;align-items:center;justify-content:center;position:relative;overflow:hidden;">
              <div style="width:136px;height:136px;border-radius:9999px;background:linear-gradient(135deg,#6366f1,#a855f7,#ec4899);display:flex;align-items:center;justify-content:center;color:#fff;font-size:36px;font-weight:700;box-shadow:0 0 0 999px rgba(0,0,0,0.32);">AC</div>
            </div>
            <div>
              <label class="field-label">${zh ? "缩放" : "Zoom"}</label>
              <input type="range" min="1" max="3" step="0.1" value="1.2" class="w-full" />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-outline btn-sm" data-action="close-avatar-crop">${C.t("am.cancel")}</button>
            <button type="button" class="btn btn-primary btn-sm" data-action="confirm-avatar-crop">${C.t("am.save")}</button>
          </div>
        </div>
      </div>
    `
  }

  function renderSubscriptionSection() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"

    // Exact reproduction of Screenshot ② when unpaired Web!
    if (S.platform === "web-unpaired") {
      return `
        <div class="host-unavailable gap-highlight" data-testid="host-unavailable">
          <div class="host-unavailable-icon">${C.icon("monitor")}</div>
          <h3>${C.t("hostUnavailableTitle")} ${C.gapPin("G1")}</h3>
          <p>${C.t("hostUnavailableBody")}</p>
          <div class="flex gap-2 mt-4">
            <button type="button" class="btn btn-outline btn-sm" data-action="goto-route" data-route="settings-account">${C.icon("arrowLeft")} ${zh ? "返回账户设置" : "Back to Account"}</button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="set-platform" data-platform="desktop">${zh ? "切换为桌面端查看账号中心" : "Switch to Desktop to inspect Account Center"}</button>
          </div>
        </div>
      `
    }

    const filtered = S.subscriptionAccounts.filter(
      (a) => S.subscriptionFilter === "all" || a.provider === S.subscriptionFilter
    )
    const selected = filtered.find((a) => a.id === S.subscriptionSelectedId) || filtered[0] || null
    const navGroups = [
      {
        label: zh ? "用量概览" : "Usage",
        items: [
          { id: "overview", icon: "gauge", label: zh ? "总览" : "Overview" },
          { id: "usage", icon: "zap", label: zh ? "用量明细" : "Usage" },
          { id: "probes", icon: "radioTower", label: zh ? "探测设置" : "Probes" },
        ],
      },
      {
        label: zh ? "服务提供方" : "Providers",
        items: [
          { id: "accounts", icon: "usersRound", label: zh ? "账号中心" : "Account Center" },
          { id: "claude", icon: "keyRound", label: "Claude" },
          { id: "codex", icon: "keyRound", label: "Codex" },
          { id: "opencode", icon: "keyRound", label: "OpenCode" },
        ],
      },
      {
        label: zh ? "保险库" : "Vault",
        items: [
          { id: "backup", icon: "archive", label: zh ? "导入 / 导出" : "Import / Export" },
          { id: "sync", icon: "cloud", label: zh ? "云同步" : "Cloud Sync" },
        ],
      },
    ]

    const healthIcon = (h) =>
      h === "ready"
        ? `<span class="text-success">${C.icon("checkCircle")}</span>`
        : h === "reauth_required"
          ? `<span class="text-destructive">${C.icon("shieldAlert")}</span>`
          : `<span class="text-warning">${C.icon("keyRound")}</span>`

    const healthLabel = (h) => {
      if (h === "ready") return zh ? "可用" : "Ready"
      if (h === "reauth_required") return zh ? "需要重新认证" : "Reauthentication required"
      return zh ? "外部来源" : "External source"
    }

    return `
      <div class="settings-container-wide">
        <div class="page-head">
          <h2>${zh ? "模型订阅 · 账号中心" : "Subscription · Account Center"}</h2>
          <p>${zh ? "统一管理内置、自定义和插件服务的模型订阅账号（与 Cognia 云账号彼此独立）。外部 CLI 凭证保持只读。" : "Manage subscription accounts for built-in, custom, and plugin model providers (separate from your Cognia cloud account). External CLI credentials remain read-only."}</p>
        </div>

        <div class="master-detail">
          <aside class="md-nav">
            ${navGroups
              .map(
                (g) => `
              <div>
                <div class="md-nav-group-label">${g.label}</div>
                ${g.items
                  .map(
                    (it) => `
                  <button type="button" class="md-nav-btn ${S.subscriptionPanel === it.id ? "active" : ""}" data-action="set-sub-panel" data-panel="${it.id}">
                    ${C.icon(it.icon)} <span>${it.label}</span>
                  </button>
                `
                  )
                  .join("")}
              </div>
            `
              )
              .join("")}
          </aside>

          <div class="flex-col gap-4 min-w-0">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div class="text-sm font-semibold">${zh ? "账号中心 (AccountCenter)" : "Account Center"}</div>
                <div class="text-xs text-muted">${zh ? "对应组件：components/settings/subscription/account-center.tsx" : "Source: components/settings/subscription/account-center.tsx"}</div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-action="open-sub-modal" data-kind="add">
                ${C.icon("plus")} ${zh ? "添加账号" : "Add account"}
              </button>
            </div>

            <!-- Filter Pills -->
            <div class="flex flex-wrap gap-1-5">
              ${["all", "anthropic", "codex", "opencode"]
                .map(
                  (f) => `
                <button type="button" class="btn btn-sm ${S.subscriptionFilter === f ? "btn-secondary" : "btn-ghost"}" data-action="set-sub-filter" data-filter="${f}">
                  ${f === "all" ? (zh ? "全部提供方" : "All providers") : f === "anthropic" ? "Claude" : f === "codex" ? "Codex" : "OpenCode"}
                </button>
              `
                )
                .join("")}
            </div>

            <!-- Master-Detail List & Inspector -->
            <div class="sub-center-split">
              <div class="card" style="padding:8px;">
                <div class="flex-col gap-1">
                  ${filtered
                    .map(
                      (acc) => `
                    <button type="button" class="account-row-btn ${selected && selected.id === acc.id ? "selected" : ""}" style="border:1px solid ${selected && selected.id === acc.id ? "var(--ring)" : "transparent"};align-items:flex-start;" data-action="select-sub-account" data-id="${acc.id}">
                      <span style="margin-top:2px;">${healthIcon(acc.health)}</span>
                      <span class="min-w-0 flex-1">
                        <span class="flex flex-wrap items-center gap-1">
                          <span class="text-sm font-medium truncate">${C.escapeHtml(acc.label)}</span>
                          ${acc.active ? `<span class="badge badge-primary" style="font-size:10px;">${zh ? "当前激活" : "Active now"}</span>` : ""}
                          ${acc.isDefault ? `<span class="badge badge-secondary" style="font-size:10px;">${zh ? "默认" : "Default"}</span>` : ""}
                        </span>
                        <span class="text-11 text-muted truncate" style="display:block;">${acc.provider} · ${acc.authMode} · ${acc.credentialSource}</span>
                      </span>
                    </button>
                  `
                    )
                    .join("")}
                </div>
              </div>

              ${
                selected
                  ? `
                <div class="card flex-col gap-4">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="text-sm font-semibold">${C.escapeHtml(selected.label)}</span>
                        <span class="badge ${selected.health === "reauth_required" ? "badge-destructive" : selected.health === "ready" ? "badge-secondary" : "badge-outline"}">${healthLabel(selected.health)}</span>
                      </div>
                      <div class="text-xs text-muted mt-1">${selected.provider} · ${selected.authMode} · ${selected.credentialSource}</div>
                    </div>
                    <div class="flex gap-1">
                      <button type="button" class="btn btn-ghost btn-xs" data-action="open-sub-modal" data-kind="rename" data-id="${selected.id}">${zh ? "重命名" : "Rename"}</button>
                      <button type="button" class="btn btn-ghost btn-xs text-destructive" data-action="open-sub-modal" data-kind="remove" data-id="${selected.id}">${zh ? "移除" : "Remove"}</button>
                    </div>
                  </div>

                  <div class="grid-2 text-xs">
                    <div><span class="text-muted">${zh ? "当前激活" : "Active now"}: </span>${selected.active ? (zh ? "是" : "Yes") : zh ? "否" : "No"}</div>
                    <div><span class="text-muted">${zh ? "新对话默认" : "Default"}: </span>${selected.isDefault ? (zh ? "是" : "Yes") : zh ? "否" : "No"}</div>
                    <div><span class="text-muted">${zh ? "凭据来源" : "Source"}: </span>${selected.credentialSource}</div>
                    <div><span class="text-muted">${zh ? "认证方式" : "Auth mode"}: </span>${selected.authMode}</div>
                    <div><span class="text-muted">${zh ? "到期时间" : "Expiry"}: </span>${selected.expiresAt || (zh ? "不会过期" : "Does not expire")}</div>
                    ${selected.email ? `<div><span class="text-muted">${zh ? "邮箱" : "Email"}: </span>${C.escapeHtml(selected.email)}</div>` : ""}
                    ${selected.plan ? `<div><span class="text-muted">${zh ? "套餐" : "Plan"}: </span>${selected.plan}</div>` : ""}
                    ${selected.lastRotation ? `<div><span class="text-muted">${zh ? "上次凭据轮换" : "Last rotation"}: </span>${selected.lastRotation}</div>` : ""}
                  </div>

                  <div class="surface-muted text-xs text-muted">
                    <p style="margin:0;">${zh ? "“当前激活”决定该提供方正在运行的工具使用哪份凭据。" : "Active now controls the credential projected to this provider's running tools."}</p>
                    <p style="margin:4px 0 0;">${zh ? "“默认”是新对话解析账号时的回退选择，不会立即激活该账号。" : "Default is the fallback selected for newly resolved conversations; it does not activate the account immediately."}</p>
                  </div>

                  ${
                    selected.reauthReason
                      ? `
                    <div class="alert alert-destructive">
                      <div class="alert-title">${zh ? "需要重新认证" : "Reauthentication required"}</div>
                      <div>${zh ? `已保存凭据无法刷新（${selected.reauthReason}）。请重新认证同一账号，或把其他登录作为新账号添加。` : `The saved credential cannot refresh (${selected.reauthReason}). Reauthenticate this exact account or add a different login as a new account.`}</div>
                    </div>
                  `
                      : ""
                  }

                  ${
                    selected.usage5h !== null
                      ? `
                    <div class="flex flex-wrap gap-2">
                      <span class="badge badge-outline">5h: ${selected.usage5h}%</span>
                      <span class="badge badge-outline">7d: ${selected.usage7d}%</span>
                    </div>
                  `
                      : ""
                  }

                  <div class="flex flex-wrap gap-2">
                    ${
                      selected.active
                        ? `<button type="button" class="btn btn-outline btn-sm" data-action="sub-toggle-active" data-id="${selected.id}">${zh ? "停用" : "Deactivate"}</button>`
                        : `<button type="button" class="btn btn-primary btn-sm" data-action="sub-toggle-active" data-id="${selected.id}">${zh ? "立即激活" : "Activate now"}</button>`
                    }
                    ${!selected.isDefault ? `<button type="button" class="btn btn-secondary btn-sm" data-action="sub-set-default" data-id="${selected.id}">${zh ? "设为默认" : "Use by default"}</button>` : ""}
                    ${selected.health === "reauth_required" ? `<button type="button" class="btn btn-outline btn-sm" data-action="sub-reauth" data-id="${selected.id}">${C.icon("refresh")} ${zh ? "重新认证" : "Reauthenticate"}</button>` : ""}
                  </div>
                </div>
              `
                  : ""
              }
            </div>

            <!-- Keychain Notice -->
            <div class="surface-dashed text-xs text-muted">
              <strong style="color:var(--foreground);">${zh ? "关于凭据存储" : "About your credentials"}</strong> —
              ${zh ? "Token 保存在系统钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service）。Cognia 不会写 ~/.claude/.credentials.json。" : "Tokens are stored in your OS keychain (macOS Keychain / Windows Credential Manager / Linux Secret Service). Cognia never writes to ~/.claude/.credentials.json."}
            </div>
          </div>
        </div>
      </div>
    `
  }

  function renderSubscriptionModal() {
    const m = C.STATE.subscriptionModal
    if (!m) return ""
    const zh = C.STATE.locale === "zh-CN"
    const acc = C.STATE.subscriptionAccounts.find((a) => a.id === m.accountId)

    if (m.kind === "rename" && acc) {
      return `
        <div class="modal-backdrop" data-action="close-sub-modal-backdrop">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-sub-modal">${C.icon("x")}</button>
            <div class="modal-header"><h3 class="modal-title">${zh ? "重命名订阅账号" : "Rename account"}</h3></div>
            <div class="modal-body">
              <label class="field-label">${zh ? "账号备注名" : "Account label"}</label>
              <input id="sub-rename-input" class="input" value="${C.escapeHtml(acc.label)}" />
              <p class="field-hint">${zh ? "留空则恢复为邮箱或账号 ID 前缀。" : "Leave blank to fall back to the email or ID prefix."}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-sub-modal">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="confirm-sub-rename" data-id="${acc.id}">${zh ? "确认" : "Confirm"}</button>
            </div>
          </div>
        </div>
      `
    }

    if (m.kind === "remove" && acc) {
      return `
        <div class="modal-backdrop" data-action="close-sub-modal-backdrop">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-sub-modal">${C.icon("x")}</button>
            <div class="modal-header">
              <h3 class="modal-title">${zh ? "从 Cognia 移除账号" : "Remove account from Cognia"}</h3>
              <p class="modal-desc">${C.escapeHtml(acc.label)}</p>
            </div>
            <div class="modal-body flex-col gap-3">
              <p class="text-xs text-muted" style="margin:0;">${zh ? "仅从本机钥匙串移除此订阅凭据，不会注销你在提供方官网的账号。" : "Removes this credential from your local keychain without deleting your provider account."}</p>
              <div class="card text-xs flex-col gap-1" style="padding:10px 12px;">
                <div>${zh ? "引用检查：3 个会话、1 个角色正在引用此账号。" : "References: 3 sessions and 1 character pin this account."}</div>
                ${acc.active ? `<div class="text-muted">${zh ? "• 当前处于激活状态" : "• Currently active"}</div>` : ""}
                ${acc.isDefault ? `<div class="text-muted">${zh ? "• 当前为该提供方默认账号" : "• Provider default"}</div>` : ""}
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-sub-modal">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-destructive btn-sm" data-action="confirm-sub-remove" data-id="${acc.id}">${zh ? "确认移除" : "Remove"}</button>
            </div>
          </div>
        </div>
      `
    }

    return `
      <div class="modal-backdrop" data-action="close-sub-modal-backdrop">
        <div class="modal-card modal-card-sm">
          <button type="button" class="modal-close" data-action="close-sub-modal">${C.icon("x")}</button>
          <div class="modal-header">
            <h3 class="modal-title">${zh ? "添加模型订阅账号" : "Add subscription account"}</h3>
            <p class="modal-desc">${zh ? "选择提供方并通过浏览器 OAuth 或 API Token 授权。" : "Choose a provider to authorize via OAuth or API token."}</p>
          </div>
          <div class="modal-body flex-col gap-2">
            <button type="button" class="btn btn-outline w-full" style="justify-content:flex-start;" data-action="add-sub-demo" data-provider="anthropic">Claude (Anthropic OAuth)</button>
            <button type="button" class="btn btn-outline w-full" style="justify-content:flex-start;" data-action="add-sub-demo" data-provider="codex">Codex (ChatGPT OAuth)</button>
            <button type="button" class="btn btn-outline w-full" style="justify-content:flex-start;" data-action="add-sub-demo" data-provider="opencode">OpenCode (Custom / CLI)</button>
          </div>
        </div>
      </div>
    `
  }

  window.COGNIA_VIEWS_ACCOUNT = {
    renderProfileSection,
    renderAccountOverview,
    renderAvatarCropDialog,
    renderSubscriptionSection,
    renderSubscriptionModal,
  }
})()
