import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  defaultAsyncDiscoveryFs,
  defaultSyncStateFs,
  readTextFileOrNull,
  readTextFileOrNullAsync,
  writeAtomicFileAsync,
  writeAtomicFileSync,
} from "./fs"

describe("cli/src/util/fs", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-fs-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it("reads, writes, and checks existence via defaultSyncStateFs", () => {
    const nested = path.join(tmpDir, "nested", "state.json")
    expect(defaultSyncStateFs.exists(nested)).toBe(false)
    defaultSyncStateFs.writeText(nested, '{"ok":true}')
    expect(defaultSyncStateFs.exists(nested)).toBe(true)
    expect(defaultSyncStateFs.readText(nested)).toBe('{"ok":true}')
  })

  it("handles missing paths gracefully and reads entries via defaultAsyncDiscoveryFs", async () => {
    expect(await defaultAsyncDiscoveryFs.exists(path.join(tmpDir, "missing"))).toBe(false)
    expect(await defaultAsyncDiscoveryFs.readDir(path.join(tmpDir, "missing"))).toEqual([])
    const file = path.join(tmpDir, "hello.md")
    fs.writeFileSync(file, "world", "utf8")
    expect(await defaultAsyncDiscoveryFs.exists(file)).toBe(true)
    expect(await defaultAsyncDiscoveryFs.readDir(tmpDir)).toEqual(["hello.md"])
    expect(await defaultAsyncDiscoveryFs.readText(file)).toBe("world")
  })

  it("writes atomically (sync & async) and cleans up temp files on beforePublish failure", async () => {
    const syncFile = path.join(tmpDir, "secret-sync.json")
    expect(readTextFileOrNull(syncFile)).toBeNull()
    writeAtomicFileSync(syncFile, '{"a":1}', 0o600)
    expect(readTextFileOrNull(syncFile)).toBe('{"a":1}')
    expect(() =>
      writeAtomicFileSync(syncFile, '{"a":2}', 0o600, () => {
        throw new Error("abort publish")
      })
    ).toThrow("abort publish")
    expect(readTextFileOrNull(syncFile)).toBe('{"a":1}')
    expect(fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp"))).toEqual([])

    const asyncFile = path.join(tmpDir, "secret-async.json")
    expect(await readTextFileOrNullAsync(asyncFile)).toBeNull()
    await writeAtomicFileAsync(asyncFile, '{"b":1}', 0o600)
    expect(await readTextFileOrNullAsync(asyncFile)).toBe('{"b":1}')
    await expect(
      writeAtomicFileAsync(asyncFile, '{"b":2}', 0o600, () => {
        throw new Error("abort async publish")
      })
    ).rejects.toThrow("abort async publish")
    expect(await readTextFileOrNullAsync(asyncFile)).toBe('{"b":1}')
    expect(fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("writes binary Uint8Array payloads atomically (sync & async)", async () => {
    const payload = new Uint8Array([0, 1, 2, 128, 255])
    const syncBin = path.join(tmpDir, "blob-sync.bin")
    writeAtomicFileSync(syncBin, payload, 0o600)
    expect(Uint8Array.from(fs.readFileSync(syncBin))).toEqual(payload)

    const asyncBin = path.join(tmpDir, "blob-async.bin")
    await writeAtomicFileAsync(asyncBin, payload, 0o600)
    expect(Uint8Array.from(fs.readFileSync(asyncBin))).toEqual(payload)
  })
})
