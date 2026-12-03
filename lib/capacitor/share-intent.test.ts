/** @jest-environment jsdom */
import { isShareFinished, markShareFinished, parseShareId } from "./share-intent"

const KEY = "cognia.share-intent.finished"
const ID = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"

beforeEach(() => localStorage.clear())

describe("share intent ledger", () => {
  it("accepts only shell-minted share ids", () => {
    expect(parseShareId(ID)).toBe(ID)
    expect(parseShareId(null)).toBeUndefined()
    expect(parseShareId("")).toBeUndefined()
    expect(parseShareId("short")).toBeUndefined()
    expect(parseShareId("../../etc/passwd")).toBeUndefined()
    expect(parseShareId("a".repeat(65))).toBeUndefined()
  })

  it("remembers a finished share across reloads and nothing else", () => {
    expect(isShareFinished(ID)).toBe(false)
    markShareFinished(ID)
    expect(isShareFinished(ID)).toBe(true)
    expect(isShareFinished("9a8b7c6d-0000-4000-8000-000000000000")).toBe(false)
    expect(isShareFinished(undefined)).toBe(false)
  })

  it("forgets entries older than a week and keeps the newest fifty", () => {
    const now = 1_000_000_000_000
    markShareFinished("old-share-0001", now - 8 * 24 * 60 * 60 * 1000)
    expect(isShareFinished("old-share-0001", now)).toBe(false)
    for (let i = 0; i < 60; i += 1)
      markShareFinished(`share-entry-${String(i).padStart(4, "0")}`, now + i)
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "[]") as Array<{ id: string }>
    expect(stored).toHaveLength(50)
    expect(isShareFinished("share-entry-0000", now + 60)).toBe(false)
    expect(isShareFinished("share-entry-0059", now + 60)).toBe(true)
  })

  it("treats a corrupt store as nothing finished", () => {
    localStorage.setItem(KEY, "{not json")
    expect(isShareFinished(ID)).toBe(false)
    markShareFinished(ID)
    expect(isShareFinished(ID)).toBe(true)
  })
})
