/* ==========================================================================
   Views: CloudSignInScreen (all 10 views) & AccountLockScreen / AccountGate
   Exact replica of cloud-sign-in-screen.tsx, cloud-sign-in-gate.tsx,
   account-lock-screen.tsx & account-gate.tsx
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA

  function renderCloudSignInView() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const v = S.cloudScreenView
    const passkeyOn = S.serviceVersion === "candidate-7e48c82"

    const reauthTexts = {
      expired: zh ? "你的会话已过期。" : "Your session expired.",
      revoked: zh ? "你的会话已在别处退出。" : "Your session was signed out elsewhere.",
      "binding-missing": zh
        ? "此配置文件已登录，但尚未绑定到某个人。"
        : "This profile is signed in, but not yet bound to a person.",
      "binding-mismatch": zh
        ? "此登录身份与配置文件的所有者不一致。请使用原账号登录，或使用另一个配置文件。"
        : "This sign-in does not match the person who owns this profile. Sign in with the original account or use another profile.",
    }

    const offlineBtn = (hint) => `
      <div class="flex-col gap-1">
        <button type="button" class="auth-provider-btn" data-action="cloud-continue-offline">
          ${C.icon("wifiOff")} ${C.t("cloud.continueOffline")}
        </button>
        <p class="text-xs text-muted" style="margin:2px 0 0;">${hint}</p>
      </div>
    `

    const legal = `
      <p class="text-xs text-muted" style="margin:0;">
        ${C.t("cloud.legalPrefix")}
        <a href="javascript:void(0)" style="text-decoration:underline;text-underline-offset:2px;">${C.t("cloud.terms")}</a>
        ${C.t("cloud.and")}
        <a href="javascript:void(0)" style="text-decoration:underline;text-underline-offset:2px;">${C.t("cloud.privacy")}</a>.
      </p>
    `

    let body = ""

    if (v === "official") {
      body = `
        <div class="flex-col gap-4">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("userRound")}</div>
            <h1 style="margin:0;font-size:19px;font-weight:600;letter-spacing:-0.015em;">${C.t("cloud.officialTitle")}</h1>
          </div>
          ${
            S.cloudScreenReauth
              ? `<p class="text-sm" style="margin:0;">${reauthTexts[S.cloudScreenReauth]}</p>`
              : `<p class="text-sm text-muted" style="margin:0;">${C.t("cloud.officialDesc")}</p>`
          }
          <div class="flex-col gap-2">
            ${["feishu", "github", "google", "apple"]
              .map(
                (p) => `
              <button type="button" class="auth-provider-btn" data-action="cloud-signin-provider" data-provider="${p}">
                ${C.brandIcon(p)} ${C.t("cloud.continueWith", { provider: C.t("providers." + p) })}
              </button>
            `
              )
              .join("")}
          </div>
          ${
            passkeyOn
              ? `
            <div class="flex items-center gap-2">
              <button type="button" class="btn btn-secondary flex-1" style="height:38px;" data-action="cloud-signin-provider" data-provider="passkey">
                ${C.icon("fingerprint")} ${C.t("cloud.recoverPasskey")}
              </button>
              ${C.gapPin("G5")}
            </div>
          `
              : ""
          }
          ${offlineBtn(C.t("cloud.officialOfflineHint"))}
          <p class="text-xs text-muted" style="margin:0;">${C.t("cloud.officialPrivacy")}</p>
          ${legal}
        </div>
      `
    } else if (v === "sign-in") {
      body = `
        <div class="flex-col gap-4">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("cloud")}</div>
            <h1 style="margin:0;font-size:19px;font-weight:600;">${C.t("cloud.orgTitle", { deployment: "cognia.acme.internal" })}</h1>
          </div>
          <p class="text-sm text-muted" style="margin:0;">${S.cloudScreenReauth ? reauthTexts[S.cloudScreenReauth] : C.t("cloud.orgDesc")}</p>
          <div class="flex-col gap-2">
            ${["feishu", "github"]
              .map(
                (p) => `
              <button type="button" class="auth-provider-btn primary-provider" data-action="cloud-signin-org-provider" data-provider="${p}">
                ${C.brandIcon(p)} ${C.t("cloud.continueWith", { provider: C.t("providers." + p) })}
              </button>
            `
              )
              .join("")}
            <button type="button" class="btn btn-outline w-full" style="height:40px;" data-action="cloud-signin-org-provider" data-provider="logto">
              ${C.icon("logIn")} ${C.t("cloud.continueWithLogto")}
            </button>
          </div>
          ${offlineBtn(C.t("cloud.orgOfflineHint"))}
          ${legal}
          <div class="flex-col gap-2">
            <button type="button" class="btn btn-ghost btn-sm" style="align-self:flex-start;" data-action="toggle-cloud-advanced">
              ${C.t("cloud.advancedToggle")}
            </button>
            ${
              S.cloudScreenAdvancedOpen
                ? `
              <form class="flex-col gap-2 surface-muted" data-action="cloud-manual-submit">
                ${[
                  ["issuer", "Issuer", "https://logto.acme.internal/oidc"],
                  ["clientId", zh ? "客户端 ID" : "Client id", "cognia-desktop"],
                  ["resource", zh ? "API 资源" : "API resource", "https://api.acme.internal"],
                  [
                    "redirectUri",
                    zh ? "回调地址" : "Redirect URI",
                    "http://localhost:3000/logto/callback",
                  ],
                ]
                  .map(
                    ([, lbl, ph]) => `
                  <div>
                    <label class="field-label text-xs">${lbl}</label>
                    <input class="input input-sm" placeholder="${ph}" />
                  </div>
                `
                  )
                  .join("")}
                <button type="submit" class="btn btn-outline btn-sm mt-1">${zh ? "用此配置登录" : "Sign in with this configuration"}</button>
              </form>
            `
                : ""
            }
          </div>
        </div>
      `
    } else if (v === "awaiting-code") {
      body = `
        <form class="flex-col gap-3" data-action="cloud-code-submit">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("logIn")}</div>
            <h1 style="margin:0;font-size:19px;font-weight:600;">${C.t("cloud.awaitingCodeTitle")}</h1>
          </div>
          <p class="text-sm text-muted" style="margin:0;">${C.t("cloud.awaitingCodeDesc")}</p>
          <input class="input" placeholder="${zh ? "粘贴回调地址或授权码" : "Paste the callback address or code"}" />
          <div class="flex gap-2">
            <button type="submit" class="btn btn-primary btn-sm">${zh ? "继续" : "Continue"}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="set-cloud-screen-view" data-view="official">${C.t("am.cancel")}</button>
          </div>
        </form>
        ${offlineBtn(C.t("cloud.orgOfflineHint"))}
      `
    } else if (v === "signing-in" || v === "checking" || v === "settling") {
      const label =
        v === "checking"
          ? zh
            ? "正在检查此部署的登录方式"
            : "Checking how this deployment signs people in"
          : v === "signing-in"
            ? zh
              ? "正在登录"
              : "Signing in"
            : zh
              ? "正在查找你的组织"
              : "Looking up your organizations"
      body = `
        <div class="flex-col gap-3">
          <div class="flex items-center gap-2 text-sm text-muted">${C.icon("spinner")} ${label}</div>
          ${
            v === "signing-in"
              ? `
            <div class="flex gap-2">
              <button type="button" class="btn btn-ghost btn-sm" data-action="cloud-cancel-signin">${C.t("am.cancel")}</button>
              <button type="button" class="btn btn-outline btn-xs text-destructive" data-action="simulate-g16">${zh ? "模拟自托管取消触发 G16 报错" : "Simulate G16 cancel error"}</button>
            </div>
          `
              : ""
          }
          ${offlineBtn(C.t("cloud.orgOfflineHint"))}
        </div>
      `
    } else if (v === "choose") {
      body = `
        <div class="flex-col gap-3">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("cloud")}</div>
            <h1 style="margin:0;font-size:19px;font-weight:600;">${C.t("cloud.chooseTitle")}</h1>
          </div>
          <p class="text-sm text-muted" style="margin:0;">${C.t("cloud.chooseDesc")}</p>
          <div class="flex-col gap-2">
            ${S.cloudOrgs
              .map(
                (org) => `
              <div class="flex items-center gap-3" style="border:1px solid var(--border);border-radius:var(--radius-md);padding:12px;">
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-medium truncate">${C.escapeHtml(org.orgName)}</div>
                  <div class="text-xs text-muted">${org.orgRole} · ${zh ? `${org.workspaceCount} 个工作区` : `${org.workspaceCount} workspaces`}</div>
                </div>
                <button type="button" class="btn btn-primary btn-sm" data-action="choose-org" data-org="${org.orgId}">${C.t("cloud.chooseSelect")}</button>
              </div>
            `
              )
              .join("")}
          </div>
          ${offlineBtn(C.t("cloud.orgOfflineHint"))}
          <div class="flex items-center justify-between text-xs text-muted">
            <span>${zh ? `已以 ${S.cloudUser.displayName} 登录` : `Signed in as ${S.cloudUser.displayName}`}</span>
            <button type="button" class="btn btn-ghost btn-xs" data-action="cloud-sign-out">${C.icon("logOut")} ${C.t("ai.signOut")}</button>
          </div>
        </div>
      `
    } else if (v === "unaffiliated") {
      body = `
        <div class="flex-col gap-4">
          <div>
            <div class="auth-heading">
              <div class="auth-heading-icon">${C.icon("cloud")}</div>
              <h1 style="margin:0;font-size:18px;font-weight:600;">${C.t("cloud.unaffiliatedTitle")}</h1>
            </div>
            <p class="text-sm text-muted mt-2" style="margin-bottom:0;">${C.t("cloud.unaffiliatedDesc")}</p>
          </div>
          <form class="flex-col gap-2" data-action="cloud-redeem-inv">
            <div class="text-sm font-medium">${C.t("cloud.invTitle")}</div>
            <label class="field-label text-xs" style="margin:0;">${C.t("cloud.invToken")}</label>
            <input class="input input-sm" placeholder="${zh ? "粘贴令牌" : "Paste the token"}" />
            <button type="submit" class="btn btn-primary btn-sm">${C.t("cloud.invJoin")}</button>
          </form>
          <form class="flex-col gap-2 border-t pt-4" data-action="cloud-claim-org">
            <div class="text-sm font-medium">${C.t("cloud.claimTitle")}</div>
            <p class="text-xs text-muted" style="margin:0;">${C.t("cloud.claimDesc")}</p>
            <label class="field-label text-xs" style="margin:0;">${C.t("cloud.claimCred")}</label>
            <input type="password" class="input input-sm" placeholder="${zh ? "粘贴凭据" : "Paste the credential"}" />
            <label class="field-label text-xs" style="margin:0;">${C.t("cloud.claimOrg")}</label>
            <input class="input input-sm" placeholder="Acme" />
            <button type="submit" class="btn btn-outline btn-sm">${C.t("cloud.claimSubmit")}</button>
          </form>
          ${offlineBtn(C.t("cloud.orgOfflineHint"))}
          <div class="flex items-center justify-between text-xs text-muted">
            <span>${zh ? `已以 ${S.cloudUser.displayName} 登录` : `Signed in as ${S.cloudUser.displayName}`}</span>
            <button type="button" class="btn btn-ghost btn-xs" data-action="cloud-sign-out">${C.icon("logOut")} ${C.t("ai.signOut")}</button>
          </div>
        </div>
      `
    } else if (v === "invitation-failed") {
      body = `
        <div class="flex-col gap-3 gap-highlight">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("mailWarning")}</div>
            <h1 style="margin:0;font-size:18px;font-weight:600;">${zh ? "邀请未能接受" : "The invitation was not accepted"} ${C.gapPin("G15")}</h1>
          </div>
          <p class="text-sm text-muted" style="margin:0;">${zh ? "你仍登录在当前组织中。可以再次尝试接受邀请，或继续使用当前组织。（注：若遇离线后恢复联网，当前门禁不会自动续接挂起邀请 G15）" : "You are still signed in to your current organization. Try the invitation again, or continue where you were."}</p>
          <button type="button" class="btn btn-secondary w-full" data-action="set-cloud-screen-view" data-view="choose">${zh ? "重试" : "Try again"}</button>
          <button type="button" class="btn btn-ghost w-full" data-action="cloud-continue-offline">${zh ? "继续使用当前组织" : "Continue to my current organization"}</button>
        </div>
      `
    } else {
      body = `
        <div class="flex-col gap-3">
          <div class="auth-heading">
            <div class="auth-heading-icon">${C.icon("wifiOff")}</div>
            <h1 style="margin:0;font-size:18px;font-weight:600;">${C.t("cloud.unavailableTitle")}</h1>
          </div>
          <p class="text-sm text-muted" style="margin:0;">${C.t("cloud.unavailableBody", { baseUrl: "https://cognia.acme.internal" })}</p>
          <button type="button" class="btn btn-secondary w-full" data-action="set-cloud-screen-view" data-view="sign-in">${zh ? "重试" : "Try again"}</button>
          ${offlineBtn(C.t("cloud.orgOfflineHint"))}
        </div>
      `
    }

    return `
      <div class="flex-col flex-1 min-w-0" style="height:100%;overflow:hidden;">
        <!-- Sub-toolbar to inspect all 10 CloudSignInScreen views & G2/G15/G16 -->
        <div class="flex flex-wrap items-center justify-between gap-2" style="padding:8px 16px;border-bottom:1px solid var(--border);background:var(--sidebar);">
          <div class="flex flex-wrap items-center gap-1">
            <span class="text-11 text-muted font-medium" style="margin-right:4px;">CloudSignInScreen:</span>
            ${[
              ["official", zh ? "官方登录 ④" : "Official ④"],
              ["sign-in", zh ? "自托管组织" : "Self-Hosted"],
              ["awaiting-code", zh ? "粘贴回调码" : "Awaiting Code"],
              ["signing-in", zh ? "登录中" : "Signing In"],
              ["choose", zh ? "多组织选择" : "Choose Org"],
              ["unaffiliated", zh ? "邀请 / 认领" : "Unaffiliated"],
              ["invitation-failed", zh ? "邀请失败 G15" : "Invite Failed"],
              ["unavailable", zh ? "服务不可达" : "Unavailable"],
            ]
              .map(
                ([id, lbl]) => `
              <button type="button" class="btn btn-xs ${v === id ? "btn-primary" : "btn-ghost"}" data-action="set-cloud-screen-view" data-view="${id}">${lbl}</button>
            `
              )
              .join("")}
          </div>
          <div class="flex flex-wrap items-center gap-1-5">
            <button type="button" class="btn btn-xs ${S.cloudScreenError === "g2" ? "btn-destructive" : "btn-outline"}" data-action="toggle-g2-error">
              ${zh ? "触发 G2 换人报错" : "Toggle G2 Error"}
            </button>
            <button type="button" class="btn btn-xs btn-outline" data-action="cycle-cloud-reauth">
              reauth: ${S.cloudScreenReauth || "none"}
            </button>
          </div>
        </div>

        <div class="fullscreen-center">
          <div class="auth-column">
            ${body}
            ${
              S.cloudScreenError === "g2"
                ? `
              <div class="alert alert-destructive gap-highlight">
                <div class="flex items-center justify-between gap-2">
                  <span>${C.t("cloud.g2Error")}</span>
                  ${C.gapPin("G2")}
                </div>
              </div>
            `
                : S.cloudScreenError === "g16"
                  ? `
              <div class="alert alert-destructive gap-highlight">
                <div class="flex items-center justify-between gap-2">
                  <span>${zh ? "登录未完成：Sign-in popup cancelled（自托管取消误报失败）" : "Sign-in did not complete: Sign-in popup cancelled"}</span>
                  ${C.gapPin("G16")}
                </div>
              </div>
            `
                  : ""
            }
          </div>
        </div>
      </div>
    `
  }

  function renderLockAndGateView() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const acc = C.getActiveAccount()
    const lv = S.lockView
    const runtimeBadge =
      S.platform === "desktop"
        ? C.t("gate.badgeDesktop")
        : S.platform === "mobile"
          ? C.t("gate.badgeMobile")
          : C.t("gate.badgeBrowser")

    const stages = [
      zh ? "校验密码" : "Checking your password",
      zh ? "准备本设备" : "Preparing this device",
      zh ? "打开账户数据库" : "Opening your account database",
      zh ? "进入工作区" : "Entering your workspace",
    ]

    let cardBody = ""

    if (lv === "first-run") {
      cardBody = `
        <div class="auth-heading">
          <div class="auth-heading-icon">${C.icon("userRound")}</div>
          <div>
            <h1 style="margin:0;font-size:18px;font-weight:600;">${C.t("gate.firstRunTitle")}</h1>
            <p class="text-xs text-muted" style="margin:2px 0 0;">${C.t("gate.firstRunDesc")}</p>
          </div>
        </div>
        <form class="flex-col gap-3" data-action="first-run-create">
          <div>
            <label class="field-label">${zh ? "账户名称" : "Account name"}</label>
            <input class="input input-lg" value="Alice" />
          </div>
          <div>
            <label class="field-label">${zh ? "密码" : "Password"}</label>
            <input id="fr-pw" type="password" class="input input-lg" value="Cognia#2026!" />
          </div>
          <button type="submit" class="btn btn-primary btn-lg w-full">${zh ? "创建账户" : "Create account"}</button>
        </form>
      `
    } else if (lv === "first-run-recovery") {
      cardBody = `
        <div>
          <h1 style="margin:0;font-size:18px;font-weight:600;">${C.t("gate.recoveryTitle")}</h1>
          <p class="text-sm text-muted mt-1" style="margin-bottom:0;">${C.t("gate.recoverySaveDesc")}</p>
          <p class="text-xs text-muted mt-2" style="margin-bottom:0;">${C.t("gate.recoveryDistinction")}</p>
        </div>
        <code class="surface-muted font-mono text-sm" style="word-break:break-all;user-select:all;padding:14px;">VLT-88F2-A91C-44D0-7E3B-902A-C18F-55E1</code>
        <div class="grid-2" style="gap:8px;">
          <button type="button" class="btn btn-outline btn-sm" data-action="copy-text" data-text="VLT-88F2-A91C-44D0-7E3B-902A-C18F-55E1">${C.icon("copy")} ${zh ? "复制恢复密钥" : "Copy recovery key"}</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="download-local-rk">${C.icon("download")} ${zh ? "下载 .txt" : "Download .txt"}</button>
        </div>
        <label class="flex items-center gap-2 text-xs" style="cursor:pointer;">
          <input type="checkbox" ${S.firstRunRecoveryAck ? "checked" : ""} data-action="toggle-fr-ack" />
          <span>${C.t("gate.recoverySavedCheck")}</span>
        </label>
        <button type="button" class="btn btn-primary btn-lg w-full" ${!S.firstRunRecoveryAck ? "disabled" : ""} data-action="first-run-continue">${zh ? "继续 → 第 2 步云账号登录" : "Continue → Step 2 Cloud Sign-in"}</button>
      `
    } else if (lv === "storage-unsupported") {
      cardBody = `
        <div class="alert alert-destructive">
          <div class="alert-title">${C.icon("alertTriangle")} ${zh ? "无法打开本机数据" : "Local data cannot be opened"}</div>
          <p class="text-xs" style="margin:4px 0;">${zh ? "本机数据由另一个版本的应用写入。密码没有问题，但在重置本机数据之前没有可解锁的内容。重置只会删除本机的这份副本，已备份或已同步到其他设备的数据不受影响。" : "The data on this device was written by a different version of the app. Resetting deletes this device's local copy. Backups and other devices are not affected."}</p>
          <div class="mt-2">
            <button type="button" class="btn btn-destructive btn-sm" data-action="reset-local-storage">${zh ? "重置本机数据" : "Reset local data"}</button>
          </div>
        </div>
      `
    } else {
      // Unlock screen: header + password / quick / recovery
      const init = acc ? acc.displayName.slice(0, 2).toUpperCase() : "?"
      cardBody = `
        <div class="flex-col gap-3" style="align-items:center;text-align:center;">
          <span class="badge badge-secondary" style="font-size:11px;">${C.icon("shieldCheck")} ${runtimeBadge}</span>
          <span class="avatar" style="width:56px;height:56px;background:${acc ? acc.color : "#6366f1"};font-size:18px;">${C.escapeHtml(init)}</span>
          <div>
            <div class="text-xs text-muted">${C.t("gate.welcomeBack")}</div>
            <h1 style="margin:2px 0 0;font-size:19px;font-weight:600;">${C.t("gate.unlockTitle", { name: acc ? acc.displayName : "Account" })}</h1>
          </div>
          ${
            S.accounts.length > 1
              ? `
            <select class="select select-sm" data-action="quick-switch-account">
              ${S.accounts.map((a) => `<option value="${a.id}" ${a.id === S.activeAccountId ? "selected" : ""}>${C.escapeHtml(a.displayName)}</option>`).join("")}
            </select>
          `
              : ""
          }
        </div>

        ${
          S.lockHostPaused && S.platform === "desktop"
            ? `
          <div class="alert alert-warning text-xs">${C.t("gate.hostPaused")}</div>
        `
            : ""
        }

        ${
          S.lockAutoUnlockFail
            ? `
          <div class="alert alert-warning text-xs">
            <div class="alert-title">${zh ? "未能自动解锁" : "Couldn’t unlock automatically"}</div>
            <div>${zh ? "在本设备上找不到已保存的密码，已关闭自动解锁。请输入密码继续。" : "The saved password was not found on this device, so automatic unlock was turned off. Enter your password to continue."}</div>
          </div>
        `
            : ""
        }

        ${
          lv === "quick"
            ? `
          <div class="flex-col gap-3">
            <div class="flex justify-center gap-1-5">
              ${["pin", "pattern", "passkey", "biometric"]
                .map(
                  (m) => `
                <button type="button" class="btn btn-xs ${S.lockQuickMethod === m ? "btn-primary" : "btn-outline"}" data-action="set-lock-quick-method" data-method="${m}">${m}</button>
              `
                )
                .join("")}
            </div>
            ${
              S.lockQuickMethod === "pin"
                ? `
              <div class="flex-col gap-2">
                <div class="pin-dots">
                  ${[0, 1, 2, 3, 4, 5].map((i) => `<span class="pin-dot ${i < S.lockPinDigits.length ? "filled" : ""}"></span>`).join("")}
                </div>
                <div class="pin-grid">
                  ${["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"]
                    .map(
                      (k) => `
                    <button type="button" class="pin-key" data-action="pin-key" data-key="${k}">${k}</button>
                  `
                    )
                    .join("")}
                </div>
                <button type="button" class="btn btn-primary btn-sm w-full mt-1" ${S.lockPinDigits.length < 4 ? "disabled" : ""} data-action="simulate-unlock">${C.t("gate.unlockAccount")}</button>
              </div>
            `
                : S.lockQuickMethod === "pattern"
                  ? `
              <div class="flex-col gap-2">
                <div class="pattern-grid">
                  ${[0, 1, 2, 3, 4, 5, 6, 7, 8]
                    .map((n) => {
                      const idx = S.lockPatternNodes.indexOf(n)
                      return `<button type="button" class="pattern-node ${idx >= 0 ? "selected" : ""}" data-action="pattern-node" data-node="${n}">${idx >= 0 ? idx + 1 : ""}</button>`
                    })
                    .join("")}
                </div>
                <div class="flex justify-between gap-2">
                  <button type="button" class="btn btn-ghost btn-xs" data-action="pattern-clear">${zh ? "重新绘制" : "Start over"}</button>
                  <button type="button" class="btn btn-primary btn-sm" ${S.lockPatternNodes.length < 4 ? "disabled" : ""} data-action="simulate-unlock">${C.t("gate.unlockAccount")}</button>
                </div>
              </div>
            `
                  : `
              <div class="flex-col gap-2" style="text-align:center;">
                <p class="text-xs text-muted" style="margin:0;">${S.lockQuickMethod === "passkey" ? (zh ? "使用已登记的本地 WebAuthn PRF 通行密钥解锁" : "Unlock with enrolled local WebAuthn PRF passkey") : zh ? "验证指纹或面容，以在本设备上解锁此账户" : "Authenticate with biometrics to unlock on this device"}</p>
                <button type="button" class="btn btn-primary btn-lg w-full" data-action="simulate-unlock">${C.icon("fingerprint")} ${S.lockQuickMethod === "passkey" ? (zh ? "使用通行密钥解锁" : "Unlock with passkey") : zh ? "使用生物识别解锁" : "Unlock with biometrics"}</button>
              </div>
            `
            }
            <button type="button" class="btn btn-ghost btn-sm w-full" data-action="set-lock-view" data-view="password">${zh ? "改用密码" : "Use password instead"}</button>
          </div>
        `
            : lv === "recovery"
              ? `
          <form class="flex-col gap-3" data-action="simulate-unlock">
            <p class="text-xs text-muted gap-highlight" style="margin:0;padding:4px;">${C.t("gate.recoveryDesc")} ${C.gapPin("G10")}</p>
            <div>
              <label class="field-label text-xs">${zh ? "恢复密钥" : "Recovery key"}</label>
              <input class="input font-mono" placeholder="VLT-XXXX-XXXX-..." />
            </div>
            <div>
              <label class="field-label text-xs">${zh ? "新密码" : "New password"}</label>
              <input type="password" class="input" placeholder="••••••••" />
            </div>
            <div>
              <label class="field-label text-xs">${zh ? "确认新密码" : "Confirm new password"}</label>
              <input type="password" class="input" placeholder="••••••••" />
            </div>
            <button type="submit" class="btn btn-primary btn-lg w-full">${C.t("gate.recoveryAction")}</button>
            <button type="button" class="btn btn-ghost btn-sm w-full" data-action="set-lock-view" data-view="password">${C.t("gate.backToPassword")}</button>
          </form>
        `
              : `
          <form class="flex-col gap-3" data-action="simulate-unlock">
            <div>
              <label class="field-label">${C.t("gate.passwordLabel")}</label>
              <div style="position:relative;">
                <input type="${S.lockPasswordVisible ? "text" : "password"}" class="input input-lg" style="padding-right:40px;" value="••••••••••••" />
                <button type="button" class="btn btn-ghost btn-icon-sm" style="position:absolute;right:8px;top:50%;transform:translateY(-50%);" data-action="toggle-lock-pw-vis">
                  ${C.icon(S.lockPasswordVisible ? "eyeOff" : "eye")}
                </button>
              </div>
              ${S.lockCapsLock ? `<p class="text-xs text-warning mt-1" style="margin-bottom:0;">${zh ? "大写锁定已开启" : "Caps Lock is on"}</p>` : ""}
            </div>

            ${
              S.platform === "desktop"
                ? `
              <label class="surface-muted flex items-start gap-2-5" style="gap:10px;cursor:pointer;">
                <input type="checkbox" ${S.lockRemember ? "checked" : ""} data-action="toggle-lock-remember" style="margin-top:3px;" />
                <span class="min-w-0">
                  <span class="text-sm font-medium" style="display:block;">${C.t("gate.rememberLabel")}</span>
                  <span class="text-xs text-muted">${C.t("gate.rememberHelp")}</span>
                </span>
              </label>
            `
                : ""
            }

            <button type="submit" class="btn btn-primary btn-lg w-full" ${S.lockSubmittingStage >= 0 ? "disabled" : ""}>
              ${S.lockSubmittingStage >= 0 ? `${C.icon("spinner")} ${C.t("gate.unlocking")}` : C.t("gate.unlockAccount")}
            </button>

            <div class="flex items-center justify-between text-xs">
              <button type="button" class="btn btn-link text-xs text-muted" data-action="set-lock-view" data-view="recovery">${C.t("gate.useRecoveryKey")}</button>
              <button type="button" class="btn btn-link text-xs text-muted" data-action="set-lock-view" data-view="quick">${zh ? "快速解锁 (PIN/图案/通行密钥)" : "Quick unlock"}</button>
            </div>
          </form>
        `
        }

        ${
          S.lockSubmittingStage >= 0
            ? `
          <ol class="surface-muted flex-col gap-1-5 text-xs" style="list-style:none;margin:0;padding:12px;">
            ${stages
              .map(
                (st, idx) => `
              <li class="flex items-center gap-2 ${idx < S.lockSubmittingStage ? "text-muted" : idx === S.lockSubmittingStage ? "font-medium" : "text-muted"}" style="${idx > S.lockSubmittingStage ? "opacity:0.55;" : ""}">
                ${idx < S.lockSubmittingStage ? C.icon("check") : idx === S.lockSubmittingStage ? C.icon("spinner") : `<span style="width:12px;height:12px;border-radius:9999px;border:1.5px solid currentColor;display:inline-block;"></span>`}
                <span>${st}</span>
              </li>
            `
              )
              .join("")}
          </ol>
        `
            : ""
        }

        ${
          S.lockWatchdog !== "none"
            ? `
          <div class="alert alert-warning text-xs">
            <div class="alert-title">${C.icon("alertTriangle")} ${S.lockWatchdog === "stuck" ? (zh ? "耗时明显超出正常范围（32 秒）" : "This is taking much longer than usual (32s)") : zh ? "仍在处理（9 秒）" : "Still working (9s)"}</div>
            <p style="margin:2px 0 0;">${S.lockWatchdog === "stuck" ? (zh ? "可能有本应用的另一个窗口仍占用着数据库。请关闭其他窗口或标签页后重新加载。" : "Another window of this app may still be holding the database open. Close any other windows or tabs, then reload.") : zh ? "锁定之后重新打开账户数据库需要一点时间。数据不会丢失，解锁仍在继续。" : "Reopening your account database after a lock takes a moment. Nothing is lost."}</p>
            ${
              S.lockWatchdog === "stuck"
                ? `
              <div class="flex flex-wrap gap-2 mt-2">
                <button type="button" class="btn btn-outline btn-xs" data-action="lock-reset-demo">${zh ? "不再等待" : "Stop waiting"}</button>
                <button type="button" class="btn btn-outline btn-xs" data-action="copy-text" data-text="stage=opening-database elapsedMs=32104">${zh ? "复制详情" : "Copy details"}</button>
                <button type="button" class="btn btn-outline btn-xs" data-action="lock-reset-demo">${zh ? "重新加载窗口" : "Reload window"}</button>
              </div>
            `
                : ""
            }
          </div>
        `
            : ""
        }
      `
    }

    return `
      <div class="flex-col flex-1 min-w-0" style="height:100%;overflow:hidden;">
        <div class="flex flex-wrap items-center justify-between gap-2" style="padding:8px 16px;border-bottom:1px solid var(--border);background:var(--sidebar);">
          <div class="flex flex-wrap items-center gap-1">
            <span class="text-11 text-muted font-medium" style="margin-right:4px;">AccountGate / LockScreen:</span>
            ${[
              ["password", zh ? "密码解锁" : "Password"],
              ["quick", zh ? "快速解锁" : "Quick Unlock"],
              ["recovery", zh ? "恢复密钥解锁 G10" : "Recovery G10"],
              ["storage-unsupported", zh ? "存储版本不兼容" : "Storage Mismatch"],
              ["first-run", zh ? "首次创建 (1/2)" : "First-Run (1/2)"],
              ["first-run-recovery", zh ? "保存本地恢复密钥" : "Save Vault Key"],
            ]
              .map(
                ([id, lbl]) => `
              <button type="button" class="btn btn-xs ${lv === id ? "btn-primary" : "btn-ghost"}" data-action="set-lock-view" data-view="${id}">${lbl}</button>
            `
              )
              .join("")}
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <button type="button" class="btn btn-xs btn-outline" data-action="cycle-lock-watchdog">watchdog: ${S.lockWatchdog}</button>
            <button type="button" class="btn btn-xs btn-outline" data-action="toggle-lock-autofail">autoUnlockFail: ${S.lockAutoUnlockFail ? "on" : "off"}</button>
          </div>
        </div>

        <div class="fullscreen-center">
          <div class="lock-card">
            ${cardBody}
          </div>
        </div>
      </div>
    `
  }

  window.COGNIA_VIEWS_AUTH = {
    renderCloudSignInView,
    renderLockAndGateView,
  }
})()
