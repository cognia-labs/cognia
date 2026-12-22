/**
 * @jest-environment jsdom
 */

let tauri = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => tauri }))
const getPlugin = jest.fn()
jest.mock("@/lib/db/plugins", () => ({ getPlugin: (id: string) => getPlugin(id) }))
const fetchGithubPluginPreview = jest.fn()
jest.mock("@/lib/plugin/package/github-source", () => ({
  fetchGithubPluginPreview: (ref: unknown) => fetchGithubPluginPreview(ref),
}))
const manager = {
  installPluginFromGithub: jest.fn(),
  installWasmPluginFromUrl: jest.fn(),
  installWasmPluginFromGit: jest.fn(),
}
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => manager }))
const marketplace = {
  getRegistryUrl: jest.fn(),
  getPlugin: jest.fn(),
  getVersions: jest.fn(),
  installPlugin: jest.fn(),
  stagePluginUpdate: jest.fn(),
  discardStagedPluginUpdate: jest.fn(async (_staged: unknown) => undefined),
}
jest.mock("@/lib/plugin/package/marketplace", () => ({ getPluginMarketplace: () => marketplace }))
const previewBundleManifest = jest.fn()
jest.mock("@/lib/plugin/package/http-installer", () => ({
  previewBundleManifest: (args: unknown) => previewBundleManifest(args),
}))
const openVsx = { getPlugin: jest.fn(), installPlugin: jest.fn() }
const createOpenVsxInstallClient = jest.fn((_deps: { viaCogpack?: unknown }) => openVsx)
jest.mock("@/lib/plugin/vscode-shim/openvsx-install-flow", () => ({
  createOpenVsxInstallClient: (deps: { viaCogpack?: unknown }) => createOpenVsxInstallClient(deps),
  OpenVsxPinMismatchError: class OpenVsxPinMismatchError extends Error {},
}))

import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import type { CogpackMember } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { resolveCogpackMember, type MemberResolution } from "./resolvers"

const SHA = "0123456789abcdef0123456789abcdef01234567"
const viaCogpack = { cogpackId: "p", version: "1.0.0", fingerprint: "f" }
const member = (source: CogpackMember["source"], id = "x"): CogpackMember => ({
  id,
  name: id,
  version: "1.2.0",
  optional: false,
  source,
})

/** Run a member's own installer; an embedded one has none. */
const installWith = (
  resolution: MemberResolution,
  context: Parameters<Extract<MemberResolution["install"], (...args: never[]) => unknown>>[0]
) => {
  if (typeof resolution.install !== "function") throw new Error("not a single install")
  return resolution.install(context)
}

beforeEach(() => {
  jest.clearAllMocks()
  tauri = true
})

