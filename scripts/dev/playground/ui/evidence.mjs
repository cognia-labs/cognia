/**
 * The evidence section of a journey: one recorded execution at a time, an
 * optional comparison with another run of the same source, and the
 * diagnosis of one mapped case down to its attempts, steps and artifacts.
 */

import {
  Bar,
  Button,
  Chip,
  CommandRow,
  DataTable,
  Empty,
  ErrorBox,
  Facts,
  SafeLink,
  Section,
  Segmented,
  SelectField,
  StatusBadge,
  Time,
  h,
} from "./dom.mjs"
import { Icon, SOURCE_ICONS, toneIcon } from "./icons.mjs"
import {
  attemptsDuration,
  canOpenInViewer,
  caseKey,
  compareCases,
  countSteps,
  defaultExecutionKey,
  durationShare,
  executionLabel,
  failedStepsOnly,
  formatDuration,
  groupExecutionsBySource,
  runCommand,
  selectDefaultAttempt,
  selectDefaultCase,
  selectionHint,
  shortSha,
  toneOf,
  traceCommand,
} from "./model.mjs"
import { navigate, rerender, state } from "./state.mjs"

const optionOf = (execution) => ({
  value: execution.executionKey,
  label: executionLabel(execution),
})

function Pickers(execution) {
  const sameSource = state.index.executions.filter(
    (e) => e.source === execution.source && e.executionKey !== execution.executionKey
  )
  return [
    SelectField({
      id: "execution-select",
      label: "Execution",
      value: execution.executionKey,
      groups: [...groupExecutionsBySource(state.index.executions)].map(([source, list]) => [
        source,
        list.map(optionOf),
      ]),
      focusKey: "execution",
      onChange: (executionKey) =>
        navigate({ executionKey, compareKey: "", caseKey: "", retry: null }),
    }),
    sameSource.length > 0
      ? SelectField({
          id: "compare-select",
          label: "Compare with",
          value: state.compareKey,
          options: [{ value: "", label: "No comparison" }, ...sameSource.map(optionOf)],
          focusKey: "compare",
          onChange: (compareKey) => navigate({ compareKey }),
        })
      : null,
  ]
}

/** An outcome as a status icon and its word, so a column of them scans by shape as well as colour. */
function Outcome(outcome) {
  if (!outcome) return h("span", { className: "muted" }, "—")
  const tone = toneOf("outcome", outcome)
  return h(
    "span",
    { className: `outcome tone-${tone}` },
    Icon(toneIcon(tone), { size: 14 }),
    outcome
  )
}

/** The run in one card: where it came from, how it ended, and how far its evidence can be trusted. */
function RunCard(execution) {
  const origin = execution.prNumber ? `PR #${execution.prNumber}` : execution.origin
  const conclusionTone = toneOf("conclusion", execution.conclusion)
  return h(
    "article",
    { className: "panel run-card" },
    h(
      "div",
      { className: "run-head" },
      h(
        "span",
        { className: "run-icon" },
        Icon(SOURCE_ICONS[execution.source] ?? "activity", { size: 20 })
      ),
      h(
        "div",
        { className: "run-title" },
        h("h4", null, `${execution.source} on ${origin}`),
        h(
          "p",
          { className: "inline-list muted" },
          h("span", null, "recorded ", Time(execution.createdAt)),
          execution.testedSha
            ? h(
                "span",
                { className: "with-icon" },
                Icon("commit", { size: 14 }),
                h("code", null, shortSha(execution.testedSha))
              )
            : null,
          execution.runAttempt ? h("span", null, `attempt #${execution.runAttempt}`) : null,
          h("span", null, `${execution.mode} mode`)
        )
      ),
      StatusBadge({ tone: conclusionTone, label: execution.conclusion })
    ),
    Facts(
      [
        ["Trigger", Chip(execution.triggerStatus, toneOf("trigger", execution.triggerStatus))],
        [
          "Completeness",
          Chip(execution.completeness, toneOf("completeness", execution.completeness)),
        ],
        [
          "Revision",
          Chip(
            execution.revisionVerified ? "verified" : "unverified",
            execution.revisionVerified ? "ok" : "warn"
          ),
        ],
        execution.expiresAt && ["Artifacts expire", Time(execution.expiresAt)],
      ],
      "facts facts-strip"
    ),
    [execution.completenessNote, execution.revisionNote]
      .filter(Boolean)
      .map((note) => h("p", { className: "note" }, note)),
    SafeLink(execution.runUrl, "Open the original run", "run-link")
  )
}

