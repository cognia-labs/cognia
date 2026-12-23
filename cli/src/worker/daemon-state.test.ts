import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  claimDevice,
  claimProfile,
  daemonPaths,
  normalizeProfile,
  profileIsOwned,
  readControl,
  readRecord,
  watchControl,
  writeControl,
} from "./daemon-state"

let home: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-worker-state-"))
})

afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

describe("profiles", () => {
  it("defaults to one profile and rejects anything path-like", () => {
    expect(normalizeProfile(undefined)).toBe("default")
    expect(normalizeProfile(" build-box ")).toBe("build-box")
    for (const bad of ["../x", "a/b", ".", "..", "a b"]) {
      expect(() => normalizeProfile(bad)).toThrow("--profile")
    }
  })

  it("gives every named profile its own device and workspaces", () => {
    const standard = daemonPaths(home, undefined)
    const ci = daemonPaths(home, "ci")
    expect(standard.deviceConfigFile).toBe(path.join(home, "worker-device.json"))
    expect(standard.dataDir).toBe(path.join(home, "worker-data"))
    expect(new Set([...Object.values(standard), ...Object.values(ci)]).size).toBe(
      Object.keys(standard).length * 2
    )
  })
})

describe("ownership", () => {
  it("lets exactly one of two concurrent claims win, and frees it on release", async () => {
    const paths = daemonPaths(home, "ci")
    const claims = await Promise.all([claimProfile(paths), claimProfile(paths)])
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(profileIsOwned(paths)).toBe(true)

    claims.find(Boolean)!()
    expect(profileIsOwned(paths)).toBe(false)
  })

  it("is freed by the kernel when the owner is killed", async () => {
    const paths = daemonPaths(home, "ci")
    ;(await claimProfile(paths))!()
    const lease = path.join(paths.root, ".worker-daemon-writer.sqlite")
    const owner = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE");
         console.log("held"); setInterval(() => db, 1000)`,
        lease,
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
    await new Promise((resolve) => owner.stdout.once("data", resolve))
    expect(profileIsOwned(paths)).toBe(true)

    const exited = new Promise((resolve) => owner.once("exit", resolve))
    owner.kill("SIGKILL")
    await exited
    expect(profileIsOwned(paths)).toBe(false)
  })

  it("refuses a second connection for one device, also through a link", async () => {
    const device = path.join(home, "device.json")
    fs.writeFileSync(device, "{}")
    const link = path.join(home, "alias.json")
    fs.symlinkSync(device, link)
    const release = await claimDevice(device)
    await expect(claimDevice(link)).rejects.toThrow("already connected")
    release()
    ;(await claimDevice(link))()
  })

  it("says how to get a device when there is none", async () => {
    await expect(claimDevice(path.join(home, "none.json"))).rejects.toThrow("worker enroll")
  })
})

describe("records", () => {
  it("treats a record cut short by a kill as absent", () => {
    const paths = daemonPaths(home, undefined)
    fs.mkdirSync(paths.root, { recursive: true })
    fs.writeFileSync(paths.recordFile, '{"pid": 12')
    expect(readRecord(paths)).toBeNull()
    fs.writeFileSync(paths.recordFile, "null")
    expect(readRecord(paths)).toBeNull()
  })

  it("tells a running daemon when an operator changes the control file", async () => {
    const paths = daemonPaths(home, undefined)
    expect(readControl(paths)).toEqual({ paused: false })
    writeControl(paths, { paused: false })
    let unwatch!: () => void
    const seen = new Promise((resolve) => {
      unwatch = watchControl(paths, (control) => control.paused && resolve(control))
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    writeControl(paths, { paused: true, stopInstance: "run-1" })
    await expect(seen).resolves.toEqual({ paused: true, stopInstance: "run-1" })
    unwatch()
  })
})
