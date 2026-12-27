import { buildSpans } from "./run-timeline"
import type { WorkflowRunEventRow } from "@cognia/plugin-contract/types/workflow/visual"

function ev(
  partial: Partial<WorkflowRunEventRow> & {
    runId: string
    type: WorkflowRunEventRow["type"]
    ts: number
  }
): WorkflowRunEventRow {
  return {
    id: partial.id ?? "evt_" + Math.random().toString(36).slice(2, 8),
    ...partial,
  }
}

describe("buildSpans", () => {
  it("creates one span per step using start/complete pairs", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "step_started", stepId: "n_a", ts: 100 }),
      ev({ runId: "r", type: "step_completed", stepId: "n_a", ts: 200 }),
      ev({ runId: "r", type: "step_started", stepId: "n_b", ts: 220 }),
      ev({ runId: "r", type: "step_completed", stepId: "n_b", ts: 350 }),
    ]
    const spans = buildSpans(events, 400)
    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      stepId: "n_a",
      startTs: 100,
      endTs: 200,
      status: "succeeded",
      attemptCount: 1,
    })
    expect(spans[1]).toMatchObject({
      stepId: "n_b",
      startTs: 220,
      endTs: 350,
      status: "succeeded",
    })
  })

  it("marks step_failed spans as failed", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "step_started", stepId: "n", ts: 0 }),
      ev({ runId: "r", type: "step_failed", stepId: "n", ts: 50 }),
    ]
    const spans = buildSpans(events, 100)
    expect(spans[0].status).toBe("failed")
    expect(spans[0].endTs).toBe(50)
  })

  /** One execution of step `n`, with the identity the runtime stamps on every event of it. */
  const execution = (
    id: string,
    start: number,
    end: [ts: number, type: "step_completed" | "step_failed" | "step_retrying"][],
    meta: { attempt?: number; iterationIndex?: number } = {}
  ): WorkflowRunEventRow[] => {
    const payload = {
      stepExecutionId: id,
      attempt: 1,
      ...(meta.iterationIndex === undefined ? {} : { loopId: "loop" }),
      ...meta,
    }
    return [
      ev({ runId: "r", type: "step_started", stepId: "n", ts: start, payload }),
      ...end.map(([ts, type]) => ev({ runId: "r", type, stepId: "n", ts, payload })),
    ]
  }

  it("collapses retries into one span and bumps attempt count", () => {
    const [span, ...rest] = buildSpans(
      [
        ...execution("x1", 0, [
          [30, "step_failed"],
          [30, "step_retrying"],
        ]),
        ...execution("x2", 40, [[100, "step_completed"]], { attempt: 2 }),
      ],
      200
    )
    expect(rest).toEqual([])
    expect(span).toEqual({
      stepId: "n",
      startTs: 0,
      endTs: 100,
      status: "succeeded",
      attemptCount: 2,
    })
  })

  it("keeps a step running while it waits to repeat an attempt", () => {
    const [span] = buildSpans(
      execution("x1", 0, [
        [30, "step_failed"],
        [30, "step_retrying"],
      ]),
      200
    )
    expect(span).toMatchObject({ status: "running", endTs: 200, attemptCount: 1 })
  })

  it("does not count loop items as retries", () => {
    const [span] = buildSpans(
      [
        ...execution("i0", 0, [[50, "step_completed"]], { iterationIndex: 0 }),
        ...execution("i1", 10, [[20, "step_completed"]], { iterationIndex: 1 }),
        ...execution("i2", 15, [[90, "step_completed"]], { iterationIndex: 2 }),
      ],
      200
    )
    expect(span).toMatchObject({ startTs: 0, endTs: 90, status: "succeeded", attemptCount: 1 })
  })

  it("stays running while another item of the loop is", () => {
    const [span] = buildSpans(
      [
        ...execution("i0", 0, [], { iterationIndex: 0 }),
        ...execution("i1", 10, [[20, "step_completed"]], { iterationIndex: 1 }),
      ],
      200
    )
    expect(span).toMatchObject({ status: "running", endTs: 200 })
  })

  it("shows an item that failed even when a later one succeeded", () => {
    const [span] = buildSpans(
      [
        ...execution("i0", 0, [[20, "step_failed"]], { iterationIndex: 0 }),
        ...execution("i1", 10, [[60, "step_completed"]], { iterationIndex: 1 }),
      ],
      200
    )
    expect(span).toMatchObject({ status: "failed", endTs: 60, attemptCount: 1 })
  })

  it("shows a step that failed before it could start", () => {
    const [span] = buildSpans(
      [
        ev({
          runId: "r",
          type: "step_failed",
          stepId: "n",
          ts: 12,
          payload: { stepExecutionId: "x1", message: "No executor" },
        }),
      ],
      200
    )
    expect(span).toMatchObject({ status: "failed", startTs: 12, endTs: 12 })
  })

  it("creates skipped spans without a prior start event", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "step_skipped", stepId: "n", ts: 12, payload: { reason: "branch" } }),
    ]
    const spans = buildSpans(events, 50)
    expect(spans).toHaveLength(1)
    expect(spans[0].status).toBe("skipped")
    expect(spans[0].startTs).toBe(12)
    expect(spans[0].endTs).toBe(12)
  })

  it("treats running spans (no terminal event yet) as ending at fallback", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "step_started", stepId: "n", ts: 0 }),
    ]
    const spans = buildSpans(events, 200)
    expect(spans[0].status).toBe("running")
    expect(spans[0].endTs).toBe(200)
  })

  it("ignores events without a stepId", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "run_started", ts: 0 }),
      ev({ runId: "r", type: "run_completed", ts: 100 }),
      ev({ runId: "r", type: "step_started", stepId: "n", ts: 10 }),
      ev({ runId: "r", type: "step_completed", stepId: "n", ts: 50 }),
    ]
    const spans = buildSpans(events, 100)
    expect(spans).toHaveLength(1)
    expect(spans[0].stepId).toBe("n")
  })

  it("orders spans by startTs", () => {
    const events: WorkflowRunEventRow[] = [
      ev({ runId: "r", type: "step_started", stepId: "z", ts: 50 }),
      ev({ runId: "r", type: "step_completed", stepId: "z", ts: 60 }),
      ev({ runId: "r", type: "step_started", stepId: "a", ts: 10 }),
      ev({ runId: "r", type: "step_completed", stepId: "a", ts: 20 }),
    ]
    expect(buildSpans(events, 100).map((s) => s.stepId)).toEqual(["a", "z"])
  })
})
