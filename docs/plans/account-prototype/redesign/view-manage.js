/* ==========================================================================
   Surface 2: Redesigned AccountManageDialog & Impact Preview Modals
   Fixes G4, G5, G6, G7, G10, G13, G14
   ========================================================================== */
;(function () {
  "use strict"
  const { SVG, STATE, esc } = window.R

  function renderManagePage() {
    const S = STATE
    const sel = S.profiles.find((p) => p.id === S.manageSelectedId) || S.profiles[0]
    const isOldService = S.serviceVersion === "pinned-8dccf4d"

    return `
      <div class="settings-container flex-col gap-4">
        <div class="page-head flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h2>本地账户管理弹窗重构（AccountManageDialog）</h2>
            <p>按服务能力动态降级（修 G4/G5）、注销期限二次核对（修 G6）、支持本机退出同步（修 G7）、退出前预览影响范围（修 G14）。</p>
          </div>
          <div class="flex gap-1-5">
            <button type="button" class="btn btn-xs ${isOldService ? "btn-primary" : "btn-outline"}" data-action="set-svc" data-ver="pinned-8dccf4d">锁定旧服务 8dccf4d（测 G4/G5/G6 降级）</button>
            <button type="button" class="btn btn-xs ${!isOldService ? "btn-primary" : "btn-outline"}" data-action="set-svc" data-ver="candidate-7e48c82">新版候选服务 7e48c82（全能力）</button>
          </div>
        </div>

        <div class="obj-card" style="box-shadow:var(--shadow-card);">
          <div class="obj-card-head">
            <div>
              <div class="font-semibold text-sm">本地账户管理</div>
              <div class="text-11 text-muted">每份本地账户拥有独立加密数据库与凭据范围</div>
            </div>
          </div>

          <div class="obj-card-body">
            <div class="manage-grid">
              <!-- Left Profile List -->
              <div class="flex-col gap-2">
                ${S.profiles
                  .map(
                    (p) => `
                  <button type="button" class="btn ${p.id === sel.id ? "btn-secondary" : "btn-ghost"} w-full" style="justify-content:flex-start;height:auto;padding:8px 10px;" data-action="select-manage-prof" data-id="${p.id}">
                    <span class="avatar" style="width:28px;height:28px;background:${p.color};font-size:11px;">${esc(p.name.slice(0, 2).toUpperCase())}</span>
                    <span class="flex-col min-w-0 flex-1" style="text-align:left;">
                      <span class="text-xs font-semibold truncate">${esc(p.name)}</span>
                      <span class="text-11 text-muted">${p.id === S.activeProfileId ? "当前活动" : "已锁定"}</span>
                    </span>
                  </button>
                `
                  )
                  .join("")}
              </div>

              <!-- Right Detail -->
              <div class="flex-col gap-4 min-w-0">
                <div class="tabs-list">
                  ${[
                    ["profile", "资料"],
                    ["security", "安全与锁屏"],
                    ["identity", "云身份与同步"],
                    ["danger", "危险区"],
                  ]
                    .map(
                      ([id, lbl]) => `
                    <button type="button" class="tabs-trigger ${S.manageTab === id ? "active" : ""}" data-action="set-manage-tab" data-tab="${id}">${lbl}</button>
                  `
                    )
                    .join("")}
                </div>

                ${
                  S.manageTab === "identity"
                    ? `
                  <div class="flex-col gap-3">
                    <!-- Service Capability Gate Banner for G4 / G5 -->
                    ${
                      isOldService
                        ? `
                      <div class="alert alert-info">
                        <div class="font-semibold">当前身份服务版本（8dccf4d）能力边界（修复 G4 / G5）</div>
                        <div class="text-xs text-muted">
                          • 云端登录记录与远程下线（<code>/api/account/access</code>）：暂不支持，已自动隐藏操作入口。<br/>
                          • 云端恢复通行密钥（<code>passkeyRecovery</code>）：未启用，说明文案已同步隐藏，避免与「安全」页本地通行密钥混淆。
                        </div>
                      </div>
                    `
                        : `
                      <div class="card flex-col gap-2" style="padding:12px;">
                        <div class="flex items-center justify-between">
                          <span class="text-xs font-semibold">云端登录记录与恢复通行密钥（7e48c82 已就绪 · G4/G5）</span>
                          <span class="badge badge-success">GET /api/account/access 200</span>
                        </div>
                        <div class="text-xs text-muted">• Cognia Desktop (macOS) · 当前登录　• Cognia iOS (iPhone 16 Pro) · [远程下线]</div>
                        <div class="text-xs text-muted">• 云端恢复通行密钥：iCloud Keychain（已登记 · 独立于本机解锁通行密钥）</div>
                      </div>
                    `
                    }

                    <!-- Sync Device List with Self-Remove (G7!) -->
                    <div class="card flex-col gap-2" style="padding:12px;">
                      <div class="flex items-center justify-between">
                        <span class="text-xs font-semibold">端到端同步设备列表（修复 G7：支持本机退出同步）</span>
                        <button type="button" class="btn btn-destructive-outline btn-xs" data-action="open-sync-self-remove">让此设备退出同步</button>
                      </div>
                      ${S.syncDevices
                        .map(
                          (d) => `
                        <div class="flex items-center justify-between text-xs surface-muted" style="padding:7px 10px;">
                          <span><b>${esc(d.name)}</b> ${d.self ? `<span class="badge badge-info" style="font-size:10px;">此设备</span>` : ""} <span class="text-muted">· ${d.via}</span></span>
                          ${
                            d.self
                              ? `<button type="button" class="btn btn-ghost btn-xs" data-action="open-sync-self-remove">退出同步…</button>`
                              : `<button type="button" class="btn btn-ghost btn-xs" data-action="toast" data-msg="已撤销 ${d.name}：该设备下次连网将清同步密钥并按策略锁定档案">移除</button>`
                          }
                        </div>
                      `
                        )
                        .join("")}
                    </div>

                    <!-- Deletion with G6 Cooling-Off Mismatch Guard! -->
                    <div class="card flex-col gap-2" style="padding:12px;border-color:var(--destructive-border);">
                      <div class="flex items-center justify-between">
                        <span class="text-xs font-semibold" style="color:var(--destructive);">注销官方云账号（修复 G6 冷静期核对）</span>
                        <span class="badge ${isOldService ? "badge-warning" : "badge-success"}">${isOldService ? "旧服务缺期限校验 · 暂缓新申请" : "支持 409 period_changed 校验"}</span>
                      </div>
                      ${
                        isOldService
                          ? `
                        <div class="text-xs text-muted">
                          为避免出现「页面承诺 30 天、服务端按 7 天执行」的期限不一致风险（G6），在服务升级支持 <code>expectedCoolingOffDays</code> 强校验前，暂缓发起新注销申请（保留查询与撤回）。
                        </div>
                      `
                          : S.deletionPhase === "period-mismatch"
                            ? `
                        <div class="alert alert-warning">
                          <div class="font-semibold">冷静期已从 30 天变更为 7 天（HTTP 409 period_changed）</div>
                          <div class="text-xs">服务端拒绝了过期确认，未建立任何注销申请。请核对新的 <b>7 天</b>冷静期后再重新确认。</div>
                          <div class="flex gap-2">
                            <button type="button" class="btn btn-destructive btn-xs" data-action="del-reconfirm-7d">我已核对 7 天冷静期 · 重新确认</button>
                            <button type="button" class="btn btn-ghost btn-xs" data-action="del-reset">取消</button>
                          </div>
                        </div>
                      `
                            : S.deletionPhase === "pending"
                              ? `
                        <div class="alert alert-info">
                          <div class="flex items-center justify-between">
                            <span>已按核对后的 <b>7 天</b> 冷静期安排注销（复读确认一致）。</span>
                            <button type="button" class="btn btn-outline btn-xs" data-action="del-reset">撤销注销</button>
                          </div>
                        </div>
                      `
                              : `
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-xs text-muted">当前显示冷静期：${S.deletionDays} 天（仅删除云端账号与同步空间，本机数据保留）。</span>
                          <button type="button" class="btn btn-destructive-outline btn-xs" data-action="sim-g6-409">发起注销（模拟服务端改 7 天触发 409）</button>
                        </div>
                      `
                      }
                    </div>

                    <div class="flex gap-2">
                      <button type="button" class="btn btn-outline btn-sm" data-action="open-signout-modal">${SVG.logOut} 退出云账号（含影响范围预览）</button>
                    </div>
                  </div>
                `
                    : S.manageTab === "security"
                      ? `
                  <div class="flex-col gap-3 text-xs">
                    <div class="surface-muted flex-col gap-1">
                      <div class="font-semibold">本地保险库恢复密钥（统一口径 · 修 G10）</div>
                      <div class="text-muted">该恢复密钥仅用于在本机忘记密码时重设密码；重设后原恢复密钥保持有效，直到你在此手动更换新密钥。它与云端恢复通行密钥、云同步恢复密钥彼此独立。</div>
                    </div>
                    <div class="surface-muted flex items-center justify-between">
                      <div>
                        <div class="font-semibold">在这台设备上自动解锁</div>
                        <div class="text-muted">${sel.rememberOnDevice ? "已开启：空闲自动锁定不生效，且账户总览同步标明原因。" : "已关闭：闲置 15 分钟后自动锁定。"}</div>
                      </div>
                      <button type="button" class="switch" role="switch" aria-checked="${sel.rememberOnDevice}" data-action="toggle-prof-remember"><span class="switch-thumb"></span></button>
                    </div>
                  </div>
                `
                      : S.manageTab === "profile"
                        ? `
                  <div class="flex-col gap-3 text-xs">
                    <div class="surface-muted">修改此处仅变更<b>本地档案名称</b>（侧栏/切换器显示），不会修改云端姓名或应用个人资料显示名（修 G9）。</div>
                    <input class="input input-sm" value="${esc(sel.name)}" />
                  </div>
                `
                        : `
                  <div class="alert alert-destructive text-xs">
                    <div class="font-semibold">删除本地档案「${esc(sel.name)}」</div>
                    <div>仅永久删除本机加密数据库（含 8 秒可撤销窗口），不会注销官方云账号，也不会自动从同步设备列表撤销本机。</div>
                  </div>
                `
                }
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  }

  function renderModals() {
    const S = STATE
    let html = ""

    // 1. Cloud Sign-Out Impact Preview Modal (Fixes G14!)
    if (S.signOutModalOpen) {
      html += `
        <div class="modal-backdrop" data-action="close-modals">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-modals">${SVG.x}</button>
            <div class="modal-header">
              <h3 class="modal-title">退出 Cognia 云账号？</h3>
              <p class="modal-desc">确认前预览本次操作的影响范围（修复 G14 与概念混淆）</p>
            </div>
            <div class="modal-body flex-col gap-3 text-xs">
              <div class="alert alert-warning">
                <div class="font-semibold">将会改变：</div>
                <div>• 清除本机云会话令牌，停止端到端账号同步与协作推送</div>
                <div>• 尝试通知身份服务撤销远端会话令牌</div>
              </div>
              <div class="alert alert-success">
                <div class="font-semibold">保持不变：</div>
                <div>• 本机加密档案「Alice Work」的对话与文件完整保留（归属仍受保护）</div>
                <div>• 已配对的桌面 / 云端主机连接保留，模型订阅凭据不受影响</div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-modals">取消</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="confirm-signout">确认退出并逐项核对结果</button>
            </div>
          </div>
        </div>
      `
    }

    // 2. Sync Self-Remove Modal (Fixes G7!)
    if (S.syncSelfRemoveModal) {
      html += `
        <div class="modal-backdrop" data-action="close-modals">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-modals">${SVG.x}</button>
            <div class="modal-header">
              <h3 class="modal-title">让此设备退出端到端同步？（修 G7）</h3>
              <p class="modal-desc">把「停止同步」「锁定本机」「删除本地数据」清晰拆开承诺</p>
            </div>
            <div class="modal-body flex-col gap-3 text-xs">
              <div class="surface-muted flex-col gap-1">
                <div>• <b>立即停止同步</b>：撤销本机同步公钥并删除本机同步密钥。</div>
                <div>• <b>保留本地数据</b>：本设备已有对话与文件不会被擦除。</div>
                <div>• <b>保留主机配对</b>：如需断开配对主机请到设备列表单独处理。</div>
              </div>
              <label class="flex items-start gap-2" style="cursor:pointer;">
                <input type="checkbox" ${S.syncSelfRemoveLockLocal ? "checked" : ""} data-action="toggle-self-remove-lock" style="margin-top:2px;" />
                <span>退出同步后同时<b>锁定本机档案</b>（符合 ADR-0215 §10，需输入本地密码再次进入）</span>
              </label>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-modals">取消</button>
              <button type="button" class="btn btn-destructive btn-sm" data-action="confirm-sync-self-remove">确认退出同步</button>
            </div>
          </div>
        </div>
      `
    }

    return html
  }

  window.R_MANAGE = { renderManagePage, renderModals }
})()
