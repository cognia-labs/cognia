/* ==========================================================================
   Views: Related Pages (Security, Data/Credentials, Connectivity/Devices,
          External Services), Shell Entry Points (RailAccountMenu, BarButton,
          HeaderAccountSwitcher), and Complete Mobile /me Hub & Sub-Pages
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA

  function renderSecuritySection() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const activeAcc = C.getActiveAccount()
    const inert = Boolean(activeAcc && (activeAcc.deviceManaged || activeAcc.rememberOnDevice))
    const rows = [
      {
        key: "deletePairing",
        label: zh ? "删除配对前确认" : "Confirm before deleting a pairing",
        help: zh
          ? "撤销已配对设备或退出登录前再次要求生物识别。"
          : "Re-prompt biometric before revoking a paired device or signing out.",
      },
      {
        key: "exportBackup",
        label: zh ? "导出备份前确认" : "Confirm before exporting a backup",
        help: zh
          ? "导出加密备份包前要求生物识别。"
          : "Re-prompt biometric before exporting an encrypted backup package.",
      },
      {
        key: "revealSecrets",
        label: zh ? "查看密钥前确认" : "Confirm before revealing secrets",
        help: zh
          ? "在界面中展示 API 密钥或 OAuth Token 前要求生物识别。"
          : "Re-prompt biometric before showing API keys or OAuth tokens in the UI.",
      },
      {
        key: "signOut",
        label: zh ? "退出登录前确认" : "Confirm before signing out",
        help: zh
          ? "清除配对令牌和已保存凭据前要求生物识别。"
          : "Re-prompt biometric before clearing the pairing token and stored credentials.",
      },
    ]

    return `
      <div class="settings-container flex-col gap-4">
        <div class="page-head">
          <h2>${C.t("security")}</h2>
          <p>${zh ? "在敏感操作前要求生物识别校验，并管理本地档案空闲自动锁定与外发授权策略。" : "Require biometric verification before sensitive actions, and configure idle auto-lock and outbound authorization."}</p>
        </div>

        <div class="card flex-col gap-3">
          <div class="flex items-start gap-2">
            <span class="settings-block-icon">${C.icon("shieldCheck")}</span>
            <div>
              <div class="text-sm font-semibold">${zh ? "生物识别保护" : "Biometric Guard"}</div>
              <div class="text-xs text-muted">${zh ? "没有录入生物识别的设备在导出备份时会放行，但在查看密钥时会拦截。" : "Devices without an enrolled biometric fall through on export and block on reveal-secrets."}</div>
            </div>
          </div>
          <div class="flex-col gap-3 mt-1">
            ${rows
              .map(
                (r) => `
              <div class="flex items-center justify-between gap-4">
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-medium">${r.label}</div>
                  <div class="text-xs text-muted">${r.help}</div>
                </div>
                <button type="button" class="switch" role="switch" aria-checked="${S.securityPolicy[r.key]}" data-action="toggle-security-policy" data-key="${r.key}"><span class="switch-thumb"></span></button>
              </div>
            `
              )
              .join("")}
          </div>
          <div>
            <button type="button" class="btn btn-link text-xs" data-action="test-biometric">${zh ? "测试生物识别弹窗" : "Test biometric prompt"}</button>
          </div>
        </div>

        <div class="card flex-col gap-2">
          <div class="flex items-center gap-2 text-sm font-semibold">${C.icon("eyeOff")} ${zh ? "敏感屏幕保护" : "Sensitive screens"}</div>
          <p class="text-xs text-muted" style="margin:0;">
            ${
              S.platform === "mobile"
                ? zh
                  ? "已启用：输入密码、恢复密钥时禁止截屏并在任务切换器中遮罩。"
                  : "Active on mobile: screenshots blocked and app switcher masked on password & recovery key screens."
                : zh
                  ? "未生效（仅手机端支持）：桌面端和浏览器端不会屏蔽系统截屏。"
                  : "Inert on desktop/web: only the mobile app enforces OS screenshot blocking."
            }
          </p>
        </div>

        <div class="card flex-col gap-3 ${inert ? "gap-highlight" : ""}">
          <div class="flex items-center gap-2 text-sm font-semibold">${C.icon("lockKeyhole")} ${zh ? "空闲自动锁定" : "Auto-lock"} ${inert ? C.gapPin("G10") : ""}</div>
          <div class="flex items-center justify-between gap-4">
            <div>
              <div class="text-sm font-medium">${C.t("am.autoLockLabel")}</div>
              <div class="text-xs text-muted">${inert ? C.t("am.autoLockInertHelp") : C.t("am.autoLockHelp")}</div>
            </div>
            <select class="select select-sm" ${inert ? "disabled" : ""} data-action="set-autolock">
              ${[0, 5, 15, 30, 60].map((m) => `<option value="${m}" ${S.autoLockMinutes === m ? "selected" : ""}>${m === 0 ? C.t("am.autoLockOff") : zh ? `${m} 分钟` : `${m} min`}</option>`).join("")}
            </select>
          </div>
        </div>

        <div class="card flex-col gap-2">
          <div class="flex items-center gap-2 text-sm font-semibold">${C.icon("send")} ${zh ? "外发授权 (Outbound Authorization)" : "Outbound authorization"}</div>
          <p class="text-xs text-muted" style="margin:0;">${zh ? "控制无人值守运行向外部发消息、邮件、GitHub 写入或浏览器提交时的白名单与审批策略（默认影子观察模式）。" : "Controls who unattended runs may message, email, or write to without asking (starts in shadow observe mode)."}</p>
          <div class="flex gap-2 mt-1">
            <span class="badge badge-secondary">${zh ? "观察模式：6 类渠道" : "Observe only · 6 kinds"}</span>
          </div>
        </div>
      </div>
    `
  }

  function renderDataCredentialsSection() {
    const zh = C.STATE.locale === "zh-CN"
    const items = [
      {
        cat: "provider",
        title: zh ? "模型 Provider 密钥" : "Model provider keys",
        status: "configured",
        count: 3,
        holder: zh ? "本机系统钥匙串" : "Local OS keyring",
        scope: zh ? "当前账号" : "Active account",
        label: "Anthropic, OpenAI, DeepSeek",
        updated: "2026-12-17 09:12",
        expires: "2026-12-24 18:30",
        route: "settings-subscription",
      },
      {
        cat: "mcp",
        title: zh ? "MCP 服务凭据" : "MCP server credentials",
        status: "attention",
        count: 2,
        holder: zh ? "本机安全存储" : "Local secret store",
        scope: zh ? "MCP 服务" : "MCP servers",
        label: "GitHub MCP, Linear MCP",
        updated: "2026-12-15 14:00",
        expires: null,
        route: "settings-external",
      },
      {
        cat: "host",
        title: zh ? "远端 Host 密封凭据" : "Remote Host secrets",
        status: "configured",
        count: 2,
        holder: zh ? "Host（Alice's MacBook Pro）" : "Host (Alice's MacBook Pro)",
        scope: zh ? "远端 Host" : "Remote Host",
        label: "Ed25519 device key + session token",
        updated: "2026-12-16 20:41",
        expires: null,
        route: "settings-connectivity",
      },
      {
        cat: "browser",
        title: zh ? "浏览器密码库" : "Browser password vault",
        status: "configured",
        count: 4,
        holder: zh ? "本机密码库" : "Device password vault",
        scope: zh ? "本设备共享" : "Shared on this device",
        label: zh ? "已保存的网站登录" : "Saved website logins",
        updated: "2026-12-11 10:20",
        expires: null,
        route: "settings-external",
      },
      {
        cat: "search",
        title: zh ? "搜索 Provider 密钥" : "Search provider keys",
        status: "configured",
        count: 1,
        holder: zh ? "本机系统钥匙串" : "Local OS keyring",
        scope: zh ? "当前账号" : "Active account",
        label: "Exa Search API",
        updated: "2026-11-30 17:05",
        expires: null,
        route: "settings-account",
      },
      {
        cat: "project",
        title: zh ? "项目环境 Secret" : "Project environment secrets",
        status: "configured",
        count: 5,
        holder: zh ? "Host 项目密钥库" : "Host project secrets",
        scope: zh ? "项目工作区" : "Project workspaces",
        label: "cognia-next (.env.local)",
        updated: "2026-12-14 11:30",
        expires: null,
        route: "settings-connectivity",
      },
      {
        cat: "skills",
        title: zh ? "技能市场 Token" : "Skills marketplace token",
        status: "expired",
        count: 1,
        holder: zh ? "本机安全存储" : "Local secret store",
        scope: zh ? "当前账号" : "Active account",
        label: "skills.cognia.app",
        updated: "2026-10-01 08:00",
        expires: "2026-12-01 08:00",
        route: "settings-external",
      },
      {
        cat: "turn",
        title: zh ? "WebRTC TURN 中继" : "WebRTC TURN relay",
        status: "configured",
        count: 2,
        holder: zh ? "本机安全存储" : "Local secret store",
        scope: zh ? "WebRTC 配对中继" : "WebRTC companion",
        label: zh ? "2 个静态中继" : "2 static relays",
        updated: "2026-12-10 19:22",
        expires: null,
        route: "settings-connectivity",
      },
    ]
    const stBadge = (s) =>
      s === "expired"
        ? `<span class="badge badge-destructive">${zh ? "已过期" : "Expired"}</span>`
        : s === "attention"
          ? `<span class="badge badge-warning">${zh ? "待授权绑定" : "Needs binding"}</span>`
          : `<span class="badge badge-secondary">${zh ? "正常" : "Active"}</span>`

    return `
      <div class="settings-container flex-col gap-4">
        <div class="page-head">
          <h2>${zh ? "数据与凭据总览" : "Data & Credentials Overview"}</h2>
          <p>${zh ? "对应组件：components/settings/data/credential-inventory-card.tsx（飞书文档 09 节建议复用此清单汇总外部授权状态）" : "Source: components/settings/data/credential-inventory-card.tsx"}</p>
        </div>

        <div class="card flex-col gap-3">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-sm font-semibold">${C.icon("keyRound")} ${zh ? "凭据总览" : "Credentials overview"}</div>
            <button type="button" class="btn btn-ghost btn-icon-sm" data-action="toast-demo" data-msg="${zh ? "已刷新 8 类凭据状态" : "Refreshed 8 credential categories"}">${C.icon("refresh")}</button>
          </div>
          <p class="text-xs text-muted" style="margin:0;">${zh ? "跨凭据类型的只读总览：展示凭据保管位置、生效目标与当前状态，并提供轮换/撤销管理入口，绝不展示明文密钥值。" : "Read-only summary of where credentials are held, which target uses them, and where to rotate or revoke them. Secret values are never displayed here."}</p>

          <div style="border:1px solid var(--border);border-radius:var(--radius-md);overflow:hidden;">
            ${items
              .map(
                (it, idx) => `
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs" style="padding:10px 12px;${idx > 0 ? "border-top:1px solid var(--border);" : ""}">
                <div class="min-w-0 flex-1 flex-col gap-1">
                  <div class="flex flex-wrap items-center gap-1-5">
                    <span class="font-medium">${it.title}</span>
                    ${stBadge(it.status)}
                    <span class="text-muted">${zh ? `${it.count} 项` : `${it.count} item${it.count > 1 ? "s" : ""}`}</span>
                  </div>
                  <div class="text-11 text-muted truncate">${zh ? `持有者：${it.holder} · 作用范围：${it.scope} · ${it.label}` : `Holder: ${it.holder} · Scope: ${it.scope} · ${it.label}`}</div>
                  <div class="text-11 text-muted">
                    ${it.expires ? `${it.status === "expired" ? (zh ? "已过期" : "Expired") : zh ? "过期时间" : "Expires"}: ${it.expires} · ` : ""}${zh ? "更新时间" : "Updated"}: ${it.updated}
                  </div>
                </div>
                <button type="button" class="btn btn-outline btn-xs" data-action="goto-route" data-route="${it.route}">${zh ? "去管理" : "Manage"}</button>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      </div>
    `
  }

  function renderConnectivityDevicesSection() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const panels = [
      ["overview", zh ? "连接总览" : "Overview"],
      ["pairing", zh ? "设备配对 (/pair)" : "Pairing (/pair)"],
      ["remote-hosts", zh ? "远程主机 (/devices)" : "Remote Hosts (/devices)"],
      ["sync", zh ? "伴侣表同步" : "Companion Sync"],
      ["cloud-relay", zh ? "云中继 / 部署" : "Cloud Relay & Deployment"],
    ]

    return `
      <div class="settings-container-wide flex-col gap-4">
        <div class="page-head">
          <h2>${zh ? "连接、配对主机与设备控制台 (/settings?section=connectivity & /devices)" : "Connectivity, Paired Hosts & Device Console"}</h2>
          <p>${zh ? "连接主机、设备能力授权、配对表同步与云账号同步是两条独立路径（飞书文档 05 节）。云端退出保留已配对设备。" : "Host pairing, capability grants, and companion sync are separate from Cognia cloud account sync (Section 05)."}</p>
        </div>

        ${
          S.accountSyncBuildFlag && S.syncIncomingCount > 0
            ? `
          <div class="alert alert-info">
            <div class="flex items-center justify-between gap-2">
              <div>
                <div class="alert-title">${zh ? "需要批准同步 (SyncApprovalFleetNotice)" : "Sync approval needed"}</div>
                <div class="text-xs text-muted">${zh ? `${S.syncIncomingCount} 台设备正在等待加入你的同步设备。` : `${S.syncIncomingCount} device is waiting to join your sync devices.`}</div>
              </div>
              <button type="button" class="btn btn-outline btn-sm" data-action="open-approve-dialog">${zh ? "查看" : "Review"}</button>
            </div>
          </div>
        `
            : ""
        }

        <div class="master-detail">
          <aside class="md-nav">
            ${panels
              .map(
                ([id, lbl]) => `
              <button type="button" class="md-nav-btn ${S.connectivityPanel === id ? "active" : ""}" data-action="set-conn-panel" data-panel="${id}">
                ${C.icon("radioTower")} <span>${lbl}</span>
              </button>
            `
              )
              .join("")}
          </aside>

          <div class="flex-col gap-4 min-w-0">
            <div class="card flex-col gap-3">
              <div class="flex items-center justify-between gap-2">
                <div class="text-sm font-semibold">${zh ? "已配对主机与设备 (DeviceConsole)" : "Paired Hosts & Devices"}</div>
                <button type="button" class="btn btn-primary btn-sm" data-action="toggle-paired">
                  ${C.icon("scan")} ${S.paired ? (zh ? "切换为未配对状态" : "Toggle Unpaired") : zh ? "模拟扫码完成配对" : "Simulate Pair Host"}
                </button>
              </div>
              ${
                S.paired
                  ? `
                <div style="border:1px solid var(--border);border-radius:var(--radius-md);overflow:hidden;">
                  ${S.companionHosts
                    .map(
                      (h, i) => `
                    <div class="flex items-center justify-between gap-3 text-xs" style="padding:10px 12px;${i > 0 ? "border-top:1px solid var(--border);" : ""}">
                      <div class="flex items-center gap-2.5" style="gap:10px;">
                        ${C.icon(h.hostKind === "cloud" ? "cloud" : "laptop")}
                        <div>
                          <div class="font-medium text-sm flex items-center gap-2">
                            ${C.escapeHtml(h.label)}
                            ${h.active ? `<span class="badge badge-success">${zh ? "当前活动目标" : "Active target"}</span>` : ""}
                          </div>
                          <div class="text-11 text-muted">hostId: ${h.hostId} · ${zh ? "授权能力：chat, tools, files (受限邀请可从零权限起步)" : "Grants: chat, tools, files (restricted invites can start at zero)"}</div>
                        </div>
                      </div>
                      <span class="badge badge-outline">${h.online ? (zh ? "在线 · 直连" : "Online · Direct") : zh ? "离线" : "Offline"}</span>
                    </div>
                  `
                    )
                    .join("")}
                </div>
              `
                  : `
                <p class="text-xs text-muted" style="margin:0;">${zh ? "当前未配对任何桌面或云端 Host。未配对的 Web 无法使用依赖宿主的能力（例如模型订阅账号中心 G1）。" : "No desktop or cloud Host paired. Unpaired Web cannot reach host-scoped features (such as Subscription Account Center — G1)."}</p>
              `
              }
            </div>

            <div class="card flex-col gap-3">
              <div class="text-sm font-semibold">${zh ? "云端部署配置 (CloudDeploymentCard)" : "Cloud Deployment"}</div>
              ${window.COGNIA_VIEWS_MANAGE.renderCloudDeploymentCard()}
            </div>
          </div>
        </div>
      </div>
    `
  }

  function renderExternalServicesSection() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const services = [
      {
        name: zh ? "飞书登录 Cognia（官方身份）" : "Feishu Sign-In (Official Identity)",
        status: "connected",
        desc: zh
          ? "仅读取租户与 union_id 关联个人身份，不保存飞书访问凭据，不顺带获得飞书文档权限。"
          : "Uses tenant & union_id to identify you; stores no Feishu API token and grants no Doc access.",
        gap: null,
      },
      {
        name: zh ? "飞书机器人认人 (Principal Link)" : "Feishu Bot Principal Link",
        status: "conflict",
        desc: zh
          ? "可信消息/租户匹配时自动关联；检测到外部身份归属冲突时保留原归属，但当前登录页无处理入口。"
          : "Auto-links on trusted tenant match; real conflicts keep original owner with no login-screen resolution UI.",
        gap: "G8",
      },
      {
        name: zh ? "飞书文档 / OpenAPI 用户授权" : "Feishu Docs / OpenAPI User OAuth",
        status: "expired",
        desc: zh
          ? "独立的用户 OAuth 授权，过期需手动续期，绝不静默降级为机器人应用身份。"
          : "Separate user OAuth token; requires explicit renewal when expired and never silently falls back to bot identity.",
        gap: null,
      },
      {
        name: "GitHub (OAuth & CLI)",
        status: "connected",
        desc: zh
          ? "登录 Cognia 的 GitHub 身份与仓库访问 / MCP 授权完全隔离。"
          : "Cognia GitHub sign-in does not extend into repository write access or MCP tokens.",
        gap: null,
      },
    ]

    return `
      <div class="settings-container flex-col gap-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="page-head" style="margin:0;">
            <h2>${C.t("externalServices")} ${C.gapPin("G8")}</h2>
            <p>${zh ? "飞书、模型、连接器与浏览器网站各有独立授权边界（飞书文档 06 节）。" : "Feishu, models, connectors and browser sites each hold separate authorization boundaries (Section 06)."}</p>
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn btn-outline btn-sm" data-action="open-identity-merge">${zh ? "预览身份合并冲突框" : "Preview Identity Merge Dialog"}</button>
            <button type="button" class="btn btn-primary btn-sm" data-action="open-ext-site">${C.icon("plus")} ${zh ? "连接网站" : "Connect website"}</button>
          </div>
        </div>

        <div class="flex-col gap-3">
          ${services
            .map(
              (sv) => `
            <div class="card flex items-start justify-between gap-3 ${sv.gap ? "gap-highlight" : ""}">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2 text-sm font-semibold">
                  ${C.icon("cable")} ${sv.name}
                  <span class="badge ${sv.status === "connected" ? "badge-success" : sv.status === "conflict" ? "badge-destructive" : "badge-warning"}">
                    ${sv.status === "connected" ? (zh ? "已连接" : "Connected") : sv.status === "conflict" ? (zh ? "身份冲突" : "Conflict") : zh ? "授权已过期" : "Expired"}
                  </span>
                  ${sv.gap ? C.gapPin(sv.gap) : ""}
                </div>
                <p class="text-xs text-muted mt-1" style="margin-bottom:0;">${sv.desc}</p>
              </div>
              <button type="button" class="btn btn-outline btn-sm" data-action="${sv.status === "conflict" ? "open-identity-merge" : "toast-demo"}" data-msg="${zh ? "已发起重新授权 / 检查" : "Re-authorization started"}">
                ${sv.status === "conflict" ? (zh ? "处理冲突" : "Resolve") : sv.status === "expired" ? (zh ? "续期授权" : "Renew") : zh ? "管理" : "Manage"}
              </button>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `
  }

  function renderExternalModals() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    let html = ""
    if (S.externalSiteModalOpen) {
      html += `
        <div class="modal-backdrop" data-action="close-ext-site-backdrop">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-ext-site">${C.icon("x")}</button>
            <div class="modal-header">
              <h3 class="modal-title">${zh ? "连接外部网站" : "Connect a browser website"}</h3>
              <p class="modal-desc">${zh ? "登记允许 Agent 在受控会话中访问的站点域名与登录入口。" : "Register site domains and login entry URL for controlled browser access."}</p>
            </div>
            <div class="modal-body flex-col gap-3">
              <div><label class="field-label text-xs">${zh ? "名称" : "Name"}</label><input class="input input-sm" placeholder="Internal Jira" /></div>
              <div><label class="field-label text-xs">${zh ? "域名列表" : "Domains"}</label><input class="input input-sm" placeholder="jira.acme.internal" /></div>
              <div><label class="field-label text-xs">${zh ? "登录起始页 URL" : "Login start URL"}</label><input class="input input-sm" placeholder="https://jira.acme.internal/login" /></div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-ext-site">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="close-ext-site">${zh ? "连接" : "Connect"}</button>
            </div>
          </div>
        </div>
      `
    }
    if (S.identityMergeModalOpen) {
      html += `
        <div class="modal-backdrop" data-action="close-identity-merge-backdrop">
          <div class="modal-card modal-card-sm">
            <button type="button" class="modal-close" data-action="close-identity-merge">${C.icon("x")}</button>
            <div class="modal-header">
              <h3 class="modal-title">${zh ? "外部身份归属冲突 (IdentityMergeDialog)" : "External Identity Conflict"} ${C.gapPin("G8")}</h3>
              <p class="modal-desc">${zh ? "飞书账号 ou_9a2f... 已绑定到本地联系人「Alice (Old)」，是否手动确认合并或保持分离？" : "Feishu account ou_9a2f... is already linked to another principal. Choose whether to merge or keep separate."}</p>
            </div>
            <div class="modal-body text-xs text-muted">
              ${zh ? "当前实现中，真实冲突保留原归属并只记日志，不会静默合并；优化建议：在账户/外部服务页直接暴露此冲突解决入口。" : "Real conflicts preserve original ownership and log only; never silently merged."}
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-identity-merge">${zh ? "保持分离" : "Keep separate"}</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="close-identity-merge">${zh ? "确认合并归属" : "Confirm merge"}</button>
            </div>
          </div>
        </div>
      `
    }
    return html
  }

  // ========================================================================
  // Mobile "/me" Hub + /me/cloud-account + /me/profile + /me/sync + SignOut
  // ========================================================================
  function renderMobileMeView() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const sub = S.mobileSubRoute
    const activeAcc = C.getActiveAccount()
    const anth = S.anthropic
    const derivedName = anth.signedIn ? anth.email.split("@")[0] : null
    const resolvedName = S.profile.displayName.trim() || derivedName
    const displayName = resolvedName || C.t("sp.fallbackName")
    const planLabel = anth.signedIn ? anth.plan.toUpperCase() : zh ? "本机账号" : "Local account"

    let phoneContent = ""

    if (sub === "cloud-account") {
      phoneContent = `
        <div class="me-header">
          <button type="button" class="btn btn-ghost btn-icon-sm" data-action="set-mobile-sub" data-sub="hub">${C.icon("arrowLeft")}</button>
          <span class="font-semibold text-sm flex-1">${C.t("mob.cloudAccountRow")}</span>
        </div>
        <div style="padding:14px 16px 32px;">
          ${activeAcc ? window.COGNIA_VIEWS_MANAGE.renderAccountIdentityTab(activeAcc) : window.COGNIA_VIEWS_MANAGE.renderCloudDeploymentCard()}
        </div>
      `
    } else if (sub === "profile") {
      phoneContent = `
        <div class="me-header">
          <button type="button" class="btn btn-ghost btn-icon-sm" data-action="set-mobile-sub" data-sub="hub">${C.icon("arrowLeft")}</button>
          <span class="font-semibold text-sm flex-1">${C.t("mob.profileRow")}</span>
        </div>
        <div style="padding:14px 16px 32px;">
          ${window.COGNIA_VIEWS_ACCOUNT.renderProfileSection(true)}
        </div>
      `
    } else if (sub === "sync") {
      const tables = [
        {
          name: "Sessions",
          status: "synced",
          detail: zh ? "上次同步：2 分钟前" : "Last synced 2m ago",
        },
        { name: "Messages", status: "error", detail: "WebRTC transport reset (timeout)" },
        {
          name: "Characters",
          status: "synced",
          detail: zh ? "上次同步：2 分钟前" : "Last synced 2m ago",
        },
        {
          name: "Skills",
          status: "synced",
          detail: zh ? "上次同步：5 分钟前" : "Last synced 5m ago",
        },
        { name: "Settings", status: "never", detail: zh ? "尚未同步" : "Never synced yet" },
      ]
      phoneContent = `
        <div class="me-header">
          <button type="button" class="btn btn-ghost btn-icon-sm" data-action="set-mobile-sub" data-sub="hub">${C.icon("arrowLeft")}</button>
          <span class="font-semibold text-sm flex-1">${C.t("mob.syncRow")}</span>
        </div>
        <div class="flex-col gap-4" style="padding:14px 16px 32px;">
          <div class="card flex-col gap-3">
            <div class="flex items-start gap-3">
              <span class="avatar" style="width:38px;height:38px;background:${S.paired ? "var(--destructive-soft)" : "var(--muted)"};color:${S.paired ? "var(--destructive)" : "var(--muted-foreground)"};">${C.icon(S.paired ? "alertTriangle" : "cloudOff")}</span>
              <div class="min-w-0 flex-1">
                <div class="text-sm font-semibold">${S.paired ? (zh ? "1 张表同步失败" : "1 table failing") : zh ? "尚未配对主机" : "No host paired"}</div>
                <div class="text-xs text-muted">${S.paired ? (zh ? "3 / 5 张表已同步 · 上次同步 2 分钟前" : "3 / 5 tables synced · 2m ago") : zh ? "配对桌面或云端 Host 后即可同步伴侣镜像。" : "Pair a desktop or cloud Host to sync companion tables."}</div>
              </div>
            </div>
            ${
              S.paired
                ? `<button type="button" class="btn btn-primary btn-sm w-full" data-action="toast-demo" data-msg="${zh ? "已触发全部伴侣表同步" : "Triggered sync all"}">${C.icon("refresh")} ${C.t("mob.syncAll")}</button>`
                : `<button type="button" class="btn btn-primary btn-sm w-full" data-action="toggle-paired">${C.icon("link")} ${C.t("mob.pairHost")}</button>`
            }
          </div>

          <div class="text-xs font-semibold text-muted" style="padding:0 4px;">${zh ? "需要关注" : "Needs attention"}</div>
          <div class="me-section-box">
            ${tables
              .filter((x) => x.status === "error")
              .map(
                (row) => `
              <div class="me-row">
                <span class="text-destructive">${C.icon("xCircle")}</span>
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-medium">${row.name}</div>
                  <div class="text-11 text-destructive">${row.detail}</div>
                </div>
                <button type="button" class="btn btn-outline btn-xs" data-action="toast-demo" data-msg="Retried ${row.name}">${zh ? "重试" : "Retry"}</button>
              </div>
            `
              )
              .join("")}
          </div>

          <div class="text-xs font-semibold text-muted" style="padding:0 4px;">${zh ? "数据表 (Companion Sync)" : "Tables"}</div>
          <div class="me-section-box">
            ${tables
              .filter((x) => x.status !== "error")
              .map(
                (row) => `
              <div class="me-row">
                <span class="${row.status === "synced" ? "text-success" : "text-muted"}">${C.icon(row.status === "synced" ? "checkCircle" : "circleDashed")}</span>
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-medium">${row.name}</div>
                  <div class="text-11 text-muted">${row.detail}</div>
                </div>
                <button type="button" class="btn btn-ghost btn-icon-sm" data-action="toast-demo" data-msg="Synced ${row.name}">${C.icon("refresh")}</button>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      `
    } else {
      // Mobile /me Hub
      phoneContent = `
        <div class="me-header">
          <h1 style="margin:0;font-size:21px;font-weight:600;letter-spacing:-0.02em;">${C.t("mob.title")}</h1>
          <span class="badge ${S.paired ? "badge-success" : "badge-secondary"}">${S.paired ? (zh ? "已连接桌面" : "Connected") : zh ? "未配对" : "Unpaired"}</span>
        </div>
        <div class="flex-col gap-3" style="padding:12px 14px 36px;">
          <div style="position:relative;">
            <span style="position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--muted-foreground);width:14px;height:14px;display:inline-flex;">${C.icon("search")}</span>
            <input class="input input-sm" style="padding-left:32px;border-radius:9999px;" placeholder="${C.escapeHtml(C.t("mob.search"))}" />
          </div>

          <!-- AccountCard (reads Anthropic credential, clicks to Subscription — G1 / G9!) -->
          <div class="card gap-highlight" style="padding:12px;cursor:pointer;" data-action="goto-route" data-route="settings-subscription">
            <div class="flex items-center gap-3">
              ${
                resolvedName
                  ? `<span class="avatar" style="width:44px;height:44px;background:#6366f1;font-size:14px;">${C.escapeHtml(resolvedName.slice(0, 2).toUpperCase())}</span>`
                  : `<span class="avatar avatar-placeholder" style="width:44px;height:44px;">${C.icon("userRound")}</span>`
              }
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1-5">
                  <span class="text-sm font-semibold truncate">${C.escapeHtml(displayName)}</span>
                  <span class="badge badge-outline" style="font-size:10px;">${planLabel}</span>
                  ${C.gapPin("G1")}
                </div>
                <div class="text-xs text-muted truncate">${anth.signedIn ? C.escapeHtml(anth.email) : C.t("mob.notSignedIn")}</div>
              </div>
            </div>
            ${
              anth.signedIn
                ? `
              <div class="flex-col gap-1-5 border-t pt-3 mt-2">
                <div class="flex justify-between text-11"><span>${zh ? "5 小时额度" : "5-hour quota"}</span><span class="text-muted">${anth.fiveHourPct}%</span></div>
                <div class="progress-track"><div class="progress-bar" style="width:${anth.fiveHourPct}%"></div></div>
              </div>
            `
                : ""
            }
          </div>

          <!-- Quick Action Grid -->
          <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;">
            ${[
              ["sunMoon", zh ? "主题" : "Theme", "toggle-theme"],
              ["globe", S.locale === "zh-CN" ? "中文" : "EN", "toggle-locale"],
              ["scan", zh ? "扫码配对" : "Scan", "toggle-paired"],
              ["cloud", zh ? "云账号" : "Cloud", "set-mobile-sub-cloud"],
            ]
              .map(
                ([ic, lbl, act]) => `
              <button type="button" class="card flex-col items-center gap-1 text-11 font-medium" style="padding:10px 4px;cursor:pointer;border-radius:12px;" data-action="${act}">
                ${C.icon(ic)} <span>${lbl}</span>
              </button>
            `
              )
              .join("")}
          </div>

          <!-- Section: Account -->
          <div class="text-xs font-semibold text-muted" style="padding:4px 4px 0;">${C.t("mob.sectionAccount")}</div>
          <div class="me-section-box">
            <button type="button" class="me-row" data-action="set-mobile-sub" data-sub="profile">
              ${C.icon("userRound")} <span>${C.t("mob.profileRow")}</span> <span class="me-row-val">${C.icon("chevronRight")}</span>
            </button>
            <button type="button" class="me-row" data-action="set-mobile-sub" data-sub="cloud-account">
              ${C.icon("cloud")} <span>${C.t("mob.cloudAccountRow")}</span>
              <span class="me-row-val">${S.cloudStatus === "active" ? C.escapeHtml(S.cloudUser.displayName) : zh ? "未登录" : "Signed out"}</span>
            </button>
            <button type="button" class="me-row" data-action="goto-route" data-route="settings-subscription">
              ${C.icon("zap")} <span>${C.t("mob.subscriptionRow")}</span>
              <span class="me-row-val">${!S.paired ? (zh ? "需配对桌面端" : "Requires desktop") : planLabel}</span>
            </button>
            <button type="button" class="me-row" data-action="set-mobile-sub" data-sub="sync">
              ${C.icon("refresh")} <span>${C.t("mob.syncRow")}</span>
              <span class="me-row-val">${S.paired ? (zh ? "2 分钟前" : "2m ago") : zh ? "未配对" : "Unpaired"}</span>
            </button>
            <button type="button" class="me-row" data-action="goto-route" data-route="settings-connectivity">
              ${C.icon("smartphone")} <span>${C.t("mob.devicesRow")}</span>
              <span class="me-row-val">${S.paired ? S.shortDeviceId : ""}</span>
            </button>
            ${
              !S.paired
                ? `
              <button type="button" class="me-row" data-action="toggle-paired">
                ${C.icon("scan")} <span>${C.t("mob.pairRow")}</span>
              </button>
            `
                : ""
            }
          </div>

          <!-- Destructive Bottom SignOutButton (actually disconnects desktop pairing — G3 & G17!) -->
          <div class="mt-2 gap-highlight flex-col gap-1-5" style="padding:4px;">
            <button type="button" class="btn btn-destructive btn-lg w-full" data-action="open-mobile-signout">
              ${C.icon("logOut")} ${C.t("mob.signOutCta")}
            </button>
            <div class="flex justify-center gap-1">${C.gapPin("G3")} ${C.gapPin("G17")}</div>
          </div>
        </div>
      `
    }

    return `
      <div class="mobile-stage">
        <div class="phone-frame">
          <div class="phone-notch">
            <span>16:32</span>
            <span>5G · 92%</span>
          </div>
          <div class="phone-body">${phoneContent}</div>
        </div>

        <aside class="phone-subnav-sidebar">
          <div class="card flex-col gap-3">
            <div class="text-sm font-semibold">${zh ? "手机端 /me 子页直达" : "Mobile /me Routes"}</div>
            <div class="flex-col gap-1-5">
              ${[
                [
                  "hub",
                  "/me — " +
                    (zh
                      ? "我的首页（含底部退出登录 G3/G17）"
                      : "Me Hub (with SignOutButton G3/G17)"),
                ],
                [
                  "cloud-account",
                  "/me/cloud-account — " +
                    (zh
                      ? "云账号（复用 AccountIdentityTab）"
                      : "Cloud Account (reuses AccountIdentityTab)"),
                ],
                [
                  "profile",
                  "/me/profile — " +
                    (zh ? "个人资料（复用 ProfileSection）" : "Profile (reuses ProfileSection)"),
                ],
                [
                  "sync",
                  "/me/sync — " + (zh ? "伴侣同步状态 (SyncStatusPanel)" : "Companion Sync Status"),
                ],
              ]
                .map(
                  ([id, lbl]) => `
                <button type="button" class="btn btn-sm ${sub === id ? "btn-primary" : "btn-outline"}" style="justify-content:flex-start;text-align:left;height:auto;padding:8px 10px;white-space:normal;" data-action="set-mobile-sub" data-sub="${id}">${lbl}</button>
              `
                )
                .join("")}
            </div>
            <hr class="sep" />
            <div class="flex items-center justify-between text-xs">
              <span>${zh ? "当前桌面配对状态：" : "Desktop Host Paired:"}</span>
              <button type="button" class="btn btn-outline btn-xs" data-action="toggle-paired">${S.paired ? (zh ? "已配对 (2 Hosts)" : "Paired (2 Hosts)") : zh ? "未配对 (复现 G3)" : "Unpaired (G3)"}</button>
            </div>
            <p class="text-11 text-muted" style="margin:0;">
              ${
                zh
                  ? "试试在「未配对」状态下点手机底部红色「退出登录」→ 确认，可复现 G3（实际 0 次移除仍提示“桌面配对已清除”）；在「已配对」下可看到双主机接替选择框与 G17 提交中取消。"
                  : "Try clicking Sign out while Unpaired to reproduce G3, or while Paired to see the Fallback Host dialog and G17."
              }
            </p>
          </div>
        </aside>
      </div>
    `
  }

  function renderMobileDialogs() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    let html = ""
    if (S.mobileSignOutDialogOpen) {
      html += `
        <div class="modal-backdrop" data-action="close-mobile-signout-backdrop">
          <div class="modal-card modal-card-sm">
            <div class="modal-header">
              <h3 class="modal-title">${C.t("mob.signOutTitle")} ${C.gapPin("G3")} ${C.gapPin("G17")}</h3>
              <p class="modal-desc">${C.t("mob.signOutDesc")}</p>
            </div>
            ${
              S.mobileSignOutPending
                ? `
              <div class="modal-body">
                <div class="surface-muted flex items-center gap-2 text-xs">
                  ${C.icon("spinner")}
                  <span>${zh ? "正在移除桌面主机配对…（此时点「取消」只会关框，后台仍会完成并跳转 — G17）" : "Removing desktop pairing… (clicking Cancel only closes this dialog while removal finishes — G17)"}</span>
                </div>
              </div>
            `
                : ""
            }
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="cancel-mobile-signout">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-destructive btn-sm" ${S.mobileSignOutPending ? "disabled" : ""} data-action="confirm-mobile-signout">
                ${S.mobileSignOutPending ? (zh ? "正在退出…" : "Signing out…") : C.t("mob.signOutConfirm")}
              </button>
            </div>
          </div>
        </div>
      `
    }
    if (S.mobileFallbackDialogOpen) {
      html += `
        <div class="modal-backdrop" data-action="close-mobile-fallback-backdrop">
          <div class="modal-card modal-card-sm">
            <div class="modal-header">
              <h3 class="modal-title">${C.t("mob.fallbackTitle")}</h3>
              <p class="modal-desc">${C.t("mob.fallbackDesc")}</p>
            </div>
            <div class="modal-body flex-col gap-2">
              <label class="field-label text-xs">${zh ? "接替的 Host" : "Replacement Host"}</label>
              <select class="select" data-bind="mobileFallbackChoice">
                <option value="host-cloud">Cognia Cloud Runner (sg-1)</option>
              </select>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline btn-sm" data-action="close-mobile-fallback">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-destructive btn-sm" data-action="confirm-mobile-fallback">${C.t("mob.signOutConfirm")}</button>
            </div>
          </div>
        </div>
      `
    }
    return html
  }

  // ========================================================================
  // Shell Entry Points: RailAccountMenu + AccountBarButton + HeaderSwitcher
  // ========================================================================
  function renderRailAccountPopover() {
    const S = C.STATE
    if (!S.railMenuOpen) return ""
    const zh = S.locale === "zh-CN"
    const acc = C.getActiveAccount()
    const standing =
      S.cloudStatus === "active" ? (S.deploymentMode === "self-hosted" ? "org" : "cloud") : "local"
    const name =
      S.cloudStatus === "active" ? S.cloudUser.displayName : acc ? acc.displayName : "No profile"
    const init = name.trim().slice(0, 1).toUpperCase() || "?"
    const needsReauth = S.cloudStatus === "reauth-required"
    const canLock = Boolean(acc && !acc.deviceManaged && !acc.rememberOnDevice)

    return `
      <div class="rail-popover" data-testid="rail-account-menu">
        <div class="flex items-center gap-2.5" style="gap:10px;padding:8px;">
          <span class="avatar" style="width:32px;height:32px;background:${acc ? acc.color : "#6366f1"};font-size:12px;">${C.escapeHtml(init)}</span>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium truncate">${C.escapeHtml(name)} ${C.gapPin("G9")}</div>
            <div class="flex items-center gap-1 text-11 text-muted truncate">
              ${C.icon(standing === "local" ? "laptop" : standing === "org" ? "usersRound" : "cloud")}
              <span class="truncate">${standing === "local" ? (zh ? "仅本地档案" : "Local profile") : C.escapeHtml(S.cloudUser.email)}</span>
            </div>
          </div>
        </div>
        <hr class="sep" />

        ${
          standing === "org"
            ? `
          <div style="padding:4px 4px;">
            <div class="text-11 font-medium text-muted" style="padding:0 6px 4px;">${zh ? "当前组织 (SidebarOrgSection)" : "Organization"}</div>
            <div class="flex items-center gap-2 text-xs" style="padding:5px 6px;">
              ${C.icon("building")}
              <span class="flex-1 truncate">${C.escapeHtml((S.cloudOrgs.find((o) => o.orgId === S.cloudUser.orgId) || {}).orgName || "")}</span>
              <span class="badge badge-secondary" style="font-size:10px;">${S.cloudUser.orgRole}</span>
            </div>
            ${S.cloudOrgs
              .filter((o) => o.orgId !== S.cloudUser.orgId)
              .map(
                (o) => `
              <button type="button" class="popover-row" data-action="switch-org" data-org="${o.orgId}">
                ${C.icon("arrowLeftRight")} <span class="truncate">${zh ? `切换到 ${o.orgName}` : `Switch to ${o.orgName}`}</span>
              </button>
            `
              )
              .join("")}
          </div>
          <hr class="sep" />
        `
            : ""
        }

        ${
          S.anthropic.signedIn
            ? `
          <button type="button" class="popover-row" data-action="goto-route" data-route="settings-subscription">
            ${C.icon("gauge")} <span class="flex-1">${zh ? "模型用量" : "Usage"}</span>
            <span class="text-xs text-muted">${100 - S.anthropic.fiveHourPct}% ${zh ? "剩余" : "left"}</span>
          </button>
        `
            : ""
        }

        ${
          standing === "local" || needsReauth
            ? `
          <button type="button" class="popover-row" data-action="open-manage-dialog" data-tab="identity">
            ${C.icon("cloud")} <span>${zh ? "登录 Cognia 账号" : "Sign in"}</span>
          </button>
        `
            : ""
        }

        <button type="button" class="popover-row" data-action="open-manage-dialog" data-tab="profile">
          ${C.icon("userRound")} <span>${zh ? "管理本地账户" : "Manage accounts"}</span>
        </button>

        ${
          S.paired
            ? `
          <hr class="sep" />
          <div style="padding:2px 0;">
            <div class="text-11 font-medium text-muted" style="padding:4px 8px;text-transform:uppercase;">${zh ? "运行目标 (RuntimeTarget)" : "Runtime target"}</div>
            <button type="button" class="popover-row" data-action="goto-route" data-route="settings-connectivity">${C.icon("plus")} <span>${zh ? "添加 Host" : "Add Host"}</span></button>
            <button type="button" class="popover-row" data-action="toast-demo" data-msg="${zh ? "切换到此浏览器" : "Switched to This browser"}">${C.icon("laptop")} <span class="flex-1">${zh ? "此浏览器" : "This browser"}</span></button>
            ${S.companionHosts
              .map(
                (h) => `
              <button type="button" class="popover-row ${h.active ? "active-target" : ""}" data-action="switch-runtime-host" data-id="${h.hostId}">
                ${C.icon(h.hostKind === "cloud" ? "cloud" : "laptop")}
                <span class="flex-1 truncate">${C.escapeHtml(h.label)}</span>
                ${h.active ? `${C.icon("check")}` : ""}
              </button>
            `
              )
              .join("")}
          </div>
        `
            : ""
        }

        <hr class="sep" />
        <div class="flex items-center justify-between" style="padding:4px 8px;">
          <span class="text-xs">${zh ? "外观主题" : "Theme"}</span>
          <div class="flex gap-1">
            <button type="button" class="btn btn-icon-sm ${S.theme === "light" ? "btn-secondary" : "btn-ghost"}" data-action="set-theme" data-theme="light" title="Light">${C.icon("sun")}</button>
            <button type="button" class="btn btn-icon-sm ${S.theme === "dark" ? "btn-secondary" : "btn-ghost"}" data-action="set-theme" data-theme="dark" title="Dark">${C.icon("moon")}</button>
          </div>
        </div>

        ${
          canLock
            ? `
          <hr class="sep" />
          <button type="button" class="popover-row" data-action="lock-now">
            ${C.icon("lockKeyhole")} <span>${zh ? "锁定保险库" : "Lock"}</span>
          </button>
        `
            : ""
        }
      </div>
    `
  }

  window.COGNIA_VIEWS_RELATED = {
    renderSecuritySection,
    renderDataCredentialsSection,
    renderConnectivityDevicesSection,
    renderExternalServicesSection,
    renderExternalModals,
    renderMobileMeView,
    renderMobileDialogs,
    renderRailAccountPopover,
  }
})()
