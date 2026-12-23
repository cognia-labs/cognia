import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { installedVersion, watchVersionDrift } from "./version-drift"

let dir: string
let script: string
const setVersion = (version: string, name = "@cognia/agent-cli") =>
  fs.writeFileSync(path.join(dir, "pkg", "package.json"), JSON.stringify({ name, version }))

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-drift-")))
  fs.mkdirSync(path.join(dir, "pkg", "dist"), { recursive: true })
  script = path.join(dir, "pkg", "dist", "cognia-agent.mjs")
  fs.writeFileSync(script, "")
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("installedVersion", () => {
  it("reads the package a linked command leads to, not one beside the link", () => {
    setVersion("2.0.0")
    fs.mkdirSync(path.join(dir, "bin"))
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "someone-else", version: "9.9.9" })
    )
    const link = path.join(dir, "bin", "cognia-agent")
    fs.symlinkSync(script, link)

    expect(installedVersion(link)).toBe("2.0.0")
  })

  it("ignores manifests of other packages", () => {
    setVersion("9.9.9", "other")
    expect(installedVersion(script)).toBeNull()
  })

  it("reads nothing while an install rewrites the package", () => {
    fs.writeFileSync(path.join(dir, "pkg", "package.json"), '{"name":')
    expect(installedVersion(script)).toBeNull()
    expect(installedVersion(path.join(dir, "gone.mjs"))).toBeNull()
  })
})

describe("watchVersionDrift", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("reports another installed version once, an older one included", () => {
    setVersion("2.0.0")
    const onDrift = jest.fn()
    watchVersionDrift({ startedFrom: "2.0.0", scriptPath: script, intervalMs: 10, onDrift })
    jest.advanceTimersByTime(30)
    expect(onDrift).not.toHaveBeenCalled()

    setVersion("1.9.0")
    jest.advanceTimersByTime(30)
    expect(onDrift).toHaveBeenCalledTimes(1)
    expect(onDrift).toHaveBeenCalledWith("1.9.0")
  })

  it("stops when disposed", () => {
    setVersion("2.0.0")
    const onDrift = jest.fn()
    watchVersionDrift({ startedFrom: "1.0.0", scriptPath: script, intervalMs: 10, onDrift })()
    jest.advanceTimersByTime(30)
    expect(onDrift).not.toHaveBeenCalled()
  })
})
