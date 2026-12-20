/* ==========================================================================
   Surface 1: Redesigned Settings → Account Overview ("一个入口，分别管理")
   Fixes G1, G8, G9, G10, G11, G13, G14
   ========================================================================== */
;(function () {
  "use strict"
  const { SVG, STATE, esc, activeProfile } = window.R

  function renderCloudStatusBadge() {
    const map = {
      active: `<span class="badge badge-success">已登录 · 有效</span>`,
      "signed-out": `<span class="badge badge-muted">未登录 · 仅本地使用</span>`,
      "reauth-required": `<span class="badge badge-warning">会话失效 · 需重新验证</span>`,
      offline: `<span class="badge badge-info">离线 · 保留凭据</span>`,
      error: `<span class="badge badge-destructive">服务异常</span>`,
    }
    return map[STATE.cloudStatus] || ""
  }

  function renderOverview() {
    const S = STATE
    const prof = activeProfile()
    const isUnpairedWeb = S.shell === "web-unpaired"
    const lockEffective = !prof.rememberOnDevice && prof.autoLockMinutes > 0
    const passkeySupported = S.serviceVersion === "candidate-7e48c82"

    return `
      <div class="settings-container flex-col gap-4">
        <div class="page-head flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h2>账户总览（一个入口，分别管理）</h2>
            <p>清晰拆分「Cognia 云身份」「本地档案」「同步与主机设备」「外部授权与模型订阅」四个对象，不再混淆状态与入口。</p>
          </div>
          <div class="flex flex-wrap gap-1-5">
            ${["signed-out", "active", "reauth-required", "offline", "error"]
              .map(
                (cs) => `
              <button type="button" class="btn btn-xs ${S.cloudStatus === cs ? "btn-primary" : "btn-outline"}" data-action="set-cloud-status" data-status="${cs}">${cs}</button>
            `
              )
              .join("")}
          </div>
        </div>

        <!-- OBJECT 1: Cognia Cloud Identity (Primary Entry — Fixes G1, G13, G14!) -->
        <section class="obj-card">
          <div class="obj-card-head">
            <div class="flex items-center gap-2">
              ${SVG.cloud}
              <span class="font-semibold text-sm">1. Cognia 云账号</span>
              ${renderCloudStatusBadge()}
              <span class="badge badge-outline">${S.server.kind === "official" ? "官方个人云" : "企业自托管"} · ${esc(S.server.host)}</span>
            </div>
            <div class="flex items-center gap-2">
              ${
                S.cloudStatus === "active"
                  ? `<button type="button" class="btn btn-outline btn-sm" data-action="open-manage" data-tab="identity">登录记录与管理</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-action="open-signout-modal">${SVG.logOut} 退出云账号</button>`
                  : `<button type="button" class="btn btn-primary btn-sm" data-action="goto-surface" data-surface="signin">${SVG.logIn} ${S.cloudStatus === "reauth-required" ? "重新验证身份" : "登录 Cognia 账号"}</button>`
              }
            </div>
          </div>

          <div class="obj-card-body">
            ${
              S.cloudStatus === "active"
                ? `
              <div class="flex items-center justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-3">
                  <span class="avatar" style="width:40px;height:40px;background:#4f46e5;font-size:14px;">AC</span>
                  <div>
                    <div class="font-semibold text-sm">${esc(S.cloudUser.displayName)} <span class="text-xs text-muted font-medium">(${esc(S.cloudUser.email)})</span></div>
                    <div class="text-xs text-muted">
                      ${S.server.kind === "official" ? "登录方式：飞书、GitHub · 令牌 15 分钟自动续期" : `当前组织：${esc(S.cloudUser.orgName)} (${S.cloudUser.orgRole})`}
                    </div>
                  </div>
                </div>
                <div class="flex gap-1-5">
                  <button type="button" class="btn btn-xs btn-outline" data-action="trigger-partial" data-kind="g13-profile-repair">模拟 G13 资料待补写</button>
                  <button type="button" class="btn btn-xs btn-outline" data-action="trigger-partial" data-kind="g14-signout-partial">模拟 G14 退出部分完成</button>
                </div>
              </div>
            `
                : `
              <div class="flex items-center justify-between gap-3 flex-wrap">
                <div class="text-xs text-muted">
                  ${
                    S.cloudStatus === "signed-out"
                      ? "当前仅使用本机加密档案（所有对话与设置均离线保存）。随时可登录官方个人账号或企业自托管服务器——即使在未配对 Web 上也直达登录页（修复 G1）。"
                      : S.cloudStatus === "offline"
                        ? "暂时联系不上身份服务，已保留本机凭据材料。可继续使用本地数据，恢复网络后点重试。"
                        : "当前会话已过期或凭据与档案绑定不匹配，请使用原身份重新验证。"
                  }
                </div>
                <button type="button" class="btn btn-outline btn-xs" data-action="goto-surface" data-surface="signin">切换官方 / 自托管服务器</button>
              </div>
            `
            }

            ${
              S.partialOutcome === "g13-profile-repair"
                ? `
              <div class="alert alert-warning">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold">已登录有效，但本地身份资料缓存写入失败（修复 G13）</span>
                  <button type="button" class="btn btn-outline btn-xs" data-action="clear-partial">${SVG.refresh} 补写资料缓存</button>
                </div>
                <div class="text-xs text-muted">你的云会话已核对为 active，不会误报「登录失败」。点击右侧按钮可按同身份安全补写缓存。</div>
              </div>
            `
                : S.partialOutcome === "g14-signout-partial"
                  ? `
              <div class="alert alert-warning">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold">本机已退出，但部分清理尚未完成（修复 G14）</span>
                  <button type="button" class="btn btn-outline btn-xs" data-action="clear-partial">${SVG.refresh} 重试未完成项</button>
                </div>
                <div class="flex flex-wrap gap-2 text-xs">
                  <span class="badge badge-success">✓ 本机凭据已清除</span>
                  <span class="badge badge-warning">! 档案绑定停用待重试</span>
                  <span class="badge badge-warning">! 远端令牌撤销未确认</span>
                </div>
              </div>
            `
                  : ""
            }
          </div>
        </section>

        <!-- OBJECT 2: Local Profile & Security (Fixes G5 & G10!) -->
        <section class="obj-card">
          <div class="obj-card-head">
            <div class="flex items-center gap-2">
              ${SVG.lock}
              <span class="font-semibold text-sm">2. 本地档案与锁屏安全</span>
              <span class="badge badge-outline">${esc(prof.name)}</span>
              ${
                prof.rememberOnDevice
                  ? `<span class="badge badge-warning">自动解锁已开启 · 空闲锁定未生效（修 G10）</span>`
                  : lockEffective
                    ? `<span class="badge badge-success">密码保护 · 闲置 ${prof.autoLockMinutes} 分钟自动锁定</span>`
                    : `<span class="badge badge-muted">密码保护 · 未启用空闲锁定</span>`
              }
            </div>
            <div class="flex items-center gap-2">
              ${!prof.rememberOnDevice ? `<button type="button" class="btn btn-ghost btn-sm" data-action="toast" data-msg="本地保险库已立即锁定">${SVG.lock} 立即锁定</button>` : ""}
              <button type="button" class="btn btn-outline btn-sm" data-action="open-manage" data-tab="security">管理本地档案 (${S.profiles.length})</button>
            </div>
          </div>

          <div class="obj-card-body">
            <div class="grid-2">
              <div class="surface-muted flex-col gap-1">
                <div class="text-xs font-semibold">三层恢复能力明确隔离（修 G5 / G10）</div>
                <div class="text-11 text-muted">• <b>本地保险库恢复密钥</b>：仅解锁本机加密库，改密码后继续有效直至手动更换</div>
                <div class="text-11 text-muted">• <b>云端恢复通行密钥</b>：${passkeySupported ? "当前服务支持 · 已登记 1 个（与本地通行密钥分开）" : "当前服务版本（8dccf4d）暂不支持，已隐藏入口"}</div>
                <div class="text-11 text-muted">• <b>云同步恢复密钥</b>：仅用于在无旧设备时加入端到端同步空间</div>
              </div>
              <div class="surface-muted flex-col gap-2">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold">快速切换本地档案</span>
                  <button type="button" class="btn btn-xs btn-outline" data-action="toggle-prof-remember">${prof.rememberOnDevice ? "关闭自动解锁" : "开启自动解锁 (看 G10 修复)"}</button>
                </div>
                <select class="select select-sm w-full" data-action="switch-profile">
                  ${S.profiles.map((p) => `<option value="${p.id}" ${p.id === prof.id ? "selected" : ""}>${esc(p.name)}（${p.rememberOnDevice ? "自动解锁" : "密码保护"}）</option>`).join("")}
                </select>
                <div class="text-11 text-muted">切换档案会更换独立的本地数据库与凭据隔离域，不影响其他档案。</div>
              </div>
            </div>
          </div>
        </section>

        <!-- OBJECT 3: Devices & Connectivity (Sync vs Paired Host side-by-side — Fixes G7 & G11!) -->
        <section class="obj-card">
          <div class="obj-card-head">
            <div class="flex items-center gap-2">
              ${SVG.laptop}
              <span class="font-semibold text-sm">3. 设备与连接（云同步 vs 配对主机分离管理）</span>
            </div>
          </div>
          <div class="obj-card-body">
            <div class="grid-2">
              <!-- Sync space -->
              <div class="card flex-col gap-2" style="padding:13px;">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-xs flex items-center gap-1-5">${SVG.refresh} 端到端账号同步</span>
                  <span class="badge ${S.syncEnabled ? "badge-success" : "badge-muted"}">${S.syncEnabled ? `已登记 ${S.syncDevices.length} 台` : "构建已关闭"}</span>
                </div>
                <div class="text-11 text-muted">由 TABLE_POLICIES 驱动：同步 11 类内容与共享设置；API 密钥与本机路径留在各自设备（修 G11）。</div>
                <div class="flex flex-wrap gap-1-5 mt-1">
                  <button type="button" class="btn btn-outline btn-xs" data-action="toggle-sync-scope">${S.syncScopeOpen ? "收起 11 类同步清单" : "查看 11 类同步范围"}</button>
                  <button type="button" class="btn btn-outline btn-xs" data-action="open-manage" data-tab="identity">设备列表</button>
                  <button type="button" class="btn btn-destructive-outline btn-xs" data-action="open-sync-self-remove">本机退出同步 (修 G7)</button>
                </div>
                ${
                  S.syncScopeOpen
                    ? `
                  <div class="surface-muted text-11 text-muted">
                    <b>同步 11 类表：</b>对话、消息、角色、技能、记忆、项目、文件夹、提示词预设、提示词覆盖、模板、共享设置。<br/>
                    <b>不随同步复制：</b>模型 API 密钥、OS 钥匙串令牌、本机目录路径、配对主机凭据。
                  </div>
                `
                    : ""
                }
              </div>

              <!-- Paired companion hosts -->
              <div class="card flex-col gap-2" style="padding:13px;">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-xs flex items-center gap-1-5">${SVG.smartphone} 已配对主机 (Companion)</span>
                  <span class="badge ${S.paired ? "badge-info" : "badge-muted"}">${S.paired ? `${S.hosts.length} 台主机` : "未配对"}</span>
                </div>
                <div class="text-11 text-muted">独立于 Cognia 云账号。退出云账号不会解除主机配对；断开主机也不会退出云账号。</div>
                ${
                  S.paired
                    ? `
                  <div class="flex-col gap-1">
                    ${S.hosts
                      .map(
                        (h) => `
                      <div class="flex items-center justify-between text-xs surface-muted" style="padding:6px 9px;">
                        <span class="truncate font-medium">${esc(h.name)}</span>
                        <span class="badge badge-success" style="font-size:10px;">在线</span>
                      </div>
                    `
                      )
                      .join("")}
                  </div>
                `
                    : `<div class="text-xs text-muted">当前无已配对主机，点击下方扫码配对。</div>`
                }
              </div>
            </div>
          </div>
        </section>

        <!-- OBJECT 4: Model Subscription & External Authorizations (Fixes G1 & G8!) -->
        <section class="obj-card">
          <div class="obj-card-head">
            <div class="flex items-center gap-2">
              ${SVG.zap}
              <span class="font-semibold text-sm">4. 模型订阅与外部服务授权（独立于 Cognia 登录）</span>
            </div>
          </div>
          <div class="obj-card-body">
            <!-- Model Subscription row — graceful degradation on Unpaired Web! -->
            <div class="surface-muted flex items-center justify-between gap-3 flex-wrap">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2 text-xs font-semibold">
                  <span>模型服务订阅（Anthropic / Codex / OpenCode）</span>
                  ${
                    isUnpairedWeb
                      ? `<span class="badge badge-muted">需桌面端或已配对主机（修 G1：不再诱导跳死胡同）</span>`
                      : `<span class="badge badge-success">Claude MAX · 5h 用量 38%</span>`
                  }
                </div>
                <div class="text-11 text-muted mt-1">仅用于驱动 AI 模型额度与 CLI 凭据，不会替代或改变你的 Cognia 个人/组织身份。</div>
              </div>
              <button type="button" class="btn btn-outline btn-sm" ${isUnpairedWeb ? "disabled title='未配对 Web 不可管理主机钥匙串订阅'" : ""} data-action="toast" data-msg="打开独立模型订阅账号中心">
                ${isUnpairedWeb ? "仅桌面端可用" : "管理模型订阅"}
              </button>
            </div>

            <!-- Cross-service links & conflicts (G8!) -->
            <div class="flex-col gap-2">
              <div class="text-xs font-semibold text-muted">跨服务关联与凭据健康（汇总展示 · 冲突显式处理 · 修 G8）</div>
              ${S.externalLinks
                .map(
                  (lnk) => `
                <div class="flex items-center justify-between gap-3" style="border:1px solid var(--border);border-radius:10px;padding:9px 12px;">
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-2 text-xs font-semibold">
                      ${SVG.cable} <span>${esc(lnk.name)}</span>
                      <span class="badge ${lnk.status === "ok" ? "badge-success" : lnk.status === "conflict" ? "badge-destructive" : "badge-warning"}">
                        ${lnk.status === "ok" ? "已连接" : lnk.status === "conflict" ? "身份冲突" : "授权过期"}
                      </span>
                    </div>
                    <div class="text-11 text-muted mt-1">${esc(lnk.detail)}</div>
                  </div>
                  <button type="button" class="btn btn-outline btn-xs" data-action="resolve-ext" data-id="${lnk.id}">
                    ${lnk.status === "conflict" ? "手动解决冲突" : lnk.status === "expired" ? "重新授权" : "管理"}
                  </button>
                </div>
              `
                )
                .join("")}
            </div>
          </div>
        </section>

        <!-- OBJECT 5: Profile with Explicit Name Source Labels (Fixes G9!) -->
        <section class="obj-card">
          <div class="obj-card-head">
            <div class="flex items-center gap-2">
              ${SVG.userRound}
              <span class="font-semibold text-sm">5. 个人资料（明确标注名称来源与影响范围 · 修 G9）</span>
            </div>
          </div>
          <div class="obj-card-body">
            <div class="grid-2 text-xs">
              <div class="surface-muted flex-col gap-1">
                <span class="text-11 text-muted">本机档案名（影响侧栏与本机切换器）</span>
                <span class="font-semibold">${esc(prof.name)}</span>
              </div>
              <div class="surface-muted flex-col gap-1">
                <span class="text-11 text-muted">云端身份名（来自 id.cognia.app，不可从订阅邮箱推导）</span>
                <span class="font-semibold">${S.cloudStatus === "active" ? esc(S.cloudUser.displayName) : "未登录云端（不显示「Signed-out」占位错觉）"}</span>
              </div>
            </div>
            <div class="grid-2">
              <div>
                <label class="field-label">应用内展示名（仅影响对话与协同设备）</label>
                <input class="input input-sm" value="${esc(S.appDisplayName)}" placeholder="输入你希望被称呼的名字" />
              </div>
              <div>
                <label class="field-label">称谓 / 状态</label>
                <input class="input input-sm" value="${esc(S.appPronouns)} · ${esc(S.appStatus)}" />
              </div>
            </div>
          </div>
        </section>
      </div>
    `
  }

  window.R_OVERVIEW = { renderOverview }
})()
