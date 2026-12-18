/* v3 Pages 10, 11, 12 — Real Missing Cognia Settings Surfaces (Sandbox / Collab & Data / Connectors & Scheduler) */

window.PAGE_RENDERERS = window.PAGE_RENDERERS || {}

/* ==========================================================================
   PAGE 10 · 设置 → 沙箱执行策略、层级、快照与远端沙箱提供方池
   (/settings?section=sandbox · remote-sandboxes)
   ========================================================================== */
window.PAGE_RENDERERS[10] = {
  renderBefore(state) {
    const sub = state.p10Sub || "sandbox" // "sandbox" | "remote"
    const net = state.p10Net || "on"

    const bodyHtml =
      sub === "remote"
        ? `
      <div class="card col issue-target">
        ${pin("P10-2", "F14: 桌面端可编辑远端沙箱池且含 bundle_unpinned / 重启才生效滞后 · 远程 VM 误充个人执行证明")}
        <div class="row-between">
          <div><strong class="text-sm">远端沙箱提供方（RemoteSandboxesSection）</strong><div class="text-2xs muted">配置 E2B 或 Kubernetes 远端沙箱池及允许的镜像仓库白名单。保存后需重启生效。</div></div>
          <div class="row"><button class="btn btn-outline btn-xs">${ICONS.refresh} 刷新池状态</button><button class="btn btn-primary btn-xs">+ 添加提供方</button></div>
        </div>
        <div class="alert alert-warning" style="padding:7px 10px;">
          <div><div class="alert-title">当前构建未锁定 Agent Bundle 摘要（bundle_unpinned） · 保存的变更需重启应用生效</div><div class="text-xs">提供方可继续编辑，但未固定 sha256 digest 的构建无法可靠验证远端执行基线。</div></div>
        </div>
        <div class="grid-2">
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">e2b-prod（默认）</strong><span class="badge badge-success">可达 · 1/8 活跃</span></div>
            <div class="text-2xs muted mono">type: e2b · region: us-east · timeout: 3600s</div>
            <div class="row"><button class="btn btn-outline btn-xs">编辑</button><button class="btn btn-ghost btn-xs" style="color:var(--destructive);">移除</button></div>
          </div>
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">k8s-bj-pool</strong><span class="badge badge-warning">未配置默认拒绝 NetworkPolicy</span></div>
            <div class="text-2xs muted mono">type: kubernetes · ns: cognia-prod · 2/16 活跃</div>
            <div class="row"><button class="btn btn-outline btn-xs">编辑</button><button class="btn btn-ghost btn-xs" style="color:var(--destructive);">移除</button></div>
          </div>
        </div>
        <div class="box-muted col-sm">
          <strong class="text-xs">镜像仓库白名单（RemoteSandboxRegistryAllowlist）</strong>
          <div class="mono text-2xs">ghcr.io/cognia-labs/* · docker.io/library/*（未强制要求 @sha256 摘要）</div>
        </div>
      </div>

      <div class="card col issue-target">
        ${pin("P10-3", "快照与预览链接未绑定成员私人分区代际与短时可撤销网关")}
        <div class="row-between"><strong class="text-sm">沙箱快照与预览链接（SandboxManagementPanels）</strong><span class="badge badge-secondary">Desktop / SharedPreviews</span></div>
        <div class="grid-2 text-xs">
          <div class="box row-between"><span><strong>snap_risk_03</strong> <span class="muted">· 182 MiB</span></span><button class="btn btn-outline btn-xs">恢复</button></div>
          <div class="box row-between"><span><strong>https://preview-3000.bj01…</strong> <span class="badge badge-warning">长效链接</span></span><button class="btn btn-outline btn-xs">复制</button></div>
        </div>
      </div>
    `
        : `
      <div class="card col issue-target">
        ${pin("P10-1", "F09/F14: 缺组织不可突破下限；Windows 无文件系统强制仅灰字提示；允许放宽网络为 on")}
        <div class="row-between">
          <div class="row"><strong class="text-sm">沙箱健康状态（SandboxSection）</strong><span class="badge badge-success">可用 (ok)</span></div>
          <div class="row"><button class="btn btn-outline btn-xs">${ICONS.refresh} 重新检测</button><button class="btn btn-outline btn-xs">${ICONS.shieldCheck} 运行健康探针</button></div>
        </div>
        <div class="fact-grid">
          <div class="fact-row"><span class="fk">沙箱后端</span><span class="fv mono">docker-runc / macos-seatbelt</span></div>
          <div class="fact-row"><span class="fk">版本</span><span class="fv mono">v1.1.14</span></div>
          <div class="fact-row"><span class="fk">默认层级（SandboxTierCard）</span><span class="fv">OS 沙箱（microvm：adapterMissing）</span></div>
          <div class="fact-row"><span class="fk">工作区约束</span><span class="fv">WorkspaceConfinement · 可在角色页覆盖</span></div>
        </div>
      </div>

      <div class="card col issue-target">
        ${pin("P10-1", "本地 SandboxPolicyCard 允许成员自行选网络=on 或新增宿主机可写路径")}
        <strong class="text-sm">资源与网络上限（SandboxPolicyCard）</strong>
        <div class="grid-3">
          <div class="field">
            <label>网络上限（NetworkCeiling）</label>
            <select class="select select-sm" data-bind="p10Net">
              <option value="off" ${net === "off" ? "selected" : ""}>off（完全断网）</option>
              <option value="allowlist" ${net === "allowlist" ? "selected" : ""}>allowlist（域名白名单）</option>
              <option value="on" ${net === "on" ? "selected" : ""}>on（放行全部出网）</option>
            </select>
          </div>
          <div class="field"><label>CPU 上限 (millis)</label><input class="input input-sm mono" value="4000" /></div>
          <div class="field"><label>内存上限 (MiB)</label><input class="input input-sm mono" value="8192" /></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>额外可写根目录（已拦截 /etc, /usr, AppData）</label><input class="input input-sm mono" value="/Users/member/shared-cache" /></div>
          <div class="field"><label>出网白名单域名（allowlist）</label><input class="input input-sm mono" value="registry.npmjs.org, pypi.org" /></div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "remote" ? "remote-sandboxes" : "sandbox",
      headerTitle:
        sub === "remote" ? "远端沙箱提供方（Remote Sandboxes）" : "沙箱策略与层级（Sandbox）",
      headerDesc:
        sub === "remote"
          ? "管理 E2B / Kubernetes 远端沙箱池、镜像白名单与快照预览。"
          : "配置本地/远端沙箱健康探针、默认隔离层、网络与资源上限。",
      headerRight: `
        <button class="btn ${sub === "sandbox" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p10-sub" data-val="sandbox">沙箱策略与探针</button>
        <button class="btn ${sub === "remote" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p10-sub" data-val="remote">远端提供方 &amp; 快照</button>
      `,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const sub = state.p10AfterSub || "sandbox"
    const sc = state.scenario || "normal"

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["策略来源", "本地 AppSettings.sandboxPolicy 自主配置"],
              ["网络出网", "个人可按需选择 off / allowlist / on"],
              ["远端提供方", "桌面端可编辑个人 E2B / K8s 配置（重启生效）"],
              ["快照与预览", "仅本人本机访问"],
            ],
            [
              ["策略来源", "组织下发不可突破安全下限（只能收紧，不能放宽或由角色覆盖放宽）"],
              [
                "网络与用户",
                "私人任务强制 Off + UID 10001 + 只读根 + 禁 hostProcess；出网模板须逐项实测 DNS/重定向",
              ],
              [
                "远端提供方",
                "平台运维只读声明 + 强制 @sha256 digest 锁定；远程 VM 不替代本地 runsc 个人证明",
              ],
              ["快照与预览", "绑定 ownerId + dataGeneration + 短时可撤销受众网关，默认仅本人可见"],
            ]
          )
        : sub === "remote"
          ? `
      <div class="card col">
        <div class="row-between"><strong class="text-sm">组织远端沙箱池与镜像摘要锁定（平台只读下发）</strong><span class="after-chip">Digest 强锁定 · 禁未签名镜像</span></div>
        <div class="grid-2">
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">bj01-runsc-local（个人执行池）</strong><span class="badge ${sc === "recovery-edge" ? "badge-destructive" : "badge-success"}">${sc === "recovery-edge" ? "runsc 漂移已停" : "已验证 · 3/8"}</span></div>
            <div class="text-2xs muted mono">runtime: runsc · UID 10001 · Off · 固定私人挂载</div>
          </div>
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">k8s-exec-ns（项目执行池）</strong><span class="badge badge-info">cognia-exec 独立 NS · 2/16</span></div>
            <div class="text-2xs muted mono">RuntimeClass: gvisor · 默认拒绝 NetPol · 禁读控制 Secret</div>
          </div>
        </div>
        <div class="box-muted text-xs">
          <strong>镜像白名单强制规则</strong>：仅放行平台签名且带 <code>@sha256:...</code> 摘要的构建；<code>bundle_unpinned</code> 构建一律拒绝参与组织池；且远程 VM 池可用绝不推导「本地个人目录可挂载」。
        </div>
      </div>

      <div class="card col">
        <div class="row-between"><strong class="text-sm">沙箱快照与预览链接受众隔离（§6）</strong><span class="after-chip">短时可撤销网关</span></div>
        <div class="grid-2 text-xs">
          <div class="box row-between"><div><strong>snap_risk_03</strong><div class="text-2xs muted mono">owner: usr_alice · gen #3 · 仅本人</div></div><span class="badge badge-success">私人隔离</span></div>
          <div class="box row-between"><div><strong>受控预览网关 · prev_9a2f</strong><div class="text-2xs muted mono">受众: 仅本人 · 余 14m · 撤权即断</div></div><button class="btn btn-outline btn-xs">撤销链接</button></div>
        </div>
      </div>
    `
          : `
      ${
        sc === "unconfigured"
          ? `
        <div class="alert alert-warning"><div><div class="alert-title">沙箱运行探针未通过或文件系统未强制隔离（sandbox_probe_required）</div><div class="text-xs">Windows 缺少文件系统强隔离或本地 <code>runsc</code> 未就绪时，严格硬阻断全部组织沙箱执行，绝不回退到 <code>local-process</code> 或弱化隔离。</div></div></div>
      `
          : ""
      }
      <div class="card col">
        <div class="row-between"><strong class="text-sm">组织不可突破安全下限 vs 成员本地收紧（§4.2 / F09）</strong><span class="after-chip">只能收紧 · 不可放宽</span></div>
        <div class="grid-4">
          <div class="box-muted"><div class="text-2xs muted">执行用户 / 能力</div><strong class="mono text-xs">UID 10001 · cap=∅</strong><div class="text-2xs muted">no-new-privileges + seccomp</div></div>
          <div class="box-muted"><div class="text-2xs muted">根文件系统</div><strong class="mono text-xs">只读根 + 定额 scratch</strong><div class="text-2xs muted">禁新增宿主机任意可写根</div></div>
          <div class="box-muted"><div class="text-2xs muted">私人任务出网</div><strong class="mono text-xs">强制 Off（含通用 DNS）</strong><div class="text-2xs muted">模型走受限路由票据代理</div></div>
          <div class="box-muted"><div class="text-2xs muted">宿主机进程回退</div><strong class="mono text-xs" style="color:var(--destructive);">永久禁止</strong><div class="text-2xs muted">角色页不可覆盖放宽</div></div>
        </div>
        <div class="grid-3">
          <div class="field"><label>我的个人收紧 · CPU 上限 (≤组织 2000m)</label><input class="input input-sm mono" value="1500" /></div>
          <div class="field"><label>我的个人收紧 · 内存上限 (≤组织 4096M)</label><input class="input input-sm mono" value="2048" /></div>
          <div class="field"><label>项目允许出网模板（平台另验 DNS/重定向）</label><input class="input input-sm" value="acme-npm-offline-mirror (已验)" disabled /></div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "remote" ? "remote-sandboxes" : "sandbox",
      headerTitle: "沙箱策略下限、远端池与预览隔离",
      headerBadges: `<span class="after-chip">F09 + F14 · 只能收紧</span>`,
      headerDesc:
        "组织多租户由 Host/collab 锁定不可突破隔离下限，杜绝客户端本地放宽网络、可写根或回退宿主机进程。",
      headerRight: `
        <button class="btn ${sub === "sandbox" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p10-after-sub" data-val="sandbox">安全下限与探针</button>
        <button class="btn ${sub === "remote" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p10-after-sub" data-val="remote">远端池与快照预览</button>
      `,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "组织下限锁定 UID 10001 / 只读根 / Off 出网 / Digest 镜像",
        unconfigured: "探针未过或 Windows 无文件系统强隔离 → 硬阻断组织执行入口",
        "quota-pressure": "成员本地仅可收紧 CPU/RAM 低于组织上限；快照计入成员持久存储配额",
        "offline-revoked": "撤权瞬间所有私人预览链接网关失效，拒绝凭旧 URL 下载",
        "recovery-edge": "本地 runsc 探针漂移立即关停个人池，拒绝悄悄降级到远程 VM 或 runc",
        "mode-compare": "个人本地 SandboxPolicy 自由配置 vs 组织多租户不可突破下限对照",
      },
    })
  },
}

