jest.mock("@/lib/subscription/core/transport", () => ({
  listAccounts: jest.fn(),
  listSubscriptionProviderIds: jest.fn(),
  getAccount: jest.fn(),
  getActiveAccount: jest.fn(),
  getProviderPreset: jest.fn(),
  listPresets: jest.fn(),
  saveAccount: jest.fn(),
  saveProviderPreset: jest.fn(),
  setActiveAccount: jest.fn(),
  setDefaultPreset: jest.fn(),
}))
jest.mock("@/stores/account/account-store", () => ({ useAccountStore: { getState: jest.fn() } }))

import { applyVaults, snapshotVaults, snapshotCustomSubscriptionProviders } from "./vault-snapshot"
import type { ProviderVault } from "@cognia/plugin-contract/types/subscription/index"

const OWNER = { owner: "local_a", assertActive: () => {} }

const transportMocks = jest.requireMock("@/lib/subscription/core/transport") as Record<
  string,
  jest.Mock
>

function account(id: string) {
  return {
    id,
    credential: { provider: "opencode-zen" as const, accessToken: "sk", storedAtMs: 0 },
    createdAtMs: 0,
    lastUsedAtMs: 0,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  transportMocks.listSubscriptionProviderIds.mockResolvedValue([
    "anthropic",
    "codex",
    "opencode",
    "commandcode",
    "example:custom",
  ])
  transportMocks.listAccounts.mockResolvedValue([])
  transportMocks.getActiveAccount.mockResolvedValue({ env: [] })
  transportMocks.listPresets.mockResolvedValue([])
  transportMocks.getProviderPreset.mockResolvedValue(null)
  transportMocks.saveAccount.mockResolvedValue(undefined)
  transportMocks.saveProviderPreset.mockResolvedValue(undefined)
  transportMocks.setActiveAccount.mockResolvedValue(undefined)
  transportMocks.setDefaultPreset.mockResolvedValue(undefined)
})

describe("snapshotVaults", () => {
  it("omits providers with nothing to record", async () => {
    expect(await snapshotVaults(OWNER)).toEqual({})
  })

  it("captures full accounts + presets + active pointer", async () => {
    transportMocks.listAccounts.mockImplementation(async (p: string) =>
      p === "opencode" ? [{ id: "a1" }] : []
    )
    transportMocks.getAccount.mockResolvedValue(account("a1"))
    transportMocks.getActiveAccount.mockImplementation(async (p: string) =>
      p === "opencode" ? { activeAccountId: "a1", env: [] } : { env: [] }
    )
    transportMocks.listPresets.mockImplementation(async (p: string) =>
      p === "opencode" ? [{ id: "p1", label: "Relay", baseUrl: "https://r.example" }] : []
    )
    transportMocks.getProviderPreset.mockImplementation(async (p: string) =>
      p === "opencode" ? { id: "p1", label: "Relay", baseUrl: "https://r.example" } : null
    )

    const got = await snapshotVaults(OWNER)
    expect(Object.keys(got)).toEqual(["opencode"])
    expect(got.opencode).toMatchObject({
      schemaVersion: 4,
      activeAccountId: "a1",
      defaultPresetId: "p1",
    })
    expect(got.opencode?.accounts.map((a) => a.id)).toEqual(["a1"])
  })

  it("records an empty vault when only presets or an active pointer exist", async () => {
    transportMocks.listPresets.mockImplementation(async (p: string) =>
      p === "codex" ? [{ id: "p2", label: "Azure", baseUrl: "https://az.example" }] : []
    )
    const got = await snapshotVaults(OWNER)
    expect(got.codex).toMatchObject({ accounts: [], presets: [{ id: "p2" }] })
  })
})

describe("applyVaults", () => {
  it("writes accounts, presets, default pointer and active pointer", async () => {
    const vault: ProviderVault = {
      schemaVersion: 4,
      accounts: [account("a1"), account("a2")],
      activeAccountId: "a2",
      presets: [{ id: "p1", label: "Relay", baseUrl: "https://r.example" }],
      defaultPresetId: "p1",
    }
    const { accountCount } = await applyVaults({ opencode: vault }, undefined, OWNER)
    expect(accountCount).toBe(2)
    expect(transportMocks.saveAccount).toHaveBeenCalledTimes(2)
    expect(transportMocks.saveProviderPreset).toHaveBeenCalledWith(
      "opencode",
      vault.presets[0],
      OWNER
    )
    expect(transportMocks.setDefaultPreset).toHaveBeenCalledWith("opencode", "p1", OWNER)
    expect(transportMocks.setActiveAccount).toHaveBeenCalledWith("opencode", "a2", OWNER)
  })
})

