import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { readSourceContent } from "./source-content"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const read = (source: string, id: string) =>
  readSourceContent({ id, source, at: 1 } as Parameters<typeof readSourceContent>[0])

it("reads a memory as it says now, and not one that was archived", async () => {
  const memory = { type: "semantic", tags: [], updatedAt: 1, createdAt: 1 }
  await getDb().memories.bulkPut([
    { ...memory, id: "m", status: "active", text: "a".repeat(5_000) },
    { ...memory, id: "old", status: "archived", text: "Gone" },
  ] as never)
  expect(await read("memory", "m")).toEqual({ state: "found", text: "a".repeat(1_200) })
  expect(await read("memory", "old")).toEqual({ state: "gone" })
  expect(await read("memory", "never")).toEqual({ state: "gone" })
})

it("reads an obligation while it is open, with what kind it is", async () => {
  await getDb().chatGoals.put({
    id: "g",
    rawObjective: "Ship the report",
    status: "paused",
    updatedAt: 1,
  } as never)
  expect(await read("obligation", "goal:g")).toEqual({
    state: "found",
    obligation: "goal",
    text: "Ship the report",
  })
  await getDb().chatGoals.update("g", { status: "completed" })
  expect(await read("obligation", "goal:g")).toEqual({ state: "gone" })
})

it("reads a capture, and has nothing of a message kept elsewhere", async () => {
  await getDb().capturedItems.put({
    id: "c",
    sourceUrl: "https://example.test/page",
    createdAt: 1,
  } as never)
  expect(await read("capture", "c")).toEqual({
    state: "found",
    text: "https://example.test/page",
  })
  expect(await read("capture", "x")).toEqual({ state: "gone" })
  expect(await read("external", "mail:1")).toEqual({ state: "gone" })
})

it("tells what it could not read from what is gone", async () => {
  const get = jest.spyOn(getDb().memories, "get").mockRejectedValueOnce(new Error("closed"))
  expect(await read("memory", "m")).toEqual({ state: "unreadable" })
  get.mockRestore()
})
