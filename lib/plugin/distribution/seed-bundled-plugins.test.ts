/**
 * @jest-environment jsdom
 */

import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { usePluginStore } from "@/stores/plugin-runtime"
import {
  bundledPluginCatalog,
  readSeedMarker,
  seedBundledPlugins,
  seedBundledPluginsOnHost,
  SEED_MARKER_KEY,
  STAGED_PLUGIN_ROOT,
  writeSeedMarker,
  type SeedBundledPluginsDeps,
} from "./seed-bundled-plugins"

jest.mock("@cognia/logging", () => {
  const logging = jest.requireActual<typeof import("@cognia/logging")>("@cognia/logging")
  return {
    ...logging,
    loggers: {
      ...logging.loggers,
      plugin: {
        ...logging.loggers.plugin,
        child: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn() }),
        warn: jest.fn(),
      },
    },
  }
})
jest.mock("@tauri-apps/api/path", () => ({
  resolveResource: jest.fn(async (relative: string) => `/Bundle/${relative}`),
}))
jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(async (command: string, args?: { expectedPluginId?: string }) =>
    command === "plugin_scan_directory"
      ? []
      : command === "plugin_get_directory"
        ? "/plugins"
        : command === "plugin_install_from_directory"
          ? { pluginId: args?.expectedPluginId, warnings: [] }
          : undefined
  ),
}))
jest.mock("@/lib/db/plugin-install-origins", () => ({
  putInstallOrigin: jest.fn(async () => undefined),
  getInstallOrigin: jest.fn(async () => undefined),
}))

const CATALOG = {
  entries: {
    repowiki: { id: "cognia-repowiki", version: "0.1.0", files: [] },
  },
}

// Exercise the real adopted catalog so a stale Office artifact cannot pass.
const OFFICE_CANDIDATE = bundledPluginCatalog().entries["cognia-office"]

function deps(over: Partial<SeedBundledPluginsDeps> = {}) {
  const marker: Record<string, string> = {}
  const installed: string[] = []
  const base: SeedBundledPluginsDeps = {
    catalog: CATALOG,
    resolveResource: async (relative) => `/Bundle/${relative}`,
    installFromDirectory: async (dir, entry) => {
      installed.push(dir)
      return { pluginId: entry.id }
    },
    readMarker: () => ({ ...marker }),
    writeMarker: (next) => {
      Object.assign(marker, next)
    },
    ...over,
  }
  return { base, marker, installed }
}

