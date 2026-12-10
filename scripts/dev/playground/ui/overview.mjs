/** Overview: every journey drawn as a line of checkpoint stops, and the latest executions. */

import { Chip, CommandRow, DataTable, Empty, Meter, SafeLink, Section, Time, h } from "./dom.mjs"
import { Icon, SOURCE_ICONS } from "./icons.mjs"
import { revealCheckpoint } from "./journey.mjs"
import { STATUS_FILTERS, filterJourneys, lastRunAt, statusCounts, toneOf } from "./model.mjs"
import { JourneyDot, LaneSummary, RouteMap } from "./parts.mjs"
import { hrefFor, openJourney, rerender, routeClick, state } from "./state.mjs"

function catalogSentence(journeys) {
  const sum = (pick) => journeys.reduce((total, j) => total + pick(j).length, 0)
  return (
    `${journeys.length} journeys map ${sum((j) => j.playwrightTargets)} E2E tests, ` +
    `${sum((j) => j.storybookTargets)} Storybook states and ${sum((j) => j.jestTargets)} Jest suites ` +
    `onto ${sum((j) => j.checkpoints)} checkpoints.`
  )
}

/** Journey counts per status; each tile filters the board and the sidebar (again to clear). */
function StatusTiles(journeys) {
  const counts = statusCounts(journeys, state.outcomes)
  const statuses = STATUS_FILTERS.filter((f) => f.key !== "all")
  return h(
    "div",
    { className: "status-tiles" },
    h(
      "div",
      { className: "tiles", role: "group", "aria-label": "Show journeys by status" },
      statuses.map((status) => {
        const active = state.status === status.key
        return h(
          "button",
          {
            type: "button",
            className: `tile tone-${status.tone}`,
            "aria-pressed": String(active),
            "data-focus-key": `tile:${status.key}`,
            onClick: () => {
              state.status = active ? "all" : status.key
              rerender()
            },
          },
          h("span", { className: "tile-count" }, String(counts[status.key])),
          h(
            "span",
            { className: "tile-label" },
            h("span", { className: `dot tone-${status.tone}`, "aria-hidden": "true" }),
            status.label
          )
        )
      })
    ),
    Meter(
      statuses.map((s) => ({ value: counts[s.key], tone: s.tone })),
      statuses.map((s) => `${counts[s.key]} ${s.label.toLowerCase()}`).join(", ")
    )
  )
}

function JourneyLine(journey) {
  const outcomes = state.outcomes.get(journey.id)
  const open = () => openJourney(journey.id)
  return h(
    "li",
    { className: "line" },
    h(
      "div",
      { className: "line-head" },
      JourneyDot(outcomes),
      h(
        "div",
        { className: "line-title" },
        h(
          "a",
          { href: hrefFor({ journeyId: journey.id }), onClick: (event) => routeClick(event, open) },
          journey.title
        ),
        h("span", { className: "muted" }, journey.environment.surface)
      )
    ),
    RouteMap(journey, outcomes, {
      compact: true,
      onSelect: (checkpointId) => {
        open()
        requestAnimationFrame(() => revealCheckpoint(checkpointId, { instant: true }))
      },
    }),
    LaneSummary(journey, outcomes),
    h("span", { className: "line-time" }, Time(lastRunAt(state.index, outcomes)))
  )
}

function Lines(journeys) {
  if (journeys.length === 0)
    return Empty("No journeys match these filters. Clear the search or pick another status.")
  return h(
    "div",
    { className: "board" },
    h(
      "div",
      { className: "board-head", "aria-hidden": "true" },
      h("span", null, "Journey"),
      h("span", null, "Checkpoints"),
      h("span", null, "Evidence lanes"),
      h("span", null, "Last run")
    ),
    h("ol", { className: "lines", "aria-label": "Journeys" }, journeys.map(JourneyLine))
  )
}

function RecentExecutions() {
  const { executions } = state.index
  if (executions.length === 0) {
    return Empty(
      "No executions recorded yet. Run a target locally or pull a pull request's CI evidence.",
      CommandRow("pnpm playground pull --pr <number>")
    )
  }
  return DataTable({
    caption: "Most recent executions",
    columns: [
      { label: "Source" },
      { label: "Origin" },
      { label: "Conclusion" },
      { label: "Completeness" },
      { label: "Recorded", className: "num" },
      { label: "Run", className: "num" },
    ],
    rows: executions.slice(0, 8).map((execution) => ({
      cells: [
        h(
          "span",
          { className: "with-icon" },
          Icon(SOURCE_ICONS[execution.source]),
          execution.source
        ),
        execution.prNumber ? `PR #${execution.prNumber}` : execution.origin,
        Chip(execution.conclusion, toneOf("conclusion", execution.conclusion)),
        Chip(execution.completeness, toneOf("completeness", execution.completeness)),
        Time(execution.createdAt),
        SafeLink(execution.runUrl, "Open") ?? h("span", { className: "muted" }, "local"),
      ],
    })),
  })
}

export function OverviewView() {
  const all = state.index.catalog.journeys
  const journeys = filterJourneys(all, state.outcomes, state)
  const newest = state.index.executions[0]?.createdAt ?? null
  return [
    h(
      "header",
      { className: "page-head" },
      h("div", { className: "page-title" }, h("h2", null, "Overview")),
      h("p", { className: "lead" }, catalogSentence(all)),
      h(
        "p",
        { className: "meta inline-list" },
        h("span", { className: "with-icon" }, Icon("clock"), "Latest evidence ", Time(newest)),
        h(
          "span",
          { className: "with-icon" },
          Icon("activity"),
          `${state.index.executions.length} executions recorded`
        )
      ),
      StatusTiles(all)
    ),
    Section(
      {
        id: "journeys",
        title: "Journey lines",
        icon: "route",
        description:
          journeys.length === all.length
            ? "Each line is a journey and each stop a checkpoint, coloured by its latest evidence. Select a stop to open it."
            : `Showing ${journeys.length} of ${all.length} journeys; clear the filters to see the rest.`,
      },
      Lines(journeys)
    ),
    Section({ id: "recent", title: "Recent executions", icon: "activity" }, RecentExecutions()),
  ]
}
