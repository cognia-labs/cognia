import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  durabilityRoot,
  ensureDurabilityRoot,
  resolveServeHome,
  sqliteDir,
  sqliteFile,
} from "./backend"

describe("persistence backend path resolution", () => {
  it("resolves serve home, durability root, and sqlite paths consistently", () => {
    expect(resolveServeHome({}, undefined, "/home/u")).toBe(
      path.join("/home/u", ".cognia", "serve")
    )
    expect(resolveServeHome({ COGNIA_DATA_DIR: "/data" }, undefined, "/home/u")).toBe(
      path.join("/data", "serve")
    )
    expect(resolveServeHome({ COGNIA_DATA_DIR: "/data" }, "/custom", "/home/u")).toBe("/custom")

    const root = durabilityRoot("/serve", "acct/1")
    expect(root).toBe(path.join("/serve", "durability", "acct%2F1"))
    expect(sqliteDir(root)).toBe(path.join(root, "sqlite"))
    expect(sqliteFile(root)).toBe(path.join(root, "sqlite", "store.sqlite"))
  })

  it("creates durability root directory with restricted mode", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-backend-"))
    try {
      const created = ensureDurabilityRoot(path.join(tmp, "durability", "acct"))
      expect(fs.existsSync(created)).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