describe("resolveCogpackMember", () => {
  it("uses the installed built-in, or reports it missing", async () => {
    getPlugin.mockResolvedValueOnce({ manifest: { id: "x" } })
    await expect(resolveCogpackMember(member({ kind: "builtin" }), undefined)).resolves.toEqual({
      manifest: { id: "x" },
    })
    getPlugin.mockResolvedValueOnce(undefined)
    await expect(resolveCogpackMember(member({ kind: "builtin" }), undefined)).resolves.toEqual({
      unavailable: { reason: "builtin-missing" },
    })
  })

  it("needs the desktop app for anything that installs", async () => {
    tauri = false
    await expect(
      resolveCogpackMember(
        member({ kind: "github", owner: "a", repo: "b", commit: SHA }),
        undefined
      )
    ).resolves.toEqual({ unavailable: { reason: "desktop-only" } })
  })

  it("hands over an embedded member's files, held to the pinned id and version", async () => {
    const files = new Map([
      ["plugin.json", new TextEncoder().encode('{"id":"x","version":"1.2.0"}')],
    ])
    const resolution = await resolveCogpackMember(
      member({ kind: "embedded", root: "plugins/x", files: [] }),
      files
    )
    expect(resolution.manifest).toEqual({ id: "x", version: "1.2.0" })
    expect(resolution.install).toEqual({
      pluginId: "x",
      pluginName: "x",
      version: "1.2.0",
      files,
    })
    await expect(
      resolveCogpackMember(member({ kind: "embedded", root: "plugins/x", files: [] }), new Map())
    ).resolves.toEqual({ unavailable: { reason: "invalid-embedded" } })
    const impostor = new Map([
      ["plugin.json", new TextEncoder().encode('{"id":"other","version":"1.2.0"}')],
    ])
    await expect(
      resolveCogpackMember(member({ kind: "embedded", root: "plugins/x", files: [] }), impostor)
    ).resolves.toEqual({ unavailable: { reason: "invalid-embedded" } })
    // Files at another version than the signed pin would install code the
    // review and the cogset's expectedVersion do not describe.
    const otherVersion = new Map([
      ["plugin.json", new TextEncoder().encode('{"id":"x","version":"1.3.0"}')],
    ])
    await expect(
      resolveCogpackMember(member({ kind: "embedded", root: "plugins/x", files: [] }), otherVersion)
    ).resolves.toEqual({ unavailable: { reason: "invalid-embedded" } })
    // A case-only twin would overwrite the reviewed manifest on APFS / NTFS.
    const twin = new Map([
      ["plugin.json", new TextEncoder().encode('{"id":"x","version":"1.2.0"}')],
      [
        "PLUGIN.JSON",
        new TextEncoder().encode('{"id":"x","version":"1.2.0","permissions":["shell:execute"]}'),
      ],
    ])
    await expect(
      resolveCogpackMember(member({ kind: "embedded", root: "plugins/x", files: [] }), twin)
    ).resolves.toEqual({ unavailable: { reason: "invalid-embedded" } })
  })

  it("previews GitHub at the pinned commit and installs that commit", async () => {
    fetchGithubPluginPreview.mockResolvedValueOnce({
      manifest: { id: "x", version: "1.2.0" },
      generatedFiles: { "plugin.json": "{}" },
      ref: { owner: "a", repo: "b", ref: SHA, subdir: "pkg" },
    })
    const resolution = await resolveCogpackMember(
      member({ kind: "github", owner: "a", repo: "b", subdir: "pkg", commit: SHA }),
      undefined
    )
    expect(fetchGithubPluginPreview).toHaveBeenCalledWith({
      owner: "a",
      repo: "b",
      ref: SHA,
      subdir: "pkg",
    })
    await installWith(resolution, { viaCogpack })
    expect(manager.installPluginFromGithub).toHaveBeenCalledWith(
      "a/b",
      SHA,
      "pkg",
      { "plugin.json": "{}" },
      { viaCogpack }
    )
    const { signal } = new AbortController()
    await installWith(resolution, { viaCogpack, signal })
    expect(manager.installPluginFromGithub.mock.lastCall?.[4]).toEqual({ viaCogpack, signal })
    fetchGithubPluginPreview.mockRejectedValueOnce(new Error("404"))
    await expect(
      resolveCogpackMember(
        member({ kind: "github", owner: "a", repo: "b", commit: SHA }),
        undefined
      )
    ).resolves.toEqual({ unavailable: { reason: "preview-failed", detail: "404" } })
  })

  it("installs the registry version without pulling dependencies, and refuses another registry", async () => {
    marketplace.getRegistryUrl.mockReturnValue("https://r.example")
    marketplace.getVersions.mockResolvedValue([{ version: "1.2.0" }])
    marketplace.stagePluginUpdate.mockResolvedValue({ manifest: { id: "x", version: "1.2.0" } })
    marketplace.getPlugin.mockResolvedValueOnce({ manifest: { id: "x" } })
    marketplace.installPlugin.mockResolvedValueOnce({ success: true })
    const resolution = await resolveCogpackMember(
      member({ kind: "registry", registryUrl: "https://r.example", version: "1.2.0" }),
      undefined
    )
    await installWith(resolution, { viaCogpack })
    expect(marketplace.installPlugin).toHaveBeenCalledWith("x", "1.2.0", {
      installDependencies: false,
      viaCogpack,
    })
    marketplace.getPlugin.mockResolvedValueOnce({ manifest: { id: "x" } })
    marketplace.installPlugin.mockResolvedValueOnce({ success: false, error: "gone" })
    const failing = await resolveCogpackMember(
      member({ kind: "registry", registryUrl: "https://r.example", version: "1.2.0" }),
      undefined
    )
    await expect(installWith(failing, { viaCogpack })).rejects.toThrow("gone")
    const { signal } = new AbortController()
    marketplace.installPlugin.mockResolvedValueOnce({
      success: false,
      cancelled: true,
      error: "stopped",
    })
    await expect(installWith(failing, { viaCogpack, signal })).rejects.toBeInstanceOf(
      PluginInstallCancelledError
    )
    expect(marketplace.installPlugin.mock.lastCall?.[2]).toMatchObject({ signal })
    await expect(
      resolveCogpackMember(
        member({ kind: "registry", registryUrl: "https://other", version: "1.2.0" }),
        undefined
      )
    ).resolves.toEqual({ unavailable: { reason: "registry-mismatch" } })
  })

  describe("a registry member pinned by checksum", () => {
    const pinned = member({
      kind: "registry",
      registryUrl: "https://r.example",
      version: "1.2.0",
      checksum: "a".repeat(64),
    })
    beforeEach(() => {
      marketplace.getRegistryUrl.mockReturnValue("https://r.example")
      marketplace.stagePluginUpdate.mockImplementation(async (id, { version }) => ({
        manifest: { id, version },
      }))
      marketplace.getPlugin.mockResolvedValue({ manifest: { id: "x" } })
    })

    it("installs with the pinned checksum when the registry still publishes it", async () => {
      marketplace.getVersions.mockResolvedValueOnce([
        { version: "1.3.0", checksum: "c".repeat(64) },
        { version: "1.2.0", checksum: "A".repeat(64) },
      ])
      marketplace.installPlugin.mockResolvedValueOnce({ success: true })
      const resolution = await resolveCogpackMember(pinned, undefined)
      await installWith(resolution, { viaCogpack })
      expect(marketplace.installPlugin).toHaveBeenCalledWith("x", "1.2.0", {
        installDependencies: false,
        viaCogpack,
        expectedChecksum: "a".repeat(64),
      })
    })

    it("is unavailable when the registry publishes other bytes for the version", async () => {
      marketplace.getVersions.mockResolvedValueOnce([
        { version: "1.2.0", checksum: "b".repeat(64) },
      ])
      await expect(resolveCogpackMember(pinned, undefined)).resolves.toEqual({
        unavailable: {
          reason: "pin-mismatch",
          detail: `x@1.2.0 is published with checksum ${"b".repeat(64)}, not the pinned ${"a".repeat(64)}`,
        },
      })
      expect(marketplace.installPlugin).not.toHaveBeenCalled()
    })

    it("is unavailable when the version is no longer published", async () => {
      marketplace.getVersions.mockResolvedValueOnce([{ version: "1.3.0" }])
      await expect(resolveCogpackMember(pinned, undefined)).resolves.toEqual({
        unavailable: { reason: "preview-failed", detail: "x@1.2.0 is not published" },
      })
    })
  })

  describe("the version a registry member pins (I09)", () => {
    const LATEST = {
      id: "x",
      version: "2.0.0",
      permissions: ["shell:execute"],
      dependencies: { core: "^2.0.0" },
    }
    const PINNED = { id: "x", version: "1.2.0", permissions: ["network:fetch"] }
    const packages: Record<string, unknown> = { "1.2.0": PINNED, "2.0.0": LATEST }
    const registry = () =>
      resolveCogpackMember(
        member({ kind: "registry", registryUrl: "https://r.example", version: "1.2.0" }),
        undefined
      )
    beforeEach(() => {
      marketplace.getRegistryUrl.mockReturnValue("https://r.example")
      // The details endpoint only knows the latest version.
      marketplace.getPlugin.mockResolvedValue({ version: "2.0.0", manifest: LATEST })
      marketplace.getVersions.mockResolvedValue([
        { version: "2.0.0", checksum: "b".repeat(64) },
        { version: "1.2.0", checksum: "a".repeat(64) },
      ])
      marketplace.stagePluginUpdate.mockImplementation(async (_id, { version }) => ({
        transactionId: `t-${version}`,
        manifest: packages[version],
      }))
      marketplace.installPlugin.mockResolvedValue({ success: true })
    })

    it("reviews the pinned package, not the latest details, and installs the reviewed one", async () => {
      const resolution = await registry()
      expect(resolution.manifest).toEqual(PINNED)
      expect(marketplace.stagePluginUpdate).toHaveBeenCalledWith("x", {
        version: "1.2.0",
        checksum: "a".repeat(64),
      })
      expect(marketplace.discardStagedPluginUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: "t-1.2.0" })
      )
      await installWith(resolution, { viaCogpack })
      expect(marketplace.installPlugin).toHaveBeenCalledWith("x", "1.2.0", {
        installDependencies: false,
        viaCogpack,
        expectedChecksum: "a".repeat(64),
      })
    })

    it("keeps the review when its package cannot be cleaned up", async () => {
      marketplace.discardStagedPluginUpdate.mockRejectedValueOnce(new Error("EBUSY"))
      await expect(registry()).resolves.toMatchObject({ manifest: PINNED })
    })

    it("is unavailable when the package cannot be read or the versions cannot be listed", async () => {
      marketplace.stagePluginUpdate.mockRejectedValueOnce(new Error("checksum mismatch"))
      await expect(registry()).resolves.toEqual({
        unavailable: { reason: "preview-failed", detail: "checksum mismatch" },
      })
      marketplace.getVersions.mockRejectedValueOnce(new Error("offline"))
      await expect(registry()).resolves.toEqual({
        unavailable: { reason: "preview-failed", detail: "offline" },
      })
    })
  })

  it("refuses a source that holds another plugin or version than the pin (I09)", async () => {
    const other = { id: "x", version: "9.9.9" }
    const unavailable = {
      reason: "pin-mismatch",
      detail: "The source holds x@9.9.9, not the pinned x@1.2.0",
    }
    fetchGithubPluginPreview.mockResolvedValueOnce({ manifest: other, ref: {} })
    previewBundleManifest.mockResolvedValueOnce({ manifest: other })
    openVsx.getPlugin.mockResolvedValueOnce({ manifest: other })
    for (const source of [
      { kind: "github" as const, owner: "a", repo: "b", commit: SHA },
      { kind: "url" as const, bundleUrl: "https://b/x.zip", sha256: "a".repeat(64) },
      {
        kind: "openvsx" as const,
        namespace: "acme",
        name: "x",
        version: "1.2.0",
        sha256: "a".repeat(64),
      },
    ]) {
      await expect(resolveCogpackMember(member(source), undefined)).resolves.toEqual({
        unavailable,
      })
    }
  })

  it("previews and installs a signed bundle pinned by its hash, with the approved grant", async () => {
    previewBundleManifest.mockResolvedValueOnce({
      manifest: { id: "x", version: "1.2.0", type: "wasm" },
    })
    const source = {
      kind: "url" as const,
      bundleUrl: "https://b/x.zip",
      sha256: "a".repeat(64),
      publicKey: "K",
    }
    const resolution = await resolveCogpackMember(member(source), undefined)
    const args = {
      bundleUrl: "https://b/x.zip",
      signatureUrl: undefined,
      expectedPublicKeyBase64: "K",
      expectedBundleSha256: "a".repeat(64),
    }
    expect(previewBundleManifest).toHaveBeenCalledWith(args)
    const grantDecision = { pluginId: "x", grantedPermissions: [], grantedPreopens: [] }
    await installWith(resolution, { viaCogpack, grantDecision })
    expect(manager.installWasmPluginFromUrl).toHaveBeenCalledWith(args, grantDecision, {
      viaCogpack,
    })
  })

  it("stages Open VSX at the pinned version and passes the provenance at install", async () => {
    openVsx.getPlugin.mockResolvedValueOnce({ manifest: { id: "x", version: "1.2.0" } })
    const resolution = await resolveCogpackMember(
      member({
        kind: "openvsx",
        namespace: "acme",
        name: "x",
        version: "1.2.0",
        sha256: "a".repeat(64),
      }),
      undefined
    )
    const deps = createOpenVsxInstallClient.mock.calls[0][0] as {
      requestedVersion: string
      pinnedRoot: unknown
      viaCogpack?: unknown
    }
    expect(deps.requestedVersion).toBe("1.2.0")
    expect(deps.pinnedRoot).toEqual({ sha256: "a".repeat(64) })
    expect(deps.viaCogpack).toBeUndefined()
    await installWith(resolution, { viaCogpack })
    expect(deps.viaCogpack).toEqual(viaCogpack)
    expect(openVsx.installPlugin).toHaveBeenCalledWith("x", "1.2.0")
    openVsx.installPlugin.mockClear()
    await expect(
      installWith(resolution, { viaCogpack, signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect(openVsx.installPlugin).not.toHaveBeenCalled()
  })

  it("reports an Open VSX build other than the pinned one as a pin mismatch", async () => {
    const { OpenVsxPinMismatchError } = jest.requireMock(
      "@/lib/plugin/vscode-shim/openvsx-install-flow"
    )
    openVsx.getPlugin.mockRejectedValueOnce(
      new OpenVsxPinMismatchError("x@1.2.0 resolves to its linux-x64 build here")
    )
    await expect(
      resolveCogpackMember(
        member({
          kind: "openvsx",
          namespace: "acme",
          name: "x",
          version: "1.2.0",
          sha256: "a".repeat(64),
          targetPlatform: "darwin-arm64",
        }),
        undefined
      )
    ).resolves.toEqual({
      unavailable: {
        reason: "pin-mismatch",
        detail: "x@1.2.0 resolves to its linux-x64 build here",
      },
    })
    expect(createOpenVsxInstallClient.mock.calls[0][0]).toMatchObject({
      pinnedRoot: { sha256: "a".repeat(64), targetPlatform: "darwin-arm64" },
    })
  })

  describe("git", () => {
    const decision = { pluginId: "x", grantedPermissions: [], grantedPreopens: [] }
    type Review = (staged: {
      manifest: { id: string; version: string }
      authorFingerprint?: string
    }) => Promise<unknown>
    /** Run the manager's staged install: hand the staged package to the review. */
    const stageAs = (manifest: { id: string; version: string }, authorFingerprint?: string) =>
      manager.installWasmPluginFromGit.mockImplementationOnce(
        async (_args: unknown, review: Review) => {
          const staged = { manifest, ...(authorFingerprint ? { authorFingerprint } : {}) }
          return (await review(staged)) ? staged : null
        }
      )
    const resolveGit = () =>
      resolveCogpackMember(member({ kind: "git", url: "https://g/x.git", commit: SHA }), undefined)

    it("reviews the staged package at the commit before the manager commits it", async () => {
      stageAs({ id: "x", version: "1.2.0" }, "fp")
      const reviewStagedWasm = jest.fn(async () => decision)
      const resolution = await resolveGit()
      expect(resolution.manifest).toBeUndefined()
      await expect(
        installWith(resolution, { viaCogpack, reviewStagedWasm })
      ).resolves.toBeUndefined()
      expect(manager.installWasmPluginFromGit).toHaveBeenCalledWith(
        { repoUrl: "https://g/x.git", commit: SHA, viaCogpack },
        expect.any(Function),
        { signal: undefined }
      )
      expect(reviewStagedWasm).toHaveBeenCalledWith({
        manifest: { id: "x", version: "1.2.0" },
        authorFingerprint: "fp",
      })
    })

    it("tells a cancelled import from a declined review", async () => {
      const controller = new AbortController()
      manager.installWasmPluginFromGit.mockImplementationOnce(
        async (_args: unknown, _review: Review, options: { signal?: AbortSignal }) => {
          expect(options.signal).toBe(controller.signal)
          controller.abort()
          return null
        }
      )
      await expect(
        installWith(await resolveGit(), {
          viaCogpack,
          reviewStagedWasm: async () => null,
          signal: controller.signal,
        })
      ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    })

    it("fails the member when the user declines, leaving the installed package", async () => {
      stageAs({ id: "x", version: "1.2.0" })
      const resolution = await resolveGit()
      await expect(
        installWith(resolution, { viaCogpack, reviewStagedWasm: async () => null })
      ).rejects.toThrow("Capability review cancelled")
    })

    it("refuses a repository that holds another plugin or version than the pin", async () => {
      const reviewStagedWasm = jest.fn(async () => decision)
      for (const manifest of [
        { id: "y", version: "1.2.0" },
        { id: "x", version: "9.9.9" },
      ]) {
        stageAs(manifest)
        const resolution = await resolveGit()
        await expect(installWith(resolution, { viaCogpack, reviewStagedWasm })).rejects.toThrow(
          "not the pinned x@1.2.0"
        )
      }
      expect(reviewStagedWasm).not.toHaveBeenCalled()
    })

    it("never installs without a reviewer", async () => {
      const resolution = await resolveGit()
      await expect(installWith(resolution, { viaCogpack })).rejects.toThrow("capability review")
      expect(manager.installWasmPluginFromGit).not.toHaveBeenCalled()
    })
  })
})
