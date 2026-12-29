import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createMemory, invalidateMemory, listMemories, updateMemory } from "@/lib/db/memories"
import { listClearTargets } from "./clear-targets"
import { manageMemory } from "./manage"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  for (const [id, scope] of [
    ["kept", "global"],
    ["forgotten", "global"],
    ["local", "workspace"],
  ] as const) {
    await createMemory({
      id,
      scope,
      ...(scope === "workspace" ? { projectId: "p1" } : {}),
      type: "semantic",
      text: `${id}: first wording`,
      importance: 5,
      provenance: "user",
    })
    await updateMemory(id, { text: `${id}: second wording`, bumpVersion: true })
  }
  await invalidateMemory("forgotten")
})
afterAll(fixture.dispose)

const stored = async () =>
  (await listMemories({ includeRevisions: true })).map((row) => row.text).sort()

it("clearing forgotten memories leaves the history of current ones alone", async () => {
  await expect(manageMemory({ kind: "clear", query: { status: "invalidated" } })).resolves.toEqual({
    ok: true,
    clearedCount: 1,
  })
  expect(await stored()).toEqual([
    "kept: first wording",
    "kept: second wording",
    "local: first wording",
    "local: second wording",
  ])
  // Nothing is forgotten any more, so nothing more goes.
  await expect(manageMemory({ kind: "clear", query: { status: "invalidated" } })).resolves.toEqual({
    ok: true,
    clearedCount: 0,
  })
  expect(await stored()).toHaveLength(4)
})

it("clears the history of current memories only when asked, and reports how much", async () => {
  expect(await listClearTargets({ kind: "clear-history" })).toHaveLength(2)
  await expect(
    manageMemory({ kind: "clear-history", query: { scope: "global" } })
  ).resolves.toEqual({ ok: true, clearedCount: 1 })
  expect(await stored()).toEqual([
    // A forgotten memory keeps its history until it is cleared itself.
    "forgotten: first wording",
    "forgotten: second wording",
    "kept: second wording",
    "local: first wording",
    "local: second wording",
  ])
})
