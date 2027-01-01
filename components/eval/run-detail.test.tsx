/**
 * @jest-environment jsdom
 */
import { selectOption } from "@/lib/testing/select-option"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${key}:${JSON.stringify(vals)}` : key,
}))
jest.mock("@/hooks/eval/use-eval-data", () => ({
  useEvalRunCaseResults: jest.fn(() => [
    {
      id: "r1::c1",
      runId: "r1",
      caseId: "c1",
      scores: { assertion: { value: 1, passed: true, status: "scored" } },
      verdict: "pass",
      passAt1: true,
    },
    {
      id: "r1::c2",
      runId: "r1",
      caseId: "c2",
      scores: {
        assertion: { value: 0, passed: false, status: "scored" },
        cost: { value: 0.5, passed: true, status: "scored" },
      },
      verdict: "fail",
      passAt1: false,
    },
  ]),
  useEvalCases: jest.fn(() => [
    { id: "c1", input: "first prompt" },
    { id: "c2", input: "second prompt" },
  ]),
  useCalibrationSets: jest.fn(() => calibrationSets),
}))
jest.mock("@/lib/db/eval-dataset-versions", () => ({
  getVersion: jest.fn(async () => ({ caseDigests: { c1: "pinned", c2: "pinned" } })),
  hashCases: () => "pinned",
}))
jest.mock("@/lib/db/eval-runs", () => ({
  getRun: jest.fn(),
}))
let calibrationSets: {
  setId: string
  setName: string
  criterion: string
  rubric: string
  itemCount: number
  criterionMismatch: boolean
}[] = []
const upsertCalibrationItem = jest.fn<Promise<unknown>, [Record<string, unknown>]>(async () => ({}))
jest.mock("@/lib/db/calibration-items", () => ({
  upsertCalibrationItem: (...a: unknown[]) =>
    upsertCalibrationItem(...(a as unknown as [Record<string, unknown>])),
  newCalibrationSetId: () => "calset_fixed",
}))

import { useEvalRunCaseResults } from "@/hooks/eval/use-eval-data"
import { getRun } from "@/lib/db/eval-runs"
import { RunDetail } from "./run-detail"

/**
 * jsdom applies no CSS, so the `md:hidden` card list and the `hidden md:block`
 * table BOTH render. Scope row assertions to one of them.
 */
const table = () => within(screen.getByRole("table"))
const cards = () => within(screen.getByTestId("run-detail-cards"))

const RUN = {
  runId: "r1",
  datasetId: "d1",
  datasetVersion: 1,
  datasetVersionId: "version",
  targetLabel: "opus",
  k: 1,
  caseCount: 2,
  gradedCaseCount: 2,
  ungradedCaseCount: 0,
  scorers: {},
  passAt1: 0.5,
  passHatK: 0.5,
  totalCostUsd: 0.12,
  avgLatencyMs: 800,
  createdAt: 1717400000000,
  scoringVersion: 5 as const,
}

function agg(scorerId: string, over: Record<string, number> = {}) {
  return {
    scorerId,
    dimension: "response-quality" as const,
    meanValue: 0,
    passRate: 0,
    scoredCount: 0,
    notApplicableCount: 0,
    erroredCount: 0,
    measurementCount: 0,
    observations: 2,
    ...over,
  }
}

beforeEach(() => {
  calibrationSets = []
  ;(getRun as jest.Mock).mockResolvedValue(RUN)
})

describe("RunDetail", () => {
  it("renders the report header, failing gate verdict with reasons, and per-case table", async () => {
    render(<RunDetail runId="r1" gate={{ minPassAt1: 0.9 }} onBack={jest.fn()} />)
    expect(await screen.findByText("opus")).toBeInTheDocument()
    expect(screen.getByText("gateFailed")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent(/passAt1 0\.500 < 0\.9/)
    expect(table().getByText("first prompt")).toBeInTheDocument()
    expect(table().getByText("second prompt")).toBeInTheDocument()
    // scorer columns are the union of seen scorer ids, sorted
    expect(table().getByText("assertion")).toBeInTheDocument()
    expect(table().getByText("cost")).toBeInTheDocument()
    // c1 has no "cost" score → dash cell
    expect(table().getByText("—")).toBeInTheDocument()
    expect(table().getByText("pass")).toBeInTheDocument()
    expect(table().getByText("fail")).toBeInTheDocument()
    expect(screen.getByTestId("graded-count")).toHaveTextContent('{"graded":2,"ungraded":0}')
  })

  it("shows a passing gate badge and falls back to caseId for unknown cases", async () => {
    // Persistent (not Once): the hook re-runs on the post-getRun re-render.
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
      { id: "r1::cX", runId: "r1", caseId: "cX", scores: {}, verdict: "pass", passAt1: true },
    ])
    render(<RunDetail runId="r1" gate={{ minPassAt1: 0.1 }} onBack={jest.fn()} />)
    expect(await screen.findByText("gatePassed")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(table().getByText("cX")).toBeInTheDocument() // no input → caseId label
  })

  it("renders an ungraded row as neutral rather than as a failure", async () => {
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
      {
        id: "r1::c9",
        runId: "r1",
        caseId: "c9",
        scores: {
          assertion: { value: 0, passed: false, status: "not-applicable" },
          cost: { value: 1, passed: false, status: "measurement" },
        },
        verdict: "ungraded",
        passAt1: false,
      },
    ])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    await screen.findByRole("table")
    expect(table().getByText("ungraded")).toBeInTheDocument()
    // Neither non-verdict cell renders a red 0.00 that reads as "model wrong".
    expect(table().queryByText("0.00")).not.toBeInTheDocument()
    expect(table().queryByText("fail")).not.toBeInTheDocument()
  })

  it("raises an alert when a scorer failed on every case", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      scorers: { "judge-task-completion": agg("judge-task-completion", { erroredCount: 2 }) },
    })
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByTestId("scorer-error-alert")).toHaveTextContent(
      "judge-task-completion"
    )
  })

  it("shows the ungraded hint and count when cases went unjudged", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      caseCount: 5,
      gradedCaseCount: 2,
      ungradedCaseCount: 3,
    })
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByTestId("ungraded-hint")).toHaveTextContent('{"count":3}')
    expect(screen.getByTestId("graded-count")).toHaveTextContent('{"graded":2,"ungraded":3}')
  })

  it("shows unknown provenance and Team limits from the recorded configuration", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      config: { targetKind: "team", scorerIds: [], k: 1 },
    })
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByText("lab.executionProfile.label")).toBeVisible()
    expect(screen.getByText("lab.executionProfile.unknown")).toBeVisible()
    expect(screen.getByText("lab.executionProfile.teamNoticeTitle")).toBeVisible()
    expect(screen.getByText("lab.executionProfile.teamNoticeDescription")).toBeVisible()
    expect(
      screen.queryByText("lab.executionProfile.profiles.isolated-text")
    ).not.toBeInTheDocument()
  })

  it("says which provider the target and the judge ran on, when the run kept it", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      config: {
        targetKind: "chat",
        targetModel: "gpt-4o",
        targetProvider: "relay",
        judgeModel: "claude-opus-5",
        scorerIds: [],
        k: 1,
      },
    })
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByText("relay / gpt-4o")).toBeVisible()
    expect(screen.getByText('judge.using:{"model":"claude-opus-5"}')).toBeVisible()
  })

  it("does not display unavailable cost and latency as measured zeros", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      totalCostUsd: 0,
      avgLatencyMs: 0,
      metricAvailability: { cost: "unavailable", latency: "unavailable" },
    })
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findAllByText("lab.review.metricUnavailable")).toHaveLength(2)
    expect(screen.queryByText("$0.0000")).not.toBeInTheDocument()
    expect(screen.queryByText('latency:{"ms":0}')).not.toBeInTheDocument()
  })

  it("marks retained partial cost and latency as incomplete measurements", async () => {
    ;(getRun as jest.Mock).mockResolvedValue({
      ...RUN,
      metricAvailability: { cost: "partial", latency: "partial" },
    })
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByText('lab.review.partialMetric:{"value":"$0.1200"}')).toBeVisible()
    expect(
      screen.getByText('lab.review.partialMetric:{"value":"latency:{\\"ms\\":800}"}')
    ).toBeVisible()
  })

  it.each(["isolated-text", "desktop-chat", "pure-model"] as const)(
    "displays persisted %s provenance in the run summary and expandable sample",
    async (executionProfile) => {
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
        {
          id: "r1::c1",
          runId: "r1",
          caseId: "c1",
          scores: {},
          verdict: "ungraded",
          passAt1: false,
          executionProfile,
        },
      ])
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      await screen.findByRole("table")
      expect(screen.getAllByText(`lab.executionProfile.profiles.${executionProfile}`)).toHaveLength(
        3
      )
      fireEvent.click(table().getByRole("button", { name: "first prompt" }))
      expect(table().getByText("lab.executionProfile.label")).toBeVisible()
      expect(table().getByText(`lab.executionProfile.profiles.${executionProfile}`)).toBeVisible()
    }
  )

  it("expands a case to the agent's answer and each judge's reasoning", async () => {
    // A failing case used to be a dead end: a score and a red cell, with no way
    // to see what the model said or why the judge rejected it.
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
      {
        id: "r1::c1",
        runId: "r1",
        caseId: "c1",
        scores: {
          "judge-task-completion": {
            value: 0,
            passed: false,
            status: "scored",
            reasoning: "the answer never states a total",
          },
        },
        verdict: "fail",
        passAt1: false,
        output: "I am not sure how to work this out.",
      },
    ])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    await screen.findByRole("table")
    expect(table().getByTestId("case-detail")).toBeInTheDocument()
    expect(table().getByTestId("case-output")).toHaveTextContent(
      "I am not sure how to work this out."
    )
    expect(table().getByText("the answer never states a total")).toBeInTheDocument()
    // …and the narrow-screen card list carries the same detail.
    expect(cards().getByTestId("case-output")).toBeInTheDocument()
  })

  it("marks a truncated answer and surfaces a failed run", async () => {
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
      {
        id: "r1::c1",
        runId: "r1",
        caseId: "c1",
        scores: {},
        verdict: "ungraded",
        passAt1: false,
        output: "cut short",
        outputTruncated: true,
        sampleError: "sidecar unavailable",
      },
    ])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    await screen.findByRole("table")
    expect(table().getByTestId("case-output")).toHaveTextContent("outputTruncated")
    expect(table().getAllByRole("alert")[0]).toHaveTextContent("sidecar unavailable")
  })

  it("renders a plain label when a row carries no answer or reasoning", async () => {
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
      {
        id: "r1::c1",
        runId: "r1",
        caseId: "c1",
        scores: { assertion: { value: 1, passed: true, status: "scored" } },
        verdict: "pass",
        passAt1: true,
      },
    ])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    await screen.findByRole("table")
    expect(table().getByText("first prompt")).toBeInTheDocument()
    expect(table().queryByTestId("case-detail")).not.toBeInTheDocument()
  })

  it("calls onBack and renders without a gate", async () => {
    const onBack = jest.fn()
    render(<RunDetail runId="r1" onBack={onBack} />)
    expect(await screen.findByText("opus")).toBeInTheDocument()
    expect(screen.queryByText("gateFailed")).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("back"))
    expect(onBack).toHaveBeenCalled()
  })

  it("renders the no-cases state", async () => {
    ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([])
    render(<RunDetail runId="r1" onBack={jest.fn()} />)
    expect(await screen.findByText("noCases")).toBeInTheDocument()
  })

  describe("calibration seeding", () => {
    const judged = [
      {
        id: "r1::c1",
        runId: "r1",
        caseId: "c1",
        scores: {
          "judge-task-completion": {
            value: 1,
            passed: true,
            status: "scored",
            reasoning: "covers every field",
          },
        },
        verdict: "pass",
        passAt1: true,
        output: "the agent's answer",
      },
    ]

    it("stays hidden when the run has no judged cases", async () => {
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
        {
          id: "r1::c1",
          runId: "r1",
          caseId: "c1",
          scores: {},
          verdict: "ungraded",
          passAt1: false,
        },
      ])
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      await screen.findByRole("table")
      expect(screen.queryByTestId("seed-calibration-open")).not.toBeInTheDocument()
    })

    it("skips an answer when the case changed since the run", async () => {
      const { getVersion } = jest.requireMock("@/lib/db/eval-dataset-versions")
      getVersion.mockResolvedValueOnce({ caseDigests: { c1: "changed" } })
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue(judged)
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      expect(screen.getByTestId("seed-preview")).toHaveTextContent('{"count":0,"skipped":1}')
    })

    it("seeds a set with the judge's verdict as the starting gold label", async () => {
      // Calibration sets could only be built by retyping (request, answer)
      // pairs by hand, so nobody built one and no judge was ever measured.
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue(judged)
      upsertCalibrationItem.mockClear()
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      expect(screen.getByTestId("seed-preview")).toHaveTextContent('{"count":1,"skipped":0}')
      // A new set: the typed name is the human label, the id is minted opaque.
      fireEvent.change(screen.getByLabelText("calibration.newSetName"), {
        target: { value: "judge-v1" },
      })
      fireEvent.click(screen.getByText('calibration.seed:{"count":1}'))
      await waitFor(() => expect(upsertCalibrationItem).toHaveBeenCalledTimes(1))
      expect(upsertCalibrationItem.mock.calls[0][0]).toMatchObject({
        setId: "calset_fixed",
        setName: "judge-v1",
        input: "first prompt",
        output: "the agent's answer",
        goldLabel: "pass",
        source: "eval-case",
        sourceCaseId: "c1",
        notes: "covers every field",
      })
    })

    it("lets the user pick which judge to calibrate", async () => {
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
        {
          ...judged[0],
          scores: {
            "judge-task-completion": { value: 1, passed: true, status: "scored" },
            "judge-instruction-following": { value: 0, passed: false, status: "scored" },
          },
        },
      ])
      upsertCalibrationItem.mockClear()
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      await selectOption(screen.getByLabelText("calibration.scorer"), "judge-task-completion")
      fireEvent.change(screen.getByLabelText("calibration.newSetName"), { target: { value: "s" } })
      fireEvent.click(screen.getByText('calibration.seed:{"count":1}'))
      await waitFor(() => expect(upsertCalibrationItem).toHaveBeenCalled())
      expect(upsertCalibrationItem.mock.calls[0][0]).toMatchObject({
        criterion: "task completion",
        origin: "verified-run",
        goldLabel: "pass",
      })
    })

    it("seeds into an existing set when one is picked", async () => {
      calibrationSets = [
        {
          setId: "calset_existing",
          setName: "Judge A",
          criterion: "task completion",
          rubric: "Pass only if the answer fully accomplishes what the user asked for.",
          itemCount: 5,
          criterionMismatch: false,
        },
      ]
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue(judged)
      upsertCalibrationItem.mockClear()
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      await selectOption(screen.getByLabelText("calibration.set"), "calset_existing")
      // No free-text id — picking an existing set is enough to seed.
      fireEvent.click(screen.getByText('calibration.seed:{"count":1}'))
      await waitFor(() => expect(upsertCalibrationItem).toHaveBeenCalled())
      expect(upsertCalibrationItem.mock.calls[0][0]).toMatchObject({
        setId: "calset_existing",
        setName: "Judge A",
      })
      calibrationSets = []
    })

    it("will not seed without a set name", async () => {
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue(judged)
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      // New-set path with a blank name → nothing to seed into.
      expect(screen.getByText('calibration.seed:{"count":1}')).toBeDisabled()
    })

    it("closes without seeding", async () => {
      ;(useEvalRunCaseResults as jest.Mock).mockReturnValue(judged)
      upsertCalibrationItem.mockClear()
      render(<RunDetail runId="r1" onBack={jest.fn()} />)
      fireEvent.click(await screen.findByTestId("seed-calibration-open"))
      fireEvent.click(screen.getByText("calibration.cancel"))
      expect(screen.queryByTestId("seed-calibration")).not.toBeInTheDocument()
      expect(upsertCalibrationItem).not.toHaveBeenCalled()
    })
  })
})

it("shows inconclusive evidence and makes every repetition available for review", async () => {
  ;(getRun as jest.Mock).mockResolvedValue({
    ...RUN,
    k: 2,
    gradedCaseCount: 0,
    ungradedCaseCount: 2,
    judgeUsage: { calls: 2, costUsd: 0.2, costStatus: "estimated" },
    rag: { meanAveragePrecisionAtK: 0.5, abstentionRate: 1 },
    toolUse: {
      calls: 3,
      discoveryCalls: 1,
      erroredCalls: 1,
      repeatedCalls: 0,
      firstToolRate: 0.5,
    },
    costPerPassUsd: 0.25,
  })
  ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
    {
      id: "r1::c1",
      runId: "r1",
      caseId: "c1",
      scores: {},
      verdict: "ungraded",
      attempts: [1, 2].map((n) => ({
        repetition: n,
        verdict: "ungraded",
        scores: {},
        output: "output-" + n,
        latencyMs: 2,
        costUsd: 0.3,
      })),
    },
  ])
  render(<RunDetail runId="r1" gate={{ minPassAt1: 1 }} onBack={jest.fn()} />)
  expect(await screen.findByText("gate.inconclusive")).toBeVisible()
  expect(screen.getByRole("alert")).toHaveTextContent(/no case produced a verdict/)
  expect(screen.getByText("ragMap")).toBeVisible()
  expect(screen.getByText("abstention")).toBeVisible()
  expect(screen.getByTestId("run-tool-use")).toHaveTextContent("toolUseValue")
  expect(screen.getByText("50%")).toBeVisible()
  expect(screen.getByText(/0\.2500/)).toBeVisible()
  expect(screen.getByText(/judgeUsage/)).toBeVisible()
  expect(table().getByText("output-2")).toBeInTheDocument()
})

it("uses case ids for edited inputs and explains later scoring errors", async () => {
  const { getVersion } = await import("@/lib/db/eval-dataset-versions")
  ;(getVersion as jest.Mock).mockResolvedValueOnce({ caseDigests: { c1: "before-edit" } })
  const scores = {
    judge: { status: "errored", error: "Judge request cancelled", value: 0, passed: false },
  }
  ;(useEvalRunCaseResults as jest.Mock).mockReturnValue([
    {
      id: "r1::c1",
      caseId: "c1",
      runId: "r1",
      scores: {},
      verdict: "pass",
      passAt1: true,
      attempts: [
        { repetition: 1, scores: {}, verdict: "pass", costUsd: 0, latencyMs: 1 },
        { repetition: 2, scores, verdict: "ungraded", costUsd: 0, latencyMs: 1 },
      ],
    },
  ])
  render(<RunDetail runId="r1" onBack={jest.fn()} />)
  await screen.findByRole("table")
  expect(table().queryByText("first prompt")).not.toBeInTheDocument()
  fireEvent.click(table().getByRole("button", { name: "c1" }))
  expect(table().getByText(/Judge request cancelled/)).toBeInTheDocument()
})
