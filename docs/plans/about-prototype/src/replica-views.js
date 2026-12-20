/* 1:1 Faithful Current Replica View Engine (Before — All About-related surfaces & states) */
;(function () {
  const D = window.ABOUT_DATA
  const I = D.icons

  const state = {
    tab: "desktop", // desktop | web | updates | mobile | native
    desktopOs: "macos", // macos | windows
    pwaStatus: "installable", // installable | installed | ios-manual | unavailable
    updateDemo: "available", // idle | available | downloading | degraded | post-upgrade | active-work
    mobileRoute: "me", // me | about | help | feedback | device-info
    lang: "zh",
    theme: "light",
    showPins: true,
    depsOpen: false,
    accOpen: "0.1.0",
    modalGap: null,
    modalRawDiag: false,
    toasts: [],
  }

  const t = (k) => D.i18n[state.lang][k] || k
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    )

  function toast(msg, kind = "warn") {
    const id = Date.now() + Math.random()
    state.toasts.push({ id, msg, kind })
    renderToasts()
    setTimeout(() => {
      state.toasts = state.toasts.filter((x) => x.id !== id)
      renderToasts()
    }, 4200)
  }

  function pin(id) {
    const g = D.gaps.find((x) => x.id === id)
    if (!g) return ""
    const cls = g.severity.toLowerCase()
    return `<span role="button" tabindex="0" class="gap-pin ${cls}" data-gap="${id}" title="${esc(g.title)}">${id} · ${g.severity}</span>`
  }

  function settingsSidebar(activeId) {
    const zh = state.lang === "zh"
    const items = [
      {
        g: zh ? "账号与云" : "Account",
        list: [
          { id: "account", label: zh ? "账号" : "Account", icon: I.info },
          { id: "appearance", label: zh ? "外观" : "Appearance", icon: I.sparkles },
        ],
      },
      {
        g: zh ? "系统" : "System",
        list: [
          { id: "desktop", label: zh ? "桌面端" : "Desktop", icon: I.monitor },
          { id: "logs", label: zh ? "日志" : "Logs", icon: I.list },
          { id: "diagnostics", label: zh ? "诊断" : "Diagnostics", icon: I.activity },
          { id: "updates", label: zh ? "更新" : "Updates", icon: I.download },
          { id: "about", label: zh ? "关于" : "About", icon: I.info },
        ],
      },
    ]
    return `
      <aside class="settings-sidebar">
        <div class="sidebar-search">${I.search}<span>${zh ? "搜索设置…" : "Search settings…"}</span>${pin("G16")}</div>
        ${items
          .map(
            (sec) => `
          <div class="sidebar-group-title">${sec.g}</div>
          ${sec.list
            .map(
              (it) => `
            <button type="button" class="sidebar-item ${it.id === activeId ? "active" : ""}" data-sidebar="${it.id}">
              ${it.icon}<span>${it.label}</span>
            </button>
          `
            )
            .join("")}
        `
          )
          .join("")}
      </aside>
    `
  }

  function currentHero(isWeb) {
    return `
      <div class="about-hero">
        <div class="hero-glow-1"></div>
        <div class="hero-glow-2"></div>
        <div class="hero-body">
          <img class="hero-icon" src="${D.ICON_DATA_URI}" alt="Cognia"/>
          <div style="flex:1;min-width:0;">
            <div class="hero-title-row">
              <h2 class="hero-title">Cognia</h2>
              <span class="badge badge-secondary">${t("channelStable")}</span>
              ${isWeb ? `<span class="badge badge-outline">${t("webBadge")}</span>` : ""}
              ${pin("G12")}
            </div>
            <p class="hero-tagline">${t("tagline")}</p>
            <div class="hero-meta-row">
              <span class="version-pill">
                <span class="version-dot"></span>
                ${t("versionLine")}
                <span class="font-mono" style="color:var(--foreground);">${D.version}</span>
              </span>
              ${pin("G14")}
            </div>
          </div>
        </div>
      </div>
    `
  }

  function currentCard(icon, title, body, extraAction = "", pinIds = []) {
    return `
      <div class="about-card-current">
        <div class="card-hdr">
          <span class="card-icon-plate">${icon}</span>
          <h3 class="card-title">${title}${pinIds.map(pin).join("")}</h3>
          ${extraAction}
        </div>
        <div class="card-body">${body}</div>
      </div>
    `
  }

  function currentVersionCard(isDesktop) {
    // Reproduces G08: toLocaleString() without app locale (shows raw US-style mismatch when ZH)
    const builtRaw = "12/18/2026, 2:42:15 PM"
    return currentCard(
      I.tag,
      t("versionCard"),
      `
      <div class="info-row"><span class="info-label">${t("version")}</span><span class="info-value mono">${D.version}</span></div>
      <div class="info-row"><span class="info-label">${t("commit")}</span><span class="info-value mono">${D.commit}</span></div>
      <div class="info-row"><span class="info-label">${t("builtAt")}</span><span class="info-value">${builtRaw}${pin("G08")}</span></div>
      <div class="sub-divider">${t("runtime")}</div>
      <div class="chip-strip">
        ${isDesktop ? `<span class="runtime-chip"><span class="k">${t("tauri")}</span><span class="v">2.5.1</span></span>` : ""}
        <span class="runtime-chip"><span class="k">${t("react")}</span><span class="v">19.2.0</span></span>
        <span class="runtime-chip"><span class="k">${t("engine")}</span><span class="v">${isDesktop ? "WebKit 605.1.15" : "Chromium 135.0"}</span></span>
      </div>
    `,
      "",
      ["G12"]
    )
  }

  function currentSystemCard(isDesktop) {
    const isMac = state.desktopOs === "macos"
    const dataDir = isMac
      ? "/Users/alice/Library/Application Support/com.cognia.desktop"
      : "C:\\Users\\alice\\AppData\\Roaming\\com.cognia.desktop"
    const osBlock = isDesktop
      ? `
        <div class="info-row"><span class="info-label">${t("os")}</span><span class="info-value">${isMac ? "macOS 15.4.0" : "Windows 11 24H2"}</span></div>
        <div class="info-row"><span class="info-label">${t("arch")}</span><span class="info-value mono">${isMac ? "aarch64" : "x86_64"}</span></div>
        <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value">zh-CN</span></div>
        <div class="info-row"><span class="info-label">${t("dataDir")}</span><span class="info-value mono">${dataDir}</span></div>
      `
      : `
        <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value unavailable">${t("unavailable")}${pin("G11")}</span></div>
      `

    const crashBlock = isDesktop
      ? `
        <div class="info-row"><span class="info-label">${t("crashReports")}</span><span class="info-value">2</span></div>
        <div class="info-row"><span class="info-label">${t("lastCrash")}</span><span class="info-value mono">2026-12-16T09:14:00.000Z${pin("G08")}</span></div>
        <div class="info-row"><span class="info-label">${t("logFootprint")}</span><span class="info-value">3.2 MB</span></div>
        <div class="info-row"><span class="info-label">${t("retention")}</span><span class="info-value">${t("retentionVal")}</span></div>
        <div class="info-row"><span class="info-label">${t("nativeLogging")}</span><span class="info-value">full / healthy</span></div>
      `
      : `
        <div class="info-row"><span class="info-label">${t("crashReports")}</span><span class="info-value unavailable">${t("unavailable")}${pin("G11")}</span></div>
      `

    return currentCard(
      I.monitor,
      t("systemTitle"),
      `
      ${osBlock}
      <div class="sub-divider">${t("crashLogsTitle")}</div>
      <div class="info-row"><span class="info-label">${t("globalErrorHandlers")}</span><span class="info-value">${t("ready")}${pin("G11")}</span></div>
      ${crashBlock}
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">
        <button type="button" class="btn btn-outline btn-sm" data-act="copy-raw-diag">${I.copy}${t("copyDiag")}${pin("G03")}</button>
        ${isDesktop ? `<button type="button" class="btn btn-outline btn-sm" data-act="reveal-dir">${I.folder}${t("revealDataDir")}</button>` : ""}
      </div>
    `,
      "",
      isDesktop ? ["G10"] : []
    )
  }

  function currentUpdateCard(isDesktop, mode = "idle") {
    const installsInPlace = isDesktop && state.desktopOs !== "macos"
    const zh = state.lang === "zh"
    let statusArea = ""
    if (mode === "available") {
      statusArea = `
        <div class="alert-box">
          <p class="alert-title">${zh ? "0.2.0 版本可用" : "Update 0.2.0 available"}</p>
          <p style="font-size:11px;color:var(--muted-foreground);margin:0 0 6px;">${zh ? "发布于 2026年12月18日" : "Released Dec 18, 2026"}</p>
          <p class="alert-desc">• Unified About &amp; Update Center routing fix\n• Redacted support report pipeline via @cognia/redact</p>
          <div style="margin-top:8px;"><a class="btn-link" href="#release">${zh ? "查看完整说明 ↗" : "Full release notes ↗"}</a></div>
        </div>
      `
    } else if (mode === "downloading") {
      statusArea = `
        <div style="margin-top:12px;">
          <div class="progress-track"><div class="progress-fill" style="width:64%;"></div></div>
          <p style="font-size:11.5px;color:var(--muted-foreground);margin:5px 0 0;">${zh ? "正在下载… 64%" : "Downloading… 64%"}</p>
        </div>
      `
    } else if (mode === "degraded") {
      statusArea = `
        <p style="font-size:12px;color:#d97706;margin:10px 0 0;">${zh ? "签名更新目录暂时不可达，当前候选来自备用发布源（下载时仍会校验签名）。" : "The signed update catalog was unreachable; this offer came from the fallback release feed (signature still verified on download)."}</p>
        <p style="font-size:12px;color:#d97706;margin:6px 0 0;">${zh ? "签名目录提供的候选与备用发布源版本不一致，安装前会核对制品身份。" : "The signed catalog offered this release, while the fallback release feed reported a different version. Installing verifies both match."}</p>
      `
    }

    return currentCard(
      I.rocket,
      t("updatesTitle"),
      `
      ${!isDesktop ? `<div class="dashed-box">${t("desktopOnly")}${pin("G07")}</div>` : ""}
      ${isDesktop ? `<div class="info-row"><span class="info-label">${t("lastChecked")}</span><span class="info-value">12/18/2026, 3:10:02 PM${pin("G08")}</span></div>` : ""}
      <div style="margin-top:8px;">
        <button type="button" class="btn btn-outline btn-sm" data-act="dead-uc">${I.list}${t("openUpdateCenter")}${pin("G01")}</button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;">
        <button type="button" class="btn btn-primary btn-sm" ${!isDesktop ? "disabled" : ""} data-act="check-cur">${I.refresh}${t("checkUpdates")}</button>
        ${mode === "available" && installsInPlace ? `<button type="button" class="btn btn-outline btn-sm">${I.download}${t("download")}</button>` : ""}
        ${mode === "available" ? `<button type="button" class="btn btn-primary btn-sm">${I.download}${installsInPlace ? t("installVer") : t("openReleasePage")}</button>` : ""}
      </div>
      ${statusArea}
      ${
        isDesktop
          ? `
        <div class="pref-list">
          <div class="pref-row">
            <div><div class="pref-label">${t("autoCheck")}</div><div class="pref-desc">${t("autoCheckDesc")}</div></div>
            <button type="button" class="switch checked"></button>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("checkInterval")}</div><div class="pref-desc">${t("checkIntervalDesc")}</div></div>
            <select class="select-ctrl"><option>${zh ? "每 6 小时" : "Every 6 hours"}</option></select>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("autoDownload")}${pin("G05")}${!installsInPlace ? pin("G06") : ""}</div><div class="pref-desc">${t("autoDownloadDesc")}</div></div>
            <button type="button" class="switch" ${!installsInPlace ? "disabled" : ""}></button>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("relaunchAfter")}${!installsInPlace ? pin("G06") : ""}</div><div class="pref-desc">${t("relaunchAfterDesc")}</div></div>
            <button type="button" class="switch checked" ${!installsInPlace ? "disabled" : ""}></button>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("timeout")}</div><div class="pref-desc">${t("timeoutDesc")}</div></div>
            <select class="select-ctrl"><option>${zh ? "30 秒" : "30 seconds"}</option></select>
          </div>
          <div class="pref-row">
            <div><div class="pref-label">${t("useProxy")}</div><div class="pref-desc">${t("useProxyDesc")}</div></div>
            <button type="button" class="switch"></button>
          </div>
        </div>
      `
          : ""
      }
    `
    )
  }

  function currentWhatsNewCard() {
    const rel = D.releases[1] // Current codebase only ships 0.1.0!
    const open = state.accOpen === "0.1.0"
    return currentCard(
      I.sparkles,
      t("whatsNewTitle"),
      `
      <div class="acc-item">
        <button type="button" class="acc-trigger" data-acc="0.1.0">
          <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="font-mono" style="background:var(--muted);padding:2px 6px;border-radius:5px;font-size:11.5px;">0.1.0</span>
            <span class="badge badge-secondary" style="font-size:10px;">${t("installedBadge")}</span>
            <span style="font-size:11.5px;color:var(--muted-foreground);font-weight:400;">${state.lang === "zh" ? "2026年5月30日" : "May 30, 2026"}</span>
          </span>
          ${I.chevron}
        </button>
        ${
          open
            ? `
          <div class="acc-body">
            <p style="margin:0 0 8px;">${rel.summary[state.lang]}</p>
            <ul class="hl-list">
              ${rel.highlights.map((h) => `<li class="hl-item"><span class="hl-dot"></span><span>${h.title[state.lang]}</span></li>`).join("")}
            </ul>
            <a class="btn-link" href="#v010">${t("releasePage")} ↗</a>
          </div>
        `
            : ""
        }
      </div>
      <div style="display:flex;gap:16px;margin-top:10px;">
        <a class="btn-link" href="#changelog">${t("fullChangelog")} ↗</a>
        <a class="btn-link" style="color:var(--muted-foreground);" href="#releases">${t("viewAll")} ↗</a>
      </div>
    `,
      "",
      ["G17"]
    )
  }

  function currentResourcesCard() {
    // 5 items in 2-col grid -> 2 + 2 + 1 orphan! All <button> instead of <a>!
    const links = [
      { icon: I.book, label: t("resDocs"), desc: t("resDocsDesc") },
      { icon: I.git, label: t("resRepo"), desc: t("resRepoDesc") },
      { icon: I.bug, label: t("resIssues"), desc: t("resIssuesDesc"), p: "G10" },
      { icon: I.tag, label: t("resReleases"), desc: t("resReleasesDesc") },
      { icon: I.msg, label: t("resCommunity"), desc: t("resCommunityDesc") },
    ]
    return currentCard(
      I.ext,
      t("resourcesTitle"),
      `
      <div class="resource-grid">
        ${links
          .map(
            (l) => `
          <button type="button" class="resource-tile" data-act="raw-ext">
            <span class="card-icon-plate">${l.icon}</span>
            <span style="min-width:0;flex:1;">
              <span class="resource-tile-title">${l.label}${l.p ? pin(l.p) : ""}</span>
              <span class="resource-tile-desc">${l.desc}</span>
            </span>
          </button>
        `
          )
          .join("")}
        <div class="bento-orphan-callout" style="border:1.5px dashed rgba(234,88,12,.5);border-radius:9px;display:flex;align-items:center;justify-content:center;font-size:11px;color:#ea580c;padding:10px;text-align:center;">
          ${state.lang === "zh" ? "5 格孤儿空位（缺少第 6 项服务状态）" : "5-tile orphan cell (missing 6th tile)"} ${pin("G13")}
        </div>
      </div>
    `,
      "",
      ["G14"]
    )
  }

  function currentInstallAppCard() {
    const s = state.pwaStatus
    let stateUi = ""
    if (s === "installable")
      stateUi = `<button type="button" class="btn btn-primary btn-sm" style="margin-top:10px;">${I.download}${t("installAction")}</button>`
    else if (s === "installed")
      stateUi = `<p style="margin:10px 0 0;font-size:13px;display:flex;align-items:center;gap:6px;"><span style="color:#10b981;">✓</span>${t("installInstalled")}</p>`
    else if (s === "ios-manual")
      stateUi = `<ol style="margin:10px 0 0;padding-left:20px;font-size:12.5px;"><li>${t("installIos1")}</li><li>${t("installIos2")}</li></ol>`
    else
      stateUi = `<p style="margin:10px 0 0;font-size:12px;color:var(--muted-foreground);">${t("installUnavail")}</p>`

    return currentCard(
      I.download,
      t("installTitle"),
      `
      <p style="margin:0;font-size:12px;color:var(--muted-foreground);">${t("installDesc")}</p>
      ${stateUi}
      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:12px;padding-top:10px;border-top:1px dashed var(--border);">
        ${["installable", "installed", "ios-manual", "unavailable"]
          .map(
            (st) => `
          <button type="button" class="proto-btn ${s === st ? "active" : ""}" data-pwa="${st}">${st}</button>
        `
          )
          .join("")}
      </div>
    `
    )
  }

  function currentLegalCard() {
    const zh = state.lang === "zh"
    return currentCard(
      I.scale,
      t("legalTitle"),
      `
      <div class="dashed-box">${t("copyright")}${pin("G16")}</div>
      <div class="info-row">
        <span class="info-label">${t("license")}</span>
        <span class="info-value"><span style="color:var(--muted-foreground);font-size:11px;margin-right:6px;">[LICENSE_NAME = null]</span><button type="button" class="btn-link" data-act="raw-ext">${t("viewLicense")}</button>${pin("G04")}</span>
      </div>
      <div class="info-row">
        <span class="info-label">${t("privacy")}</span>
        <span class="info-value"><button type="button" class="btn-link" data-act="raw-ext">${t("viewPrivacy")}</button><span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground);margin-left:6px;">/en/docs/privacy</span>${pin("G14")}</span>
      </div>
      <div class="info-row">
        <span class="info-label">${t("terms")}</span>
        <span class="info-value"><button type="button" class="btn-link" data-act="raw-ext">${t("viewTerms")}</button><span class="font-mono" style="font-size:10.5px;color:var(--muted-foreground);margin-left:6px;">/en/docs/terms</span></span>
      </div>
      <p style="font-size:12px;font-weight:500;color:var(--muted-foreground);margin:14px 0 8px;">${t("ack")}</p>
      <div class="stack-grid">
        ${D.techStack
          .map(
            (x) => `
          <button type="button" class="stack-tile" data-act="raw-ext">
            <span class="stack-mark" style="background:${x.bg};color:${x.color};">${x.sym}</span>
            <span>${x.name}</span>
          </button>
        `
          )
          .join("")}
      </div>
      <div style="margin-top:14px;padding-top:10px;border-top:1px solid var(--border);">
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px;font-weight:600;">
          <span>Cognia <span style="font-weight:400;color:var(--muted-foreground);font-size:11px;">(${zh ? "第 3 次重复展示名称与版本" : "3rd duplicate app name/version"})</span></span>
          <span class="font-mono" style="font-size:11.5px;color:var(--muted-foreground);">${D.version}</span>
        </div>
        <p style="font-size:11.5px;color:var(--muted-foreground);margin:4px 0 8px;">${t("depDesc")}</p>
        <button type="button" class="btn btn-ghost btn-sm" style="width:100%;justify-content:space-between;" data-act="toggle-deps">
          <span>${t("depToggle")} (${D.RUNTIME_DEPS.length})${pin("G14")}</span>
          <span>${state.depsOpen ? "▲" : "▼"}</span>
        </button>
        ${
          state.depsOpen
            ? `
          <div class="dep-list">
            ${D.RUNTIME_DEPS.slice(0, 45)
              .map(
                ([n, v]) => `
              <div class="dep-row"><span class="font-mono">${esc(n)}</span><span class="font-mono" style="color:var(--muted-foreground);">${esc(v)}</span></div>
            `
              )
              .join("")}
            <div class="dep-row" style="justify-content:center;color:var(--muted-foreground);">… ${zh ? `共 ${D.RUNTIME_DEPS.length} 条，无搜索框、无许可证、无 Rust 72 Crates` : `${D.RUNTIME_DEPS.length} total — no search, no licenses, no 72 Rust crates`}</div>
          </div>
        `
            : ""
        }
      </div>
    `
    )
  }

  function renderDesktopOrWeb(isWeb) {
    const zh = state.lang === "zh"
    return `
      <div class="settings-frame">
        ${settingsSidebar("about")}
        <main class="settings-main">
          <div class="settings-inner">
            ${
              !isWeb
                ? `
              <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:14px;padding:8px 12px;border-radius:10px;background:var(--muted);">
                <span style="font-size:12px;font-weight:600;">${zh ? "模拟桌面宿主系统：" : "Simulate Desktop OS:"}</span>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="proto-btn ${state.desktopOs === "macos" ? "active" : ""}" data-os="macos">macOS (DMG · !installsInPlace)</button>
                  <button type="button" class="proto-btn ${state.desktopOs === "windows" ? "active" : ""}" data-os="windows">Windows / Linux (in-place)</button>
                </div>
              </div>
            `
                : ""
            }
            <div class="section-head">
              <div class="section-head-title">${I.info}<span>${t("pageTitle")}</span></div>
              <p class="section-head-desc">${t("pageDesc")}</p>
            </div>
            ${currentHero(isWeb)}
            <div class="bento-grid">
              ${currentVersionCard(!isWeb)}
              ${currentSystemCard(!isWeb)}
              <div class="span-2">${currentUpdateCard(!isWeb, "idle")}</div>
              ${currentWhatsNewCard()}
              ${currentResourcesCard()}
              ${
                isWeb
                  ? `
                ${currentInstallAppCard()}
                <div class="bento-orphan-placeholder bento-orphan-callout">
                  <div style="font-weight:700;font-size:13px;margin-bottom:4px;">${zh ? "⚠️ Web 端 Bento 半行空洞（G13）" : "⚠️ Web Bento 50% Orphan Hole (G13)"}</div>
                  <div>${zh ? "InstallAppCard 未设置 xl:col-span-2，右侧整块永久留白" : "InstallAppCard lacks xl:col-span-2, leaving right column empty"}</div>
                  ${pin("G13")}
                </div>
              `
                  : ""
              }
              <div class="span-2">${currentLegalCard()}</div>
            </div>
          </div>
        </main>
      </div>
    `
  }

  function renderUpdatesTab() {
    const zh = state.lang === "zh"
    const postBanner = `
      <div class="alert-box info" style="margin:0 0 18px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
          <div>
            <p class="alert-title">✨ ${t("postUpgradeTitle")}</p>
            <p class="alert-desc">${t("postUpgradeSummary")}</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm">${t("dismiss")} ✕</button>
        </div>
        <ul class="hl-list">
          ${D.releases[0].highlights.map((h) => `<li class="hl-item"><span class="hl-dot"></span><span>${h.title[state.lang]}</span></li>`).join("")}
        </ul>
        <div style="background:var(--muted);padding:8px 10px;border-radius:7px;font-size:11.5px;margin-top:8px;">
          <b>${t("migrationHeading")}</b>: ${zh ? "如曾自定义旧版更新端点，升级后自动迁移至签名目录。" : "Custom legacy endpoints migrate automatically to signed catalog."}
        </div>
      </div>
    `
    const activeWorkCard = `
      <div class="alert-box warn" style="margin-top:14px;">
        <p class="alert-title">⚠️ ${zh ? "DesktopActiveWorkDialog · 仍有正在进行的工作" : "DesktopActiveWorkDialog · Active work is still running"}</p>
        <p class="alert-desc">${zh ? "现在安装或重启可能会中断当前任务：2 个运行中的对话、1 个运行中的终端、1 份未保存草稿。" : "Installing or restarting now may interrupt ongoing work: 2 active conversations, 1 running terminal, 1 unsaved draft."}</p>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin:10px 0;">
          <span class="badge badge-warning">${zh ? "2 个运行中的对话" : "2 active conversations"}</span>
          <span class="badge badge-warning">${zh ? "1 个运行中的终端" : "1 running terminal"}</span>
          <span class="badge badge-warning">${zh ? "1 份未保存草稿" : "1 unsaved draft"}</span>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="btn btn-outline btn-sm">${zh ? "等待完成" : "Wait until finished"}</button>
          <button type="button" class="btn btn-primary btn-sm">${zh ? "仍然继续" : "Continue anyway"}</button>
        </div>
      </div>
    `

    return `
      <div class="settings-frame">
        ${settingsSidebar("updates")}
        <main class="settings-main">
          <div class="settings-inner">
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:16px;padding:10px 12px;border-radius:10px;background:var(--muted);">
              <span style="font-size:12px;font-weight:600;margin-right:4px;">${zh ? "切换更新态：" : "Update State:"}</span>
              ${[
                ["available", zh ? "有可用更新" : "Available"],
                ["downloading", zh ? "下载进度" : "Downloading"],
                ["degraded", zh ? "目录降级/错配" : "Degraded/Mismatch"],
                ["post-upgrade", zh ? "升级后横幅" : "Post-Upgrade"],
                ["active-work", zh ? "活跃任务拦截" : "Active Work Dialog"],
              ]
                .map(
                  ([k, l]) =>
                    `<button type="button" class="proto-btn ${state.updateDemo === k ? "active" : ""}" data-udemo="${k}">${l}</button>`
                )
                .join("")}
            </div>
            ${state.updateDemo === "post-upgrade" ? postBanner : ""}
            <div class="bento-grid">
              <div>
                <h3 style="margin:0 0 8px;font-size:13px;color:#dc2626;">① Settings → About → UpdateCard (settings.updates) ${pin("G05")}</h3>
                ${currentUpdateCard(true, state.updateDemo === "downloading" ? "downloading" : state.updateDemo === "degraded" ? "degraded" : "available")}
                ${state.updateDemo === "active-work" ? activeWorkCard : ""}
              </div>
              <div>
                <h3 style="margin:0 0 8px;font-size:13px;color:#ea580c;">② Settings → Updates → UpdatesSection (settings.updateCenter) ${pin("G05")}</h3>
                <div class="about-card-new">
                  <div class="card-hdr"><span class="card-icon-plate">${I.download}</span><h3 class="card-title">${zh ? "更新中心（全资产）" : "Update Center"}</h3></div>
                  <div class="card-body">
                    <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
                      <button type="button" class="btn btn-primary btn-sm">${I.refresh}${t("checkUpdates")}</button>
                      <span style="font-size:11.5px;color:var(--muted-foreground);">${zh ? "上次检查：今天 15:10" : "Last checked Today 3:10 PM"}</span>
                    </div>
                    <div class="info-row"><span class="info-label">Cognia Desktop</span><span class="badge badge-info">0.1.0 → 0.2.0</span></div>
                    <div class="info-row"><span class="info-label">Chrome Companion</span><span class="badge badge-secondary">${t("upToDate")}</span></div>
                    <div class="info-row"><span class="info-label">Built-in Plugins (4)</span><span class="badge badge-secondary">${t("upToDate")}</span></div>
                    <div class="pref-list">
                      <div class="pref-row">
                        <div><div class="pref-label">${t("releaseChannel")}</div><div class="pref-desc">${t("releaseChannelDesc")}</div></div>
                        <select class="select-ctrl"><option>${t("channelStable")}</option><option>${t("channelBeta")}</option></select>
                      </div>
                      <div class="pref-row">
                        <div><div class="pref-label">${t("bgDownloadUc")}${pin("G05")}</div><div class="pref-desc">${t("bgDownloadUcDesc")}</div></div>
                        <button type="button" class="switch checked"></button>
                      </div>
                      <div class="pref-row">
                        <div><div class="pref-label">${zh ? "始终提醒我关键更新" : "Always tell me about critical updates"}</div><div class="pref-desc">${zh ? "即使关闭自动检查，关键更新也会提示。" : "Critical updates announce on launch."}</div></div>
                        <button type="button" class="switch checked"></button>
                      </div>
                    </div>
                    <div class="alert-box warn" style="margin-top:12px;">
                      <p class="alert-title">${zh ? "⚠️ 冲突演示（G05）" : "⚠️ Setting Split (G05)"}</p>
                      <p class="alert-desc">${zh ? "左侧 About 的 autoDownload = 关，右侧 Update Center 的 backgroundDownloadDesktop = 开，两者读写不同持久化字段，互不同步！" : "Left About autoDownload = OFF while right Update Center backgroundDownloadDesktop = ON — two separate keys that never sync!"}</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
    `
  }

  function renderMobileTab() {
    const zh = state.lang === "zh"
    const routes = [
      ["me", "/me (" + (zh ? "6页碎片" : "6 fragmented rows") + ")"],
      ["about", "/me/about (" + (zh ? "桌面照搬" : "desktop transplant") + ")"],
      ["help", "/me/help (" + (zh ? "错误MIT" : "false MIT") + ")"],
      ["feedback", "/me/feedback"],
      ["device-info", "/me/device-info"],
    ]
    let phoneContent = ""
    let phoneTitle = zh ? "我的" : "Me"

    if (state.mobileRoute === "me") {
      phoneContent = `
        <div class="me-group-title">${zh ? "关于（现状拆成 6 个子页 + 无 /me/updates）" : "About (6 fragmented pages, no /me/updates)"} ${pin("G09")}</div>
        <div class="me-section">
          <div class="me-row"><span class="me-row-icon">${I.info}</span><div class="me-row-main"><div class="me-row-label">${zh ? "版本" : "Version"}</div></div><span class="me-row-val font-mono">0.1.0 (1042)</span></div>
          <button type="button" class="me-row" data-mroute="about"><span class="me-row-icon">${I.info}</span><div class="me-row-main"><div class="me-row-label">${zh ? "关于" : "About"}</div></div><span class="me-row-val">›</span></button>
          <button type="button" class="me-row" data-mroute="help"><span class="me-row-icon">${I.book}</span><div class="me-row-main"><div class="me-row-label">${zh ? "帮助与文档" : "Help & docs"}${pin("G04")}</div></div><span class="me-row-val">›</span></button>
          <button type="button" class="me-row" data-mroute="feedback"><span class="me-row-icon">${I.msg}</span><div class="me-row-main"><div class="me-row-label">${zh ? "反馈与诊断" : "Feedback & diagnostics"}</div></div><span class="me-row-val">›</span></button>
          <button type="button" class="me-row" data-mroute="device-info"><span class="me-row-icon">${I.phone}</span><div class="me-row-main"><div class="me-row-label">${zh ? "设备信息" : "Device info"}</div></div><span class="me-row-val">›</span></button>
          <div class="me-row"><span class="me-row-icon">${I.list}</span><div class="me-row-main"><div class="me-row-label">${zh ? "日志" : "Logs"}</div></div><span class="me-row-val">›</span></div>
          <div class="me-row"><span class="me-row-icon">${I.activity}</span><div class="me-row-main"><div class="me-row-label">${zh ? "诊断" : "Diagnostics"}</div></div><span class="me-row-val">›</span></div>
        </div>
        <div class="dashed-box">${zh ? "缺失：没有 /me/updates 入口！移动端点 /me/about 里的「打开更新中心」毫无响应（G01/G07）。" : "Missing: No /me/updates route! Tapping 'Open Update Center' inside /me/about does nothing (G01/G07)."}</div>
      `
    } else if (state.mobileRoute === "about") {
      phoneTitle = zh ? "关于" : "About"
      phoneContent = `
        <div class="about-hero" style="margin-bottom:14px;">
          <div class="hero-body" style="flex-direction:column;text-align:center;padding:18px;">
            <img class="hero-icon" style="width:60px;height:60px;" src="${D.ICON_DATA_URI}" alt="Cognia"/>
            <div class="hero-title-row" style="justify-content:center;"><h2 class="hero-title" style="font-size:20px;">Cognia</h2><span class="badge badge-secondary">${t("channelStable")}</span></div>
            <p class="hero-tagline" style="font-size:12.5px;">${t("tagline")}</p>
            <span class="version-pill"><span class="version-dot"></span>${t("versionLine")} <span class="font-mono">0.1.0</span></span>
          </div>
        </div>
        ${currentCard(
          I.tag,
          t("versionCard"),
          `
          <div class="info-row"><span class="info-label">${t("version")}</span><span class="info-value mono">0.1.0</span></div>
          <div class="info-row"><span class="info-label">${t("build")}</span><span class="info-value unavailable">${zh ? "（缺失：动态导入失败）" : "(missing: bare import failed)"}${pin("G02")}</span></div>
          <div class="info-row"><span class="info-label">${t("commit")}</span><span class="info-value mono">${D.commit}</span></div>
        `
        )}
        ${currentCard(
          I.monitor,
          t("systemTitle"),
          `
          <div class="info-row"><span class="info-label">${t("locale")}</span><span class="info-value unavailable">${t("unavailable")}${pin("G11")}</span></div>
          <div class="info-row"><span class="info-label">${t("crashReports")}</span><span class="info-value unavailable">${t("unavailable")}${pin("G11")}</span></div>
        `
        )}
        ${currentCard(
          I.rocket,
          t("updatesTitle"),
          `
          <div class="dashed-box">${t("desktopOnly")}${pin("G07")}</div>
          <button type="button" class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-act="dead-uc">${I.list}${t("openUpdateCenter")}${pin("G01")}</button>
          <button type="button" class="btn btn-primary btn-sm" style="width:100%;" disabled>${I.refresh}${t("checkUpdates")}</button>
        `
        )}
      `
    } else if (state.mobileRoute === "help") {
      phoneTitle = zh ? "帮助与文档" : "Help & docs"
      phoneContent = `
        <div class="me-group-title">${zh ? "资源（与 /me/about 重复）" : "Resources (duplicated from /me/about)"}</div>
        <div class="me-section">
          <div class="me-row"><span class="me-row-icon">${I.book}</span><div class="me-row-main"><div class="me-row-label">${zh ? "文档站" : "Documentation"}</div><div class="me-row-desc">${zh ? "在系统浏览器中打开 cognia 文档。" : "Open the cognia docs site."}</div></div><span class="me-row-val">↗</span></div>
          <div class="me-row"><span class="me-row-icon">${I.git}</span><div class="me-row-main"><div class="me-row-label">${zh ? "GitHub 源码" : "Source on GitHub"}</div><div class="me-row-desc">${zh ? "查看仓库与发布说明。" : "Browse repository and release notes."}</div></div><span class="me-row-val">↗</span></div>
        </div>
        <div class="me-group-title">${zh ? "法律" : "Legal"}</div>
        <div class="me-section">
          <div class="me-row" style="background:rgba(220,38,38,0.06);">
            <span class="me-row-icon">${I.scale}</span>
            <div class="me-row-main">
              <div class="me-row-label">${zh ? "许可证" : "License"} ${pin("G04")}</div>
              <div class="me-row-desc" style="color:#dc2626;">${zh ? "源代码遵循 MIT 协议。第三方声明详见桌面端「关于」面板。" : "Source under MIT. Third-party notices listed in the desktop About panel."}</div>
            </div>
          </div>
        </div>
      `
    } else if (state.mobileRoute === "feedback") {
      phoneTitle = zh ? "反馈与诊断" : "Feedback & diagnostics"
      phoneContent = `
        <div class="me-group-title">${zh ? "反馈问题（已接入脱敏，但与 /me/about 割裂）" : "Report a problem (redacted, disconnected from /me/about)"}</div>
        <div class="me-section">
          <div class="me-row"><span class="me-row-icon">${I.bug}</span><div class="me-row-main"><div class="me-row-label">${zh ? "反馈问题" : "Report a problem"}</div><div class="me-row-desc">${zh ? "检查脱敏详情后复制、下载或提交 Issue。" : "Review redacted details, copy, download, or open issue."}</div></div><span class="me-row-val">›</span></div>
          <div class="me-row"><span class="me-row-icon">${I.copy}</span><div class="me-row-main"><div class="me-row-label">${zh ? "复制诊断信息" : "Copy diagnostics"}</div><div class="me-row-desc">${zh ? "复制默认脱敏报告（@cognia/redact）。" : "Copies default redacted report."}</div></div></div>
        </div>
        <div class="me-group-title">${zh ? "更多诊断" : "More diagnostics"}</div>
        <div class="me-section">
          <button type="button" class="me-row" data-mroute="device-info"><span class="me-row-icon">${I.phone}</span><div class="me-row-main"><div class="me-row-label">${zh ? "设备信息" : "Device info"}</div><div class="me-row-desc">${zh ? "权限、构建号、平台细节。" : "Permissions, app build, and platform details."}</div></div><span class="me-row-val">›</span></button>
        </div>
      `
    } else {
      phoneTitle = zh ? "设备信息" : "Device info"
      phoneContent = `
        <div class="me-group-title">${zh ? "这里明明能读到全部真实数据，/me/about 却全是「不可用」" : "Real Capacitor facts live here while /me/about shows 'Unavailable'"}</div>
        <div class="me-section">
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">${zh ? "应用版本与构建" : "App version & build"}</div></div><span class="me-row-val font-mono">0.1.0 (1042)</span></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">${zh ? "设备型号" : "Model"}</div></div><span class="me-row-val">iPhone 16 Pro</span></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">${zh ? "系统版本" : "OS"}</div></div><span class="me-row-val">iOS 19.2</span></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">WebView</div></div><span class="me-row-val font-mono">WKWebView 605.1</span></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">${zh ? "生物识别" : "Biometric"}</div></div><span class="badge badge-success">Face ID Ready</span></div>
          <div class="me-row"><div class="me-row-main"><div class="me-row-label">${zh ? "本地通知" : "Notifications"}</div></div><span class="badge badge-secondary">Granted</span></div>
        </div>
      `
    }

    return `
      <div class="mobile-stage">
        <div style="width:270px;display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">${zh ? "切换移动端当前 5 个关联页面：" : "Switch Mobile Related Pages:"}</div>
          ${routes
            .map(
              ([id, label]) => `
            <button type="button" class="proto-btn ${state.mobileRoute === id ? "active" : ""}" style="justify-content:flex-start;height:36px;padding:0 12px;" data-mroute="${id}">${label}</button>
          `
            )
            .join("")}
          <div class="alert-box warn" style="margin-top:8px;">
            <p class="alert-title">${zh ? "移动端核心痛点" : "Mobile Pain Points"}</p>
            <p class="alert-desc">${zh ? "1) 6 个重叠子页让用户迷路（G09）<br/>2) /me/about 读不到构建号且满屏「不可用」（G02/G11）<br/>3) /me/help 宣称 MIT 许可证与 AGPL-3.0 冲突（G04）<br/>4) 缺少 /me/updates 且更新中心按钮失效（G01/G07）" : "1) 6 fragmented pages (G09)<br/>2) Broken build number & 'Unavailable' rows (G02/G11)<br/>3) False MIT license in /me/help (G04)<br/>4) No /me/updates & dead button (G01/G07)"}</p>
          </div>
        </div>
        <div class="phone-frame">
          <div class="phone-status"><span>9:41</span><span>5G · 100%</span></div>
          <div class="phone-header">
            ${state.mobileRoute !== "me" ? `<button type="button" class="btn btn-ghost btn-sm" style="padding:0 6px;" data-mroute="me">${I.arrowLeft}</button>` : ""}
            <span style="font-weight:600;font-size:15px;">${phoneTitle}</span>
            ${state.mobileRoute === "about" ? `<span style="margin-left:auto;font-size:10px;color:var(--muted-foreground);">aria: appearanceBackAria</span>` : ""}
          </div>
          <div class="phone-body">${phoneContent}</div>
        </div>
      </div>
    `
  }

  function renderNativeTab() {
    const zh = state.lang === "zh"
    return `
      <div class="settings-main" style="max-width:1180px;margin:0 auto;">
        <h2 style="font-size:16px;margin:0 0 14px;">${zh ? "重复的桌面诊断区 & 脱节的原生入口（G10 / G15 / G16）" : "Duplicated Desktop Diagnostics & Disconnected Native Entrypoints (G10 / G15 / G16)"}</h2>
        <div class="native-grid">
          <div class="about-card-new">
            <div class="card-hdr"><span class="card-icon-plate">${I.monitor}</span><h3 class="card-title">Settings → Desktop → System ${pin("G10")}</h3></div>
            <div class="card-body">
              <p style="font-size:11.5px;color:var(--muted-foreground);margin:0 0 10px;">components/settings/desktop-section.tsx:444-500</p>
              <div class="info-row"><span class="info-label">${zh ? "平台" : "Platform"}</span><span class="info-value mono">macOS (macos)</span></div>
              <div class="info-row"><span class="info-label">${t("arch")}</span><span class="info-value mono">aarch64</span></div>
              <div class="info-row"><span class="info-label">${t("version")}</span><span class="info-value mono">15.4.0</span></div>
              <div class="info-row"><span class="info-label">${t("dataDir")}</span><span class="info-value mono">/Users/alice/Library/…</span></div>
              <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;">
                <button type="button" class="btn btn-outline btn-sm">${zh ? "打开数据目录" : "Reveal data dir"}</button>
                <button type="button" class="btn btn-outline btn-sm">${zh ? "复制调试信息" : "Copy debug info"}</button>
              </div>
              <p style="font-size:11.5px;color:#ea580c;margin:10px 0 0;">${zh ? "与 About → SystemDiagnosticsCard 重复维护 OS / dataDir / 复制按钮，但字段格式与脱敏逻辑均不一致。" : "Duplicates About → SystemDiagnosticsCard with divergent fields and formatting."}</p>
            </div>
          </div>

          <div class="about-card-new">
            <div class="card-hdr"><span class="card-icon-plate">${I.info}</span><h3 class="card-title">System Tray → About ▸ ${pin("G16")}</h3></div>
            <div class="card-body" style="display:flex;flex-direction:column;align-items:center;">
              <div class="tray-menu">
                <div class="tray-item disabled">Cognia v0.1.0</div>
                <div class="tray-sep"></div>
                <div class="tray-item">${zh ? "检查更新" : "Check for updates"}</div>
                <div class="tray-item">${zh ? "文档" : "Documentation"}</div>
                <div class="tray-item">${zh ? "反馈问题（走 ReportProblemDialog ✓）" : "Report issue (ReportProblemDialog ✓)"}</div>
                <div class="tray-sep"></div>
                <div class="tray-item">${zh ? "打开数据目录" : "Open data folder"}</div>
                <div class="tray-item" data-act="tray-copy-en">${zh ? "复制诊断信息（点我触发英文 Toast！）" : "Copy diagnostics (click for hardcoded EN toast!)"}</div>
              </div>
              <p style="font-size:11.5px;color:var(--muted-foreground);margin:12px 0 0;">hooks/system/use-tauri-events.ts:202: <code class="font-mono">toast.success("Diagnostics copied to clipboard")</code></p>
            </div>
          </div>

          <div class="about-card-new">
            <div class="card-hdr"><span class="card-icon-plate">${I.sparkles}</span><h3 class="card-title">macOS Native About Panel ${pin("G15")}</h3></div>
            <div class="card-body" style="display:flex;flex-direction:column;align-items:center;">
              <div class="mac-about-box">
                <div class="mac-lights"><span style="background:#ff5f56;"></span><span style="background:#ffbd2e;"></span><span style="background:#27c93f;"></span></div>
                <img src="${D.ICON_DATA_URI}" style="width:56px;height:56px;border-radius:12px;margin-bottom:8px;" alt="Cognia"/>
                <div style="font-size:16px;font-weight:700;">Cognia</div>
                <div style="font-size:12px;color:var(--muted-foreground);margin-top:3px;">Version 0.1.0</div>
                <div style="font-size:11px;color:#dc2626;margin-top:10px;border-top:1px dashed var(--border);padding-top:8px;">
                  ${zh ? "缺少版权 / Commit / 渠道 / 许可证 / 跳转主关于页入口" : "Missing copyright / commit / channel / license / link to About page"}
                </div>
              </div>
              <p style="font-size:11.5px;color:var(--muted-foreground);margin:12px 0 0;">src-tauri/src/menu.rs:280-289</p>
            </div>
          </div>
        </div>
      </div>
    `
  }

  function renderModals() {
    const zh = state.lang === "zh"
    if (state.modalGap) {
      const g = D.gaps.find((x) => x.id === state.modalGap)
      return `
        <div class="modal-backdrop" data-close-modal>
          <div class="modal-card" onclick="event.stopPropagation()">
            <div class="modal-hdr">
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="badge ${g.severity === "P0" ? "badge-destructive" : g.severity === "P1" ? "badge-warning" : "badge-info"}">${g.id} · ${g.severity}</span>
                <strong>${esc(g.category)}</strong>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-close-modal>✕</button>
            </div>
            <div class="modal-body">
              <h3 style="margin:0 0 8px;font-size:14.5px;">${esc(g.title)}</h3>
              <p style="font-size:11.5px;font-family:var(--font-mono);color:var(--muted-foreground);background:var(--muted);padding:7px 9px;border-radius:6px;margin:0 0 10px;">${esc(g.evidence)}</p>
              <p style="font-size:12.5px;margin:0 0 12px;"><b>${zh ? "现状问题" : "Current Issue"}：</b>${esc(g.detail)}</p>
              <div class="alert-box success" style="margin:0;">
                <p class="alert-title">${zh ? "优化方案（After）" : "Planned Fix (After)"}</p>
                <p class="alert-desc">${esc(g.fix)}</p>
              </div>
            </div>
            <div class="modal-ftr"><button type="button" class="btn btn-primary btn-sm" data-close-modal>${zh ? "关闭" : "Close"}</button></div>
          </div>
        </div>
      `
    }
    if (state.modalRawDiag) {
      return `
        <div class="modal-backdrop" data-close-modal>
          <div class="modal-card" onclick="event.stopPropagation()">
            <div class="modal-hdr">
              <strong>⚠️ ${zh ? "现状复制出的原始诊断文本（未脱敏 · G03）" : "Raw Unredacted Diagnostics Copied (G03)"}</strong>
              <button type="button" class="btn btn-ghost btn-sm" data-close-modal>✕</button>
            </div>
            <div class="modal-body">
              <p style="font-size:12px;color:#dc2626;margin:0 0 10px;">${zh ? "以下文本由 SystemDiagnosticsCard 直接拼装写入剪贴板，完全跳过 @cognia/redact，直接暴露用户主机名与系统用户名：" : "Assembled directly by SystemDiagnosticsCard without @cognia/redact, leaking hostname and OS username:"}</p>
              <div class="code-box">App: Cognia 0.1.0
OS: macOS 15.4.0 (aarch64, unix)
Locale: zh-CN
Hostname: <span class="pii-leak">Alice-MacBook-Pro.corp.local</span>
Data dir: <span class="pii-leak">/Users/alice/Library/Application Support/com.cognia.desktop</span>
User agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...
Global error handlers: ready
Crash reports: 2
Last crash: 2026-12-16T09:14:00.000Z
Log footprint: 3.2 MB</div>
            </div>
            <div class="modal-ftr"><button type="button" class="btn btn-primary btn-sm" data-close-modal>${zh ? "知道了" : "Close"}</button></div>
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
    document.body.classList.toggle("hide-pins", !state.showPins)
    const zh = state.lang === "zh"
    const tabs = [
      ["desktop", zh ? "桌面设置 · 关于" : "Desktop About"],
      ["web", zh ? "Web 预览 · 关于" : "Web About"],
      ["updates", zh ? "更新态与配置割裂" : "Update States & Split"],
      ["mobile", zh ? "移动 /me（6 页碎片）" : "Mobile /me (6 Pages)"],
      ["native", zh ? "重复诊断 & 原生入口" : "Duplication & Native"],
    ]
    let viewHtml = ""
    if (state.tab === "desktop") viewHtml = renderDesktopOrWeb(false)
    else if (state.tab === "web") viewHtml = renderDesktopOrWeb(true)
    else if (state.tab === "updates") viewHtml = renderUpdatesTab()
    else if (state.tab === "mobile") viewHtml = renderMobileTab()
    else viewHtml = renderNativeTab()

    document.getElementById("app").innerHTML = `
      <header class="proto-bar">
        <div class="proto-brand">
          <img src="${D.ICON_DATA_URI}" alt="Cognia"/>
          <span>Cognia About</span>
          <span class="proto-pill-tag tag-replica">${zh ? "现状 1:1 复刻 · Before" : "Current Replica · Before"}</span>
        </div>
        <nav class="proto-tabs">
          ${tabs.map(([id, label]) => `<button type="button" class="proto-tab ${state.tab === id ? "active" : ""}" data-tab="${id}">${label}</button>`).join("")}
        </nav>
        <div class="proto-controls">
          <button type="button" class="proto-btn ${state.showPins ? "active" : ""}" data-ctl="pins">${state.showPins ? (zh ? "🔴 缺口标注 G01–G18：开" : "🔴 Gap Pins: ON") : zh ? "⚪ 纯净现状视图" : "⚪ Clean View"}</button>
          <button type="button" class="proto-btn" data-ctl="lang">${state.lang === "zh" ? "中文 / EN" : "EN / 中文"}</button>
          <button type="button" class="proto-btn" data-ctl="theme">${state.theme === "light" ? "☀️ Light" : "🌙 Dark"}</button>
        </div>
      </header>
      ${viewHtml}
      ${renderModals()}
      <div id="toast-stack" class="toast-stack"></div>
    `
    renderToasts()
  }

  document.addEventListener("click", (e) => {
    const btn = e.target.closest(
      "[data-tab],[data-ctl],[data-gap],[data-os],[data-pwa],[data-udemo],[data-mroute],[data-act],[data-acc],[data-close-modal]"
    )
    if (!btn) return
    if (btn.hasAttribute("data-close-modal")) {
      state.modalGap = null
      state.modalRawDiag = false
      render()
      return
    }
    if (btn.dataset.tab) {
      state.tab = btn.dataset.tab
      render()
      return
    }
    if (btn.dataset.os) {
      state.desktopOs = btn.dataset.os
      render()
      return
    }
    if (btn.dataset.pwa) {
      state.pwaStatus = btn.dataset.pwa
      render()
      return
    }
    if (btn.dataset.udemo) {
      state.updateDemo = btn.dataset.udemo
      render()
      return
    }
    if (btn.dataset.mroute) {
      state.mobileRoute = btn.dataset.mroute
      render()
      return
    }
    if (btn.dataset.gap) {
      state.modalGap = btn.dataset.gap
      render()
      return
    }
    if (btn.dataset.acc) {
      state.accOpen = state.accOpen === btn.dataset.acc ? null : btn.dataset.acc
      render()
      return
    }
    if (btn.dataset.ctl === "pins") {
      state.showPins = !state.showPins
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
    if (btn.dataset.act === "toggle-deps") {
      state.depsOpen = !state.depsOpen
      render()
      return
    }
    if (btn.dataset.act === "copy-raw-diag") {
      state.modalRawDiag = true
      render()
      return
    }
    if (btn.dataset.act === "dead-uc") {
      toast(
        state.lang === "zh"
          ? "❌ G01 复现：点击「打开更新中心」毫无响应！pendingSettingsRequest 停留在 store 中，回到首页时才触发幽灵回跳。"
          : "❌ G01 reproduced: Clicking 'Open Update Center' does nothing! pendingSettingsRequest sits stale until returning home.",
        "error"
      )
      return
    }
    if (btn.dataset.act === "tray-copy-en") {
      toast("Diagnostics copied to clipboard  (⚠️ G16: 中文环境下仍硬编码英文 Toast！)", "warn")
      return
    }
    if (btn.dataset.act === "raw-ext") {
      toast(
        state.lang === "zh"
          ? "⚠️ G14：采用 <Button> 而非 <a>，无法右键复制链接且 openExternal 报错静默吞掉。"
          : "⚠️ G14: Uses <Button> not <a>, swallows openExternal failures.",
        "warn"
      )
      return
    }
    if (btn.dataset.act === "check-cur") {
      state.tab = "updates"
      state.updateDemo = "available"
      render()
      return
    }
    if (btn.dataset.act === "reveal-dir") {
      toast(
        state.lang === "zh"
          ? "已调用 revealInExplorer(dataDir)"
          : "Called revealInExplorer(dataDir)",
        "success"
      )
    }
  })

  // Expose programmatic hook for Playwright screenshot capture
  window.__PROTO_SET__ = (patch) => {
    Object.assign(state, patch)
    render()
  }
  render()
})()
