import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { binaryDir } from "./binary-store"
import {
  collectBinaryRefsFromValue,
  decodeStoredValue,
  prepareValueForStorage,
  VALUE_CODEC_ENVELOPE,
  VALUE_CODEC_JSON,
} from "./value-codec"

describe("sqlite-indexeddb value-codec", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-val-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("uses fast JSON codec for plain records and preserves all structured-clone types in envelope codec", async () => {
    const plain = { id: "m1", count: 42, ok: true, nested: ["a", null, 3.5] }
    const prepPlain = prepareValueForStorage(plain, { binaryRoot: root })
    expect(prepPlain.needsAsync).toBe(false)
    expect(prepPlain.syncEncoded?.codec).toBe(VALUE_CODEC_JSON)
    expect(
      decodeStoredValue(prepPlain.syncEncoded!.bytes, prepPlain.syncEncoded!.codec, root)
    ).toEqual(plain)

    // Complex structured-clone record
    const complex = {
      id: "c1",
      date: new Date("2026-06-01T12:00:00.000Z"),
      re: /hello\s+world/gi,
      map: new Map<unknown, unknown>([
        ["k", BigInt(123)],
        [new Date(0), "epoch"],
      ]),
      set: new Set(["a", -0, Number.NaN, Number.POSITIVE_INFINITY]),
      undef: undefined,
      negZero: -0,
      bytes: new Uint8Array([1, 2, 3, 4]),
      f32: new Float32Array([1.5, -2.5]),
      ab: new Uint8Array([9, 8, 7]).buffer,
      dv: new DataView(new Uint8Array([0xaa, 0xbb]).buffer),
      err: new TypeError("bad input"),
    }
    const prepComplex = prepareValueForStorage(complex, { binaryRoot: root })
    const encoded = await prepComplex.encodeAsync(root)
    expect(encoded.codec).toBe(VALUE_CODEC_ENVELOPE)

    const out = decodeStoredValue(encoded.bytes, encoded.codec, root) as typeof complex
    expect(out.date).toBeInstanceOf(Date)
    expect(out.date.toISOString()).toBe("2026-06-01T12:00:00.000Z")
    expect(out.re).toBeInstanceOf(RegExp)
    expect(out.re.source).toBe("hello\\s+world")
    expect(out.re.flags).toBe("gi")
    expect(out.map.get("k")).toBe(BigInt(123))
    expect(out.set.has("a")).toBe(true)
    expect("undef" in out && out.undef === undefined).toBe(true)
    expect(Object.is(out.negZero, -0)).toBe(true)
    expect(Array.from(out.bytes)).toEqual([1, 2, 3, 4])
    expect(Array.from(out.f32)).toEqual([1.5, -2.5])
    expect(Array.from(new Uint8Array(out.ab))).toEqual([9, 8, 7])
    expect(out.dv.getUint8(0)).toBe(0xaa)
    expect(out.err).toBeInstanceOf(Error)
    expect(out.err.name).toBe("TypeError")
    expect(out.err.message).toBe("bad input")
  })

  it("stages large Blobs and Files asynchronously into side files and reuses refs on re-put", async () => {
    const raw = new Uint8Array(32 * 1024)
    raw.fill(0x5a)
    const blob = new Blob([raw], { type: "application/octet-stream" })
    const file = new File([raw], "report.bin", {
      type: "application/octet-stream",
      lastModified: 12345,
    })

    const prep = prepareValueForStorage({ id: "b1", blob, file }, { binaryRoot: root })
    expect(prep.needsAsync).toBe(true)
    const encoded = await prep.encodeAsync(root)

    const refs = collectBinaryRefsFromValue(encoded.bytes, encoded.codec, new Set())
    expect(refs.size).toBe(1) // deduplicated by SHA-256
    const [ref] = [...refs]
    expect(fs.existsSync(path.join(binaryDir(root), ref))).toBe(true)

    const decoded = decodeStoredValue(encoded.bytes, encoded.codec, root) as {
      id: string
      blob: Blob
      file: File
    }
    expect(decoded.blob).toBeInstanceOf(Blob)
    expect(decoded.blob.type).toBe("application/octet-stream")
    expect(new Uint8Array(await decoded.blob.arrayBuffer())).toEqual(raw)
    expect(decoded.file).toBeInstanceOf(File)
    expect(decoded.file.name).toBe("report.bin")
    expect(decoded.file.lastModified).toBe(12345)

    // Verify decoded Blob is structuredClone-able (unlike fs.openAsBlob)
    const cloned = structuredClone(decoded.blob)
    expect(cloned.size).toBe(raw.byteLength)

    // Re-putting the unchanged decoded Blob references the existing file without reading the Blob.
    const read = jest.spyOn(decoded.blob, "arrayBuffer")
    const rePrep = prepareValueForStorage(
      { id: "b1", note: "edited", blob: decoded.blob },
      { binaryRoot: root }
    )
    expect(rePrep.needsAsync).toBe(true)
    const reEncoded = await rePrep.encodeAsync(root)
    expect(read).not.toHaveBeenCalled()
    expect(collectBinaryRefsFromValue(reEncoded.bytes, reEncoded.codec, new Set())).toEqual(
      new Set([ref])
    )
  })

  it("writes a decoded Blob again when its side file was collected in the meantime", async () => {
    const raw = new Uint8Array(32 * 1024).fill(0x33)
    const first = await prepareValueForStorage(
      { blob: new Blob([raw]) },
      { binaryRoot: root }
    ).encodeAsync(root)
    const held = decodeStoredValue(first.bytes, first.codec, root) as { blob: Blob }
    fs.rmSync(binaryDir(root), { recursive: true })

    const again = await prepareValueForStorage(held, { binaryRoot: root }).encodeAsync(root)
    const stored = decodeStoredValue(again.bytes, again.codec, root) as { blob: Blob }
    expect(new Uint8Array(await stored.blob.arrayBuffer())).toEqual(raw)
  })

  it("snapshots mutable Uint8Arrays synchronously and rejects non-cloneables with DataCloneError", async () => {
    const buf = new Uint8Array([1, 2, 3])
    const prep = prepareValueForStorage({ buf })
    buf[0] = 99 // caller mutates buffer right after put()
    const encoded = await prep.encodeAsync()
    const decoded = decodeStoredValue(encoded.bytes, encoded.codec) as { buf: Uint8Array }
    expect(Array.from(decoded.buf)).toEqual([1, 2, 3])

    expect(() => prepareValueForStorage({ fn: () => {} })).toThrow(/cannot be cloned/)
    expect(() => prepareValueForStorage({ sym: Symbol("x") })).toThrow(/cannot be cloned/)
  })

  it("round-trips cyclic objects and shared references", async () => {
    const cyclic: Record<string, unknown> = { name: "root" }
    cyclic.self = cyclic
    const shared = { tag: "shared" }
    cyclic.a = shared
    cyclic.b = shared

    const prep = prepareValueForStorage(cyclic)
    const encoded = await prep.encodeAsync()
    const out = decodeStoredValue(encoded.bytes, encoded.codec) as Record<string, unknown>
    expect(out.name).toBe("root")
    expect(out.self).toBe(out)
    expect(out.a).toEqual({ tag: "shared" })
    expect(out.a).toBe(out.b)
  })

  it("keeps an own __proto__ key through both codecs", async () => {
    const source = () => {
      const map = Object.create(null) as Record<string, unknown>
      map["__proto__"] = "kept"
      return map
    }
    const records = [
      { storage: source() },
      { storage: source(), absent: undefined },
      { storage: source(), $cogniaSnapshotValue: 1 },
    ]
    for (const record of records) {
      const encoded = await prepareValueForStorage(record, { binaryRoot: root }).encodeAsync(root)
      const out = decodeStoredValue(encoded.bytes, encoded.codec, root) as typeof record
      expect(Object.keys(out.storage)).toEqual(["__proto__"])
      expect(Object.getOwnPropertyDescriptor(out.storage, "__proto__")?.value).toBe("kept")
    }
  })
})
