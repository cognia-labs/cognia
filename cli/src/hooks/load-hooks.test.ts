/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  managedSettingsDir,
  nodeSettingsFs,
  readCliHookLayers,
  readLayer,
  readManagedLayers,
  withoutFleetHookGroups,
  writableUpTo,
  type SettingsFs,
} from "./load-hooks"

/** A file system over a path → text map; `undefined` text is a missing file. */
function memoryFs(
  files: Record<string, string>,
  opts: { writable?: (p: string) => boolean; dirs?: Record<string, string[]> } = {}
): SettingsFs {
  return {
    readFile: (p) => (p in files ? files[p]! : null),
    listDir: (dir) => {
      const names = opts.dirs?.[dir]
      if (!names) throw Object.assign(new Error(`ENOENT: ${dir}`), { code: "ENOENT" })
      return names
    },
    isFile: (p) => p in files,
    canWrite: opts.writable ?? (() => false),
  }
}

const HOME = "/home/u/.cognia"
const OS_HOME = "/home/u"
const COGNIA = path.join(HOME, "config.json")
const CLAUDE = path.join(OS_HOME, ".claude", "settings.json")

describe("managedSettingsDir", () => {
  it("names the paths Claude Code reads", () => {
    expect(managedSettingsDir("darwin")).toBe("/Library/Application Support/ClaudeCode")
    expect(managedSettingsDir("linux")).toBe("/etc/claude-code")
    expect(managedSettingsDir("win32")).toBe("C:\\Program Files\\ClaudeCode")
  })
})

describe("readLayer", () => {
  it("is null for a missing file and a scope for an object", () => {
    const settingsFs = memoryFs({ "/a.json": '{"hooks":{}}' })
    expect(readLayer("user", "/missing.json", settingsFs)).toBeNull()
    expect(readLayer("project", "/a.json", settingsFs)).toEqual({
      source: "project",
      origin: "/a.json",
      settings: { hooks: {} },
    })
  })

  it.each([
    ["{ nope", "invalid-json"],
    ["[1]", "not-object"],
    ["null", "not-object"],
  ])("classifies %s as %s", (text, kind) => {
    const layer = readLayer("user", "/x.json", memoryFs({ "/x.json": text }))
    expect(layer?.failure?.kind).toBe(kind)
  })

  it("tells a denied file from an unreadable one", () => {
    const throwing = (code: string): SettingsFs => ({
      ...memoryFs({}),
      readFile: () => {
        throw Object.assign(new Error(code), { code })
      },
    })
    expect(readLayer("managed", "/m.json", throwing("EACCES"))?.failure?.kind).toBe("denied")
    expect(readLayer("managed", "/m.json", throwing("EPERM"))?.failure?.kind).toBe("denied")
    expect(readLayer("managed", "/m.json", throwing("EIO"))?.failure?.kind).toBe("unreadable")
  })
})

describe("readManagedLayers", () => {
  const dir = "/etc/claude-code"
  const dropIn = path.join(dir, "managed-settings.d")

  it("reads the main file, then drop-ins in name order, skipping hidden and other files", () => {
    const settingsFs = memoryFs(
      {
        [path.join(dir, "managed-settings.json")]: "{}",
        [path.join(dropIn, "20-b.json")]: "{}",
        [path.join(dropIn, "10-a.json")]: "{}",
        [path.join(dropIn, ".hidden.json")]: "{}",
      },
      { dirs: { [dropIn]: ["20-b.json", "notes.txt", ".hidden.json", "10-a.json"] } }
    )
    expect(readManagedLayers(dir, settingsFs).map((l) => path.basename(l.origin))).toEqual([
      "managed-settings.json",
      "10-a.json",
      "20-b.json",
    ])
  })

  it("marks a file the user can change through any directory up to the base's parent", () => {
    const file = path.join(dir, "managed-settings.json")
    const files = { [file]: "{}" }
    const locked = readManagedLayers(dir, memoryFs(files))
    expect(locked[0]).toMatchObject({ source: "managed", writableByCurrentUser: false })
    const viaDir = readManagedLayers(dir, memoryFs(files, { writable: (p) => p === dir }))
    expect(viaDir[0]?.writableByCurrentUser).toBe(true)
    const viaParent = readManagedLayers(dir, memoryFs(files, { writable: (p) => p === "/etc" }))
    expect(viaParent[0]?.writableByCurrentUser).toBe(true)
    const aboveStop = readManagedLayers(dir, memoryFs(files, { writable: (p) => p === "/" }))
    expect(aboveStop[0]?.writableByCurrentUser).toBe(false)
  })

  it("reports a drop-in directory it cannot list, and yields nothing for a missing base", () => {
    const denied: SettingsFs = {
      ...memoryFs({}),
      listDir: () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      },
    }
    expect(readManagedLayers(dir, denied)).toEqual([
      { source: "managed", origin: dropIn, failure: { kind: "denied", detail: "EACCES" } },
    ])
    expect(readManagedLayers(dir, memoryFs({}))).toEqual([])
  })
})

