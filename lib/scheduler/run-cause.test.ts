import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { schedulesBehind, whileScheduled } from "./run-cause"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const cause = (id: string) => ({ rootExecutionId: `exec-${id}`, ancestors: [`task-${id}`] })
const run = (id: string, parentRunId?: string) =>
  getDb().executionRuns.put({ id, parentRunId } as never)

describe("a turn a schedule has in a conversation", () => {
  it("is named while it lasts, also when it fails, and leaves the conversation to the person", async () => {
    const during = await whileScheduled("s1", cause("a"), () =>
      schedulesBehind({ sessionId: "s1" })
    )
    expect(during).toEqual(["task-a"])
    expect(await schedulesBehind({ sessionId: "s1" })).toEqual([])

    await expect(
      whileScheduled("s1", cause("a"), async () => {
        throw new Error("turn failed")
      })
    ).rejects.toThrow("turn failed")
    expect(await schedulesBehind({ sessionId: "s1" })).toEqual([])
  })

  it("does not end the naming of a later turn in the same conversation", async () => {
    let endFirst!: () => void
    const first = whileScheduled("s1", cause("a"), () => new Promise<void>((r) => (endFirst = r)))
    await whileScheduled("s1", cause("b"), async () => {
      endFirst()
      await first
      expect(await schedulesBehind({ sessionId: "s1" })).toEqual(["task-b"])
    })
  })

  it("names nothing when no schedule is behind it", async () => {
    await whileScheduled("s1", undefined, async () => {
      expect(await schedulesBehind({ sessionId: "s1" })).toEqual([])
    })
    expect(await schedulesBehind({})).toEqual([])
  })
})

describe("the way back from a run", () => {
  it("leads through its parents to the engine that recorded the chain", async () => {
    await getDb().agentTeamRuns.put({
      id: "team-1",
      executionConstraints: { triggeredFrom: { source: "schedule", cause: cause("team") } },
    } as never)
    await run("execution:sdk:child", "execution:chat-turn:middle")
    await run("execution:chat-turn:middle", "execution:team:team-1")
    expect(await schedulesBehind({ executionRunId: "execution:sdk:child" })).toEqual(["task-team"])
  })

  it("reads a goal's own chain, and stops at the first one it finds", async () => {
    await getDb().chatGoals.put({ id: "goal-1", cause: cause("goal") } as never)
    await run("execution:goal:goal-1", "execution:goal:goal-0")
    await getDb().chatGoals.put({ id: "goal-0", cause: cause("older") } as never)
    expect(await schedulesBehind({ executionRunId: "execution:goal:goal-1" })).toEqual([
      "task-goal",
    ])
  })

  it("finds the workflow run whose step a turn is by the session id it runs under", async () => {
    await getDb().workflowRuns.put({
      id: "run-1",
      workflowId: "wf-1",
      triggeredBy: { source: "schedule", cause: cause("wf") },
    } as never)
    expect(await schedulesBehind({ sessionId: "run-1" })).toEqual(["task-wf"])
  })

  it("reads a plan's chain for the workflow the plan runs its steps as", async () => {
    await getDb().agentPlans.put({ id: "p1", cause: cause("plan") } as never)
    const planRun = (id: string, workflowId: string) =>
      getDb().workflowRuns.put({ id, workflowId, triggerPayload: { planId: "p1" } } as never)
    await planRun("own", "__plan__:p1")
    // A payload a workflow of the user's happens to have says nothing.
    await planRun("theirs", "wf-1")
    expect(await schedulesBehind({ executionRunId: "execution:workflow:own" })).toEqual([
      "task-plan",
    ])
    expect(await schedulesBehind({ executionRunId: "execution:workflow:theirs" })).toEqual([])
  })

  it("ends on a run without a record, and on parents that go in a circle", async () => {
    await run("execution:sdk:a", "execution:sdk:b")
    await run("execution:sdk:b", "execution:sdk:a")
    expect(await schedulesBehind({ executionRunId: "execution:sdk:a" })).toEqual([])
    expect(await schedulesBehind({ executionRunId: "execution:sdk:gone" })).toEqual([])
  })
})
