/* ==========================================================================
   Views: AccountSyncSection + All Sync Sub-Components & Dialogs
   Exact replica of components/account/sync/*
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA

  function renderRecoveryKeySetup(accountLabel, onConfirmAction, onCancelAction) {
    const S = C.STATE
    const key = S.syncRecoveryKeyText
    const positions = [3, 9, 17, 25]
    const cleanKey = key.replaceAll("-", "")
    const typedOk = positions.every(
      (pos, i) => (S.syncRkTyped[i] || "").toUpperCase() === (cleanKey[pos] || "").toUpperCase()
    )
    const confirmed = typedOk || (S.syncRkDownloaded && S.syncRkAck)

    return `
      <div class="flex-col gap-3" data-testid="recovery-key-setup">
        <div>
          <div class="text-sm font-medium">${C.t("sync.rkTitle")}</div>
          <p class="text-xs text-muted" style="margin:2px 0 0;">${C.t("sync.rkDesc")}</p>
        </div>
        <code class="surface-muted font-mono text-sm" style="text-align:center;letter-spacing:0.08em;word-break:break-all;user-select:all;">${key}</code>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn btn-outline btn-sm" data-action="copy-text" data-text="${key}">${C.icon("copy")} ${C.t("sync.rkCopy")}</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="sync-rk-download">${C.icon("download")} ${C.t("sync.rkDownload")}</button>
        </div>

        <fieldset style="border:1px solid var(--border);border-radius:var(--radius-md);padding:12px;margin:0;" class="flex-col gap-2">
          <legend class="text-xs font-medium" style="padding:0 4px;">${C.t("sync.rkConfirmTitle")}</legend>
          <p class="text-xs text-muted" style="margin:0;">${C.t("sync.rkConfirmPos", { positions: positions.map((p) => p + 1).join(", ") })} <span class="font-mono text-11">(${positions.map((p) => cleanKey[p]).join(" ")})</span></p>
          <div class="flex gap-2">
            ${positions
              .map(
                (p, idx) => `
              <input class="input font-mono" style="width:42px;text-align:center;text-transform:uppercase;padding:6px;" maxlength="1" value="${C.escapeHtml(S.syncRkTyped[idx] || "")}" data-action="sync-rk-char" data-idx="${idx}" aria-label="Char ${p + 1}" />
            `
              )
              .join("")}
          </div>
          <label class="flex items-start gap-2 text-xs" style="cursor:pointer;">
            <input type="checkbox" ${S.syncRkAck ? "checked" : ""} ${!S.syncRkDownloaded ? "disabled" : ""} data-action="sync-rk-ack" style="margin-top:2px;" />
            <span>
              <span style="display:block;">${C.t("sync.rkOrDownloaded")}</span>
              ${!S.syncRkDownloaded ? `<span class="text-11 text-muted">${C.t("sync.rkDownloadFirst")}</span>` : ""}
            </span>
          </label>
        </fieldset>

        <div class="flex gap-2">
          <button type="button" class="btn btn-primary btn-sm" ${!confirmed ? "disabled" : ""} data-action="${onConfirmAction}">${C.t("sync.continue")}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="${onCancelAction}">${C.t("am.cancel")}</button>
        </div>
      </div>
    `
  }

  function renderJoinChooser() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"

    if (S.syncJoinMode === "approval") {
      return `
        <div class="flex-col gap-3" data-testid="account-sync-join">
          <div class="flex flex-wrap gap-1">
            ${["start", "waiting", "code", "approved", "ended-denied"]
              .map(
                (ph) => `
              <button type="button" class="btn btn-xs ${S.syncJoinPhase === ph ? "btn-secondary" : "btn-ghost"}" data-action="set-sync-join-phase" data-phase="${ph}">${ph}</button>
            `
              )
              .join("")}
          </div>
          ${
            S.syncJoinPhase === "start"
              ? `
            <div>
              <label class="field-label text-xs">${C.t("sync.deviceName")}</label>
              <input class="input input-sm" value="Chrome on macOS" />
            </div>
            <div class="flex gap-2">
              <button type="button" class="btn btn-primary btn-sm" data-action="set-sync-join-phase" data-phase="waiting">${C.icon("smartphone")} ${C.t("sync.askApproval")}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-join-mode" data-mode="choose">${zh ? "返回" : "Back"}</button>
            </div>
          `
              : S.syncJoinPhase === "waiting"
                ? `
            <p class="flex items-center gap-2 text-sm" style="margin:0;">${C.icon("spinner")} ${C.t("sync.joinWaiting")}</p>
            <p class="text-11 text-muted" style="margin:0;">${zh ? "5 分钟后过期" : "Expires in 5 minutes"}</p>
            <div class="flex gap-2">
              <button type="button" class="btn btn-outline btn-sm" data-action="set-sync-join-phase" data-phase="code">${zh ? "模拟对方已打开审核 → 显示验证码" : "Simulate reveal → show code"}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-join-phase" data-phase="start">${C.t("am.cancel")}</button>
            </div>
          `
                : S.syncJoinPhase === "code"
                  ? `
            <p class="text-xs text-muted" style="margin:0;">${C.t("sync.joinCode")}</p>
            <div class="font-mono font-semibold" style="font-size:28px;letter-spacing:0.22em;">482 917</div>
            <p class="text-11 text-muted" style="margin:0;">${zh ? "4 分钟后过期" : "Expires in 4 minutes"}</p>
            <div class="flex gap-2">
              <button type="button" class="btn btn-primary btn-sm" data-action="set-sync-join-phase" data-phase="approved">${zh ? "模拟对方点一致 → 加入完成" : "Simulate approved"}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-join-phase" data-phase="ended-denied">${C.t("am.cancel")}</button>
            </div>
          `
                  : S.syncJoinPhase === "approved"
                    ? `
            <p class="flex items-center gap-2 text-sm" style="margin:0;">${C.icon("spinner")} ${zh ? "已批准，正在完成…" : "Approved. Finishing…"}</p>
          `
                    : `
            <p class="text-sm" style="margin:0;">${zh ? "请求被拒绝。" : "The request was turned down."}</p>
            <div class="flex gap-2">
              <button type="button" class="btn btn-outline btn-sm" data-action="set-sync-join-phase" data-phase="start">${zh ? "再次请求" : "Ask again"}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-join-mode" data-mode="choose">${zh ? "返回" : "Back"}</button>
            </div>
          `
          }
        </div>
      `
    }

    if (S.syncJoinMode === "recovery-key") {
      return `
        <div class="flex-col gap-3" data-testid="account-sync-recover">
          <div class="text-sm font-medium">${zh ? "使用你的同步恢复密钥" : "Use your sync recovery key"}</div>
          <div>
            <label class="field-label text-xs">${zh ? "同步恢复密钥" : "Sync recovery key"}</label>
            <input class="input input-sm font-mono" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX" value="${S.syncRecoveryKeyText}" />
          </div>
          <div>
            <label class="field-label text-xs">${C.t("sync.deviceName")}</label>
            <input class="input input-sm" value="Chrome on macOS" />
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn btn-primary btn-sm" data-action="set-sync-join-mode" data-mode="recovered">${zh ? "添加此设备" : "Add this device"}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-join-mode" data-mode="choose">${zh ? "返回" : "Back"}</button>
          </div>
        </div>
      `
    }

    if (S.syncJoinMode === "recovered") {
      return `
        <div class="flex-col gap-2">
          <p class="text-sm" style="margin:0;">${zh ? "现在更换同步恢复密钥吗？见过旧密钥的人仍可能使用它。" : "Replace your sync recovery key now? Anyone who saw the old one could still use it."}</p>
          <div class="flex gap-2">
            <button type="button" class="btn btn-primary btn-sm" data-action="sync-setup-start">${zh ? "立即更换" : "Replace it"}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="set-sync-view" data-view="enrolled">${zh ? "稍后" : "Later"}</button>
          </div>
        </div>
      `
    }

    return `
      <div class="flex-col gap-2" data-testid="account-sync-join-choose">
        <div class="text-sm font-medium">${C.t("sync.joinTitle")}</div>
        <p class="text-xs text-muted" style="margin:0;">${C.t("sync.joinDesc")}</p>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn btn-primary btn-sm" data-action="set-sync-join-mode" data-mode="approval">${C.t("sync.askApproval")}</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="set-sync-join-mode" data-mode="recovery-key">${C.t("sync.useRecoveryKey")}</button>
        </div>
      </div>
    `
  }

  function renderDataPanel() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const st = S.syncEngineStatus

    let body = ""
    if (st === "not-here") {
      body = `
        <div class="flex-col gap-1 text-xs text-muted">
          <p style="margin:0;">${zh ? "数据在持有它的设备上同步。此窗口显示的是另一台主机的数据，因此不会从这里同步。" : "Data syncs on the device that holds it. This window shows another host's data, so it does not sync from here."}</p>
          <p style="margin:0;">${zh ? "如果那台主机是 Cognia 服务器，请在它的终端里登记：" : "If that host is a Cognia server, enroll it from its terminal:"} <code class="font-mono">cognia-agent account-sync status</code></p>
        </div>
      `
    } else if (st === "starting") {
      body = `<p class="flex items-center gap-2 text-xs text-muted" style="margin:0;">${C.icon("spinner")} ${zh ? "正在启动同步…" : "Starting sync…"}</p>`
    } else if (st === "follower") {
      body = `<p class="text-xs text-muted" style="margin:0;">${zh ? "正在另一个 Cognia 窗口中同步。" : "Syncing in another Cognia window."}</p>`
    } else if (st === "seeding") {
      body = `<p class="flex items-center gap-2 text-xs text-muted" style="margin:0;">${C.icon("spinner")} ${zh ? "正在为同步准备你的数据… 42 / 118" : "Preparing your data for sync… 42 of 118"}</p>`
    } else if (st === "join-choice") {
      body = `
        <div class="flex items-center justify-between gap-2">
          <p class="text-xs text-muted" style="margin:0;">${zh ? "此设备和你的账号都有数据。请先选择如何合并，然后开始同步。" : "This device and your account both hold data. Choose how to combine them before sync starts."}</p>
          <button type="button" class="btn btn-primary btn-sm" data-action="open-join-choice">${zh ? "选择…" : "Choose…"}</button>
        </div>
      `
    } else {
      body = `
        <div class="flex-col gap-2">
          <div class="flex items-start justify-between gap-2">
            <div class="flex-col gap-1 text-xs">
              <span>${S.syncLiveMode === "socket" ? C.t("sync.liveSocket") : S.syncLiveMode === "poll" ? C.t("sync.livePoll") : zh ? "正在连接…" : "Connecting…"}</span>
              ${S.syncPendingCount > 0 ? `<span class="text-muted">${zh ? `${S.syncPendingCount} 项变更等待上传` : `${S.syncPendingCount} changes waiting to upload`}</span>` : ""}
              <span class="text-muted">${zh ? "上次同步于 16:31:08" : "Last synced at 16:31:08"}</span>
            </div>
            <button type="button" class="btn btn-outline btn-sm" data-action="sync-now">${C.t("sync.syncNow")}</button>
          </div>
          ${st === "error-clock" ? `<p class="text-xs text-destructive" style="margin:0;">${zh ? "本设备系统时间与服务端偏差过大，请校准系统时间后重试同步。" : "This device's clock is too far out of sync with the server. Check your system date and time, then try syncing again."}</p>` : ""}
          ${st === "error-cleared" ? `<p class="text-xs text-destructive" style="margin:0;">${zh ? "服务端同步空间为空或已被清除。本设备上的本地数据已保留。" : "Your cloud sync space is empty or was cleared on the server. Local data on this device was kept."}</p>` : ""}

          <fieldset style="border:none;padding:4px 0 0;margin:0;" class="flex-col gap-2">
            <legend class="text-xs font-medium text-muted" style="padding-bottom:4px;">${C.t("sync.classesTitle")} ${C.gapPin("G11")}</legend>
            ${["content", "settings"]
              .map(
                (cls) => `
              <label class="flex items-start gap-2 text-sm" style="cursor:pointer;">
                <button type="button" class="switch" role="switch" aria-checked="${S.syncClasses[cls]}" data-action="toggle-sync-class" data-cls="${cls}"><span class="switch-thumb"></span></button>
                <span class="min-w-0 flex-1">
                  <span class="font-medium text-xs" style="display:block;">${C.t(cls === "content" ? "sync.classContent" : "sync.classSettings")}</span>
                  <span class="text-11 text-muted" style="display:block;">${C.t(cls === "content" ? "sync.classContentHint" : "sync.classSettingsHint")}</span>
                  ${!S.syncClasses[cls] ? `<span class="text-11 text-muted" style="display:block;margin-top:2px;">${zh ? "已关闭：更改只保留在此设备上。重新打开后会发送。" : "Off: changes stay on this device. They are sent when you turn this back on."}</span>` : ""}
                </span>
              </label>
            `
              )
              .join("")}
          </fieldset>
        </div>
      `
    }

    return `
      <div class="flex-col gap-2" data-testid="account-sync-data">
        <div class="flex items-center justify-between gap-2">
          <div class="text-sm font-medium">${C.t("sync.dataTitle")}</div>
          <select class="select select-sm" style="font-size:11px;height:24px;" data-action="set-sync-engine-status" title="Inspect engine state">
            <option value="running" ${st === "running" ? "selected" : ""}>engine: running</option>
            <option value="join-choice" ${st === "join-choice" ? "selected" : ""}>engine: join-choice</option>
            <option value="seeding" ${st === "seeding" ? "selected" : ""}>engine: seeding</option>
            <option value="not-here" ${st === "not-here" ? "selected" : ""}>engine: mirror/headless</option>
            <option value="follower" ${st === "follower" ? "selected" : ""}>engine: follower</option>
            <option value="error-clock" ${st === "error-clock" ? "selected" : ""}>engine: clock_skew</option>
            <option value="error-cleared" ${st === "error-cleared" ? "selected" : ""}>engine: space_purged</option>
          </select>
        </div>
        ${body}
      </div>
    `
  }

  function renderDeviceList() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const pIcon = (p) =>
      p === "desktop" ? C.icon("monitor") : p === "mobile" ? C.icon("smartphone") : C.icon("globe")
    const pLabel = (p) =>
      p === "desktop"
        ? zh
          ? "桌面"
          : "Desktop"
        : p === "mobile"
          ? zh
            ? "手机"
            : "Phone"
          : zh
            ? "网页"
            : "Web"
    const viaLabel = (d) => {
      if (d.addedVia === "genesis") return zh ? "第一台设备" : "First device"
      if (d.addedVia === "approval") return zh ? `由 ${d.addedBy} 批准` : `Approved by ${d.addedBy}`
      return zh ? "使用同步恢复密钥添加" : "Added with the sync recovery key"
    }

    return `
      <div class="flex-col gap-3" data-testid="account-sync-devices">
        <div class="text-xs font-medium text-muted">${C.t("sync.devicesTitle")} ${C.gapPin("G7")}</div>
        <div style="border:1px solid var(--border);border-radius:var(--radius-md);overflow:hidden;">
          ${S.syncDevices
            .map(
              (d, i) => `
            <div class="flex items-center gap-3 ${d.self ? "gap-highlight" : ""}" style="padding:8px 12px;${i > 0 ? "border-top:1px solid var(--border);" : ""}">
              <span class="text-muted" style="width:16px;height:16px;display:inline-flex;flex-shrink:0;">${pIcon(d.platform)}</span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2 text-sm">
                  <span class="truncate">${C.escapeHtml(d.name)}</span>
                  ${d.self ? `<span class="badge badge-secondary" style="font-size:10px;">${C.t("sync.thisDevice")}</span>` : ""}
                </div>
                <div class="text-11 text-muted truncate">${pLabel(d.platform)} · ${viaLabel(d)}</div>
              </div>
              ${!d.self ? `<button type="button" class="btn btn-ghost btn-xs" data-action="sync-ask-remove-device" data-id="${d.deviceId}">${zh ? "移除" : "Remove"}</button>` : `<span class="text-11 text-muted" title="G7: no self-remove">—</span>`}
            </div>
          `
            )
            .join("")}
        </div>

        <div class="flex-col gap-1">
          <span class="text-11 text-muted">${C.t("sync.fingerprint")}</span>
          <code class="font-mono text-xs">4F8A · 9C21 · E7B0 · 31D4</code>
          <span class="text-11 text-muted">${C.t("sync.fingerprintHint")}</span>
        </div>

        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn btn-outline btn-sm" data-action="sync-rotate-keys">${C.icon("refresh")} ${C.t("sync.rotate")}</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="sync-replace-rk">${C.icon("keyRound")} ${C.t("sync.replaceRecovery")}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="open-join-choice">${zh ? "预览合并选择框" : "Preview Merge Dialog"}</button>
        </div>
      </div>
    `
  }

  function renderAccountSyncSection(accountLabel) {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    if (!S.accountSyncBuildFlag) {
      return `
        <section class="flex-col gap-2 border-t pt-4">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-muted">${C.t("sync.title")} ${C.gapPin("G11")}</span>
            <button type="button" class="btn btn-outline btn-xs" data-action="toggle-sync-flag">${zh ? "开启构建开关 (NEXT_PUBLIC_COGNIA_ACCOUNT_SYNC)" : "Enable build flag"}</button>
          </div>
          <p class="text-xs text-muted" style="margin:0;">${C.t("sa.syncNotInBuild")}</p>
        </section>
      `
    }

    let body = ""
    if (S.syncSetupPhase === "recovery-key") {
      body = renderRecoveryKeySetup(accountLabel, "sync-rk-commit", "sync-rk-cancel")
    } else if (S.syncView === "not-enrolled-empty") {
      body = `
        <div class="flex-col gap-3">
          <div>
            <div class="text-sm font-medium">${C.t("sync.setupTitle")}</div>
            <p class="text-xs text-muted" style="margin:2px 0 0;">${C.t("sync.setupDesc")}</p>
          </div>
          <div>
            <label class="field-label text-xs">${C.t("sync.deviceName")}</label>
            <input class="input input-sm" value="Alice's MacBook Pro" />
          </div>
          <div>
            <button type="button" class="btn btn-primary btn-sm" data-action="sync-setup-start">${C.icon("keyRound")} ${C.t("sync.setupStart")}</button>
          </div>
        </div>
      `
    } else if (S.syncView === "not-enrolled-join") {
      body = renderJoinChooser()
    } else if (S.syncView === "removed") {
      body = `
        <div class="alert gap-highlight">
          <div class="alert-title">${C.t("sync.removedTitle")} ${C.gapPin("G7")}</div>
          <div class="text-xs text-muted">${C.t("sync.removedBody", { date: "2026-12-17 15:40:00" })}</div>
          <div class="mt-2">
            <button type="button" class="btn btn-outline btn-sm" data-action="set-sync-view" data-view="not-enrolled-join">${C.t("sync.rejoin")}</button>
          </div>
        </div>
      `
    } else if (S.syncView === "integrity") {
      body = `
        <div class="alert alert-destructive">
          <div class="alert-title">${C.t("sync.integrityTitle")}</div>
          <div class="text-xs">${C.t("sync.integrityBody")}</div>
        </div>
      `
    } else if (S.syncView === "locked") {
      body = `<p class="text-xs text-muted" style="margin:0;">${zh ? "请先解锁此配置文件再使用同步。" : "Unlock this profile to use sync."}</p>`
    } else if (S.syncView === "signed-out") {
      body = `<p class="text-xs text-muted" style="margin:0;">${zh ? "登录你的 Cognia 账号后才能使用同步。" : "Sign in to your Cognia account to use sync."}</p>`
    } else {
      // enrolled
      body = `
        <div class="flex-col gap-3">
          ${
            S.syncIncomingCount > 0
              ? `
            <div class="alert alert-info">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs">${C.t("sync.waitingApproval", { count: S.syncIncomingCount })}</span>
                <button type="button" class="btn btn-primary btn-xs" data-action="open-approve-dialog">${C.t("sync.review")}</button>
              </div>
            </div>
          `
              : ""
          }
          ${renderDataPanel()}
          ${renderDeviceList()}
        </div>
      `
    }

    return `
      <section class="flex-col gap-3 border-t pt-4" data-testid="account-sync-section">
        <div class="flex-col gap-1">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-muted">${C.t("sync.title")}</span>
              <span class="badge badge-outline" style="font-size:10px;">${C.t("sync.preview")}</span>
            </div>
            <select class="select select-sm" style="font-size:11px;height:24px;" data-action="set-sync-view-select" title="Inspect sync view state">
              <option value="enrolled" ${S.syncView === "enrolled" ? "selected" : ""}>view: enrolled (已登记)</option>
              <option value="not-enrolled-empty" ${S.syncView === "not-enrolled-empty" ? "selected" : ""}>view: first-device (首台设置)</option>
              <option value="not-enrolled-join" ${S.syncView === "not-enrolled-join" ? "selected" : ""}>view: join (审批/恢复密钥)</option>
              <option value="removed" ${S.syncView === "removed" ? "selected" : ""}>view: removed (被撤销 G7)</option>
              <option value="integrity" ${S.syncView === "integrity" ? "selected" : ""}>view: integrity error (清单异常)</option>
              <option value="locked" ${S.syncView === "locked" ? "selected" : ""}>view: locked</option>
            </select>
          </div>
          <p class="text-11 text-muted" style="margin:0;">${C.t("sync.previewHint")}</p>
        </div>
        ${body}
      </section>
    `
  }

  function renderSyncDialogs() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    let html = ""

    // 1. ApproveDeviceDialog
    if (S.syncApproveDialogOpen) {
      const ph = S.syncApprovePhase
      html += `
        <div class="modal-backdrop" data-action="close-approve-dialog-backdrop">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-approve-dialog">${C.icon("x")}</button>
            <div class="modal-header">
              <div class="flex items-center gap-2 mb-2">
                <span class="badge badge-info">${C.icon("keyRound")} ${zh ? "4 分钟后过期" : "Expires in 4 min"}</span>
              </div>
              <h3 class="modal-title">${C.t("sync.approveTitle")}</h3>
              <p class="modal-desc">${C.t("sync.approveDesc", { name: "iPad Pro (Safari)", platform: zh ? "网页" : "Web" })}</p>
            </div>
            <div class="modal-body">
              ${
                ph === "waiting"
                  ? `
                <div class="surface-muted flex items-center gap-2 text-sm">${C.icon("spinner")} ${zh ? "正在等待新设备…" : "Waiting for the new device…"}</div>
              `
                  : ph === "code"
                    ? `
                <div class="flex-col gap-2">
                  <p class="text-xs text-muted" style="margin:0;">${C.t("sync.approveCodePrompt")}</p>
                  <div class="surface-muted font-mono font-semibold" style="text-align:center;font-size:28px;letter-spacing:0.24em;padding:18px;">482 917</div>
                </div>
              `
                    : `<p class="text-xs text-muted" style="margin:0;">${zh ? "点击继续后，本设备将与新设备比对 6 位短码，确认一致后再颁发端到端同步密钥。" : "Continuing begins a 6-digit verification code check before issuing end-to-end sync keys."}</p>`
              }
            </div>
            <div class="modal-footer">
              ${
                ph === "review"
                  ? `
                <button type="button" class="btn btn-destructive-outline btn-sm" data-action="approve-deny">${C.t("sync.approveDeny")}</button>
                <button type="button" class="btn btn-primary btn-sm" data-action="approve-begin">${C.t("sync.continue")}</button>
              `
                  : ph === "code"
                    ? `
                <button type="button" class="btn btn-destructive-outline btn-sm" data-action="approve-deny">${C.t("sync.approveMismatch")}</button>
                <button type="button" class="btn btn-primary btn-sm" data-action="approve-confirm">${C.t("sync.approveMatch")}</button>
              `
                    : `
                <button type="button" class="btn btn-outline btn-sm" data-action="close-approve-dialog">${zh ? "关闭" : "Close"}</button>
              `
              }
            </div>
          </div>
        </div>
      `
    }

    // 2. JoinChoiceDialog (11 tables merge vs replace)
    if (S.syncJoinChoiceDialogOpen) {
      const counts = zh
        ? [
            "14 个对话",
            "238 条消息",
            "3 个项目",
            "2 个文件夹",
            "6 个提示词预设",
            "1 项提示词覆盖",
            "4 个模板",
            "5 个角色",
            "8 个技能",
            "19 条记忆",
            "1 项共享设置",
          ]
        : [
            "14 conversations",
            "238 messages",
            "3 projects",
            "2 folders",
            "6 prompt presets",
            "1 prompt override",
            "4 templates",
            "5 characters",
            "8 skills",
            "19 memories",
            "1 shared setting",
          ]
      html += `
        <div class="modal-backdrop" data-action="close-join-choice-backdrop">
          <div class="modal-card modal-card-md">
            <button type="button" class="modal-close" data-action="close-join-choice">${C.icon("x")}</button>
            <div class="modal-header">
              <h3 class="modal-title">${C.t("sync.joinChoiceTitle")}</h3>
              <p class="modal-desc">${C.t("sync.joinChoiceDesc")}</p>
            </div>
            <div class="modal-body flex-col gap-4">
              <div>
                <div class="text-xs font-medium text-muted mb-2">${zh ? "此设备上（11 类同步表）" : "On this device (11 synced tables)"}</div>
                <div class="flex flex-wrap gap-2 text-xs">
                  ${counts.map((c) => `<span class="badge badge-secondary">${c}</span>`).join("")}
                </div>
              </div>
              <div class="flex-col gap-3">
                <label class="flex items-start gap-2" style="cursor:pointer;">
                  <input type="radio" name="join-choice" value="merge" ${S.syncJoinChoiceMode === "merge" ? "checked" : ""} data-action="set-join-choice-mode" data-mode="merge" style="margin-top:3px;" />
                  <span>
                    <strong class="text-sm" style="display:block;">${C.t("sync.merge")}</strong>
                    <span class="text-xs text-muted">${C.t("sync.mergeHint")}</span>
                  </span>
                </label>
                <label class="flex items-start gap-2" style="cursor:pointer;">
                  <input type="radio" name="join-choice" value="replace" ${S.syncJoinChoiceMode === "replace" ? "checked" : ""} data-action="set-join-choice-mode" data-mode="replace" style="margin-top:3px;" />
                  <span>
                    <strong class="text-sm" style="display:block;">${C.t("sync.replace")}</strong>
                    <span class="text-xs text-muted">${C.t("sync.replaceHint")}</span>
                  </span>
                </label>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-ghost btn-sm" data-action="close-join-choice">${C.t("sync.later")}</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="confirm-join-choice">${C.t("sync.backupContinue")}</button>
            </div>
          </div>
        </div>
      `
    }

    // 3. Remove Sync Device AlertDialog
    if (S.syncRemoveConfirmDeviceId) {
      const target = S.syncDevices.find((d) => d.deviceId === S.syncRemoveConfirmDeviceId)
      if (target) {
        html += `
          <div class="modal-backdrop" data-action="close-sync-remove-backdrop">
            <div class="modal-card modal-card-sm">
              <div class="modal-header">
                <h3 class="modal-title">${zh ? "移除设备" : "Remove device"}</h3>
                <p class="modal-desc">${zh ? `要将 ${target.name} 从同步中移除吗？它会在下次连接时删除自己的同步密钥。` : `Remove ${target.name} from sync? It deletes its sync keys the next time it connects.`}</p>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-outline btn-sm" data-action="close-sync-remove">${C.t("am.cancel")}</button>
                <button type="button" class="btn btn-destructive btn-sm" data-action="confirm-sync-remove" data-id="${target.deviceId}">${zh ? "移除" : "Remove"}</button>
              </div>
            </div>
          </div>
        `
      }
    }

    return html
  }

  window.COGNIA_VIEWS_SYNC = {
    renderAccountSyncSection,
    renderSyncDialogs,
  }
})()
