/** One journey: its route, evidence, checkpoints, stability, stories and local commands. */

import {
  Chip,
  CommandRow,
  CopyButton,
  DataTable,
  Disclosure,
  Empty,
  Facts,
  Meter,
  SafeLink,
  Section,
  SectionNav,
  Segmented,
  SparkBars,
  StatusBadge,
  StatusDot,
  h,
  reducedMotion,
} from "./dom.mjs"
import { EvidenceSection } from "./evidence.mjs"
import { Icon, LANE_ICONS } from "./icons.mjs"
import {
  LANES,
  RUN_MODES,
  checkpointLanes,
  checkpointStatus,
  evidenceCoverage,
  evidenceOutcome,
  formatDuration,
  journeyStatus,
  runCommand,
  sparkGeometry,
  toneOf,
} from "./model.mjs"
import { RouteLegend, RouteMap, TargetCounts } from "./parts.mjs"
import { hrefFor, openJourney, rerender, routeClick, state } from "./state.mjs"

/**
 * Scroll to a checkpoint's row and flash it once, so the reader sees where the
 * stop led. `instant` jumps without the smooth scroll: arriving from another
 * view the whole page changed anyway.
 */
export function revealCheckpoint(checkpointId, { instant = false } = {}) {
  const row = document.getElementById(`checkpoint-${checkpointId}`)
  if (!row) return
  row.scrollIntoView({
    behavior: instant || reducedMotion() ? "instant" : "smooth",
    block: "center",
  })
  row.classList.remove("is-flashing")
  void row.offsetWidth
  row.classList.add("is-flashing")
}

function JourneyHeader(journey, journeyOutcomes) {
  const { runner, mocks } = journey.environment
  return h(
    "header",
    { className: "page-head" },
    h(
      "a",
      {
        className: "crumb",
        href: hrefFor({}),
        onClick: (event) => routeClick(event, () => openJourney("")),
      },
      Icon("grid", { size: 14 }),
      "Overview"
    ),
    h(
      "div",
      { className: "page-title" },
      h("h2", null, journey.title),
      StatusBadge(journeyStatus(journeyOutcomes)),
      h(
        "div",
        { className: "page-actions" },
        CopyButton({
          text: () => window.location.href,
          label: "Copy link",
          what: "to this view",
          icon: "link",
        })
      )
    ),
    h("p", { className: "lead" }, journey.summary),
    h(
      "p",
      { className: "inline-list meta" },
      TargetCounts(journey),
      h("span", null, `runner ${runner}`),
      mocks.length > 0
        ? h("span", null, mocks.length === 1 ? "1 mock" : `${mocks.length} mocks`)
        : null
    )
  )
}

function RoutePanel(journey, journeyOutcomes) {
  const coverage = evidenceCoverage(journey)
  const { mocks, boundaries } = journey.environment
  return h(
    "div",
    { className: "route-panel" },
    RouteMap(journey, journeyOutcomes, { onSelect: (id) => revealCheckpoint(id) }),
    h(
      "div",
      { className: "route-foot" },
      RouteLegend(),
      h(
        "div",
        { className: "coverage" },
        h("span", { className: "muted" }, "Evidence references"),
        Meter(
          [
            { value: coverage.direct, tone: "ok" },
            { value: coverage.related, tone: "info" },
            { value: coverage.unmapped, tone: "warn" },
          ],
          `${coverage.direct} direct, ${coverage.related} related, ${coverage.unmapped} unmapped`
        ),
        h(
          "span",
          { className: "coverage-counts" },
          h("span", { className: "tone-ok tone-text" }, `${coverage.direct} direct`),
          h("span", { className: "tone-info tone-text" }, `${coverage.related} related`),
          h("span", { className: "tone-warn tone-text" }, `${coverage.unmapped} unmapped`)
        )
      )
    ),
    Disclosure(
      { id: `boundaries:${journey.id}`, summary: "Mocks and evidence boundaries" },
      mocks.length > 0
        ? [
            h("h4", null, "Mocked"),
            h(
              "ul",
              null,
              mocks.map((m) => h("li", null, m))
            ),
          ]
        : null,
      h("h4", null, "What this journey does not prove"),
      h(
        "ul",
        null,
        boundaries.map((b) => h("li", null, b))
      )
    )
  )
}