function Changes(execution, other, journeyId) {
  const casesOf = (e) =>
    state.index.caseResults.filter(
      (c) => c.executionKey === e.executionKey && c.journeyId === journeyId
    )
  const otherIsOlder = String(other.createdAt) <= String(execution.createdAt)
  const [older, newer] = otherIsOlder ? [other, execution] : [execution, other]
  const { rows, summary } = compareCases(casesOf(older), casesOf(newer))
  const changed = rows.filter((row) => row.change !== "unchanged")
  return h(
    "div",
    { className: "panel changes" },
    h(
      "div",
      { className: "changes-head" },
      h("h4", { className: "with-icon" }, Icon("compare", { size: 18 }), "Changes between runs"),
      Button({
        label: "Stop comparing",
        icon: "cross",
        className: "btn btn-quiet",
        onClick: () => navigate({ compareKey: "" }),
      })
    ),
    h("p", { className: "muted" }, `From ${executionLabel(older)} to ${executionLabel(newer)}.`),
    h(
      "div",
      { className: "chips" },
      Object.entries(summary)
        .filter(([, count]) => count > 0)
        .map(([change, count]) => {
          const row = rows.find((r) => r.change === change)
          return Chip(`${row.label}: ${count}`, row.tone)
        })
    ),
    changed.length === 0
      ? h("p", null, "Every mapped target has the same outcome in both runs.")
      : DataTable({
          caption: "Targets whose outcome changed",
          columns: [
            { label: "Target" },
            { label: "Project" },
            { label: "Before" },
            { label: "After" },
            { label: "Change" },
          ],
          rows: changed.map((row) => ({
            cells: [
              h("code", null, row.targetId),
              row.project || "—",
              Outcome(row.before),
              Outcome(row.after),
              Chip(row.label, row.tone),
            ],
          })),
        })
  )
}

/**
 * Steps as a waterfall: each bar is the step's share of the attempt, so the
 * slow step stands out before any number is read.
 */
function StepTree(steps, totalMs) {
  return h(
    "ol",
    { className: "steps" },
    steps.map((step) =>
      h(
        "li",
        { className: step.error ? "step step-failed" : "step" },
        h(
          "div",
          { className: "step-line" },
          step.error ? Icon("cross", { size: 14, className: "step-mark" }) : null,
          h("span", { className: "step-title" }, step.title),
          step.subtitle ? Chip(step.subtitle, toneOf("attempt", step.subtitle)) : null,
          Bar(durationShare(step.durationMs, totalMs), step.error ? "err" : "neutral"),
          h("span", { className: "step-time" }, formatDuration(step.durationMs))
        ),
        step.error ? h("pre", { className: "step-error" }, step.error) : null,
        step.steps?.length ? StepTree(step.steps, totalMs) : null
      )
    )
  )
}

function Steps(attempt) {
  const failed = failedStepsOnly(attempt.steps)
  const canFilter = failed.length > 0 && countSteps(failed) < countSteps(attempt.steps)
  const onlyFailed = canFilter && state.failedStepsOnly
  const totalMs =
    attempt.durationMs || attempt.steps.reduce((sum, step) => sum + (step.durationMs || 0), 0)
  return [
    h(
      "div",
      { className: "subhead" },
      h(
        "h5",
        null,
        "Recorded steps ",
        h("span", { className: "count" }, String(countSteps(attempt.steps)))
      ),
      canFilter
        ? Button({
            label: "Failed steps only",
            pressed: onlyFailed,
            className: "btn btn-quiet",
            focusKey: "failed-steps",
            onClick: () => {
              state.failedStepsOnly = !state.failedStepsOnly
              rerender()
            },
          })
        : null
    ),
    StepTree(onlyFailed ? failed : attempt.steps, totalMs),
  ]
}

function Artifacts(execution, caseResult, attempt) {
  return [
    h("div", { className: "subhead" }, h("h5", null, "Artifacts")),
    DataTable({
      caption: "Artifacts of this attempt",
      columns: [
        { label: "Kind" },
        { label: "Name" },
        { label: "Availability" },
        { label: "Expires" },
      ],
      rows: attempt.artifacts.map((artifact) => ({
        cells: [
          artifact.kind,
          artifact.name,
          Chip(artifact.availability, toneOf("availability", artifact.availability)),
          artifact.expiresAt ? Time(artifact.expiresAt) : "—",
        ],
      })),
    }),
    canOpenInViewer(attempt)
      ? CommandRow(
          traceCommand(execution.executionKey, caseResult, attempt.retryIndex),
          "Open in Playwright"
        )
      : h(
          "p",
          { className: "note" },
          "None of these artifacts is retained or downloadable; open the original run instead."
        ),
  ]
}