describe("seedBundledPlugins", () => {
  it("upgrades the ambiguous Office 0.1.0 builtin exactly once to the candidate", async () => {
    const entry = OFFICE_CANDIDATE
    const { base, installed, marker } = deps({
      catalog: { entries: { "cognia-office": entry } },
      readInstalled: async () => ({ version: "0.1.0", origin: "builtin", bundled: true }),
    })
    marker["cognia-office"] = "0.1.0"
    expect((await seedBundledPlugins(base)).seeded).toEqual(["cognia-office"])
    expect(marker["cognia-office"]).toBe(entry.version)
    expect((await seedBundledPlugins(base)).upToDate).toEqual(["cognia-office"])
    expect(installed).toHaveLength(1)
  })

  it.each([
    { version: "0.1.0", origin: "local" },
    { version: "0.1.0", origin: "registry" },
    { version: "99.0.0", origin: "builtin" },
    undefined,
  ])("preserves an independent, newer or removed Office installation: %j", async (entry) => {
    const { base, installed, marker } = deps({
      catalog: { entries: { "cognia-office": OFFICE_CANDIDATE } },
      readInstalled: async () => entry,
    })
    marker["cognia-office"] = "0.1.0"
    await seedBundledPlugins(base)
    expect(installed).toEqual([])
    expect(marker["cognia-office"]).toBe("0.1.0")
  })

  it.each([
    { version: "0.1.0" },
    { version: "0.1.0", origin: "builtin" },
    { version: "0.1.1", origin: "builtin" },
  ])(
    "keeps a replacement without native ownership proof even with an old marker: %j",
    async (current) => {
      const { base, installed, marker } = deps({
        catalog: { entries: { "cognia-office": OFFICE_CANDIDATE } },
        readInstalled: async () => current,
      })
      marker["cognia-office"] = "0.1.0"
      const result = await seedBundledPlugins(base)
      expect(installed).toEqual([])
      expect(result.upToDate).toEqual(["cognia-office"])
      expect(marker["cognia-office"]).toBe("0.1.0")
    }
  )

  it("does not claim an unrecorded older copy solely because its bytes match a legacy release", async () => {
    const { base, installed, marker } = deps({
      catalog: { entries: { "cognia-office": OFFICE_CANDIDATE } },
      readInstalled: async () => ({ version: "0.1.0", bundled: true }),
    })
    expect((await seedBundledPlugins(base)).upToDate).toEqual(["cognia-office"])
    expect(installed).toEqual([])
    expect(marker).toEqual({})
  })

  it.each([
    { version: "0.0.1", bundled: true },
    { version: "0.0.2", bundled: false },
    { version: "0.0.2", bundled: true, origin: "local" },
    { version: "0.0.2", bundled: true, origin: "registry" },
    undefined,
  ])("preserves a removed or unrelated package despite a pending seed: %j", async (current) => {
    const { base, installed, marker } = deps({
      readPending: () => ({ "cognia-repowiki": "0.0.2" }),
      readInstalled: async () => current,
    })
    marker.repowiki = "0.0.0"
    expect((await seedBundledPlugins(base)).upToDate).toEqual(["repowiki"])
    expect(installed).toEqual([])
    expect(marker.repowiki).toBe("0.0.0")
  })

  it("keeps a confirmed prior copy if the following upgrade fails before copying", async () => {
    let pending: Record<string, string> = { "cognia-repowiki": "0.0.2" }
    const install = jest
      .fn()
      .mockRejectedValueOnce(new Error("copy failed"))
      .mockResolvedValue({ pluginId: "cognia-repowiki" })
    const { base, marker } = deps({
      readPending: () => pending,
      writePending: (next) => {
        pending = next
      },
      readInstalled: async () => ({ version: "0.0.2", bundled: true }),
      installFromDirectory: install,
    })
    expect((await seedBundledPlugins(base)).failed.repowiki).toBe("copy failed")
    expect(marker.repowiki).toBe("0.0.2")
    expect((await seedBundledPlugins(base)).seeded).toEqual(["repowiki"])
    expect(marker.repowiki).toBe(CATALOG.entries.repowiki.version)
    expect(install).toHaveBeenCalledTimes(2)
  })

  it("retries an interrupted Office upgrade without advancing the old marker", async () => {
    const install = jest
      .fn()
      .mockRejectedValueOnce(new Error("interrupted"))
      .mockResolvedValue({ pluginId: OFFICE_CANDIDATE.id })
    const entry = OFFICE_CANDIDATE
    const { base, marker } = deps({
      catalog: { entries: { "cognia-office": entry } },
      readInstalled: async () => ({ version: "0.1.0", origin: "builtin", bundled: true }),
      installFromDirectory: install,
    })
    marker["cognia-office"] = "0.1.0"
    expect((await seedBundledPlugins(base)).failed["cognia-office"]).toBe("interrupted")
    expect(marker["cognia-office"]).toBe("0.1.0")
    expect((await seedBundledPlugins(base)).seeded).toEqual(["cognia-office"])
    expect(marker["cognia-office"]).toBe(entry.version)
    expect(install).toHaveBeenCalledTimes(2)
  })

  it("installs a frontend runtime package through the same host registration path", async () => {
    const { base, installed, marker } = deps({
      catalog: {
        entries: {
          "office-example": {
            id: "office-example",
            version: "1.0.0",
            files: [
              { path: "plugin.json", bytes: 100, sha256: "a".repeat(64) },
              { path: "dist/index.js", bytes: 100, sha256: "b".repeat(64) },
              { path: "runtime/probe.mjs", bytes: 100, sha256: "c".repeat(64) },
            ],
          },
        },
      },
      readInstalled: async () => undefined,
    })
    const outcome = await seedBundledPlugins(base)
    expect(outcome.seeded).toEqual(["office-example"])
    expect(installed).toEqual([`/Bundle/${STAGED_PLUGIN_ROOT}/office-example`])
    expect(marker).toEqual({ "office-example": "1.0.0" })
  })

  it("never downgrades a newer seed marker", async () => {
    const { base, installed } = deps({ readMarker: () => ({ repowiki: "2.0.0" }) })
    expect((await seedBundledPlugins(base)).upToDate).toEqual(["repowiki"])
    expect(installed).toEqual([])
  })

  it.each([
    { version: "2.0.0", origin: "registry" },
    { version: "0.0.1", origin: "local" },
    { version: "2.0.0", origin: "builtin" },
  ])("preserves an installed package with cleared markers: %j", async (entry) => {
    const { base, installed } = deps({ readInstalled: async () => entry })
    await seedBundledPlugins(base)
    expect(installed).toEqual([])
  })

  it("does not resurrect a removed package when the bundled version advances", async () => {
    const { base, installed } = deps({
      readMarker: () => ({ repowiki: "0.0.1" }),
      readInstalled: async () => undefined,
    })
    await seedBundledPlugins(base)
    expect(installed).toEqual([])
  })

  it("upgrades an older package only when its origin is builtin", async () => {
    const { base, installed } = deps({
      readInstalled: async () => ({ version: "0.0.1", origin: "builtin", bundled: true }),
    })
    await seedBundledPlugins(base)
    expect(installed).toHaveLength(1)
  })

  it("hands the catalog entry to the installer", async () => {
    const seen: Array<{ dir: string; id: string; version: string }> = []
    const { base } = deps({
      installFromDirectory: async (dir, entry) => {
        seen.push({ dir, id: entry.id, version: entry.version })
        return { pluginId: entry.id }
      },
    })
    await seedBundledPlugins(base)
    expect(seen).toEqual([
      { dir: `/Bundle/${STAGED_PLUGIN_ROOT}/repowiki`, id: "cognia-repowiki", version: "0.1.0" },
    ])
  })

  it("installs a staged plugin from the resource tree and records its version", async () => {
    const { base, marker, installed } = deps()
    const outcome = await seedBundledPlugins(base)

    expect(installed).toEqual([`/Bundle/${STAGED_PLUGIN_ROOT}/repowiki`])
    expect(outcome.seeded).toEqual(["repowiki"])
    expect(marker).toEqual({ repowiki: "0.1.0" })
  })

  it("saves the completed copy before origin persistence can be interrupted", async () => {
    const { base, marker } = deps()
    const seen: Record<string, string>[] = []
    base.ensureOrigin = async () => {
      seen.push({ ...marker })
      throw new Error("origin unavailable")
    }
    const result = await seedBundledPlugins(base)
    expect(result.failed).toEqual({ repowiki: "origin unavailable" })
    expect(seen).toEqual([{ repowiki: "0.1.0" }])
  })

  it("does nothing on the next launch when the version is unchanged", async () => {
    const { base, installed } = deps({ readMarker: () => ({ repowiki: "0.1.0" }) })
    const outcome = await seedBundledPlugins(base)

    expect(installed).toEqual([])
    expect(outcome.upToDate).toEqual(["repowiki"])
    expect(outcome.seeded).toEqual([])
  })

  it("re-seeds when the bundled version moves ahead of the marker", async () => {
    const { base, installed } = deps({ readMarker: () => ({ repowiki: "0.0.9" }) })
    const outcome = await seedBundledPlugins(base)

    expect(installed).toHaveLength(1)
    expect(outcome.seeded).toEqual(["repowiki"])
  })

  it("does not re-seed a plugin the user deleted, which is what the marker is for", async () => {
    // The marker names the version, not the presence of the directory. Putting
    // back what somebody deliberately removed, on every launch, is the worse
    // of the two failures.
    const { base, installed } = deps({ readMarker: () => ({ repowiki: "0.1.0" }) })
    await seedBundledPlugins(base)
    expect(installed).toEqual([])
  })

  it("records nothing when the install throws, so the next launch retries", async () => {
    const { base, marker } = deps({
      installFromDirectory: async () => {
        throw new Error("EACCES")
      },
    })
    const outcome = await seedBundledPlugins(base)

    expect(outcome.seeded).toEqual([])
    expect(outcome.failed).toEqual({ repowiki: "EACCES" })
    expect(marker).toEqual({})
  })

  it("records a failure rather than throwing when the resource cannot be resolved", async () => {
    // A dev build that never ran the staging step. The plugin runtime still
    // has to start.
    const { base, marker } = deps({
      resolveResource: async () => {
        throw new Error("resource not found")
      },
    })
    const outcome = await seedBundledPlugins(base)
    expect(outcome.seeded).toEqual([])
    expect(outcome.failed.repowiki).toMatch(/resource not found/u)
    expect(marker).toEqual({})
  })

  it("asks for the directory the staging script writes into the bundle", async () => {
    const asked: string[] = []
    const { base } = deps({
      resolveResource: async (relative) => {
        asked.push(relative)
        return `/Bundle/${relative}`
      },
    })
    await seedBundledPlugins(base)
    expect(asked).toEqual([`${STAGED_PLUGIN_ROOT}/repowiki`])
  })

  it("keeps one plugin's failure from blocking another", async () => {
    const twoEntries = {
      entries: {
        alpha: { id: "a", version: "1.0.0", files: [] },
        beta: { id: "b", version: "1.0.0", files: [] },
      },
    }
    const { base, marker } = deps({
      catalog: twoEntries,
      installFromDirectory: async (dir, entry) => {
        if (dir.endsWith("alpha")) throw new Error("boom")
        return { pluginId: entry.id }
      },
    })
    const outcome = await seedBundledPlugins(base)

    expect(outcome.failed).toEqual({ alpha: "boom" })
    expect(outcome.seeded).toEqual(["beta"])
    expect(marker).toEqual({ beta: "1.0.0" })
  })
})

