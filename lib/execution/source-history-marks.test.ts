/** @jest-environment jsdom */
import type { PersonalMarkV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { projectPersonalSessionHistories } from "./personal-visibility"
import { openSourceHistoryReads } from "./source-history-marks"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const mark = (who: string, markedAt = 1): PersonalMarkV1 => ({
  person: { kind: "platform", platform: "lark", adapterId: "a", remoteUserId: who },
  source: "docs",
  markedAt,
})
const message = (id: string, sessionId: string, metadata?: unknown, createdAt = 5) =>
  ({ id, sessionId, role: "user", parts: [], createdAt, metadata }) as never
const run = (id: string, sessionId: string, marks: PersonalMarkV1[] = []) =>
  ({
    id,
    sessionId,
    kind: "chat",
    status: "succeeded",
    updatedAt: 1,
    personalMarks: marks,
  }) as never

/** How many whole histories are read while `work` runs. */
async function historiesRead(work: () => Promise<unknown>) {
  const read: string[] = []
  const table = getDb().messages
  const where = table.where.bind(table) as (index: string) => {
    equals(key: string): { toArray(): Promise<unknown> }
  }
  const spy = jest.spyOn(table, "where").mockImplementation(((index: string) => {
    const clause = where(index)
    if (index !== "sessionId") return clause
    const equals = clause.equals.bind(clause)
    clause.equals = (key: string) => {
      const rows = equals(key)
      const toArray = rows.toArray.bind(rows)
      rows.toArray = () => {
        read.push(key)
        return toArray()
      }
      return rows
    }
    return clause
  }) as never)
  try {
    await work()
  } finally {
    spy.mockRestore()
  }
  return read.sort()
}
const marksOf = async (id: string) => (await openSourceHistoryReads(getDb())).history(id)

describe("what a history says about whose content it carries (P03)", () => {
  it("reduces messages and runs to their marks and the first unmarked message", async () => {
    await getDb().messages.bulkPut([
      message("m1", "s", { personalMarks: [mark("x", 9)] }),
      message("m2", "s", { personalMarks: [mark("x", 3)] }),
      message("m3", "s", { personalMarkVersion: 1 }, 1),
      message("m4", "s", undefined, 7),
      message("m5", "s", undefined, 4),
    ])
    await getDb().executionRuns.put(run("r1", "s", [mark("y")]))
    const marks = await marksOf("s")
    expect(marks.unmarkedSince).toBe(4)
    expect(marks.explicit).toHaveLength(2)
    expect(marks.explicit).toEqual(expect.arrayContaining([mark("x", 3), mark("y")]))
    expect(await marksOf("nobody")).toEqual({ explicit: [] })
  })

  it("reads a history again only after it changed", async () => {
    await getDb().messages.bulkPut([message("a1", "a"), message("b1", "b")])
    const both = async () => {
      await marksOf("a")
      await marksOf("b")
    }
    expect(await historiesRead(both)).toEqual(["a", "b"])
    expect(await historiesRead(both)).toEqual([])

    await getDb().messages.update("a1", { metadata: { personalMarks: [mark("x")] } })
    expect(await historiesRead(both)).toEqual(["a"])
    expect((await marksOf("a")).explicit).toEqual([mark("x")])

    // A deletion takes no revision.
    await getDb().messages.delete("b1")
    expect(await historiesRead(both)).toEqual(["b"])
    expect(await marksOf("b")).toEqual({ explicit: [] })
  })

  it("sees a mark a run took on after its history was read", async () => {
    await getDb().executionRuns.put(run("r1", "s"))
    expect((await marksOf("s")).explicit).toEqual([])
    await getDb().executionRuns.update("r1", { personalMarks: [mark("x")] })
    expect((await marksOf("s")).explicit).toEqual([mark("x")])
  })

  it("reads everything again after more changes than it follows", async () => {
    await getDb().messages.bulkPut([message("a1", "a")])
    await marksOf("a")
    await getDb().messages.bulkPut(
      Array.from({ length: 501 }, (_, index) => message(`other-${index}`, "other"))
    )
    expect(await historiesRead(() => marksOf("a"))).toEqual(["a"])
  })

  it("does not keep what it read before another reader saw a later change", async () => {
    await getDb().messages.put(message("a1", "a"))
    const early = await openSourceHistoryReads(getDb())
    await getDb().messages.put(message("b1", "b"))
    await openSourceHistoryReads(getDb())
    await early.history("a")
    expect(await historiesRead(() => marksOf("a"))).toEqual(["a"])
  })
})

describe("a page of conversations (P03)", () => {
  const session = (id: string, extra: object = {}) =>
    ({ id, title: `title ${id}`, createdAt: 1, updatedAt: 1, ...extra }) as never

  it("reads a parent shared by its branches once, and nothing the next time", async () => {
    const branch = { branchSeed: { kind: "summary", content: "x" }, parentSessionId: "parent" }
    const rows = [session("b1", branch), session("b2", branch), session("b3", branch)]
    await getDb().sessions.bulkPut([session("parent"), ...rows])
    await getDb().messages.put(message("m1", "parent"))
    const page = () => projectPersonalSessionHistories(rows, "owner")
    expect(await historiesRead(page)).toEqual(["b1", "b2", "b3", "parent"])
    expect(await historiesRead(page)).toEqual([])
  })

  it("judges every conversation by its own sources, in order", async () => {
    const branch = { branchSeed: { kind: "summary", content: "x" }, parentSessionId: "foreign" }
    const rows = [session("mine"), session("foreign"), session("child", branch), session("last")]
    await getDb().sessions.bulkPut(rows)
    await getDb().messages.bulkPut([
      message("m1", "mine", { personalMarkVersion: 1 }),
      message("m2", "foreign", { personalMarks: [mark("someone")] }),
    ])
    const owner = await projectPersonalSessionHistories(rows, "owner")
    expect(owner.map((row) => row.id)).toEqual(["mine", "foreign", "child", "last"])
    expect(owner[0]).toBe(rows[0])
    expect(owner[3]).toBe(rows[3])
    for (const row of [owner[1], owner[2]]) {
      expect(row.title).toMatch(/^\[Withheld: personal content of /)
      expect(row.branchSeed).toBeUndefined()
    }
    // A reader without a person sees no title at all, from the same reads.
    const member = await projectPersonalSessionHistories(rows, "member")
    expect(member.every((row) => row.title.startsWith("[Withheld"))).toBe(true)
  })

  it("answers an empty page without a read", async () => {
    expect(await historiesRead(() => projectPersonalSessionHistories([], "owner"))).toEqual([])
  })
})
