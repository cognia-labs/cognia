import { runInNewContext } from "node:vm"
import {
  STORAGE_LIMITS,
  checkStorageWrite,
  createStorageRequestLedger,
  isStorageJson,
  parseStorageRequest,
  parseStorageResponse,
  requestIdOf,
  storageEntryBytes,
  storageError,
  storageTotalBytes,
  utf8ByteLength,
  validateStorageKey,
  type StorageResponse,
} from "./storage-protocol"

describe("storage protocol", () => {
  it("counts UTF-8 bytes, not UTF-16 code units", () => {
    expect(utf8ByteLength("abc")).toBe(3)
    expect(utf8ByteLength("待办")).toBe(6)
    expect(utf8ByteLength("😀")).toBe(4)
  })

  it("accepts 1-128 byte keys only", () => {
    expect(validateStorageKey("todos")).toBeNull()
    expect(validateStorageKey("")).toBe("invalid_request")
    expect(validateStorageKey(7)).toBe("invalid_request")
    expect(validateStorageKey("k".repeat(STORAGE_LIMITS.keyBytes))).toBeNull()
    expect(validateStorageKey("k".repeat(STORAGE_LIMITS.keyBytes + 1))).toBe("invalid_request")
    // 43 three-byte characters is 129 bytes.
    expect(validateStorageKey("待".repeat(43))).toBe("invalid_request")
  })

  it("accepts plain JSON and rejects everything else", () => {
    expect(isStorageJson({ a: [1, "x", true, null, { b: 2 }] })).toBe(true)
    expect(isStorageJson(Object.create(null))).toBe(true)
    expect(isStorageJson(undefined)).toBe(false)
    expect(isStorageJson(Number.NaN)).toBe(false)
    expect(isStorageJson(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isStorageJson(() => 1)).toBe(false)
    expect(isStorageJson(new Date())).toBe(false)
    expect(isStorageJson(new Map())).toBe(false)
    class Point {
      x = 1
    }
    expect(isStorageJson(new Point())).toBe(false)
    // An object from another realm (what a MessagePort delivers) is still plain.
    const foreign = runInNewContext("({ a: [1] })")
    expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype)
    expect(isStorageJson(foreign)).toBe(true)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(isStorageJson(cyclic)).toBe(false)
    // A shared (non-cyclic) reference is still JSON.
    const shared = { n: 1 }
    expect(isStorageJson([shared, shared])).toBe(true)
  })

  it("rejects values nested past the depth limit", () => {
    let deep: unknown = 1
    for (let i = 0; i <= STORAGE_LIMITS.maxDepth; i += 1) deep = [deep]
    expect(isStorageJson(deep)).toBe(false)
    let ok: unknown = 1
    for (let i = 0; i < STORAGE_LIMITS.maxDepth; i += 1) ok = [ok]
    expect(isStorageJson(ok)).toBe(true)
  })

  it("prices an entry as key bytes plus encoded value bytes", () => {
    expect(storageEntryBytes("k", "v")).toBe(1 + 3)
    expect(
      storageTotalBytes([
        ["a", 1],
        ["bb", [true]],
      ])
    ).toBe(1 + 1 + 2 + 6)
  })

  it("checks a write against the value and total limits, crediting the old value", () => {
    expect(checkStorageWrite("k", "x", 0, undefined)).toBeNull()
    expect(checkStorageWrite("k", "x".repeat(STORAGE_LIMITS.valueBytes), 0, undefined)).toBe(
      "quota_exceeded"
    )
    // "k" + `"x"` costs 4 bytes: it fits in exactly 4 and not in 3.
    expect(checkStorageWrite("k", "x", STORAGE_LIMITS.totalBytes - 4, undefined)).toBeNull()
    expect(checkStorageWrite("k", "x", STORAGE_LIMITS.totalBytes - 3, undefined)).toBe(
      "quota_exceeded"
    )
    // Replacing a value of the same size fits even when the store is full.
    expect(checkStorageWrite("k", "y", STORAGE_LIMITS.totalBytes, "x")).toBeNull()
    expect(checkStorageWrite("", "x", 0, undefined)).toBe("invalid_request")
    expect(checkStorageWrite("k", Number.NaN as never, 0, undefined)).toBe("invalid_request")
  })

  it("parses exactly the three request shapes", () => {
    expect(
      parseStorageRequest({ requestId: "a1", method: "storage.get", params: { key: "k" } })
    ).toEqual({ requestId: "a1", method: "storage.get", params: { key: "k" } })
    expect(
      parseStorageRequest({
        requestId: "a2",
        method: "storage.set",
        params: { key: "k", value: { done: false } },
      })
    ).toEqual({
      requestId: "a2",
      method: "storage.set",
      params: { key: "k", value: { done: false } },
    })
    expect(
      parseStorageRequest({ requestId: "a3", method: "storage.delete", params: { key: "k" } })
    ).toMatchObject({ method: "storage.delete" })

    const invalid = [
      null,
      [],
      { requestId: "a", method: "storage.clear", params: { key: "k" } },
      { requestId: "a", method: "storage.get", params: { key: "k", extra: 1 } },
      { requestId: "a", method: "storage.set", params: { key: "k" } },
      { requestId: "a", method: "storage.set", params: { key: "k", value: undefined } },
      { requestId: "a", method: "storage.get", params: { key: "" } },
      { requestId: "has space", method: "storage.get", params: { key: "k" } },
      {
        requestId: "x".repeat(STORAGE_LIMITS.requestIdLength + 1),
        method: "storage.get",
        params: { key: "k" },
      },
      // The payload names no install, account or grant; any extra field is refused.
      { requestId: "a", method: "storage.get", params: { key: "k", installId: "i" } },
    ]
    for (const raw of invalid) expect(parseStorageRequest(raw)).toBeNull()
  })

  it("recovers the request ID of an invalid message so it can be answered", () => {
    expect(requestIdOf({ requestId: "r9", method: "nope" })).toBe("r9")
    expect(requestIdOf({ requestId: "bad id" })).toBeNull()
    expect(requestIdOf("x")).toBeNull()
  })

  it("parses responses and refuses unknown error codes", () => {
    expect(parseStorageResponse({ requestId: "a", ok: true, result: null })).toEqual({
      requestId: "a",
      ok: true,
      result: null,
    })
    expect(
      parseStorageResponse({ requestId: "a", ok: true, result: { exists: true, value: [1] } })
    ).toEqual({ requestId: "a", ok: true, result: { exists: true, value: [1] } })
    expect(parseStorageResponse(storageError("a", "quota_exceeded"))).toEqual({
      requestId: "a",
      ok: false,
      error: { code: "quota_exceeded" },
    })
    expect(parseStorageResponse({ requestId: "a", ok: false, error: { code: "boom" } })).toBeNull()
    expect(parseStorageResponse({ requestId: "a", ok: true, result: { exists: "yes" } })).toBeNull()
  })

  it("remembers the most recent answers and evicts the oldest", async () => {
    const ledger = createStorageRequestLedger(2)
    const answer = (id: string): Promise<StorageResponse> =>
      Promise.resolve({ requestId: id, ok: true, result: null })
    ledger.record("a", answer("a"))
    ledger.record("b", answer("b"))
    expect(ledger.lookup("a")).toBeDefined()
    ledger.record("c", answer("c"))
    expect(ledger.lookup("a")).toBeUndefined()
    await expect(ledger.lookup("c")).resolves.toMatchObject({ requestId: "c" })
    ledger.clear()
    expect(ledger.lookup("b")).toBeUndefined()
  })
})