describe("the seed marker", () => {
  beforeEach(() => window.localStorage.clear())

  it("round-trips through localStorage", () => {
    writeSeedMarker({ repowiki: "0.1.0" })
    expect(readSeedMarker()).toEqual({ repowiki: "0.1.0" })
    expect(window.localStorage.getItem(SEED_MARKER_KEY)).toContain("0.1.0")
  })

  it("treats unreadable or malformed storage as unseeded rather than throwing", () => {
    window.localStorage.setItem(SEED_MARKER_KEY, "{not json")
    expect(readSeedMarker()).toEqual({})

    window.localStorage.setItem(SEED_MARKER_KEY, JSON.stringify(["repowiki"]))
    expect(readSeedMarker()).toEqual({})

    window.localStorage.setItem(SEED_MARKER_KEY, JSON.stringify({ repowiki: 3 }))
    expect(readSeedMarker()).toEqual({})
  })

  it("swallows a storage that refuses to write", () => {
    const refusing = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceeded")
      },
    } as unknown as Storage
    expect(() => writeSeedMarker({ repowiki: "0.1.0" }, refusing)).not.toThrow()
  })
})

describe("the generated catalog", () => {
  it("is the one the production path reads, and it carries RepoWiki", () => {
    // The seeder imports this rather than reading it back out of the resource
    // directory, so a stale or missing catalog is a build failure here rather
    // than a plugin that quietly never appears on a user's machine.
    const catalog = bundledPluginCatalog()
    expect(catalog.entries.repowiki?.id).toBe("cognia-repowiki")
    expect(catalog.entries.repowiki.files.length).toBeGreaterThan(20)
    expect(catalog.entries.repowiki.files.map((f) => f.path)).toContain("plugin.json")
  })
})

