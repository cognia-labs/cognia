export function renderIndexHtml() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Cognia Journey Playground</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <a class="skip-link" href="#main-content">Skip to main content</a>
    <header class="topbar">
      <div class="topbar-inner">
        <div>
          <h1>Cognia Journey Playground</h1>
          <p class="subtitle">Read-only local workbench for Storybook states, Playwright E2E evidence, and Jest checks.</p>
        </div>
        <div id="meta-summary" class="meta-summary" aria-live="polite"></div>
      </div>
    </header>
    <div class="layout">
      <nav class="sidebar" aria-label="Journeys">
        <h2>Journeys</h2>
        <ul id="journey-list" class="nav-list"></ul>
        <div id="health-card" class="health-card" aria-label="Repository E2E health"></div>
      </nav>
      <main id="main-content" class="main" tabindex="-1">
        <div id="status-banners" aria-live="polite"></div>
        <section id="journey-overview" class="card" aria-labelledby="overview-heading">
          <h2 id="overview-heading">Journey overview</h2>
          <div id="overview-body"></div>
        </section>
        <section id="storybook-section" class="card" aria-labelledby="storybook-heading">
          <h2 id="storybook-heading">Storybook states</h2>
          <div id="storybook-body"></div>
        </section>
        <section id="checkpoints-section" class="card" aria-labelledby="checkpoints-heading">
          <h2 id="checkpoints-heading">Checkpoint evidence matrix</h2>
          <div id="checkpoints-body"></div>
        </section>
        <section id="executions-section" class="card" aria-labelledby="executions-heading">
          <h2 id="executions-heading">Executions and failure diagnosis</h2>
          <div id="executions-body"></div>
        </section>
        <section id="history-section" class="card" aria-labelledby="history-heading">
          <h2 id="history-heading">Cross-run stability &amp; flake history</h2>
          <div id="history-body"></div>
        </section>
      </main>
    </div>
    <script src="/app.js" defer></script>
  </body>
</html>
`
}

export function renderStylesCss() {
  return `:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --surface: #ffffff;
  --border: #d8dee6;
  --text: #161b22;
  --muted: #57606a;
  --accent: #0969da;
  --accent-soft: #ddf4ff;
  --ok-bg: #dafbe1;
  --ok-fg: #116329;
  --warn-bg: #fff8c5;
  --warn-fg: #7d4e00;
  --err-bg: #ffebe9;
  --err-fg: #a40e26;
  --neutral-bg: #eaeef2;
  --neutral-fg: #24292f;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --accent-soft: #1f2d3d;
    --ok-bg: #122d1e;
    --ok-fg: #56d364;
    --warn-bg: #2e2409;
    --warn-fg: #e3b341;
    --err-bg: #361519;
    --err-fg: #ff7b72;
    --neutral-bg: #21262d;
    --neutral-fg: #c9d1d9;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
