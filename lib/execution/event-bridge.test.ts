const emitMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (...args: unknown[]) => emitMock(...args),
}))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { whileScheduled } from "@/lib/scheduler/run-cause"
import { ExecutionBroker } from "./broker"
import {
  installExecutionEventBridge,
  isExecutionEventBridgeInstalled,
  __resetExecutionEventBridgeForTesting,
} from "./event-bridge"
import type { ExecutionLeaseRequest } from "./types"

const req = (o: Partial<ExecutionLeaseRequest>): ExecutionLeaseRequest => ({
  kind: "chat",
  label: "t",
  ...o,
})

let broker: ExecutionBroker

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

beforeEach(async () => {
  await dbFixture.restore()
  emitMock.mockClear()
  __resetExecutionEventBridgeForTesting()
  broker = new ExecutionBroker({ limits: { "ai-turn": 8 } })
  installExecutionEventBridge(broker)
})
afterEach(() => __resetExecutionEventBridgeForTesting())

const completeLeg = async (
  o: Partial<ExecutionLeaseRequest>,
  outcome: "ok" | "error" | "cancelled" = "ok"
) => {
  const lease = await broker.acquire(req(o))
  lease.release(outcome)
  // The event leaves once the schedules behind the leg were looked up.
  await new Promise((resolve) => setTimeout(resolve, 20))
  return lease.id
}

describe("execution event bridge", () => {
  it("emits chat:completed when a chat leg settles", async () => {
    const leg = await completeLeg({ kind: "chat", sessionId: "s1", projectId: "p1" })
    expect(emitMock.mock.calls).toEqual([
      [
        {
          type: "chat:completed",
          runId: leg,
          outcome: "success",
          source: "execution-broker",
          cause: { rootExecutionId: leg, ancestors: [] },
          data: { kind: "chat", sessionId: "s1", projectId: "p1" },
        },
      ],
    ])
  })

  it("emits agent:completed for subagent and connector legs", async () => {
    await completeLeg({ kind: "subagent", sessionId: "a" })
    await completeLeg({ kind: "connector", sessionId: "b" })
    const types = emitMock.mock.calls.map(([event]) => event.type)
    expect(types).toEqual(["agent:completed", "agent:completed"])
  })

  it.each([
    ["error", "failure"],
    ["cancelled", "cancelled"],
  ] as const)("says a leg that ended as %s is a %s", async (outcome, told) => {
    await completeLeg({ kind: "chat", sessionId: "s" }, outcome)
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: told }))
  })

  it("leaves a dispatched agent to its dispatch, which may try again", async () => {
    await completeLeg({ kind: "subagent", sessionId: "s", dispatchRunId: "d1" }, "error")
    expect(emitMock).not.toHaveBeenCalled()
  })

  it("names the schedule whose turn it is, and only while that turn lasts", async () => {
    const cause = { rootExecutionId: "exec-1", ancestors: ["task-chat"] }
    await whileScheduled("s", cause, () => completeLeg({ kind: "chat", sessionId: "s" }))
    await completeLeg({ kind: "chat", sessionId: "s" })
    expect(emitMock.mock.calls.map(([event]) => event.cause.ancestors)).toEqual([["task-chat"], []])
  })

  it("follows an agent leg back to the run it works for", async () => {
    await getDb().chatGoals.put({
      id: "goal-1",
      cause: { rootExecutionId: "exec-1", ancestors: ["task-goal"] },
    } as never)
    const run = (id: string, updatedAt: number, parentRunId?: string) =>
      getDb().executionRuns.put({ id, sessionId: "child", updatedAt, parentRunId } as never)
    await run("execution:sdk:old", 1)
    await run("execution:sdk:new", 2, "execution:goal:goal-1")
    await completeLeg({ kind: "subagent", sessionId: "child" })
    expect(emitMock.mock.calls[0]?.[0].cause.ancestors).toEqual(["task-goal"])
  })

  it("does NOT duplicate subsystem-level seams (goal / team / workflow / scheduled)", async () => {
    await completeLeg({ kind: "goal", sessionId: "g" })
    await completeLeg({ kind: "team", sessionId: "t" })
    await completeLeg({ kind: "workflow-step", runId: "r" })
    await completeLeg({ kind: "scheduled", taskId: "k" })
    expect(emitMock).not.toHaveBeenCalled()
  })

  it("swallows an emit rejection", async () => {
    emitMock.mockRejectedValueOnce(new Error("scheduler down"))
    await completeLeg({ kind: "chat", sessionId: "s" })
    expect(emitMock).toHaveBeenCalledTimes(1)
  })

  it("does not emit on leg-started (only on completion)", async () => {
    const lease = await broker.acquire(req({ kind: "chat", sessionId: "s" }))
    await Promise.resolve()
    expect(emitMock).not.toHaveBeenCalled()
    lease.release("ok")
  })

  it("install is idempotent and reset tears down", async () => {
    // A second install returns the same teardown and does not double-subscribe.
    installExecutionEventBridge(broker)
    expect(isExecutionEventBridgeInstalled()).toBe(true)
    await completeLeg({ kind: "chat", sessionId: "s" })
    expect(emitMock).toHaveBeenCalledTimes(1)

    __resetExecutionEventBridgeForTesting()
    expect(isExecutionEventBridgeInstalled()).toBe(false)
    await completeLeg({ kind: "chat", sessionId: "s2" })
    // No further emits after teardown.
    expect(emitMock).toHaveBeenCalledTimes(1)
  })
})
