import assert from "node:assert/strict"
import { test } from "node:test"
import {
  adjacentId,
  canOpenInViewer,
  caseKey,
  checkpointLanes,
  checkpointStatus,
  compareCases,
  countSteps,
  durationShare,
  evidenceCoverage,
  failedStepsOnly,
  filterJourneys,
  indexChanges,
  laneTargets,
  lastRunAt,
  statusCounts,
  defaultExecutionKey,
  evidenceOutcome,
  executionLabel,
  formatDuration,
  formatTimestamp,
  groupExecutionsBySource,
  journeyStatus,
  latestOutcomes,
  relativeTime,
  runCommand,
  selectDefaultAttempt,
  selectDefaultCase,
  selectionHint,
  sparkGeometry,
  toneOf,
  traceCommand,
} from "./model.mjs"

function caseResult(executionKey, targetId, outcome, extra = {}) {
  return {
    executionKey,
    journeyId: "chat",
    source: "product-e2e",
    targetId,
    project: "chromium",
    selectionStatus: "ran",
    outcome,
    attempts: [],
    ...extra,
  }
}

// Executions are newest first, as rebuildIndex writes them.
const index = {
  executions: [
    { executionKey: "new", source: "product-e2e" },
    { executionKey: "jest", source: "jest" },
    { executionKey: "old", source: "product-e2e" },
  ],
  caseResults: [
    caseResult("old", "send", "failed"),
    caseResult("new", "send", "passed"),
    caseResult("new", "restore", "flaky"),
    caseResult("new", "restore", "passed", { project: "mobile-pixel-7" }),
    caseResult("jest", "unit", "passed", { source: "jest", project: "jest" }),
    caseResult("new", "skipped-target", "unselected", { selectionStatus: "path-filtered" }),
    caseResult("old", "other-journey", "failed", { journeyId: "pair" }),
  ],
}

test("toneOf maps each value domain and falls back to neutral", () => {
  assert.equal(toneOf("outcome", "failed"), "err")
  assert.equal(toneOf("outcome", "flaky"), "warn")
  assert.equal(toneOf("outcome", "expected-failure"), "ok")
  assert.equal(toneOf("attempt", "timedOut"), "err")
  assert.equal(toneOf("trigger", "path-filtered"), "neutral")
  assert.equal(toneOf("availability", "downloadable"), "info")
  assert.equal(toneOf("relation", "unmapped"), "warn")
  assert.equal(toneOf("outcome", "something-new"), "neutral")
  assert.equal(toneOf("no-such-domain", "passed"), "neutral")
})

test("latestOutcomes keeps the newest run per target, the worst project within it, and skips unselected cases", () => {
  const outcomes = latestOutcomes(index)
  const chat = outcomes.get("chat")
  assert.equal(
    chat.get("product-e2e:send").outcome,
    "passed",
    "newer pass supersedes the older failure"
  )
  assert.equal(
    chat.get("product-e2e:restore").outcome,
    "flaky",
    "worst of chromium/mobile in the same run"
  )
  assert.equal(chat.get("jest:unit").outcome, "passed")
  assert.equal(chat.has("product-e2e:skipped-target"), false)
  assert.equal(outcomes.get("pair").get("product-e2e:other-journey").outcome, "failed")
})

test("journeyStatus rolls up to the worst latest outcome", () => {
  const outcomes = latestOutcomes(index)
  assert.deepEqual(
    {
      key: journeyStatus(outcomes.get("chat")).key,
      tone: journeyStatus(outcomes.get("chat")).tone,
    },
    { key: "flaky", tone: "warn" }
  )
  assert.equal(journeyStatus(outcomes.get("pair")).key, "failed")
  assert.equal(journeyStatus(undefined).key, "none")
  assert.equal(journeyStatus(new Map([["jest:x", { outcome: "skipped", rank: 0 }]])).key, "none")
})

