import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  acquireWriterLease,
  binaryDir,
  hasLiveWriter,
  pinBinaryReferences,
  pruneBinaries,
  readBinarySync,
  writeBinaryAsync,
  writeBinarySync,
  WriterBusyError,
} from "./binary-store"

describe("sqlite-indexeddb binary-store", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-bin-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("writes and reads content-addressed binaries both sync and async with integrity checks", async () => {
    const payload = new Uint8Array(32 * 1024)
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff

    const refSync = writeBinarySync(root, payload)
    const refAsync = await writeBinaryAsync(root, payload)
    expect(refAsync).toBe(refSync)
    expect(refSync).toMatch(/^[a-f0-9]{64}$/)

    const readBack = readBinarySync(root, refSync, payload.byteLength)
    expect(readBack).toEqual(payload)

    // Tamper detection
    const file = path.join(binaryDir(root), refSync)
    const tampered = Buffer.from(payload)
    tampered[0] ^= 0xff
    fs.writeFileSync(file, tampered)
    expect(() => readBinarySync(root, refSync, payload.byteLength)).toThrow(/content hash/)
  })

  it("enforces exclusive vs shared writer leases and protects pinned binaries during GC", async () => {
    const release = acquireWriterLease(root, "sqlite")
    expect(hasLiveWriter(root, "sqlite")).toBe(true)
    expect(() => acquireWriterLease(root, "sqlite")).toThrow(WriterBusyError)
    release()
    expect(hasLiveWriter(root, "sqlite")).toBe(false)

    const a = new Uint8Array(20_000).fill(1)
    const b = new Uint8Array(20_000).fill(2)
    const refA = await writeBinaryAsync(root, a)
    const refB = await writeBinaryAsync(root, b)

    // Pin refB so it survives pruning even with graceMs = 0
    const unpin = pinBinaryReferences(root, () => new Set([refB]))
    const removed = pruneBinaries(root, new Set([refA]), Date.now() + 10_000, 0)
    expect(removed).toEqual([])
    unpin()

    // Now refB is unpinned and unreferenced -> pruned
    const removedAfter = pruneBinaries(root, new Set([refA]), Date.now() + 10_000, 0)
    expect(removedAfter).toEqual([refB])
    expect(fs.existsSync(path.join(binaryDir(root), refA))).toBe(true)
    expect(fs.existsSync(path.join(binaryDir(root), refB))).toBe(false)
  })
})