function EvidenceRef(ref, journeyOutcomes) {
  const latest = evidenceOutcome(journeyOutcomes, ref)
  return h(
    "div",
    { className: "ref" },
    h(
      "div",
      { className: "ref-head" },
      Chip(ref.relation, toneOf("relation", ref.relation)),
      latest
        ? h(
            "span",
            { className: "ref-outcome" },
            StatusDot(toneOf("outcome", latest.outcome), `Latest run: ${latest.outcome}`),
            latest.outcome
          )
        : ref.targetId
          ? h("span", { className: "muted" }, "not run yet")
          : null
    ),
    h("p", null, ref.note),
    ref.stepTitle ? h("p", { className: "muted" }, `Step: ${ref.stepTitle}`) : null
  )
}

function CheckpointSection(journey, journeyOutcomes) {
  return Section(
    {
      id: "checkpoints",
      title: "Checkpoints",
      icon: "checks",
      description:
        "What proves each stop of the route, with the latest outcome of every mapped test.",
    },
    DataTable({
      caption: "Checkpoint evidence",
      className: "checkpoint-table",
      columns: [
        { label: "Checkpoint", className: "col-checkpoint" },
        ...LANES.map((lane) => ({
          label: h("span", { className: "with-icon" }, Icon(LANE_ICONS[lane.key]), lane.label),
        })),
      ],
      rows: journey.checkpoints.map((checkpoint, i) => {
        const lanes = checkpointLanes(checkpoint, journeyOutcomes)
        const status = checkpointStatus(lanes)
        return {
          id: `checkpoint-${checkpoint.id}`,
          cells: [
            [
              h(
                "div",
                { className: "checkpoint-title" },
                h("span", { className: `step-no tone-${status.tone}` }, String(i + 1)),
                h("strong", null, checkpoint.title)
              ),
              Facts(
                [
                  ["Precondition", checkpoint.precondition],
                  ["Observable", checkpoint.observable],
                ],
                "facts facts-prose"
              ),
            ],
            ...lanes.map((lane) =>
              lane.refs.length === 0
                ? h("span", { className: "muted" }, "—")
                : lane.refs.map((ref) => EvidenceRef(ref, journeyOutcomes))
            ),
          ],
        }
      }),
    })
  )
}

function percent(value) {
  return value === null ? "—" : `${value}%`
}

function StabilityCard(series) {
  const firstPassTone = series.firstPassRate === 100 ? "ok" : series.failedRuns > 0 ? "err" : "warn"
  const streak = series.recentStreak
  return h(
    "article",
    { className: "panel stability" },
    h(
      "div",
      { className: "stability-head" },
      h(
        "div",
        null,
        h("h4", null, h("code", null, series.targetId)),
        h("p", { className: "muted" }, `${series.project || series.source}, ${series.mode}`)
      ),
      streak.count > 0
        ? Chip(`${streak.count}× ${streak.status}`, toneOf("outcome", streak.status))
        : null
    ),
    SparkBars(
      sparkGeometry(series.points, { height: 40, barWidth: 12, gap: 5 }),
      `${series.points.length} runs: ${series.passedRuns} passed, ${series.flakyRuns} flaky, ${series.failedRuns} failed`
    ),
    Facts(
      [
        [
          "First pass",
          h(
            "span",
            { className: `tone-${firstPassTone} tone-text` },
            percent(series.firstPassRate)
          ),
        ],
        [
          "Flaky",
          h(
            "span",
            { className: `tone-${series.flakyRuns > 0 ? "warn" : "ok"} tone-text` },
            percent(series.flakyRate)
          ),
        ],
        ["p95", formatDuration(series.p95DurationMs)],
        ["Runs", String(series.totalRuns)],
      ],
      "facts facts-stats"
    )
  )
}

