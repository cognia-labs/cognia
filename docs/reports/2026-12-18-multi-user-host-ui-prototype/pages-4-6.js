/* v3 Pages 04, 05, 06 — Full Real Settings Density + 6-Scenario Edge-Case Engine */

window.PAGE_RENDERERS = window.PAGE_RENDERERS || {}

/* ==========================================================================
   PAGE 04 · 设备访问授权、WAN 状态与资源授权账本 (/devices · 访问授权)
   ========================================================================== */
window.PAGE_RENDERERS[4] = {
  renderBefore(state) {
    const sub = state.p4Sub || "access"
    const dur = state.p4Dur || "never"
    const cap = state.p4Cap || "files.read"
    const promoteOpen = !!state.p4Promote

    if (sub === "granted") {
      return `
        <div class="fph">
          <div class="fph-row1">
            <div class="fph-left">
              <button class="btn btn-ghost btn-sm" data-act="p4-sub" data-val="access">${ICONS.arrowLeft} 返回设备</button>
              <div class="fph-icon">${ICONS.folder}</div>
              <div>
                <h1 class="fph-title">已授权工作区</h1>
                <p class="fph-desc">此设备被授权查看的主机工作区。只能查看与下载授权文件，不能运行主机级工具。</p>
              </div>
            </div>
            <div class="fph-right">
              <span class="badge badge-warning">受限设备</span>
              <button class="btn btn-outline btn-xs">${ICONS.refresh} 刷新</button>
            </div>
          </div>
        </div>
        <div class="split">
          <aside class="pane-left" style="width:270px;">
            <div class="pane-scroll">
              <div class="group-label">org-host-bj-01</div>
              <button class="list-row active">
                <div class="col-sm" style="flex:1;"><span class="text-xs font-medium">risk-engine</span><div class="row-wrap"><span class="badge badge-secondary">files.read</span><span class="badge badge-secondary">sessions.read</span></div></div>
              </button>
            </div>
          </aside>
          <div class="pane-main"><div class="pad">
            <div class="card col issue-target">
              ${pin("P4-2", "Host 失联可回退本地 Dexie 过期镜像，撤权不会即时断开")}
              <div class="row-between">
                <strong class="text-sm">risk-engine · 文件与历史对话（只读）</strong>
                <span class="badge badge-outline">有效期：直到撤销</span>
              </div>
              <div class="box-muted mono text-xs">rules/threshold.yaml · tests/threshold.spec.ts · 历史对话 12 条</div>
            </div>
          </div></div>
        </div>
      `
    }

    const bodyHtml = `
      <div class="sheet-chapters">
        <section class="sheet-chapter" style="padding-top:4px;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.key} 访问授权</span>
            <div class="row">
              <button class="btn btn-ghost btn-xs" data-act="p4-sub" data-val="granted">打开 /devices/granted-workspaces →</button>
              <span class="text-xs muted">已授权 2/5</span>
            </div>
          </div>

          <div class="alert alert-warning issue-target" style="align-items:center; justify-content:space-between;">
            ${pin("P4-3", "无多租户阻断：受限设备可一键升全权 Owner")}
            <div>
              <div class="alert-title">受限设备</div>
              <div class="text-xs">此设备仅能访问下方授予的工作区文件与历史对话，不持有主机级权限。</div>
            </div>
            <button class="btn btn-outline btn-xs" data-act="p4-toggle-promote">改为 Host 设备…</button>
          </div>

          ${
            promoteOpen
              ? `
            <div class="box col-sm" style="border-color:var(--warning-border); background:var(--warning-soft);">
              <strong class="text-xs">将「成员 A 的 iPhone 16」升级为 Host 设备？</strong>
              <span class="text-xs muted">升级后该设备将获得与本机同等的主机级控制权，原有工作区级授权限制将解除。</span>
              <div class="row"><button class="btn btn-primary btn-xs">确认改为 Host 设备</button><button class="btn btn-outline btn-xs" data-act="p4-toggle-promote">取消</button></div>
            </div>
          `
              : ""
          }

          <div class="grid-2 issue-target" style="padding:4px;">
            ${pin("P4-3", "终端共享宿主全部 SSH 密钥 · SFTP 无根限制")}
            <div class="box col-sm">
              <div class="row-between"><span class="row text-xs font-semibold">远程控制 <span class="badge badge-success">已授权</span></span><button class="switch on"></button></div>
              <div class="row-wrap"><span class="badge badge-outline mono">control.session</span><span class="badge badge-outline mono">gui.observe</span></div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><span class="row text-xs font-semibold">运行 Agent <span class="badge badge-muted">未授权</span></span><button class="switch"></button></div>
              <div class="row-wrap"><span class="badge badge-outline mono">agent.run</span><span class="badge badge-outline mono">agent.steer</span></div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><span class="row text-xs font-semibold">终端访问 <span class="badge badge-success">已授权</span></span><button class="switch on"></button></div>
              <div class="row-wrap"><span class="badge badge-outline mono">pty.open</span><span class="badge badge-outline mono">ssh.connect</span></div>
              <div class="text-2xs muted">该授权同时允许该设备打开本机保存的任意 SSH 主机，列表在所有获授权设备间共享。</div>
            </div>
            <div class="box col-sm">
              <div class="row-between"><span class="row text-xs font-semibold">SSH 文件传输 <span class="badge badge-muted">未授权</span></span><button class="switch"></button></div>
              <div class="row-wrap"><span class="badge badge-outline mono">sftp.read</span><span class="badge badge-outline mono">sftp.write</span></div>
              <div class="text-2xs muted">该授权没有目录范围限制，SFTP 路径为宿主机绝对路径。</div>
            </div>
          </div>
        </section>

        <!-- Authentic WanSection (components/devices/sections/wan-section.tsx) -->
        <section class="sheet-chapter" style="padding:10px 0;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.radio} 广域网连接（WanSection）</span>
            <span class="badge badge-warning">休眠（30 天无活动已释 WSS）</span>
          </div>
          <div class="row-between text-xs">
            <span class="muted">最后活动：32 天前 · 闲置超 30 天自动释放常驻信令连接，点击唤醒仅在本次会话临时生效。</span>
            <button class="btn btn-outline btn-xs">立即唤醒 WAN</button>
          </div>
        </section>

        <section class="sheet-chapter issue-target" style="padding:10px 0;">
          ${pin("P4-1", "仅本人设备文件，缺跨成员谁可看/谁可控账本")}
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.folder} 工作区级授权</span>
            <button class="btn btn-ghost btn-xs">${ICONS.refresh} 刷新</button>
          </div>
          <div class="grid-4 issue-target" style="align-items:end; padding:6px;">
            ${pin("P4-2", "默认「直到撤销」永久授权 · 无实时撤权流")}
            <div class="field"><label>工作区</label><select class="select select-sm"><option>risk-engine</option><option>acme-core</option></select></div>
            <div class="field"><label>能力</label><select class="select select-sm" data-bind="p4Cap"><option value="files.read" ${cap === "files.read" ? "selected" : ""}>读取文件</option><option value="files.write" ${cap === "files.write" ? "selected" : ""}>读写文件</option><option value="sessions.read" ${cap === "sessions.read" ? "selected" : ""}>查看历史对话</option></select></div>
            <div class="field"><label>有效期</label><select class="select select-sm" data-bind="p4Dur"><option value="never" ${dur === "never" ? "selected" : ""}>直到撤销</option><option value="1d">24 小时</option><option value="7d">7 天</option></select></div>
            <button class="btn btn-primary btn-sm">+ 授予</button>
          </div>
        </section>
      </div>
    `
    return window.renderDevicesShell({
      activeDevice: "iphone-alice",
      activeSection: "access",
      isAfter: false,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const tab = state.p4AfterTab || "outgoing" // "outgoing" | "incoming" | "device"
    const sc = state.scenario || "normal"
    const issueOpen = !!state.p4IssueOpen
    const revokedRow = !!state.p4RevokedAssist
    const incomingAccepted = !!state.p4IncomingAccepted

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["受限设备升级", "允许本人将配对设备升级为个人 Host 全权设备"],
              ["SSH / SFTP 授权", "可授权个人本机 ~/.ssh 与本机文件传输"],
              ["授权对象", "仅面向本人配对的多台设备"],
              ["默认有效期", "可按个人需要保留较长有效期"],
            ],
            [
              ["受限设备升级", "前后端硬禁用（org_restricted_promotion_forbidden）"],
              ["SSH / SFTP 授权", "禁用宿主机共享 SSH 密钥池与无根 SFTP"],
              ["授权对象", "跨成员短期资源授权账本（授出 + 接收待确认 + 不可转授）"],
              ["有效期与撤权", "取消永久选项（15m/1h/24h）+ standing 实时流秒级断流"],
            ]
          )
        : `
      <div class="sheet-chapters">
        <section class="sheet-chapter" style="padding-top:4px;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.key} 授权账本与设备边界 <span class="after-chip">standing 变更流在线 · rev #482</span></span>
            <div class="row">
              <button class="btn ${tab === "outgoing" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p4-after-tab" data-val="outgoing">我授出的 (2)</button>
              <button class="btn ${tab === "incoming" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p4-after-tab" data-val="incoming">他人授给我 (1 待确认)</button>
              <button class="btn ${tab === "device" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p4-after-tab" data-val="device">本人设备边界 &amp; WAN</button>
              <button class="btn btn-outline btn-xs" data-act="p4-toggle-issue" ${sc === "unconfigured" || sc === "offline-revoked" ? "disabled" : ""}>+ 签发短期授权</button>
            </div>
          </div>

          ${
            sc === "unconfigured"
              ? `
            <div class="alert alert-info"><div><div class="alert-title">P4 按需共享与协助尚未放行（p4_sharing_disabled）</div><div class="text-xs">当前仅保留本人设备只读边界；跨成员安全投影、屏幕观看与协助输入须待 W7/W8 全量验收通过后分开关灰度启用。</div></div></div>
          `
              : sc === "offline-revoked"
                ? `
            <div class="alert alert-destructive"><div><div class="alert-title">collab 失联 / standing 断号 — 拒绝新授权与本地过期缓存回退</div><div class="text-xs">离线期间不签发新授权、不读取本地 Dexie 过期工作区镜像；既有协助通道已在 30s 到期自动断流。</div></div></div>
          `
                : ""
          }

          ${
            issueOpen
              ? `
            <div class="card col" style="border-color:var(--success-border); margin-bottom:8px;">
              <div class="row-between"><strong class="text-xs">签发跨成员短期资源授权（仅所有者可发 · 收件人确认后生效 · 不可转授）</strong><button class="btn btn-ghost btn-xs" data-act="p4-toggle-issue">✕</button></div>
              <div class="grid-4">
                <div class="field"><label>资源与代际</label><select class="select select-sm"><option>风控回归运行 (run_89 · gen #3)</option><option>独立协助 Guest (assist_31c)</option></select></div>
                <div class="field"><label>接收人（同组织）</label><select class="select select-sm"><option>成员 B · MacBook Air</option><option>组织管理员 M（求助排查）</option></select></div>
                <div class="field"><label>最小动作集</label><select class="select select-sm"><option>安全事件投影查看</option><option>单窗口观看（禁输入/传输）</option></select></div>
                <div class="field"><label>有界有效期（禁永久）</label><select class="select select-sm"><option>15 分钟（协助上限）</option><option>1 小时</option><option>24 小时</option></select></div>
              </div>
              <div class="row">
                <input class="input input-sm" value="联调风控阈值边界用例（写入脱敏审计摘要）" />
                <button class="btn btn-primary btn-sm" data-act="p4-toggle-issue">本人设备确认并签发</button>
              </div>
            </div>
          `
              : ""
          }

          ${
            tab === "incoming"
              ? `
            <p class="sheet-desc">§3.1 规定：所有私人授权必须由收件人显式确认后方可使用，不可转授他人，受组织策略与设备范围共同封顶。</p>
            <div class="box row-between" style="border-color:var(--info-border); background:var(--info-soft);">
              <div>
                <div class="row text-xs font-medium">成员 B 向你发起协助邀请：支付表单校验复现（assist_88d · gen #1） <span class="badge ${incomingAccepted ? "badge-success" : "badge-info"}">${incomingAccepted ? "已确认生效 · 余 14m" : "待你确认"}</span></div>
                <div class="text-2xs muted">范围：仅单窗口观看（服务端编码前裁剪）· 禁输入 · 禁传输 · 有效期 15 分钟 · 不可转授</div>
              </div>
              <div class="row">
                ${
                  incomingAccepted
                    ? `<button class="btn btn-outline btn-xs" data-nav-page="7">进入受控查看器 →</button><button class="btn btn-ghost btn-xs" data-act="p4-toggle-incoming">主动退出</button>`
                    : `<button class="btn btn-primary btn-xs" data-act="p4-toggle-incoming">确认接受</button><button class="btn btn-outline btn-xs">拒绝</button>`
                }
              </div>
            </div>
          `
              : tab === "device"
                ? `
            <p class="sheet-desc">保留 ADR-0245 个人受限设备与 WAN 7 态显式反馈；组织多租户档双向封堵高危提权与宿主共享密钥。</p>
            <div class="grid-2">
              <div class="box row-between"><div><strong class="text-xs">改为 Host 设备（提权为全权 Owner）</strong><div class="text-2xs muted mono">org_restricted_promotion_forbidden</div></div><span class="badge badge-destructive">组织已禁用</span></div>
              <div class="box row-between"><div><strong class="text-xs">宿主共享 SSH 密钥池 / 无根 SFTP</strong><div class="text-2xs muted mono">org_shared_ssh_keyring_forbidden</div></div><span class="badge badge-destructive">组织已禁用</span></div>
              <div class="box row-between"><div><strong class="text-xs">WAN 信令状态（成员 A 的 iPhone 16）</strong><div class="text-2xs muted">自动连接 · 最后活动 2m 前（闲置 30 天自动休眠）</div></div><span class="badge badge-success">automatic</span></div>
              <div class="box row-between"><div><strong class="text-xs">工作区只读授权（risk-engine）</strong><div class="text-2xs muted">已移除「直到撤销」· 失联禁读 Dexie 过期镜像</div></div><span class="badge badge-secondary mono">余 52m</span></div>
            </div>
          `
                : `
            <p class="sheet-desc">一屏掌握「谁可看、谁可控、何时到期」；到期、撤权或改参立即升版本并断开全部 WS / RFB 通道。</p>
            <div class="box" style="padding:0; overflow:hidden;">
              <table class="data-table">
                <thead><tr><th>资源 / 代际</th><th>接收人 &amp; 设备</th><th>最小权限集</th><th>用途</th><th>剩余有效期</th><th>操作</th></tr></thead>
                <tbody>
                  <tr>
                    <td><strong>风控回归运行</strong><div class="mono text-2xs muted">run_89 · gen #3</div></td>
                    <td>成员 B<div class="text-2xs muted">MacBook Air · 已确认</div></td>
                    <td><span class="badge badge-info">安全投影查看</span> <span class="badge badge-muted">禁介入/代批</span></td>
                    <td class="text-xs">复核规则阈值回测</td>
                    <td><span class="badge badge-outline mono">${ICONS.clock} 11m 42s</span></td>
                    <td><button class="btn btn-outline btn-xs">撤销</button></td>
                  </tr>
                  <tr style="${revokedRow ? "opacity:0.5;" : ""}">
                    <td><strong>独立协助 Guest</strong><div class="mono text-2xs muted">assist_31c · gen #1</div></td>
                    <td>成员 B<div class="text-2xs muted">剥离私人登录态</div></td>
                    <td><span class="badge badge-info">单窗观看</span> <span class="badge badge-warning">协助输入</span> <span class="badge badge-muted">传输全关</span></td>
                    <td class="text-xs">复现支付表单校验</td>
                    <td>${revokedRow ? `<span class="badge badge-destructive">已撤销 · 通道已断</span>` : `<span class="badge badge-destructive mono">${ICONS.clock} 06m 15s</span>`}</td>
                    <td><button class="btn ${revokedRow ? "btn-ghost" : "btn-destructive"} btn-xs" data-act="p4-toggle-revoke">${revokedRow ? "恢复演示" : "立即断流撤销"}</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
          `
          }
        </section>
      </div>
    `
    return window.renderDevicesShell({
      activeDevice: "org-host-bj",
      activeSection: "grants",
      isAfter: true,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "我授出 + 他人授给我（收件人确认）+ 本人设备边界",
        unconfigured: "P4 共享与协助未放行 · 签发按钮已显式禁用",
        "quota-pressure": "单桌面并发观众已达上限 (1/1)，拒绝新增协助流",
        "offline-revoked": "standing 断号期间禁止签发新授权与读取本地 Dexie 过期缓存",
        "recovery-edge": "历史已撤销授权保留脱敏审计摘要；重入成员旧票永久作废",
        "mode-compare": "个人受限设备升级 vs 组织多租户跨成员授权账本对照",
      },
    })
  },
}