test("defaultExecutionKey opens the run behind the journey status, else the newest run", () => {
  const outcomes = latestOutcomes(index)
  assert.equal(defaultExecutionKey(index, outcomes.get("chat")), "new")
  assert.equal(defaultExecutionKey(index, outcomes.get("pair")), "old")
  assert.equal(defaultExecutionKey(index, undefined), "new")
  assert.equal(defaultExecutionKey({ executions: [] }, undefined), "")
})

test("evidenceOutcome resolves checkpoint refs by kind and target", () => {
  const chat = latestOutcomes(index).get("chat")
  assert.equal(evidenceOutcome(chat, { kind: "playwright", targetId: "restore" }).outcome, "flaky")
  assert.equal(evidenceOutcome(chat, { kind: "jest", targetId: "unit" }).outcome, "passed")
  assert.equal(
    evidenceOutcome(chat, { kind: "storybook", targetId: "unit" }),
    null,
    "kind must match the source"
  )
  assert.equal(evidenceOutcome(chat, { kind: "playwright", targetId: null }), null)
  assert.equal(evidenceOutcome(undefined, { kind: "playwright", targetId: "send" }), null)
})

test("selectDefaultAttempt honours the requested retry, else the first failing attempt", () => {
  const cr = {
    attempts: [
      { retryIndex: 0, status: "passed" },
      { retryIndex: 1, status: "timedOut" },
      { retryIndex: 2, status: "failed" },
    ],
  }
  assert.equal(selectDefaultAttempt(cr).retryIndex, 1)
  assert.equal(selectDefaultAttempt(cr, 2).retryIndex, 2)
  assert.equal(selectDefaultAttempt(cr, 9), null)
  assert.equal(
    selectDefaultAttempt({ attempts: [{ retryIndex: 0, status: "passed" }] }).retryIndex,
    0
  )
  assert.equal(selectDefaultAttempt({ attempts: [] }), null)
})

test("selectDefaultCase prefers the most severe outcome and keeps report order on ties", () => {
  const cases = [
    caseResult("x", "a", "passed"),
    caseResult("x", "b", "flaky"),
    caseResult("x", "c", "failed"),
    caseResult("x", "d", "failed"),
  ]
  assert.equal(selectDefaultCase(cases).targetId, "c")
  assert.equal(
    selectDefaultCase([caseResult("x", "u", "unselected"), caseResult("x", "p", "passed")])
      .targetId,
    "p"
  )
  assert.equal(selectDefaultCase([]), null)
  assert.equal(caseKey(cases[0]), "a::chromium")
  assert.equal(caseKey({ targetId: "t", project: "" }), "t::default")
})

test("formatters are deterministic and defensive", () => {
  assert.equal(formatDuration(820), "820 ms")
  assert.equal(formatDuration(4820), "4.8 s")
  assert.equal(formatDuration(21_760), "22 s")
  assert.equal(formatDuration(59_600), "60 s")
  assert.equal(formatDuration(119_600), "2m 00s")
  assert.equal(formatDuration(125_000), "2m 05s")
  assert.equal(formatDuration(-1), "—")
  assert.equal(formatDuration("nope"), "—")
  assert.equal(formatTimestamp("2026-12-05T04:00:59.000Z"), "2026-12-05 04:00 UTC")
  assert.equal(formatTimestamp(null), "—")
  assert.equal(formatTimestamp("not a date"), "not a date")
  assert.equal(
    executionLabel({
      prNumber: 128,
      origin: "ci",
      conclusion: "failure",
      createdAt: "2026-12-05T04:00:00Z",
    }),
    "PR #128, failure, 2026-12-05 04:00 UTC"
  )
  assert.equal(
    executionLabel({ prNumber: null, origin: "local", conclusion: "success", createdAt: "" }),
    "local, success, —"
  )
})

test("groupExecutionsBySource keeps newest-first order inside each source", () => {
  const groups = groupExecutionsBySource(index.executions)
  assert.deepEqual([...groups.keys()], ["product-e2e", "jest"])
  assert.deepEqual(
    groups.get("product-e2e").map((e) => e.executionKey),
    ["new", "old"]
  )
})

