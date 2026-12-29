import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  forgetTargets,
  isTargetGranted,
  listRefusedTargets,
  listWorkflowTargets,
  recordTarget,
  setTargetGranted,
  targetGrantId,
} from "./target-grants"

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowVersions.bulkPut(
    ["v1", "v2", "v3"].map((id, i) => ({ id, workflowId: "wf", sequence: i + 1 })) as never
  )
})
afterAll(() => dbFixture.dispose())

const listVersionTargets = async (versionId: string) => {
  const rows = [...(await listWorkflowTargets("wf")), ...(await listWorkflowTargets("other"))]
  return rows.filter((row) => row.versionId === versionId)
}
const target = { id: "phone", label: "Pixel 8" }
const key = { versionId: "v1", pluginId: "p", targetId: "phone" }
const ask = (over: Partial<Parameters<typeof recordTarget>[0]> = {}) =>
  recordTarget({ workflowId: "wf", versionId: "v1", pluginId: "p", target, ...over })

it("remembers what was asked for without allowing it", async () => {
  await ask()
  expect(await isTargetGranted(key)).toBe(false)
  expect(await listVersionTargets("v1")).toEqual([
    expect.objectContaining({ workflowId: "wf", targetId: "phone", label: "Pixel 8" }),
  ])
  expect(await listRefusedTargets()).toEqual([])
})

it("allows exactly one target of one plugin in one version", async () => {
  await ask()
  await setTargetGranted(targetGrantId(key), true)
  expect(await isTargetGranted(key)).toBe(true)
  for (const other of [{ versionId: "v2" }, { pluginId: "q" }, { targetId: "tablet" }])
    expect(await isTargetGranted({ ...key, ...other })).toBe(false)
})

it("keeps the answer when the target is asked for again, with what it is called now", async () => {
  await ask({ target: { ...target, action: "Install" } })
  await setTargetGranted(targetGrantId(key), true)
  await ask({ target: { id: "phone", label: "Pixel 8 Pro" } })
  expect(await isTargetGranted(key)).toBe(true)
  const [row] = await listVersionTargets("v1")
  expect(row).toMatchObject({ label: "Pixel 8 Pro" })
  expect(row).not.toHaveProperty("action")
})

it("lists a refusal until a person answers it, either way", async () => {
  await ask({ refusedRunId: "r1" })
  await ask({ target: { id: "tablet", label: "Tablet" }, refusedRunId: "r2" })
  await ask()
  expect((await listRefusedTargets()).map((row) => row.refusedRunId).sort()).toEqual(["r1", "r2"])
  await setTargetGranted(targetGrantId(key), false)
  await setTargetGranted(targetGrantId({ ...key, targetId: "tablet" }), true)
  expect(await listRefusedTargets()).toEqual([])
  expect(await isTargetGranted(key)).toBe(false)
})

it("takes an answer back, and does nothing for a target it does not know", async () => {
  await ask()
  await setTargetGranted(targetGrantId(key), true)
  await setTargetGranted(targetGrantId(key), false)
  expect(await isTargetGranted(key)).toBe(false)
  await setTargetGranted("unknown", true)
  expect(await listVersionTargets("v1")).toHaveLength(1)
})

it("forgets the targets of a version, or of a whole workflow", async () => {
  await ask()
  await ask({ versionId: "v2" })
  await ask({ workflowId: "other", versionId: "v3" })
  await forgetTargets({ versionId: "v1" })
  expect(await listVersionTargets("v1")).toEqual([])
  expect(await listVersionTargets("v2")).toHaveLength(1)
  await forgetTargets({ workflowId: "wf" })
  expect(await listVersionTargets("v2")).toEqual([])
  expect(await listVersionTargets("v3")).toHaveLength(1)
})

it("finds what every version may use, by its number", async () => {
  await ask()
  await ask({ versionId: "v2" })
  await setTargetGranted(targetGrantId(key), true)
  const rows = await listWorkflowTargets("wf")
  expect(rows.map((row) => [row.versionSequence, row.allowedAt !== undefined]).sort()).toEqual([
    [1, true],
    [2, false],
  ])
})

it("says which refusals are of the version in production", async () => {
  await getDb().workflows.put({ id: "wf", name: "Nightly" } as never)
  const deployment = { id: "d", workflowId: "wf", environment: "production", versionId: "v2" }
  const deploy = (status: string) =>
    getDb().workflowDeployments.put({
      ...deployment,
      accountId: getActiveAccountId(),
      status,
    } as never)
  await deploy("active")
  await ask({ refusedRunId: "r1" })
  await ask({ versionId: "v2", refusedRunId: "r2" })
  const current = async () =>
    Object.fromEntries((await listRefusedTargets()).map((row) => [row.versionId, row]))
  expect(await current()).toMatchObject({
    v1: { workflowName: "Nightly", versionSequence: 1, inProduction: false },
    v2: { versionSequence: 2, inProduction: true },
  })
  await deploy("disabled")
  expect((await current()).v2).toMatchObject({ inProduction: false })
})

it("leaves nothing for a version that was deleted while its run was stopping", async () => {
  await ask({ versionId: "deleted", refusedRunId: "r1" })
  expect(await getDb().workflowTargetGrants.count()).toBe(0)
})
