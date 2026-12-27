import { shareUnchanged } from "./share-unchanged"

const copy = <T>(value: T): T => structuredClone(value)

describe("shareUnchanged", () => {
  it("returns the previous value when a fresh copy holds the same content", () => {
    const previous = { a: { b: [1, { c: null }] }, d: "x" }
    expect(shareUnchanged(previous, copy(previous))).toBe(previous)
  })

  it("keeps every unchanged part when a sibling changes, and mutates neither input", () => {
    const previous = { openai: { models: [{ id: "m" }], key: "old" }, groq: { key: "g" } }
    const next = copy(previous)
    next.openai.key = "new"
    const snapshot = copy(next)

    const shared = shareUnchanged(previous, next)

    expect(shared).toEqual(snapshot)
    expect(next).toEqual(snapshot)
    expect(shared).not.toBe(previous)
    expect(shared.openai).not.toBe(previous.openai)
    expect(shared.openai.models).toBe(previous.openai.models)
    expect(shared.groq).toBe(previous.groq)
  })

  it("matches rows by id, so adding or removing one keeps the others", () => {
    const previous = [
      { id: "a", n: 1 },
      { id: "b", n: 2 },
      { id: "c", n: 3 },
    ]
    const removed = shareUnchanged(previous, copy(previous).slice(1))
    expect(removed).toEqual(previous.slice(1))
    expect(removed[0]).toBe(previous[1])
    expect(removed[1]).toBe(previous[2])

    const added = shareUnchanged(previous, [{ id: "z", n: 0 }, ...copy(previous)])
    expect(added.slice(1).every((row, index) => row === previous[index])).toBe(true)
  })

  it("tells a missing key from an undefined one, and an array from an object", () => {
    const withUndefined = { a: 1, b: undefined }
    expect(shareUnchanged({ a: 1, c: undefined } as object, withUndefined)).toBe(withUndefined)
    expect(shareUnchanged({ a: 1 } as object, withUndefined)).toBe(withUndefined)
    expect(shareUnchanged({ 0: "x" }, ["x"])).toEqual(["x"])
    expect(shareUnchanged(null, withUndefined)).toBe(withUndefined)
  })

  it("does not reuse a reordered or shortened list as if it were the same", () => {
    const previous = [{ id: "a" }, { id: "b" }]
    const swapped = shareUnchanged(previous, [{ id: "b" }, { id: "a" }])
    expect(swapped).toEqual([{ id: "b" }, { id: "a" }])
    expect(shareUnchanged([1, 2, 3], [1, 2])).toEqual([1, 2])
  })
})