test("commands and selection hints", () => {
  assert.equal(runCommand("run", "chat.send"), "pnpm playground run chat.send")
  assert.equal(runCommand("static", "chat.send"), "pnpm playground run chat.send --static")
  assert.equal(runCommand("debug", "chat.send"), "pnpm playground debug chat.send")
  assert.equal(runCommand("bogus", "chat.send"), "pnpm playground run chat.send")
  assert.equal(
    traceCommand("ci:product-e2e:1:1", { targetId: "chat.send", project: "chromium" }, 0),
    "pnpm playground trace ci:product-e2e:1:1 chat.send --retry 0 --project chromium"
  )
  assert.equal(
    traceCommand("ci:storybook:1:1", { targetId: "story", project: "" }, 1),
    "pnpm playground trace ci:storybook:1:1 story --retry 1"
  )
  assert.match(selectionHint("path-filtered"), /path filter/)
  assert.equal(selectionHint("ran"), "")
  assert.equal(
    canOpenInViewer({ artifacts: [{ availability: "not-retained" }, { availability: "expired" }] }),
    false
  )
  assert.equal(
    canOpenInViewer({ artifacts: [{ availability: "expired" }, { availability: "downloadable" }] }),
    true
  )
  assert.equal(canOpenInViewer({ artifacts: [{ availability: "cached-local" }] }), true)
  assert.equal(canOpenInViewer({}), false)
})

test("sparkGeometry scales bar height to the longest run and colours by outcome", () => {
  const { bars, width, height } = sparkGeometry(
    [
      { outcome: "passed", durationMs: 1000, prNumber: 7, testedSha: "abcdef1234567890" },
      { outcome: "flaky", durationMs: 4000 },
      { outcome: "failed", durationMs: 0 },
    ],
    { height: 40, barWidth: 8, gap: 4, minHeight: 4 }
  )
  assert.equal(height, 40)
  assert.equal(width, 3 * 12 - 4)
  assert.deepEqual(
    bars.map((b) => [b.x, b.height, b.y, b.tone]),
    [
      [0, 10, 30, "ok"],
      [12, 40, 0, "warn"],
      [24, 4, 36, "err"],
    ]
  )
  assert.equal(bars[0].label, "PR #7, abcdef123456: passed, 1.0 s")
  assert.equal(sparkGeometry([]).bars.length, 0)
})

const journey = (id, extra = {}) => ({
  id,
  title: `Journey ${id}`,
  summary: "summary",
  environment: { surface: "web" },
  playwrightTargets: [{ id: "send", title: "sends a turn" }],
  storybookTargets: [{ id: "empty", storyId: "chat--empty", title: "Empty" }],
  jestTargets: [{ id: "unit", file: "components/chat/chat-view.test.tsx" }],
  checkpoints: [],
  ...extra,
})

test("checkpointLanes and checkpointStatus explain each stop of the route", () => {
  const outcomes = latestOutcomes(index).get("chat")
  const checkpoint = {
    evidenceRefs: [
      { kind: "storybook", targetId: "empty", relation: "direct" },
      { kind: "playwright", targetId: "restore", relation: "direct" },
      { kind: "playwright", targetId: "send", relation: "related" },
      { kind: "jest", targetId: null, relation: "unmapped" },
    ],
  }
  const lanes = checkpointLanes(checkpoint, outcomes)
  assert.deepEqual(
    lanes.map((lane) => [lane.key, lane.state, lane.outcome, lane.tone]),
    [
      ["storybook", "pending", null, "neutral"],
      ["e2e", "ran", "flaky", "warn"],
      ["jest", "gap", null, "warn"],
    ]
  )
  assert.equal(checkpointStatus(lanes).key, "flaky")

  const pendingOnly = checkpointLanes(
    { evidenceRefs: [{ kind: "storybook", targetId: "empty", relation: "direct" }] },
    outcomes
  )
  assert.deepEqual([pendingOnly[1].state, checkpointStatus(pendingOnly).key], ["absent", "pending"])
  const gapOnly = checkpointLanes(
    { evidenceRefs: [{ kind: "playwright", targetId: null, relation: "unmapped" }] },
    outcomes
  )
  assert.equal(checkpointStatus(gapOnly).key, "gap")
  assert.equal(checkpointStatus(gapOnly).tone, "warn")
})

