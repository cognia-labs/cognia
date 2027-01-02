import "fake-indexeddb/auto"

import { createRunLogger } from "./event-log"
import { readSeedHistory, SeedHistoryIncompleteError } from "./seed-history"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRunEvents.clear()
})
afterAll(dbFixture.dispose)

const n = (id: string, type: WorkflowNode["type"] = "flow.set", params = {}): WorkflowNode => ({
  id,
  type,
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: `Step ${id}`, params },
})

/** a and b both feed `end`; a alone feeds `mid`. */
const workflow = (end = n("end")): VisualWorkflow => ({
  id: "wf_seed",
  schemaVersion: 2,
  name: "seed",
  createdAt: 0,
  updatedAt: 0,
  nodes: [n("a"), n("b"), n("mid"), end],
  edges: [
    { id: "1", source: "a", target: "mid" },
    { id: "2", source: "mid", target: "end" },
    { id: "3", source: "b", target: "end" },
  ],
  settings: DEFAULT_WORKFLOW_SETTINGS,
})

const from = (startStepId: string, wf = workflow(), runId?: string) =>
  readSeedHistory({ workflow: wf, startStepId, seedRunId: "seed", runId }).then(
    (history) => history.seedOutputs
  )

it("returns what the earlier run recorded", async () => {
  const log = createRunLogger("seed")
  await log.stepCompleted("a", 1)
  await log.stepCompleted("b", null)
  await log.stepCompleted("mid", 2)
  expect(await from("end")).toEqual({ a: 1, b: null, mid: 2 })
})

it("names every step whose result the part being run needs and nobody has", async () => {
  const error = await from("mid").catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(SeedHistoryIncompleteError)
  expect((error as SeedHistoryIncompleteError).missingSteps).toEqual(["Step a", "Step b"])
})

it("needs nothing to start at the first step of the workflow", async () => {
  const alone = { ...workflow(), edges: [] }
  await expect(from("a", alone)).resolves.toEqual({})
})

it("accepts a step the earlier run skipped", async () => {
  const log = createRunLogger("seed")
  await log.stepCompleted("a", 1)
  await log.stepSkipped("b", "branch not taken")
  expect(await from("mid")).toEqual({ a: 1 })
})

it("asks a join that takes any branch for one of them only", async () => {
  await createRunLogger("seed").stepCompleted("mid", 2)
  await expect(from("end")).rejects.toThrow(/Step b/)
  await expect(
    from("end", workflow(n("end", "flow.join", { joinPolicy: "any" })))
  ).resolves.toEqual({ mid: 2 })
})

it("reads results the earlier run had itself reused, so a retry can be retried", async () => {
  const log = createRunLogger("seed")
  await log.stepReused("a", { output: "from the first run" })
  await log.stepReused("b", { output: "b", decision: "true" })
  expect(await from("mid")).toEqual({ a: "from the first run", b: "b" })
})

it("still starts when the earlier log is gone but this run recorded what it reused", async () => {
  const own = createRunLogger("own")
  await own.stepReused("a", { output: 1 })
  await own.stepReused("b", { output: 2 })
  expect(await from("mid", workflow(), "own")).toEqual({ a: 1, b: 2 })
})

it("says how each result led on, also for a step that finished after it was left out", async () => {
  const log = createRunLogger("seed")
  await log.stepCompleted("a", { failed: true }, undefined, { route: "error" })
  await log.stepSkipped("b", "another branch won the race")
  await log.stepCompleted("b", "late")
  const { seedOutputs, seedRouting } = await readSeedHistory({
    workflow: workflow(),
    startStepId: "mid",
    seedRunId: "seed",
  })
  expect(seedOutputs).toEqual({ a: { failed: true }, b: "late" })
  expect(seedRouting).toEqual({ a: { route: "error" }, b: { route: "halt" } })
})
