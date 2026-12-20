/* Redesigned About Prototype Engine (After — Resolving G01-G18 across Desktop / Web / Mobile / Native) */
;(function () {
  const D = window.ABOUT_DATA
  const I = D.icons

  const state = {
    tab: "desktop-mac", // desktop-mac | desktop-win | web | mobile | native
    mobileRoute: "about", // me | about | updates
    pwaWaiting: true,
    updateState: "available", // current | available | downloading
    showPostUpgrade: false,
    lang: "zh",
    theme: "light",
    showFixPins: true,
    depTab: "js", // js | rust
    depSearch: "",
    depsOpen: false,
    accOpen: "0.2.0",
    modalRedacted: false,
    modalReport: false,
    toasts: [],
  }

  const t = (k) => D.i18n[state.lang][k] || k
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    )

  function toast(msg, kind = "success") {
    const id = Date.now() + Math.random()
    state.toasts.push({ id, msg, kind })
    renderToasts()
    setTimeout(() => {
      state.toasts = state.toasts.filter((x) => x.id !== id)
      renderToasts()
    }, 3800)
  }

  function fixPin(label) {
    return `<span class="fix-pin">✓ ${esc(label)}</span>`
  }

  function formatDate(iso) {
    try {
      return new Intl.DateTimeFormat(state.lang === "zh" ? "zh-CN" : "en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }).format(new Date(iso))
    } catch {
      return iso
    }
  }

  function formatDateTime(iso) {
    try {
      return new Intl.DateTimeFormat(state.lang === "zh" ? "zh-CN" : "en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(iso))
    } catch {
      return iso
    }
  }

  function settingsSidebar(activeId) {
    const zh = state.lang === "zh"
    return `
      <aside class="settings-sidebar">
        <div class="sidebar-search">${I.search}<span>${zh ? "搜索（版本 / 许可证 / 诊断 / 关于）" : "Search (version / license / about)"}</span></div>
        <div class="sidebar-group-title">${zh ? "系统" : "System"}</div>
        <button type="button" class="sidebar-item">${I.monitor}<span>${zh ? "桌面端" : "Desktop"}</span></button>
        <button type="button" class="sidebar-item">${I.list}<span>${zh ? "日志" : "Logs"}</span></button>
        <button type="button" class="sidebar-item">${I.activity}<span>${zh ? "诊断" : "Diagnostics"}</span></button>
        <button type="button" class="sidebar-item ${activeId === "updates" ? "active" : ""}" data-act="go-uc">${I.download}<span>${zh ? "更新" : "Updates"}</span><span class="sidebar-badge">1</span></button>
        <button type="button" class="sidebar-item ${activeId === "about" ? "active" : ""}">${I.info}<span>${zh ? "关于" : "About"}</span></button>
      </aside>
    `
  }

  function newCard(icon, title, body, rightSlot = "") {
    return `
      <div class="about-card-new">
        <div class="card-hdr">
          <span class="card-icon-plate">${icon}</span>
          <h3 class="card-title">${title}</h3>
          ${rightSlot}
        </div>
        <div class="card-body">${body}</div>
      </div>
    `
  }

  function redesignedHero(platform) {
    const zh = state.lang === "zh"
    const isWeb = platform === "web"
    const isMobile = platform === "mobile"
    const hasUpdate = isWeb ? state.pwaWaiting : state.updateState === "available"
    const pillClass = hasUpdate ? "update" : "ok"
    const pillText = isWeb
      ? state.pwaWaiting
        ? zh
          ? "Web 0.2.0 待刷新"
          : "Web 0.2.0 ready"
        : t("upToDate")
      : hasUpdate
        ? zh
          ? "0.2.0 版本可用"
          : "0.2.0 available"
        : t("upToDate")

    if (isMobile) {
      return `
        <div class="about-hero" style="margin-bottom:14px;">
          <div class="hero-glow-1"></div>
          <div class="hero-glow-2"></div>
          <div class="hero-mobile-top">
            <img class="hero-icon" style="width:60px;height:60px;margin-bottom:10px;" src="${D.ICON_DATA_URI}" alt="Cognia"/>
            <div class="hero-title-row" style="justify-content:center;">
              <h2 class="hero-title" style="font-size:21px;">Cognia</h2>
              <span class="badge badge-secondary">${t("channelStable")}</span>
            </div>
            <p class="hero-tagline" style="font-size:12.5px;margin-top:4px;">${t("tagline")}</p>
            <div class="hero-ver-line">
              <button type="button" class="hero-copy-btn" data-act="copy-ver" title="${zh ? "点击复制版本信息" : "Copy version info"}">
                <span>v0.1.0 (1042) · ${D.commit}</span>
                ${I.copy}
              </button>
            </div>
          </div>
          <div class="hero-mobile-footer">
            <button type="button" class="btn btn-primary" data-mroute="updates">
              ${hasUpdate ? `<span class="version-dot" style="background:#38bdf8;"></span><span>${zh ? "更新至 0.2.0" : "Update 0.2.0"}</span>` : `${I.list}<span>${zh ? "更新中心" : "Updates"}</span>`}
            </button>
            <button type="button" class="btn btn-outline" data-act="open-report">${I.bug}<span>${t("reportProblem")}</span></button>
          </div>
        </div>
      `
    }

    return `
      <div class="about-hero">
        <div class="hero-glow-1"></div>
        <div class="hero-glow-2"></div>
        <div class="hero-split">
          <div class="hero-identity">
            <img class="hero-icon" src="${D.ICON_DATA_URI}" alt="Cognia"/>
            <div style="min-width:0;flex:1;">
              <div class="hero-title-row">
                <h2 class="hero-title">Cognia</h2>
                <span class="badge badge-secondary">${t("channelStable")}</span>
                ${isWeb ? `<span class="badge badge-outline">${t("webBadge")}</span>` : ""}
                ${fixPin("G01/G10/G12/G14")}
              </div>
              <p class="hero-tagline">${t("tagline")}</p>
              <div class="hero-ver-line">
                <button type="button" class="hero-copy-btn" data-act="copy-ver" title="${zh ? "点击复制版本信息" : "Copy version info"}">
                  <span>v0.1.0 · ${D.commit}</span>
                  ${I.copy}
                </button>
                <span style="opacity:.45;">·</span>
                <span style="display:inline-flex;align-items:center;gap:5px;color:${hasUpdate ? "var(--info-ink)" : "var(--success-ink)"};font-weight:500;">
                  <span class="version-dot ${pillClass}"></span>${pillText}
                </span>
              </div>
            </div>
          </div>
          <div class="hero-actions-desktop">
            <div class="hero-actions-row">
              <button type="button" class="btn btn-primary btn-sm" data-act="go-uc">${I.list}${t("openUpdateCenter")}</button>
              <button type="button" class="btn btn-outline btn-sm" data-act="open-report">${I.bug}${t("reportProblem")}</button>
            </div>
          </div>
        </div>
      </div>
    `
  }

  function redesignedVersionCard(platform) {
    const isDesktop = platform === "desktop-mac" || platform === "desktop-win"
    const isMobile = platform === "mobile"
    return newCard(
      I.tag,
      `${t("versionCard")} ${fixPin("G02/G08")}`,
      `
      <div class="info-row"><span class="info-label">${t("version")}</span><span class="info-value mono">${D.version}</span></div>
      ${isMobile ? `<div class="info-row"><span class="info-label">${t("build")}</span><span class="info-value mono">1042 <span class="badge badge-success" style="font-size:10px;">getAppInfo()</span></span></div>` : ""}
      <div class="info-row"><span class="info-label">${t("commit")}</span><span class="info-value mono">${D.commit}</span></div>
      <div class="info-row"><span class="info-label">${t("builtAt")}</span><span class="info-value">${formatDateTime(D.buildTimeIso)}</span></div>
      <div class="sub-divider">${t("runtime")}</div>
      <div class="chip-strip">
        ${isDesktop ? `<span class="runtime-chip"><span class="k">${t("tauri")}</span><span class="v">2.5.1</span></span>` : ""}
        ${isMobile ? `<span class="runtime-chip"><span class="k">Capacitor</span><span class="v">8.0.2</span></span>` : ""}
        <span class="runtime-chip"><span class="k">${t("react")}</span><span class="v">19.2.0</span></span>
        <span class="runtime-chip"><span class="k">${t("engine")}</span><span class="v">${isMobile ? "WKWebView 605.1" : isDesktop ? "WebKit 605.1" : "Chromium 135"}</span></span>
      </div>
    `
    )
  }

  function redesignedSystemCard(platform) {
    const zh = state.lang === "zh"
    const isDesktop = platform === "desktop-mac" || platform === "desktop-win"
    const isMac = platform === "desktop-mac"
    const isWeb = platform === "web"
    const isMobile = platform === "mobile"

    let bodyRows = ""
    if (isDesktop) {
      bodyRows = `
        <div class="info-row"><span class="info-label">${t("os")}</span><span class="info-value">${isMac ? "macOS 15.4.0" : "Windows 11 24H2"}</span></div>
        <div class="info-row"><span class="info-label">${t("arch")}</span><span class="info-value mono">${isMac ? "aarch64" : "x86_64"}</span></div>
        <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value">${zh ? "zh-CN (系统 zh-CN)" : "en-US (OS en-US)"}</span></div>
        <div class="info-row"><span class="info-label">${t("dataDir")}</span><span class="info-value mono">${isMac ? "~/Library/Application Support/com.cognia.desktop" : "%APPDATA%\\com.cognia.desktop"}</span></div>
        <div class="sub-divider">${t("crashLogsTitle")}</div>
        <div class="info-row"><span class="info-label">${t("globalErrorHandlers")}</span><span class="info-value"><span class="badge badge-success">${zh ? "已探活 · 已注册" : "Verified active"}</span></span></div>
        <div class="info-row"><span class="info-label">${t("crashReports")}</span><span class="info-value">2 · ${formatDateTime("2026-12-16T09:14:00.000Z")}</span></div>
        <div class="info-row"><span class="info-label">${t("logFootprint")}</span><span class="info-value">3.2 MB (${t("retentionVal")})</span></div>
        <div class="info-row"><span class="info-label">${t("nativeLogging")}</span><span class="info-value">full / healthy</span></div>
      `
    } else if (isWeb) {
      bodyRows = `
        <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value">${zh ? "zh-CN（navigator.language）" : "en-US (navigator.language)"}</span></div>
        <div class="info-row"><span class="info-label">Service Worker</span><span class="info-value"><span class="badge badge-success">${zh ? "已激活 · 离线可用" : "Active · Offline ready"}</span></span></div>
        <div class="info-row"><span class="info-label">${zh ? "本地存储占用" : "Local storage"}</span><span class="info-value">42.6 MB / 2.0 GB (IndexedDB)</span></div>
        <div class="sub-divider">${t("crashLogsTitle")}</div>
        <div class="info-row"><span class="info-label">${t("globalErrorHandlers")}</span><span class="info-value"><span class="badge badge-success">${zh ? "已探活 · 已注册" : "Verified active"}</span></span></div>
        <div class="info-row"><span class="info-label">${zh ? "运行时诊断模式" : "Diagnostics mode"}</span><span class="info-value">${zh ? "浏览器日志缓冲（零「不可用」占位）" : "Browser ring buffer (no fake Unavailable)"}</span></div>
      `
    } else {
      bodyRows = `
        <div class="info-row"><span class="info-label">${zh ? "设备型号" : "Model"}</span><span class="info-value">iPhone 16 Pro · iOS 19.2</span></div>
        <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value">zh-CN</span></div>
        <div class="info-row"><span class="info-label">${zh ? "生物识别 / 通知" : "Biometric / Notif"}</span><span class="info-value"><span class="badge badge-success">Face ID</span> <span class="badge badge-secondary">Granted</span></span></div>
        <div class="info-row"><span class="info-label">${t("globalErrorHandlers")}</span><span class="info-value"><span class="badge badge-success">${zh ? "已探活 · 已注册" : "Verified active"}</span></span></div>
      `
    }

    return newCard(
      I.monitor,
      `${t("systemTitle")} ${fixPin("G03/G10/G11")}`,
      `
      ${bodyRows}
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">
        <button type="button" class="btn btn-primary btn-sm" data-act="open-redacted">${I.shield}${t("copyRedactedDiag")}</button>
        ${isDesktop ? `<button type="button" class="btn btn-outline btn-sm" data-act="reveal-dir">${I.folder}${t("revealDataDir")}</button>` : ""}
        ${isDesktop ? `<button type="button" class="btn btn-outline btn-sm" data-act="open-logs">${I.activity}${t("openLogs")} ↗</button>` : ""}
        ${isMobile ? `<button type="button" class="btn btn-outline btn-sm" data-act="open-logs">${I.phone}${t("viewFullDevice")} ›</button>` : ""}
      </div>
    `
    )
  }

  function redesignedUpdateCard(platform) {
    const zh = state.lang === "zh"
    if (platform === "web") {
      // Merges PWA Install + Service Worker Update — eliminates G07 disabled desktop card & G13 Bento orphan hole!
      return newCard(
        I.rocket,
        `${zh ? "Web 应用安装与刷新" : "Web App Install & Updates"} ${fixPin("G07/G13")}`,
        `
        ${
          state.pwaWaiting
            ? `
          <div class="alert-box info" style="margin:0 0 12px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
              <div>
                <p class="alert-title">🚀 ${zh ? "Web 新版本 0.2.0 已就绪" : "Web version 0.2.0 ready"}</p>
                <p class="alert-desc">${t("pwaUpdateWaiting")}</p>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-act="pwa-reload">${I.refresh}${t("reloadNow")}</button>
            </div>
          </div>
        `
            : `<div class="alert-box success" style="margin:0 0 12px;"><p class="alert-title">✓ ${zh ? "当前 Web 客户端已是最新版本 0.2.0" : "Web client is up to date (0.2.0)"}</p></div>`
        }
        <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">
          <div style="flex:1;min-width:220px;">
            <div style="font-size:13px;font-weight:600;margin-bottom:3px;">${t("installTitle")}</div>
            <p style="margin:0;font-size:12px;color:var(--muted-foreground);">${t("installDesc")}</p>
          </div>
          <div style="display:flex;gap:8px;flex-shrink:0;">
            <button type="button" class="btn btn-outline btn-sm" data-act="pwa-install">${I.download}${t("installAction")}</button>
            <button type="button" class="btn btn-outline btn-sm" data-act="go-uc">${I.list}${t("openUpdateCenter")}</button>
          </div>
        </div>
      `,
        `<span class="badge badge-info">PWA</span>`
      )
    }

    if (platform === "mobile") {
      return newCard(
        I.rocket,
        `${t("updatesTitle")} ${fixPin("G01/G07")}`,
        `
        <div class="alert-box info" style="margin:0 0 12px;">
          <p class="alert-title">${t("mobileStoreTitle")}</p>
          <p class="alert-desc">${t("mobileStoreDesc")}</p>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <button type="button" class="btn btn-primary btn-sm" data-act="open-store">${I.ext}${t("openStore")}</button>
          <button type="button" class="btn btn-outline btn-sm" data-mroute="updates">${I.list}${zh ? "进入移动端更新中心 (/me/updates)" : "Open /me/updates"}</button>
        </div>
      `,
        `<span class="badge badge-secondary">App Store</span>`
      )
    }

    const isMac = platform === "desktop-mac"
    return newCard(
      I.rocket,
      `${t("updatesTitle")} ${fixPin("G01/G05/G06")}`,
      `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" data-act="check-new">${I.refresh}${t("checkUpdates")}</button>
          ${state.updateState === "available" ? `<button type="button" class="btn btn-outline btn-sm" data-act="install-new">${I.download}${isMac ? t("openReleasePage") : t("installVer")}</button>` : ""}
          <button type="button" class="btn btn-outline btn-sm" data-act="go-uc">${I.list}${t("openUpdateCenter")} <span class="badge badge-info" style="font-size:10px;padding:1px 5px;">${zh ? "统一策略" : "Single Source"}</span></button>
        </div>
        <span style="font-size:11.5px;color:var(--muted-foreground);">${t("lastChecked")}：${formatDateTime("2026-12-18T07:10:00.000Z")} · ${zh ? "渠道" : "Channel"}：<b>${t("channelStable")}</b></span>
      </div>

      ${
        state.updateState === "available"
          ? `
        <div class="alert-box info">
          <p class="alert-title">${zh ? "0.2.0 版本可用" : "Update 0.2.0 available"} <span class="badge badge-secondary" style="margin-left:6px;">${zh ? "签名已校验" : "Signature verified"}</span></p>
          <p class="alert-desc">${D.releases[0].summary[state.lang]}</p>
        </div>
      `
          : ""
      }

      ${
        isMac
          ? `
        <div class="alert-box" style="margin-top:12px;background:color-mix(in oklab, var(--muted) 45%, transparent);">
          <p class="alert-title"> ${t("macDmgTitle")} ${fixPin("G06")}</p>
          <p class="alert-desc">${t("macDmgDesc")}</p>
        </div>
      `
          : `
        <div class="pref-list">
          <div class="pref-row">
            <div><div class="pref-label">${t("bgDownloadUc")} ${fixPin("G05")}</div><div class="pref-desc">${zh ? "单一真源（settings.updateCenter.backgroundDownloadDesktop），与更新中心实时同步。" : "Single source of truth (settings.updateCenter.backgroundDownloadDesktop), synced with Update Center."}</div></div>
            <button type="button" class="switch checked" data-act="toggle-sw"></button>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("relaunchAfter")}</div><div class="pref-desc">${t("relaunchAfterDesc")}</div></div>
            <button type="button" class="switch checked" data-act="toggle-sw"></button>
          </div>
        </div>
      `
      }
      <p style="font-size:11.5px;color:var(--muted-foreground);margin:10px 0 0;">
        ${zh ? "检查频率、发布渠道（Stable/Beta）、请求超时与网络代理已全部统一收口至「设置 → 更新中心」，避免双套开关冲突。" : "Check cadence, release channel (Stable/Beta), timeout & proxy live cleanly in Settings → Updates (single source of truth)."}
      </p>
    `,
      `<span class="badge badge-secondary">${isMac ? "macOS DMG" : "In-Place Updater"}</span>`
    )
  }

  function redesignedWhatsNewCard() {
    const zh = state.lang === "zh"
    const catMeta = {
      added: { cls: "badge-success", label: zh ? "新增" : "Added" },
      fixed: { cls: "badge-info", label: zh ? "修复" : "Fixed" },
      security: { cls: "badge-warning", label: zh ? "安全" : "Security" },
    }
    return newCard(
      I.sparkles,
      `${t("whatsNewTitle")} ${fixPin("G17")}`,
      `
      ${D.releases
        .map((rel, idx) => {
          const open = state.accOpen === rel.version
          return `
          <div class="acc-item">
            <button type="button" class="acc-trigger" data-acc="${rel.version}">
              <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="font-mono" style="background:var(--muted);padding:2px 6px;border-radius:5px;font-size:11.5px;">${rel.version}</span>
                ${idx === 1 ? `<span class="badge badge-secondary" style="font-size:10px;">${t("installedBadge")}</span>` : `<span class="badge badge-info" style="font-size:10px;">${zh ? "最新候选" : "Latest"}</span>`}
                <span style="font-size:11.5px;color:var(--muted-foreground);font-weight:400;">${formatDate(rel.date)}</span>
              </span>
              ${I.chevron}
            </button>
            ${
              open
                ? `
              <div class="acc-body">
                <p style="margin:0 0 9px;font-weight:500;">${rel.summary[state.lang]}</p>
                <ul class="hl-list">
                  ${rel.highlights
                    .map((h) => {
                      const cm = catMeta[h.cat] || catMeta.added
                      return `<li class="hl-item" style="align-items:flex-start;">
                      <span class="badge ${cm.cls}" style="font-size:10px;flex-shrink:0;margin-top:1px;">${cm.label}</span>
                      <div><div style="color:var(--foreground);font-weight:500;">${h.title[state.lang]}</div><div style="font-size:11.5px;margin-top:1px;">${h.desc[state.lang]}</div></div>
                    </li>`
                    })
                    .join("")}
                </ul>
                <a class="btn-link" href="https://cognia.cn/${zh ? "zh/" : ""}changelog/v${rel.version}" target="_blank" rel="noopener noreferrer">${t("releasePage")} ↗</a>
              </div>
            `
                : ""
            }
          </div>
        `
        })
        .join("")}
      <div style="display:flex;gap:16px;margin-top:10px;">
        <a class="btn-link" href="https://cognia.cn/${zh ? "zh/" : ""}changelog" target="_blank" rel="noopener noreferrer">${t("fullChangelog")} ↗</a>
        <a class="btn-link" style="color:var(--muted-foreground);" href="https://github.com/cognia-labs/cognia/releases" target="_blank" rel="noopener noreferrer">${t("viewAll")} ↗</a>
      </div>
    `
    )
  }

  function redesignedResourcesCard() {
    const zh = state.lang === "zh"
    // Balanced 6 tiles! Semantic <a> + unified ReportProblemDialog + Service Status!
    const tiles = [
      {
        icon: I.book,
        label: t("resDocs"),
        desc: t("resDocsDesc"),
        href: "https://docs.cognia.app",
      },
      {
        icon: I.bug,
        label: t("resIssues"),
        desc: zh ? "打开脱敏报告向导（支持复制/下载/提单）" : "Launch redacted ReportProblemDialog",
        act: "open-report",
        badge: zh ? "应用内" : "In-app",
      },
      {
        icon: I.activity,
        label: t("resStatus"),
        desc: t("resStatusDesc"),
        href: "https://status.cognia.cn",
        dot: true,
      },
      {
        icon: I.tag,
        label: t("resReleases"),
        desc: t("resReleasesDesc"),
        href: "https://github.com/cognia-labs/cognia/releases",
      },
      {
        icon: I.git,
        label: t("resRepo"),
        desc: t("resRepoDesc"),
        href: "https://github.com/cognia-labs/cognia",
      },
      {
        icon: I.msg,
        label: t("resCommunity"),
        desc: t("resCommunityDesc"),
        href: "https://github.com/cognia-labs/cognia/discussions",
      },
    ]
    return newCard(
      I.ext,
      `${t("resourcesTitle")} ${fixPin("G10/G13/G14")}`,
      `
      <div class="resource-grid">
        ${tiles
          .map((x) =>
            x.act
              ? `
          <button type="button" class="resource-tile" data-act="${x.act}">
            <span class="card-icon-plate">${x.icon}</span>
            <span style="min-width:0;flex:1;">
              <span class="resource-tile-title">${x.label} <span class="badge badge-info" style="font-size:10px;">${x.badge}</span></span>
              <span class="resource-tile-desc">${x.desc}</span>
            </span>
          </button>
        `
              : `
          <a class="resource-tile" href="${x.href}" target="_blank" rel="noopener noreferrer">
            <span class="card-icon-plate">${x.icon}</span>
            <span style="min-width:0;flex:1;">
              <span class="resource-tile-title">${x.label}${x.dot ? `<span class="version-dot ok" title="Operational"></span>` : ""} <span style="opacity:.45;font-size:11px;">↗</span></span>
              <span class="resource-tile-desc">${x.desc}</span>
            </span>
          </a>
        `
          )
          .join("")}
      </div>
    `
    )
  }

  function redesignedLegalCard() {
    const zh = state.lang === "zh"
    const locPath = zh ? "zh" : "en"
    const q = state.depSearch.trim().toLowerCase()
    const list =
      state.depTab === "js"
        ? D.RUNTIME_DEPS.filter(([n]) => !q || n.toLowerCase().includes(q))
        : D.RUST_CRATES.filter((n) => !q || n.toLowerCase().includes(q))

    return newCard(
      I.scale,
      `${t("legalTitle")} ${fixPin("G04/G14")}`,
      `
      <div class="dashed-box">${t("copyright")} · <span class="font-mono">cognia-labs/cognia</span></div>
      <div class="info-row">
        <span class="info-label">${t("license")}</span>
        <span class="info-value">
          <span class="badge badge-secondary font-mono" style="margin-right:6px;">AGPL-3.0</span>
          <a class="btn-link" href="https://github.com/cognia-labs/cognia/blob/dev/LICENSE" target="_blank" rel="noopener noreferrer">${t("viewLicense")} ↗</a>
        </span>
      </div>
      <div class="info-row">
        <span class="info-label">${t("privacy")}</span>
        <span class="info-value">
          <a class="btn-link" href="https://docs.cognia.app/${locPath}/docs/privacy" target="_blank" rel="noopener noreferrer">${t("viewPrivacy")} ↗</a>
          <span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground);margin-left:6px;">/${locPath}/docs/privacy</span>
        </span>
      </div>
      <div class="info-row">
        <span class="info-label">${t("terms")}</span>
        <span class="info-value">
          <a class="btn-link" href="https://docs.cognia.app/${locPath}/docs/terms" target="_blank" rel="noopener noreferrer">${t("viewTerms")} ↗</a>
          <span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground);margin-left:6px;">/${locPath}/docs/terms</span>
        </span>
      </div>
      <p style="font-size:12px;font-weight:500;color:var(--muted-foreground);margin:14px 0 8px;">${t("ack")}</p>
      <div class="stack-grid">
        ${D.techStack
          .map(
            (x) => `
          <a class="stack-tile" href="https://github.com/cognia-labs/cognia" target="_blank" rel="noopener noreferrer">
            <span class="stack-mark" style="background:${x.bg};color:${x.color};">${x.sym}</span>
            <span>${x.name}</span>
          </a>
        `
          )
          .join("")}
      </div>
      <div style="margin-top:14px;padding-top:10px;border-top:1px solid var(--border);">
        <button type="button" class="btn btn-outline btn-sm" style="width:100%;justify-content:space-between;" data-act="toggle-deps">
          <span>${zh ? `开源依赖清单：JS 运行依赖 (${D.RUNTIME_DEPS.length}) · Rust Crates (${D.RUST_CRATES.length})` : `Open-source inventory: JS Runtime (${D.RUNTIME_DEPS.length}) · Rust Crates (${D.RUST_CRATES.length})`}</span>
          <span>${state.depsOpen ? "▲" : "▼"}</span>
        </button>
        ${
          state.depsOpen
            ? `
          <div style="margin-top:10px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
              <button type="button" class="proto-btn ${state.depTab === "js" ? "active-green" : ""}" data-deptab="js">JS / TS (${D.RUNTIME_DEPS.length})</button>
              <button type="button" class="proto-btn ${state.depTab === "rust" ? "active-green" : ""}" data-deptab="rust">Rust Workspace (${D.RUST_CRATES.length})</button>
              <input id="dep-search-input" type="search" value="${esc(state.depSearch)}" placeholder="${zh ? "搜索包名或 Crate…" : "Filter package or crate…"}" style="flex:1;min-width:160px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--border);background:var(--background);font-size:12px;"/>
            </div>
            <div class="dep-list">
              ${list
                .slice(0, 50)
                .map((item) =>
                  state.depTab === "js"
                    ? `<div class="dep-row"><span class="font-mono">${esc(item[0])}</span><span class="font-mono" style="color:var(--muted-foreground);">${esc(item[1])}</span></div>`
                    : `<div class="dep-row"><span class="font-mono">${esc(item)}</span><span class="badge badge-secondary" style="font-size:10px;">Cargo Workspace</span></div>`
                )
                .join("")}
            </div>
          </div>
        `
            : ""
        }
      </div>
    `
    )
  }

  function renderDesktopOrWeb(platform) {
    const zh = state.lang === "zh"
    return `
      <div class="settings-frame">
        ${settingsSidebar("about")}
        <main class="settings-main">
          <div class="settings-inner">
            <div class="section-head" style="display:flex;align-items:flex-end;justify-content:space-between;flex-wrap:wrap;gap:8px;">
              <div>
                <div class="section-head-title">${I.info}<span>${t("pageTitle")}</span></div>
                <p class="section-head-desc">${t("pageDesc")}</p>
              </div>
              <button type="button" class="proto-btn ${state.showPostUpgrade ? "active-green" : ""}" data-act="toggle-post-upgrade">
                ${state.showPostUpgrade ? (zh ? "隐藏升级后欢迎横幅" : "Hide Post-Upgrade Banner") : zh ? "✨ 预览升级后横幅" : "✨ Preview Post-Upgrade Banner"}
              </button>
            </div>
            ${redesignedHero(platform)}
            ${
              state.showPostUpgrade
                ? `
              <div class="alert-box info" style="margin:0 0 18px;">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                  <div><p class="alert-title">✨ ${t("postUpgradeTitle")}</p><p class="alert-desc">${t("postUpgradeSummary")}</p></div>
                  <button type="button" class="btn btn-ghost btn-sm" data-act="toggle-post-upgrade">${t("dismiss")} ✕</button>
                </div>
              </div>
            `
                : ""
            }
            <div class="bento-grid">
              ${redesignedVersionCard(platform)}
              ${redesignedSystemCard(platform)}
              <div class="span-2">${redesignedUpdateCard(platform)}</div>
              ${redesignedWhatsNewCard()}
              ${redesignedResourcesCard()}
              <div class="span-2">${redesignedLegalCard()}</div>
            </div>
          </div>
        </main>
      </div>
    `
  }

  function renderMobileTab() {
    const zh = state.lang === "zh"
    let body = ""
    let title = zh ? "关于" : "About"
    if (state.mobileRoute === "me") {
      title = zh ? "我的" : "Me"
      body = `
        <div class="me-group-title">${zh ? "关于与系统（从 6 页收敛为 4 个清晰入口）" : "About & System (Streamlined 6 → 4 entries)"} ${fixPin("G09")}</div>
        <div class="me-section">
          <button type="button" class="me-row" data-mroute="about">
            <span class="me-row-icon">${I.info}</span>
            <div class="me-row-main"><div class="me-row-label">${zh ? "关于与法律" : "About & Legal"}</div><div class="me-row-desc">${zh ? "版本、更新日志、文档、AGPL-3.0 与开源致谢" : "Version, changelog, docs, AGPL-3.0 & credits"}</div></div>
            <span class="me-row-val font-mono">0.1.0 (1042) ›</span>
          </button>
          <button type="button" class="me-row" data-mroute="updates">
            <span class="me-row-icon">${I.download}</span>
            <div class="me-row-main"><div class="me-row-label">${zh ? "应用与内容更新" : "Updates"}${fixPin("G07")}</div><div class="me-row-desc">${zh ? "商店版本与插件/技能更新中心" : "Store version & plugin/skill Update Center"}</div></div>
            <span class="badge badge-info">1</span>
          </button>
          <div class="me-row">
            <span class="me-row-icon">${I.phone}</span>
            <div class="me-row-main"><div class="me-row-label">${zh ? "设备与权限" : "Device & permissions"}</div><div class="me-row-desc">${zh ? "iPhone 16 Pro · Face ID · 通知" : "iPhone 16 Pro · Face ID · Notifications"}</div></div>
            <span class="me-row-val">›</span>
          </div>
          <div class="me-row">
            <span class="me-row-icon">${I.activity}</span>
            <div class="me-row-main"><div class="me-row-label">${zh ? "日志、诊断与反馈" : "Logs, diagnostics & feedback"}</div><div class="me-row-desc">${zh ? "脱敏报告、崩溃日志与问题提交" : "Redacted report, crash logs & issue tracker"}</div></div>
            <span class="me-row-val">›</span>
          </div>
        </div>
        <div class="alert-box success">
          <p class="alert-title">✓ ${zh ? "已彻底移除冗余 /me/help 与错误 MIT 声明" : "Retired redundant /me/help & false MIT notice"}</p>
          <p class="alert-desc">${zh ? "/me/help 路由平滑重定向至 /me/about，所有法律文本统一由单一真源渲染（AGPL-3.0）。" : "/me/help redirects to /me/about with single-source AGPL-3.0 legal data."}</p>
        </div>
      `
    } else if (state.mobileRoute === "updates") {
      title = zh ? "更新中心" : "Updates"
      body = `
        <div class="alert-box info" style="margin:0 0 12px;">
          <p class="alert-title">📱 /me/updates ${fixPin("G01/G07")}</p>
          <p class="alert-desc">${zh ? "移动端专属更新中心正式落地，点击「打开更新中心」零死链！" : "Dedicated mobile Update Center route — zero dead links!"}</p>
        </div>
        <div class="me-section">
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">Cognia for iOS</div><div class="me-row-desc">0.1.0 → 0.2.0 · App Store</div></div><button type="button" class="btn btn-primary btn-sm">${t("openStore")}</button></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">Built-in Plugins (4)</div><div class="me-row-desc">${t("upToDate")}</div></div><span class="badge badge-success">✓</span></div>
        </div>
      `
    } else {
      body = `
        ${redesignedHero("mobile")}
        <div style="display:flex;flex-direction:column;gap:14px;">
          ${redesignedVersionCard("mobile")}
          ${redesignedSystemCard("mobile")}
          ${redesignedUpdateCard("mobile")}
          ${redesignedWhatsNewCard()}
          ${redesignedResourcesCard()}
          ${redesignedLegalCard()}
        </div>
      `
    }

    return `
      <div class="mobile-stage">
        <div style="width:260px;display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">${zh ? "重构后移动端视图：" : "Redesigned Mobile Views:"}</div>
          <button type="button" class="proto-btn ${state.mobileRoute === "me" ? "active-green" : ""}" style="justify-content:flex-start;height:36px;padding:0 12px;" data-mroute="me">/me（6 页 → 4 清晰入口）</button>
          <button type="button" class="proto-btn ${state.mobileRoute === "about" ? "active-green" : ""}" style="justify-content:flex-start;height:36px;padding:0 12px;" data-mroute="about">/me/about（移动原生整合枢纽）</button>
          <button type="button" class="proto-btn ${state.mobileRoute === "updates" ? "active-green" : ""}" style="justify-content:flex-start;height:36px;padding:0 12px;" data-mroute="updates">/me/updates（新增更新中心）</button>
        </div>
        <div class="phone-frame">
          <div class="phone-status"><span>9:41</span><span>5G · 100%</span></div>
          <div class="phone-header">
            ${state.mobileRoute !== "me" ? `<button type="button" class="btn btn-ghost btn-sm" style="padding:0 6px;" aria-label="Back to Me" data-mroute="me">${I.arrowLeft}</button>` : ""}
            <span style="font-weight:600;font-size:15px;">${title}</span>
          </div>
          <div class="phone-body">${body}</div>
        </div>
      </div>
    `
  }

  function renderNativeTab() {
    const zh = state.lang === "zh"
    return `
      <div class="settings-main" style="max-width:1180px;margin:0 auto;">
        <h2 style="font-size:16px;margin:0 0 14px;">${zh ? "重构后：桌面设置去重 + 原生菜单/托盘完全同步（G10 / G15 / G16）" : "Redesigned: Deduplicated Desktop Settings & Synced Native Entrypoints"}</h2>
        <div class="native-grid">
          ${newCard(
            I.monitor,
            `Settings → Desktop ${fixPin("G10")}`,
            `
            <p style="font-size:12px;color:var(--muted-foreground);margin:0 0 10px;">${zh ? "移除 DesktopSection 里重复的 OS / dataDir / 复制调试块，保留专属桌面调试（测试通知 / Ping Rust）并一键跳转至关于页系统诊断。" : "Removes duplicated OS/dataDir block in DesktopSection; links directly to About → System Diagnostics."}</p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm" data-act="go-about-desktop">${I.info}${zh ? "前往「关于 → 系统与诊断」→" : "Open About → System Diagnostics →"}</button>
              <button type="button" class="btn btn-ghost btn-sm">Ping Rust</button>
            </div>
          `
          )}
          ${newCard(
            I.info,
            `System Tray → About ▸ ${fixPin("G16")}`,
            `
            <div class="tray-menu" style="margin:0 auto;">
              <div class="tray-item disabled">Cognia v0.1.0 (Stable)</div>
              <div class="tray-sep"></div>
              <div class="tray-item">${zh ? "打开「关于 Cognia」" : "Open About Cognia"}</div>
              <div class="tray-item">${zh ? "检查更新…" : "Check for updates…"}</div>
              <div class="tray-item" data-act="open-report">${zh ? "反馈问题（脱敏报告）" : "Report a problem (Redacted)"}</div>
              <div class="tray-sep"></div>
              <div class="tray-item" data-act="tray-copy-i18n">${zh ? "复制脱敏诊断（点击验证中文 Toast ✓）" : "Copy redacted diagnostics (i18n Toast ✓)"}</div>
            </div>
          `
          )}
          ${newCard(
            I.sparkles,
            `macOS Native About ${fixPin("G15")}`,
            `
            <div class="mac-about-box" style="margin:0 auto;">
              <div class="mac-lights"><span style="background:#ff5f56;"></span><span style="background:#ffbd2e;"></span><span style="background:#27c93f;"></span></div>
              <img src="${D.ICON_DATA_URI}" style="width:56px;height:56px;border-radius:12px;margin-bottom:8px;" alt="Cognia"/>
              <div style="font-size:16px;font-weight:700;">Cognia</div>
              <div style="font-size:12px;color:var(--muted-foreground);margin-top:3px;">Version 0.1.0 (efcc2e1d · Stable)</div>
              <div style="font-size:11px;color:var(--muted-foreground);margin-top:4px;">AGPL-3.0 · © 2025–2026 AstroAir</div>
              <button type="button" class="btn btn-outline btn-sm" style="margin-top:10px;" data-act="go-about-desktop">${zh ? "在应用内查看完整关于与诊断" : "Open full About & Diagnostics"}</button>
            </div>
          `
          )}
        </div>
      </div>
    `
  }

  function renderModals() {
    const zh = state.lang === "zh"
    if (state.modalRedacted) {
      return `
        <div class="modal-backdrop" data-close-modal>
          <div class="modal-card" onclick="event.stopPropagation()">
            <div class="modal-hdr">
              <strong>🛡️ ${zh ? "脱敏诊断报告预览（@cognia/redact 已校验 · G03）" : "Redacted Diagnostics Preview (@cognia/redact Verified)"}</strong>
              <button type="button" class="btn btn-ghost btn-sm" data-close-modal>✕</button>
            </div>
            <div class="modal-body">
              <p style="font-size:12px;color:#059669;margin:0 0 10px;">✓ ${zh ? "已通过 redactText() + hasNoLeakingPii() 闭环校验：本机主机名与用户名路径已自动擦除。" : "Passed redactText() + hasNoLeakingPii() fail-closed gate: hostname & home-dir username scrubbed."}</p>
              <div class="code-box">## Cognia support report
- App: Cognia 0.1.0 (stable · commit efcc2e1d)
- Platform: macOS 15.4.0 (aarch64) · Tauri 2.5.1 · WebKit 605.1
- Locale: zh-CN
- Hostname: <span class="pii-scrub">[REDACTED_HOST]</span>
- Data dir: <span class="pii-scrub">~/Library/Application Support/com.cognia.desktop</span>
- Global error handlers: verified active
- Crash reports: 2 (latest 2026-12-16) · Log footprint: 3.2 MB
- Native logging: full / healthy</div>
            </div>
            <div class="modal-ftr">
              <button type="button" class="btn btn-outline btn-sm" data-close-modal>${zh ? "取消" : "Cancel"}</button>
              <button type="button" class="btn btn-primary btn-sm" data-act="confirm-copy-redacted">${I.copy}${zh ? "确认复制到剪贴板" : "Copy redacted text"}</button>
            </div>
          </div>
        </div>
      `
    }
    if (state.modalReport) {
      return `
        <div class="modal-backdrop" data-close-modal>
          <div class="modal-card" onclick="event.stopPropagation()">
            <div class="modal-hdr">
              <strong>🐞 ReportProblemDialog（surface: "about" · G10）</strong>
              <button type="button" class="btn btn-ghost btn-sm" data-close-modal>✕</button>
            </div>
            <div class="modal-body">
              <p style="font-size:12px;color:var(--muted-foreground);margin:0 0 10px;">${zh ? "与托盘、移动端完全统一的问题反馈向导，自动附带勾选的脱敏诊断段，支持复制、下载或带预填模板跳转 GitHub Issue。" : "Unified across Tray, Mobile, and About with selectable redacted sections, copy/download, and pre-filled GitHub Issue."}</p>
              <textarea rows="3" placeholder="${zh ? "描述你遇到的问题或复现步骤…" : "Describe what happened…"}" style="width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--border);background:var(--background);font-size:12.5px;"></textarea>
              <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;">
                <span class="badge badge-success">✓ App &amp; Build</span>
                <span class="badge badge-success">✓ Redacted OS &amp; Paths</span>
                <span class="badge badge-success">✓ Crash Summary</span>
                <span class="badge badge-secondary">○ Recent Logs (Redacted)</span>
              </div>
            </div>
            <div class="modal-ftr">
              <button type="button" class="btn btn-outline btn-sm" data-close-modal>${zh ? "关闭" : "Close"}</button>
              <button type="button" class="btn btn-primary btn-sm" data-act="submit-report">${zh ? "生成脱敏 Issue ↗" : "Open pre-filled Issue ↗"}</button>
            </div>
          </div>
        </div>
      `
    }
    return ""
  }

  function renderToasts() {
    const el = document.getElementById("toast-stack")
    if (!el) return
    el.innerHTML = state.toasts
      .map((x) => `<div class="toast-item ${x.kind}">${esc(x.msg)}</div>`)
      .join("")
  }

  function render() {
    document.documentElement.classList.toggle("dark", state.theme === "dark")
    document.body.classList.toggle("hide-pins", !state.showFixPins)
    const zh = state.lang === "zh"
    const tabs = [
      ["desktop-mac", zh ? "桌面 macOS" : "Desktop macOS"],
      ["desktop-win", zh ? "桌面 Win/Linux" : "Desktop Win/Linux"],
      ["web", zh ? "Web PWA" : "Web PWA"],
      ["mobile", zh ? "移动 /me 整合" : "Mobile /me Hub"],
      ["native", zh ? "去重 & 原生入口" : "Dedup & Native"],
    ]
    let viewHtml = ""
    if (state.tab === "mobile") viewHtml = renderMobileTab()
    else if (state.tab === "native") viewHtml = renderNativeTab()
    else viewHtml = renderDesktopOrWeb(state.tab)

    document.getElementById("app").innerHTML = `
      <header class="proto-bar">
        <div class="proto-brand">
          <img src="${D.ICON_DATA_URI}" alt="Cognia"/>
          <span>Cognia About</span>
          <span class="proto-pill-tag tag-redesign">${zh ? "重构优化原型 · After" : "Redesign Prototype · After"}</span>
        </div>
        <nav class="proto-tabs">
          ${tabs.map(([id, label]) => `<button type="button" class="proto-tab ${state.tab === id ? "active" : ""}" data-tab="${id}">${label}</button>`).join("")}
        </nav>
        <div class="proto-controls">
          <button type="button" class="proto-btn ${state.showFixPins ? "active-green" : ""}" data-ctl="pins">${state.showFixPins ? (zh ? "🟢 改进标徽：开" : "🟢 Fix Badges: ON") : zh ? "⚪ 纯净设计稿" : "⚪ Clean Design"}</button>
          <button type="button" class="proto-btn" data-ctl="lang">${state.lang === "zh" ? "中文 / EN" : "EN / 中文"}</button>
          <button type="button" class="proto-btn" data-ctl="theme">${state.theme === "light" ? "☀️ Light" : "🌙 Dark"}</button>
        </div>
      </header>
      ${viewHtml}
      ${renderModals()}
      <div id="toast-stack" class="toast-stack"></div>
    `
    renderToasts()
    const inp = document.getElementById("dep-search-input")
    if (inp) {
      inp.focus()
      inp.setSelectionRange(inp.value.length, inp.value.length)
    }
  }

  document.addEventListener("input", (e) => {
    if (e.target && e.target.id === "dep-search-input") {
      state.depSearch = e.target.value
      render()
    }
  })

  document.addEventListener("click", (e) => {
    const btn = e.target.closest(
      "[data-tab],[data-ctl],[data-mroute],[data-act],[data-acc],[data-deptab],[data-close-modal]"
    )
    if (!btn) return
    if (btn.hasAttribute("data-close-modal")) {
      state.modalRedacted = false
      state.modalReport = false
      render()
      return
    }
    if (btn.dataset.tab) {
      state.tab = btn.dataset.tab
      render()
      return
    }
    if (btn.dataset.mroute) {
      state.mobileRoute = btn.dataset.mroute
      render()
      return
    }
    if (btn.dataset.acc) {
      state.accOpen = state.accOpen === btn.dataset.acc ? null : btn.dataset.acc
      render()
      return
    }
    if (btn.dataset.deptab) {
      state.depTab = btn.dataset.deptab
      state.depSearch = ""
      render()
      return
    }
    if (btn.dataset.ctl === "pins") {
      state.showFixPins = !state.showFixPins
      render()
      return
    }
    if (btn.dataset.ctl === "lang") {
      state.lang = state.lang === "zh" ? "en" : "zh"
      render()
      return
    }
    if (btn.dataset.ctl === "theme") {
      state.theme = state.theme === "light" ? "dark" : "light"
      render()
      return
    }
    const act = btn.dataset.act
    if (act === "toggle-deps") {
      state.depsOpen = !state.depsOpen
      render()
      return
    }
    if (act === "toggle-post-upgrade") {
      state.showPostUpgrade = !state.showPostUpgrade
      render()
      return
    }
    if (act === "open-redacted") {
      state.modalRedacted = true
      render()
      return
    }
    if (act === "open-report") {
      state.modalReport = true
      render()
      return
    }
    if (act === "confirm-copy-redacted") {
      state.modalRedacted = false
      toast(
        state.lang === "zh"
          ? "✓ 已复制脱敏诊断报告（已擦除主机名与路径用户名）"
          : "✓ Copied redacted diagnostics report"
      )
      render()
      return
    }
    if (act === "submit-report") {
      state.modalReport = false
      toast(
        state.lang === "zh"
          ? "✓ 已生成脱敏预填 Issue 模板"
          : "✓ Generated redacted GitHub issue template"
      )
      render()
      return
    }
    if (act === "copy-ver") {
      toast(
        state.lang === "zh"
          ? "✓ 已复制版本摘要：Cognia 0.1.0 (efcc2e1d · Stable)"
          : "✓ Copied: Cognia 0.1.0 (efcc2e1d · Stable)"
      )
      return
    }
    if (act === "go-uc") {
      toast(
        state.lang === "zh"
          ? "✓ G01 已修复：直接切换至 Settings → Updates（零死链、零幽灵跳转）"
          : "✓ G01 fixed: Navigated directly to Settings → Updates"
      )
      return
    }
    if (act === "pwa-reload") {
      state.pwaWaiting = false
      toast(state.lang === "zh" ? "✓ Service Worker 已切换至 0.2.0" : "✓ Reloaded into Web 0.2.0")
      render()
      return
    }
    if (act === "tray-copy-i18n") {
      toast(
        state.lang === "zh"
          ? "✓ 诊断信息已复制到剪贴板。（G16 已国际化）"
          : "✓ Diagnostics copied to clipboard. (G16 localized)"
      )
      return
    }
    if (act === "toggle-sw") {
      btn.classList.toggle("checked")
      toast(
        state.lang === "zh"
          ? "✓ 已同步写入 settings.updateCenter（单一真源）"
          : "✓ Synced to settings.updateCenter"
      )
      return
    }
    if (act === "go-about-desktop") {
      state.tab = "desktop-mac"
      render()
      return
    }
    if (act === "check-new") {
      toast(
        state.lang === "zh"
          ? "✓ 检查完成：已通过签名目录校验 0.2.0"
          : "✓ Verified 0.2.0 via signed catalog"
      )
    }
  })

  window.__PROTO_SET__ = (patch) => {
    Object.assign(state, patch)
    render()
  }
  render()
})()
