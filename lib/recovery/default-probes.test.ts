/** @jest-environment jsdom */
import {
  createDefaultRecoveryProbeDeps,
  createDefaultRecoveryProbes,
  preloadRecoveryProbeRegistries,
  resetRecoveryProbeRegistries,
} from "./default-probes"

const pluginsTable = { count: jest.fn(), toArray: jest.fn() }

jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ plugins: pluginsTable }),
}))
jest.mock("@/lib/native/local-runtime", () => ({
  getSidecarStatus: jest.fn(),
}))
jest.mock("@/lib/db/adapter-instances", () => ({ listAdapterInstances: jest.fn() }))
jest.mock("@/lib/db/workflows", () => ({ listWorkflows: jest.fn() }))
jest.mock("@/lib/native/external-agent", () => ({ listExternalAgents: jest.fn() }))
const validatePluginManifest = jest.fn()
const mockLoadValidation = jest.fn(() => validatePluginManifest)
jest.mock("@/lib/plugin/core/validation", () => ({
  __esModule: true,
  get validatePluginManifest() {
    return mockLoadValidation()
  },
}))
jest.mock("@/lib/connectors/adapter-metadata", () => ({ listConnectorMetadata: jest.fn() }))
jest.mock("@/lib/plugin/core/browser-builtin-registry", () => ({
  getBrowserBuiltinRegistry: jest.fn(),
}))
jest.mock("@/lib/tauri/recovery", () => ({
  getStartupStatus: jest.fn(),
}))

const { getSidecarStatus } = jest.requireMock("@/lib/native/local-runtime")
const { listAdapterInstances } = jest.requireMock("@/lib/db/adapter-instances")
const { listWorkflows } = jest.requireMock("@/lib/db/workflows")
const { listExternalAgents } = jest.requireMock("@/lib/native/external-agent")
const { listConnectorMetadata } = jest.requireMock("@/lib/connectors/adapter-metadata")
const { getBrowserBuiltinRegistry } = jest.requireMock("@/lib/plugin/core/browser-builtin-registry")
const { getStartupStatus } = jest.requireMock("@/lib/tauri/recovery")

