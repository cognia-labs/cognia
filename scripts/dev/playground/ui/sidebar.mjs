/** Sidebar: status and surface filters, the journey list, repository E2E health. */

import { Disclosure, Empty, Facts, Segmented, SelectField, h } from "./dom.mjs"
import { Icon } from "./icons.mjs"
import { STATUS_FILTERS, filterJourneys, statusCounts } from "./model.mjs"
import { JourneyDot, TargetCounts } from "./parts.mjs"
import { hrefFor, openJourney, rerender, routeClick, state } from "./state.mjs"

const byId = (id) => document.getElementById(id)

/** Journeys passing every sidebar filter, in catalog order. */
export function visibleJourneys() {
  return filterJourneys(state.index.catalog.journeys, state.outcomes, state)
}

function JourneyLink(journey) {
  const active = journey.id === state.journeyId
  return h(
    "a",
    {
      className: "journey-link",
      href: hrefFor({ journeyId: journey.id }),
      "aria-current": active ? "page" : null,
      "data-focus-key": `journey:${journey.id}`,
      onClick: (event) => routeClick(event, () => !active && openJourney(journey.id)),
    },
    JourneyDot(state.outcomes.get(journey.id)),
    h(
      "span",
      { className: "journey-text" },
      h("span", { className: "journey-title" }, journey.title),
      TargetCounts(journey, { compact: true })
    )
  )
}

function Filters() {
  const { journeys } = state.index.catalog
  // Counts follow the search and surface filters, not the status filter itself.
  const counts = statusCounts(
    filterJourneys(journeys, state.outcomes, { ...state, status: "all" }),
    state.outcomes
  )
  const surfaces = [...new Set(journeys.map((j) => j.environment.surface))]
  return [
    Segmented({
      label: "Filter by status",
      className: "segmented status-filter",
      items: STATUS_FILTERS.map((filter) => ({ ...filter, count: counts[filter.key] })),
      active: state.status,
      focusKey: "status",
      onSelect: (status) => {
        state.status = status
        rerender()
      },
    }),
    surfaces.length > 1
      ? SelectField({
          id: "surface-filter",
          label: "Surface",
          value: state.surface,
          options: [
            { value: "all", label: "All surfaces" },
            ...surfaces.map((s) => ({ value: s, label: s })),
          ],
          focusKey: "surface",
          onChange: (surface) => {
            state.surface = surface
            rerender()
          },
        })
      : null,
  ]
}

export function renderSidebar() {
  byId("sidebar-filters").replaceChildren(...Filters().filter(Boolean))
  const visible = visibleJourneys()
  byId("journey-nav").replaceChildren(
    h(
      "a",
      {
        className: "nav-overview",
        href: hrefFor({}),
        "aria-current": state.journeyId ? null : "page",
        "data-focus-key": "overview",
        onClick: (event) => routeClick(event, () => state.journeyId && openJourney("")),
      },
      Icon("grid"),
      "Overview"
    ),
    h(
      "p",
      { className: "nav-label" },
      "Journeys",
      h(
        "span",
        { className: "count" },
        visible.length === state.index.catalog.journeys.length
          ? String(visible.length)
          : `${visible.length} of ${state.index.catalog.journeys.length}`
      )
    ),
    visible.length === 0
      ? Empty("No journeys match these filters.")
      : h(
          "ul",
          { className: "journey-list" },
          visible.map((journey) => h("li", null, JourneyLink(journey)))
        )
  )
}

export function HealthPanel(health) {
  const { e2eSpecs, storybook, governance, playground, nextCandidates } = health
  const refs = playground.evidenceRefs
  return Disclosure(
    {
      id: "health",
      summary: [Icon("activity"), "Repository E2E health"],
      defaultOpen: false,
      className: "disclosure health",
    },
    Facts(
      [
        ["Spec files", String(e2eSpecs.totalFiles)],
        ["Tests", String(e2eSpecs.totalTests)],
        ["Tagged @smoke", String(e2eSpecs.tiers.smoke)],
        ["Tagged @critical", String(e2eSpecs.tiers.critical)],
        ["Storybook quality files", String(storybook.qualityStoryFiles)],
        ["Mapped journeys", String(playground.journeys)],
        [
          "Checkpoint references",
          `${refs.direct} direct, ${refs.related} related, ${refs.unmapped} unmapped`,
        ],
        [
          "Governance exceptions",
          `${governance.debtEntries}, ${governance.expiredExceptions.length} expired`,
        ],
      ],
      "facts facts-compact"
    ),
    governance.expiredExceptions.length > 0
      ? [
          h("h4", null, "Expired governance exceptions"),
          h(
            "ul",
            { className: "plain-list" },
            governance.expiredExceptions.map((entry) => h("li", null, entry))
          ),
        ]
      : null,
    nextCandidates.length > 0
      ? [
          h("h4", null, "Gate specs no journey maps yet"),
          h(
            "ul",
            { className: "plain-list" },
            nextCandidates.map((c) =>
              h("li", null, h("code", null, c.file.replace(/^tests\/e2e\//, "")))
            )
          ),
        ]
      : null
  )
}
