import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { TriggerEvent, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { waitForRunEnd } from "./await-run"
import { WorkflowAdmissionError } from "./execution-authority"
import { createFileWatchRuns } from "./file-watch-runs"
import type { FileWatchStatus } from "./tauri-bridge"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(() => jest.restoreAllMocks())

const event: TriggerEvent = {
  workflowId: "wf",
  kind: "trigger.file.watch",
  triggerId: "t",
  payload: {},
  originAt: 1,
  occurrenceKey: "o1",
}
const status: FileWatchStatus = { workflowId: "wf", triggerId: "t", root: "/r", runId: "r1" }

function setup() {
  const ack = jest.fn(async (..._args: unknown[]) => undefined)
  const readWrites = jest.fn(async (_runId: string) => [{ from: 1, to: 2 }] as const)
  const runs = createFileWatchRuns({
    ack: ack as never,
    waitForEnd: waitForRunEnd,
    readWrites: readWrites as never,
  })
  return { ack, readWrites, runs, answers: () => ack.mock.calls.map((call) => call[2]) }
}

async function putRun(status: WorkflowRunRow["status"], id = "r1") {
  await getDb().workflowRuns.put({ id, workflowId: "wf", status, startedAt: 1 } as WorkflowRunRow)
}

async function eventually(check: () => void) {
  for (let left = 100; ; left -= 1) {
    try {
      return check()
    } catch (error) {
      if (left === 0) throw error
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const admitted = { state: "admitted", occurrenceKey: "o1", runId: "r1" }
const ended = { state: "ended", runId: "r1", writes: [{ from: 1, to: 2 }] }

describe("file watch runs", () => {
  it("answers at the admission, and again when a queued run finally ended", async () => {
    const { runs, answers, ack } = setup()
    // The dispatch is over long before the run is: it waits for a person.
    await runs.take(event, async (_event, { onAdmitted }) => {
      await putRun("waiting")
      await onAdmitted({ kind: "run", runId: "r1" })
      return { kind: "admitted", receipt: { kind: "run", runId: "r1" } }
    })
    await settle()
    expect(ack).toHaveBeenCalledWith("wf", "t", admitted)
    expect(answers()).toEqual([admitted])
    await putRun("running")
    await settle()
    expect(answers()).toEqual([admitted])
    await putRun("succeeded")
    await eventually(() => expect(answers()).toEqual([admitted, ended]))
  })

  it("reports the end of a run that failed and of one that a crash interrupted", async () => {
    const first = setup()
    const failing = first.runs.take(event, async (_event, { onAdmitted }) => {
      await putRun("failed")
      await onAdmitted({ kind: "run", runId: "r1" })
      throw new Error("the run blew up")
    })
    await expect(failing).rejects.toThrow("the run blew up")
    await eventually(() => expect(first.answers()).toEqual([admitted, ended]))

    // A later process only knows the run from the watch.
    const { runs, answers } = setup()
    await putRun("running")
    runs.onStatus(status)
    runs.onStatus(status)
    await settle()
    expect(answers()).toEqual([])
    await putRun("cancelled")
    await eventually(() => expect(answers()).toEqual([ended]))
  })

  it("runs an occurrence offered twice once, and repeats the answer that was lost", async () => {
    const { runs, answers } = setup()
    let admit = () => {}
    const dispatch = jest.fn(
      (_event: TriggerEvent, { onAdmitted }) =>
        new Promise<never>((_resolve, reject) => {
          admit = () => {
            void onAdmitted({ kind: "handoff", dispatchId: "d", targetRef: "host" })
            reject(new Error("stop here"))
          }
        })
    )
    const taking = runs.take(event, dispatch)
    await runs.take(event, dispatch)
    expect(answers()).toEqual([])
    admit()
    await expect(taking).rejects.toThrow("stop here")
    await runs.take(event, dispatch)
    // A run on another Host writes nothing here and is not waited for.
    const answer = { state: "admitted", occurrenceKey: "o1" }
    expect(answers()).toEqual([answer, answer])
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it("passes over what cannot run and leaves what can later without an answer", async () => {
    const { runs, answers } = setup()
    await runs.take(event, async () => ({ kind: "ignored" }))
    expect(answers()).toEqual([{ state: "skipped", occurrenceKey: "o1" }])

    const refused = new WorkflowAdmissionError("input-schema-violation", "no")
    const second = { ...event, occurrenceKey: "o2" }
    await expect(runs.take(second, () => Promise.reject(refused))).rejects.toBe(refused)
    expect(answers()).toHaveLength(2)
    expect(answers()[1]).toEqual({ state: "skipped", occurrenceKey: "o2" })

    const third = { ...event, occurrenceKey: "o3" }
    const busy = new WorkflowAdmissionError("workflow-concurrency-limit", "later")
    const queueFull = new WorkflowAdmissionError("workflow-queue-full", "later")
    for (const error of [busy, queueFull, new Error("database closed")]) {
      await expect(runs.take(third, () => Promise.reject(error))).rejects.toBe(error)
    }
    expect(answers()).toHaveLength(2)
    await runs.take(third, async () => ({ kind: "ignored" }))
    expect(answers()).toHaveLength(3)
  })

  it("does not take a run without a row for one that ended", async () => {
    const { runs, answers, readWrites } = setup()
    readWrites.mockResolvedValue(undefined as never)
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000)
    runs.onStatus(status)
    await settle()
    runs.onStatus(status)
    await settle()
    expect(answers()).toEqual([])
    now.mockReturnValue(61_000)
    runs.onStatus(status)
    await eventually(() => expect(answers()).toEqual([{ state: "ended", runId: "r1" }]))
  })

  it("lets the run go on when it is closed", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { runs, answers } = setup()
    await putRun("running")
    runs.onStatus(status)
    await settle()
    runs.dispose()
    runs.onStatus(status)
    await putRun("succeeded")
    await settle()
    expect(answers()).toEqual([])
    expect((await getDb().workflowRuns.get("r1"))?.status).toBe("succeeded")
    expect(warn).not.toHaveBeenCalled()
  })

  it("has nothing to follow while a watch waits for nothing", async () => {
    const { runs, answers } = setup()
    runs.onStatus({ ...status, runId: undefined })
    await settle()
    expect(answers()).toEqual([])
  })
})
