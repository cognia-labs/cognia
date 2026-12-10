/**
 * Page chrome around the views: topbar controls, theme, keyboard shortcuts,
 * banners, and live reload of `/index.json` when a local run or pull rebuilds it.
 */

import { Button, h, showToast } from "./dom.mjs"
import { Icon } from "./icons.mjs"
import { adjacentId, formatTimestamp, indexChanges } from "./model.mjs"
import { HealthPanel, visibleJourneys } from "./sidebar.mjs"
import { openJourney, rerender, setIndex, state } from "./state.mjs"

const byId = (id) => document.getElementById(id)

// ── Theme ────────────────────────────────────────────────────────────────────

const THEMES = [
  { key: "system", label: "System theme", icon: "monitor" },
  { key: "light", label: "Light theme", icon: "sun" },
  { key: "dark", label: "Dark theme", icon: "moon" },
]
const THEME_KEY = "journey-playground.theme"

function storedTheme() {
  try {
    const value = window.localStorage.getItem(THEME_KEY)
    return THEMES.some((t) => t.key === value) ? value : "system"
  } catch {
    return "system"
  }
}

let theme = storedTheme()

function applyTheme() {
  if (theme === "system") delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}

function cycleTheme() {
  theme = THEMES[(THEMES.findIndex((t) => t.key === theme) + 1) % THEMES.length].key
  try {
    window.localStorage.setItem(THEME_KEY, theme)
  } catch {
    // Preference only lasts for this page load.
  }
  applyTheme()
  renderControls()
}

// ── Live reload ──────────────────────────────────────────────────────────────

const POLL_MS = 4000
let etag = null
let live = true

/** First load; remembers the ETag that later polls compare against. */
export async function loadIndex() {
  const response = await fetch("/index.json", { cache: "no-store" })
  if (!response.ok) {
    throw new Error(
      response.status === 404
        ? "No index yet: run `pnpm playground open` to build it."
        : `Could not load index.json (HTTP ${response.status}).`
    )
  }
  etag = response.headers.get("ETag")
  return response.json()
}

async function poll() {
  if (!live || !state.index || document.visibilityState !== "visible") return
  // An open <select> would close under a re-render; pick the change up next time.
  if (document.activeElement?.tagName === "SELECT") return
  try {
    const response = await fetch("/index.json", {
      cache: "no-store",
      headers: etag ? { "If-None-Match": etag } : {},
    })
    if (response.status === 304 || !response.ok) return
    const nextTag = response.headers.get("ETag")
    if (nextTag && nextTag === etag) return
    const next = await response.json()
    etag = nextTag
    const { added } = indexChanges(state.index, next)
    setIndex(next)
    renderIndexChrome()
    rerender()
    pulseLive()
    showToast(
      added > 0
        ? `Index rebuilt with ${added} new execution${added === 1 ? "" : "s"}.`
        : "Index rebuilt.",
      "info"
    )
  } catch {
    // The server is gone or restarting; the next poll tries again.
  }
}

// ── Topbar ───────────────────────────────────────────────────────────────────

/** The live dot rings once when a rebuilt index arrives, so the reader sees the page changed under them. */
function pulseLive() {
  const dot = byId("topbar-actions")?.querySelector(".live-dot")
  if (!dot) return
  dot.classList.remove("is-pulsing")
  void dot.getBoundingClientRect()
  dot.classList.add("is-pulsing")
}

function renderControls() {
  const current = THEMES.find((t) => t.key === theme)
  byId("topbar-actions").replaceChildren(
    Button({
      label: [
        h("span", {
          className: `live-dot dot tone-${live ? "ok" : "neutral"}`,
          "aria-hidden": "true",
        }),
        live ? "Live" : "Paused",
      ],
      pressed: live,
      ariaLabel: "Live reload",
      title: live ? "Reload automatically when the index is rebuilt" : "Automatic reload is paused",
      className: "btn btn-ghost",
      focusKey: "live",
      onClick: () => {
        live = !live
        renderControls()
        if (live) poll()
      },
    }),
    Button({
      label: current.label,
      icon: current.icon,
      title: "Switch theme (t)",
      className: "btn btn-ghost",
      focusKey: "theme",
      onClick: cycleTheme,
    }),
    Button({
      label: "Shortcuts",
      icon: "keyboard",
      title: "Keyboard shortcuts (?)",
      className: "btn btn-ghost btn-shortcuts",
      focusKey: "shortcuts",
      onClick: openShortcuts,
    })
  )
}

/** Index meta line, banners and the repository health panel: everything that changes only with the index. */
export function renderIndexChrome() {
  const { executions, generatedAt, truncated, truncationReason, sourceErrors, systemHealth } =
    state.index
  byId("index-meta").textContent =
    `${executions.length} execution${executions.length === 1 ? "" : "s"}, built ${formatTimestamp(generatedAt)}`
  byId("banners").replaceChildren(
    ...(truncated
      ? [
          h(
            "p",
            { className: "banner tone-warn" },
            Icon("alert"),
            `Index truncated: ${truncationReason}`
          ),
        ]
      : []),
    ...sourceErrors.map((error) =>
      h(
        "p",
        { className: "banner tone-err" },
        Icon("alert"),
        h("strong", null, `${error.source}, ${error.reasonCode}: `),
        error.message
      )
    )
  )
  byId("health").replaceChildren(...(systemHealth ? [HealthPanel(systemHealth)] : []))
}

// ── Keyboard ─────────────────────────────────────────────────────────────────

function openShortcuts() {
  const dialog = byId("shortcuts")
  if (dialog && !dialog.open) dialog.showModal()
}

function onKeydown(event) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  if (byId("shortcuts")?.open) return
  const target = event.target
  if (target instanceof Element && target.closest("input, select, textarea, [contenteditable]")) {
    if (event.key === "Escape" && target.id === "journey-search") target.blur()
    return
  }
  switch (event.key) {
    case "/":
      event.preventDefault()
      byId("journey-search").focus()
      break
    case "j":
    case "k": {
      const next = adjacentId(
        visibleJourneys().map((j) => j.id),
        state.journeyId,
        event.key === "j" ? 1 : -1
      )
      if (next && next !== state.journeyId) openJourney(next)
      break
    }
    case "o":
      if (state.journeyId) openJourney("")
      break
    case "t":
      cycleTheme()
      break
    case "?":
      openShortcuts()
      break
    default:
  }
}

export function initChrome() {
  applyTheme()
  renderControls()
  document.addEventListener("keydown", onKeydown)
  window.setInterval(poll, POLL_MS)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") poll()
  })
}
