import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { canReadBundlesHere, hostBundleFs } from "./host-fs"
import { readBundleFolder } from "./walk-folder"

const markers = globalThis as Record<string, unknown>

jest.mock("@tauri-apps/plugin-fs", () => ({
  readDir: jest.fn(async () => [{ name: "SKILL.md", isDirectory: false }, { isDirectory: true }]),
  readTextFile: jest.fn(async (path: string) => `text of ${path}`),
  readFile: jest.fn(async () => new Uint8Array([1, 2])),
  exists: jest.fn(async (path: string) => {
    if (path === "/denied") throw new Error("forbidden path")
    return true
  }),
}))

describe("hostBundleFs", () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cognia-host-fs-"))
    await mkdir(join(root, "scripts"))
    await writeFile(join(root, "SKILL.md"), "---\nname: demo\n---\nBody")
    await writeFile(join(root, "scripts", "check.sh"), "echo ok")
  })

  afterEach(async () => {
    delete markers.__COGNIA_HEADLESS__
    delete markers.__COGNIA_CLI__
    delete markers.window
    await rm(root, { recursive: true, force: true })
  })

  it("has none in a browser, where the plugin's directory is on another machine", async () => {
    await expect(hostBundleFs()).resolves.toBeNull()
    expect(canReadBundlesHere()).toBe(false)
  })

  it.each(["__COGNIA_HEADLESS__", "__COGNIA_CLI__"])(
    "reads a bundle from this machine's disk with %s set",
    async (marker) => {
      markers[marker] = true
      expect(canReadBundlesHere()).toBe(true)
      const fs = await hostBundleFs()
      expect(fs).not.toBeNull()
      await expect(fs!.exists(join(root, "missing"))).resolves.toBe(false)
      const bundle = await readBundleFolder(root, fs!)
      expect(bundle.skillMd).toContain("Body")
      expect(bundle.resources.map((resource) => resource.path)).toEqual(["scripts/check.sh"])
    }
  )

  it("goes through the Tauri file plugin on the desktop", async () => {
    markers.window = { __TAURI_INTERNALS__: {} }
    expect(canReadBundlesHere()).toBe(true)
    const fs = await hostBundleFs()
    await expect(fs!.readTextFile("/a/SKILL.md")).resolves.toBe("text of /a/SKILL.md")
    await expect(fs!.readFile("/a/x.png")).resolves.toEqual(new Uint8Array([1, 2]))
    await expect(fs!.readDir("/a")).resolves.toEqual([
      { name: "SKILL.md", isDirectory: false },
      { name: "", isDirectory: true },
    ])
    // A path outside the plugin's file scope reads as absent, not as a crash.
    await expect(fs!.exists("/denied")).resolves.toBe(false)
  })
})