/* ==========================================================================
   PAGE 11 · 设置 → 协作平面、工作区根、凭据盘点与分区加密备份
   (/settings?section=companion · data)
   ========================================================================== */
window.PAGE_RENDERERS[11] = {
  renderBefore(state) {
    const sub = state.p11Sub || "companion" // "companion" | "data"

    const bodyHtml =
      sub === "data"
        ? `
      <div class="card col issue-target">
        ${pin("P11-3", "凭据盘点混列 device-shared / remote-host · 备份恢复缺撤权/tombstone 重放与成员独立信封密钥")}
        <div class="row-between"><strong class="text-sm">凭据盘点（CredentialInventoryCard）</strong><button class="btn btn-ghost btn-xs">${ICONS.refresh} 刷新</button></div>
        <table class="data-table">
          <thead><tr><th>持有方 (Holder)</th><th>作用域 (Scope)</th><th>条目</th><th>状态</th></tr></thead>
          <tbody>
            <tr><td>本地密钥环 (local-keyring)</td><td>当前账户</td><td>OpenAI / Claude 个人密钥</td><td><span class="badge badge-success">已配置</span></td></tr>
            <tr><td>远程主机 org-host-bj-01</td><td>remote-host</td><td>Anthropic 组织密钥 · Git Token</td><td><span class="badge badge-success">已配置</span></td></tr>
            <tr><td>设备共享密码库 (device-password-vault)</td><td>device-shared</td><td>浏览器密码库 (14 项)</td><td><span class="badge badge-warning">跨账户风险</span></td></tr>
          </tbody>
        </table>
      </div>

      <div class="card col issue-target">
        ${pin("P11-3", "热备份与恢复未单列保留期到期时间，恢复旧备份可令已删数据/旧向量复活")}
        <div class="row-between"><strong class="text-sm">备份、恢复与分享脱敏扫描（DesktopHotBackupCard）</strong><span class="badge badge-outline">上次备份：昨天 03:00</span></div>
        <div class="row-wrap">
          <button class="btn btn-outline btn-xs">立即创建热备份</button>
          <button class="btn btn-outline btn-xs">从备份恢复…</button>
          <button class="btn btn-outline btn-xs">运行分享前脱敏扫描</button>
          <button class="btn btn-outline btn-xs">WebDAV / GitHub / Google Drive 同步</button>
        </div>
      </div>
    `
        : `
      <div class="card col issue-target">
        ${pin("P11-2", "CollaborationCard 缺 standing 变更流心跳、prev 断号状态与单组织 Host 凭据检查")}
        <div class="row-between"><strong class="text-sm">协作平面（CollaborationCard）</strong><span class="badge badge-success">已连接</span></div>
        <div class="grid-2" style="align-items:end;">
          <div class="field"><label>协作服务端地址（baseUrl）</label><input class="input input-sm mono" value="https://collab.acme.internal" /></div>
          <div class="row"><button class="btn btn-primary btn-sm">保存</button><button class="btn btn-outline btn-sm">拉取并测试连接</button></div>
        </div>
        <div class="box-muted row-between">
          <div><div class="text-xs font-medium">启用共享对话（shared-chat）</div><div class="text-2xs muted">服务端 /health 已检测到 shared-chat；本机可独立开关。</div></div>
          <button class="switch on"></button>
        </div>
      </div>

      <div class="card col issue-target">
        ${pin("P11-1", "F04/F08: 仅展示 COGNIA_WORKSPACES_DIR 单树，直接暴露宿主机绝对路径且未区分私人卷与共享根")}
        <div class="row-between"><strong class="text-sm">主机允许浏览的工作区目录（WorkspaceRootsCard · 只读）</strong><button class="btn btn-ghost btn-xs">${ICONS.refresh}</button></div>
        <div class="box col-sm">
          <div class="mono text-xs">/var/lib/cognia/workspaces</div>
          <div class="text-2xs muted">来源：headless-workspaces-dir（COGNIA_WORKSPACES_DIR）· 含全部成员 persons/&lt;id&gt; 与共享项目</div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "data" ? "data" : "companion",
      headerTitle:
        sub === "data"
          ? "凭据盘点与备份恢复（Data & Credentials）"
          : "协作平面与工作区根（Companion）",
      headerDesc:
        sub === "data"
          ? "查看凭据存放位置与状态，管理本地/云端热备份与存储清理。"
          : "配置协作服务端地址、共享对话开关与主机只读工作区目录。",
      headerRight: `
        <button class="btn ${sub === "companion" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p11-sub" data-val="companion">协作平面 &amp; 工作区根</button>
        <button class="btn ${sub === "data" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p11-sub" data-val="data">凭据盘点 &amp; 备份</button>
      `,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const sub = state.p11AfterSub || "companion"
    const sc = state.scenario || "normal"

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["工作区目录", "单人本机直接展示真实本地文件夹路径"],
              ["本地密码/凭据", "本机 keyring / 浏览器密码库归唯一账户"],
              ["热备份恢复", "个人单库整包备份与直接恢复"],
            ],
            [
              [
                "四类物理卷分根",
                "私人卷 / 组织共享卷 / 系统卷 / 临时卷物理分离，客户端仅见不透明句柄",
              ],
              [
                "协作平面与凭据",
                "单组织单 Host 密钥（禁通配 *）+ standing rev/prev 连续流 + 分区独立信封密钥",
              ],
              [
                "备份与恢复防护",
                "备份密钥与管理员分权；恢复前强制重放最新撤权与删除 tombstone，杜绝旧数据复活",
              ],
            ]
          )
        : sub === "data"
          ? `
      <div class="card col">
        <div class="row-between"><strong class="text-sm">分区隔离凭据盘点（零明文 · 按所有权严格分界）</strong><span class="after-chip">信封密钥分权</span></div>
        <table class="data-table">
          <thead><tr><th>持有方 &amp; 信任域</th><th>受众与作用域</th><th>密钥隔离方式</th><th>状态</th></tr></thead>
          <tbody>
            <tr><td><strong>个人分区信封密钥</strong></td><td>成员 A · pb_alice_ep7_gen3</td><td>仅本人可信 broker 按用途解封</td><td><span class="badge badge-success">独立加密 ✓</span></td></tr>
            <tr><td><strong>Host 协作服务凭据</strong></td><td>单组织 Acme · 单 Host bj-01</td><td>密钥证明 + 动词白名单（禁通配 *）</td><td><span class="badge badge-success">短期轮换 ✓</span></td></tr>
            <tr><td><strong>本地设备缓存域</strong></td><td>账户+Host+成员+代际 四元组</td><td>切账号串行清空 Dexie / sqlite-vec</td><td><span class="badge badge-info">accountEpoch #7</span></td></tr>
          </tbody>
        </table>
      </div>

      <div class="card col">
        <div class="row-between"><strong class="text-sm">分区加密备份、恢复前撤权重放与 Q2 到期追踪（§6）</strong><span class="badge badge-info">管理员无备份读权</span></div>
        <div class="grid-2">
          <div class="box col-sm">
            <strong class="text-xs">恢复前强制重放门禁（防已删数据复活）</strong>
            <div class="text-2xs muted">① 恢复到隔离区核验 owner 与代际；② 自动重放最新撤权记录与删除 tombstone；③ 轮转分区密钥、票据与代际，验证失效副本不可读。</div>
          </div>
          <div class="box col-sm" style="${sc === "recovery-edge" ? "border-color:var(--warning-border); background:var(--warning-soft);" : ""}">
            <strong class="text-xs">保留期内历史备份到期清单（Q2）</strong>
            <div class="text-2xs muted">前成员 C 备份 <code>bk_20261210</code>：标记为<strong>「未完全清除 · 将于 2027-01-17 到期销毁」</strong>；到期前禁止任何管理员或重入主体解封读取。</div>
          </div>
        </div>
      </div>
    `
          : `
      <div class="card col">
        <div class="row-between"><strong class="text-sm">协作平面实时健康与撤权裁决流（§3.3 / §3.4）</strong><span class="badge ${sc === "offline-revoked" ? "badge-destructive" : "badge-success"}">${sc === "offline-revoked" ? "prev 断号 · 新增已冻结" : "standing 在线 · rev #482"}</span></div>
        <div class="fact-grid">
          <div class="fact-row"><span class="fk">协作服务端 / OIDC 绑定</span><span class="fv mono">collab.acme.internal · Acme (单组织)</span></div>
          <div class="fact-row"><span class="fk">Host 服务凭据范围</span><span class="fv" style="color:var(--success-ink);">单组织 + 单 Host 公钥（禁 * 通配）</span></div>
          <div class="fact-row"><span class="fk">运行授权续期时钟</span><span class="fv mono">${sc === "offline-revoked" ? "0s / 30s（已到期冻结）" : "26s / 30s · 每 10s 续签"}</span></div>
          <div class="fact-row"><span class="fk">共享对话与私人投影隔离</span><span class="fv" style="color:var(--success-ink);">✓ 独立受众 · 禁写入普通房间历史</span></div>
        </div>
      </div>

      <div class="card col">
        <div class="row-between"><strong class="text-sm">四类物理卷分根与不透明句柄（替代单树 WorkspaceRootsCard）</strong><span class="after-chip">F04 + F08 物理分根</span></div>
        <div class="grid-4">
          <div class="box col-sm"><strong class="text-xs">① 私人加密卷</strong><div class="mono text-2xs muted">vol_hnd_91c2…</div><span class="badge badge-success">仅本人 · 1.8/5G</span></div>
          <div class="box col-sm"><strong class="text-xs">② 组织共享卷</strong><div class="mono text-2xs muted">WORKSPACE_ROOTS_DIR</div><span class="badge badge-info">只读快照输入</span></div>
          <div class="box col-sm"><strong class="text-xs">③ 系统与镜像卷</strong><div class="mono text-2xs muted">只读基线层</div><span class="badge badge-secondary">不可写</span></div>
          <div class="box col-sm"><strong class="text-xs">④ 临时 Scratch 卷</strong><div class="mono text-2xs muted">运行结束即销毁</div><span class="badge badge-outline">计入字节+inode</span></div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "data" ? "data" : "companion",
      headerTitle: "协作平面、四类物理卷、凭据与分区备份",
      headerBadges: `<span class="after-chip">F04 + F08 + §6 全生命周期</span>`,
      headerDesc:
        "协作变更流实时可见，四类存储物理分根零裸路径暴露，分区独立信封密钥与恢复前撤权重放防止旧数据复活。",
      headerRight: `
        <button class="btn ${sub === "companion" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p11-after-sub" data-val="companion">协作流 &amp; 四类物理卷</button>
        <button class="btn ${sub === "data" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p11-after-sub" data-val="data">凭据盘点 &amp; 加密备份</button>
      `,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "standing rev #482 在线 · 四类物理卷句柄 · 独立信封密钥",
        unconfigured:
          "未配置独立 COGNIA_WORKSPACE_ROOTS_DIR 时返回 workspace_root_unconfigured 拒绝启动",
        "quota-pressure": "四个卷均按 bytes + inode 独立计量，临近低水位保留清理与导出缓冲",
        "offline-revoked": "standing 出现 prev 断号立即冻结新增并等待权威快照全量重同步",
        "recovery-edge": "离组人员历史备份显式标注到期清除时间；恢复旧备份强制重放 tombstone",
        "mode-compare": "个人本地目录与单库备份 vs 组织四类物理卷与分区加密备份对照",
      },
    })
  },
}

