import {
  canInjectKey,
  cmp,
  cmpKeys,
  compareEncodedKeys,
  decodeIdbKey,
  encodeIdbKey,
  extractKey,
  injectKey,
  normalizeQueryRange,
  SqliteIDBKeyRange,
  validateKeyPath,
  valueToKey,
  type IdbValidKey,
} from "./key-codec"

describe("sqlite-indexeddb key-codec", () => {
  it("validates, normalizes, and rejects invalid W3C IndexedDB keys", () => {
    expect(valueToKey(-0)).toBe(0)
    expect(Object.is(valueToKey(-0), 0)).toBe(true)
    expect(() => valueToKey(Number.NaN)).toThrow()
    expect(() => valueToKey(new Date(Number.NaN))).toThrow()
    expect(() => valueToKey(undefined)).toThrow()
    expect(() => valueToKey(null)).toThrow()
    expect(() => valueToKey(true)).toThrow()
    expect(() => valueToKey({})).toThrow()

    // Cyclic array
    const cyclic: unknown[] = [1]
    cyclic.push(cyclic)
    expect(() => valueToKey(cyclic)).toThrow()

    // Sparse array
    const sparse = new Array(2)
    sparse[0] = 1
    expect(() => valueToKey(sparse)).toThrow()

    // TypedArray slice uses byteOffset and byteLength, not the whole backing buffer
    const backing = new Uint8Array([10, 20, 30, 40, 50]).buffer
    const slice = new Uint8Array(backing, 1, 3)
    const normalized = valueToKey(slice) as ArrayBuffer
    expect(Array.from(new Uint8Array(normalized))).toEqual([20, 30, 40])

    // DataView slice
    const dv = new DataView(backing, 2, 2)
    expect(Array.from(new Uint8Array(valueToKey(dv) as ArrayBuffer))).toEqual([30, 40])
  })

  it("preserves W3C total ordering and lossless round-trip across all types and depths 1..8", () => {
    const keys: IdbValidKey[] = [
      // Numbers
      Number.NEGATIVE_INFINITY,
      -Number.MAX_VALUE,
      -1e12,
      -1.5,
      -1,
      -Number.MIN_VALUE,
      0,
      Number.MIN_VALUE,
      0.5,
      1,
      42,
      1e12,
      Number.MAX_VALUE,
      Number.POSITIVE_INFINITY,
      // Dates
      new Date(-86400000 * 365),
      new Date(-1),
      new Date(0),
      new Date(1),
      new Date(1700000000000),
      // Strings (UTF-16 bucket boundaries: 0x00, 0x7E, 0x7F, 0x80, 0x17F, 0x407E, 0x407F, surrogates, 0xE000, 0xFFFF)
      "",
      "\0",
      "\0\0",
      "a",
      "a\0",
      "aa",
      "ab",
      "b",
      "\u007e",
      "\u007f",
      "\u0080",
      "\u017f",
      "\u027f",
      "\u407d",
      "\u407e",
      "\u407f",
      "\u4080",
      "\uD800",
      "\uD83D\uDE00",
      "\uDFFF",
      "\uE000",
      "\uFFFD",
      "\uFFFF",
      // Binary
      new Uint8Array([]).buffer,
      new Uint8Array([0]).buffer,
      new Uint8Array([0, 0]).buffer,
      new Uint8Array([0, 1]).buffer,
      new Uint8Array([1]).buffer,
      new Uint8Array([0x7e]).buffer,
      new Uint8Array([0x7f]).buffer,
      new Uint8Array([0x80]).buffer,
      new Uint8Array([0x80, 0]).buffer,
      new Uint8Array([0xff]).buffer,
      new Uint8Array([0xff, 0xff]).buffer,
      // Arrays including deep nesting (depth 1..8) and the depth-3 counterexample
      [],
      [Number.NEGATIVE_INFINITY],
      [0],
      [0, Number.NEGATIVE_INFINITY],
      [0, 0],
      [0, ""],
      [0, "a"],
      [1],
      [""],
      ["a"],
      [new Uint8Array([]).buffer],
      [[]],
      [[], 0],
      [[0]],
      [[0], 0],
      [[[1], 0]],
      [[[1, 0]]],
      [[[]]],
      [[[[]]]],
      [[[[0]]]],
      [[[[1]]]],
      [[[[[0]]]]],
      [[[[[[0]]]]]],
      [[[[[[[0]]]]]]],
      [[[[[[[[0]]]]]]]],
      [[[[[[[[0]]], 0]]]]],
      [[[[[[[[0, 0]]]]]]]],
    ]

    const encoded = keys.map((k) => encodeIdbKey(k))

    // Lossless round-trip
    for (let i = 0; i < keys.length; i += 1) {
      const decoded = decodeIdbKey(encoded[i])
      expect(cmpKeys(decoded, keys[i])).toBe(0)
    }

    // Strict pairwise order isomorphism against W3C cmpKeys
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = 0; j < keys.length; j += 1) {
        const expected = cmpKeys(keys[i], keys[j])
        const actual = compareEncodedKeys(encoded[i], encoded[j])
        if (actual !== expected) {
          throw new Error(`Order mismatch at (${i}, ${j}): expected ${expected}, got ${actual}`)
        }
      }
    }

    // Explicitly assert the depth-3 counterexample: [[[1], 0]] < [[[1, 0]]]
    expect(compareEncodedKeys(encodeIdbKey([[[1], 0]]), encodeIdbKey([[[1, 0]]]))).toBe(-1)
    expect(cmp([[[1], 0]], [[[1, 0]]])).toBe(-1)
  })

  it("extracts simple, dotted, compound, and multiEntry keys with W3C equality dedup", () => {
    expect(extractKey("id", { id: "abc" })).toEqual({ found: true, key: "abc" })
    expect(extractKey("scope.runId", { scope: { runId: "r1" } })).toEqual({
      found: true,
      key: "r1",
    })
    expect(
      extractKey(["scope.traceId", "origin"], { scope: { traceId: "t1" }, origin: "live" })
    ).toEqual({
      found: true,
      key: ["t1", "live"],
    })
    expect(extractKey("missing", { id: 1 })).toEqual({ found: false })

    // multiEntry deduplicates by W3C key equality (-0 === +0, identical Date timestamps, identical ArrayBuffers)
    const ab1 = new Uint8Array([1, 2]).buffer
    const ab2 = new Uint8Array([1, 2]).buffer
    const multi = extractKey(
      "tags",
      { tags: [-0, +0, new Date(100), new Date(100), ab1, ab2, undefined, null, "x", "x"] },
      true
    )
    expect(multi.found).toBe(true)
    expect(multi.multiKeys).toHaveLength(4)
  })

  it("validates keyPaths and injects generated keys into nested paths", () => {
    expect(validateKeyPath("id")).toBe("id")
    expect(validateKeyPath("a.b.c")).toBe("a.b.c")
    expect(validateKeyPath(["a.b", "c"])).toEqual(["a.b", "c"])
    expect(() => validateKeyPath("bad key!")).toThrow()

    const obj: Record<string, unknown> = {}
    expect(canInjectKey("meta.localId", obj)).toBe(true)
    injectKey("meta.localId", obj, 7)
    expect((obj.meta as Record<string, unknown>).localId).toBe(7)
    expect(canInjectKey("meta.localId", 123)).toBe(false)
  })

  it("implements IDBKeyRange bounds and includes()", () => {
    const r = SqliteIDBKeyRange.bound(1, 5, true, false)
    expect(r.includes(1)).toBe(false)
    expect(r.includes(2)).toBe(true)
    expect(r.includes(5)).toBe(true)
    expect(r.includes(6)).toBe(false)
    expect(() => SqliteIDBKeyRange.bound(5, 1)).toThrow()
    expect(() => SqliteIDBKeyRange.bound(3, 3, true, false)).toThrow()

    const only = normalizeQueryRange("hello")!
    expect(only.includes("hello")).toBe(true)
    expect(only.includes("world")).toBe(false)
  })
})
