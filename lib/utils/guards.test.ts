import { asRecord, isPlainObject, isRecord } from "./guards"

describe("lib/utils/guards", () => {
  it("distinguishes non-array objects with isRecord and asRecord", () => {
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(Object.create(null))).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
    expect(isRecord([1, 2])).toBe(false)
    expect(isRecord("str")).toBe(false)
    expect(asRecord({ ok: true })).toEqual({ ok: true })
    expect(asRecord([])).toBeUndefined()
  })

  it("distinguishes plain objects from class instances", () => {
    expect(isPlainObject({ a: 1 })).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject(new Date())).toBe(false)
    expect(isPlainObject(new Map())).toBe(false)
    expect(isPlainObject([])).toBe(false)
  })
})