function StabilitySection(series) {
  return Section(
    {
      id: "stability",
      title: "Stability",
      icon: "history",
      description:
        "Runs compare only within one target, project and mode; unverified imports and unselected runs are left out.",
    },
    series.length === 0
      ? Empty(
          "No comparable history yet. Pull several PR runs or run targets locally to track flake rate and p95 duration."
        )
      : h("div", { className: "grid" }, series.map(StabilityCard))
  )
}

function StorybookSection(journey) {
  const storybook = state.index.storybookCatalog
  return Section(
    { id: "storybook", title: "Storybook states", icon: "storybook" },
    storybook.note
      ? h(
          "p",
          { className: storybook.available ? "note" : "note tone-warn" },
          storybook.available ? null : Icon("alert"),
          storybook.note
        )
      : null,
    journey.storybookTargets.length === 0
      ? Empty("No Storybook quality stories are mapped to this journey yet.")
      : h(
          "ul",
          { className: "story-list" },
          journey.storybookTargets.map((target) => {
            const info = storybook.storyStatuses[target.storyId]
            return h(
              "li",
              { className: "story" },
              h(
                "div",
                { className: "story-head" },
                h("strong", null, target.title),
                !storybook.available
                  ? null
                  : info?.indexed
                    ? Chip(info.qualityTagged ? "indexed, quality" : "indexed", "ok")
                    : Chip("missing from index", "err"),
                SafeLink(info?.permalink, target.storyId, "story-link")
              ),
              Facts(
                [
                  ["Proves", target.proves],
                  ["Does not prove", target.doesNotProve],
                ],
                "facts facts-prose"
              )
            )
          })
        )
  )
}

function RunLocallySection(journey) {
  const targets = journey.playwrightTargets
  return Section(
    {
      id: "run-locally",
      title: "Run locally",
      icon: "terminal",
      actions:
        targets.length > 0
          ? Segmented({
              label: "Run mode",
              items: RUN_MODES,
              active: state.runMode,
              focusKey: "run-mode",
              onSelect: (runMode) => {
                state.runMode = runMode
                rerender()
              },
            })
          : null,
    },
    h(
      "div",
      { className: "cmd-list" },
      targets.length === 0
        ? Empty("This journey maps no Playwright test.")
        : targets.map((target) =>
            h(
              "div",
              { className: "cmd-item" },
              h("p", null, h("span", { className: "muted" }, target.project), " ", target.title),
              CommandRow(runCommand(state.runMode, target.id))
            )
          ),
      h(
        "div",
        { className: "cmd-item" },
        h("p", { className: "muted" }, "CI evidence of a pull request"),
        CommandRow("pnpm playground pull --pr <number>")
      )
    )
  )
}

/** The journey page; `nav` is returned so the caller can watch the sections once mounted. */
export function JourneyView(journey) {
  const journeyOutcomes = state.outcomes.get(journey.id)
  const series = state.index.history.filter((s) => s.journeyId === journey.id)
  const nav = SectionNav([
    { id: "evidence", label: "Evidence", icon: "activity" },
    { id: "checkpoints", label: "Checkpoints", icon: "checks", badge: journey.checkpoints.length },
    { id: "stability", label: "Stability", icon: "history", badge: series.length || null },
    {
      id: "storybook",
      label: "Storybook",
      icon: "storybook",
      badge: journey.storybookTargets.length || null,
    },
    { id: "run-locally", label: "Run locally", icon: "terminal" },
  ])
  return {
    nav,
    nodes: [
      JourneyHeader(journey, journeyOutcomes),
      RoutePanel(journey, journeyOutcomes),
      nav,
      EvidenceSection(journey),
      CheckpointSection(journey, journeyOutcomes),
      StabilitySection(series),
      StorybookSection(journey),
      RunLocallySection(journey),
    ],
  }
}
