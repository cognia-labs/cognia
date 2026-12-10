/**
 * Journey-domain components shared by the sidebar, the overview and the
 * journey page: target counts, lane summaries and the checkpoint route.
 */

import { Pip, StatusDot, h } from "./dom.mjs"
import { Icon, LANE_ICONS } from "./icons.mjs"
import { checkpointLanes, checkpointStatus, journeyStatus, laneTargets, toneOf } from "./model.mjs"

/** Checkpoint status key → how its stop is drawn. */
const STOP_STATE = { failed: "ran", flaky: "ran", passed: "ran", gap: "gap" }

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`
}

/** Surface and target counts as a quiet inline list; `compact` drops the surface and shortens the nouns. */
export function TargetCounts(journey, { compact = false } = {}) {
  const { playwrightTargets: e2e, storybookTargets: stories, jestTargets: jest } = journey
  const parts = [
    compact ? null : journey.environment.surface,
    e2e.length
      ? compact
        ? `${e2e.length} E2E`
        : plural(e2e.length, "E2E test", "E2E tests")
      : null,
    stories.length ? plural(stories.length, "story", "stories") : null,
    jest.length
      ? compact
        ? `${jest.length} Jest`
        : plural(jest.length, "Jest suite", "Jest suites")
      : null,
  ].filter(Boolean)
  return h(
    "span",
    { className: "inline-list" },
    parts.map((part) => h("span", null, part))
  )
}

export function JourneyDot(journeyOutcomes) {
  const status = journeyStatus(journeyOutcomes)
  return StatusDot(status.tone, status.label)
}

function laneLabel(lane) {
  const state =
    lane.state === "ran"
      ? `latest run ${lane.outcome}`
      : lane.state === "pending"
        ? "mapped, not run yet"
        : lane.state === "gap"
          ? "no mapped test yet"
          : "no evidence on this lane"
  return `${lane.label}: ${state}`
}

/** Per lane: its icon and one pip per mapped target, coloured by the target's latest outcome. */
export function LaneSummary(journey, journeyOutcomes) {
  return h(
    "div",
    { className: "lane-summary" },
    laneTargets(journey, journeyOutcomes).map((lane) =>
      h(
        "span",
        { className: lane.targets.length ? "lane" : "lane lane-empty" },
        Icon(LANE_ICONS[lane.key], { label: lane.label, size: 14 }),
        lane.targets.length === 0
          ? h("span", { className: "lane-none" }, "none")
          : h(
              "span",
              { className: "pips" },
              lane.targets.map((target) =>
                Pip({
                  tone: target.outcome ? toneOf("outcome", target.outcome) : "neutral",
                  state: target.outcome ? "ran" : "pending",
                  label: `${lane.label} ${target.id}: ${target.outcome ?? "not run yet"}`,
                })
              )
            )
      )
    )
  )
}

let animatedJourney = null

/**
 * The journey as a route: checkpoints are numbered stops in order. The full
 * route adds a pip per evidence lane under each stop; `compact` keeps only the
 * stops and names. Selecting a stop calls `onSelect(checkpointId)`.
 *
 * The track draws itself the first time a journey's full route is shown —
 * the page's one orchestrated motion — and stays still on re-renders.
 */
export function RouteMap(journey, journeyOutcomes, { onSelect, compact = false } = {}) {
  const animate = !compact && animatedJourney !== journey.id
  if (!compact) animatedJourney = journey.id
  return h(
    "ol",
    {
      className: `route${compact ? " route-compact" : ""}${animate ? " route-enter" : ""}`,
      "aria-label": compact ? `${journey.title}: checkpoints` : "Checkpoints in journey order",
    },
    journey.checkpoints.map((checkpoint, i) => {
      const lanes = checkpointLanes(checkpoint, journeyOutcomes)
      const status = checkpointStatus(lanes)
      const station = h(
        "li",
        { className: "station" },
        h(
          "button",
          {
            type: "button",
            className: `stop stop-${STOP_STATE[status.key] ?? "pending"} tone-${status.tone}`,
            title: `${checkpoint.title}: ${status.label}`,
            "aria-label": `Checkpoint ${i + 1}, ${checkpoint.title}: ${status.label}. Show its evidence.`,
            "data-focus-key": `stop:${journey.id}:${checkpoint.id}`,
            onClick: () => onSelect?.(checkpoint.id),
          },
          String(i + 1)
        ),
        h("span", { className: "station-name" }, checkpoint.title),
        compact
          ? null
          : h(
              "span",
              { className: "station-lanes" },
              lanes.map((lane) =>
                Pip({
                  text: lane.short,
                  tone: lane.tone,
                  state: lane.state,
                  label: laneLabel(lane),
                })
              )
            )
      )
      station.style.setProperty("--i", String(i))
      return station
    })
  )
}

/** Legend for the stops and pips of a route. */
export function RouteLegend() {
  const item = (pip, text) => h("li", null, pip, text)
  return h(
    "ul",
    { className: "route-legend", "aria-label": "Legend" },
    item(Pip({ text: "S", tone: "ok", label: "Storybook" }), "Storybook"),
    item(Pip({ text: "E", tone: "ok", label: "Product E2E" }), "Product E2E"),
    item(Pip({ text: "J", tone: "ok", label: "Jest and visual" }), "Jest & visual"),
    item(Pip({ state: "pending", label: "Mapped, not run yet" }), "not run yet"),
    item(Pip({ state: "gap", tone: "warn", label: "No mapped test" }), "no mapped test")
  )
}
