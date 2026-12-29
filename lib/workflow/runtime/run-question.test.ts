import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getWorkflowWaitpoint } from "@/lib/db/workflow-waitpoints"

const mockRequested = jest.fn(async (_entry: unknown) => undefined)
const mockResolved = jest.fn()
jest.mock("./approval-notify", () => ({
  notifyApprovalRequested: (entry: unknown) => mockRequested(entry),
  notifyApprovalResolved: (...args: unknown[]) => mockResolved(...args),
}))

import { listPendingApprovals, respondToApproval } from "./approval-registry"
import { listRunEvents } from "./event-log"
import { askDuringRun, type RunQuestion } from "./run-question"

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  await dbFixture.restore()
  mockRequested.mockClear()
  mockResolved.mockClear()
})
afterAll(() => dbFixture.dispose())

const question = (over: Partial<RunQuestion> = {}): RunQuestion => ({
  approvalId: "q1",
  runId: "r",
  workflowId: "wf",
  stepId: "s",
  title: "Use it?",
  message: "For this run.",
  checkpointKey: "target",
  ...over,
})

async function opened(id = "q1") {
  for (;;) {
    if ((await listPendingApprovals()).some((entry) => entry.approvalId === id)) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
const answer = (decision: "approved" | "rejected") =>
  respondToApproval("q1", { decision, respondedBy: "phone" })

it("returns the answer and who gave it, and tells every surface", async () => {
  const asked = askDuringRun(question())
  await opened()
  await answer("approved")
  await expect(asked).resolves.toEqual({ outcome: "approved", respondedBy: "phone" })
  expect(mockRequested).toHaveBeenCalledWith(
    expect.objectContaining({ approvalId: "q1", kind: "risk_gate", title: "Use it?" })
  )
  expect(mockResolved).toHaveBeenCalledWith(expect.anything(), "approved")
})

it("asks once: a resumed run finds its question, its deadline and its answer", async () => {
  const left = new AbortController()
  const first = askDuringRun(question({ signal: left.signal }))
  await opened()
  const { expiresAt } = (await getWorkflowWaitpoint("q1"))!
  left.abort(new Error("the process ended"))
  await expect(first).rejects.toThrow("the process ended")

  const again = askDuringRun(question())
  await opened()
  expect((await getWorkflowWaitpoint("q1"))!.expiresAt).toBe(expiresAt)
  await answer("rejected")
  await expect(again).resolves.toMatchObject({ outcome: "rejected" })
  await expect(askDuringRun(question())).resolves.toMatchObject({ outcome: "rejected" })
  expect(mockRequested).toHaveBeenCalledTimes(1)
  expect(await listRunEvents("r", "step.long_running.checkpoint")).toHaveLength(1)
})

it("answers every step that waits for the same thing", async () => {
  const steps = ["a", "b"].map((stepId) => askDuringRun(question({ stepId })))
  await opened()
  await answer("approved")
  await expect(Promise.all(steps)).resolves.toEqual([
    { outcome: "approved", respondedBy: "phone" },
    { outcome: "approved", respondedBy: "phone" },
  ])
  // A step that comes to it later has its answer, and nobody is bothered again.
  await expect(askDuringRun(question({ stepId: "c" }))).resolves.toMatchObject({
    outcome: "approved",
  })
  expect(mockRequested).toHaveBeenCalledTimes(1)
})

it("leaves the question open when one step stops, unless it is that step's own", async () => {
  const one = new AbortController()
  const shared = askDuringRun(question({ signal: one.signal }))
  await opened()
  one.abort(new Error("lost the race"))
  await expect(shared).rejects.toThrow("lost the race")
  expect(await getWorkflowWaitpoint("q1")).toMatchObject({ status: "pending" })

  const two = new AbortController()
  const own = askDuringRun(
    question({ approvalId: "q2", signal: two.signal, withdrawOnAbort: true })
  )
  await opened("q2")
  two.abort()
  await expect(own).resolves.toMatchObject({ outcome: "cancelled" })
  expect(mockResolved).toHaveBeenCalledWith(expect.anything(), "cancelled")
})