/* ==========================================================================
   PAGE 05 · 组织模型、四维配额与计算管控 (/devices · 组织模型)
   ========================================================================== */
window.PAGE_RENDERERS[5] = {
  renderBefore(state) {
    const resumeMode = state.p5Resume || "retry"
    const capMode = state.p5CapMode || "unlimited"

    const bodyHtml = `
      <div class="sheet-chapters">
        <section class="sheet-chapter" style="padding:8px 0;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.building} 组织模型</span>
            <span class="text-xs muted">2 个密钥 · org-host-bj-01</span>
          </div>

          <div class="box col-sm issue-target" style="padding:9px 11px;">
            ${pin("P5-1", "密钥、重启策略与配额混绑同一权限 · 普通成员报错被拦")}
            <div class="row-between"><strong class="text-xs">模型密钥</strong><span class="text-2xs muted">密钥只发送到 org-host-bj-01，之后任何地方都无法再读出。</span></div>
            <div class="grid-2">
              <div class="box row-between" style="padding:6px 9px;"><div><span class="text-xs font-medium">Anthropic</span> <span class="mono text-2xs muted">sk-ant-***9a1f</span><div class="text-2xs muted">2 天前由管理员设置</div></div><button class="btn btn-ghost btn-xs">${ICONS.trash} 移除</button></div>
              <div class="box row-between" style="padding:6px 9px;"><div><span class="text-xs font-medium">OpenAI</span> <span class="mono text-2xs muted">sk-proj-***44c2</span><div class="text-2xs muted">5 天前通过主机命令行设置</div></div><button class="btn btn-ghost btn-xs">${ICONS.trash} 移除</button></div>
            </div>
            <div class="grid-3" style="align-items:center;">
              <select class="select select-sm"><option>选择提供方</option><option>Anthropic</option><option>OpenAI</option></select>
              <input class="input input-sm" type="password" value="sk-ant-demo" />
              <button class="btn btn-primary btn-xs">保存到 org-host-bj-01</button>
            </div>
          </div>

          <div class="box col-sm issue-target" style="padding:9px 11px;">
            ${pin("P5-2", "允许管理员开启 resumeAfterRestart 重跑副作用")}
            <div class="row-between">
              <strong class="text-xs">成员可运行的 Agent</strong>
              <div class="row text-xs"><label class="row"><input type="checkbox" checked /> Claude Code</label><label class="row"><input type="checkbox" checked /> Codex CLI</label><label class="row muted"><input type="checkbox" disabled /> OpenCode</label></div>
            </div>
            <div class="grid-3" style="align-items:end;">
              <div class="field"><label>默认 Agent</label><select class="select select-sm"><option>Claude Code</option><option>Codex CLI</option></select></div>
              <div class="field"><label>轮次运行中主机重启时</label><select class="select select-sm" data-bind="p5Resume"><option value="default" ${resumeMode === "default" ? "selected" : ""}>使用主机的设置（重新运行）</option><option value="retry" ${resumeMode === "retry" ? "selected" : ""}>重新运行被中断的轮次</option><option value="end" ${resumeMode === "end" ? "selected" : ""}>结束被中断的轮次</option></select></div>
              <button class="btn btn-primary btn-xs">保存 Agent</button>
            </div>
          </div>

          <div class="box col-sm issue-target" style="padding:9px 11px;">
            ${pin("P5-3", "仅单 Host Token · 可设不限量 · 缺四维配额与暂停/回收 (P5-4)")}
            <div class="row-between">
              <strong class="text-xs">每月用量（2026-12 UTC）</strong>
              <div class="row">
                <span class="text-2xs muted">默认上限</span>
                <select class="select select-sm" style="width:94px;" data-bind="p5CapMode"><option value="limit" ${capMode === "limit" ? "selected" : ""}>限定 token</option><option value="unlimited" ${capMode === "unlimited" ? "selected" : ""}>不限量</option></select>
                <button class="btn btn-secondary btn-xs">保存</button>
              </div>
            </div>
            ${[
              [
                "成员 A",
                "默认上限",
                "已用 4,820,000 / 5,000,000 · 在途 120,000",
                96,
                "warn",
                false,
              ],
              ["成员 B", "单独上限", "已用 5,000,000 / 5,000,000", 100, "danger", true],
              ["成员 C", "默认上限", "已用 1,120,000 / 不限量", 22, "ok", false],
            ]
              .map(
                ([name, src, sub, pct, cls, reached]) => `
              <div class="row-between" style="padding:4px 0; border-top:1px solid var(--border); gap:12px;">
                <span class="row text-xs font-medium" style="min-width:170px;">${name} <span class="badge badge-outline">${src}</span> ${reached ? `<span class="badge badge-destructive">已达上限</span>` : ""}</span>
                <div style="flex:1;"><div class="progress"><div class="progress-fill ${cls}" style="width:${pct}%"></div></div></div>
                <span class="mono text-2xs muted" style="min-width:185px; text-align:right;">${sub}</span>
                <button class="btn btn-ghost btn-xs">修改上限</button>
              </div>
            `
              )
              .join("")}
          </div>
        </section>
      </div>
    `
    return window.renderDevicesShell({
      activeDevice: "org-host-bj",
      activeSection: "org-models",
      isAfter: false,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const role = state.role
    const sc = state.scenario || "normal"
    const sat = !!state.p5Saturated || sc === "quota-pressure"
    const reclaimOpen = !!state.p5Reclaim
    const isOps = role === "platform-ops"
    const isAdmin = role === "org-admin"

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["模型密钥管理", "本机或个人 Host 直接填入个人 API Key"],
              ["预算上限", "不强制组织硬顶，由个人账户自行承担"],
              ["中断重跑", "可开启个人偏好的重启恢复策略"],
              ["用量账本", "单机本地统计，无需跨 Host 预留"],
            ],
            [
              ["模型密钥管理", "平台运维专管 + 受限路由票据代理 + 外发强制 PII 门禁"],
              ["预算与配额", "collab 跨 Host 四维统一预留（计算/存储+inode/流量桌面/多币种成本）"],
              ["中断重跑", "服务端锁死 resumeAfterRestart=off，杜绝副作用重放"],
              ["调低与对账", "调低配额仅阻断新增；旧月未决留在原账期；重入不重置额度"],
            ]
          )
        : `
      <div class="sheet-chapters">
        <section class="sheet-chapter" style="padding:4px 0;">
          <div class="sheet-head">
            <span class="sheet-title">${ICONS.building} 四维配额账本与计算管控 <span class="after-chip">角色：${window.roleLabel(role)}</span></span>
            <div class="row">
              <button class="btn btn-outline btn-xs" data-act="p5-toggle-sat">${sat ? "恢复常规负载" : "⚡ 模拟 A 后台满载"}</button>
            </div>
          </div>

          <!-- Physical Pool + Interactive Reserve Bar (§5.1) -->
          <div class="box col-sm" style="padding:9px 12px;">
            <div class="row-between">
              <span class="text-xs font-semibold">物理池水位与交互保护（<code>used + reserved + r ≤ limit − protected</code>）</span>
              <span class="badge ${sat ? "badge-success" : "badge-info"}">${sat ? "A 后台触顶排队 · B 交互车道仍绿色畅通 (p95 1.1s)" : "系统 4000m + 交互 4000m + 后台 8000m"}</span>
            </div>
            <div class="stacked-bar">
              <div class="seg" style="width:25%; background:#64748b;"></div>
              <div class="seg" style="width:25%; background:#16a34a;"></div>
              <div class="seg" style="width:${sat ? "50" : "24"}%; background:${sat ? "#d97706" : "#2563eb"};"></div>
            </div>
            <div class="row-between text-2xs muted">
              <span>● 系统保留 4000m/8G · ● 交互保护 4000m/8G · ● 后台占用 ${sat ? "8000m/8000m (满载)" : "3800m/8000m"}</span>
              <span class="mono">硬预算上限：$1,200 USD + ¥8,000 CNY/月（禁不限量）</span>
            </div>
          </div>

          <!-- 4-Dimension Hard Quota Matrix (§5.1) -->
          <div class="grid-4" style="margin-top:8px;">
            <div class="box col-sm" style="padding:8px 10px;">
              <strong class="text-2xs">① 计算维度 (cgroup v2)</strong>
              <div class="mono text-xs">CPU 2000m · 4 GiB · 512 PID</div>
              <div class="text-2xs muted">每人并发任务 ≤2 · Brain ≤1</div>
            </div>
            <div class="box col-sm" style="padding:8px 10px;">
              <strong class="text-2xs">② 存储维度 (写时硬限)</strong>
              <div class="mono text-xs">持久卷 5 GiB · inode 100k</div>
              <div class="text-2xs muted">含写层/scratch/缓存/日志/快照</div>
            </div>
            <div class="box col-sm" style="padding:8px 10px;">
              <strong class="text-2xs">③ 流量与桌面维度</strong>
              <div class="mono text-xs">专属桌面 ≤1 · 传输 ≤256M</div>
              <div class="text-2xs muted">禁 GPU/USB 裸设备 · 监护独立带宽</div>
            </div>
            <div class="box col-sm" style="padding:8px 10px;">
              <strong class="text-2xs">④ 成本与账期对账</strong>
              <div class="mono text-xs">Token 5M · 桌面 $50/月</div>
              <div class="text-2xs muted">跨月未决留原账期 · 重入不重置</div>
            </div>
          </div>

          ${
            sc === "recovery-edge"
              ? `
            <div class="alert alert-info" style="margin-top:8px;">
              <div><div class="alert-title">崩溃恢复与跨账期对账中（§5.1 / §5.2）</div><div class="text-xs">2026-11 旧月有 1 笔未决云桌面清理尾款（$0.14）留在原账期核销；1 笔崩溃前保守预扣 Token 正按 <code>attemptId=att_49f2</code> 幂等对账一次，零重复扣费。</div></div>
            </div>
          `
              : ""
          }

          ${
            isOps
              ? `
            <div class="card col" style="margin-top:8px;">
              <div class="row-between"><strong class="text-xs">平台运维专控：模型密钥、外发 PII 门禁与中断策略</strong><span class="badge badge-info">platform_ops_required</span></div>
              <div class="grid-3 text-xs">
                <div class="box-muted"><strong>Anthropic / OpenAI 密钥</strong><div class="text-2xs muted">受限路由票据代理 · 成员/管理员零明文</div></div>
                <div class="box-muted"><strong>外发 PII / 密钥门禁</strong><div class="text-2xs" style="color:var(--success-ink);">✓ hasNoLeakingPii 强制开启</div></div>
                <div class="box-muted"><strong>重启中断策略（F10）</strong><div class="text-2xs" style="color:var(--success-ink);">🔒 锁死标记中断（禁重跑）</div></div>
              </div>
            </div>
          `
              : isAdmin
                ? `
            <div class="box" style="padding:0; overflow:hidden; margin-top:8px;">
              <table class="data-table">
                <thead><tr><th>随机资源引用</th><th>成员 / 服务主体</th><th>四维实时占用（跨 Host 汇总）</th><th>状态</th><th>管理员动作（最小投影）</th></tr></thead>
                <tbody>
                  <tr>
                    <td class="mono text-xs">res_91f0a2c8</td>
                    <td><strong>成员 A</strong><div class="text-2xs muted">独立私人分区</div></td>
                    <td class="mono text-2xs">CPU 2000m · 盘 1.8/5G(14%) · Token 4.82M · 桌面 $12.40</td>
                    <td><span class="badge badge-success">运行中</span></td>
                    <td><div class="row"><button class="btn btn-outline btn-xs">调额(仅阻新增)</button><button class="btn btn-outline btn-xs">暂停</button><button class="btn btn-destructive-outline btn-xs" data-act="p5-toggle-reclaim">回收</button></div></td>
                  </tr>
                  <tr>
                    <td class="mono text-xs">res_7d20e4a1</td>
                    <td><strong>成员 B</strong><div class="text-2xs muted">交互车道优先保障</div></td>
                    <td class="mono text-2xs">桌面 1/1 · 任务 1/2 · Token 5.00M (触顶) · $24.10</td>
                    <td><span class="badge badge-warning">Token 触顶</span></td>
                    <td><div class="row"><button class="btn btn-outline btn-xs">调额（预算内）</button><button class="btn btn-outline btn-xs">暂停</button></div></td>
                  </tr>
                  <tr>
                    <td class="mono text-xs">svc_alert_bot</td>
                    <td><strong>飞书告警机器人</strong><div class="text-2xs muted">服务主体 · 责任人 成员 C</div></td>
                    <td class="mono text-2xs">预算 $1.20 / $20.00 · 0 活跃</td>
                    <td><span class="badge badge-warning">责任人离组暂停</span></td>
                    <td><button class="btn btn-outline btn-xs" data-nav-page="12">指派责任人并复批</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
            ${
              reclaimOpen
                ? `
              <div class="alert alert-destructive" style="flex-direction:column; gap:6px; margin-top:8px;">
                <div class="row-between"><strong>确认回收计算 res_91f0a2c8（成员 A）？</strong><button class="btn btn-ghost btn-xs" data-act="p5-toggle-reclaim">✕</button></div>
                <div class="text-xs" style="color:var(--foreground);">① 常规回收向本人发送 5 分钟保存窗口通知；② 加密持久卷完好归本人所有，管理员不可连入/下载/转交；③ 供应商确认销毁并核销账单前继续保留在途费用占额；④ 调低配额只阻断新增，不静默强杀。</div>
                <div class="row"><button class="btn btn-destructive btn-xs">通知本人并回收计算</button><button class="btn btn-outline btn-xs">紧急冻结（仅暂停）</button><button class="btn btn-ghost btn-xs" data-act="p5-toggle-reclaim">取消</button></div>
              </div>
            `
                : ""
            }
          `
                : `
            <div class="grid-3" style="margin-top:8px;">
              <div class="card col-sm"><span class="text-2xs muted">跨 Host 模型 Token（本月）</span><strong class="mono text-sm">4,820,000 / 5,000,000</strong><div class="progress"><div class="progress-fill warn" style="width:96%"></div></div><span class="text-2xs muted">已含双机在途预留 120k · 重入不重置</span></div>
              <div class="card col-sm"><span class="text-2xs muted">个人加密卷 &amp; inode（写时硬限）</span><strong class="mono text-sm">${sat ? "4.96 / 5.00 GiB" : "1.80 / 5.00 GiB"}</strong><div class="progress"><div class="progress-fill ${sat ? "danger" : "ok"}" style="width:${sat ? "99" : "36"}%"></div></div><span class="text-2xs muted">${sat ? "只读保护生效 · 仍可流式导出" : "inode 14% · 独立持久盘"}</span></div>
              <div class="card col-sm"><span class="text-2xs muted">云桌面费用与并发</span><strong class="mono text-sm">$12.40 / $50.00 · 1/1 台</strong><div class="progress"><div class="progress-fill ok" style="width:25%"></div></div><span class="text-2xs muted">USD / CNY 分币种独立预留核销</span></div>
            </div>
          `
          }
        </section>
      </div>
    `
    return window.renderDevicesShell({
      activeDevice: "org-host-bj",
      activeSection: "org-models",
      isAfter: true,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "跨 Host 四维配额 + 物理池交互保护 + 角色分流",
        unconfigured: "未设置组织硬预算上限前拒绝开放组织自助执行（禁默认不限量）",
        "quota-pressure": "A 后台满载排队，B 交互车道绿色保护；写满磁盘保留只读与流式导出",
        "offline-revoked": "collab 失联时拒绝新预留，既有本机票据仅收紧不可扩权",
        "recovery-edge": "旧月未决预留保留原账期 + 崩溃保守扣额按 attemptId 一次对账",
        "mode-compare": "个人单机模型密钥 vs 组织跨 Host 四维配额与 PII 门禁对照",
      },
    })
  },
}