function CaseDetail(execution, caseResult) {
  const { attempts, gateConclusion, outcome, selectionStatus } = caseResult
  const head = h(
    "div",
    { className: "case-head" },
    h("h4", null, caseResult.title || caseResult.targetId),
    h(
      "div",
      { className: "chips" },
      Outcome(outcome),
      selectionStatus === "ran"
        ? null
        : Chip(`selection: ${selectionStatus}`, toneOf("selection", selectionStatus)),
      gateConclusion && gateConclusion !== outcome
        ? Chip(
            `gate: ${gateConclusion}`,
            gateConclusion.startsWith("gate-failed") ? "err" : "neutral"
          )
        : null
    )
  )
  if (attempts.length === 0) {
    return h(
      "div",
      { className: "panel case-detail" },
      head,
      h("p", { className: "note" }, selectionHint(selectionStatus) || "No attempts were recorded.")
    )
  }
  const attempt = selectDefaultAttempt(caseResult, state.retry) ?? selectDefaultAttempt(caseResult)
  state.retry = attempt.retryIndex
  return h(
    "div",
    { className: "panel case-detail" },
    head,
    attempts.length > 1
      ? Segmented({
          label: "Attempts",
          items: attempts.map((a) => ({
            key: a.retryIndex,
            label: `#${a.retryIndex} ${a.status}, ${formatDuration(a.durationMs)}`,
            tone: toneOf("attempt", a.status),
          })),
          active: attempt.retryIndex,
          focusKey: "attempt",
          onSelect: (retry) => navigate({ retry }),
        })
      : null,
    Facts(
      [
        ["Attempt", `#${attempt.retryIndex}`],
        ["Status", Chip(attempt.status, toneOf("attempt", attempt.status))],
        ["Duration", formatDuration(attempt.durationMs)],
        attempt.startTime && ["Started", Time(attempt.startTime)],
        ["Trace", attempt.hasTrace ? "retained" : "none attached"],
      ],
      "facts facts-strip"
    ),
    attempt.errorSummary ? ErrorBox(attempt.errorSummary) : null,
    attempt.steps.length > 0 ? Steps(attempt) : null,
    attempt.artifacts.length > 0 ? Artifacts(execution, caseResult, attempt) : null
  )
}

function CaseResults(execution, cases) {
  if (!cases.some((c) => caseKey(c) === state.caseKey)) {
    state.caseKey = caseKey(selectDefaultCase(cases))
    state.retry = null
  }
  const active = cases.find((c) => caseKey(c) === state.caseKey)
  return h(
    "div",
    { className: "diagnosis" },
    DataTable({
      caption: "Results mapped to this journey",
      className: "selectable",
      columns: [
        { label: "Target" },
        { label: "Project" },
        { label: "Outcome" },
        { label: "Attempts", className: "num" },
        { label: "Duration", className: "num" },
      ],
      rows: cases.map((c) => {
        const key = caseKey(c)
        const selected = key === state.caseKey
        return {
          className: selected ? "is-selected" : null,
          cells: [
            h(
              "button",
              {
                type: "button",
                className: "row-btn",
                "aria-pressed": String(selected),
                "data-focus-key": `case:${key}`,
                onClick: () => !selected && navigate({ caseKey: key, retry: null }),
              },
              c.targetId
            ),
            c.project || "—",
            Outcome(c.outcome),
            String(c.attempts.length),
            c.attempts.length > 0 ? formatDuration(attemptsDuration(c)) : "—",
          ],
        }
      }),
    }),
    CaseDetail(execution, active)
  )
}

export function EvidenceSection(journey) {
  const { executions, caseResults } = state.index
  if (executions.length === 0) {
    const firstTarget = journey.playwrightTargets[0]
    return Section(
      { id: "evidence", title: "Evidence", icon: "activity" },
      Empty(
        "No executions recorded yet. Run a target locally or pull a pull request's CI evidence.",
        firstTarget ? CommandRow(runCommand("run", firstTarget.id)) : null,
        CommandRow("pnpm playground pull --pr <number>")
      )
    )
  }
  if (!executions.some((e) => e.executionKey === state.executionKey)) {
    state.executionKey = defaultExecutionKey(state.index, state.outcomes.get(journey.id))
  }
  const execution = executions.find((e) => e.executionKey === state.executionKey)
  const other = executions.find(
    (e) =>
      e.executionKey === state.compareKey &&
      e.source === execution.source &&
      e.executionKey !== execution.executionKey
  )
  if (!other) state.compareKey = ""
  const cases = caseResults.filter(
    (c) => c.executionKey === execution.executionKey && c.journeyId === journey.id
  )
  return Section(
    {
      id: "evidence",
      title: "Evidence",
      icon: "activity",
      description:
        "Opens on the run behind this journey's status. Pick another execution, or compare two runs of one source.",
      actions: Pickers(execution),
    },
    RunCard(execution),
    other ? Changes(execution, other, journey.id) : null,
    cases.length === 0
      ? Empty("This execution has no results mapped to this journey.")
      : CaseResults(execution, cases)
  )
}
