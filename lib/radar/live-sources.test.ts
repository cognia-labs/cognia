/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import {
  captureText,
  contentRev,
  obligationRev,
  readSuggestionGrounds,
  reportSourcesHold,
  type RadarSourceRef,
} from "./live-sources"

const memory = (over: object = {}) =>
  ({
    id: "m",
    type: "semantic",
    status: "active",
    text: "a",
    tags: [],
    updatedAt: 1,
    ...over,
  }) as never
const capture = (over: object = {}) =>
  ({ id: "c", kind: "page", text: "raw", capturedAt: 1, ...over }) as never
const holds = (ref: Partial<RadarSourceRef>, now = 10) =>
  reportSourcesHold(getDb(), [{ id: "m", source: "memory", at: 1, ...ref }], now)

beforeEach(async () => {
  const db = getDb()
  await Promise.all(
    [db.memories, db.capturedItems, db.syncTombstones, db.conversationOverrides].map((t) =>
      t.clear()
    )
  )
})

it("tells one content from another without giving it away", () => {
  expect(contentRev("secret plan")).toBe(contentRev("secret plan"))
  expect(contentRev("secret plan")).not.toBe(contentRev("secret plans"))
  expect(contentRev("secret plan")).toMatch(/^[0-9a-f]{16}$/)
})

it("reads of a capture what was made of it before what was saved", () => {
  expect(captureText({ text: "raw", enrichment: { markdown: "# made" } })).toBe("# made")
  expect(captureText({ sourceUrl: "https://a.test" })).toBe("https://a.test")
})

describe("a source of a report", () => {
  it("holds while it says what it said", async () => {
    await getDb().memories.put(memory({ updatedAt: 5 }))
    expect(await holds({ rev: contentRev("a") })).toBe(true)
    expect(await holds({ rev: contentRev("b") })).toBe(false)
    // A report from before revisions goes by the time.
    expect(await holds({ at: 5 })).toBe(true)
    expect(await holds({ at: 1 })).toBe(false)
  })

  it.each([
    ["deleted", undefined],
    ["archived", { status: "archived" }],
    ["expired", { expiresAt: 5 }],
    ["quarantined", { trustState: "quarantined" }],
  ])("does not hold once it is %s", async (_, over) => {
    if (over) await getDb().memories.put(memory(over))
    expect(await holds({ rev: contentRev("a") })).toBe(false)
  })

  it("does not hold once another device deleted it", async () => {
    await getDb().memories.put(memory())
    await getDb().syncTombstones.put({ table: "memories", id: "m", deletedAt: 5 })
    expect(await holds({ rev: contentRev("a") })).toBe(false)
  })

  it("holds as a capture until it is deleted or read anew", async () => {
    await getDb().capturedItems.put(capture())
    const ref = { id: "c", source: "capture" as const, rev: contentRev("raw") }
    expect(await holds(ref)).toBe(true)
    await getDb().capturedItems.put(capture({ enrichment: { markdown: "# made" } }))
    expect(await holds(ref)).toBe(false)
    expect(await holds({ ...ref, id: "gone" })).toBe(false)
  })

  it("is not looked for here when it is owed or in another service", async () => {
    expect(await holds({ id: "draft:x", source: "obligation" })).toBe(true)
    expect(await holds({ id: "ext:gmail:email:1", source: "external" })).toBe(true)
  })
})

describe("the state of something owed", () => {
  const task = (over: object) =>
    obligationRev({ kind: "task", row: { successCount: 3, lastError: "", ...over } as never })
  const goal = (over: object) =>
    obligationRev({ kind: "goal", row: { status: "paused", turnsUsed: 2, ...over } as never })

  it("stays the same while a task fails the same way, and changes when it worked in between", () => {
    const failed = task({ lastError: "timeout after 1200 ms at 09:30" })
    expect(task({ lastError: "timeout after 900 ms at 10:30" })).toBe(failed)
    expect(task({ lastError: "no disk" })).not.toBe(failed)
    expect(task({ lastError: "timeout after 1 ms at 09:30", successCount: 4 })).not.toBe(failed)
    expect(task({ lastTerminalReason: "needs-approval" })).toBe("approval:3")
  })

  it("changes when a goal went on, and when it waits for a verdict instead", () => {
    expect(new Set([goal({}), goal({ turnsUsed: 3 }), goal({ awaitingAcceptance: {} })]).size).toBe(
      3
    )
  })
})

describe("what a suggestion rests on", () => {
  const sla = { id: "sla:lark:c", source: "obligation" as const, at: 5 }

  it("is open, changed or settled with what the person owes", async () => {
    const owe = (nextResponseDueAt?: number) =>
      getDb().conversationOverrides.put({ id: "lark:c", nextResponseDueAt } as never)
    await owe(5)
    expect(await readSuggestionGrounds([sla], 10)).toBe("open")
    await owe(6)
    expect(await readSuggestionGrounds([sla], 10)).toBe("changed")
    await owe(undefined)
    expect(await readSuggestionGrounds([sla], 10)).toBe("settled")
    await getDb().memories.put(memory())
    const and = [sla, { id: "m", source: "memory" as const, at: 1 }]
    expect(await readSuggestionGrounds(and, 10)).toBe("changed")
  })

  it("is unchecked when it is elsewhere or cannot be read, and that never hides a change", async () => {
    const mail = { id: "ext:gmail:email:1", source: "external" as const, at: 1 }
    expect(await readSuggestionGrounds([mail])).toBe("unchecked")
    expect(await readSuggestionGrounds([mail, { id: "m", source: "memory", at: 1 }])).toBe(
      "changed"
    )
    const get = jest.spyOn(getDb().memories, "get").mockRejectedValue(new Error("x") as never)
    expect(await readSuggestionGrounds([{ id: "m", source: "memory", at: 1 }])).toBe("unchecked")
    get.mockRestore()
  })
})