describe("default recovery probe wiring", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetRecoveryProbeRegistries()
    pluginsTable.count.mockResolvedValue(2)
    pluginsTable.toArray.mockResolvedValue([
      { id: "web-tools", manifest: { id: "web-tools" }, path: "/plugins/web-tools" },
    ])
    getBrowserBuiltinRegistry.mockReturnValue([
      { manifest: { id: "cognia-web-tools", shipped: true }, path: "builtin://cognia-web-tools" },
    ])
    getSidecarStatus.mockResolvedValue({ ready: true })
    listAdapterInstances.mockResolvedValue([{ type: "lark" }, { type: "lark" }])
    listWorkflows.mockResolvedValue([{ id: "workflow-1" }])
    listExternalAgents.mockResolvedValue(["claude-code"])
    validatePluginManifest.mockReturnValue({ valid: true })
    listConnectorMetadata.mockReturnValue([{ type: "lark" }, { type: "slack" }])
    getStartupStatus.mockResolvedValue(null)
  })

  it("reads the database through a count, not a write", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    await expect(deps.countPluginRows()).resolves.toBe(2)
    expect(pluginsTable.count).toHaveBeenCalled()
  })

  it("loads validation only for actual rows, even when the table changes between probes", async () => {
    pluginsTable.toArray.mockResolvedValueOnce([])
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.database()).resolves.toEqual({ ok: true })
    await expect(probes.plugins()).resolves.toEqual({ ok: true })
    expect(mockLoadValidation).not.toHaveBeenCalled()

    pluginsTable.count.mockResolvedValue(0)
    validatePluginManifest.mockReturnValue({ valid: false })
    await expect(probes.database()).resolves.toEqual({ ok: true })
    await expect(probes.plugins()).resolves.toEqual({
      ok: false,
      reasonCode: "plugins.manifest_invalid",
    })
    expect(mockLoadValidation).toHaveBeenCalledTimes(1)
    expect(validatePluginManifest).toHaveBeenCalledWith({ id: "web-tools" })
  })

  it("retries a failed validator load when reading the next set of manifests", async () => {
    mockLoadValidation.mockImplementationOnce(() => {
      throw new Error("chunk unavailable")
    })
    validatePluginManifest.mockReturnValue({ valid: false })
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.plugins()).resolves.toEqual({ ok: true })
    expect(validatePluginManifest).not.toHaveBeenCalled()
    await expect(probes.plugins()).resolves.toEqual({
      ok: false,
      reasonCode: "plugins.manifest_invalid",
    })
    expect(mockLoadValidation).toHaveBeenCalledTimes(2)
  })

  it("reads plugin manifests without activating any plugin", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    await expect(deps.listPluginManifests()).resolves.toEqual([
      { id: "web-tools", manifest: { id: "web-tools" }, path: "/plugins/web-tools" },
    ])
  })

  it("keys the manifests this build ships for its built-ins by plugin id", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    const shipped = await deps.loadShippedBuiltinManifests()
    expect([...shipped.entries()]).toEqual([
      ["cognia-web-tools", { id: "cognia-web-tools", shipped: true }],
    ])
  })

  it("validates a built-in's shipped manifest instead of its stale stored row", async () => {
    pluginsTable.toArray.mockResolvedValue([
      {
        id: "cognia-web-tools",
        manifest: { id: "cognia-web-tools", stale: true },
        path: "builtin://cognia-web-tools",
      },
    ])
    validatePluginManifest.mockImplementation((manifest: { stale?: boolean }) => ({
      valid: !manifest.stale,
    }))
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.plugins()).resolves.toEqual({ ok: true })
    expect(validatePluginManifest).toHaveBeenCalledWith({ id: "cognia-web-tools", shipped: true })
  })

  it("queries sidecar status rather than starting it", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    await expect(deps.getSidecarStatus()).resolves.toEqual({ ready: true })
    expect(getSidecarStatus).toHaveBeenCalledTimes(1)
  })

  it("deduplicates the platform kinds configured adapters reference", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    await expect(deps.listReferencedConnectorAdapterIds()).resolves.toEqual(["lark"])
  })

  it("maps workflow and external-agent rows to ids", async () => {
    const deps = createDefaultRecoveryProbeDeps()
    await expect(deps.listWorkflowIds()).resolves.toEqual(["workflow-1"])
    await expect(deps.listExternalAgentIds()).resolves.toEqual(["claude-code"])
  })

  describe("registry preload", () => {
    it("keys connector metadata by platform kind", async () => {
      await preloadRecoveryProbeRegistries()
      const deps = createDefaultRecoveryProbeDeps()
      expect(deps.listConnectorAdapterIds()).toEqual(["lark", "slack"])
    })

    it("uses the real validator once preloaded", async () => {
      validatePluginManifest.mockReturnValue({ valid: false })
      await preloadRecoveryProbeRegistries()
      const deps = createDefaultRecoveryProbeDeps()
      expect(deps.validateManifest({})).toEqual({ valid: false })
    })

    it("stays permissive when the validator cannot be loaded", () => {
      // Not preloaded: a probe must not condemn plugins because its own
      // reference data is missing.
      const deps = createDefaultRecoveryProbeDeps()
      expect(deps.validateManifest({ anything: true })).toEqual({ valid: true })
      expect(deps.listConnectorAdapterIds()).toEqual([])
    })
  })

  it("builds a probe set that passes on a healthy host", async () => {
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.database()).resolves.toEqual({ ok: true })
    await expect(probes.plugins()).resolves.toEqual({ ok: true })
    await expect(probes.sidecar()).resolves.toEqual({ ok: true })
    await expect(probes.connectors()).resolves.toEqual({ ok: true })
    await expect(probes.workflow()).resolves.toEqual({ ok: true })
    await expect(probes["external-agent"]()).resolves.toEqual({ ok: true })
  })

  it("catches an adapter whose platform this build no longer ships", async () => {
    listAdapterInstances.mockResolvedValue([{ type: "removed-platform" }])
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.connectors()).resolves.toEqual({
      ok: false,
      reasonCode: "connectors.adapter_missing",
    })
  })

  it("skips held user plugins in the plugins probe when startup policy skips them", async () => {
    pluginsTable.toArray.mockResolvedValue([
      { id: "broken-user", manifest: { bad: true }, path: "/plugins/broken-user" },
    ])
    validatePluginManifest.mockReturnValue({ valid: false })
    getStartupStatus.mockResolvedValue({
      decision: {
        bootId: "b1",
        revision: 2,
        mode: "normal",
        skipUserPlugins: true,
        skipUserPluginsReason: "oneShot",
        plugins: [],
        replaysHeld: false,
      },
      path: "/p",
    })
    const probes = await createDefaultRecoveryProbes()
    await expect(probes.plugins()).resolves.toEqual({ ok: true })
  })
})
