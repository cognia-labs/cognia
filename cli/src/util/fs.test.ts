import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { defaultAsyncDiscoveryFs, defaultSyncStateFs } from "./fs"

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
})
