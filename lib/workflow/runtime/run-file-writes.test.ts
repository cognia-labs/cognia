import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { RunEventType, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { readRunFileWrites } from "./run-file-writes"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

async function putRun(nodes: Record<string, string>, patch: Partial<WorkflowRunRow> = {}) {
  await getDb().workflowRuns.put({
    id: "run",
    workflowId: "wf",
    status: "succeeded",
    startedAt: 1,
    completedAt: 900,
    workflowSnapshot: { nodes: Object.entries(nodes).map(([id, type]) => ({ id, type })) },
    ...patch,
  } as unknown as WorkflowRunRow)
  await log(1, "run_started")
}

let sequence = 0
async function log(ts: number, type: RunEventType, stepId?: string, payload?: object) {
  sequence += 1
  const id = `event-${sequence}`
  await getDb().workflowRunEvents.put({ id, runId: "run", sequence, ts, type, stepId, payload })
}

describe("readRunFileWrites", () => {
  it("names the paths a file node wrote and leaves other steps open", async () => {
    await putRun({
      start: "trigger.file.watch",
      w: "action.fs.write",
      m: "action.fs.move",
      sh: "action.system.terminal",
    })
    await log(10, "step_started", "start", { stepExecutionId: "e0" })
    await log(11, "step_completed", "start", { stepExecutionId: "e0", output: {} })
    await log(20, "step_started", "w", { stepExecutionId: "e1" })
    await log(30, "step_completed", "w", {
      stepExecutionId: "e1",
      output: { root: "/repo", relPath: "out/a.txt" },
    })
    await log(40, "step_started", "m", { stepExecutionId: "e2" })
    await log(50, "step_completed", "m", {
      stepExecutionId: "e2",
      output: { root: "/repo", fromRelPath: "b", toRelPath: "c" },
    })
    await log(60, "step_started", "sh", { stepExecutionId: "e3" })
    await log(70, "step_completed", "sh", { stepExecutionId: "e3", output: "done" })
    expect(await readRunFileWrites("run")).toEqual([
      { from: 20, to: 30, paths: ["/repo/out/a.txt"] },
      { from: 40, to: 50, paths: ["/repo/b", "/repo/c"] },
      { from: 60, to: 70 },
    ])
  })

  it("reports nothing for steps that write no files, however long they take", async () => {
    await putRun({
      ask: "action.approval.request",
      branch: "flow.branch",
      pinned: "action.agent.turn",
    })
    await log(10, "step_started", "ask")
    await log(800, "step_completed", "ask", { output: true })
    await log(801, "step_started", "branch")
    await log(802, "step_completed", "branch", { output: true })
    await log(803, "step_started", "pinned", { pinned: true })
    await log(804, "step_completed", "pinned", { output: "x" })
    expect(await readRunFileWrites("run")).toEqual([])
  })

  it("is unsure where a step failed, was cut off or is of a kind it does not know", async () => {
    await putRun({ w: "action.fs.write", cut: "action.agent.turn", other: "acme.export" })
    await log(10, "step_started", "w", { stepExecutionId: "e1" })
    await log(20, "step_failed", "w", { stepExecutionId: "e1", message: "disk full" })
    await log(30, "step_started", "other", { stepExecutionId: "e2" })
    await log(45, "step_completed", "other", { stepExecutionId: "e2", output: {} })
    await log(40, "step_started", "cut", { stepExecutionId: "e3" })
    expect(await readRunFileWrites("run")).toEqual([
      { from: 10, to: 20 },
      { from: 30, to: 900 },
    ])
  })

  it("keeps the attempts and iterations of one step apart", async () => {
    await putRun({ w: "action.fs.write" })
    for (const [n, path] of ["a", "b"].entries()) {
      await log(10 * (n + 1), "step_started", "w", { stepExecutionId: `e${n}` })
      await log(10 * (n + 1) + 5, "step_completed", "w", {
        stepExecutionId: `e${n}`,
        output: { root: "/r", relPath: path },
      })
    }
    expect(await readRunFileWrites("run")).toEqual([
      { from: 10, to: 15, paths: ["/r/a"] },
      { from: 20, to: 25, paths: ["/r/b"] },
    ])
  })

  it("does not take a missing record for a run that wrote nothing", async () => {
    expect(await readRunFileWrites("run")).toBeUndefined()
    await putRun({ sh: "action.system.terminal" })
    await getDb().workflowRunEvents.clear()
    expect(await readRunFileWrites("run")).toBeUndefined()
  })

  it("answers a run with countless steps as one span", async () => {
    await putRun({ w: "action.fs.write" })
    for (let n = 1; n <= 1_001; n += 1) {
      await log(10 * n, "step_started", "w", { stepExecutionId: `e${n}` })
      await log(10 * n + 1, "step_completed", "w", {
        stepExecutionId: `e${n}`,
        output: { root: "/r", relPath: String(n) },
      })
    }
    expect(await readRunFileWrites("run")).toEqual([{ from: 10, to: 10_011 }])
  })
})
