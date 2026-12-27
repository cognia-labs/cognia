import { applyHostFrontendTrust, type HostFrontendTrustManager } from "./host-frontend-trust"

const mockGetPluginManager = jest.fn()
jest.mock("../core/manager", () => ({ getPluginManager: () => mockGetPluginManager() }))

function host(installed: string[] = ["placed"]) {
  const trusted = new Set<string>()
  const manager: HostFrontendTrustManager = {
    getPlugin: (id) => (installed.includes(id) ? { id } : undefined),
    isFrontendTrusted: (id) => trusted.has(id),
    setFrontendTrust: jest.fn(async (id: string, next: boolean) => {
      if (next) trusted.add(id)
      else trusted.delete(id)
    }),
  }
  return { manager, trusted }
}

it("reads, grants and withdraws the Host's own trust", async () => {
  const { manager, trusted } = host()
  const read = () =>
    applyHostFrontendTrust("plugin_frontend_trust_get", { pluginId: "placed" }, manager)
  await expect(read()).resolves.toEqual({ trusted: false })
  await expect(
    applyHostFrontendTrust(
      "plugin_frontend_trust_set",
      { pluginId: "placed", trusted: true },
      manager
    )
  ).resolves.toEqual({ trusted: true })
  expect(trusted.has("placed")).toBe(true)
  await expect(read()).resolves.toEqual({ trusted: true })
  await expect(
    applyHostFrontendTrust(
      "plugin_frontend_trust_set",
      { pluginId: "placed", trusted: false },
      manager
    )
  ).resolves.toEqual({ trusted: false })
})

it("never trusts an id nothing is installed under", async () => {
  const { manager } = host([])
  await expect(
    applyHostFrontendTrust(
      "plugin_frontend_trust_set",
      { pluginId: "later", trusted: true },
      manager
    )
  ).rejects.toMatchObject({ code: "plugin_not_found" })
  expect(manager.setFrontendTrust).not.toHaveBeenCalled()
})

it("refuses a change that does not say which way", async () => {
  const { manager } = host()
  await expect(
    applyHostFrontendTrust("plugin_frontend_trust_set", { pluginId: "placed" }, manager)
  ).rejects.toThrow()
  expect(manager.setFrontendTrust).not.toHaveBeenCalled()
})

it("says that the Host's plugin manager is still starting", async () => {
  mockGetPluginManager.mockImplementation(() => {
    throw new Error("Plugin manager not initialized.")
  })
  await expect(
    applyHostFrontendTrust("plugin_frontend_trust_get", { pluginId: "placed" })
  ).rejects.toMatchObject({ code: "plugin_manager_unavailable" })
})
