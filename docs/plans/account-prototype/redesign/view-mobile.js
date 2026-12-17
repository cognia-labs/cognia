/* ==========================================================================
   Surface 4: Redesigned Mobile "/me" Hub + Sub-Pages + Targeted Disconnect
   Fixes G1, G3, G9, G17
   ========================================================================== */
;(function () {
  "use strict"
  const { SVG, STATE, esc } = window.R

  function renderMobileSurface() {
    const S = STATE
    const activeHost = S.hosts.find((h) => h.active) || S.hosts[0]

    let body = ""
    if (S.mobileSub === "cloud") {
      body = `
        <div class="me-header">
          <button type="button" class="btn btn-ghost btn-xs" data-action="set-mob-sub" data-sub="hub">${SVG.arrowLeft}</button>
          <span class="font-semibold text-sm flex-1">Cognia 云账号</span>
        </div>
        <div class="flex-col gap-3" style="padding:14px 16px 32px;">
          <div class="card flex-col gap-2">
            <div class="flex items-center justify-between">
              <span class="font-semibold text-sm">${S.cloudStatus === "active" ? esc(S.cloudUser.displayName) : "未登录 Cognia"}</span>
              <span class="badge ${S.cloudStatus === "active" ? "badge-success" : "badge-muted"}">${S.cloudStatus === "active" ? "官方云 · 有效" : "仅本机"}</span>
            </div>
            <div class="text-xs text-muted">${S.cloudStatus === "active" ? esc(S.cloudUser.email) : "登录以启用端到端同步或连接组织工作区"}</div>
            <div class="flex gap-2 mt-1">
              ${
                S.cloudStatus === "active"
                  ? `<button type="button" class="btn btn-outline btn-sm flex-1" data-action="open-signout-modal">${SVG.logOut} 退出云账号（保留配对）</button>`
                  : `<button type="button" class="btn btn-primary btn-sm flex-1" data-action="goto-surface" data-surface="signin">${SVG.logIn} 登录 Cognia</button>`
              }
            </div>
          </div>
          <div class="card flex-col gap-2 text-xs">
            <div class="font-semibold">端到端同步（本机）</div>
            <div class="text-muted">已登记 ${S.syncDevices.length} 台设备 · 11 类表端到端加密同步</div>
            <button type="button" class="btn btn-destructive-outline btn-xs" style="align-self:flex-start;" data-action="open-sync-self-remove">让此手机退出同步 (修 G7)</button>
          </div>
        </div>
      `
    } else {
      body = `
        <div class="me-header">
          <h1 style="margin:0;font-size:21px;font-weight:600;">我的</h1>
          <span class="badge ${S.paired ? "badge-success" : "badge-muted"}">${S.paired ? `已连 ${esc(activeHost.name)}` : "未配对主机"}</span>
        </div>

        <div class="flex-col gap-3" style="padding:12px 14px 36px;">
          <!-- Top Identity Card: REAL Cognia Cloud Identity (NOT Anthropic Subscription — Fixes G1/G9!) -->
          <div class="card flex-col gap-2" style="padding:13px;cursor:pointer;" data-action="set-mob-sub" data-sub="cloud">
            <div class="flex items-center gap-3">
              <span class="avatar" style="width:44px;height:44px;background:#4f46e5;font-size:15px;">${S.cloudStatus === "active" ? "AC" : "L"}</span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1-5">
                  <span class="text-sm font-semibold truncate">${S.cloudStatus === "active" ? esc(S.cloudUser.displayName) : "本机档案（未登录云端）"}</span>
                  <span class="badge ${S.cloudStatus === "active" ? "badge-success" : "badge-muted"}" style="font-size:10px;">${S.cloudStatus === "active" ? "Cognia 云" : "仅本机"}</span>
                </div>
                <div class="text-xs text-muted truncate">${S.cloudStatus === "active" ? `${esc(S.cloudUser.email)} · 已同步 ${S.syncDevices.length} 台设备` : "点击登录 Cognia 官方云或企业服务器"}</div>
              </div>
              ${SVG.chevronRight}
            </div>
          </div>

          <div class="text-xs font-semibold text-muted" style="padding:2px 4px 0;">身份、主机与模型（职责分离）</div>
          <div class="me-section-box">
            <button type="button" class="me-row" data-action="set-mob-sub" data-sub="cloud">
              ${SVG.cloud} <span class="flex-1">Cognia 云账号与端到端同步</span>
              <span class="text-xs text-muted">${S.cloudStatus === "active" ? "管理" : "去登录"}</span>
            </button>
            <button type="button" class="me-row" data-action="toast" data-msg="打开个人资料（明确标注仅改应用展示名）">
              ${SVG.userRound} <span class="flex-1">个人资料</span>
              <span class="text-xs text-muted">${esc(S.appDisplayName)}</span>
            </button>
            <button type="button" class="me-row" data-action="toast" data-msg="${S.paired ? "查看桌面模型订阅用量" : "模型订阅需配对桌面端后使用"}">
              ${SVG.zap} <span class="flex-1">模型订阅（独立）</span>
              <span class="text-xs text-muted">${S.paired ? "Claude MAX · 38%" : "需配对桌面"}</span>
            </button>
            <button type="button" class="me-row" data-action="toast" data-msg="查看已配对桌面主机与表同步状态">
              ${SVG.laptop} <span class="flex-1">桌面主机配对与同步</span>
              <span class="text-xs text-muted">${S.paired ? esc(activeHost.name) : "未配对"}</span>
            </button>
          </div>

          <!-- Bottom Action: Explicit Target! Hidden when Unpaired (Fixes G3 & G17!) -->
          <div style="margin-top:8px;">
            ${
              S.paired
                ? `
              <button type="button" class="btn btn-destructive-outline btn-lg w-full" data-action="open-mob-disconnect">
                ${SVG.logOut} 断开「${esc(activeHost.name)}」配对
              </button>
              <div class="text-11 text-muted" style="text-align:center;margin-top:6px;">仅断开当前桌面主机，保留本机数据与 Cognia 云账号登录</div>
            `
                : `
              <button type="button" class="btn btn-primary btn-lg w-full" data-action="toggle-paired">
                ${SVG.scan} 配对桌面主机（未配对时不显示“退出登录” · 修 G3）
              </button>
            `
            }
          </div>
        </div>
      `
    }

    return `
      <div class="mobile-stage">
        <div class="phone-frame">
          <div class="phone-notch"><span>16:40</span><span>5G · 94%</span></div>
          <div class="phone-body">${body}</div>
        </div>

        <aside style="width:310px;" class="flex-col gap-3">
          <div class="card flex-col gap-3">
            <div class="text-sm font-semibold">手机端 /me 核心改造（修 G1 / G3 / G9 / G17）</div>
            <div class="text-xs text-muted flex-col gap-2">
              <div><b>1. 顶部身份卡回归 Cognia 云身份</b>：不再借用 Anthropic 订阅，避免未连桌面时误判「未登录」。</div>
              <div><b>2. 底部按钮写明具体目标主机（修 G3）</b>：已配对时写「断开『主机名』配对」；未配对时隐藏危险退出按钮，只显示「配对桌面主机」。</div>
              <div><b>3. 提交断开后锁定取消按钮（修 G17）</b>：进入不可中断的网络移除阶段时禁用取消按钮，避免关框后仍突然弹窗跳转。</div>
            </div>
            <hr class="sep" />
            <div class="flex items-center justify-between text-xs">
              <span>切换桌面配对状态：</span>
              <button type="button" class="btn btn-outline btn-xs" data-action="toggle-paired">${S.paired ? "切为未配对（看 G3 修复）" : "切为已配对（看 G17 修复）"}</button>
            </div>
          </div>
        </aside>
      </div>
    `
  }

  function renderMobileModal() {
    const S = STATE
    if (!S.mobileDisconnectOpen) return ""
    const activeHost = S.hosts.find((h) => h.active) || S.hosts[0]
    return `
      <div class="modal-backdrop">
        <div class="modal-card modal-card-sm">
          <div class="modal-header">
            <h3 class="modal-title">断开「${esc(activeHost.name)}」配对？（修 G3 / G17）</h3>
            <p class="modal-desc">明确列出影响范围，提交后禁止中途误关进度框</p>
          </div>
          <div class="modal-body flex-col gap-2 text-xs">
            <div class="alert alert-warning">
              <div><b>将会改变：</b>移除本手机与「${esc(activeHost.name)}」的配对凭据；如有其他已保存主机（Cognia Cloud Runner），将引导选择接替者。</div>
            </div>
            <div class="alert alert-success">
              <div><b>保持不变：</b>你的 Cognia 云账号登录状态、端到端云同步空间与本机对话数据均不受影响。</div>
            </div>
            ${
              S.mobileDisconnectSubmitting
                ? `
              <div class="surface-muted flex items-center gap-2 font-medium">${SVG.spinner} 正在断开与主机的配对（不可中断，已禁用取消按钮 · 修 G17）…</div>
            `
                : ""
            }
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-outline btn-sm" ${S.mobileDisconnectSubmitting ? "disabled" : ""} data-action="close-mob-disconnect">取消</button>
            <button type="button" class="btn btn-destructive btn-sm" ${S.mobileDisconnectSubmitting ? "disabled" : ""} data-action="confirm-mob-disconnect">
              ${S.mobileDisconnectSubmitting ? "正在断开…" : `确认断开「${esc(activeHost.name)}」`}
            </button>
          </div>
        </div>
      </div>
    `
  }

  window.R_MOBILE = { renderMobileSurface, renderMobileModal }
})()
