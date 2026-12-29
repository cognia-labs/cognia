import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  forgetTargets,
  isTargetGranted,
  listRefusedTargets,
  listVersionTargets,
  recordTarget,
  setTargetGranted,
  targetGrantId,
} from "./target-grants"

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(() => dbFixture.restore())
afterAll(() => dbFixture.dispose())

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
