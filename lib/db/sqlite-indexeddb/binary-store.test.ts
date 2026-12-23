import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  acquireWriterLease,
  binaryDir,
  hasLiveWriter,
  holdBinaries,
  pruneBinaries,
  readBinarySync,
  removeBinaries,
  retainBinaryAsync,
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

  it("replaces a same-size damaged file instead of referencing it again", async () => {
    const payload = new Uint8Array(3 * 1024 * 1024 + 7).fill(0x11)
    const ref = writeBinarySync(root, payload)
    const file = path.join(binaryDir(root), ref)
    for (const rewrite of [writeBinarySync, writeBinaryAsync]) {
      const damaged = Buffer.from(payload)
      damaged[damaged.length - 1] ^= 0xff
      fs.writeFileSync(file, damaged)

      expect(await rewrite(root, payload)).toBe(ref)
      expect(Buffer.compare(readBinarySync(root, ref, payload.byteLength), payload)).toBe(0)
    }
  })

  it("retains only a complete existing file and restarts its GC grace period", async () => {
    const payload = new Uint8Array(20_000).fill(3)
    const ref = await writeBinaryAsync(root, payload)
    const file = path.join(binaryDir(root), ref)
    fs.utimesSync(file, 1, 1)

    expect(await retainBinaryAsync(root, ref, payload.byteLength)).toBe(true)
    expect(pruneBinaries(root, new Set())).toEqual([])

    fs.truncateSync(file, 10)
    expect(await retainBinaryAsync(root, ref, payload.byteLength)).toBe(false)
    fs.rmSync(file)
    expect(await retainBinaryAsync(root, ref, payload.byteLength)).toBe(false)
  })

  it("enforces exclusive vs shared writer leases and collects only unreferenced binaries", async () => {
    const release = acquireWriterLease(root, "sqlite")
    expect(hasLiveWriter(root, "sqlite")).toBe(true)
    expect(() => acquireWriterLease(root, "sqlite")).toThrow(WriterBusyError)
    release()
    expect(hasLiveWriter(root, "sqlite")).toBe(false)

    const a = new Uint8Array(20_000).fill(1)
    const b = new Uint8Array(20_000).fill(2)
    const refA = await writeBinaryAsync(root, a)
    const refB = await writeBinaryAsync(root, b)

    // A held backup lease defers the sweep; the grace period protects fresh files.
    const releaseBackup = acquireWriterLease(root, "backup")
    expect(pruneBinaries(root, new Set([refA]), Date.now() + 10_000, 0)).toEqual([])
    releaseBackup()
    expect(pruneBinaries(root, new Set([refA]))).toEqual([])

    expect(pruneBinaries(root, new Set([refA]), Date.now() + 10_000, 0)).toEqual([refB])
    expect(fs.existsSync(path.join(binaryDir(root), refA))).toBe(true)
    expect(fs.existsSync(path.join(binaryDir(root), refB))).toBe(false)
  })

  it("removes only the named files whose grace period is over", () => {
    const refs = [1, 2, 3].map((fill) => writeBinarySync(root, new Uint8Array([fill])))
    for (const ref of refs.slice(0, 2)) fs.utimesSync(path.join(binaryDir(root), ref), 1, 1)
    expect(removeBinaries(root, [refs[0], refs[2], "0".repeat(64)])).toEqual([refs[0]])
    expect(fs.readdirSync(binaryDir(root)).sort()).toEqual([refs[1], refs[2]].sort())
  })

  it("removes nothing until the last holder lets go", () => {
    const ref = writeBinarySync(root, new Uint8Array([1]))
    fs.utimesSync(path.join(binaryDir(root), ref), 1, 1)
    const first = holdBinaries(root)
    const second = holdBinaries(root)
    expect(pruneBinaries(root, new Set())).toEqual([])
    first()
    first()
    expect(pruneBinaries(root, new Set())).toEqual([])
    second()
    expect(pruneBinaries(root, new Set())).toEqual([ref])
  })

  it("shows its hold to other processes", () => {
    const script =
      'const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);' +
      'try { db.exec("BEGIN EXCLUSIVE"); console.log("free") } catch (e) { console.log(e.errcode) }'
    const attempt = () =>
      spawnSync(process.execPath, ["-e", script, path.join(root, ".binary-readers.lock")], {
        encoding: "utf8",
      }).stdout.trim()
    const release = holdBinaries(root)
    expect(attempt()).toBe("5")
    release()
    expect(attempt()).toBe("free")
  })
})
