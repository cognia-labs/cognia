/* ==========================================================================
   Views: AccountManageDialog + All 4 Manage Tabs (Profile / Security /
          Identity / Danger zone) + CloudDeploymentCard + QuickUnlockSettings
   Exact replica of components/account/account-manage-dialog.tsx & manage/*
   ========================================================================== */

;(function () {
  "use strict"
  const C = window.COGNIA

  function renderStrengthMeter(pw) {
    if (!pw) return ""
    const { score, label } = C.passwordStrength(pw)
    return `
      <div>
        <div class="strength-bars">
          ${[1, 2, 3, 4].map((n) => `<div class="strength-bar ${score >= n ? "s" + score : ""}"></div>`).join("")}
        </div>
        <div class="text-11 text-muted mt-1">${label}</div>
      </div>
    `
  }

  function renderProfileTab(acc) {
    const initials = acc.displayName.trim().slice(0, 2).toUpperCase() || "?"
    return `
      <div class="flex-col gap-4" data-testid="account-profile-tab">
        <div class="flex-col gap-2">
          <span class="field-label" style="margin:0;">${C.t("am.avatarHeading")} ${C.gapPin("G9")}</span>
          <div class="flex items-center gap-4">
            <span class="avatar" style="width:64px;height:64px;background:${acc.color};font-size:20px;">${C.escapeHtml(initials)}</span>
            <div class="flex-col gap-1-5">
              <button type="button" class="btn btn-outline btn-sm" data-action="open-avatar-crop">${C.icon("imagePlus")} ${C.t("sp.avatarUpload")}</button>
              <span class="text-xs text-muted">${C.t("sp.avatarHint")}</span>
            </div>
          </div>
        </div>
        <hr class="sep" />
        <div class="flex-col gap-2">
          <label class="field-label" style="margin:0;" for="acc-edit-name">${C.t("am.editDisplayNameLabel")}</label>
          <div class="flex items-center gap-2">
            <input id="acc-edit-name" class="input" value="${C.escapeHtml(acc.displayName)}" />
            <button type="button" class="btn btn-primary btn-sm" data-action="save-account-name" data-id="${acc.id}">${C.t("am.save")}</button>
          </div>
        </div>
        <hr class="sep" />
        <dl class="grid-2 text-xs text-muted" style="margin:0;">
          <div>
            <dt class="font-medium" style="color:var(--foreground);opacity:0.75;">${C.t("am.createdAtLabel")}</dt>
            <dd style="margin:2px 0 0;">${acc.createdAt}</dd>
          </div>
          <div>
            <dt class="font-medium" style="color:var(--foreground);opacity:0.75;">${C.t("am.updatedAtLabel")}</dt>
            <dd style="margin:2px 0 0;">${acc.updatedAt}</dd>
          </div>
        </dl>
      </div>
    `
  }

  function renderQuickUnlockSettings(acc) {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const enrolled = acc.quickUnlock || []
    const available =
      S.platform === "mobile" ? ["pin", "pattern", "biometric"] : ["pin", "pattern", "passkey"]
    const mIcon = {
      pin: "keyRound",
      pattern: "grid",
      passkey: "fingerprint",
      biometric: "fingerprint",
    }
    const mLabel = {
      pin: zh ? "PIN 码" : "PIN",
      pattern: zh ? "图案" : "Pattern",
      passkey: zh ? "通行密钥" : "Passkey",
      biometric: zh ? "指纹 / 面容识别" : "Fingerprint / Face ID",
    }
    const pwReady = S.quickUnlockPassword.length > 0
    const draft = S.quickUnlockDraft

    return `
      <section class="flex-col gap-3" data-testid="quick-unlock-settings">
        <div>
          <div class="text-sm font-medium">${C.t("am.quickUnlockTitle")} ${C.gapPin("G5")}</div>
          <p class="text-xs text-muted" style="margin:2px 0 0;">${C.t("am.quickUnlockDesc")}</p>
        </div>

        ${
          enrolled.length === 0
            ? `<p class="text-xs text-muted" style="margin:0;">${C.t("am.quickUnlockNone")}</p>`
            : `<div class="flex-col gap-1-5">
              ${enrolled
                .map(
                  (e) => `
                <div class="flex items-center justify-between gap-2" style="padding:6px 0;">
                  <div>
                    <div class="flex items-center gap-1-5 text-xs font-medium">${C.icon(mIcon[e.method])} ${mLabel[e.method]}</div>
                    <div class="text-11 ${e.lockedOut ? "text-destructive" : "text-muted"} flex items-center gap-1">
                      ${e.lockedOut ? `${C.icon("alertTriangle")} ${C.t("am.quickUnlockLockedOut")}` : `${C.icon("check")} ${C.t("am.quickUnlockActive")}`}
                    </div>
                  </div>
                  <div class="flex items-center gap-1">
                    ${e.lockedOut ? `<button type="button" class="btn btn-outline btn-xs" ${!pwReady ? "disabled" : ""} data-action="qu-reenable" data-id="${acc.id}" data-method="${e.method}">${zh ? "重新启用" : "Re-enable"}</button>` : ""}
                    <button type="button" class="btn btn-ghost btn-icon-sm" data-action="qu-remove" data-id="${acc.id}" data-method="${e.method}" title="Remove">${C.icon("trash")}</button>
                  </div>
                </div>
              `
                )
                .join("")}
            </div>`
        }

        <div>
          <label class="field-label text-xs" for="qu-pw">${C.t("am.quickUnlockPasswordLabel")}</label>
          <input id="qu-pw" type="password" class="input input-sm" value="${C.escapeHtml(S.quickUnlockPassword)}" placeholder="••••••••" data-bind="quickUnlockPassword" />
          <p class="field-hint">${C.t("am.quickUnlockPasswordHint")}</p>
        </div>

        ${
          !draft
            ? `
          <div class="flex flex-wrap gap-2">
            ${available
              .map((m) => {
                const already = enrolled.some((e) => e.method === m)
                return `
                <button type="button" class="btn btn-outline btn-sm" ${!pwReady ? "disabled" : ""} data-action="qu-start-enroll" data-method="${m}">
                  ${C.icon(mIcon[m])} ${already ? (zh ? `更换${mLabel[m]}` : `Replace ${mLabel[m]}`) : zh ? `添加${mLabel[m]}` : `Add ${mLabel[m]}`}
                </button>
              `
              })
              .join("")}
          </div>
        `
            : `
          <div class="surface-muted flex-col gap-3">
            <div class="text-xs text-muted">
              ${
                draft.kind === "pin"
                  ? zh
                    ? "设置一个 6 位 PIN 码"
                    : "Choose a 6-digit PIN"
                  : draft.kind === "pattern"
                    ? zh
                      ? "绘制解锁图案（至少 4 个点）"
                      : "Draw a pattern (at least 4 points)"
                    : draft.kind === "passkey"
                      ? zh
                        ? "设备将要求你确认（WebAuthn PRF 本地通行密钥，与云恢复通行密钥分开）。"
                        : "Your device will ask you to confirm (local WebAuthn PRF passkey — separate from cloud recovery passkey)."
                      : zh
                        ? "使用指纹或面容保护本设备上的解锁密钥。"
                        : "Use fingerprint or Face ID to protect an unlock key on this device."
              }
            </div>
            ${
              draft.kind === "pin"
                ? `
              <div class="flex items-center gap-2">
                <input id="qu-pin-input" type="password" maxlength="8" class="input input-sm font-mono" placeholder="135790" style="max-width:160px;" />
                <button type="button" class="btn btn-primary btn-sm" data-action="qu-commit" data-id="${acc.id}" data-method="pin">${zh ? "确认添加 PIN" : "Save PIN"}</button>
              </div>
            `
                : `
              <div>
                <button type="button" class="btn btn-primary btn-sm" data-action="qu-commit" data-id="${acc.id}" data-method="${draft.kind}">
                  ${C.icon(mIcon[draft.kind])} ${zh ? `完成设置 ${mLabel[draft.kind]}` : `Create ${mLabel[draft.kind]}`}
                </button>
              </div>
            `
            }
            <div>
              <button type="button" class="btn btn-ghost btn-xs" data-action="qu-cancel">${C.t("am.cancel")}</button>
            </div>
          </div>
        `
        }
      </section>
    `
  }

  function renderSecurityTab(acc) {
    const S = C.STATE
    const isDesktop = S.platform === "desktop"
    const isUnlocked = S.unlockedAccountId === acc.id
    const isActive = S.activeAccountId === acc.id
    const opensWithoutPrompt = acc.deviceManaged || acc.rememberOnDevice
    const zh = S.locale === "zh-CN"

    return `
      <div class="flex-col gap-4" data-testid="account-security-tab">
        ${
          isDesktop && !isUnlocked
            ? `
          <div class="flex-col gap-1-5">
            <div class="text-sm font-medium">${acc.deviceManaged ? C.t("am.setPasswordHeading") : C.t("am.changePasswordHeading")}</div>
            <p class="text-sm text-muted" style="margin:0;">${C.t("am.unlockProfileToManageSecurity")}</p>
          </div>
        `
            : `
          <form class="flex-col gap-2" data-action="change-password-form">
            <div class="text-sm font-medium">${acc.deviceManaged ? C.t("am.setPasswordHeading") : C.t("am.changePasswordHeading")}</div>
            ${
              acc.deviceManaged
                ? `<p class="text-xs text-muted" style="margin:0;">${C.t("am.deviceProtectionHelp")}</p>`
                : `
              <label class="field-label text-xs" style="margin:4px 0 0;">${C.t("am.currentPasswordLabel")}</label>
              <input type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.currentPasswordLabel"))}" />
            `
            }
            <label class="field-label text-xs" style="margin:4px 0 0;">${C.t("am.changeNewPasswordLabel")}</label>
            <input id="sec-new-pw" type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.changeNewPasswordLabel"))}" data-action="preview-strength" />
            <div id="sec-pw-meter"></div>
            <label class="field-label text-xs" style="margin:4px 0 0;">${C.t("am.confirmNewPasswordLabel")}</label>
            <input type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.confirmNewPasswordLabel"))}" />
            <div class="mt-1">
              <button type="submit" class="btn btn-outline btn-sm">${acc.deviceManaged ? C.t("am.setPassword") : C.t("am.changePassword")}</button>
            </div>
          </form>
        `
        }

        ${
          !acc.deviceManaged && isUnlocked
            ? `
          <hr class="sep" />
          <form class="flex-col gap-2" data-action="rotate-local-rk">
            <div class="text-sm font-medium">${C.t("am.replaceRecoveryKeyHeading")} ${C.gapPin("G10")}</div>
            <p class="text-xs text-muted" style="margin:0;">${C.t("am.replaceRecoveryKeyHelp")}</p>
            <label class="field-label text-xs" style="margin:4px 0 0;">${C.t("am.replaceRecoveryKeyPasswordLabel")}</label>
            <input type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.currentPasswordLabel"))}" />
            <div class="mt-1">
              <button type="submit" class="btn btn-outline btn-sm">${C.icon("keyRound")} ${C.t("am.replaceRecoveryKeyAction")}</button>
            </div>
          </form>
        `
            : ""
        }

        ${
          !acc.deviceManaged
            ? `
          <hr class="sep" />
          ${
            isDesktop
              ? `
            <div class="flex-col gap-2">
              <div class="surface-muted flex items-center justify-between gap-3">
                <div class="min-w-0">
                  <div class="text-xs font-medium">${C.t("am.rememberOnDeviceLabel")}</div>
                  <div class="text-11 text-muted">${acc.rememberOnDevice ? C.t("am.rememberOnDeviceOnHelp") : C.t("am.rememberOnDeviceOffHelp")}</div>
                </div>
                <button type="button" class="switch" role="switch" aria-checked="${acc.rememberOnDevice || S.rememberConfirmOpen}" data-action="toggle-remember-device" data-id="${acc.id}"><span class="switch-thumb"></span></button>
              </div>
              ${
                S.rememberConfirmOpen && !acc.rememberOnDevice
                  ? `
                <form class="flex-col gap-2" data-action="confirm-remember-device" data-id="${acc.id}">
                  <label class="field-label text-xs" style="margin:0;">${C.t("am.rememberOnDevicePasswordLabel")}</label>
                  <input type="password" class="input input-sm" placeholder="••••••••" />
                  <div class="flex gap-2">
                    <button type="submit" class="btn btn-primary btn-sm">${C.t("am.rememberOnDeviceConfirm")}</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-remember-device">${C.t("am.cancel")}</button>
                  </div>
                </form>
              `
                  : ""
              }
            </div>
          `
              : ""
          }

          ${isUnlocked ? renderQuickUnlockSettings(acc) : ""}

          ${
            isActive
              ? `
            <hr class="sep" />
            <div class="flex-col gap-2">
              <div class="text-sm font-medium">${C.t("am.sessionSecurityHeading")} ${opensWithoutPrompt ? C.gapPin("G10") : ""}</div>
              ${
                opensWithoutPrompt
                  ? `
                <p class="text-11 text-muted" style="margin:0;">${C.t("am.sessionSecurityRememberedHelp")}</p>
              `
                  : `
                <div class="flex items-center justify-between gap-3" style="padding:4px 0;">
                  <div>
                    <div class="text-xs font-medium">${C.t("am.autoLockLabel")}</div>
                    <div class="text-11 text-muted">${C.t("am.autoLockHelp")}</div>
                  </div>
                  <select class="select select-sm" data-action="set-autolock">
                    ${[0, 5, 15, 30, 60].map((m) => `<option value="${m}" ${S.autoLockMinutes === m ? "selected" : ""}>${m === 0 ? C.t("am.autoLockOff") : zh ? `${m} 分钟` : `${m} min`}</option>`).join("")}
                  </select>
                </div>
                <div class="surface-muted flex items-center justify-between gap-2">
                  <div>
                    <div class="text-xs font-medium">${C.t("am.lockNowLabel")}</div>
                    <div class="text-11 text-muted">${C.t("am.lockNowHelp")}</div>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm" data-action="lock-now">${C.icon("lockKeyhole")} ${C.t("am.lockNow")}</button>
                </div>
              `
              }
            </div>
          `
              : ""
          }
        `
            : ""
        }
      </div>
    `
  }

  function renderCloudDeploymentCard() {
    const S = C.STATE
    const official = S.deploymentMode === "official"
    const stored = S.storedGateway
    const zh = S.locale === "zh-CN"

    return `
      <div class="flex-col gap-3" data-testid="cloud-deployment-card">
        <p class="text-xs text-muted" style="margin:0;">${C.t("ai.depDesc")}</p>

        ${
          official && !stored
            ? `
          <div style="border:1px solid var(--border);border-radius:var(--radius-md);padding:12px;" class="flex-col gap-1">
            <div class="flex items-center gap-2 text-sm font-medium">
              ${C.t("ai.depOfficialTitle")}
              <span class="badge badge-secondary">${C.t("ai.depDefault")}</span>
            </div>
            <p class="text-xs text-muted" style="margin:2px 0 0;">${C.t("ai.depOfficialDesc", { issuer: "id.cognia.app" })}</p>
            <div class="text-xs font-medium mt-2">${C.t("ai.depSelfHostedHeading")}</div>
          </div>
        `
            : ""
        }

        ${
          stored && !S.deploymentEditing
            ? `
          <div class="flex-col gap-3">
            <dl class="dl-kv text-xs">
              <dt>${zh ? "网关" : "Gateway"}</dt>
              <dd class="font-mono">${C.escapeHtml(stored.baseUrl)}</dd>
              ${stored.fingerprint ? `<dt>${zh ? "指纹" : "Fingerprint"}</dt><dd class="font-mono">${C.escapeHtml(stored.fingerprint)}</dd>` : ""}
            </dl>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-ghost btn-sm" data-action="dep-edit">${C.t("ai.depChange")}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="dep-forget">${C.icon("trash")} ${C.t("ai.depUseOfficial")}</button>
            </div>
          </div>
        `
            : `
          <div class="flex-col gap-3">
            <div>
              <label class="field-label text-xs">${C.t("ai.depUrl")}</label>
              <input class="input input-sm" value="${C.escapeHtml(S.deploymentDraftUrl)}" placeholder="https://cognia.example.com" data-bind="deploymentDraftUrl" />
            </div>
            <div>
              <label class="field-label text-xs">${C.t("ai.depFp")}</label>
              <input class="input input-sm font-mono" value="${C.escapeHtml(S.deploymentDraftFp)}" placeholder="SHA-256, 64 hex characters" data-bind="deploymentDraftFp" />
              <p class="field-hint">${C.t("ai.depFpHint")}</p>
            </div>
            ${
              S.deploymentCheckResult
                ? `
              <div style="border:1px solid var(--border);border-radius:var(--radius-md);padding:10px;" class="text-xs flex-col gap-1">
                <div class="font-medium">${S.deploymentCheckResult === "ready" ? (zh ? "此部署可以登录" : "This deployment accepts sign-in") : zh ? "无法读取此部署" : "Could not read this deployment"}</div>
                ${
                  S.deploymentCheckResult === "ready"
                    ? `
                  <dl class="dl-kv text-xs">
                    <dt>${zh ? "登录方式" : "Sign in with"}</dt><dd>${zh ? "飞书, GitHub, Logto" : "Feishu, GitHub, Logto"}</dd>
                    <dt>${zh ? "协作服务" : "Collaboration"}</dt><dd class="font-mono">https://collab.acme.internal</dd>
                    <dt>${zh ? "加入策略" : "Join policy"}</dt><dd class="font-mono">invite_only</dd>
                  </dl>
                `
                    : `<div class="text-destructive">${zh ? "连接超时，请检查网关地址。" : "Connection timed out."}</div>`
                }
              </div>
            `
                : ""
            }
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-outline btn-sm" data-action="dep-check">${C.icon("searchCheck")} ${C.t("ai.depCheck")}</button>
              ${S.deploymentCheckResult === "ready" ? `<button type="button" class="btn btn-primary btn-sm" data-action="dep-use">${C.icon("cloud")} ${C.t("ai.depUse")}</button>` : ""}
              ${stored ? `<button type="button" class="btn btn-ghost btn-sm" data-action="dep-cancel">${C.t("am.cancel")}</button>` : ""}
            </div>
          </div>
        `
        }
      </div>
    `
  }

  function renderOfficialAccountAccess() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const pinned = S.serviceVersion === "pinned-8dccf4d"

    return `
      <section class="flex-col gap-3 ${pinned ? "gap-highlight" : ""}" style="border:1px solid var(--border);border-radius:var(--radius-lg);padding:12px;" data-testid="official-account-access">
        <div class="flex items-center justify-between gap-2">
          <div class="text-sm font-medium flex items-center gap-1">${C.t("ai.accessTitle")} ${C.gapPin("G4")}</div>
          <div class="flex items-center gap-1-5">
            <button type="button" class="btn btn-ghost btn-xs" data-action="toggle-service-version" title="Switch identity-server version">
              ${pinned ? "8dccf4d (404)" : "7e48c82 (200)"}
            </button>
            <button type="button" class="btn btn-ghost btn-xs" data-action="refresh-access">${C.t("ai.accessRefresh")}</button>
          </div>
        </div>

        ${
          pinned
            ? `
          <p class="text-xs text-destructive" style="margin:0;">${C.t("ai.accessUnsupported")}</p>
        `
            : `
          <p class="text-xs text-muted" style="margin:0;">${C.t("ai.accessHint")}</p>
          <div class="flex-col gap-2 text-xs">
            ${S.cloudSessions
              .map(
                (row) => `
              <div class="flex items-start justify-between gap-2" style="padding-bottom:8px;border-bottom:1px solid var(--border-subtle);">
                <div class="min-w-0">
                  <div class="font-medium">${C.escapeHtml(row.userAgent)}</div>
                  <div class="text-11 text-muted">${zh ? `登录于 ${row.createdAt}` : `Signed in ${row.createdAt}`}</div>
                  <div class="text-11 text-muted">${zh ? `最近活跃于 ${row.lastActiveAt}` : `Last active ${row.lastActiveAt}`} · ${zh ? `到期于 ${row.expiresAt}` : `Expires ${row.expiresAt}`}</div>
                </div>
                ${
                  row.current
                    ? `<span class="text-xs font-medium" style="white-space:nowrap;">${C.t("ai.accessCurrent")}</span>`
                    : `<button type="button" class="btn btn-outline btn-xs" data-action="access-ask-end" data-id="${row.id}">${C.t("ai.accessEnd")}</button>`
                }
              </div>
            `
              )
              .join("")}
          </div>
          ${
            S.cloudSessions.some((r) => !r.current)
              ? `
            <div><button type="button" class="btn btn-outline btn-sm" data-action="access-ask-others">${C.t("ai.accessOthers")}</button></div>
          `
              : ""
          }

          <div class="text-sm font-medium mt-1 flex items-center gap-1">${C.t("ai.accessRecovery")} ${C.gapPin("G5")}</div>
          <p class="text-xs text-muted" style="margin:0;">${C.t("ai.accessExplain")}</p>
          <div class="flex-col gap-1-5 text-xs">
            ${S.recoveryPasskeys
              .map(
                (pk) => `
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="font-medium">${C.escapeHtml(pk.name)}</div>
                  <div class="text-11 text-muted">${pk.createdAt}</div>
                </div>
                <button type="button" class="btn btn-ghost btn-xs" data-action="access-remove-pk" data-id="${pk.id}">${C.t("ai.remove")}</button>
              </div>
            `
              )
              .join("")}
          </div>
          <div><button type="button" class="btn btn-outline btn-sm" data-action="access-enroll-pk">${C.t("ai.accessEnroll")}</button></div>

          ${
            S.accessConfirm
              ? `
            <div class="surface-muted flex-col gap-2 text-xs">
              <div>${C.escapeHtml(S.accessConfirm.label)}</div>
              <div class="flex gap-2">
                <button type="button" class="btn btn-destructive btn-xs" data-action="access-confirm-run">${zh ? "确认" : "Confirm"}</button>
                <button type="button" class="btn btn-outline btn-xs" data-action="access-confirm-cancel">${C.t("am.cancel")}</button>
              </div>
            </div>
          `
              : ""
          }

          <details class="text-xs">
            <summary class="font-medium" style="cursor:pointer;">${C.t("ai.accessHistory")}</summary>
            <ol class="flex-col gap-1 mt-2" style="padding-left:16px;margin:6px 0 0;">
              ${S.cloudActivity
                .map(
                  (it) => `
                <li class="flex justify-between gap-2">
                  <span>${it.kind === "signedIn" ? (zh ? "已登录" : "Signed in") : it.kind === "passkeyAdded" ? (zh ? "已添加账号恢复通行密钥" : "Recovery passkey added") : zh ? "已退出登录" : "Login ended"}</span>
                  <span class="text-muted">${it.at}</span>
                </li>
              `
                )
                .join("")}
            </ol>
          </details>
        `
        }
      </section>
    `
  }

  function renderOfficialLinkedIdentities() {
    const S = C.STATE
    const linked = S.linkedProviders
    const canUnlink = linked.length > 1
    const addable = S.availableProviders.filter((p) => !linked.includes(p))

    return `
      <section class="flex-col gap-2-5 border-t pt-4" data-testid="official-linked-identities">
        <div>
          <div class="flex items-center gap-1-5 text-xs font-medium text-muted">${C.icon("link")} ${C.t("ai.linkedTitle")} ${C.gapPin("G8")}</div>
          <p class="text-11 text-muted" style="margin:2px 0 0;">${C.t("ai.linkedDesc")}</p>
        </div>
        <div class="flex-col gap-1-5">
          ${linked
            .map(
              (p) => `
            <div class="flex items-center justify-between gap-2" style="border:1px solid var(--border);border-radius:var(--radius-md);padding:6px 10px;">
              <span class="flex items-center gap-2 text-sm font-medium">${C.brandIcon(p)} ${C.t("providers." + p)}</span>
              ${
                canUnlink
                  ? `<button type="button" class="btn btn-ghost btn-xs" data-action="unlink-provider" data-provider="${p}">${C.icon("trash")} ${C.t("ai.remove")}</button>`
                  : `<span class="badge badge-secondary">${C.t("ai.onlyMethod")}</span>`
              }
            </div>
          `
            )
            .join("")}
        </div>
        ${!canUnlink ? `<p class="text-11 text-muted" style="margin:0;">${C.t("ai.lastMethodHint")}</p>` : ""}
        ${
          addable.length > 0
            ? `
          <div class="flex flex-wrap gap-1-5 mt-1">
            ${addable
              .map(
                (p) => `
              <button type="button" class="btn btn-outline btn-sm" data-action="link-provider" data-provider="${p}">
                ${C.brandIcon(p)} ${C.t("ai.addProvider", { provider: C.t("providers." + p) })}
              </button>
            `
              )
              .join("")}
          </div>
        `
            : ""
        }
      </section>
    `
  }

  function renderOfficialAccountDeletion() {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const st = S.deletionStatus
    const pinned = S.serviceVersion === "pinned-8dccf4d"

    return `
      <section class="flex-col gap-2 border-t pt-4 ${st === "confirming" ? "gap-highlight" : ""}" data-testid="official-account-deletion">
        <div class="text-xs font-medium text-muted flex items-center gap-1">${C.t("ai.delTitle")} ${C.gapPin("G6")}</div>

        ${S.deletionError ? `<div class="alert alert-destructive text-xs">${C.escapeHtml(S.deletionError)}</div>` : ""}

        ${
          st === "purging"
            ? `
          <p class="text-sm text-muted" style="margin:0;">${C.t("ai.delPurging")}</p>
        `
            : st === "pending"
              ? `
          <div class="flex-col gap-2">
            <p class="text-sm" style="margin:0;">${C.t("ai.delPending", { date: S.deletionPurgeDate })}</p>
            <div><button type="button" class="btn btn-outline btn-sm" data-action="del-cancel">${C.icon("undo")} ${C.t("ai.delCancel")}</button></div>
          </div>
        `
              : st === "confirming"
                ? `
          <div class="flex-col gap-2">
            <p class="text-sm" style="margin:0;">${C.t("ai.delConfirmBody", { days: S.deletionCoolingDays })}</p>
            <p class="text-xs text-muted" style="margin:0;">${C.t("ai.delConfirmLocal")}</p>
            ${pinned ? `<div class="alert alert-warning text-xs">${zh ? "对照提示 (G6)：客户端确认的是 30 天，但锁定服务 8dccf4d 配置为 7 天且忽略 expectedCoolingOffDays 直接返回 200！" : "G6 Contrast: UI confirms 30 days, but pinned service 8dccf4d is configured for 7 days and ignores expectedCoolingOffDays (returns 200)!"}</div>` : ""}
            <div><button type="button" class="btn btn-outline btn-sm" data-action="goto-route" data-route="settings-data">${C.icon("archive")} ${C.t("ai.delBackup")}</button></div>
            <div class="flex flex-wrap gap-2 mt-1">
              <button type="button" class="btn btn-destructive btn-sm" data-action="del-confirm">${C.t("ai.delConfirmBtn")}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="del-back">${zh ? "返回" : "Back"}</button>
            </div>
          </div>
        `
                : `
          <div class="flex-col gap-2">
            <p class="text-xs text-muted" style="margin:0;">${C.t("ai.delDesc", { days: S.deletionCoolingDays })}</p>
            <div><button type="button" class="btn btn-destructive btn-sm" data-action="del-start">${C.icon("trash")} ${C.t("ai.delBtn")}</button></div>
          </div>
        `
        }
      </section>
    `
  }

  function renderAccountIdentityTab(acc) {
    const S = C.STATE
    const zh = S.locale === "zh-CN"
    const isServed = acc.id === S.activeAccountId
    const official = S.deploymentMode === "official"
    const st = S.cloudStatus
    const active = st === "active"
    const canSignOut = st === "active" || st === "offline" || st === "error"
    const canSignIn =
      st === "signed-out" ||
      st === "reauth-required" ||
      st === "error" ||
      (active && S.cloudUser.foreignSession)

    const stateLabel = {
      active: C.t("ai.stateActive"),
      "reauth-required": C.t("ai.stateReauth"),
      offline: C.t("ai.stateOffline"),
      error: C.t("ai.stateError"),
    }

    return `
      <div class="flex-col gap-4" data-testid="account-identity-tab">
        <!-- Interactive Cloud State Switcher for Prototype Review -->
        <div class="surface-muted flex flex-wrap items-center justify-between gap-2" style="padding:7px 10px;">
          <span class="text-11 text-muted font-medium">${zh ? "模拟云会话 5 态：" : "Simulate 5 Cloud States:"}</span>
          <div class="flex flex-wrap gap-1">
            ${["signed-out", "active", "reauth-required", "offline", "error"]
              .map(
                (cs) => `
              <button type="button" class="btn btn-xs ${S.cloudStatus === cs ? "btn-primary" : "btn-ghost"}" style="height:22px;padding:0 7px;font-size:11px;" data-action="set-cloud-status" data-status="${cs}">${cs}</button>
            `
              )
              .join("")}
            <button type="button" class="btn btn-xs btn-outline" style="height:22px;padding:0 7px;font-size:11px;" data-action="toggle-deployment-mode">${official ? (zh ? "切到自托管组织" : "Switch to Org") : zh ? "切到官方个人" : "Switch to Official"}</button>
          </div>
        </div>

        <div>
          <div class="flex items-center gap-2 text-sm font-medium">
            ${C.icon("cloud")} ${official ? C.t("ai.officialTitle") : C.t("ai.title")}
          </div>
          <p class="text-xs text-muted" style="margin:2px 0 0;">${official ? C.t("ai.officialDescription") : C.t("ai.description")}</p>
        </div>

        ${
          official
            ? `
          <div class="surface-dashed flex-col gap-1 text-11 text-muted">
            <p style="margin:0;">${C.t("ai.layerLocal")}</p>
            <p style="margin:0;">${C.t("ai.layerCloud")} ${C.gapPin("G5")}</p>
            <p style="margin:0;">${C.t("ai.layerSync")}</p>
            ${active ? `<p style="margin:0;">${C.t("ai.layerSession")}</p>` : ""}
          </div>
        `
            : ""
        }

        ${
          active
            ? `
          <dl class="dl-kv text-sm">
            <dt>${C.t("ai.person")}</dt>
            <dd class="truncate">${C.escapeHtml(S.cloudUser.displayName)} (${C.escapeHtml(S.cloudUser.email)})</dd>
            ${
              official
                ? `
              <dt>${C.t("ai.linked")}</dt>
              <dd class="text-xs">${S.linkedProviders.map((p) => C.t("providers." + p)).join(", ")}</dd>
            `
                : `
              <dt>${C.t("ai.organization")}</dt>
              <dd class="font-mono text-xs">${C.escapeHtml((S.cloudOrgs.find((o) => o.orgId === S.cloudUser.orgId) || {}).orgName || S.cloudUser.orgId)}</dd>
              <dt>${C.t("ai.role")}</dt>
              <dd class="text-xs">${S.cloudUser.orgRole}</dd>
            `
            }
            <dt>${C.t("ai.session")}</dt>
            <dd class="text-xs">
              <span class="badge badge-secondary">${C.t("ai.stateActive")}</span>
              <span class="text-muted" style="margin-left:4px;">${zh ? `${S.cloudUser.expiresAt} 过期` : `Expires ${S.cloudUser.expiresAt}`}</span>
            </dd>
          </dl>
        `
            : `
          <p class="text-sm text-muted" style="margin:0;">
            ${st === "signed-out" ? C.t("ai.signedOut") : stateLabel[st]}
          </p>
        `
        }

        ${!isServed ? `<p class="text-xs text-muted" style="margin:0;">${C.t("ai.signInOtherProfile")}</p>` : ""}
        ${active && S.cloudUser.foreignSession ? `<p class="text-xs text-muted" style="margin:0;">${C.t("ai.foreignSession")}</p>` : ""}

        ${
          active && !official
            ? `
          <section class="flex-col gap-2">
            <div class="text-xs font-medium text-muted">${C.t("ai.memberships")}</div>
            <div class="flex-col gap-1-5">
              ${S.cloudOrgs
                .map(
                  (org) => `
                <div class="flex items-center gap-2 text-sm">
                  <span class="min-w-0 flex-1 truncate">${C.escapeHtml(org.orgName)}</span>
                  ${
                    org.orgId === S.cloudUser.orgId
                      ? `<span class="badge badge-secondary">${C.t("ai.current")}</span>`
                      : `<button type="button" class="btn btn-outline btn-xs" ${!isServed ? "disabled" : ""} data-action="switch-org" data-org="${org.orgId}">${C.t("ai.switchOrg")}</button>`
                  }
                </div>
              `
                )
                .join("")}
            </div>
          </section>
        `
            : ""
        }

        <div class="flex flex-wrap gap-2">
          ${
            canSignIn
              ? `
            <button type="button" class="btn btn-primary btn-sm" ${!isServed ? "disabled" : ""} data-action="open-cloud-signin">
              ${C.icon("logIn")} ${C.t("ai.signIn")}
            </button>
          `
              : ""
          }
          ${
            canSignOut
              ? `
            <button type="button" class="btn btn-outline btn-sm" ${!isServed ? "disabled" : ""} data-action="cloud-sign-out">
              ${C.icon("logOut")} ${C.t("ai.signOut")}
            </button>
            <button type="button" class="btn btn-ghost btn-xs text-destructive" data-action="simulate-g14" title="Simulate G14 partial sign-out">
              ${zh ? "复现 G14（退出写绑定失败）" : "Simulate G14"}
            </button>
          `
              : ""
          }
          ${
            canSignIn
              ? `
            <button type="button" class="btn btn-ghost btn-xs text-destructive" data-action="simulate-g13" title="Simulate G13 partial sign-in">
              ${zh ? "复现 G13（登录缓存失败）" : "Simulate G13"}
            </button>
          `
              : ""
          }
        </div>

        ${isServed && official && active ? renderOfficialAccountAccess() : ""}
        ${isServed && official && active ? renderOfficialLinkedIdentities() : ""}
        ${isServed && official && active ? window.COGNIA_VIEWS_SYNC.renderAccountSyncSection(S.cloudUser.email) : ""}
        ${isServed && official && active ? renderOfficialAccountDeletion() : ""}

        ${
          isServed
            ? `
          <section class="flex-col gap-2 border-t pt-4">
            <div class="text-xs font-medium text-muted">${official ? C.t("ai.selfHosted") : C.t("ai.deploymentSection")}</div>
            ${renderCloudDeploymentCard()}
          </section>
        `
            : ""
        }
      </div>
    `
  }

  function renderDangerTab(acc) {
    const S = C.STATE
    const isLast = S.accounts.length <= 1
    const nameMatches = S.dangerTyped.trim() === acc.displayName.trim()

    return `
      <div class="flex-col gap-3" data-testid="account-danger-tab">
        <div style="border:1px solid var(--destructive-border);background:var(--destructive-soft);border-radius:var(--radius-md);padding:14px;">
          <div class="text-sm font-medium text-destructive">${C.t("am.deleteHeading")}</div>
          <p class="text-xs text-muted" style="margin:4px 0 0;">${isLast ? C.t("am.deleteBlockedLast") : C.t("am.deleteHelp")}</p>

          ${
            S.dangerPhase === "scheduled"
              ? `
            <div class="flex items-center justify-between gap-2 mt-3">
              <span class="text-xs text-muted">${C.t("am.deleteScheduledInline")}</span>
              <button type="button" class="btn btn-secondary btn-sm" data-action="danger-undo">${C.icon("undo")} ${C.t("am.undo")}</button>
            </div>
          `
              : S.dangerPhase === "confirming"
                ? `
            <div class="flex-col gap-2 mt-3">
              <label class="text-xs text-muted" for="danger-confirm-inp">${C.t("am.deleteConfirmPrompt", { name: acc.displayName })}</label>
              <input id="danger-confirm-inp" class="input input-sm" value="${C.escapeHtml(S.dangerTyped)}" placeholder="${C.escapeHtml(C.t("am.deleteConfirmPlaceholder"))}" data-bind="dangerTyped" />
              <div class="flex gap-2">
                <button type="button" class="btn btn-destructive btn-sm" ${isLast || !nameMatches ? "disabled" : ""} data-action="danger-schedule" data-id="${acc.id}">${C.icon("trash")} ${C.t("am.confirmDelete")}</button>
                <button type="button" class="btn btn-ghost btn-sm" data-action="danger-undo">${C.t("am.cancel")}</button>
              </div>
            </div>
          `
                : `
            <button type="button" class="btn btn-outline btn-sm mt-3" ${isLast ? "disabled" : ""} data-action="danger-start">${C.icon("trash")} ${C.t("am.delete")}</button>
          `
          }
        </div>
      </div>
    `
  }

  function renderAccountManageDialog() {
    const S = C.STATE
    if (!S.manageDialogOpen) return ""
    const needle = S.manageSearch.trim().toLowerCase()
    const sorted = [...S.accounts].sort((a, b) => a.displayName.localeCompare(b.displayName))
    const filtered = needle
      ? sorted.filter((a) => a.displayName.toLowerCase().includes(needle))
      : sorted
    const selected = C.getSelectedManageAccount()

    const statusOf = (acc) =>
      acc.id === S.activeAccountId
        ? "active"
        : acc.id === S.unlockedAccountId
          ? "unlocked"
          : "locked"
    const statusLabel = {
      active: C.t("am.statusActive"),
      unlocked: C.t("am.statusUnlocked"),
      locked: C.t("am.statusLocked"),
    }
    const statusBadge = {
      active: "badge-secondary",
      unlocked: "badge-success",
      locked: "badge-outline",
    }

    return `
      <div class="modal-backdrop" data-action="close-manage-backdrop">
        <div class="modal-card" data-testid="account-manage-dialog">
          <button type="button" class="modal-close" data-action="close-manage-dialog" aria-label="Close">${C.icon("x")}</button>
          <div class="modal-header">
            <h3 class="modal-title">${C.t("am.title")}</h3>
            <p class="modal-desc">${C.t("am.description")}</p>
          </div>
          <div class="modal-body">
            <div class="manage-grid">
              <!-- Left Master Column: AccountList + Create Form -->
              <div class="manage-list-col">
                <div style="position:relative;">
                  <span style="position:absolute;left:9px;top:50%;transform:translateY(-50%);color:var(--muted-foreground);width:14px;height:14px;display:inline-flex;">${C.icon("search")}</span>
                  <input class="input input-sm" style="padding-left:30px;" value="${C.escapeHtml(S.manageSearch)}" placeholder="${C.escapeHtml(C.t("am.searchPlaceholder"))}" data-bind="manageSearch" />
                </div>

                ${
                  !S.manageCreateOpen
                    ? `
                  <button type="button" class="btn btn-outline btn-sm w-full" data-action="toggle-create-account">
                    ${C.icon("plus")} ${C.t("am.newAccount")}
                  </button>
                `
                    : `
                  <form class="flex-col gap-2" style="border:1px solid var(--border);border-radius:var(--radius-md);padding:10px;" data-action="submit-create-account">
                    <div class="text-xs font-medium">${C.t("am.createHeading")}</div>
                    <label class="text-11 font-medium">${C.t("am.newDisplayNameLabel")}</label>
                    <input id="new-acc-name" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.newDisplayNamePlaceholder"))}" />
                    <label class="text-11 font-medium">${C.t("am.newPasswordLabel")}</label>
                    <input id="new-acc-pw" type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.newPasswordPlaceholder"))}" />
                    <div class="flex justify-end gap-1-5 mt-1">
                      <button type="button" class="btn btn-ghost btn-xs" data-action="toggle-create-account">${C.t("am.cancel")}</button>
                      <button type="submit" class="btn btn-primary btn-xs">${C.icon("plus")} ${C.t("am.createAccount")}</button>
                    </div>
                  </form>
                `
                }

                <div class="flex-col gap-1">
                  ${filtered
                    .map((acc) => {
                      const st = statusOf(acc)
                      const init = acc.displayName.trim().slice(0, 2).toUpperCase() || "?"
                      return `
                      <button type="button" class="account-row-btn ${selected && selected.id === acc.id ? "selected" : ""}" data-action="select-manage-account" data-id="${acc.id}">
                        <span class="avatar" style="width:28px;height:28px;background:${acc.color};font-size:11px;">${C.escapeHtml(init)}</span>
                        <span class="min-w-0 flex-1">
                          <span class="text-sm truncate" style="display:block;">${C.escapeHtml(acc.displayName)}</span>
                          <span class="text-11 text-muted truncate" style="display:block;">${C.t("am.createdAtShort", { date: acc.createdAt })}</span>
                        </span>
                        <span class="badge ${statusBadge[st]}" style="font-size:10px;">${statusLabel[st]}</span>
                      </button>
                    `
                    })
                    .join("")}
                </div>
              </div>

              <!-- Right Detail Column: AccountDetail -->
              <div class="manage-detail-col">
                ${
                  selected
                    ? (() => {
                        const st = statusOf(selected)
                        const isActive = st === "active"
                        const init = selected.displayName.trim().slice(0, 2).toUpperCase() || "?"
                        return `
                    <div class="flex-col gap-4">
                      <div class="flex items-center gap-2-5" style="gap:10px;">
                        <span class="avatar" style="width:36px;height:36px;background:${selected.color};font-size:13px;">${C.escapeHtml(init)}</span>
                        <div class="min-w-0 flex-1">
                          <div class="text-sm font-semibold truncate">${C.escapeHtml(selected.displayName)}</div>
                          <div class="text-11 text-muted">${statusLabel[st]}</div>
                        </div>
                        ${
                          isActive
                            ? `<span class="flex items-center gap-1 text-xs font-medium" style="white-space:nowrap;">${C.icon("check")} ${C.t("am.activeAccountLabel")}</span>`
                            : S.manageSwitchPromptId !== selected.id
                              ? `<button type="button" class="btn btn-primary btn-sm" data-action="begin-switch-account" data-id="${selected.id}">${C.t("am.switchToAccount")}</button>`
                              : ""
                        }
                      </div>

                      ${
                        S.manageSwitchPromptId === selected.id
                          ? `
                        <form class="flex-col gap-2" style="border:1px solid var(--border);border-radius:var(--radius-md);padding:12px;" data-action="confirm-switch-account" data-id="${selected.id}">
                          <label class="field-label text-xs" style="margin:0;">${C.t("am.switchPasswordLabel")}</label>
                          <input type="password" class="input input-sm" placeholder="${C.escapeHtml(C.t("am.switchPasswordPlaceholder"))}" />
                          <div class="flex justify-end gap-2">
                            <button type="button" class="btn btn-ghost btn-xs" data-action="cancel-switch-account">${C.t("am.cancel")}</button>
                            <button type="submit" class="btn btn-primary btn-xs">${C.t("am.confirmSwitch")}</button>
                          </div>
                        </form>
                      `
                          : ""
                      }

                      <div class="tabs-list">
                        ${["profile", "security", "identity", "danger"]
                          .map(
                            (tb) => `
                          <button type="button" class="tabs-trigger ${S.manageTab === tb ? "active" : ""}" data-action="set-manage-tab" data-tab="${tb}">
                            ${C.t(tb === "profile" ? "am.tabProfile" : tb === "security" ? "am.tabSecurity" : tb === "identity" ? "am.tabIdentity" : "am.tabDanger")}
                          </button>
                        `
                          )
                          .join("")}
                      </div>

                      <div>
                        ${
                          S.manageTab === "profile"
                            ? renderProfileTab(selected)
                            : S.manageTab === "security"
                              ? renderSecurityTab(selected)
                              : S.manageTab === "identity"
                                ? renderAccountIdentityTab(selected)
                                : renderDangerTab(selected)
                        }
                      </div>
                    </div>
                  `
                      })()
                    : ""
                }
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  }

  window.COGNIA_VIEWS_MANAGE = {
    renderStrengthMeter,
    renderAccountManageDialog,
    renderAccountIdentityTab,
    renderCloudDeploymentCard,
  }
})()
