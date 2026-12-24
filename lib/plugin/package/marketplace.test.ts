/**
 * PluginMarketplace Tests
 */

import { PluginInstallCancelledError } from "../lifecycle/install-cancellation"
import {
  LocalPluginSource,
  PluginMarketplace,
  getPluginMarketplace,
  resetPluginMarketplace,
  usePluginMarketplace,
} from "./marketplace"

const mockRegisterRegistryInstall = jest.fn(
  async (stage: () => Promise<{ manifest: unknown; pluginId: string }>) => {
    const staged = await stage()
    return {
      manifest: staged.manifest,
      path: `/plugins/${staged.pluginId}`,
      source: "marketplace",
      status: "installed",
    }
  }
)
jest.mock("../core/manager", () => ({
  getPluginManager: () => ({ installPluginFromRegistry: mockRegisterRegistryInstall }),
}))

// Mock fetch
global.fetch = jest.fn()
const mockFetch = global.fetch as jest.Mock

// Mock proxyFetch to delegate to global.fetch
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: unknown[]) =>
    (global.fetch as jest.MockedFunction<typeof fetch>)(...(args as Parameters<typeof fetch>)),
}))

jest.mock("@/lib/native/utils", () => ({
  isTauri: jest.fn(() => false),
}))

jest.mock("@tauri-apps/plugin-fs", () => ({
  exists: jest.fn(),
  readDir: jest.fn(),
  readTextFile: jest.fn(),
}))

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("../security/signature", () => ({
  getPluginSignatureVerifier: jest.fn(),
}))

jest.mock("@/lib/db/plugin-install-origins", () => ({
  putInstallOrigin: jest.fn(async () => undefined),
}))
jest.mock("../contracts/diagnostics-store", () => ({
  recordSilentFailure: jest.fn(),
}))

const { isTauri } = jest.requireMock("@/lib/native/utils") as {
  isTauri: jest.Mock
}
const { exists, readDir, readTextFile } = jest.requireMock("@tauri-apps/plugin-fs") as {
  exists: jest.Mock
  readDir: jest.Mock
  readTextFile: jest.Mock
}
const { invoke: mockInvoke } = jest.requireMock("@tauri-apps/api/core") as {
  invoke: jest.Mock
}
const { getPluginSignatureVerifier: mockGetSignatureVerifier } = jest.requireMock(
  "../security/signature"
) as {
  getPluginSignatureVerifier: jest.Mock
}
const { recordSilentFailure: mockRecordSilentFailure } = jest.requireMock(
  "../contracts/diagnostics-store"
) as {
  recordSilentFailure: jest.Mock
}

const REGISTRY_URL = "https://registry.example/api/v1"

