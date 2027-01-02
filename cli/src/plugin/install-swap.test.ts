/** @jest-environment node */
import nodeFs from "node:fs"
import nodeFsP from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  pluginsRoot,
  recoverInterruptedInstalls,
  stagingRoot,
  swapInstalledTree,
  type SwapFs,
} from "./install-swap"

const realFs: SwapFs = {
  rename: (from, to) => nodeFsP.rename(from, to),
  rm: (target, options) => nodeFsP.rm(target, options),
  exists: async (target) => nodeFs.existsSync(target),
}

let home: string
let live: string
let staging: string
let previous: string

function writeTree(dir: string, version: string, id = "demo") {
  nodeFs.mkdirSync(dir, { recursive: true })
  nodeFs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ id, version }))
}
const versionAt = (dir: string) =>
  nodeFs.existsSync(dir)
    ? (
        JSON.parse(nodeFs.readFileSync(path.join(dir, "plugin.json"), "utf8")) as {
          version: string
        }
      ).version
    : undefined

beforeEach(() => {
  home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-swap-"))
  live = path.join(pluginsRoot(home), "demo")
  staging = path.join(stagingRoot(home), "install-1")
  previous = `${staging}.previous`
  writeTree(staging, "2.0.0")
})
afterEach(() => nodeFsP.rm(home, { recursive: true, force: true }))

/** Fail the renames whose source is listed; everything else is the real filesystem. */
const failingFs = (...sources: string[]): SwapFs => ({
  ...realFs,
  rename: async (from, to) => {
    if (sources.includes(from)) throw new Error(`EBUSY ${path.basename(from)}`)
    await nodeFsP.rename(from, to)
  },
})

describe("swapInstalledTree", () => {
  it("replaces the installed tree and keeps no copy of it", async () => {
    writeTree(live, "1.0.0")
    await swapInstalledTree(realFs, { pluginId: "demo", staging, live })
    expect(versionAt(live)).toBe("2.0.0")
    expect(nodeFs.readdirSync(stagingRoot(home))).toEqual([])
  })

  it("puts the installed tree back and reports the reason when the new one cannot move in", async () => {
    writeTree(live, "1.0.0")
    await expect(
      swapInstalledTree(failingFs(staging), { pluginId: "demo", staging, live })
    ).rejects.toThrow("EBUSY install-1")
    expect(versionAt(live)).toBe("1.0.0")
    expect(nodeFs.existsSync(previous)).toBe(false)
  })

  it("names both failures and the copy left aside, which the next start puts back (L09)", async () => {
    writeTree(live, "1.0.0")
    const failure = await swapInstalledTree(failingFs(staging, previous), {
      pluginId: "demo",
      staging,
      live,
    }).catch((error: unknown) => error as Error)
    expect(failure).toMatchObject({ name: "PluginPackageUnsettledError" })
    expect((failure as Error).message).toContain("EBUSY install-1;")
    expect((failure as Error).message).toContain("EBUSY install-1.previous")
    expect((failure as Error).message).toContain(previous)
    expect(versionAt(live)).toBeUndefined()
    expect(versionAt(previous)).toBe("1.0.0")

    const notices: string[] = []
    await recoverInterruptedInstalls(home, (message) => notices.push(message))
    expect(versionAt(live)).toBe("1.0.0")
    expect(nodeFs.existsSync(previous)).toBe(false)
    expect(notices).toEqual(["Put back demo, whose last update was interrupted"])
  })

  it("moves nothing once it was cancelled", async () => {
    writeTree(live, "1.0.0")
    const controller = new AbortController()
    controller.abort()
    await expect(
      swapInstalledTree(realFs, { pluginId: "demo", staging, live, signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(versionAt(live)).toBe("1.0.0")
    expect(versionAt(staging)).toBe("2.0.0")
  })
})

describe("recoverInterruptedInstalls", () => {
  it("does nothing without a staging directory, and leaves unfinished downloads alone", async () => {
    const notify = jest.fn()
    await recoverInterruptedInstalls(path.join(home, "elsewhere"), notify)
    await recoverInterruptedInstalls(home, notify)
    expect(versionAt(staging)).toBe("2.0.0")
    expect(notify).not.toHaveBeenCalled()
  })

  it("removes the old copy when the plugin has a live tree again", async () => {
    writeTree(live, "2.0.0")
    writeTree(previous, "1.0.0")
    await recoverInterruptedInstalls(home)
    expect(versionAt(live)).toBe("2.0.0")
    expect(nodeFs.existsSync(previous)).toBe(false)
  })

  it("reports a copy it cannot place, keeps it, and goes on with the others", async () => {
    const broken = path.join(stagingRoot(home), "a.previous")
    writeTree(broken, "1.0.0", "../escape")
    writeTree(previous, "1.0.0")
    const notices: string[] = []
    await recoverInterruptedInstalls(home, (message) => notices.push(message))
    expect(nodeFs.existsSync(broken)).toBe(true)
    expect(versionAt(live)).toBe("1.0.0")
    expect(notices[0]).toContain(`Could not put back the plugin in ${broken}`)
  })
})