/* ==========================================================================
   PAGE 12 · 设置 → IM 连接器委派授权与定时任务服务主体
   (/settings?section=connections · scheduled-tasks)
   ========================================================================== */
window.PAGE_RENDERERS[12] = {
  renderBefore(state) {
    const sub = state.p12Sub || "connections" // "connections" | "scheduler"

    const bodyHtml =
      sub === "scheduler"
        ? `
      <div class="card col issue-target">
        ${pin("P12-2", "ScheduledTasksSection 未区分个人绑定作业与团队服务主体 · 离组不暂停 · 允许 Agent 自动建任务与跑脚本")}
        <div class="row-between">
          <div><strong class="text-sm">定时任务设置（ScheduledTasksSection · 8 项策略）</strong><div class="text-2xs muted">控制应用内调度循环、默认通知、系统原生调度与权限上限。</div></div>
          <span class="badge badge-success">调度循环运行中 · 5 个任务</span>
        </div>
        <div class="grid-3 text-xs">
          <div class="box row-between"><span><strong>Agent 自动创建任务</strong></span><button class="switch on"></button></div>
          <div class="box row-between"><span><strong>允许脚本类型任务</strong></span><button class="switch on"></button></div>
          <div class="box row-between"><span><strong>Webhook HMAC 签名</strong></span><span class="badge badge-outline">未配置密钥</span></div>
        </div>
        <div class="box-muted col-sm">
          <strong class="text-xs">需要人工确认的任务类型（Confirmation Required）</strong>
          <div class="row-wrap text-xs">
            <label class="row"><input type="checkbox" /> chat</label>
            <label class="row"><input type="checkbox" /> agent</label>
            <label class="row"><input type="checkbox" /> skill</label>
            <label class="row"><input type="checkbox" checked /> external-agent</label>
            <label class="row"><input type="checkbox" checked /> script</label>
            <label class="row"><input type="checkbox" /> backup</label>
            <label class="row"><input type="checkbox" /> plugin</label>
          </div>
        </div>
        <div class="grid-3 issue-target" style="padding:4px;">
          ${pin("P12-3", "多机各自武装定时任务 + 离线 IM/Desktop 通知可能携带私人原文")}
          <div class="field"><label>最大同时运行任务数</label><input class="input input-sm mono" value="5" /></div>
          <div class="field"><label>默认通知通道</label><input class="input input-sm" value="desktop, toast, im, webhook" /></div>
          <div class="field"><label>系统原生调度器</label><input class="input input-sm" value="launchd (本机独立武装)" /></div>
        </div>
      </div>
    `
        : `
      <div class="card col issue-target">
        ${pin("P12-1", "service 凭据通道缺独立服务主体、责任人、离组暂停与预算上限；易被误当作内部 service 身份")}
        <div class="row-between"><strong class="text-sm">飞书告警机器人 · 委派授权（AdapterDelegatedAuthorizations · ADR-0243）</strong><span class="badge badge-info">飞书连接器</span></div>
        <div class="box row-between">
          <div><div class="text-xs font-medium">按请求者本人凭据执行（delegated）</div><div class="text-2xs muted">关闭后所有轮次改用应用 service 凭据执行。</div></div>
          <button class="switch"></button>
        </div>
        <div class="col-sm">
          <span class="text-xs font-medium">已授权人员（2 人）</span>
          <div class="box row-between text-xs"><span>成员 A · 授权于 3 天前</span><button class="btn btn-ghost btn-xs" style="color:var(--destructive);">撤销</button></div>
          <div class="box row-between text-xs"><span>成员 C（已离组） · 授权于 14 天前</span><button class="btn btn-ghost btn-xs" style="color:var(--destructive);">撤销</button></div>
        </div>
      </div>

      <div class="card col issue-target">
        ${pin("P12-1", "S01: RunOperators 仅本地填逗号分隔 ID 即赋予运行介入与代批权，绕过组织能力边界")}
        <strong class="text-sm">运行操作员白名单（RunOperators）</strong>
        <div class="field"><label>允许介入/审批的平台用户 ID（逗号分隔）</label><input class="input input-sm mono" value="ou_alice_01, ou_bob_02, ou_external_d" /></div>
        <span class="text-2xs muted">已配置 3 名操作员 · 无明确发起人的审批卡片将回退给列表内任意人员批准。</span>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "scheduler" ? "scheduler" : "connections",
      headerTitle:
        sub === "scheduler"
          ? "定时任务与无人值守（Scheduled Tasks）"
          : "IM 连接器与运行操作员（Connections）",
      headerDesc:
        sub === "scheduler"
          ? "配置定时任务循环、系统原生调度器、通知通道与执行权限。"
          : "管理飞书/Slack/企微机器人的凭据通道、人员授权与操作员白名单。",
      headerRight: `
        <button class="btn ${sub === "connections" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p12-sub" data-val="connections">IM 连接器授权</button>
        <button class="btn ${sub === "scheduler" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p12-sub" data-val="scheduler">定时任务策略</button>
      `,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const sub = state.p12AfterSub || "service-principals" // "service-principals" | "scheduler"
    const sc = state.scenario || "normal"
    const reassigned = !!state.p12Reassigned

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["定时与机器人归属", "直接绑定个人本地账户与本机系统调度器"],
              ["操作员白名单", "仅本人设备或个人指定 ID"],
              ["离线通知", "本机桌面通知可显示完整摘要"],
            ],
            [
              [
                "个人 vs 团队分离",
                "个人作业绑定人（离组即停绝不自动转移）；团队机器人强制绑定独立服务主体",
              ],
              [
                "身份与权限上限",
                "服务主体显式记录 serviceId/requesterId/responsibleId；禁获内部 service JWT 或 Host 主凭据；子任务只可收窄 AgentCapabilityGrantV1",
              ],
              [
                "离组暂停与调度",
                "责任人离组立即暂停，须走服务主体专用移交复批流；collab 统一持有调度权威；离线推送默认脱敏不含私人内容",
              ],
            ]
          )
        : sub === "scheduler"
          ? `
      <div class="card col">
        <div class="row-between"><strong class="text-sm">无人值守与定时任务边界（collab 单一调度权威 · 脱敏推送）</strong><span class="after-chip">禁无人自动批高危</span></div>
        <div class="grid-2">
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">个人绑定定时作业（仅本人）</strong><span class="badge badge-success">离组自动停 · 禁转移</span></div>
            <div class="fact-row"><span class="fk">夜间账单对账（成员 A）</span><span class="fv mono">homeHost: bj-01 · 每日 02:00</span></div>
            <div class="fact-row"><span class="fk">高危操作无人值守天花板</span><span class="fv" style="color:var(--success-ink);">🔒 强制真人单次摘要审批</span></div>
          </div>
          <div class="box col-sm">
            <div class="row-between"><strong class="text-xs">调度权威与离线通知脱敏</strong><span class="badge badge-info">collab 统一武装</span></div>
            <div class="fact-row"><span class="fk">防多机重复触发</span><span class="fv">已停用浏览器 localStorage 与本机重复武装</span></div>
            <div class="fact-row"><span class="fk">IM / Desktop / Webhook 推送</span><span class="fv" style="color:var(--success-ink);">✓ 默认仅发事件 ID 与状态（零私人原文）</span></div>
          </div>
        </div>
      </div>
    `
          : `
      <div class="card col">
        <div class="row-between">
          <strong class="text-sm">团队服务主体注册表与责任人移交（§3.2 / §3.3）</strong>
          <span class="after-chip">三种服务身份严格分离</span>
        </div>
        <div class="box-muted text-2xs muted">
          <strong>硬边界</strong>：团队机器人绝不获得内部 service JWT，也绝不复用 Host 主凭据；调用链始终保留原始 <code>requesterId</code> + 当前 <code>actorId</code>，派生子任务只能收窄 <code>AgentCapabilityGrantV1</code> 与 <code>bot ceilings</code>，无法映射有效组织身份一律拒绝。
        </div>
        <div class="box col-sm" style="${!reassigned ? "border-color:var(--warning-border); background:var(--warning-soft);" : "border-color:var(--success-border); background:var(--success-soft);"}">
          <div class="row-between">
            <div class="row text-xs font-semibold">svc_alert_bot · 飞书告警汇总机器人 <span class="badge ${reassigned ? "badge-success" : "badge-warning"}">${reassigned ? "已移交复批 · 运行中" : "原责任人 成员 C 离组 → 已自动暂停"}</span></div>
            <button class="btn ${reassigned ? "btn-outline" : "btn-primary"} btn-xs" data-act="p12-toggle-reassign">${reassigned ? "重置演示" : "指派新责任人 (成员 A) 并复批"}</button>
          </div>
          <div class="fact-grid-3">
            <div class="fact-row"><span class="fk">当前责任人</span><span class="fv">${reassigned ? "成员 A（已复批）" : "成员 C（已离组）"}</span></div>
            <div class="fact-row"><span class="fk">绑定工作区 / 入口</span><span class="fv mono">acme-core · 飞书只读通知</span></div>
            <div class="fact-row"><span class="fk">月度预算上限</span><span class="fv mono">$4.20 / $20.00</span></div>
            <div class="fact-row"><span class="fk">工具与审批天花板</span><span class="fv">仅读项目快照 + 发通知（禁写/禁删）</span></div>
            <div class="fact-row"><span class="fk">原责任人私人数据</span><span class="fv" style="color:var(--success-ink);">✓ 绝不随服务主体迁移</span></div>
            <div class="fact-row"><span class="fk">操作员白名单</span><span class="fv">仅同组实名真人（已踢出访客 D）</span></div>
          </div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "scheduler" ? "scheduler" : "connections",
      headerTitle: "IM 连接器、定时任务与团队服务主体",
      headerBadges: `<span class="after-chip">§3.2 服务主体 + Bot 天花板</span>`,
      headerDesc:
        "个人无人值守与团队机器人严格分离；责任人离组即暂停，禁止冒充内部服务或绕过组织能力契约。",
      headerRight: `
        <button class="btn ${sub === "service-principals" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p12-after-sub" data-val="service-principals">团队服务主体 &amp; 移交</button>
        <button class="btn ${sub === "scheduler" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p12-after-sub" data-val="scheduler">定时权威 &amp; 脱敏推送</button>
      `,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "服务主体独立预算/责任人 + 离组暂停移交 + collab 唯一调度权威",
        unconfigured: "未指定有效责任人、预算上限与工具天花板前拒绝启用团队机器人",
        "quota-pressure": "服务主体预算独立于个人配额；触顶自动限流并向责任人告警，不借用个人额度",
        "offline-revoked": "委派人员撤权或离组后下一条 IM 请求立即拒绝（standing 实时复核）",
        "recovery-edge":
          "责任人 成员 C 离组触发 svc_alert_bot 自动暂停；重新指派并复批绝不迁移旧私人数据",
        "mode-compare": "个人本地 Bot/定时任务 vs 组织服务主体与无人值守边界对照",
      },
    })
  },
}