describe("seedBundledPluginsOnHost", () => {
  it("installs each staged plugin and records it as shipping with the app", async () => {
    localStorage.removeItem(SEED_MARKER_KEY)
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const outcome = await seedBundledPluginsOnHost()
    const entries = Object.entries(bundledPluginCatalog().entries)
    expect(outcome.seeded).toEqual(entries.map(([directory]) => directory))
    for (const [directory, entry] of entries) {
      // The host refuses a staged tree that is not this catalog entry (PL12).
      expect(invoke).toHaveBeenCalledWith("plugin_install_from_directory", {
        sourceDir: `/Bundle/${STAGED_PLUGIN_ROOT}/${directory}`,
        expectedPluginId: entry.id,
        expectedFiles: entry.files,
      })
      expect(putInstallOrigin).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: entry.id,
          version: entry.version,
          origin: { kind: "builtin" },
        })
      )
    }
  })

  it.each([
    [undefined, undefined],
    ["builtin", "0.1.0"],
    ["builtin", "0.0.9"],
    ["local", "0.1.0"],
  ])(
    "uses the installed package's ownership before an Office upgrade with account origin %s %s",
    async (kind, originVersion) => {
      const { invoke } = jest.requireMock("@tauri-apps/api/core")
      const { putInstallOrigin, getInstallOrigin } = jest.requireMock(
        "@/lib/db/plugin-install-origins"
      )
      const normal = invoke.getMockImplementation()
      const entry = OFFICE_CANDIDATE
      const directory = "cognia-office"
      const previousVersion = "0.1.0"
      let owned = false
      const install = jest.fn()
      invoke.mockImplementation(async (command: string, args?: { expectedPluginId?: string }) => {
        if (command === "plugin_scan_directory")
          return [{ manifest: { id: entry.id, version: previousVersion } }]
        if (command === "plugin_verify_installed_inventory") return owned
        if (command === "plugin_install_from_directory") install(args)
        return normal(command, args)
      })
      const marker = Object.fromEntries(
        Object.entries(bundledPluginCatalog().entries).map(([name, plugin]) => [
          name,
          plugin.version,
        ])
      )
      marker[directory] = previousVersion
      writeSeedMarker(marker)
      putInstallOrigin.mockClear()
      getInstallOrigin.mockResolvedValue(
        kind ? { origin: { kind }, version: originVersion } : undefined
      )
      try {
        expect((await seedBundledPluginsOnHost()).seeded).toEqual([])
        expect(install).not.toHaveBeenCalled()
        expect(putInstallOrigin).not.toHaveBeenCalled()
        expect(readSeedMarker()).toEqual(marker)
        owned = true
        const trusted = await seedBundledPluginsOnHost()
        if (kind === "local") {
          expect(install).not.toHaveBeenCalled()
          expect(putInstallOrigin).not.toHaveBeenCalled()
        } else {
          expect(trusted.seeded).toEqual([directory])
          expect(install).toHaveBeenCalledWith({
            sourceDir: "/Bundle/resources/plugins/cognia-office",
            expectedPluginId: entry.id,
            expectedInstalledVersion: previousVersion,
            expectedFiles: entry.files,
          })
        }
      } finally {
        invoke.mockImplementation(normal)
        getInstallOrigin.mockResolvedValue(undefined)
        localStorage.removeItem(SEED_MARKER_KEY)
      }
    }
  )

  it("recovers the origin after a failed write without copying twice or relabeling user installs", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin, getInstallOrigin } = jest.requireMock(
      "@/lib/db/plugin-install-origins"
    )
    const catalog = bundledPluginCatalog().entries
    const entries = Object.entries(catalog)
    const [directory, target] = entries[0]
    const disk: Array<{ manifest: { id: string; version: string } }> = []
    const origins = new Map()
    const normalInvoke = invoke.getMockImplementation()
    localStorage.removeItem(SEED_MARKER_KEY)
    invoke
      .mockClear()
      .mockImplementation(async (command: string, args?: { expectedPluginId: string }) => {
        if (command === "plugin_scan_directory") return [...disk]
        if (command === "plugin_verify_installed_inventory") return true
        if (command === "plugin_install_from_directory") {
          const manifest = entries.find(([, entry]) => entry.id === args?.expectedPluginId)![1]
          disk.push({ manifest })
        }
        return normalInvoke(command, args)
      })
    putInstallOrigin
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockImplementation(async (record: { pluginId: string }) => {
        origins.set(record.pluginId, record)
      })
    getInstallOrigin.mockImplementation(async (id: string) => origins.get(id))
    try {
      const first = await seedBundledPluginsOnHost()
      expect(first.failed[directory]).toBe("database unavailable")
      expect(first.seeded).not.toContain(directory)
      expect(origins.has(target.id)).toBe(false)
      const second = await seedBundledPluginsOnHost()
      expect(second.failed).toEqual({})
      expect(origins.get(target.id)).toMatchObject({
        origin: { kind: "builtin" },
        version: target.version,
      })
      expect(invoke).toHaveBeenCalledWith("plugin_verify_installed_inventory", {
        pluginId: target.id,
        expectedFiles: target.files,
      })
      expect(disk).toHaveLength(entries.length)
      const local = { origin: { kind: "local" }, version: target.version }
      origins.set(target.id, local)
      await seedBundledPluginsOnHost()
      expect(origins.get(target.id)).toBe(local)
      expect(
        invoke.mock.calls.filter(
          ([command]: string[]) => command === "plugin_verify_installed_inventory"
        )
      ).toHaveLength(1)
      origins.delete(target.id)
      invoke.mockImplementation(async (command: string) => {
        if (command === "plugin_scan_directory") return disk
        if (command === "plugin_verify_installed_inventory") return false
        return normalInvoke(command)
      })
      expect((await seedBundledPluginsOnHost()).failed[directory]).toMatch(/inventory/i)
      expect(origins.has(target.id)).toBe(false)
      disk.shift()
      expect((await seedBundledPluginsOnHost()).failed).toEqual({})
      expect(disk).toHaveLength(entries.length - 1)
    } finally {
      invoke.mockImplementation(normalInvoke)
      putInstallOrigin.mockImplementation(async () => undefined)
      getInstallOrigin.mockImplementation(async () => undefined)
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it("never records a completed native copy or starts another copy in a different account", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const normal = invoke.getMockImplementation()
    const [first] = Object.entries(bundledPluginCatalog().entries)
    const copies: string[] = []
    invoke.mockImplementation(async (command: string, args?: { expectedPluginId: string }) => {
      if (command === "plugin_install_from_directory") {
        copies.push(args!.expectedPluginId)
        activateAccountDatabase("acct_other")
      }
      return normal(command, args)
    })
    localStorage.removeItem(SEED_MARKER_KEY)
    try {
      const outcome = await seedBundledPluginsOnHost()
      expect(putInstallOrigin).not.toHaveBeenCalled()
      expect(copies).toEqual([first[1].id])
      expect(outcome.failed[first[0]]).toMatch(/database/i)
      expect(readSeedMarker()).toEqual({ [first[0]]: first[1].version })
    } finally {
      invoke.mockImplementation(normal)
      clearAccountDatabaseSelection()
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it("keeps a native receipt after the boot has ended but stops issuing new installs", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const normal = invoke.getMockImplementation()
    const [directory, entry] = Object.entries(bundledPluginCatalog().entries)[0]
    let current = true
    const requests: string[] = []
    invoke.mockImplementation(async (command: string, args?: { expectedPluginId: string }) => {
      if (command === "plugin_install_from_directory") {
        requests.push(args!.expectedPluginId)
        current = false
      }
      return normal(command, args)
    })
    localStorage.removeItem(SEED_MARKER_KEY)
    try {
      await seedBundledPluginsOnHost(() => current)
      expect(requests).toEqual([entry.id])
      expect(putInstallOrigin).not.toHaveBeenCalled()
      expect(readSeedMarker()).toEqual({ [directory]: entry.version })
    } finally {
      invoke.mockImplementation(normal)
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it.each(["before-copy", "lost-receipt", "user-install"] as const)(
    "reconciles a rejected native installation on restart (%s)",
    async (outcome) => {
      const { invoke } = jest.requireMock("@tauri-apps/api/core")
      const { getInstallOrigin, putInstallOrigin } = jest.requireMock(
        "@/lib/db/plugin-install-origins"
      )
      const normal = invoke.getMockImplementation()
      const all = Object.entries(bundledPluginCatalog().entries)
      const [directory, entry] = all[0]
      const key = SEED_MARKER_KEY + ".pending"
      let copied = false
      let attempts = 0
      const checks: unknown[] = []
      invoke.mockImplementation(async (command: string, args?: { expectedPluginId?: string }) => {
        if (command === "plugin_scan_directory") {
          return all
            .filter(([name]) => name !== directory || copied)
            .map(([, manifest]) => ({ manifest }))
        }
        if (command === "plugin_install_from_directory") {
          attempts++
          copied = attempts > 1 || outcome !== "before-copy"
          if (attempts === 1) throw new Error("native reply lost")
        }
        if (command === "plugin_verify_installed_inventory") {
          checks.push(args)
          return true
        }
        return normal(command, args)
      })
      localStorage.removeItem(SEED_MARKER_KEY)
      localStorage.removeItem(key)
      putInstallOrigin.mockClear()
      try {
        expect((await seedBundledPluginsOnHost()).failed[directory]).toBe("native reply lost")
        expect(readSeedMarker()).toEqual({})
        expect(putInstallOrigin).not.toHaveBeenCalled()
        if (outcome === "user-install") {
          getInstallOrigin.mockResolvedValueOnce({
            origin: { kind: "registry" },
            version: entry.version,
          })
        }
        const next = await seedBundledPluginsOnHost()
        expect(next.failed).toEqual({})
        expect(attempts).toBe(outcome === "before-copy" ? 2 : 1)
        expect(checks).toEqual(
          outcome === "lost-receipt" ? [{ pluginId: entry.id, expectedFiles: entry.files }] : []
        )
        expect(localStorage.getItem(key)).toBeNull()
        if (outcome === "user-install") {
          expect(putInstallOrigin).not.toHaveBeenCalled()
          expect(readSeedMarker()).toEqual({})
        } else {
          expect(putInstallOrigin).toHaveBeenCalledWith(
            expect.objectContaining({
              pluginId: entry.id,
              version: entry.version,
              origin: { kind: "builtin" },
            })
          )
          expect(readSeedMarker()).toEqual({ [directory]: entry.version })
        }
      } finally {
        invoke.mockImplementation(normal)
        localStorage.removeItem(key)
        localStorage.removeItem(SEED_MARKER_KEY)
      }
    }
  )

  it.each([true, false])(
    "upgrades a verified pending version after a lost reply and another app update (prior seed %s)",
    async (prior) => {
      const { invoke } = jest.requireMock("@tauri-apps/api/core")
      const { getInstallOrigin, putInstallOrigin } = jest.requireMock(
        "@/lib/db/plugin-install-origins"
      )
      const normal = invoke.getMockImplementation()
      const directory = "cognia-office"
      const entry = OFFICE_CANDIDATE
      const key = SEED_MARKER_KEY + ".pending"
      const marker = Object.fromEntries(
        Object.entries(bundledPluginCatalog().entries)
          .filter(([name]) => name !== directory)
          .map(([name, plugin]) => [name, plugin.version])
      )
      if (prior) marker[directory] = "0.0.1"
      writeSeedMarker(marker)
      writeSeedMarker({ [entry.id]: "0.0.2" }, undefined, key)
      getInstallOrigin.mockResolvedValue(
        prior ? { origin: { kind: "builtin" }, version: "0.0.1" } : undefined
      )
      putInstallOrigin.mockClear()
      invoke.mockImplementation(async (command: string, args?: { expectedPluginId?: string }) => {
        if (command === "plugin_scan_directory")
          return [{ manifest: { id: entry.id, version: "0.0.2" } }]
        if (command === "plugin_verify_installed_inventory") return true
        return normal(command, args)
      })
      try {
        const result = await seedBundledPluginsOnHost()
        expect(result.failed).toEqual({})
        expect(result.seeded).toEqual([directory])
        expect(invoke).toHaveBeenCalledWith("plugin_verify_installed_inventory", {
          pluginId: entry.id,
        })
        expect(invoke).toHaveBeenCalledWith("plugin_install_from_directory", {
          sourceDir: "/Bundle/resources/plugins/cognia-office",
          expectedPluginId: entry.id,
          expectedInstalledVersion: "0.0.2",
          expectedFiles: entry.files,
        })
        expect(putInstallOrigin).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginId: entry.id,
            version: entry.version,
            origin: { kind: "builtin" },
          })
        )
        expect(readSeedMarker()[directory]).toBe(entry.version)
        expect(localStorage.getItem(key)).toBeNull()
      } finally {
        invoke.mockImplementation(normal)
        getInstallOrigin.mockResolvedValue(undefined)
        localStorage.removeItem(key)
        localStorage.removeItem(SEED_MARKER_KEY)
      }
    }
  )

  it("recovers an interrupted native copy only after verifying its exact installed inventory", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const normal = invoke.getMockImplementation()
    const all = Object.entries(bundledPluginCatalog().entries)
    const [directory, entry] = all[0]
    const key = SEED_MARKER_KEY + ".pending"
    let interruption: string | null = null
    let copied = false
    let verified = false
    invoke.mockImplementation(async (command: string, args?: { expectedPluginId?: string }) => {
      if (command === "plugin_scan_directory") {
        return all
          .filter(([name]) => name !== directory || copied)
          .map(([, manifest]) => ({ manifest }))
      }
      if (command === "plugin_install_from_directory") {
        copied = true
        interruption = localStorage.getItem(key)
      }
      if (command === "plugin_verify_installed_inventory") return verified
      return normal(command, args)
    })
    localStorage.removeItem(SEED_MARKER_KEY)
    try {
      expect((await seedBundledPluginsOnHost()).seeded).toEqual([directory])
      expect(interruption).not.toBeNull()
      expect(localStorage.getItem(key)).toBeNull()
      localStorage.removeItem(SEED_MARKER_KEY)
      localStorage.setItem(key, interruption!)
      putInstallOrigin.mockClear()
      const { getInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
      getInstallOrigin.mockRejectedValueOnce(new Error("read unavailable"))
      expect((await seedBundledPluginsOnHost()).failed[directory]).toBe("read unavailable")
      expect(localStorage.getItem(key)).toBe(interruption)
      expect((await seedBundledPluginsOnHost()).failed[directory]).toMatch(/inventory/i)
      expect(putInstallOrigin).not.toHaveBeenCalled()
      expect(readSeedMarker()).toEqual({})
      verified = true
      putInstallOrigin.mockRejectedValueOnce(new Error("unavailable"))
      expect((await seedBundledPluginsOnHost()).failed[directory]).toBe("unavailable")
      expect((await seedBundledPluginsOnHost()).failed).toEqual({})
      expect(putInstallOrigin).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: entry.id,
          version: entry.version,
          origin: { kind: "builtin" },
        })
      )
      expect(readSeedMarker()).toEqual({ [directory]: entry.version })
      expect(localStorage.getItem(key)).toBeNull()
      expect(
        invoke.mock.calls.filter(
          ([command]: string[]) => command === "plugin_install_from_directory"
        )
      ).toHaveLength(1)
    } finally {
      invoke.mockImplementation(normal)
      localStorage.removeItem(key)
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it("rechecks a lost native receipt even with a stale matching builtin origin", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin, getInstallOrigin } = jest.requireMock(
      "@/lib/db/plugin-install-origins"
    )
    const normal = invoke.getMockImplementation()
    const all = Object.entries(bundledPluginCatalog().entries)
    const [directory, entry] = all[0]
    const key = SEED_MARKER_KEY + ".pending"
    localStorage.removeItem(SEED_MARKER_KEY)
    writeSeedMarker({ [entry.id]: entry.version }, undefined, key)
    invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === "plugin_scan_directory") return all.map(([, manifest]) => ({ manifest }))
      if (command === "plugin_verify_installed_inventory") return false
      return normal(command, ...args)
    })
    getInstallOrigin.mockImplementation(async (id: string) =>
      id === entry.id ? { origin: { kind: "builtin" }, version: entry.version } : undefined
    )
    try {
      const outcome = await seedBundledPluginsOnHost()
      expect(outcome.failed[directory]).toMatch(/inventory/i)
      expect(putInstallOrigin).not.toHaveBeenCalled()
      expect(readSeedMarker()).toEqual({})
      expect(readSeedMarker(undefined, key)).toEqual({ [entry.id]: entry.version })
    } finally {
      invoke.mockImplementation(normal)
      getInstallOrigin.mockResolvedValue(undefined)
      localStorage.removeItem(key)
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it("leaves an unrecorded copy alone without a marker or known origin", async () => {
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const normal = invoke.getMockImplementation()
    const all = Object.entries(bundledPluginCatalog().entries)
    invoke.mockImplementation(async (command: string, ...args: unknown[]) =>
      command === "plugin_scan_directory"
        ? all.map(([, manifest]) => ({ manifest }))
        : normal(command, ...args)
    )
    localStorage.removeItem(SEED_MARKER_KEY)
    try {
      const outcome = await seedBundledPluginsOnHost()
      expect(outcome.upToDate).toEqual(all.map(([directory]) => directory))
      expect(putInstallOrigin).not.toHaveBeenCalled()
      expect(invoke).not.toHaveBeenCalledWith("plugin_install_from_directory", expect.anything())
      expect(readSeedMarker()).toEqual({})
    } finally {
      invoke.mockImplementation(normal)
    }
  })

  it("respects a removal while awaiting the bundled directory and can seed on a subsequent explicit restore", async () => {
    const { resolveResource } = jest.requireMock("@tauri-apps/api/path")
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    const [directory, entry] = Object.entries(bundledPluginCatalog().entries)[0]
    const { removedPlugins } = usePluginStore.getState()
    resolveResource.mockImplementationOnce(async (relative: string) => {
      usePluginStore.setState({ removedPlugins: { ...removedPlugins, [entry.id]: true } })
      return "/Bundle/" + relative
    })
    localStorage.removeItem(SEED_MARKER_KEY)
    try {
      const first = await seedBundledPluginsOnHost()
      expect(first.seeded).not.toContain(directory)
      expect(invoke).not.toHaveBeenCalledWith(
        "plugin_install_from_directory",
        expect.objectContaining({ expectedPluginId: entry.id })
      )
      expect(putInstallOrigin).not.toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: entry.id })
      )
      expect(readSeedMarker()[directory]).toBeUndefined()
      expect((await seedBundledPluginsOnHost()).seeded).toEqual([])
      usePluginStore.setState({ removedPlugins })
      expect((await seedBundledPluginsOnHost()).seeded).toEqual([directory])
    } finally {
      usePluginStore.setState({ removedPlugins })
      localStorage.removeItem(SEED_MARKER_KEY)
    }
  })

  it("records neither marker nor origin when the host installs another plugin (PL12)", async () => {
    localStorage.removeItem(SEED_MARKER_KEY)
    const { invoke } = jest.requireMock("@tauri-apps/api/core")
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    putInstallOrigin.mockClear()
    invoke.mockImplementation(async (command: string) =>
      command === "plugin_scan_directory"
        ? []
        : command === "plugin_get_directory"
          ? "/plugins"
          : command === "plugin_install_from_directory"
            ? { pluginId: "someone.else", warnings: [] }
            : undefined
    )
    const outcome = await seedBundledPluginsOnHost()
    expect(outcome.seeded).toEqual([])
    expect(Object.values(outcome.failed).every((m) => /installed as "someone\.else"/.test(m))).toBe(
      true
    )
    expect(putInstallOrigin).not.toHaveBeenCalled()
    expect(localStorage.getItem(SEED_MARKER_KEY)).toBeNull()
    expect(localStorage.getItem(SEED_MARKER_KEY + ".pending")).toBeNull()
  })
})