test("laneTargets, evidenceCoverage and lastRunAt summarise a journey for the overview", () => {
  const outcomes = latestOutcomes(index).get("chat")
  const lanes = laneTargets(journey("chat"), outcomes)
  assert.deepEqual(
    lanes.map((lane) => [lane.key, lane.targets.map((t) => t.outcome)]),
    [
      ["storybook", [null]],
      ["e2e", ["passed"]],
      ["jest", ["passed"]],
    ]
  )
  assert.deepEqual(
    evidenceCoverage({
      checkpoints: [
        { evidenceRefs: [{ relation: "direct" }, { relation: "related" }] },
        { evidenceRefs: [{ relation: "unmapped" }, { relation: "direct" }] },
      ],
    }),
    { direct: 2, related: 1, unmapped: 1, total: 4 }
  )
  const withDates = {
    executions: [
      { executionKey: "new", createdAt: "2026-12-06T00:00:00Z" },
      { executionKey: "jest", createdAt: "2026-12-05T00:00:00Z" },
      { executionKey: "old", createdAt: "2026-12-04T00:00:00Z" },
    ],
  }
  assert.equal(lastRunAt(withDates, latestOutcomes(index).get("pair")), "2026-12-04T00:00:00Z")
  assert.equal(lastRunAt(withDates, outcomes), "2026-12-06T00:00:00Z")
  assert.equal(lastRunAt(withDates, undefined), null)
})

test("filterJourneys searches targets, stories and checkpoints, and statusCounts follows the filters", () => {
  const outcomes = latestOutcomes(index)
  const journeys = [
    journey("chat", { checkpoints: [{ title: "Persist to Dexie", evidenceRefs: [] }] }),
    journey("pair", { environment: { surface: "mobile-viewport" } }),
    journey("files"),
  ]
  const ids = (list) => list.map((j) => j.id)
  assert.deepEqual(ids(filterJourneys(journeys, outcomes, { query: "dexie" })), ["chat"])
  assert.deepEqual(ids(filterJourneys(journeys, outcomes, { query: "CHAT--EMPTY" })), [
    "chat",
    "pair",
    "files",
  ])
  assert.deepEqual(ids(filterJourneys(journeys, outcomes, { surface: "mobile-viewport" })), [
    "pair",
  ])
  assert.deepEqual(ids(filterJourneys(journeys, outcomes, { status: "failed" })), ["pair"])
  assert.deepEqual(ids(filterJourneys(journeys, outcomes, { status: "none" })), ["files"])
  assert.deepEqual(statusCounts(journeys, outcomes), {
    all: 3,
    failed: 1,
    flaky: 1,
    passed: 0,
    none: 1,
  })
})

