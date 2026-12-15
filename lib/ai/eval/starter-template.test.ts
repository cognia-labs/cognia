import { isFormalHoldout } from "@cognia/eval-core"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listCases, updateCase, deleteCase } from "@/lib/db/eval-datasets"
import { ensureEvalStarterDataset, EVAL_STARTER_DATASET_ID } from "./starter-template"

describe("evaluation starter template", () => {
  const dbFixture = createDbTestFixture()

  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await getDb().evalDatasets.clear()
    await getDb().evalCases.clear()
  }, 30_000)

  afterAll(dbFixture.dispose)

  it("keeps user edits and deletions when reopening the self-test", async () => {
    const labels = { name: "Smoke", description: "Template" }
    const { id } = await ensureEvalStarterDataset(labels)
    const [first, second] = await listCases(id)
    await updateCase(first.id, { input: "Edited" })
    await deleteCase(second.id)
    await ensureEvalStarterDataset(labels)
    const rows = await listCases(id)
    expect(rows.find((row) => row.id === first.id)?.input).toBe("Edited")
    expect(rows.some((row) => row.id === second.id)).toBe(false)
  })

  it("creates thirty reproducible self-test cases once and remains idempotent", async () => {
    const first = await ensureEvalStarterDataset({ name: "Starter", description: "Template" })
    const second = await ensureEvalStarterDataset({ name: "Changed", description: "Changed" })
    const cases = await listCases(EVAL_STARTER_DATASET_ID)

    expect(first.id).toBe(EVAL_STARTER_DATASET_ID)
    expect(second.id).toBe(first.id)
    expect(cases).toHaveLength(30)
    expect(cases.filter(isFormalHoldout)).toEqual([])
    expect(cases.every((item) => item.split === "test")).toBe(true)
    expect(cases.every((item) => item.reference?.grading)).toBe(true)
    expect(cases[0]).toMatchObject({ source: "synthetic", metadata: { templateVersion: 1 } })
  })
})
