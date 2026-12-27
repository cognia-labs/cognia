/** @jest-environment jsdom */
import {
  downloadRunExport,
  downloadRunsCsv,
  downloadRunsJson,
  runsToCsv,
  summarizeRunForExport,
  summarizeStepsForExport,
} from "./run-export"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowRunEventRow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

function run(patch: Partial<WorkflowRunRow> & Pick<WorkflowRunRow, "id">): WorkflowRunRow {
  return {
    workflowId: "wf",
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 0,
    workflowSnapshot: {
      id: "wf",
      schemaVersion: 2,
      name: "wf",
      createdAt: 0,
      updatedAt: 0,
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    },
    ...patch,
  }
}

/** Text that belongs to a run's content and never to its summary. */
const SECRET = "customer 4711"

const failedRun = run({
  id: "r2",
  status: "failed",
  versionId: "wfv_1",
  triggerPayload: { note: SECRET },
  input: SECRET,
  output: { text: SECRET },
  startedAt: 0,
  completedAt: 1500,
  error: { message: `no such ${SECRET}`, stack: SECRET, nodeId: "s1", code: "timeout" },
  workflowSnapshot: {
    ...run({ id: "x" }).workflowSnapshot,
    nodes: [
      {
        id: "s1",
        type: "io.http.request",
        position: { x: 0, y: 0 },
        data: { label: "Call", params: { url: SECRET } },
      },
    ],
  } as never,
})

const failedEvents: WorkflowRunEventRow[] = [
  {
    id: "e1",
    runId: "r2",
    ts: 10,
    type: "step_started",
    stepId: "s1",
    payload: { stepExecutionId: "x1", attempt: 1, inputs: { url: SECRET } },
  },
  {
    id: "e2",
    runId: "r2",
    ts: 40,
    type: "step_failed",
    stepId: "s1",
    payload: { stepExecutionId: "x1", attempt: 1, name: "TypeError", message: SECRET },
  },
]

describe("run summaries (WF64)", () => {
  it("say how a run went without what it read or wrote", () => {
    const summary = summarizeRunForExport(failedRun)
    expect(summary).toMatchObject({
      id: "r2",
      versionId: "wfv_1",
      status: "failed",
      completedAt: "1970-01-01T00:00:01.500Z",
      durationMs: 1500,
      errorType: "timeout",
      errorStepId: "s1",
    })
    const steps = summarizeStepsForExport(failedRun, failedEvents)
    expect(steps).toEqual([
      {
        stepId: "s1",
        type: "io.http.request",
        status: "failed",
        attempt: 1,
        startedAt: "1970-01-01T00:00:00.010Z",
        durationMs: 30,
        errorType: "TypeError",
      },
    ])
    expect(JSON.stringify([summary, steps]) + runsToCsv([failedRun])).not.toContain(SECRET)
  })

  it("name a failure that has no code", () => {
    expect(summarizeRunForExport(run({ id: "r", error: { message: SECRET } })).errorType).toBe(
      "error"
    )
  })

  it("list one run per line", () => {
    expect(runsToCsv([run({ id: "r1", completedAt: 1500 }), failedRun]).split("\n")).toEqual([
      "id,versionId,status,triggerKind,startedAt,completedAt,durationMs,errorType,errorStepId",
      "r1,,succeeded,trigger.manual,1970-01-01T00:00:00.000Z,1970-01-01T00:00:01.500Z,1500,,",
      "r2,wfv_1,failed,trigger.manual,1970-01-01T00:00:00.000Z,1970-01-01T00:00:01.500Z,1500,timeout,s1",
    ])
  })

  it("quote a cell with a comma, a quote or a newline", () => {
    expect(runsToCsv([run({ id: 'a,b "c"\nd' })])).toContain('"a,b ""c""\nd"')
  })
})

describe("download helpers", () => {
  let clickSpy: jest.SpyInstance
  let revoked: string[]
  const created: string[] = []
  const origCreate = (URL as { createObjectURL?: typeof URL.createObjectURL }).createObjectURL
  const origRevoke = (URL as { revokeObjectURL?: typeof URL.revokeObjectURL }).revokeObjectURL

  beforeEach(() => {
    created.length = 0
    revoked = []
    // jsdom lacks object-URL APIs — install fakes for the duration of the test.
    ;(URL as { createObjectURL: unknown }).createObjectURL = jest.fn(() => "blob:mock")
    ;(URL as { revokeObjectURL: unknown }).revokeObjectURL = jest.fn((u: string) => revoked.push(u))
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      created.push(this.download)
    })
  })
  afterEach(() => {
    ;(URL as { createObjectURL?: unknown }).createObjectURL = origCreate
    ;(URL as { revokeObjectURL?: unknown }).revokeObjectURL = origRevoke
    clickSpy.mockRestore()
  })

  it("downloadRunsCsv triggers a .csv download with a safe name", () => {
    downloadRunsCsv([run({ id: "r1" })], "My Flow!")
    expect(created).toEqual(["My_Flow_-runs.csv"])
    expect(revoked).toEqual(["blob:mock"])
  })

  it("writes the summary or everything, and names the file after which it is", async () => {
    const blobs: Blob[] = []
    ;(URL as { createObjectURL: unknown }).createObjectURL = (blob: Blob) => {
      blobs.push(blob)
      return "blob:mock"
    }
    // jsdom's Blob has no `text()`.
    const written = (index: number) =>
      new Promise<{ content: string; runs: { output?: unknown }[]; exportMetadata: unknown }>(
        (resolve) => {
          const reader = new FileReader()
          reader.onload = () => resolve(JSON.parse(String(reader.result)))
          reader.readAsText(blobs[index])
        }
      )
    const log = { completeness: "complete", source: "local", exportedEventCount: 2 } as const

    downloadRunsJson([failedRun], "Flow", "summary")
    downloadRunsJson([failedRun], "Flow", "full")
    downloadRunExport(failedRun, failedEvents, "Flow", log, "summary")
    downloadRunExport(failedRun, failedEvents, "Flow", log, "full")

    expect(created).toEqual([
      "Flow-runs.json",
      "Flow-runs-full.json",
      "Flow-run-r2.json",
      "Flow-run-r2-full.json",
    ])
    expect(await written(0)).toMatchObject({ content: "summary", runs: [{ id: "r2" }] })
    expect((await written(1)).runs[0].output).toEqual({ text: SECRET })
    const summary = await written(2)
    expect(summary).toMatchObject({ content: "summary", steps: [{ stepId: "s1" }] })
    expect(summary.exportMetadata).toEqual(log)
    expect(JSON.stringify(summary)).not.toContain(SECRET)
    expect(await written(3)).toMatchObject({ content: "full", events: failedEvents })
  })
})