/* ==========================================================================
   PAGE 06 · 托管云电脑（含 18 项完整配置）与本地 Docker CUA (/devices · 沙箱)
   ========================================================================== */
window.PAGE_RENDERERS[6] = {
  renderBefore(state) {
    const sub = state.p6Sub || "managed"
    const cfgOpen = !!state.p6ConfigOpen

    if (sub === "mobile") {
      return `
        <div class="fph"><div class="fph-row1">
          <div class="fph-left"><div class="fph-icon">${ICONS.smartphone}</div><div><h1 class="fph-title">Computer Use（/me/computer-use）</h1><p class="fph-desc">移动端入口仅封装本地沙箱，缺组织专属云桌面状态。</p></div></div>
          <div class="fph-right"><button class="btn btn-outline btn-xs" data-act="p6-sub" data-val="managed">返回桌面端沙箱</button></div>
        </div></div>
        <div class="pane-main"><div class="pad"><div class="card col issue-target" style="max-width:460px;">
          ${pin("P6-3", "移动端入口仅显示本机占位，看不到组织专属桌面分配、计费与清理")}
          <strong class="text-sm">沙箱连接</strong>
          <div class="box-muted text-xs muted">此设备无法运行本地 Docker 沙箱容器。</div>
        </div></div></div>
      `
    }

    const bodyHtml =
      sub === "docker"
        ? `
      <div class="sheet-chapters"><section class="sheet-chapter" style="padding-top:4px;">
        <div class="sheet-head">
          <span class="sheet-title">${ICONS.box} 沙箱连接（本地 Docker CUA）</span>
          <div class="row">
            <button class="btn btn-ghost btn-xs" data-act="p6-sub" data-val="managed">托管云桌面</button>
            <button class="btn btn-secondary btn-xs" data-act="p6-sub" data-val="docker">本地 Docker CUA</button>
            <button class="btn btn-ghost btn-xs" data-act="p6-sub" data-val="mobile">移动端 /me/computer-use</button>
          </div>
        </div>
        <p class="sheet-desc">让 computer-use 动作在隔离的 cua Docker 桌面里运行，而不是本机。需要宿主机安装 Docker。</p>
        <div class="card col issue-target">
          ${pin("P6-1", "F12: CPU/内存/网络默认全空不限制且无 PID/磁盘/时长上限")}
          <strong class="text-xs">添加连接</strong>
          <div class="grid-3">
            <div class="field"><label>名称</label><input class="input input-sm" value="my-cua-desktop" /></div>
            <div class="field"><label>Docker 镜像</label><input class="input input-sm mono" value="cognia/cua-desktop:latest" /></div>
            <div class="field"><label>主机</label><input class="input input-sm mono" value="127.0.0.1" /></div>
          </div>
          <div class="box-muted col-sm">
            <strong class="text-xs">容器策略</strong>
            <div class="grid-3">
              <div class="field"><label>网络模式</label><input class="input input-sm" placeholder="none" /><span class="text-2xs muted">留空则使用 Docker 默认。</span></div>
              <div class="field"><label>CPU 上限</label><input class="input input-sm" placeholder="1.5" /><span class="text-2xs muted">留空表示不限制。</span></div>
              <div class="field"><label>内存上限（MiB）</label><input class="input input-sm" placeholder="2048" /><span class="text-2xs muted">留空表示不限制。</span></div>
            </div>
            <div class="grid-2">
              <div class="field"><label>要挂载的宿主目录</label><input class="input input-sm mono" placeholder="/Users/member/work" /></div>
              <div class="field"><label>机器内的路径</label><input class="input input-sm mono" value="/workspace" /></div>
            </div>
          </div>
          <div class="row" style="justify-content:flex-end;"><button class="btn btn-outline btn-xs">取消</button><button class="btn btn-primary btn-xs">保存</button></div>
        </div>
      </section></div>
    `
        : `
      <div class="sheet-chapters"><section class="sheet-chapter" style="padding-top:4px;">
        <div class="sheet-head">
          <span class="sheet-title">${ICONS.box} 沙箱连接（托管云桌面）</span>
          <div class="row">
            <button class="btn btn-secondary btn-xs" data-act="p6-sub" data-val="managed">托管云桌面</button>
            <button class="btn btn-ghost btn-xs" data-act="p6-sub" data-val="docker">本地 Docker CUA</button>
            <button class="btn btn-ghost btn-xs" data-act="p6-sub" data-val="mobile">移动端</button>
          </div>
        </div>

        <div class="card col issue-target">
          ${pin("P6-2", "S02: 平台 18 项配置/API密钥/模板删除/资格验证与成员界面混为一页")}
          <div class="row-between">
            <div><strong class="text-sm">托管云桌面</strong><div class="text-2xs muted">桌面发布版本：recipe 8，协议 1 · sha256:7d1e…</div></div>
            <div class="row">
              <button class="btn btn-outline btn-xs">${ICONS.refresh} 刷新</button>
              <button class="btn btn-primary btn-xs" data-act="p6-toggle-cfg">${cfgOpen ? "收起 18 项配置表单" : "展开 18 项配置表单 (ConfigForm)"}</button>
            </div>
          </div>

          ${
            cfgOpen
              ? `
            <!-- Exact 18-field ManagedDesktopConfigForm (components/settings/automation/managed-desktop-config-form.tsx) -->
            <div class="box-muted col-sm">
              <strong class="text-xs">ManagedDesktopConfigForm（真实 18 项配置字段 · 成员与运维混在同一表单）</strong>
              <div class="form-grid-4">
                <div class="field"><label>配置 ID</label><input class="input input-sm mono" value="e2b-prod-default" /></div>
                <div class="field"><label>CPU / 内存 (MiB)</label><input class="input input-sm mono" value="2 / 4096" /></div>
                <div class="field"><label>最大并发 (≤2)</label><input class="input input-sm mono" value="2" /></div>
                <div class="field"><label>硬期限 / 空闲 (s)</label><input class="input input-sm mono" value="3600 / 600" /></div>
                <div class="field"><label>套餐最长寿命 (s)</label><input class="input input-sm mono" value="86400" /></div>
                <div class="field"><label>套餐来源 / 命名空间</label><input class="input input-sm mono" value="e2b-pro / acme" /></div>
                <div class="field"><label>套餐/价格确认窗 (≤30d)</label><input class="input input-sm mono" value="30d / 30d" /></div>
                <div class="field"><label>小时单价 / 币种</label><input class="input input-sm mono" value="0.36 USD" /></div>
              </div>
              <div class="row-wrap text-xs">
                <span>最低隔离档：<code>vm</code></span>
                <label class="row"><input type="checkbox" checked /> manualGui</label>
                <label class="row"><input type="checkbox" checked /> agentControl</label>
                <label class="row"><input type="checkbox" /> acceptance</label>
              </div>
            </div>
          `
              : `
            <div class="grid-2">
              <div class="box col-sm issue-target">
                ${pin("P6-4", "Monitor 断连静默隐藏 · 清理重试失败内部吞错")}
                <div class="row-between"><strong class="text-xs">计费与清理</strong><span class="badge badge-warning">1 台桌面可能仍在计费</span></div>
                <div class="text-xs">剩余计算费用最多 <strong>$0.42</strong></div>
                <div class="box-muted row-between text-2xs"><span>待清理验收证据 · 尝试次数：3</span><button class="btn btn-outline btn-xs">重试清理</button></div>
              </div>
              <div class="box col-sm">
                <strong class="text-xs">模板（直接向成员暴露删除）</strong>
                <div class="box-muted row-between text-xs"><span class="mono">e2b-prod · tpl_e2b_v8 <span class="badge badge-success">就绪</span></span><button class="btn btn-destructive-outline btn-xs">删除模板</button></div>
              </div>
            </div>
            <div class="grid-2">
              <div class="box col-sm issue-target">
                ${pin("P6-3", "缺暂停/冻结/隔离/费用待确认 · 仅估计算费且不跨 Host")}
                <div class="row-between"><strong class="text-xs">e2b-prod-default <span class="badge badge-success">已验证</span></strong><button class="btn btn-ghost btn-xs" data-act="p6-toggle-cfg">编辑配置</button></div>
                <div class="row-wrap"><input class="input input-sm" style="width:54px;" value="60" /><span class="text-xs">分钟</span><button class="btn btn-outline btn-xs">刷新费用估算</button><button class="btn btn-primary btn-xs">创建临时桌面</button></div>
                <div class="text-2xs muted">单价 $0.36/h · 仅桌面计算估算（不是总账单上限）· 不跨 Host 共享</div>
                <div class="box-muted row-between text-xs"><span>桌面 <strong>desk_91a</strong> · 运行中</span><div class="row"><button class="btn btn-outline btn-xs" data-nav-page="7">打开桌面</button><button class="btn btn-destructive btn-xs">销毁</button></div></div>
              </div>
              <div class="box col-sm issue-target">
                ${pin("P6-4", "自动验收委托未与人工交付拆分 · 借成员身份启动平台验证")}
                <strong class="text-xs">验证（6 项凭据）与 GUI 验收</strong>
                <div class="row-wrap"><span class="badge badge-success">生命周期 ✓</span><span class="badge badge-success">控制 ✓</span><span class="badge badge-success">授权 ✓</span><span class="badge badge-success">隔离 ✓</span><span class="badge badge-success">交接 ✓</span><span class="badge badge-success">恢复 ✓</span></div>
                <div class="row"><select class="select select-sm"><option>del_01 · 修订 4 · a81f4c2</option></select><button class="btn btn-primary btn-xs">开始验收</button></div>
              </div>
            </div>
          `
          }
        </div>
      </section></div>
    `
    return window.renderDevicesShell({
      activeDevice: sub === "docker" ? "mac-local" : "org-host-bj",
      activeSection: "sandbox",
      isAfter: false,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const tab = state.p6AfterTab || "org-desktop" // "org-desktop" | "local-cua" | "platform-ops"
    const sc = state.scenario || "normal"
    const tamper = !!state.p6Tamper || sc === "recovery-edge"
    const retryErr = !!state.p6RetryErr || sc === "recovery-edge"
    const diskMode = state.p6DiskMode || "encrypted"

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["个人本地 Docker CUA", "仅本机 client.local 可用；6 项非零硬限 + A12 八属性防篡改"],
              ["自带个人远程桌面", "保留 ADR-0234 个人目标绑定，不进入组织池"],
              ["计费归属", "个人本机资源或个人自带账号"],
              ["模板/配置编辑", "本机 owner 直接编辑配置"],
            ],
            [
              [
                "组织专属云桌面",
                "8 态闭环（报价同意→跨机预留→实体验证→活跃→冻结→回收→待核销→结清）",
              ],
              ["每成员隔离", "独立 Guest/OS 身份/加密持久卷/浏览器 Profile/剪贴板域"],
              ["全口径总费用上限", "计算 + 最小计费 + 加密卷 + 传输 + 清理尾款，分币种预留"],
              ["平台配置/模板", "严格锁定 platform_ops_required（成员仅见已批准安全目录）"],
            ]
          )
        : `
      <div class="sheet-chapters"><section class="sheet-chapter" style="padding-top:4px;">
        <div class="sheet-head">
          <span class="sheet-title">${ICONS.box} 云电脑与沙箱桌面 <span class="after-chip">三类彻底分离</span></span>
          <div class="row">
            <button class="btn ${tab === "org-desktop" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p6-after-tab" data-val="org-desktop">我的组织专属云桌面</button>
            <button class="btn ${tab === "local-cua" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p6-after-tab" data-val="local-cua">个人本地 Docker CUA</button>
            <button class="btn ${tab === "platform-ops" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p6-after-tab" data-val="platform-ops">平台运维（18 项配置/模板）</button>
          </div>
        </div>

        ${
          tab === "local-cua"
            ? `
          <div class="row-between"><span class="text-xs muted">个人本机专用；全部 20 条 <code>cua_sandbox_*</code> 锁定 <code>client.local</code>，组织远端完全不可达。</span><button class="btn btn-outline btn-xs" data-act="p6-toggle-tamper">${tamper ? "恢复一致状态" : "⚡ 模拟容器被篡改 UID 0"}</button></div>
          <div class="grid-2" style="margin-top:8px;">
            <div class="card col-sm">
              <strong class="text-xs">新建硬限默认值（6 项全量非零必填 · 禁静默回退无限制）</strong>
              <div class="grid-3">
                <div class="field"><label>CPU 硬限</label><input class="input input-sm mono" value="2.0" /></div>
                <div class="field"><label>内存 MiB</label><input class="input input-sm mono" value="2048" /></div>
                <div class="field"><label>PIDs 硬限</label><input class="input input-sm mono" value="512" /></div>
                <div class="field"><label>磁盘上限</label><input class="input input-sm mono" value="10 GiB" /></div>
                <div class="field"><label>最长时长</label><input class="input input-sm mono" value="60 分钟" /></div>
                <div class="field"><label>出网策略</label><input class="input input-sm" value="none (默认断网)" /></div>
              </div>
            </div>
            <div class="card col-sm" style="${tamper ? "border-color:var(--destructive-border); background:var(--destructive-soft);" : ""}">
              <div class="row-between"><strong class="text-xs">复用 / 接管前全量属性核验（A12）</strong><span class="badge ${tamper ? "badge-destructive" : "badge-success"}">${tamper ? "检出篡改 → 自动隔离拒接" : "8/8 属性一致 ✓"}</span></div>
              <div class="fact-row"><span class="fk mono">imageDigest / cmd</span><span class="fv mono" style="color:var(--success-ink);">sha256:9c2b… ✓</span></div>
              <div class="fact-row"><span class="fk mono">user / cap-drop</span><span class="fv mono" style="color:${tamper ? "var(--destructive)" : "var(--success-ink)"};">${tamper ? "实际 UID 0 (期望 10001) ×" : "UID 10001 · ALL ✓"}</span></div>
              <div class="fact-row"><span class="fk mono">rootfs / port / net</span><span class="fv mono" style="color:var(--success-ink);">ro · 127.0.0.1 · none ✓</span></div>
              <div class="fact-row"><span class="fk mono">owner / accountEpoch</span><span class="fv mono" style="color:var(--success-ink);">usr_alice · ep #7 ✓</span></div>
            </div>
          </div>
        `
            : tab === "platform-ops"
              ? `
          <div class="card col">
            <div class="row-between"><strong class="text-xs">平台运维专控：供应商账号、18 项规格上限与资格证明</strong><span class="badge badge-info">platform_ops_required</span></div>
            <div class="form-grid-4">
              <div class="field"><label>供应商账号引用</label><input class="input input-sm mono" value="e2b-acme-prod-01" /></div>
              <div class="field"><label>CPU / 内存 (MiB)</label><input class="input input-sm mono" value="2 / 4096" /></div>
              <div class="field"><label>Host 总上限 / 每人</label><input class="input input-sm mono" value="≤2 台 / 每人 ≤1" /></div>
              <div class="field"><label>寿命 / 空闲 (s)</label><input class="input input-sm mono" value="3600 / 600" /></div>
              <div class="field"><label>最低隔离档</label><input class="input input-sm mono" value="vm (Firecracker)" /></div>
              <div class="field"><label>套餐/价格确认窗</label><input class="input input-sm mono" value="≤30 天 · 剩 18d" /></div>
              <div class="field"><label>冻结/持久盘/真实账单</label><input class="input input-sm" value="3/3 契约已实测 ✓" /></div>
              <div class="field"><label>资格探测预算</label><input class="input input-sm" value="独立平台预算 (禁借成员)" /></div>
            </div>
            <div class="row-between text-2xs muted">
              <span>已批准只读模板：<code>ubuntu-dev-v8@sha256:9c2b…</code>（成员仅可见安全目录，不可删模板或换供应商密钥；换密钥保留旧账号仅清理权限至核销完成）</span>
              <span class="badge badge-warning">自动验收委托：默认关</span>
            </div>
          </div>
        `
              : `
          <!-- 8-State Lifecycle Bar (§7.2) -->
          <div class="box-muted row-wrap text-2xs" style="gap:5px; margin-bottom:8px;">
            <span class="badge badge-success">① 报价同意</span><span>→</span>
            <span class="badge badge-success">② 跨机预留</span><span>→</span>
            <span class="badge badge-success">③ 实体验证</span><span>→</span>
            <span class="badge ${sc === "recovery-edge" ? "badge-warning" : "badge-info"}">${sc === "recovery-edge" ? "⑥ 回收清理中" : "④ 活跃运行"}</span><span>→</span>
            <span class="badge badge-outline">⑤ 冻结暂停</span><span>→</span>
            <span class="badge badge-outline">⑥ 回收清理</span><span>→</span>
            <span class="badge ${sc === "recovery-edge" ? "badge-destructive" : "badge-outline"}">⑦ 费用待确认</span><span>→</span>
            <span class="badge badge-outline">⑧ 核销/保留持久卷</span>
          </div>

          ${
            sc === "unconfigured"
              ? `
            <div class="alert alert-info"><div><div class="alert-title">P3 组织专属云桌面尚未开放（provider_freeze_unverified）</div><div class="text-xs">当前供应商尚未通过「冻结即停执行 / 独立加密持久卷 / 真实账单核销」三项契约验收；成员自助创建入口保持关闭。</div></div></div>
          `
              : sc === "offline-revoked"
                ? `
            <div class="alert alert-destructive"><div><div class="alert-title">Host 连接中断 · 桌面 alloc_9f2a 可能仍在计费（绝不静默隐藏 Monitor）</div><div class="text-xs">已立即释放本地控制权并断开帧通道；供应商端原生 60m 硬截止与节点监护将继续兜底关停并核销账单。</div></div></div>
          `
                : ""
          }

          <div class="grid-2" style="margin-top:6px;">
            <div class="card col-sm">
              <div class="row-between"><strong class="text-sm">alloc_9f2a · ubuntu-dev-v8（独立 Guest）</strong><span class="badge ${sc === "quota-pressure" ? "badge-warning" : "badge-success"}">${sc === "quota-pressure" ? "每人上限 1/1 · 本 Host 2/2" : "活跃 · 剩余 42m"}</span></div>
              <div class="text-2xs muted">独占归属：Acme / 成员 A / gen #3 · 独立 OS 身份 / 加密持久卷 / 浏览器 Profile / 剪贴板域</div>
              <div class="box-muted col-sm text-xs">
                <div class="row-between"><span>全口径总费用预留上限（5m 报价锁）</span><strong class="mono">$0.68 USD</strong></div>
                <div class="text-2xs muted">计算 $0.36 + 最小计费 $0.06 + 加密卷 $0.14 + 传输 $0.04 + 清理尾款 $0.08</div>
              </div>
              <div class="row-wrap">
                <button class="btn btn-primary btn-xs" data-nav-page="7">打开专属桌面</button>
                <button class="btn btn-outline btn-xs">断开（计费继续）</button>
                <button class="btn btn-outline btn-xs">冻结暂停（停执行）</button>
                <button class="btn btn-destructive-outline btn-xs">保存并回收销毁</button>
              </div>
            </div>

            <div class="card col-sm">
              <div class="row-between"><strong class="text-xs">新建领取与持久化策略（报价确认）</strong><span class="badge badge-outline">报价余 04:12</span></div>
              <div class="grid-2">
                <div class="field"><label>已批准安全模板</label><select class="select select-sm"><option>ubuntu-dev-v8 · 2c/4G · Off</option></select></div>
                <div class="field"><label>持久盘策略（禁静默切换）</label><select class="select select-sm" data-bind="p6DiskMode"><option value="encrypted" ${diskMode === "encrypted" ? "selected" : ""}>挂载本人加密持久卷</option><option value="ephemeral" ${diskMode === "ephemeral" ? "selected" : ""}>临时桌面（销毁不留数据）</option></select></div>
              </div>
              <label class="row text-2xs"><input type="checkbox" checked /> 我已知悉全口径上限 $0.68、60m 硬截止及「断开/暂停不承诺停费」说明。</label>
              <div class="box-muted row-between text-2xs">
                <span>待清理队列（仅本 Host）：1 项</span>
                <button class="btn btn-outline btn-xs" data-act="p6-toggle-retry-err">${retryErr ? "清除报错演示" : "重试清理"}</button>
              </div>
              ${retryErr ? `<div class="alert alert-destructive" style="padding:6px 9px; font-size:11px;"><div><strong>清理与核销待确认</strong>：错误账号返回 404 不视为销毁凭证（<code>provider_receipt_required</code>）；在途占额保持锁定，绝不静默吞错或误退款。</div></div>` : ""}
            </div>
          </div>
        `
        }
      </section></div>
    `
    return window.renderDevicesShell({
      activeDevice: tab === "local-cua" ? "mac-local" : "org-host-bj",
      activeSection: "sandbox",
      isAfter: true,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "8 态闭环 + 全口径报价 + A12 防篡改 + 平台 18 项配置隔离",
        unconfigured: "P3 未放行 · 缺供应商冻结/持久盘/真实账单证明，拒绝入池",
        "quota-pressure": "成员上限 1/1 且本 Host 达到 2/2 跨配置并发硬顶，拒绝第 3 台创建",
        "offline-revoked": "Host 断连强制保留「可能仍在计费」警示（修复 Monitor 静默隐藏缺陷）",
        "recovery-edge": "清理重试显式透出错误码，拒把错误账号 404 当销毁凭证；A12 拦截 UID 0 篡改",
        "mode-compare": "个人本地 Docker CUA vs 组织专属云电脑全链路边界对照",
      },
    })
  },
}
