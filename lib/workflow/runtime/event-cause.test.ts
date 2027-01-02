/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  _resetEventCausesForTest,
  chainDepthOfRun,
  noteActedOn,
  whileActingOn,
  workflowBehind,
  workflowIssueActorId,
  workflowOfIssueActorId,
  workflowsActingOn,
} from "./event-cause"

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  _resetEventCausesForTest()
  await restoreDb()
})

afterEach(() => {
  jest.useRealTimers()
})

function run(
  id: string,
  workflowId: string,
  triggerPayload: unknown = {},
  lineage: object = { rootRunId: id }
) {
  const row = { id, workflowId, status: "running", triggerKind: "trigger.issue.event" }
  return getDb().workflowRuns.put({ ...row, triggerPayload, lineage } as never)
}

function execution(id: string, parentRunId?: string) {
  return getDb().executionRuns.put({ id, ...(parentRunId ? { parentRunId } : {}) } as never)
}

describe("workflowBehind", () => {
  it("knows an agent step's turn by the run id it uses as session", async () => {
    await run("run_1", "wf_1", { chainDepth: 2 })
    expect(await workflowBehind({ sessionId: "run_1" })).toEqual({
      workflowId: "wf_1",
      runId: "run_1",
      chainDepth: 2,
      preview: false,
    })
  })

  it("knows what the run took over from the one that called it", async () => {
    await run("run_1", "wf_1", {}, { rootRunId: "run_0", chainDepth: 4, preview: true })
    expect(await workflowBehind({ sessionId: "run_1" })).toMatchObject({
      chainDepth: 4,
      preview: true,
    })
  })

  it("passes over a run synthesized for a plan or a Squad", async () => {
    await run("run_1", "wf_1")
    await run("run_team", "__team__:t1:abc")
    await execution("execution:workflow:run_1")
    await execution("execution:workflow:run_team", "execution:workflow:run_1")
    await execution("exec_teammate", "execution:workflow:run_team")
    expect(await workflowBehind({ executionRunId: "exec_teammate" })).toMatchObject({
      workflowId: "wf_1",
    })
  })

  it("finds nothing behind a person's own chat", async () => {
    await execution("exec_chat")
    expect(await workflowBehind({ sessionId: "s1", executionRunId: "exec_chat" })).toBeUndefined()
    expect(await workflowBehind({ sessionId: "s1" })).toBeUndefined()
    expect(await workflowBehind({})).toBeUndefined()
  })

  it("ends on a parent chain that runs in a circle", async () => {
    await execution("a", "b")
    await execution("b", "a")
    expect(await workflowBehind({ executionRunId: "a" })).toBeUndefined()
  })
})

describe("steps acting on a subject", () => {
  it("covers the step and a moment after it, for that subject only", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"], now: 10_000 })
    let finish = () => {}
    const step = whileActingOn("plan:p1", "wf_1", () => new Promise<void>((r) => (finish = r)))
    expect([...workflowsActingOn("plan:p1", 10_000)]).toEqual(["wf_1"])
    expect(workflowsActingOn("plan:p1", 9_999).size).toBe(0)
    expect(workflowsActingOn("plan:p2", 10_000).size).toBe(0)

    jest.setSystemTime(60_000)
    expect(workflowsActingOn("plan:p1", 60_000).size).toBe(1)
    finish()
    await step
    expect(workflowsActingOn("plan:p1", 62_000).size).toBe(1)
    expect(workflowsActingOn("plan:p1", 62_001).size).toBe(0)
  })

  it("closes the span of a step that failed", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"], now: 10_000 })
    await expect(
      whileActingOn("plan:p1", "wf_1", async () => {
        throw new Error("no such plan")
      })
    ).rejects.toThrow("no such plan")
    expect(workflowsActingOn("plan:p1", 12_001).size).toBe(0)
  })

  it("keeps two workflows on one subject apart", () => {
    noteActedOn("plan:p1", "wf_1", Date.now())
    noteActedOn("plan:p1", "wf_2", Date.now())
    expect([...workflowsActingOn("plan:p1", Date.now())]).toEqual(["wf_1", "wf_2"])
  })
})

it("reads the workflow back from the actor it writes issues as", () => {
  expect(workflowOfIssueActorId(workflowIssueActorId("wf_1"))).toBe("wf_1")
  expect(workflowOfIssueActorId("c_7")).toBeUndefined()
  expect(workflowOfIssueActorId(undefined)).toBeUndefined()
})

it.each([
  [{ chainDepth: 3 }, 3],
  [{ chainDepth: -1 }, 0],
  [{ chainDepth: "3" }, 0],
  [null, 0],
])("reads the chain depth of %j as %d", (payload, depth) => {
  const triggered = { triggerKind: "trigger.issue.event" as const, triggerPayload: payload }
  expect(chainDepthOfRun(triggered)).toBe(depth)
  // A call hands its caller's depth on, whatever its own start says.
  expect(chainDepthOfRun({ ...triggered, lineage: { rootRunId: "r", chainDepth: 2 } })).toBe(
    Math.max(depth, 2)
  )
  // A person's inputs may use the same name.
  expect(chainDepthOfRun({ ...triggered, triggerKind: "trigger.manual" })).toBe(0)
})