describe("PluginMarketplace", () => {
  let marketplace: PluginMarketplace

  beforeEach(() => {
    resetPluginMarketplace()
    marketplace = new PluginMarketplace({ registryUrl: REGISTRY_URL })
    jest.clearAllMocks()
    isTauri.mockReturnValue(false)
    exists.mockResolvedValue(false)
    readDir.mockResolvedValue([])
    readTextFile.mockResolvedValue("")
  })

  describe("LocalPluginSource", () => {
    it("scans a local plugin directory and returns normalized registry entries", async () => {
      isTauri.mockReturnValue(true)
      exists.mockResolvedValue(true)
      readDir.mockResolvedValue([{ name: "local-one", isDirectory: true, isFile: false }])
      readTextFile.mockResolvedValue(
        JSON.stringify({
          id: "local-one",
          name: "Local One",
          version: "1.2.0",
          description: "Local plugin",
          type: "frontend",
          capabilities: ["tools"],
          main: "index.ts",
          author: { name: "Local Author" },
        })
      )

      const source = new LocalPluginSource()
      const results = await source.scan("D:/Plugins")

      expect(results).toHaveLength(1)
      expect(results[0]).toEqual(
        expect.objectContaining({
          id: "local-one",
          name: "Local One",
          version: "1.2.0",
          latestVersion: "1.2.0",
          source: "local",
        })
      )
      expect(results[0].descriptor?.resolvedPath).toContain("local-one")
      expect(readTextFile).toHaveBeenCalledWith("D:/Plugins/local-one/plugin.json")
    })

    it("resolves plugin-relative icon assets for local plugin entries", async () => {
      isTauri.mockReturnValue(true)
      exists.mockImplementation(
        async (path: string) =>
          path !== "D:/Plugins/local-one/manifest.json" &&
          path !== "D:/Plugins/local-one/package.json"
      )
      readDir.mockResolvedValue([{ name: "local-one", isDirectory: true, isFile: false }])
      readTextFile.mockResolvedValue(
        JSON.stringify({
          id: "local-one",
          name: "Local One",
          version: "1.2.0",
          description: "Local plugin",
          type: "frontend",
          capabilities: ["tools"],
          icon: "assets/icon.svg",
          main: "index.ts",
          author: { name: "Local Author" },
        })
      )

      const source = new LocalPluginSource()
      const results = await source.scan("D:/Plugins")

      expect(results[0].icon).toBe("assets/icon.svg")
      expect(results[0].resolvedIcon).toEqual(
        expect.objectContaining({
          kind: "image",
          transport: "file",
          src: "D:/Plugins/local-one/assets/icon.svg",
        })
      )
    })

    it("skips invalid local manifests without failing the full scan", async () => {
      isTauri.mockReturnValue(true)
      exists.mockResolvedValue(true)
      readDir.mockResolvedValue([{ name: "bad-plugin", isDirectory: true, isFile: false }])
      readTextFile.mockResolvedValue("{ invalid json")

      const source = new LocalPluginSource()
      const results = await source.scan("D:/Plugins")

      expect(results).toEqual([])
    })
  })

  describe("Plugin Search", () => {
    it("should search plugins by query", async () => {
      const mockResults = {
        plugins: [{ id: "chat-plugin", name: "Chat Enhancement", version: "1.0.0" }],
        total: 1,
        hasMore: false,
      }

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResults),
      })

      const result = await marketplace.searchPlugins({ query: "chat" })

      expect(mockFetch).toHaveBeenCalled()
      expect(result.plugins).toHaveLength(1)
      expect(result.total).toBe(1)
    })

    it("should search with category filter", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ plugins: [], total: 0, hasMore: false }),
      })

      await marketplace.searchPlugins({
        query: "test",
        category: "productivity",
      })

      const calledUrl = mockFetch.mock.calls[0][0] as string
      expect(calledUrl).toContain("category=productivity")
    })

    it("asks once for a search several views want at the same time", async () => {
      let answer!: (value: unknown) => void
      mockFetch.mockReturnValue(new Promise((resolve) => (answer = resolve)))
      const both = Promise.all([
        marketplace.searchPluginsStrict({ query: "chat" }),
        marketplace.searchPluginsStrict({ query: "chat" }),
      ])
      answer({ ok: true, json: async () => ({ plugins: [{ id: "a" }], total: 1 }) })
      const [first, second] = await both
      expect(first).toBe(second)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it.each([
      ["the registry's own answer", { total: 9, has_more: false }, undefined, false],
      ["the total when the registry says nothing else", { total: 3 }, undefined, true],
      ["the total past an offset", { total: 3 }, 2, false],
    ])("reads hasMore from %s", async (_label, paging, offset, hasMore) => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ plugins: [{ id: "a" }], ...paging }),
      })
      expect((await marketplace.searchPluginsStrict({ offset })).hasMore).toBe(hasMore)
    })

    it("should handle search errors gracefully", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network error"))

      const consoleSpy = jest.spyOn(console, "error").mockImplementation()
      const result = await marketplace.searchPlugins({ query: "test" })

      expect(result.plugins).toEqual([])
      expect(result.total).toBe(0)

      consoleSpy.mockRestore()
    })
  })

  describe("Featured Plugins", () => {
    it("should fetch featured plugins", async () => {
      const mockPlugins = {
        plugins: [
          { id: "plugin-1", name: "Plugin 1", version: "1.0.0" },
          { id: "plugin-2", name: "Plugin 2", version: "2.0.0" },
        ],
        total: 2,
        hasMore: false,
      }

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPlugins),
      })

      const result = await marketplace.getFeaturedPlugins()

      expect(mockFetch).toHaveBeenCalled()
      expect(result).toHaveLength(2)
    })
  })

  describe("Plugin Details", () => {
    it("distinguishes cached failures from missing plugins during update checks", async () => {
      mockFetch
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ ok: false, status: 503 })
        .mockResolvedValueOnce({ ok: false, status: 404 })
      for (const id of ["offline", "unavailable"]) {
        expect(await marketplace.getPlugin(id)).toBeNull()
        await expect(marketplace.getPlugin(id, { strict: true })).rejects.toThrow()
      }
      expect(await marketplace.getPlugin("absent", { strict: true })).toBeNull()
      expect(await marketplace.getPlugin("absent", { strict: true })).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
    it("should fetch plugin details", async () => {
      const mockPlugin = {
        id: "test-plugin",
        name: "Test Plugin",
        version: "1.0.0",
        description: "A test plugin",
      }

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPlugin),
      })

      const result = await marketplace.getPlugin("test-plugin")

      expect(result).toBeDefined()
      expect(result?.id).toBe("test-plugin")
    })

    it("should return null for non-existent plugin", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
      })

      const result = await marketplace.getPlugin("non-existent")

      expect(result).toBeNull()
    })
  })

  describe("Version Management", () => {
    it("should fetch available versions", async () => {
      const mockVersions = [
        { version: "1.0.0", publishedAt: new Date(), downloadUrl: "url1" },
        { version: "1.1.0", publishedAt: new Date(), downloadUrl: "url2" },
      ]

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockVersions),
      })

      const result = await marketplace.getVersions("test-plugin")

      expect(result).toHaveLength(2)
      expect(result[0].version).toBe("1.0.0")
    })

    it.each([
      ["camelCase", { publicKey: "key" }],
      ["snake_case", { public_key: "key" }],
    ])("keeps the checksum, signature and key an install verifies (%s)", async (_style, key) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve([
            { version: "1.0.0", downloadUrl: "url", checksum: "sum", signature: "sig", ...key },
          ]),
      })
      const [version] = await marketplace.getVersions("test-plugin")
      expect(version).toMatchObject({ checksum: "sum", signature: "sig", publicKey: "key" })
    })

    it("should return empty array on error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network error"))

      const consoleSpy = jest.spyOn(console, "error").mockImplementation()
      const result = await marketplace.getVersions("test-plugin")

      expect(result).toEqual([])

      consoleSpy.mockRestore()
    })
  })

  describe("Categories", () => {
    it("should fetch categories", async () => {
      const mockCategories = [
        { id: "productivity", name: "Productivity", count: 10 },
        { id: "ai", name: "AI", count: 5 },
      ]

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockCategories),
      })

      const result = await marketplace.getCategories()

      expect(result).toHaveLength(2)
      expect(result[0].id).toBe("productivity")
    })
  })

  describe("Dependency Resolution", () => {
    it("should resolve plugin dependencies", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            id: "main-plugin",
            manifest: { dependencies: {} },
          }),
      })

      const result = await marketplace.resolveDependencies("main-plugin")

      expect(result.resolved).toBeDefined()
      expect(result.missing).toBeDefined()
    })

    it("should report missing plugin", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
      })

      const result = await marketplace.resolveDependencies("non-existent")

      expect(result.resolved).toBe(false)
      expect(result.missing).toContain("non-existent")
    })
  })

  describe("Installation", () => {
    it("should install plugin with progress callback", async () => {
      const progressUpdates: string[] = []

      // Setup progress listener
      marketplace.onInstallProgress("test-plugin", (progress) => {
        progressUpdates.push(progress.stage)
      })

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: "test-plugin", manifest: {} }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve([{ version: "1.0.0", downloadUrl: "url" }]),
        })

      const result = await marketplace.installPlugin("test-plugin")

      expect(result.success).toBe(false)
      expect(result.errorCategory).toBe("unsupported_env")
      expect(progressUpdates).toContain("error")
    })

    it("should emit error progress events in web environment", async () => {
      const stages: string[] = []

      marketplace.onInstallProgress("web-plugin", (progress) => {
        stages.push(progress.stage)
      })

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: "web-plugin", name: "Web Plugin", manifest: {} }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve([{ version: "1.0.0", downloadUrl: "url" }]),
        })

      await marketplace.installPlugin("web-plugin")

      // Web environment: install/update is blocked without desktop runtime.
      expect(stages).toContain("error")
      expect(stages).not.toContain("complete")
    })

    it.each([
      [
        "refuses a version the registry publishes with another checksum than a cogpack pinned",
        "b".repeat(64),
        "validation",
      ],
      [
        "accepts a version the registry publishes with the pinned checksum, in any letter case",
        "A".repeat(64),
        "unsupported_env",
      ],
    ])("%s", async (_label, published, category) => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: "pinned-plugin", name: "Pinned", manifest: {} }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve([{ version: "1.0.0", downloadUrl: "url", checksum: published }]),
        })
      const result = await marketplace.installPlugin("pinned-plugin", "1.0.0", {
        installDependencies: false,
        expectedChecksum: "a".repeat(64),
      })
      expect(result).toMatchObject({ success: false, errorCategory: category })
      if (category === "validation") {
        expect(result.error).toContain(`not the pinned ${"a".repeat(64)}`)
        expect(result.retryable).toBe(false)
      }
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_stage_version", expect.anything())
    })

    describe("Signature verification (ADR 0016 P0-3)", () => {
      const goodPluginPayload = {
        id: "trusted-plugin",
        name: "Trusted Plugin",
        manifest: {
          id: "trusted-plugin",
          name: "Trusted Plugin",
          description: "A registry installation fixture",
          version: "1.0.0",
          type: "frontend",
          capabilities: [],
          main: "index.js",
          author: { name: "Test" },
        },
      }

      const seedDesktopFetches = () => {
        mockFetch
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve(goodPluginPayload),
          })
          // getVersions in desktop mode falls back to fetch only when invoke
          // rejects, but the install path also calls getVersions through fetch
          // first via `plugin.manifest`. Stub the versions endpoint just in
          // case the implementation walks fetch.
          .mockResolvedValue({
            ok: true,
            json: () => Promise.resolve([{ version: "1.0.0", downloadUrl: "url" }]),
          })
      }

      beforeEach(() => {
        isTauri.mockReturnValue(true)
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_marketplace_versions") {
            return [{ version: "1.0.0", downloadUrl: "url" }]
          }
          if (cmd === "plugin_get_directory") {
            return "/plugins"
          }
          if (cmd === "plugin_stage_version") {
            return {
              transactionId: "00000000-0000-4000-8000-000000000001",
              pluginId: "trusted-plugin",
              version: "1.0.0",
              stagedPath: "/staging/trusted-plugin",
              manifest: goodPluginPayload.manifest,
              sizeBytes: 10,
            }
          }
          if (cmd === "plugin_discard_staged_update") return undefined
          throw new Error(`unexpected invoke: ${cmd}`)
        })
      })

      it.each([undefined, "1.0.0"])(
        "registers the selected registry version before completing (%s)",
        async (version) => {
          seedDesktopFetches()
          mockGetSignatureVerifier.mockReturnValue({
            verify: jest.fn(async () => ({ valid: true, warnings: [] })),
            getConfig: () => ({ requireSignatures: false }),
          })
          expect((await marketplace.installPlugin("trusted-plugin", version)).success).toBe(true)
          expect(mockRegisterRegistryInstall).toHaveBeenCalledTimes(1)
          expect(mockInvoke).toHaveBeenCalledWith(
            "plugin_stage_version",
            expect.objectContaining({ version: "1.0.0" })
          )
          expect(mockInvoke).not.toHaveBeenCalledWith("plugin_install", expect.anything())
        }
      )

      it("(a) valid signature + toggle on → install succeeds", async () => {
        seedDesktopFetches()
        const verify = jest.fn().mockResolvedValue({
          valid: true,
          pluginId: "trusted-plugin",
          version: "1.0.0",
          warnings: [],
        })
        mockGetSignatureVerifier.mockReturnValue({
          verify,
          getConfig: () => ({ requireSignatures: false }),
        })

        const result = await marketplace.installPlugin("trusted-plugin", "1.0.0")

        if (!result.success) console.warn("install failed:", result.error)
        expect(verify).not.toHaveBeenCalled()
        expect(mockRegisterRegistryInstall).toHaveBeenCalledTimes(1)
        expect(result.success).toBe(true)
        expect(mockRecordSilentFailure).not.toHaveBeenCalled()
        // ADR-0209: the registry and exact version are recorded as the origin.
        expect(
          jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginId: "trusted-plugin",
            version: "1.0.0",
            origin: expect.objectContaining({ kind: "registry", version: "1.0.0" }),
          })
        )
      })

      it("hands the caller's abort signal to the manager's transaction", async () => {
        seedDesktopFetches()
        const { signal } = new AbortController()
        await marketplace.installPlugin("trusted-plugin", "1.0.0", {
          installDependencies: false,
          config: { token: "x" },
          signal,
        })
        expect(mockRegisterRegistryInstall).toHaveBeenCalledWith(
          expect.any(Function),
          { token: "x" },
          { signal }
        )
      })

      it("says when an install ended because its caller cancelled it", async () => {
        seedDesktopFetches()
        mockRegisterRegistryInstall.mockRejectedValueOnce(
          new PluginInstallCancelledError("stopped")
        )
        await expect(
          marketplace.installPlugin("trusted-plugin", "1.0.0", { installDependencies: false })
        ).resolves.toMatchObject({ success: false, cancelled: true })
      })

      it("reports an install aborted before its commit as failed", async () => {
        seedDesktopFetches()
        mockRegisterRegistryInstall.mockRejectedValueOnce(new Error("stopped by the user"))
        const result = await marketplace.installPlugin("trusted-plugin", "1.0.0")
        expect(result).toMatchObject({ success: false, error: "stopped by the user" })
      })

      it("(b) invalid signature + toggle on → install rejects with signature_invalid", async () => {
        seedDesktopFetches()
        const verify = jest.fn().mockResolvedValue({
          valid: false,
          pluginId: "trusted-plugin",
          version: "1.0.0",
          reason: "Cryptographic verification failed",
          warnings: [],
        })
        mockGetSignatureVerifier.mockReturnValue({
          verify,
          getConfig: () => ({ requireSignatures: false }),
        })

        mockRegisterRegistryInstall.mockRejectedValueOnce(
          new Error("Signature verification failed: Cryptographic verification failed")
        )
        const result = await marketplace.installPlugin("trusted-plugin", "1.0.0")

        expect(result.success).toBe(false)
        expect(result.errorCategory).toBe("signature_invalid")
        expect(result.retryable).toBe(false)
        expect(result.error).toContain("Cryptographic verification failed")
      })

      it("(c) valid + warnings (signature toggle off / unsigned bundle) → install proceeds + records bypass", async () => {
        seedDesktopFetches()
        const verify = jest.fn().mockResolvedValue({
          valid: true,
          pluginId: "trusted-plugin",
          version: "1.0.0",
          warnings: ["Plugin is not signed"],
        })
        mockGetSignatureVerifier.mockReturnValue({
          verify,
          getConfig: () => ({ requireSignatures: false }),
        })

        const result = await marketplace.installPlugin("trusted-plugin", "1.0.0")

        expect(result.success).toBe(true)
        // Signature policy diagnostics belong to the transactional manager.
        expect(mockRegisterRegistryInstall).toHaveBeenCalledTimes(1)
      })

      it("(d) forwards the signature policy + integrity claims to the host download", async () => {
        seedDesktopFetches()
        const verify = jest.fn().mockResolvedValue({
          valid: true,
          pluginId: "trusted-plugin",
          version: "1.0.0",
          warnings: [],
        })
        // Policy requires signatures — the host must receive requireSignature:true
        // so an unsigned archive is rejected in Rust before unpacking.
        mockGetSignatureVerifier.mockReturnValue({
          verify,
          getConfig: () => ({ requireSignatures: true }),
        })

        await marketplace.installPlugin("trusted-plugin", "1.0.0")

        const downloadCall = mockInvoke.mock.calls.find(([cmd]) => cmd === "plugin_stage_version")
        expect(downloadCall).toBeDefined()
        expect(downloadCall?.[1]).toEqual(
          expect.objectContaining({
            pluginId: "trusted-plugin",
            version: "1.0.0",
            requireSignature: true,
          })
        )
      })
    })
  })

  describe("Update checks", () => {
    it("reports updates when a local source has a newer version than the installed plugin", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            id: "local-plugin",
            name: "Local Plugin",
            description: "Local plugin",
            version: "1.0.0",
            latestVersion: "1.1.0",
            downloads: 0,
            rating: 0,
            ratingCount: 0,
            tags: [],
            categories: [],
            manifest: {
              id: "local-plugin",
              name: "Local Plugin",
              version: "1.1.0",
              description: "Local plugin",
              type: "frontend",
              capabilities: ["tools"],
              main: "index.ts",
            },
            publishedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            verified: false,
            featured: false,
          }),
      })

      const updates = await marketplace.checkForUpdates([{ id: "local-plugin", version: "1.0.0" }])

      expect(updates).toEqual([
        {
          id: "local-plugin",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
        },
      ])

      // M03: An older marketplace version must not be reported as an update.
      const downgrades = await marketplace.checkForUpdates([
        { id: "local-plugin", version: "2.0.0" },
      ])
      expect(downgrades).toEqual([])
    })
  })

  describe("Cache", () => {
    it("should cache API responses", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: "cached-plugin", name: "Cached" }),
      })

      // First call hits API
      await marketplace.getPlugin("cached-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Second call should use cache (no additional fetch)
      await marketplace.getPlugin("cached-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it("should clear cache", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: "cached-plugin", name: "Cached" }),
      })

      await marketplace.getPlugin("cached-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(1)

      marketplace.clearCache()

      await marketplace.getPlugin("cached-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it("does not cache an answer requested before the cache was cleared", async () => {
      let answer!: (value: unknown) => void
      mockFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      const before = marketplace.searchPluginsStrict({ query: "" })
      marketplace.clearCache()
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ plugins: [{ id: "new" }], total: 1 }),
      })
      // A search after the clear does not join the older one either.
      const after = await marketplace.searchPluginsStrict({ query: "" })
      answer({ ok: true, json: async () => ({ plugins: [{ id: "old" }], total: 1 }) })
      await before
      const cached = await marketplace.searchPluginsStrict({ query: "" })
      expect([after, cached].map((result) => result.plugins[0].id)).toEqual(["new", "new"])
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it("negative-caches getPlugin network failures so repeated checks don't re-fetch", async () => {
      mockFetch.mockRejectedValue(new Error("Failed to fetch"))

      expect(await marketplace.getPlugin("offline-plugin")).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // A second lookup within the negative-cache window short-circuits — this
      // is what stops "Check for updates" from re-hitting the registry (and
      // re-logging) once per installed plugin, every check.
      expect(await marketplace.getPlugin("offline-plugin")).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it("negative-caches getPlugin 404s", async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 404 })

      expect(await marketplace.getPlugin("missing")).toBeNull()
      expect(await marketplace.getPlugin("missing")).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it("re-fetches a previously-failed getPlugin after clearCache", async () => {
      mockFetch.mockRejectedValue(new Error("Failed to fetch"))

      await marketplace.getPlugin("offline-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(1)

      marketplace.clearCache()

      await marketplace.getPlugin("offline-plugin")
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe("Popular and Recent Plugins", () => {
    it("should fetch popular plugins", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ plugins: [{ id: "popular" }], total: 1, hasMore: false }),
      })

      const result = await marketplace.getPopularPlugins(5)

      const calledUrl = mockFetch.mock.calls[0][0] as string
      expect(calledUrl).toContain("sort=downloads")
      expect(result).toHaveLength(1)
    })

    it("should fetch recent plugins", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ plugins: [{ id: "recent" }], total: 1, hasMore: false }),
      })

      const result = await marketplace.getRecentPlugins(5)

      const calledUrl = mockFetch.mock.calls[0][0] as string
      expect(calledUrl).toContain("sort=updated")
      expect(result).toHaveLength(1)
    })
  })

  describe("Transactional update staging", () => {
    const version = {
      version: "2.0.0",
      publishedAt: new Date(),
      downloadUrl: "https://registry.example/acme-2.0.0.tar.gz",
      checksum: "ab".repeat(32),
      signature: "signature",
      publicKey: "public-key",
    }

    beforeEach(() => {
      isTauri.mockReturnValue(true)
      mockGetSignatureVerifier.mockReturnValue({
        getConfig: () => ({ requireSignatures: true }),
      })
    })

    it("stages without committing and forwards every integrity claim", async () => {
      mockInvoke.mockResolvedValueOnce({
        transactionId: "123e4567-e89b-42d3-a456-426614174000",
        pluginId: "acme",
        version: "2.0.0",
        stagedPath: "/host-state/update-transactions/acme/package",
        manifest: {
          id: "acme",
          name: "Acme",
          version: "2.0.0",
          description: "Acme plugin",
          type: "frontend",
          capabilities: [],
          main: "index.js",
        },
        sizeBytes: 1024,
      })

      await expect(marketplace.stagePluginUpdate("acme", version)).resolves.toMatchObject({
        pluginId: "acme",
        version: "2.0.0",
      })
      expect(mockInvoke).toHaveBeenCalledWith("plugin_stage_version", {
        pluginId: "acme",
        version: "2.0.0",
        downloadUrl: version.downloadUrl,
        checksum: version.checksum,
        signatureHex: version.signature,
        publicKeyHex: version.publicKey,
        requireSignature: true,
      })
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "plugin_commit_staged_update")
      ).toBe(false)
    })

    it("rejects and discards a staged package whose public manifest is invalid", async () => {
      mockInvoke
        .mockResolvedValueOnce({
          transactionId: "123e4567-e89b-42d3-a456-426614174000",
          pluginId: "acme",
          version: "2.0.0",
          stagedPath: "/host-state/update-transactions/acme/package",
          manifest: { id: "acme", version: "2.0.0" },
          sizeBytes: 1024,
        })
        .mockResolvedValueOnce(undefined)

      await expect(marketplace.stagePluginUpdate("acme", version)).rejects.toThrow(
        "Staged plugin manifest is invalid"
      )
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_discard_staged_update", {
        pluginId: "acme",
        transactionId: "123e4567-e89b-42d3-a456-426614174000",
      })
    })
  })

  describe("a build without a registry", () => {
    beforeEach(() => {
      delete process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL
      marketplace = new PluginMarketplace()
      mockFetch.mockReset()
    })

    it("answers that it lists nothing, without asking any host", async () => {
      isTauri.mockReturnValue(true)
      expect(marketplace.getRegistryUrl()).toBeNull()
      await expect(marketplace.searchPluginsStrict({ query: "pdf" })).resolves.toEqual({
        plugins: [],
        total: 0,
        hasMore: false,
      })
      await expect(marketplace.getPlugin("acme.pdf", { strict: true })).resolves.toBeNull()
      await expect(marketplace.getVersions("acme.pdf", { strict: true })).resolves.toEqual([])
      await expect(marketplace.getCategories()).resolves.toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("refuses an install and says why", async () => {
      isTauri.mockReturnValue(true)
      await expect(marketplace.installPlugin("acme.pdf")).resolves.toEqual({
        success: false,
        error: "This build has no plugin registry to install from",
        errorCategory: "unsupported_env",
        retryable: false,
      })
    })
  })

  describe("Singleton", () => {
    it("should return the same instance", () => {
      const instance1 = getPluginMarketplace()
      const instance2 = getPluginMarketplace()

      expect(instance1).toBe(instance2)
    })

    it("should reset singleton on reset call", () => {
      const instance1 = getPluginMarketplace()
      resetPluginMarketplace()
      const instance2 = getPluginMarketplace()

      expect(instance1).not.toBe(instance2)
    })

    it("should provide hook for accessing marketplace", () => {
      const result = usePluginMarketplace()
      expect(result).toBeInstanceOf(PluginMarketplace)
    })
  })
})
