/**
 * Journey Playground workbench entry point: loads `/index.json` (built by
 * `pnpm playground open`), renders the overview or one journey, and keeps
 * the sidebar in step. Read-only.
 */

import { initChrome, loadIndex, renderIndexChrome } from "./chrome.mjs"
import { h, preservingFocus, watchSections } from "./dom.mjs"
import { JourneyView } from "./journey.mjs"
import { OverviewView } from "./overview.mjs"
import { renderSidebar } from "./sidebar.mjs"
import { readUrl, setIndex, setRenderer, state } from "./state.mjs"

const byId = (id) => document.getElementById(id)

function renderPage() {
  if (!state.index) return
  const journey = state.index.catalog.journeys.find((j) => j.id === state.journeyId) ?? null
  if (!journey) state.journeyId = ""
  let nav = null
  preservingFocus(() => {
    renderSidebar()
    if (journey) {
      const view = JourneyView(journey)
      nav = view.nav
      byId("view").replaceChildren(...view.nodes)
      document.title = `${journey.title} · Journey Playground`
    } else {
      byId("view").replaceChildren(...OverviewView())
      document.title = "Overview · Journey Playground"
    }
  })
  watchSections(nav)
}

async function boot() {
  setRenderer(renderPage)
  initChrome()
  readUrl()
  try {
    setIndex(await loadIndex())
  } catch (error) {
    byId("view").replaceChildren(
      h(
        "p",
        { className: "banner tone-err" },
        error instanceof Error ? error.message : String(error)
      )
    )
    return
  }
  renderIndexChrome()
  renderPage()
}

byId("journey-search").addEventListener("input", (event) => {
  state.query = event.target.value
  renderPage()
})

window.addEventListener("popstate", () => {
  readUrl()
  renderPage()
})

boot()