describe("writableUpTo", () => {
  it("stops at the stop directory", () => {
    const seen: string[] = []
    const settingsFs = memoryFs({}, { writable: (p) => (seen.push(p), false) })
    expect(writableUpTo("/a/b/c/file.json", "/a/b", settingsFs)).toBe(false)
    expect(seen).toEqual(["/a/b/c/file.json", "/a/b/c", "/a/b"])
  })

  it("probes the real file system", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-probe-"))
    try {
      const file = path.join(dir, "managed-settings.json")
      fs.writeFileSync(file, "{}")
      // A temp dir belongs to the test user.
      expect(writableUpTo(file, dir, nodeSettingsFs)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("withoutFleetHookGroups", () => {
  it("removes the fleet monitor's groups and keeps everything else", () => {
    const fleet = {
      hooks: [{ type: "command", command: "/home/u/.cognia/agent-monitor/claude-hook.sh Stop" }],
    }
    const regular = { hooks: [{ type: "command", command: "regular.sh" }] }
    expect(
      withoutFleetHookGroups({ theme: "dark", hooks: { Stop: [fleet, regular], Bad: "x" } })
    ).toEqual({ theme: "dark", hooks: { Stop: [regular], Bad: "x" } })
    expect(withoutFleetHookGroups(["not", "settings"])).toEqual(["not", "settings"])
  })
})

describe("readCliHookLayers", () => {
  const stop = (command: string) =>
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } })

  it("reads managed, both user files and — for a trusted folder — project and local", () => {
    const repo = "/work/repo"
    const settingsFs = memoryFs({
      [path.join("/managed", "managed-settings.json")]: stop("managed.sh"),
      [COGNIA]: stop("cognia.sh"),
      [CLAUDE]: stop("claude.sh"),
      [path.join(repo, ".cognia", "config.json")]: stop("project-cognia.sh"),
      [path.join(repo, ".claude", "settings.json")]: stop("project.sh"),
      [path.join(repo, ".claude", "settings.local.json")]: stop("local.sh"),
    })
    const base = { home: HOME, osHome: OS_HOME, managedDir: "/managed", settingsFs }
    expect(readCliHookLayers(base).map((l) => [l.source, path.basename(l.origin)])).toEqual([
      ["managed", "managed-settings.json"],
      ["user", "config.json"],
      ["user", "settings.json"],
    ])
    expect(
      readCliHookLayers({ ...base, trustedCwd: repo }).map((l) => [l.source, l.origin])
    ).toEqual([
      ["managed", path.join("/managed", "managed-settings.json")],
      ["user", COGNIA],
      ["user", CLAUDE],
      ["project", path.join(repo, ".cognia", "config.json")],
      ["project", path.join(repo, ".claude", "settings.json")],
      ["local", path.join(repo, ".claude", "settings.local.json")],
    ])
  })

  it("does not read the user files a second time when the folder is the home", () => {
    const settingsFs = memoryFs({ [CLAUDE]: stop("claude.sh"), [COGNIA]: stop("cognia.sh") })
    const layers = readCliHookLayers({
      home: path.join(OS_HOME, ".cognia"),
      osHome: OS_HOME,
      trustedCwd: OS_HOME,
      managedDir: null,
      settingsFs,
    })
    expect(layers.map((l) => l.source)).toEqual(["user", "user"])
  })

  it("filters the fleet groups out of the Claude settings only", () => {
    const fleet = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "x/agent-monitor/claude-hook.sh Stop" }] }],
      },
    })
    const layers = readCliHookLayers({
      home: HOME,
      osHome: OS_HOME,
      managedDir: null,
      settingsFs: memoryFs({ [COGNIA]: fleet, [CLAUDE]: fleet }),
    })
    expect(layers[0]?.settings).toEqual(JSON.parse(fleet))
    expect(layers[1]?.settings).toEqual({ hooks: { Stop: [] } })
  })
})