test("compareCases classifies per-target changes between two runs", () => {
  const before = [
    caseResult("a", "breaks", "passed"),
    caseResult("a", "heals", "failed"),
    caseResult("a", "stuck", "failed"),
    caseResult("a", "wobbles", "passed"),
    caseResult("a", "dropped", "passed"),
    caseResult("a", "steady", "passed"),
    caseResult("a", "arrives", "unselected", { selectionStatus: "tag-unselected" }),
  ]
  const after = [
    caseResult("b", "breaks", "failed"),
    caseResult("b", "heals", "passed"),
    caseResult("b", "stuck", "interrupted"),
    caseResult("b", "wobbles", "flaky"),
    caseResult("b", "dropped", "unselected", { selectionStatus: "path-filtered" }),
    caseResult("b", "steady", "passed"),
    caseResult("b", "arrives", "passed"),
    caseResult("b", "brand-new", "failed"),
  ]
  const { rows, summary } = compareCases(before, after)
  assert.deepEqual(
    rows.map((row) => [row.targetId, row.change]),
    [
      ["breaks", "new-failure"],
      ["brand-new", "new-failure"],
      ["stuck", "still-failing"],
      ["wobbles", "became-flaky"],
      ["heals", "fixed"],
      ["arrives", "newly-run"],
      ["dropped", "not-run"],
      ["steady", "unchanged"],
    ]
  )
  assert.deepEqual(summary, {
    "new-failure": 2,
    "still-failing": 1,
    "became-flaky": 1,
    fixed: 1,
    "newly-run": 1,
    "not-run": 1,
    unchanged: 1,
  })
  assert.equal(rows[0].before, "passed")
  assert.equal(rows[1].before, null)
  assert.equal(rows[0].tone, "err")
})

test("failedStepsOnly keeps failing steps with their parents", () => {
  const steps = [
    { title: "open", steps: [] },
    {
      title: "send",
      steps: [
        { title: "type", steps: [] },
        { title: "wait", error: "timeout", steps: [] },
      ],
    },
    { title: "persist", error: "no row", steps: [] },
  ]
  const failed = failedStepsOnly(steps)
  assert.deepEqual(
    failed.map((s) => [s.title, s.steps.map((c) => c.title)]),
    [
      ["send", ["wait"]],
      ["persist", []],
    ]
  )
  assert.equal(countSteps(steps), 5)
  assert.equal(countSteps(failed), 3)
  assert.deepEqual(failedStepsOnly([{ title: "ok", steps: [] }]), [])
})

test("adjacentId moves within the visible list and enters it from outside", () => {
  const ids = ["a", "b", "c"]
  assert.equal(adjacentId(ids, "b", 1), "c")
  assert.equal(adjacentId(ids, "c", 1), "c")
  assert.equal(adjacentId(ids, "a", -1), "a")
  assert.equal(adjacentId(ids, "", 1), "a")
  assert.equal(adjacentId(ids, "zzz", -1), "c")
  assert.equal(adjacentId([], "a", 1), null)
})

test("indexChanges counts added and removed executions", () => {
  const prev = { executions: [{ executionKey: "a" }, { executionKey: "b" }] }
  const next = { executions: [{ executionKey: "b" }, { executionKey: "c" }, { executionKey: "d" }] }
  assert.deepEqual(indexChanges(prev, next), { added: 2, removed: 1 })
})

test("relativeTime speaks in recent units and falls back to the date for old or future times", () => {
  const now = Date.parse("2026-12-05T12:00:00.000Z")
  assert.equal(relativeTime("2026-12-05T11:59:40.000Z", now), "just now")
  assert.equal(relativeTime("2026-12-05T11:15:00.000Z", now), "45 min ago")
  assert.equal(relativeTime("2026-12-05T02:00:00.000Z", now), "10 h ago")
  assert.equal(relativeTime("2026-12-02T12:00:00.000Z", now), "3 d ago")
  assert.equal(relativeTime("2026-11-01T12:00:00.000Z", now), "2026-11-01")
  assert.equal(relativeTime("2026-12-06T12:00:00.000Z", now), "2026-12-06")
  assert.equal(relativeTime(null, now), "—")
  assert.equal(relativeTime("not a date", now), "—")
})

test("durationShare gives a visible, capped percentage of the attempt", () => {
  assert.equal(durationShare(250, 1000), 25)
  assert.equal(durationShare(1, 100000), 1)
  assert.equal(durationShare(3000, 1000), 100)
  assert.equal(durationShare(333, 1000), 33.3)
  assert.equal(durationShare(0, 1000), 1)
  assert.equal(durationShare(500, 0), 1)
  assert.equal(durationShare(undefined, 1000), 1)
})
