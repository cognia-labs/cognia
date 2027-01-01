import type { UIMessage } from "ai"

import {
  clearAllHistoryPreviews,
  clearHistoryPreview,
  getHistoryPreview,
  setHistoryPreview,
  subscribeHistoryPreview,
  visibleTail,
  waitForFullHistory,
  whenFullHistory,
  type HistoryPreview,
} from "./history-preview"

const preview = (total = 100): HistoryPreview => ({
  messages: [{ id: "m1", role: "user", parts: [] } as UIMessage],
  total,
})

describe("history preview", () => {
  afterEach(() => clearAllHistoryPreviews())

  it("stores, reports and clears a preview per session", () => {
    const listener = jest.fn()
    subscribeHistoryPreview("s1", listener)
    setHistoryPreview("s1", preview())
    expect(getHistoryPreview("s1")?.total).toBe(100)
    expect(getHistoryPreview("s2")).toBeNull()
    expect(getHistoryPreview(null)).toBeNull()
    clearHistoryPreview("s1")
    expect(getHistoryPreview("s1")).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("lets a write proceed at once when no preview is showing", async () => {
    await expect(waitForFullHistory("s1")).resolves.toBe("published")
    await expect(waitForFullHistory(null)).resolves.toBe("published")
  })

  it("holds a write until the full history replaces the preview", async () => {
    setHistoryPreview("s1", preview())
    let released = false
    const wait = waitForFullHistory("s1").then(() => {
      released = true
    })
    await Promise.resolve()
    expect(released).toBe(false)
    clearHistoryPreview("s1")
    await wait
    expect(released).toBe(true)
  })

  it("cancels every waiter when all previews are dropped", async () => {
    setHistoryPreview("s1", preview())
    setHistoryPreview("s2", preview())
    const waits = Promise.all([waitForFullHistory("s1"), waitForFullHistory("s2")])
    const action = jest.fn()
    const queued = whenFullHistory("s1", action)
    clearAllHistoryPreviews()
    await expect(waits).resolves.toEqual(["cancelled", "cancelled"])
    await queued
    expect(action).not.toHaveBeenCalled()
  })

  it("runs an action in the same call when no preview is up, otherwise after it", async () => {
    const now = jest.fn(() => "done")
    expect(whenFullHistory("s1", now)).toBe("done")
    expect(now).toHaveBeenCalledTimes(1)

    setHistoryPreview("s1", preview())
    const later = jest.fn(() => "later")
    const result = whenFullHistory("s1", later)
    expect(later).not.toHaveBeenCalled()
    clearHistoryPreview("s1")
    await expect(result).resolves.toBe("later")
  })
})

describe("visibleTail", () => {
  const row = (id: string, createdAt: number, metadata: Record<string, unknown> = {}): UIMessage =>
    ({ id, role: "user", parts: [], metadata: { ...metadata, createdAt } }) as UIMessage
  const reader = (...rows: UIMessage[]) =>
    jest.fn(async (ids: string[]) => rows.filter((candidate) => ids.includes(candidate.id)))

  it("hands an unforked tail back untouched, without another read", async () => {
    const tail = [row("m1", 1), row("m2", 2)]
    const read = reader()
    expect(await visibleTail(tail, {}, read)).toBe(tail)
    expect(read).not.toHaveBeenCalled()
  })

  it("follows a nested edit up to the version that hides it", async () => {
    const outer0 = row("u1", 1, { branchGroupId: "outer", branchIndex: 0 })
    const outer1 = row("u1b", 2, { branchGroupId: "outer", branchIndex: 1 })
    const inner = row("u2", 3, { branchGroupId: "inner", branchIndex: 0, branchOwnerId: "u1" })
    const tail = [row("a2", 9, { branchOwnerId: "u2" }), row("a9", 10, { branchOwnerId: "u1b" })]
    const shown = async (outer: string) =>
      (await visibleTail(tail, { outer, inner: "u2" }, reader(outer0, outer1, inner)))?.map(
        (message) => message.id
      )
    expect(await shown("u1")).toEqual(["a2"])
    expect(await shown("u1b")).toEqual(["a9"])
  })

  it("decides by the newest version when the tail holds one", async () => {
    const tail = [
      row("u1b", 8, { branchGroupId: "g", branchIndex: 1 }),
      row("a1b", 9, { branchOwnerId: "u1b" }),
    ]
    expect(await visibleTail(tail, {}, reader())).toEqual(tail)
  })
})