.skip-link {
  position: absolute;
  left: -9999px;
}
.skip-link:focus {
  left: 12px;
  top: 12px;
  background: var(--accent);
  color: #fff;
  padding: 6px 10px;
  border-radius: 6px;
  z-index: 100;
}
.topbar {
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  padding: 16px 24px;
}
.topbar-inner {
  max-width: 1360px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.topbar h1 { margin: 0; font-size: 1.25rem; }
.subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.9rem; }
.meta-summary { font-size: 0.85rem; color: var(--muted); }
.layout {
  max-width: 1360px;
  margin: 0 auto;
  padding: 20px 24px;
  display: grid;
  grid-template-columns: 240px 1fr;
  gap: 20px;
}
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
}
.sidebar h2 { margin: 0 0 8px; font-size: 0.9rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.nav-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
.nav-btn, .pill-btn {
  width: 100%;
  text-align: left;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
  font: inherit;
}
.pill-btn { width: auto; padding: 6px 10px; font-size: 0.85rem; }
.nav-btn[aria-pressed="true"], .pill-btn[aria-pressed="true"] {
  border-color: var(--accent);
  background: var(--accent-soft);
  font-weight: 600;
}
.nav-btn:focus-visible, .pill-btn:focus-visible, a:focus-visible, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px 20px;
  margin-bottom: 16px;
  scroll-margin-top: 16px;
}
.card h2 { margin: 0 0 12px; font-size: 1.05rem; }
.card h3 { margin: 12px 0 6px; font-size: 0.95rem; }
.grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
.subcard {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}
.grid-3 .subcard a {
  margin-top: auto;
  padding-top: 8px;
  font-size: 0.85rem;
  font-weight: 500;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  margin-right: 6px;
}
.badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
.badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
.badge-err { background: var(--err-bg); color: var(--err-fg); }
.badge-neutral { background: var(--neutral-bg); color: var(--neutral-fg); }
.banner {
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  margin-bottom: 12px;
  font-size: 0.9rem;
}
.banner-warn { background: var(--warn-bg); color: var(--warn-fg); }
.banner-err { background: var(--err-bg); color: var(--err-fg); }
.cmd-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 6px 0;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.82rem;
  background: var(--neutral-bg);
  color: var(--neutral-fg);
  padding: 3px 6px;
  border-radius: 5px;
  word-break: break-all;
}
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
.muted { color: var(--muted); font-size: 0.85rem; }
.error-box {
  margin-top: 8px;
  padding: 10px;
  border-radius: 6px;
  background: var(--err-bg);
  color: var(--err-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.82rem;
  white-space: pre-wrap;
  word-break: break-word;
}
.step-list { margin: 8px 0 0; padding-left: 18px; }
.step-item { margin: 4px 0; }
a { color: var(--accent); }
.health-card {
  margin-top: 16px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 0.82rem;
}
.health-card h3 {
  margin: 0 0 8px;
  font-size: 0.82rem;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.health-kv {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px dashed var(--border);
}
.health-kv:last-child { border-bottom: none; }
.health-kv strong { text-align: right; }
.spark-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  height: 36px;
  margin-top: 10px;
}
.spark-bar {
  width: 18px;
  border-radius: 4px;
}
.spark-h1 { height: 28%; }
.spark-h2 { height: 52%; }
.spark-h3 { height: 76%; }
.spark-h4 { height: 100%; }
.spark-passed { background: var(--ok-fg); }
.spark-flaky { background: var(--warn-fg); }
.spark-failed { background: var(--err-fg); }
.spark-other { background: var(--muted); }
`
}

export function renderAppJs() {
  return `(function () {
  "use strict";

  const state = {
    index: null,
    journeyId: "",
    executionKey: "",
    caseKey: "",
    retryIndex: null,
  };

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeHref(url) {
    if (typeof url !== "string") return null;
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function badgeClass(status) {
    if (["passed", "success", "ran", "cached-local", "indexed", "direct"].includes(status)) return "badge badge-ok";
    if (["failed", "failure", "timedOut", "expired", "unauthorized"].includes(status)) return "badge badge-err";
    if (["flaky", "partial", "in-progress", "path-filtered", "incremental-unselected", "tag-unselected", "unmapped", "unselected", "downloadable"].includes(status)) {
      return "badge badge-warn";
    }
    return "badge badge-neutral";
  }

  function badge(label, status) {
    return el("span", { className: badgeClass(status || label) }, label);
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function copyCommandRow(label, command) {
    const row = el("div", { className: "cmd-row" });
    row.appendChild(el("span", { className: "muted" }, label + ":"));
    row.appendChild(el("code", null, command));
    const btn = el("button", { type: "button", className: "pill-btn" }, "Copy");
    btn.addEventListener("click", async () => {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(command);
        }
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1200);
      } catch {
        btn.textContent = "Copy failed";
      }
    });
    row.appendChild(btn);
    return row;
  }

  function readUrlState() {
    const params = new URLSearchParams(window.location.search);
    state.journeyId = params.get("journey") || "";
    state.executionKey = params.get("exec") || "";
    state.caseKey = params.get("case") || "";
    const retry = params.get("retry");
    state.retryIndex = retry !== null && retry !== "" && !Number.isNaN(Number(retry)) ? Number(retry) : null;
  }

  function pushUrlState() {
    const params = new URLSearchParams();
    if (state.journeyId) params.set("journey", state.journeyId);
    if (state.executionKey) params.set("exec", state.executionKey);
    if (state.caseKey) params.set("case", state.caseKey);
    if (state.retryIndex !== null) params.set("retry", String(state.retryIndex));
    const next = params.toString() ? "?" + params.toString() : window.location.pathname;
    if (window.location.search !== (params.toString() ? "?" + params.toString() : "")) {
      window.history.pushState(null, "", next);
    }
  }

  function caseKeyOf(cr) {
    return cr.targetId + "::" + (cr.project || "default");
  }

  function defaultAttemptFor(cr) {
    const attempts = cr.attempts || [];
    if (attempts.length === 0) return null;
    return attempts.find((a) => a.status === "failed" || a.status === "timedOut") || attempts[0];
  }

  function renderStepTree(steps) {
    const ul = el("ul", { className: "step-list" });
    for (const step of steps) {
      const li = el("li", { className: "step-item" });
      li.appendChild(el("span", null, step.title + " "));
      li.appendChild(el("span", { className: "muted" }, "(" + step.durationMs + " ms)"));
      if (step.subtitle) li.appendChild(el("span", { className: "badge badge-neutral" }, step.subtitle));
      if (step.error) li.appendChild(el("div", { className: "error-box" }, step.error));
      if (Array.isArray(step.steps) && step.steps.length > 0) {
        li.appendChild(renderStepTree(step.steps));
      }
      ul.appendChild(li);
    }
    return ul;
  }

  function render() {
    const index = state.index;
    if (!index) return;

    const journeys = index.catalog.journeys;
    if (!journeys.some((j) => j.id === state.journeyId)) {
      state.journeyId = journeys[0].id;
    }
    const journey = journeys.find((j) => j.id === state.journeyId);

    // Top summary
    const meta = document.getElementById("meta-summary");
    clear(meta);
    meta.appendChild(
      el(
        "span",
        null,
        "Schema v" +
          index.schemaVersion +
          " · " +
          index.executions.length +
          " execution(s) · " +
          index.stats.mappedHits +
          " mapped hit(s)"
      )
    );

    // Journey nav
    const navList = document.getElementById("journey-list");
    clear(navList);
    for (const j of journeys) {
      const li = el("li");
      const btn = el(
        "button",
        {
          type: "button",
          className: "nav-btn",
          "aria-pressed": j.id === journey.id ? "true" : "false",
        },
        j.title
      );
      btn.addEventListener("click", () => {
        state.journeyId = j.id;
        state.caseKey = "";
        state.retryIndex = null;
        pushUrlState();
        render();
      });
      li.appendChild(btn);
      navList.appendChild(li);
    }

    // Sidebar E2E System Health card
    const healthCard = document.getElementById("health-card");
    clear(healthCard);
    if (index.systemHealth) {
      const h = index.systemHealth;
      healthCard.appendChild(el("h3", null, "E2E System Health"));
      const rows = [
        ["Specs / tests", h.e2eSpecs.totalFiles + " / " + h.e2eSpecs.totalTests],
        ["PR gate tags", "@smoke " + h.e2eSpecs.tiers.smoke + " · @critical " + h.e2eSpecs.tiers.critical],
        ["Storybook quality", h.storybook.qualityStoryFiles + " files (" + h.storybook.mappedStoryTargets + " mapped)"],
        ["Mapped journeys", h.playground.journeys + " (" + h.playground.playwrightTargets + " E2E)"],
        ["Governance debt", h.governance.debtEntries + " entries (" + h.governance.expiredExceptions.length + " expired)"],
      ];
      for (const [k, v] of rows) {
        const kv = el("div", { className: "health-kv" });
        kv.appendChild(el("span", { className: "muted" }, k));
        kv.appendChild(el("strong", null, v));
        healthCard.appendChild(kv);
      }
    }

    // Status banners (truncation & isolated source errors)
    const banners = document.getElementById("status-banners");
    clear(banners);
    if (index.truncated) {
      banners.appendChild(el("div", { className: "banner banner-warn", role: "status" }, "Truncated index: " + index.truncationReason));
    }
    for (const err of index.sourceErrors || []) {
      banners.appendChild(
        el("div", { className: "banner banner-err", role: "alert" }, "[" + err.source + " / " + err.reasonCode + "] " + err.message)
      );
    }

    // Overview
    const overview = document.getElementById("overview-body");
    clear(overview);
    overview.appendChild(el("p", null, journey.summary));
    const envRow = el("div", { className: "btn-row" });
    envRow.appendChild(badge("Surface: " + journey.environment.surface, "neutral"));
    envRow.appendChild(badge("Runner: " + journey.environment.runner, "neutral"));
    for (const mock of journey.environment.mocks) {
      envRow.appendChild(badge("Mock: " + mock, "neutral"));
    }
    overview.appendChild(envRow);
    const boundaryList = el("ul");
    for (const b of journey.environment.boundaries) {
      boundaryList.appendChild(el("li", { className: "muted" }, b));
    }
    overview.appendChild(boundaryList);

    overview.appendChild(el("h3", null, "Local commands"));
    for (const target of journey.playwrightTargets) {
      const labelPrefix = journey.playwrightTargets.length > 1 ? "[" + target.id + "] " : "";
      overview.appendChild(copyCommandRow(labelPrefix + "Headless run", "pnpm playground run " + target.id));
      overview.appendChild(copyCommandRow(labelPrefix + "Fresh static run", "pnpm playground run " + target.id + " --static"));
      overview.appendChild(copyCommandRow(labelPrefix + "Playwright UI Mode", "pnpm playground debug " + target.id));
    }
    overview.appendChild(copyCommandRow("Pull PR CI evidence", "pnpm playground pull --pr <PR_NUMBER>"));

    // Storybook states
    const sbBody = document.getElementById("storybook-body");
    clear(sbBody);
    const sbCat = index.storybookCatalog;
    sbBody.appendChild(
      el(
        "p",
        { className: sbCat.available ? "muted" : "banner banner-warn" },
        sbCat.note || (sbCat.available ? "Storybook index available." : "Storybook index unavailable.")
      )
    );
    const sbGrid = el("div", { className: "grid-3" });
    for (const target of journey.storybookTargets) {
      const card = el("article", { className: "subcard" });
      const info = (sbCat.storyStatuses && sbCat.storyStatuses[target.storyId]) || null;
      card.appendChild(el("h3", null, target.title));
      const row = el("div", { className: "btn-row" });
      row.appendChild(
        badge(
          info && info.indexed ? (info.qualityTagged ? "indexed (quality)" : "indexed") : "cache-missing",
          info && info.indexed ? "indexed" : "partial"
        )
      );
      card.appendChild(row);
      card.appendChild(el("p", { className: "muted" }, "Proves: " + target.proves));
      card.appendChild(el("p", { className: "muted" }, "Does not prove: " + target.doesNotProve));
      const href = safeHref((info && info.permalink) || sbCat.baseUrl + "/?path=/story/" + encodeURIComponent(target.storyId));
      if (href) {
        const link = el(
          "a",
          { href, target: "_blank", rel: "noopener noreferrer" },
          "Open Storybook Canvas (" + target.storyId + ")"
        );
        card.appendChild(link);
      }
      sbGrid.appendChild(card);
    }
    sbBody.appendChild(sbGrid);

    // Checkpoint matrix
    const cpBody = document.getElementById("checkpoints-body");
    clear(cpBody);
    const tableWrap = el("div", { className: "table-wrap" });
    const table = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const col of ["Checkpoint", "Storybook", "Product E2E", "Jest / Related"]) {
      hr.appendChild(el("th", { scope: "col" }, col));
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const cp of journey.checkpoints) {
      const tr = el("tr");
      const c0 = el("td");
      c0.appendChild(el("strong", null, cp.title));
      c0.appendChild(el("div", { className: "muted" }, "Observable: " + cp.observable));
      tr.appendChild(c0);

      for (const kindGroup of [["storybook"], ["playwright"], ["jest", "visual"]]) {
        const td = el("td");
        const refs = cp.evidenceRefs.filter((r) => kindGroup.includes(r.kind));
        if (refs.length === 0) {
          td.appendChild(el("span", { className: "muted" }, "—"));
        } else {
          for (const ref of refs) {
            const box = el("div");
            box.appendChild(badge(ref.relation, ref.relation));
            box.appendChild(el("span", null, ref.note));
            td.appendChild(box);
          }
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    cpBody.appendChild(tableWrap);

    // Cross-run stability & flake history (strictly grouped by target + project + mode)
    const histBody = document.getElementById("history-body");
    clear(histBody);
    const journeyHistory = (index.history || []).filter((series) => series.journeyId === journey.id);
    if (journeyHistory.length === 0) {
      histBody.appendChild(
        el(
          "p",
          { className: "muted" },
          "No verified cross-run history recorded for this journey yet. Pull multiple PR runs or run local checks to track flake rate and p95 latency."
        )
      );
    } else {
      histBody.appendChild(
        el(
          "p",
          { className: "muted" },
          "Compared strictly within matching (target, project, mode) slices; unverified imports and unselected runs are excluded."
        )
      );
      const grid = el("div", { className: "grid-3" });
      for (const series of journeyHistory) {
        const card = el("article", { className: "subcard" });
        card.appendChild(el("h3", null, series.targetId + " [" + (series.project || series.source) + " · " + series.mode + "]"));
        const statsRow = el("div", { className: "btn-row" });
        statsRow.appendChild(badge("Runs: " + series.totalRuns, "neutral"));
        statsRow.appendChild(
          badge(
            "First-pass: " + (series.firstPassRate === null ? "—" : series.firstPassRate + "%"),
            series.firstPassRate === 100 ? "passed" : series.flakyRuns > 0 ? "flaky" : "failed"
          )
        );
        statsRow.appendChild(
          badge("Flaky: " + (series.flakyRate === null ? "—" : series.flakyRate + "%"), series.flakyRuns > 0 ? "flaky" : "passed")
        );
        statsRow.appendChild(badge("p95: " + series.p95DurationMs + " ms", "neutral"));
        if (series.recentStreak && series.recentStreak.count > 0) {
          statsRow.appendChild(
            badge("Streak: " + series.recentStreak.count + "x " + series.recentStreak.status, series.recentStreak.status)
          );
        }
        card.appendChild(statsRow);

        const maxDur = Math.max(1, ...series.points.map((pt) => pt.durationMs || 1));
        const spark = el("div", {
          className: "spark-row",
          role: "img",
          "aria-label":
            series.points.length +
            " historical runs: " +
            series.passedRuns +
            " passed, " +
            series.flakyRuns +
            " flaky, " +
            series.failedRuns +
            " failed",
        });
        for (const pt of series.points) {
          const ratio = (pt.durationMs || 1) / maxDur;
          const hCls = ratio >= 0.8 ? "spark-h4" : ratio >= 0.55 ? "spark-h3" : ratio >= 0.35 ? "spark-h2" : "spark-h1";
          const cls =
            (pt.outcome === "passed"
              ? "spark-bar spark-passed"
              : pt.outcome === "flaky"
                ? "spark-bar spark-flaky"
                : pt.outcome === "failed"
                  ? "spark-bar spark-failed"
                  : "spark-bar spark-other") + " " + hCls;
          const bar = el("span", {
            className: cls,
            title:
              (pt.prNumber ? "PR #" + pt.prNumber + " · " : "") +
              (pt.testedSha ? pt.testedSha.slice(0, 8) + " · " : "") +
              pt.outcome +
              " (" +
              pt.durationMs +
              " ms)",
          });
          spark.appendChild(bar);
        }
        card.appendChild(spark);
        grid.appendChild(card);
      }
      histBody.appendChild(grid);
    }

    // Executions and failure diagnosis
    const execBody = document.getElementById("executions-body");
    clear(execBody);

    if (index.executions.length === 0) {
      execBody.appendChild(
        el(
          "p",
          { className: "muted" },
          "No executions imported yet. Run \`pnpm playground run " + journey.id + "\` or \`pnpm playground pull --pr <num>\`."
        )
      );
      return;
    }

    if (!index.executions.some((e) => e.executionKey === state.executionKey)) {
      const failingExec = index.executions.find((e) => e.conclusion === "failure");
      state.executionKey = (failingExec || index.executions[0]).executionKey;
    }
    const activeExec = index.executions.find((e) => e.executionKey === state.executionKey);

    const execSelector = el("div", { className: "btn-row", role: "group", "aria-label": "Select execution" });
    for (const ex of index.executions) {
      const label =
        ex.source +
        " · " +
        (ex.prNumber ? "PR #" + ex.prNumber : ex.origin) +
        " · " +
        ex.conclusion +
        (ex.triggerStatus === "path-filtered" ? " (path-filtered)" : "");
      const btn = el(
        "button",
        {
          type: "button",
          className: "pill-btn",
          "aria-pressed": ex.executionKey === activeExec.executionKey ? "true" : "false",
        },
        label
      );
      btn.addEventListener("click", () => {
        state.executionKey = ex.executionKey;
        state.caseKey = "";
        state.retryIndex = null;
        pushUrlState();
        render();
      });
      execSelector.appendChild(btn);
    }
    execBody.appendChild(execSelector);

    // Active execution details
    const exCard = el("div", { className: "subcard" });
    const exBadges = el("div", { className: "btn-row" });
    exBadges.appendChild(badge("Source: " + activeExec.source, "neutral"));
    exBadges.appendChild(badge("Trigger: " + activeExec.triggerStatus, activeExec.triggerStatus));
    exBadges.appendChild(badge("Conclusion: " + activeExec.conclusion, activeExec.conclusion));
    exBadges.appendChild(badge("Completeness: " + activeExec.completeness, activeExec.completeness === "complete" ? "passed" : "partial"));
    exBadges.appendChild(
      badge(
        activeExec.revisionVerified ? "Revision verified" : "Revision unverified",
        activeExec.revisionVerified ? "passed" : "partial"
      )
    );
    exCard.appendChild(exBadges);
    exCard.appendChild(
      el(
        "p",
        { className: "muted" },
        "Mode: " +
          activeExec.mode +
          (activeExec.testedSha ? " · SHA: " + activeExec.testedSha.slice(0, 12) : "") +
          (activeExec.runAttempt ? " · Attempt #" + activeExec.runAttempt : "") +
          (activeExec.expiresAt ? " · Expires: " + activeExec.expiresAt : "")
      )
    );
    if (activeExec.completenessNote) exCard.appendChild(el("p", { className: "muted" }, activeExec.completenessNote));
    if (activeExec.revisionNote) exCard.appendChild(el("p", { className: "muted" }, activeExec.revisionNote));
    const runHref = safeHref(activeExec.runUrl);
    if (runHref) {
      exCard.appendChild(
        el("a", { href: runHref, target: "_blank", rel: "noopener noreferrer" }, "Open original CI run")
      );
    }
    execBody.appendChild(exCard);

    // Case results for active execution + journey
    const cases = index.caseResults.filter(
      (c) => c.executionKey === activeExec.executionKey && c.journeyId === journey.id
    );
    if (cases.length === 0) {
      execBody.appendChild(el("p", { className: "muted" }, "No mapped case results for this journey in the selected execution."));
      return;
    }

    if (!cases.some((c) => caseKeyOf(c) === state.caseKey)) {
      const preferred =
        cases.find((c) => c.outcome === "failed" || c.outcome === "flaky") || cases[0];
      state.caseKey = caseKeyOf(preferred);
    }
    const activeCase = cases.find((c) => caseKeyOf(c) === state.caseKey);

    const caseSelector = el("div", { className: "btn-row", role: "group", "aria-label": "Select case" });
    for (const c of cases) {
      const key = caseKeyOf(c);
      const btn = el(
        "button",
        {
          type: "button",
          className: "pill-btn",
          "aria-pressed": key === state.caseKey ? "true" : "false",
        },
        c.targetId + (c.project ? " [" + c.project + "]" : "") + " — " + c.outcome
      );
      btn.addEventListener("click", () => {
        state.caseKey = key;
        state.retryIndex = null;
        pushUrlState();
        render();
      });
      caseSelector.appendChild(btn);
    }
    execBody.appendChild(el("h3", null, "Mapped cases"));
    execBody.appendChild(caseSelector);

    const casePanel = el("div", { className: "subcard" });
    const caseHeader = el("div", { className: "btn-row" });
    caseHeader.appendChild(badge("Outcome: " + activeCase.outcome, activeCase.outcome));
    caseHeader.appendChild(badge("Selection: " + activeCase.selectionStatus, activeCase.selectionStatus));
    if (activeCase.gateConclusion) {
      caseHeader.appendChild(badge("Gate: " + activeCase.gateConclusion, activeCase.outcome));
    }
    casePanel.appendChild(caseHeader);
    casePanel.appendChild(el("p", null, activeCase.title || activeCase.targetId));

    const attempts = activeCase.attempts || [];
    if (attempts.length === 0) {
      casePanel.appendChild(
        el("p", { className: "muted" }, "No executed attempts recorded (" + activeCase.selectionStatus + ").")
      );
      execBody.appendChild(casePanel);
      return;
    }

    if (state.retryIndex === null || !attempts.some((a) => a.retryIndex === state.retryIndex)) {
      const def = defaultAttemptFor(activeCase);
      state.retryIndex = def ? def.retryIndex : attempts[0].retryIndex;
    }
    const activeAttempt = attempts.find((a) => a.retryIndex === state.retryIndex) || attempts[0];

    const attemptSelector = el("div", { className: "btn-row", role: "group", "aria-label": "Select attempt" });
    for (const att of attempts) {
      const btn = el(
        "button",
        {
          type: "button",
          className: "pill-btn",
          "aria-pressed": att.retryIndex === activeAttempt.retryIndex ? "true" : "false",
        },
        "Attempt #" + att.retryIndex + " (" + att.status + ", " + att.durationMs + " ms)"
      );
      btn.addEventListener("click", () => {
        state.retryIndex = att.retryIndex;
        pushUrlState();
        render();
      });
      attemptSelector.appendChild(btn);
    }
    casePanel.appendChild(attemptSelector);

    const attBadges = el("div", { className: "btn-row" });
    attBadges.appendChild(badge("Attempt status: " + activeAttempt.status, activeAttempt.status));
    attBadges.appendChild(
      badge(activeAttempt.hasTrace ? "Trace retained" : "No trace attached", activeAttempt.hasTrace ? "passed" : "neutral")
    );
    casePanel.appendChild(attBadges);

    if (activeAttempt.errorSummary) {
      casePanel.appendChild(el("div", { className: "error-box", role: "alert" }, activeAttempt.errorSummary));
    }

    if (activeAttempt.steps && activeAttempt.steps.length > 0) {
      casePanel.appendChild(el("h3", null, "Recorded steps"));
      casePanel.appendChild(renderStepTree(activeAttempt.steps));
    }

    if (activeAttempt.artifacts && activeAttempt.artifacts.length > 0) {
      casePanel.appendChild(el("h3", null, "Evidence & native viewer"));
      for (const art of activeAttempt.artifacts) {
        const line = el("div", { className: "btn-row" });
        line.appendChild(badge(art.kind, art.availability));
        line.appendChild(el("span", null, art.name + " (" + art.availability + ")"));
        if (art.expiresAt) line.appendChild(el("span", { className: "muted" }, "expires " + art.expiresAt));
        const artHref = safeHref(art.remoteUrl);
        if (artHref) {
          line.appendChild(el("a", { href: artHref, target: "_blank", rel: "noopener noreferrer" }, "Open CI run"));
        }
        casePanel.appendChild(line);
      }
      casePanel.appendChild(
        copyCommandRow(
          "Open native Trace/Report",
          "pnpm playground trace " +
            activeExec.executionKey +
            " " +
            activeCase.targetId +
            " --retry " +
            activeAttempt.retryIndex
        )
      );
    }

    execBody.appendChild(casePanel);
  }

  async function boot() {
    readUrlState();
    try {
      const res = await fetch("/index.json", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load /index.json (" + res.status + ")");
      state.index = await res.json();
      render();
    } catch (err) {
      const banners = document.getElementById("status-banners");
      clear(banners);
      banners.appendChild(
        el("div", { className: "banner banner-err", role: "alert" }, err instanceof Error ? err.message : String(err))
      );
    }
  }

  window.addEventListener("popstate", () => {
    readUrlState();
    render();
  });

  boot();
})();
`
}
