/* ==========================================================================
   Surface 3: Unified Cloud Sign-In — ALL 6 Login Modes x 4 Platform Transports
   ========================================================================== */
;(function () {
  "use strict"
  const { SVG, STATE, esc, activeProfile, providerName, providerIcon } = window.R

  function parseCb(raw) {
    const v = raw.trim()
    if (!v) return null
    if (/^(cognia:\/\/|https?:\/\/).*(code=|state=)/i.test(v)) return "url"
    if (/^[A-Za-z0-9_\-]{12,}$/.test(v)) return "code"
    return "invalid"
  }

  function renderServerBar() {
    const S = STATE
    const s = S.server
    const inPicker = S.signInView === "server-picker"
    const dot =
      S.signInView === "unavailable"
        ? "dot-error"
        : s.kind === "offline-build"
          ? "dot-offline"
          : s.kind === "official"
            ? "dot-official"
            : "dot-custom"

    return `
      <div class="server-bar">
        <div class="flex items-center gap-2 min-w-0 flex-1">
          <span class="status-dot ${dot}"></span>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1-5 text-xs font-semibold">
              <span class="truncate">${esc(s.name)}</span>
              <span class="badge badge-muted" style="font-size:10px;">${s.kind === "official" ? "默认官方" : s.kind === "offline-build" ? "纯离线构建" : "企业自托管"}</span>
            </div>
            <div class="text-11 text-muted font-mono truncate">${esc(s.host)}</div>
          </div>
        </div>
        ${
          inPicker
            ? `<button type="button" class="btn btn-outline btn-xs" data-action="signin-view" data-view="signin">${SVG.arrowLeft} 返回登录</button>`
            : `<button type="button" class="btn btn-outline btn-xs" data-action="signin-view" data-view="server-picker" ${S.signInView === "handoff" ? "disabled" : ""}>${SVG.arrowLeftRight} 切换服务器</button>`
        }
      </div>
    `
  }

  function renderFooterProfileAndOffline() {
    const S = STATE
    const prof = activeProfile()
    return `
      <div class="auth-footer">
        <button type="button" class="btn btn-ghost btn-xs" style="padding:0 6px;" data-action="toggle-prof-menu">
          <span class="avatar" style="width:18px;height:18px;background:${prof.color};font-size:10px;">${esc(prof.name.slice(0, 1).toUpperCase())}</span>
          <span>档案：${esc(prof.name)}</span>
          ${SVG.chevronDown}
        </button>
        ${
          S.profileMenuOpen
            ? `
          <div class="profile-popover">
            <div class="text-11 text-muted" style="padding:4px 8px;">云端身份将绑定到此本地档案</div>
            ${S.profiles
              .map(
                (p) => `
              <button type="button" class="btn btn-ghost btn-sm w-full" style="justify-content:flex-start;" data-action="pick-signin-profile" data-id="${p.id}">
                <span class="avatar" style="width:18px;height:18px;background:${p.color};font-size:10px;">${esc(p.name.slice(0, 1).toUpperCase())}</span>
                <span class="flex-1 truncate" style="text-align:left;">${esc(p.name)}</span>
                ${p.id === prof.id ? SVG.check : ""}
              </button>
            `
              )
              .join("")}
          </div>
        `
            : ""
        }
        <button type="button" class="btn btn-ghost btn-xs" style="color:var(--foreground);" data-action="goto-surface" data-surface="overview">
          ${SVG.wifiOff} 离线继续 ${SVG.arrowRight}
        </button>
      </div>
    `
  }

  function renderHandoffByTransport() {
    const S = STATE
    const tr = S.signInTransport
    const p = S.activeProvider
    const parsed = parseCb(S.callbackInput)

    // Transport 4: CLI / Headless Device Code Flow (RFC 8628)
    if (tr === "cli-device" || S.signInView === "device-code") {
      return `
        <div class="auth-body">
          <div style="text-align:center;">
            <h1>设备码授权（CLI / 无头服务器）</h1>
            <p class="lead">适用于 SSH 远程主机、Docker 容器或无本地浏览器的命令行环境（<code>cognia-agent logto login --device-code</code>）。</p>
          </div>
          <div class="device-code-box">
            <div class="text-11" style="color:#a1a1aa;">在任意手机或电脑浏览器打开验证页并输入以下 8 位设备码：</div>
            <div class="device-code-digits">WDJB-MJHT</div>
            <div class="text-xs font-mono" style="color:#e4e4e7;">https://${esc(S.server.host)}/device</div>
            <div class="flex justify-center gap-2 mt-1" style="justify-content:center;">
              <button type="button" class="btn btn-outline btn-xs" style="background:#27272a;color:#fff;border-color:#3f3f46;" data-action="toast" data-msg="已复制设备码 WDJB-MJHT">${SVG.copy} 复制设备码</button>
              <button type="button" class="btn btn-outline btn-xs" style="background:#27272a;color:#fff;border-color:#3f3f46;" data-action="toast" data-msg="已打开验证短链">${SVG.externalLink} 打开验证页</button>
            </div>
          </div>
          <div class="stepper">
            <div class="step-row active">${SVG.spinner} <span>等待你在浏览器确认授权（剩余 09:42）…</span></div>
            <div class="step-row"><span>②</span> <span>轮询颁发设备令牌并写入 CLI 独立凭据范围</span></div>
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn btn-primary btn-sm flex-1" data-action="sim-handoff-ok">模拟浏览器确认完成</button>
          </div>
        </div>
        <div class="auth-footer">
          <button type="button" class="btn btn-ghost btn-xs" data-action="signin-view" data-view="signin">${SVG.arrowLeft} 取消设备码登录</button>
        </div>
      `
    }

    // Transport 1b: Web Popup Blocked!
    if (tr === "web-blocked") {
      return `
        <div class="auth-body">
          <div class="handoff-bridge">
            <div class="bridge-tile cognia">C</div>
            <div class="bridge-dots"><span class="bridge-dot" style="background:var(--warning);opacity:1;"></span><span class="bridge-dot" style="background:var(--warning);opacity:1;"></span></div>
            <div class="bridge-tile">${providerIcon(p)}</div>
          </div>
          <div style="text-align:center;">
            <h1>浏览器拦截了 ${providerName(p)} 登录弹窗</h1>
            <p class="lead">Web 端通过独立弹窗返回 <code>/logto/callback</code>，无需手动粘贴回调码。请允许弹窗或改在当前页继续：</p>
          </div>
          <div class="alert alert-warning text-xs">
            <div class="font-semibold">检测到 window.open 被浏览器拦截</div>
            <div>点击下方按钮直接重新拉起弹窗（带用户手势激活），或直接在当前标签页完成跳转。</div>
          </div>
          <div class="flex-col gap-2">
            <button type="button" class="btn btn-primary btn-full" data-action="sim-handoff-ok">${SVG.externalLink} 重新弹出 ${providerName(p)} 登录窗口</button>
            <button type="button" class="btn btn-outline btn-full" data-action="sim-handoff-ok">改在当前标签页跳转登录</button>
          </div>
        </div>
        <div class="auth-footer">
          <button type="button" class="btn btn-ghost btn-xs" data-action="signin-view" data-view="signin">${SVG.arrowLeft} 取消并返回</button>
        </div>
      `
    }

    // Transport 3: Mobile Capacitor In-App Browser / App Jump + Claim Poll (NO manual URL paste!)
    if (tr === "mobile-inapp") {
      return `
        <div class="auth-body">
          <div class="handoff-bridge">
            <div class="bridge-tile cognia">C</div>
            <div class="bridge-dots"><span class="bridge-dot"></span><span class="bridge-dot"></span><span class="bridge-dot"></span></div>
            <div class="bridge-tile">${providerIcon(p)}</div>
          </div>
          <div style="text-align:center;">
            <h1>正在${p === "feishu" ? "飞书 App / 应用内浏览器" : "应用内浏览器"}中验证</h1>
            <p class="lead">手机端完成后将通过深链自动回到 Cognia；若系统未自动唤起，切回 App 后点下方按钮即可取回结果（无需手敲回调码）。</p>
          </div>
          <div class="stepper">
            <div class="step-row active">${SVG.spinner} <span>等待 ${providerName(p)} 完成授权并切回 Cognia</span></div>
            <div class="step-row"><span>②</span> <span>校验回调或通过 claim 接口取回凭据</span></div>
          </div>
          <div class="flex-col gap-2">
            <button type="button" class="btn btn-primary btn-full" data-action="sim-handoff-ok">${SVG.refresh} 我已完成授权，立即检查结果</button>
            <button type="button" class="btn btn-outline btn-full" data-action="toast" data-msg="已重新拉起应用内浏览器">${SVG.externalLink} 重新打开应用内浏览器</button>
          </div>
        </div>
        <div class="auth-footer">
          <button type="button" class="btn btn-ghost btn-xs" data-action="signin-view" data-view="signin">${SVG.arrowLeft} 取消并返回</button>
        </div>
      `
    }

    // Transport 1a (Web Popup Normal) & Transport 2 (Tauri Desktop Deep Link + Progressive Inline Fallback Paste)
    const isDesktop = tr === "desktop"
    return `
      <div class="auth-body">
        <div class="handoff-bridge">
          <div class="bridge-tile cognia">C</div>
          <div class="bridge-dots"><span class="bridge-dot"></span><span class="bridge-dot"></span><span class="bridge-dot"></span></div>
          <div class="bridge-tile">${providerIcon(p)}</div>
        </div>
        <div style="text-align:center;">
          <h1>${isDesktop ? `请在系统浏览器中完成 ${providerName(p)} 登录` : `请在弹出窗口中完成 ${providerName(p)} 登录`}</h1>
          <p class="lead">${isDesktop ? `授权完成后浏览器将通过 cognia:// 深链自动唤醒桌面应用。` : `授权完成后弹窗将自动关闭并返回当前页面。`}</p>
        </div>
        <div class="stepper">
          <div class="step-row active">${SVG.spinner} <span>① 在浏览器中授权 ${providerName(p)}（${esc(S.server.host)}）</span></div>
          <div class="step-row"><span>②</span> <span>校验 PKCE 回调与本地档案归属</span></div>
          <div class="step-row"><span>③</span> <span>建立会话并就绪同步 / 工作区上下文</span></div>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn btn-outline btn-sm flex-1" data-action="toast" data-msg="已重新打开浏览器">${SVG.externalLink} 重新打开</button>
          <button type="button" class="btn btn-outline btn-sm flex-1" data-action="toast" data-msg="已复制登录链接">${SVG.copy} 复制链接</button>
        </div>

        ${
          isDesktop
            ? `
          <div style="border:1px solid var(--border);border-radius:10px;overflow:hidden;background:var(--card-header);">
            <button type="button" class="btn btn-ghost btn-sm w-full" style="justify-content:space-between;height:38px;border-radius:0;" data-action="toggle-fallback">
              <span class="flex items-center gap-1-5 text-xs">${SVG.clipboard} 浏览器没有自动跳回？手动完成验证</span>
              ${SVG.chevronDown}
            </button>
            ${
              S.fallbackOpen
                ? `
              <div class="flex-col gap-2" style="padding:12px;border-top:1px solid var(--border);background:var(--card);">
                <div class="flex gap-2">
                  <input id="rd-cb-inp" class="input input-sm font-mono flex-1" value="${esc(S.callbackInput)}" placeholder="cognia://logto/callback?code=...&state=..." data-bind="callbackInput" />
                  <button type="button" class="btn btn-outline btn-sm" data-action="paste-sample-cb">${SVG.clipboard} 粘贴</button>
                </div>
                ${parsed === "url" ? `<div class="badge badge-success">${SVG.check} 已识别完整回调链接（含 code 与 state）</div>` : parsed === "invalid" ? `<div class="badge badge-destructive">格式无效，请粘贴完整回调链接</div>` : ""}
                <button type="button" class="btn btn-primary btn-sm w-full" ${parsed !== "url" && parsed !== "code" ? "disabled" : ""} data-action="sim-handoff-ok">验证并完成登录</button>
              </div>
            `
                : ""
            }
          </div>
        `
            : ""
        }
      </div>
      <div class="auth-footer">
        <button type="button" class="btn btn-ghost btn-xs" data-action="signin-view" data-view="signin">${SVG.arrowLeft} 取消并返回（静默复位 · 修 G16）</button>
        <button type="button" class="btn btn-outline btn-xs" data-action="sim-handoff-ok">模拟回调成功 →</button>
      </div>
    `
  }

  function renderSignInSurface() {
    const S = STATE
    const v = S.signInView
    const s = S.server
    const passkeyOn = s.kind === "official" && S.serviceVersion === "candidate-7e48c82"

    let body = ""
    if (v === "server-picker") {
      body = `
        <div class="auth-body">
          <div>
            <h1>选择登录模式与服务器</h1>
            <p class="lead">覆盖全部 6 种登录模式：官方云、企业自托管、手动 OIDC、设备码与纯离线模式。</p>
          </div>
          <div class="flex-col gap-2">
            <button type="button" class="btn btn-outline w-full" style="height:auto;padding:10px 12px;justify-content:space-between;" data-action="pick-srv-official">
              <span class="flex items-center gap-2">${SVG.cloud} <span style="text-align:left;"><b>① Cognia 官方云（默认）</b><br/><span class="text-11 text-muted">id.cognia.app · 个人账号与云同步</span></span></span>
              ${s.kind === "official" ? SVG.check : SVG.chevronRight}
            </button>
            <button type="button" class="btn btn-outline w-full" style="height:auto;padding:10px 12px;justify-content:space-between;" data-action="pick-srv-custom">
              <span class="flex items-center gap-2">${SVG.building} <span style="text-align:left;"><b>③ Acme AI Labs（企业自托管）</b><br/><span class="text-11 text-muted">cognia.acme.internal · 组织 SSO + 协作</span></span></span>
              ${s.kind === "custom" ? SVG.check : SVG.chevronRight}
            </button>
            <button type="button" class="btn btn-outline w-full" style="height:auto;padding:10px 12px;justify-content:space-between;" data-action="pick-srv-offline-build">
              <span class="flex items-center gap-2">${SVG.wifiOff} <span style="text-align:left;"><b>⑤ 纯本地离线构建</b><br/><span class="text-11 text-muted">关闭官方云开关 · 无组织网关时仅本地档案</span></span></span>
              ${s.kind === "offline-build" ? SVG.check : SVG.chevronRight}
            </button>
          </div>

          <div class="flex-col gap-2">
            <label class="field-label" style="margin:0;">连接新网关（自动探测 GET /api/auth/config）</label>
            <div class="flex gap-2">
              <input class="input input-sm font-mono flex-1" value="${esc(S.pickerUrl)}" />
              <button type="button" class="btn btn-outline btn-sm" data-action="pick-srv-custom">探测并连接</button>
            </div>
            <div class="alert alert-success text-xs">
              <div class="font-semibold">✓ 已验证多用户组织网关 · HTTPS</div>
              <div class="text-muted">支持：飞书、GitHub、Logto SSO · 策略：invite_only</div>
            </div>
            <button type="button" class="btn btn-ghost btn-xs" style="align-self:flex-start;" data-action="toggle-picker-adv">${SVG.sliders} 高级：④ 手动 OIDC 参数 / 自签名 SHA-256 指纹</button>
            ${
              S.pickerAdvanced
                ? `
              <div class="surface-muted flex-col gap-2">
                <input class="input input-sm font-mono" placeholder="SHA-256 指纹（64 位十六进制，仅自签名主机）" />
                <input class="input input-sm font-mono" placeholder="Issuer / Client ID / API Resource（手动 OIDC 调试）" />
              </div>
            `
                : ""
            }
          </div>
        </div>
      `
    } else if (v === "handoff" || v === "device-code") {
      body = renderHandoffByTransport()
    } else if (v === "conflict-g2") {
      body = `
        <div class="auth-body">
          <div class="alert alert-warning">
            <div class="font-semibold">此本地档案已归属另一位用户（修复 G2）</div>
            <div class="text-xs">本地档案「Alice Work」保留着 <b>Alice Chen</b> 的数据归属，新登录的 <b>Bob Lin</b> 不能接管这份数据。</div>
          </div>
          <div class="flex-col gap-2">
            <button type="button" class="btn btn-primary btn-full" data-action="goto-surface" data-surface="overview">为 Bob Lin 新建独立本地档案并进入</button>
            <button type="button" class="btn btn-outline btn-full" data-action="goto-surface" data-surface="overview">切换到已有的其他本地档案…</button>
            <button type="button" class="btn btn-ghost btn-full" data-action="signin-view" data-view="signin">改用 Alice Chen 原账号重新登录</button>
          </div>
        </div>
      `
    } else if (v === "choose-org") {
      body = `
        <div class="auth-body">
          <div><h1>选择要进入的组织</h1><p class="lead">你在 Acme 部署下属于 2 个组织，随时可在侧栏切换。</p></div>
          <button type="button" class="btn btn-outline w-full" style="height:auto;padding:11px 13px;justify-content:space-between;" data-action="goto-surface" data-surface="overview">
            <span style="text-align:left;"><b>Acme AI Labs</b><br/><span class="text-11 text-muted">Owner · 4 个工作区</span></span>${SVG.chevronRight}
          </button>
          <button type="button" class="btn btn-outline w-full" style="height:auto;padding:11px 13px;justify-content:space-between;" data-action="goto-surface" data-surface="overview">
            <span style="text-align:left;"><b>Cognia Design Guild</b><br/><span class="text-11 text-muted">Member · 2 个工作区</span></span>${SVG.chevronRight}
          </button>
        </div>
      `
    } else {
      // Main Sign-In view (Official / Self-Hosted / Offline Build)
      body = `
        <div class="auth-body">
          <div>
            <h1>${s.kind === "offline-build" ? "仅本地模式（未启用云服务）" : s.kind === "official" ? "登录 Cognia 账号" : `登录 ${esc(s.name)}`}</h1>
            <p class="lead">${
              s.kind === "offline-build"
                ? "当前构建关闭了官方个人账号开关。你可直接离线使用本地档案，或点右上角连接企业自托管部署。"
                : s.kind === "official"
                  ? "一个账号同步你在所有设备上的对话与设置。你的本地数据始终掌握在自己手中。"
                  : "使用组织共享身份登录，自动接入团队工作区与协作服务。"
            }</p>
          </div>

          ${
            s.kind !== "offline-build"
              ? `
            <div class="flex-col gap-2">
              ${s.providers
                .map(
                  (p, i) => `
                <button type="button" class="provider-btn ${s.kind === "custom" && i === 0 ? "primary" : ""}" data-action="start-login" data-provider="${p}">
                  ${providerIcon(p)} <span>使用 ${providerName(p)} 继续</span>
                  ${i === 0 ? `<span class="last-used">上次使用</span>` : ""}
                </button>
              `
                )
                .join("")}
              ${
                s.hasLogto
                  ? `
                <button type="button" class="provider-btn" data-action="start-login" data-provider="logto">
                  ${SVG.logIn} <span>使用企业 SSO / Logto 账号登录</span>
                </button>
              `
                  : ""
              }
            </div>

            ${
              passkeyOn
                ? `
              <div class="or-divider">或</div>
              <button type="button" class="btn btn-outline btn-full" data-action="start-login" data-provider="passkey">
                ${SVG.fingerprint} 使用账号恢复通行密钥登录（② 恢复模式 · G5 能力驱动）
              </button>
            `
                : ""
            }

            ${
              S.signInTransport === "cli-device"
                ? `
              <button type="button" class="btn btn-secondary btn-full" data-action="signin-view" data-view="device-code">
                ${SVG.terminal} 使用 8 位设备码登录（⑥ CLI / 无头服务器模式）
              </button>
            `
                : ""
            }
          `
              : `
            <button type="button" class="btn btn-primary btn-full" data-action="goto-surface" data-surface="overview">进入本地工作台</button>
            <button type="button" class="btn btn-outline btn-full" data-action="signin-view" data-view="server-picker">${SVG.building} 连接企业自托管服务器</button>
          `
          }
        </div>
        ${renderFooterProfileAndOffline()}
      `
    }

    return `
      <div class="auth-stage">
        <!-- Interactive Mode & Platform Transport Matrix Bar -->
        <div class="auth-subbar">
          <div class="flex flex-wrap items-center gap-1-5">
            <span class="text-11 text-muted font-semibold">4 端回调通道：</span>
            ${[
              ["desktop", "🖥 Tauri 桌面深链+粘贴"],
              ["web-popup", "🌐 Web 弹窗正常"],
              ["web-blocked", "🚫 Web 弹窗被拦截"],
              ["mobile-inapp", "📱 手机应用内/跳飞书"],
              ["cli-device", "⌨️ CLI 设备码"],
            ]
              .map(
                ([id, lbl]) => `
              <button type="button" class="btn btn-xs ${S.signInTransport === id ? "btn-primary" : "btn-outline"}" data-action="set-transport" data-tr="${id}">${lbl}</button>
            `
              )
              .join("")}
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <button type="button" class="btn btn-xs btn-outline" data-action="signin-view" data-view="server-picker">切服/6模式</button>
            <button type="button" class="btn btn-xs btn-outline" data-action="signin-view" data-view="conflict-g2">G2 冲突卡</button>
            <button type="button" class="btn btn-xs btn-outline" data-action="toggle-invite">${S.pendingInvite ? "关 G15 邀请条" : "开 G15 邀请条"}</button>
          </div>
        </div>

        <div class="auth-inner">
          <div class="brand-top"><span class="brand-mark">C</span><span class="font-semibold">Cognia</span></div>
          <section class="auth-card">
            ${renderServerBar()}
            ${
              S.pendingInvite
                ? `
              <div style="background:var(--info-bg);border-bottom:1px solid var(--info-border);padding:9px 16px;font-size:12px;" class="flex items-center justify-between gap-2">
                <span>${SVG.mail} 待加入邀请：<b>Acme AI Labs</b>（联网已恢复，登录后自动续接 · 修 G15）</span>
                <button type="button" class="btn btn-ghost btn-xs" style="height:20px;padding:0 4px;" data-action="toggle-invite">${SVG.x}</button>
              </div>
            `
                : ""
            }
            ${body}
          </section>
        </div>
      </div>
    `
  }

  window.R_SIGNIN = { renderSignInSurface }
})()
