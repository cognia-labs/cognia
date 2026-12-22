import {
  clearPluginConfigListeners,
  createConfigAPI,
  emitPluginConfigChange,
  subscribeAnyPluginConfigChange,
  __resetConfigListenersForTesting,
} from "./config-api"
import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  refreshPluginConfigEnvironment,
} from "@/lib/plugin/core/config-references"
import {
  __resetPluginUserOverridesForTesting,
  loadPluginUserOverrides,
} from "@/lib/plugin/core/plugin-user-overrides"
import {
  getPermissionGuard,
  PermissionError,
  resetPermissionGuard,
} from "@/lib/plugin/security/permission-guard"

jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: jest.fn() },
}))
jest.mock("@/lib/db/plugins", () => ({
  setPluginConfig: jest.fn(async () => undefined),
  getPlugin: jest.fn(async () => undefined),
  pluginSettingsTransaction: (work: () => Promise<unknown>) => work(),
}))

import { usePluginStore } from "@/stores/plugin-runtime"
import { getPlugin, setPluginConfig } from "@/lib/db/plugins"

const mockGetState = usePluginStore.getState as unknown as jest.Mock
const mockSetPluginConfig = setPluginConfig as jest.MockedFunction<typeof setPluginConfig>

function storeWith(config: Record<string, unknown>, schema?: unknown) {
  const setPluginConfigSpy = jest.fn((id: string, c: Record<string, unknown>) => {
    state.plugins.p.config = c
  })
  const state = {
    plugins: {
      p: {
        manifest: {
          id: "p",
          name: "P",
          version: "1.0.0",
          type: "frontend",
          capabilities: [],
          configSchema: schema,
        },
        status: "enabled",
        config,
      },
    },
    setPluginConfig: setPluginConfigSpy,
  }
  return state
}

describe("createConfigAPI", () => {
  beforeEach(() => {
    mockGetState.mockReset()
    mockSetPluginConfig.mockReset()
    mockSetPluginConfig.mockResolvedValue(undefined)
    __resetConfigListenersForTesting()
    resetPermissionGuard()
    getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin("p", [
      "settings:read",
      "settings:write",
    ])
  })

  it("refuses reads without settings:read and writes without settings:write", () => {
    mockGetState.mockReturnValue(storeWith({ a: 1 }))
    getPermissionGuard().registerPlugin("unpriv", [])
    const api = createConfigAPI("unpriv", manager)
    expect(() => api.get("a")).toThrow(PermissionError)
    expect(() => api.update("a", 2)).toThrow(PermissionError)
  })

  it("clearPluginConfigListeners removes all listeners on plugin teardown", () => {
    mockGetState.mockReturnValue(storeWith({}))
    const api = createConfigAPI("p", manager)
    const seen: unknown[] = []
    api.onChange((c) => seen.push(c))
    clearPluginConfigListeners("p")
    emitPluginConfigChange("p", { a: 1 })
    expect(seen).toEqual([])
  })

  const manager = { notifyPluginConfigChanged: jest.fn(async () => undefined) }

  it("get reads persisted values and seeds schema defaults", () => {
    mockGetState.mockReturnValue(
      storeWith(
        { a: "set" },
        { type: "object", properties: { a: { type: "string" }, b: { type: "number", default: 7 } } }
      )
    )
    const api = createConfigAPI("p", manager)
    expect(api.get("a")).toBe("set")
    expect(api.get("b")).toBe(7) // from schema default
    expect(api.get("missing")).toBeUndefined()
  })

  it("getOrDefault returns the fallback only when undefined", () => {
    mockGetState.mockReturnValue(storeWith({ a: 0 }))
    const api = createConfigAPI("p", manager)
    expect(api.getOrDefault("a", 99)).toBe(0)
    expect(api.getOrDefault("z", 99)).toBe(99)
  })

  it("update validates the changed key, persists, and notifies", async () => {
    const state = storeWith(
      {},
      { type: "object", properties: { retries: { type: "integer", minimum: 0 } } }
    )
    mockGetState.mockReturnValue(state)
    manager.notifyPluginConfigChanged.mockClear()
    const api = createConfigAPI("p", manager)
    await api.update("retries", 3)
    expect(mockSetPluginConfig).toHaveBeenCalledWith("p", { retries: 3 })
    expect(state.setPluginConfig).toHaveBeenCalledWith("p", { retries: 3 })
    expect(manager.notifyPluginConfigChanged).toHaveBeenCalledWith("p", { retries: 3 })
  })

  it("update rejects a value that fails the schema for that key", async () => {
    mockGetState.mockReturnValue(
      storeWith({}, { type: "object", properties: { retries: { type: "integer" } } })
    )
    const api = createConfigAPI("p", manager)
    await expect(api.update("retries", "not-an-int")).rejects.toThrow(/retries/)
    expect(mockSetPluginConfig).not.toHaveBeenCalled()
  })

  it("onChange fires for changes emitted for this plugin and the disposer stops it", () => {
    mockGetState.mockReturnValue(storeWith({}))
    const api = createConfigAPI("p", manager)
    const seen: Record<string, unknown>[] = []
    const dispose = api.onChange((c) => seen.push(c))
    emitPluginConfigChange("p", { a: 1 })
    emitPluginConfigChange("other", { b: 2 }) // different plugin — ignored
    dispose()
    emitPluginConfigChange("p", { a: 3 })
    expect(seen).toEqual([{ a: 1 }])
  })
})

describe("resolved config reads", () => {
  const manager = { notifyPluginConfigChanged: jest.fn(async () => undefined) }

  beforeEach(async () => {
    __resetConfigListenersForTesting()
    __resetPluginConfigReferencesForTesting()
    __resetPluginUserOverridesForTesting()
    resetPermissionGuard()
    getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin("p", ["settings:read"])
    ;(getPlugin as jest.Mock).mockResolvedValue({
      userOverrides: { envReferences: [{ path: ["endpoint"], name: "ACME_URL" }] },
    })
    await loadPluginUserOverrides("p")
    __setPluginConfigReferenceBackendsForTesting({
      env: {
        supported: () => true,
        read: async (names) =>
          Object.fromEntries(names.map((name) => [name, name === "ACME_URL" ? "https://a" : null])),
      },
    })
    await refreshPluginConfigEnvironment(["ACME_URL"])
  })

  it("reads the person's $ENV reference resolved and a plugin-written one literally", () => {
    mockGetState.mockReturnValue(storeWith({ endpoint: "$ENV:ACME_URL", other: "$ENV:ACME_URL" }))
    const api = createConfigAPI("p", manager)
    expect(api.get("endpoint")).toBe("https://a")
    expect(api.get("other")).toBe("$ENV:ACME_URL")
    expect(api.getAll()).toEqual({ endpoint: "https://a", other: "$ENV:ACME_URL" })
  })

  it("gives host observers the saved form and plugin subscribers the resolved one", () => {
    mockGetState.mockReturnValue(storeWith({}))
    const api = createConfigAPI("p", manager)
    const plugin: unknown[] = []
    const host: unknown[] = []
    api.onChange((config) => plugin.push(config))
    subscribeAnyPluginConfigChange((_id, config) => host.push(config))
    emitPluginConfigChange("p", { endpoint: "$ENV:ACME_URL" })
    expect(host).toEqual([{ endpoint: "$ENV:ACME_URL" }])
    expect(plugin).toEqual([{ endpoint: "https://a" }])
  })
})