let customProviders: unknown[] = []
const upsertCustomProvider = jest.fn(async (provider: { id: string }) => {
  customProviders = [
    ...customProviders.filter((item) => (item as { id: string }).id !== provider.id),
    provider,
  ]
})
// The row the save finds, which can be newer than the one on screen.
let savedRow: Record<string, unknown> | undefined
const updateCustomProvider = jest.fn(
  async (_id: string, patch: (row: unknown) => Record<string, unknown> | null) => {
    const fields = patch(savedRow)
    if (fields) savedRow = { ...savedRow, ...fields }
  }
)
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: {
    getState: () => ({
      settings: { customProviders },
      upsertCustomProvider,
      updateCustomProvider,
    }),
  },
}))

describe("custom provider backup metadata", () => {
  const definition = {
    id: "custom-example",
    name: "Example",
    baseUrl: "https://example.com/v1",
    protocol: "openai" as const,
    models: ["model"],
  }
  beforeEach(() => {
    customProviders = []
    upsertCustomProvider.mockClear()
  })
  it("snapshots only declarative fields and restores settings without vault secrets", async () => {
    customProviders = [
      {
        id: definition.id,
        customName: definition.name,
        baseURL: definition.baseUrl,
        apiProtocol: definition.protocol,
        customModels: definition.models,
        apiKey: "settings-secret",
        subscription: {},
      },
    ]
    const metadata = await snapshotCustomSubscriptionProviders(OWNER)
    expect(metadata).toEqual([definition])
    expect(JSON.stringify(metadata)).not.toContain("settings-secret")
    customProviders = []
    await applyVaults({}, metadata, OWNER)
    expect(upsertCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        id: definition.id,
        subscription: expect.any(Object),
        baseURL: definition.baseUrl,
      })
    )
    expect(upsertCustomProvider.mock.calls[0][0]).not.toHaveProperty("apiKey")
  })
  it("preserves rich models and API behavior through custom subscription backup", async () => {
    const rich = {
      ...definition,
      apiFlavor: "responses" as const,
      modelApi: { list: true, retrieve: true },
      models: [
        { id: "reasoner", contextLength: 8192, supportsVision: false, supportsReasoning: true },
      ],
    }
    await applyVaults({}, [rich], OWNER)
    const restored = await snapshotCustomSubscriptionProviders(OWNER)
    expect(restored).toEqual([rich])
    expect(upsertCustomProvider.mock.calls[0][0]).toMatchObject({
      customModels: ["reasoner"],
      apiFlavor: "responses",
      customModelMetadata: { reasoner: rich.models[0] },
    })
  })
  it.each([
    { ...definition, id: "openai" },
    { ...definition, id: "plugin:example" },
    { ...definition, apiKey: "secret" },
  ])("refuses unsafe metadata before restoring accounts: %p", async (invalid) => {
    await expect(
      applyVaults(
        { opencode: { schemaVersion: 4, accounts: [account("a1")], presets: [] } },
        [invalid],
        OWNER
      )
    ).rejects.toThrow()
    expect(transportMocks.saveAccount).not.toHaveBeenCalled()
    expect(upsertCustomProvider).not.toHaveBeenCalled()
  })
  it("rejects a conflicting endpoint without redirecting existing credentials", async () => {
    customProviders = [
      {
        id: definition.id,
        baseURL: "https://other.example/v1",
        apiProtocol: "openai",
        subscription: {},
      },
    ]
    await expect(applyVaults({}, [definition], OWNER)).rejects.toThrow("conflicts")
    expect(upsertCustomProvider).not.toHaveBeenCalled()
  })
  it("merges a matching custom id into the row as it is when the save runs", async () => {
    const onScreen = {
      id: definition.id,
      baseURL: definition.baseUrl,
      apiProtocol: definition.protocol,
      enabled: true,
      apiKey: "fake-old",
      subscription: {},
    }
    customProviders = [onScreen]
    savedRow = { ...onScreen, enabled: false, apiKey: "fake-new", defaultModel: "chosen" }
    await applyVaults({}, [definition], OWNER)
    expect(upsertCustomProvider).not.toHaveBeenCalled()
    expect(savedRow).toMatchObject({
      enabled: false,
      apiKey: "fake-new",
      defaultModel: "chosen",
      customModels: ["model"],
    })

    savedRow = { ...onScreen, baseURL: "https://moved.example/v1" }
    await expect(applyVaults({}, [definition], OWNER)).rejects.toThrow("conflicts")
    expect(savedRow).toMatchObject({ baseURL: "https://moved.example/v1", apiKey: "fake-old" })

    // Removed meanwhile: a restore does not bring half a row back.
    savedRow = undefined
    await applyVaults({}, [definition], OWNER)
    expect(savedRow).toBeUndefined()
  })
})
