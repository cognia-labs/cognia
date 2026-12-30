jest.mock("./cancel-run", () => ({ cancelWorkflowRun: jest.fn(async () => undefined) }))

import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { isRunSettled, waitForRunEnd } from "./await-run"
import { cancelWorkflowRun } from "./cancel-run"
import { WorkflowLeaseLostError } from "./run-lease"

const dbFixture = createDbTestFixture()
const cancelled = jest.mocked(cancelWorkflowRun)

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  cancelled.mockClear()
})
afterAll(dbFixture.dispose)

async function putRun(patch: Partial<WorkflowRunRow> = {}): Promise<void> {
  await getDb().workflowRuns.put({
    id: "child",
    workflowId: "wf",
    status: "pending",
    startedAt: 1,
    trigger: { workflowId: "wf", kind: "trigger.manual", payload: {}, originAt: 1 },
    ...patch,
  } as WorkflowRunRow)
}

describe("isRunSettled", () => {
  it.each([
    ["succeeded", true],
    ["failed", true],
    ["cancelled", true],
    ["pending", false],
    ["running", false],
    ["waiting", false],
  ] as const)("%s → %s", (status, settled) => {
    expect(isRunSettled({ status })).toBe(settled)
  })
})

describe("waitForRunEnd", () => {
  it("answers at once for a run that already ended", async () => {
    await putRun({ status: "succeeded", output: { ok: 1 } })
    await expect(waitForRunEnd("child", new AbortController().signal)).resolves.toEqual({
      runId: "child",
      status: "succeeded",
      output: { ok: 1 },
      error: undefined,
    })
  })

  it("waits through queued and running until the run ends", async () => {
    await putRun()
    let settled = false
    const waiting = waitForRunEnd("child", new AbortController().signal).finally(() => {
      settled = true
    })
    await getDb().workflowRuns.update("child", { status: "running" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)

    await getDb().workflowRuns.update("child", { status: "failed", error: { message: "no" } })
    await expect(waiting).resolves.toMatchObject({ status: "failed", error: { message: "no" } })
    expect(cancelled).not.toHaveBeenCalled()
  })

  it("fails when the run is deleted while waiting", async () => {
    await putRun()
    const waiting = waitForRunEnd("child", new AbortController().signal)
    const failure = expect(waiting).rejects.toThrow("no longer exists")
    await getDb().workflowRuns.delete("child")
    await failure
  })

  it("cancels the run it waited for when the caller is stopped", async () => {
    await putRun()
    const caller = new AbortController()
    const waiting = waitForRunEnd("child", caller.signal)
    const failure = expect(waiting).rejects.toThrow("stopped")
    caller.abort(new Error("stopped"))
    await failure
    expect(cancelled).toHaveBeenCalledWith("child", "Caller cancelled")
  })

  it("leaves the run alone when the caller only lost its lease", async () => {
    await putRun()
    const caller = new AbortController()
    const waiting = waitForRunEnd("child", caller.signal)
    const failure = expect(waiting).rejects.toBeInstanceOf(WorkflowLeaseLostError)
    caller.abort(new WorkflowLeaseLostError())
    await failure
    expect(cancelled).not.toHaveBeenCalled()
  })

  it.each(["committed", "unconfirmed"])(
    "T013 waits for a driven run to end even when cancellation is %s",
    async (state) => {
      await putRun({ status: "running" })
      if (state === "unconfirmed") cancelled.mockRejectedValueOnce(new Error("write failed"))
      else cancelled.mockResolvedValueOnce({ cancelled: true, live: true, mode: "aborted" })
      const caller = new AbortController()
      let finished = false
      const waiting = waitForRunEnd("child", caller.signal, undefined, "await-end").finally(() => {
        finished = true
      })
      const failure = expect(waiting).rejects.toBe("user-cancelled")
      caller.abort("user-cancelled")
      await getDb().workflowRuns.update("child", { cancelRequestedAt: Date.now() })
      expect(cancelled).toHaveBeenCalledTimes(1)
      expect(finished).toBe(false)
      await getDb().workflowRuns.update("child", { status: "cancelled" })
      await failure
    }
  )

  it.each(["missing", "terminal", "waiting"])(
    "T013 ends a pre-cancelled observation for a %s workflow",
    async (state) => {
      if (state !== "missing") {
        await putRun({ status: state === "terminal" ? "succeeded" : "waiting" })
      }
      const caller = new AbortController()
      caller.abort("overlap-cancelled")
      const waiting = waitForRunEnd("child", caller.signal, undefined, "await-end")
      if (state === "missing") await expect(waiting).rejects.toThrow("no longer exists")
      else {
        if (state === "waiting") await getDb().workflowRuns.update("child", { status: "cancelled" })
        await expect(waiting).rejects.toBe("overlap-cancelled")
      }
    }
  )

  it.each([true, false])("T005 detaches on account change while draining=%s", async (draining) => {
    await putRun({ status: "running" })
    const caller = new AbortController()
    const waiting = waitForRunEnd("child", caller.signal, undefined, "await-end")
    try {
      if (draining) caller.abort("user-cancelled")
      activateAccountDatabase("workflow-away")
      caller.abort("scheduler-stopped")
      await expect(waiting).rejects.toThrow("Workflow account changed")
      expect(cancelled).toHaveBeenCalledTimes(draining ? 1 : 0)
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it.each([
    ["going-home", false],
    ["stopped", true],
  ])("asks a caller that names its reasons whether %s ends the run too", async (reason, ends) => {
    await putRun()
    const caller = new AbortController()
    const waiting = waitForRunEnd("child", caller.signal, (why) => why === "going-home")
    const failure = expect(waiting).rejects.toBe(reason)
    caller.abort(reason)
    await failure
    expect(cancelled.mock.calls).toHaveLength(ends ? 1 : 0)
  })
})
