/**
 * Workbench state. What identifies a view lives in the URL (`journey`, `exec`,
 * `vs`, `case`, `retry`) so back/forward and shared links reproduce it; list
 * filters and display preferences stay in memory.
 */

import { latestOutcomes } from "./model.mjs"

export const state = {
  index: null,
  /** journeyId → latest outcome per target, from `latestOutcomes()`. */
  outcomes: new Map(),
  /** Empty = the overview. */
  journeyId: "",
  executionKey: "",
  /** Execution to compare the selected one with. */
  compareKey: "",
  caseKey: "",
  retry: null,
  query: "",
  surface: "all",
  status: "all",
  runMode: "run",
  failedStepsOnly: false,
}

let renderPage = () => {}

export function setRenderer(fn) {
  renderPage = fn
}

export function rerender() {
  renderPage()
}

export function setIndex(index) {
  state.index = index
  state.outcomes = latestOutcomes(index)
}

export function readUrl() {
  const params = new URLSearchParams(window.location.search)
  state.journeyId = params.get("journey") ?? ""
  state.executionKey = params.get("exec") ?? ""
  state.compareKey = params.get("vs") ?? ""
  state.caseKey = params.get("case") ?? ""
  const retry = params.get("retry")
  state.retry = retry !== null && /^\d+$/.test(retry) ? Number(retry) : null
}

export function queryFor({
  journeyId = "",
  executionKey = "",
  compareKey = "",
  caseKey = "",
  retry = null,
}) {
  const params = new URLSearchParams()
  if (journeyId) params.set("journey", journeyId)
  if (executionKey) params.set("exec", executionKey)
  if (compareKey) params.set("vs", compareKey)
  if (caseKey) params.set("case", caseKey)
  if (retry !== null) params.set("retry", String(retry))
  const query = params.toString()
  return query ? `?${query}` : ""
}

/** An `href` for a view: its query, or the bare page for the overview. */
export function hrefFor(view) {
  return queryFor(view) || window.location.pathname
}

/** Apply `patch`, record it in history, and re-render. */
export function navigate(patch) {
  Object.assign(state, patch)
  const query = queryFor(state)
  if (query !== window.location.search) window.history.pushState(null, "", hrefFor(state))
  renderPage()
}

/** Open a journey (empty id = the overview) with fresh evidence selection. */
export function openJourney(journeyId) {
  navigate({ journeyId, executionKey: "", compareKey: "", caseKey: "", retry: null })
  window.scrollTo({ top: 0 })
}

/** A same-page link that navigates in place unless the reader asks for a new tab. */
export function routeClick(event, go) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  go()
}
