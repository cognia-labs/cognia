/** @jest-environment jsdom */
import { act } from "@testing-library/react"
import { clearAccountStorageLifecycles } from "@/lib/accounts/account-storage-registry"
import {
  DEFAULT_UPDATE_CENTER_SETTINGS,
  DEFAULT_UPDATE_SETTINGS,
  type AppSettings,
} from "@cognia/agent-config-types"
import {
  DEFAULT_SEARCH_PROVIDER_SETTINGS,
  createDefaultSearchUsageEntry,
  createDefaultSearchUsageStats,
} from "@cognia/web-search/types"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import { getProviderHealth, resetProviderHealth } from "@cognia/web-search/provider-health"
import { defaultThemeColors } from "@/lib/appearance/theme-token-catalog"
import { DEFAULT_BACKGROUND_SETTINGS } from "@cognia/plugin-contract/types/appearance/index"
import { freshInstallWebReader } from "@/lib/web/reader/reader-settings"

// ---- Mocks ----

/**
 * Provider and routing edits are functions of the stored row. While a describe
 * calls {@link storedRowIsStoreRow}, the row on screen is also the stored one:
 * the save mock gets the patch such a function works out for it, and is not
 * called when the function writes nothing.
 */
let mockStoredRow: (() => unknown) | null = null

jest.mock("@/lib/db/settings", () => {
  const saveSettingsMock = jest.fn()
  return {
    getSettings: jest.fn(),
    saveSettingsMock,
    saveSettings: (input: unknown, ...rest: unknown[]) => {
      if (typeof input !== "function" || !mockStoredRow) return saveSettingsMock(input, ...rest)
      const row = mockStoredRow()
      const patch = input(row)
      return patch === null ? Promise.resolve(row) : saveSettingsMock(patch, ...rest)
    },
    addAlwaysAllow: jest.fn(),
    removeAlwaysAllow: jest.fn(),
    // Consumed by profile-transfer (dynamically imported by resetSettings).
    DEFAULTS: {
      id: "singleton",
      updatedAt: 0,
      installUuid: "uuid",
      apiKey: "secret",
      apiBaseUrl: "https://x",
      theme: "system",
      language: "en",
    },
  }
})

// This suite has no database; `settings-store.providers.test.ts` clears the real row.
jest.mock("@/lib/modules/ports", () => ({
  ...jest.requireActual("@/lib/modules/ports"),
  loadPort: jest.fn(async () => null),
}))
jest.mock("@/lib/ai/routing/alias-authority", () => ({ aliasesFollowHost: jest.fn(() => false) }))
jest.mock("@/lib/ai/providers/sidecar-credentials", () => ({
  setProviderEnv: jest.fn(),
}))
jest.mock("@/lib/native/local-runtime", () => ({
  restartSidecar: jest.fn(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
}))

jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: jest.fn(() => "main"),
  isSecondaryOverlayRole: (role: string) => role === "overlay",
}))
import { getWindowRole } from "@/lib/platform/window-role"
import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"

const dispatchDiagnosticMock = jest.fn()
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchDiagnostic: (...args: unknown[]) => dispatchDiagnosticMock(...args),
}))

const applyProxyToRustMock = jest.fn()
const maybeAutoDetectProxyMock = jest.fn()
jest.mock("@/stores/network-proxy", () => ({
  applyProxyToRust: (...args: unknown[]) => applyProxyToRustMock(...args),
  maybeAutoDetectProxy: () => maybeAutoDetectProxyMock(),
}))

jest.mock("@/lib/plugin/messaging/message-bus", () => {
  const actual = jest.requireActual("@/lib/plugin/messaging/message-bus")
  return { ...actual, emitSystemBusEvent: jest.fn() }
})

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockedSettingsModule = require("@/lib/db/settings") as {
  getSettings: jest.Mock
  saveSettingsMock: jest.Mock
  addAlwaysAllow: jest.Mock
  removeAlwaysAllow: jest.Mock
}
const dbSettings = {
  getSettings: mockedSettingsModule.getSettings,
  saveSettings: mockedSettingsModule.saveSettingsMock,
  addAlwaysAllow: mockedSettingsModule.addAlwaysAllow,
  removeAlwaysAllow: mockedSettingsModule.removeAlwaysAllow,
}
const ipc = {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...(require("@/lib/ai/providers/sidecar-credentials") as {
    setProviderEnv: jest.Mock
  }),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...(require("@/lib/native/local-runtime") as { restartSidecar: jest.Mock }),
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tauri = require("@/lib/tauri") as { isTauri: jest.Mock }

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useSettingsStore } = require("./settings-store") as typeof import("./settings-store")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const messageBus = require("@/lib/plugin/messaging/message-bus") as {
  emitSystemBusEvent: jest.Mock
  SystemEvents: typeof import("@/lib/plugin/messaging/message-bus").SystemEvents
}
const mockedEmit = messageBus.emitSystemBusEvent as jest.Mock

const baseSettings = (overrides: Partial<AppSettings> = {}): AppSettings => ({
  id: "singleton",
  permissionMode: "default",
  alwaysAllowTools: [],
  builtinTools: {
    fileExtras: true,
    git: true,
    process: false,
    environment: true,
    shellAdvanced: false,
  },
  ...overrides,
})

/** See {@link mockStoredRow}. */
function storedRowIsStoreRow() {
  beforeEach(() => {
    mockStoredRow = () => useSettingsStore.getState().settings ?? baseSettings()
  })
}

/** The row a load reads, and works its repairs out on. */
function storedRowIs(row: AppSettings) {
  dbSettings.getSettings.mockResolvedValue(row)
  mockStoredRow = () => row
}

const RESET = {
  settings: null,
  loaded: false,
  loadFailed: false,
  loadError: null,
}

beforeEach(() => {
  jest.clearAllMocks()
  // Like the real save: the row last read with the patch applied. A bare mock
  // resolved `undefined`, which `load()` now keeps when it saves a repair.
  dbSettings.saveSettings.mockImplementation(async (input: unknown) => {
    const last = dbSettings.getSettings.mock.results.at(-1)
    let current: AppSettings = baseSettings()
    try {
      if (last?.type === "return") current = (await last.value) as AppSettings
    } catch {
      // A failed read: the defaults stand in, as they do for the store.
    }
    const patch = typeof input === "function" ? input(current) : input
    return { ...current, ...(patch as Partial<AppSettings>) }
  })
  jest.mocked(getWindowRole).mockReturnValue("main")
  jest.spyOn(console, "warn").mockImplementation(() => {})
  jest.spyOn(console, "error").mockImplementation(() => {})
  dispatchDiagnosticMock.mockClear()
  applyProxyToRustMock.mockReset().mockResolvedValue(undefined)
  maybeAutoDetectProxyMock.mockReset().mockResolvedValue(false)
  useSettingsStore.setState(RESET)
})

afterEach(() => {
  mockStoredRow = null
  jest.restoreAllMocks()
})

describe("account-scoped custom provider configuration", () => {
  storedRowIsStoreRow()

  const provider = {
    id: "custom-siwc-test",
    customName: "ChatGPT",
    baseURL: "siwc://local-a/registration-a",
    apiKey: "",
    apiProtocol: "chatgpt-siwc" as const,
    apiFlavor: "responses" as const,
    customModels: ["model-a"],
  }

  it("forwards captured database ownership through the existing provider queue without mirroring", async () => {
    const original = baseSettings({ customProviders: [], defaultProvider: "openai" })
    useSettingsStore.setState({ settings: original })
    dbSettings.saveSettings.mockImplementationOnce(async (patch) =>
      baseSettings({ ...original, ...patch })
    )
    const scope = { db: {} as never, assertActive: jest.fn() }
    await useSettingsStore.getState().addCustomProvider(provider, scope)
    expect(dbSettings.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        customProviders: [
          expect.objectContaining({
            id: "custom-siwc-test",
            apiKey: "",
            apiProtocol: "chatgpt-siwc",
          }),
        ],
      }),
      { scope, mirrorToHost: false }
    )
    expect(useSettingsStore.getState().settings?.defaultProvider).toBe("openai")
    expect(scope.assertActive).toHaveBeenCalled()
  })

  it("converges overlapping scoped additions with the same ID without changing defaults", async () => {
    const original = baseSettings({
      customProviders: [],
      defaultProvider: "openai",
      defaultAccountIds: { codex: "codex-account" },
    })
    useSettingsStore.setState({ settings: original })
    let release!: () => void
    dbSettings.saveSettings.mockImplementationOnce(
      (patch) =>
        new Promise((resolve) => {
          release = () => resolve(baseSettings({ ...original, ...patch }))
        })
    )
    dbSettings.saveSettings.mockImplementationOnce(async (patch) =>
      baseSettings({ ...original, ...patch })
    )
    const scope = { db: {} as never, assertActive: jest.fn() }
    const first = useSettingsStore.getState().addCustomProvider(provider, scope)
    const second = useSettingsStore.getState().addCustomProvider(provider, scope)
    await waitForSaveStart()
    expect(dbSettings.saveSettings).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, second])
    expect(useSettingsStore.getState().settings).toMatchObject({
      defaultProvider: "openai",
      defaultAccountIds: { codex: "codex-account" },
      customProviders: [expect.objectContaining({ id: provider.id })],
    })
    expect(useSettingsStore.getState().settings?.customProviders).toHaveLength(1)
    expect(
      dbSettings.saveSettings.mock.calls.every(
        ([, options]) => options.scope === scope && options.mirrorToHost === false
      )
    ).toBe(true)
  })

  it("rejects a queued scoped addition after switching accounts before the write begins", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [] }) })
    let release!: (value: AppSettings) => void
    dbSettings.saveSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const first = useSettingsStore.getState().setProviderConfig("openai", { enabled: true })
    let active = true
    const scope = {
      db: {} as never,
      assertActive: () => {
        if (!active) throw new Error("scope changed")
      },
    }
    const second = useSettingsStore.getState().addCustomProvider(provider, scope)
    const rejection = expect(second).rejects.toThrow("scope changed")
    await waitForSaveStart()
    active = false
    release(
      baseSettings({
        providerSettings: {
          openai: { providerId: "openai", defaultModel: "model-a", enabled: true },
        },
      })
    )
    await first
    await rejection
    expect(dbSettings.saveSettings).toHaveBeenCalledTimes(1)
  })

  it("does not publish an old database completion into the next account's settings", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [] }) })
    let release!: (value: AppSettings) => void
    dbSettings.saveSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    let active = true
    const scope = {
      db: {} as never,
      assertActive: () => {
        if (!active) throw new Error("scope changed")
      },
    }
    const pending = useSettingsStore.getState().addCustomProvider(provider, scope)
    const rejection = expect(pending).rejects.toThrow("scope changed")
    await waitForSaveStart()
    active = false
    const nextAccount = baseSettings({ customProviders: [], defaultProvider: "anthropic" })
    useSettingsStore.setState({ settings: nextAccount })
    release(
      baseSettings({
        customProviders: [
          {
            ...provider,
            providerId: provider.id,
            defaultModel: "model-a",
            enabled: true,
            isCustom: true,
            name: "ChatGPT",
            models: ["model-a"],
          },
        ],
      })
    )
    await rejection
    expect(useSettingsStore.getState().settings).toEqual(nextAccount)
  })

  it("pins a scoped provider config write to its account: refused before the save, unpublished after it", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [] }) })
    let active = false
    const scope = {
      db: {} as never,
      assertActive: () => {
        if (!active) throw new Error("scope changed")
      },
    }
    // Switched away before the queued write began: nothing is saved.
    await expect(
      useSettingsStore.getState().setProviderConfig("openrouter", { apiKey: "sk-a" }, scope)
    ).rejects.toThrow("scope changed")
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()

    // Switched away while the write was in flight: the result never reaches the
    // next account's in-memory settings.
    active = true
    let release!: (value: AppSettings) => void
    dbSettings.saveSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = useSettingsStore
      .getState()
      .updateProviderSettings("openrouter", { apiKey: "sk-a" }, scope)
    const rejection = expect(pending).rejects.toThrow("scope changed")
    await waitForSaveStart()
    expect(dbSettings.saveSettings.mock.calls[0][1]).toEqual({ scope })
    active = false
    const nextAccount = baseSettings({ customProviders: [], defaultProvider: "anthropic" })
    useSettingsStore.setState({ settings: nextAccount })
    release(baseSettings({}))
    await rejection
    expect(useSettingsStore.getState().settings).toEqual(nextAccount)
  })
})

async function waitForSaveStart() {
  for (let index = 0; index < 50 && dbSettings.saveSettings.mock.calls.length === 0; index++)
    await new Promise((resolve) => setTimeout(resolve, 0))
  expect(dbSettings.saveSettings).toHaveBeenCalledTimes(1)
}

// ---- load ----

describe("load", () => {
  it("drops the previous profile and reads an equally dated row after an account lock", async () => {
    const stamp = 42
    storedRowIs(
      baseSettings({
        updatedAt: stamp,
        accentColor: "#143252",
        profile: { displayName: "Morning" },
      })
    )
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState()).toMatchObject({ loaded: true, accentColor: "#143252" })

    clearAccountStorageLifecycles()
    expect(useSettingsStore.getState()).toMatchObject({
      settings: null,
      accentColor: null,
      loaded: false,
      loadFailed: false,
      loadError: null,
    })

    storedRowIs(baseSettings({ updatedAt: stamp, profile: { displayName: "Evening" } }))
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().settings?.profile?.displayName).toBe("Evening")
    expect(dbSettings.getSettings).toHaveBeenCalledTimes(2)
  })

  it.each(["read", "failure"] as const)(
    "discards a pending settings %s after a lock even when another account has loaded",
    async (step) => {
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      dbSettings.getSettings.mockImplementationOnce(async () => {
        await pending
        if (step === "failure") throw new Error("closed")
        return baseSettings({ accentColor: "#143252" })
      })
      const first = useSettingsStore.getState().load()
      clearAccountStorageLifecycles()
      storedRowIs(baseSettings({ accentColor: "#ffcc88" }))
      await useSettingsStore.getState().load()
      const next = useSettingsStore.getState().settings
      expect(next?.accentColor).toBe("#ffcc88")
      release()
      await first
      expect(useSettingsStore.getState().settings).toBe(next)
      expect(useSettingsStore.getState().loadFailed).toBe(false)
    }
  )

  it("stops loading native preferences when locking during the provider update", async () => {
    tauri.isTauri.mockReturnValue(true)
    storedRowIs(baseSettings())
    ipc.setProviderEnv.mockImplementationOnce(async () => {
      clearAccountStorageLifecycles()
    })
    await useSettingsStore.getState().load()
    expect(ipc.setProviderEnv).toHaveBeenCalledTimes(1)
    expect(applyProxyToRustMock).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().loaded).toBe(false)
  })

  it("does not launch proxy detection for a profile locked before native acknowledgement", async () => {
    storedRowIs(baseSettings())
    applyProxyToRustMock.mockImplementationOnce(async () => {
      clearAccountStorageLifecycles()
      throw new Error("previous account")
    })
    await useSettingsStore.getState().load()
    expect(applyProxyToRustMock).toHaveBeenCalledTimes(1)
    expect(maybeAutoDetectProxyMock).not.toHaveBeenCalled()
    expect(dispatchDiagnosticMock).not.toHaveBeenCalled()
  })

  it("loads overlay presentation settings without controlling the host", async () => {
    jest.mocked(getWindowRole).mockReturnValue("overlay")
    tauri.isTauri.mockReturnValue(true)
    dbSettings.getSettings.mockResolvedValue(
      baseSettings({
        apiKey: "sk-x",
        networkProxy: {
          mode: "manual",
          protocol: "http",
          host: "proxy.example",
          port: 8080,
          username: "alice",
          bypass: [],
          proxyWebsockets: true,
          ipLookupEnabled: true,
        },
      })
    )
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().loaded).toBe(true)
    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(applyProxyToRustMock).not.toHaveBeenCalled()
  })

  it("hands the Host the Anthropic row's key with its address and headers", async () => {
    const providerSettings: AppSettings["providerSettings"] = {
      anthropic: {
        providerId: "anthropic",
        enabled: true,
        defaultModel: "",
        apiKey: "FAKE-ROW",
        baseURL: "https://relay.example/v1",
        customHeaders: { "X-Team": "one" },
      },
    }
    // The top-level key is no relay's: `activeProviderId` names none.
    dbSettings.getSettings.mockResolvedValue(baseSettings({ apiKey: "FAKE-OLD", providerSettings }))
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)

    await act(async () => {
      await useSettingsStore.getState().load()
    })

    expect(useSettingsStore.getState().loaded).toBe(true)
    expect(ipc.setProviderEnv.mock.calls).toEqual([
      ["FAKE-ROW", "https://relay.example/v1", { "X-Team": "one" }],
    ])
  })

  it("clears what another account left in the Host when this one has no Anthropic key", async () => {
    dbSettings.getSettings.mockResolvedValue(baseSettings())
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    expect(ipc.setProviderEnv.mock.calls).toEqual([[null, null, {}]])
  })

  it("short-circuits if already loaded", async () => {
    useSettingsStore.setState({ loaded: true, settings: baseSettings() })
    await useSettingsStore.getState().load()
    expect(dbSettings.getSettings).not.toHaveBeenCalled()
  })

  it("falls back to defaults when getSettings throws", async () => {
    dbSettings.getSettings.mockRejectedValue(new Error("db down"))
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    const s = useSettingsStore.getState()
    expect(s.loaded).toBe(true)
    expect(s.settings).toEqual({
      id: "singleton",
      settingsIconStyle: "anime",
      webReader: freshInstallWebReader(),
      language: "en",
      languageMode: "system",
      permissionMode: "default",
      alwaysAllowTools: [],
      builtinTools: {
        coreFiles: true,
        fileExtras: true,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: false,
        terminalRepl: false,
        lsp: false,
        astGrep: false,
        codeGraph: false,
        dependencyResearch: false,
        webclone: false,
      },
      updates: {
        autoCheck: true,
        checkIntervalMinutes: 360,
        autoDownload: false,
        relaunchAfterInstall: true,
        requestTimeoutSeconds: 30,
        useProxy: true,
      },
      canvasCodeSandboxEnabled: true,
    })
  })

  it("flags the defaults fallback so the session isn't silently degraded", async () => {
    dbSettings.getSettings.mockRejectedValue(new Error("db down"))
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    const s = useSettingsStore.getState()
    expect(s.loadFailed).toBe(true)
    expect(s.loadError).toBe("db down")
  })

  it("clears the failure flags on a successful load", async () => {
    useSettingsStore.setState({ loadFailed: true, loadError: "stale" })
    dbSettings.getSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    const s = useSettingsStore.getState()
    expect(s.loadFailed).toBe(false)
    expect(s.loadError).toBeNull()
  })

  it("does not push the Anthropic connection when not in Tauri", async () => {
    dbSettings.getSettings.mockResolvedValue(baseSettings())
    tauri.isTauri.mockReturnValue(false)
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
  })

  it("warns when the Host takes no connection during load", async () => {
    dbSettings.getSettings.mockResolvedValue(baseSettings())
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockRejectedValue(new Error("ipc dead"))
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    expect(console.warn).toHaveBeenCalled()
    expect(useSettingsStore.getState().loaded).toBe(true)
  })

  it("leaves the tier aliases to the routing runtime, which can tell who is ready", async () => {
    storedRowIs(
      baseSettings({
        modelMappings: undefined,
        providerSettings: {
          openai: { enabled: true },
        } as unknown as AppSettings["providerSettings"],
      })
    )
    tauri.isTauri.mockReturnValue(false)

    // Every window loads settings, a pet or tray window too.
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.modelMappings).toBeUndefined()

    await act(async () => {
      await useSettingsStore.getState().refreshTierMappings()
    })
    const aliases = useSettingsStore.getState().settings?.modelMappings?.map(({ alias }) => alias)
    expect(aliases).toContain("fast")
    expect(dbSettings.saveSettings).toHaveBeenCalledTimes(1)
  })

  it("does NOT reseed mappings on load when the user already has some", async () => {
    storedRowIs(
      baseSettings({
        modelMappings: [
          {
            id: "existing",
            alias: "fast",
            providers: [{ providerId: "openai", modelId: "gpt-4o" }],
            distribution: "priority",
            enabled: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      })
    )
    tauri.isTauri.mockReturnValue(false)

    await act(async () => {
      await useSettingsStore.getState().load()
    })

    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("repairs orphaned importedVscodeThemes on load and persists the cleanup", async () => {
    // Two import rows, but only one has a matching customTheme — the
    // other is a leftover from the historical saveSettings race.
    storedRowIs(
      baseSettings({
        customThemes: [
          {
            id: "ct-keep",
            name: "Kept",
            tokens: { light: defaultThemeColors("light"), dark: defaultThemeColors("dark") },
          },
        ],
        importedVscodeThemes: [
          {
            customThemeId: "ct-orphan",
            sourceKey: "json:gone.json:Gone",
            sourceName: "Gone",
            sourceVariant: "dark",
            importedAt: 1,
            origin: { kind: "json", fileName: "gone.json" },
          },
          {
            customThemeId: "ct-keep",
            sourceKey: "json:k.json:Kept",
            sourceName: "Kept",
            sourceVariant: "light",
            importedAt: 2,
            origin: { kind: "json", fileName: "k.json" },
          },
        ],
      })
    )
    tauri.isTauri.mockReturnValue(false)

    await act(async () => {
      await useSettingsStore.getState().load()
    })

    const cleanedRecords = useSettingsStore.getState().settings?.importedVscodeThemes
    expect(cleanedRecords).toHaveLength(1)
    expect(cleanedRecords?.[0].customThemeId).toBe("ct-keep")
    // The cleanup must be persisted so the next load doesn't redo this work.
    // (Fresh-user mapping seeding may ride along in the same patch, so match
    // on the importedVscodeThemes field specifically.)
    expect(dbSettings.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        importedVscodeThemes: [expect.objectContaining({ customThemeId: "ct-keep" })],
      }),
      // Opted out of host mirroring: the user did not ask for this cleanup, so
      // a paired client must not replay it onto its host as an edit — dropping
      // an orphaned row locally should not delete it on the desktop.
      { mirrorToHost: false }
    )
  })
})

// ---- save ----

describe("silent side-effect failures", () => {
  it("reports a proxy that never reached the Rust side", async () => {
    // Outgoing requests are now bypassing a proxy the user configured — a
    // privacy consequence that used to be a lone console.warn.
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    applyProxyToRustMock.mockRejectedValue(new Error("rust down"))
    await act(async () => {
      await useSettingsStore.getState().save({ networkProxy: { mode: "manual" } as never })
    })
    expect(dispatchDiagnosticMock).toHaveBeenCalledWith(
      expect.objectContaining({ code: "proxyApplyFailed", source: "settings" }),
      undefined,
      { hostOrigin: "background-service" }
    )
  })

  it("stays quiet when the proxy applied cleanly", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().save({ networkProxy: { mode: "manual" } as never })
    })
    expect(applyProxyToRustMock).toHaveBeenCalled()
    expect(dispatchDiagnosticMock).not.toHaveBeenCalled()
  })
})

describe("the proxy at boot", () => {
  const boot = async () => {
    tauri.isTauri.mockReturnValue(true)
    dbSettings.getSettings.mockResolvedValue(
      baseSettings({ networkProxy: { mode: "auto", host: "", port: 0 } as never })
    )
    await act(async () => {
      await useSettingsStore.getState().load()
    })
  }
  const reported = () =>
    dispatchDiagnosticMock.mock.calls.filter(([entry]) => entry.code === "proxyApplyFailed")

  it("still looks for a proxy when the stored endpoint was refused", async () => {
    applyProxyToRustMock.mockRejectedValue(new Error("PROXY_INVALID_CONFIG"))
    maybeAutoDetectProxyMock.mockResolvedValue(true)
    await boot()
    expect(maybeAutoDetectProxyMock).toHaveBeenCalledTimes(1)
    // It found one, so nothing is left to repair.
    expect(reported()).toHaveLength(0)
  })

  it("reports the refusal when that repaired nothing", async () => {
    applyProxyToRustMock.mockRejectedValue(new Error("PROXY_INVALID_CONFIG"))
    await boot()
    expect(reported()).toHaveLength(1)
  })
})

describe("retryLoad", () => {
  it("re-reads settings even though load() already ran", async () => {
    dbSettings.getSettings.mockRejectedValueOnce(new Error("db down"))
    await act(async () => {
      await useSettingsStore.getState().load()
    })
    expect(useSettingsStore.getState().loadFailed).toBe(true)

    dbSettings.getSettings.mockResolvedValue(baseSettings({ apiKey: "sk-recovered" }))
    await act(async () => {
      await useSettingsStore.getState().retryLoad()
    })

    const s = useSettingsStore.getState()
    expect(s.loadFailed).toBe(false)
    expect(s.loadError).toBeNull()
    expect(s.settings?.apiKey).toBe("sk-recovered")
  })

  it("re-flags the failure when the retry also throws", async () => {
    dbSettings.getSettings.mockRejectedValue(new Error("still down"))
    await act(async () => {
      await useSettingsStore.getState().load()
      await useSettingsStore.getState().retryLoad()
    })
    const s = useSettingsStore.getState()
    expect(s.loadFailed).toBe(true)
    expect(s.loadError).toBe("still down")
    expect(s.loaded).toBe(true)
  })
})

describe("save", () => {
  it("delegates to saveSettings and writes the result back", async () => {
    const next = baseSettings({ defaultModel: "claude-sonnet" })
    dbSettings.saveSettings.mockResolvedValue(next)
    await act(async () => {
      await useSettingsStore.getState().save({ defaultModel: "claude-sonnet" })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ defaultModel: "claude-sonnet" })
    expect(useSettingsStore.getState().settings).toEqual(next)
  })

  function mockUpdaterWrites(initial: AppSettings = baseSettings()) {
    let row = initial
    const commit = jest.fn(async (patch: Partial<AppSettings>) => {
      row = { ...row, ...patch }
      return row
    })
    dbSettings.saveSettings.mockImplementation(async (input) =>
      commit(typeof input === "function" ? input(row) : input)
    )
    return commit
  }

  it("preserves persisted rollout data and updater preferences when the two controls race", async () => {
    // The coordinator may have recorded a rollout bucket after the last render.
    useSettingsStore.setState({ settings: baseSettings() })
    mockUpdaterWrites(
      baseSettings({
        updates: { ...DEFAULT_UPDATE_SETTINGS, useProxy: false },
        updateCenter: { ...DEFAULT_UPDATE_CENTER_SETTINGS, rolloutBucket: 42 },
      })
    )

    const { saveUpdateSettings } = useSettingsStore.getState()
    await Promise.all([
      saveUpdateSettings({ updateCenter: { channel: "beta", backgroundDownloadDesktop: true } }),
      saveUpdateSettings({ checkIntervalMinutes: 15 }),
    ])
    const row = useSettingsStore.getState().settings
    expect(row?.updates).toEqual({
      ...DEFAULT_UPDATE_SETTINGS,
      autoDownload: true,
      useProxy: false,
      checkIntervalMinutes: 15,
    })
    expect(row?.updateCenter).toEqual({
      ...DEFAULT_UPDATE_CENTER_SETTINGS,
      channel: "beta",
      backgroundDownloadDesktop: true,
      rolloutBucket: 42,
    })
    await saveUpdateSettings({ autoDownload: false })
    const next = useSettingsStore.getState().settings
    expect(next?.updates?.autoDownload).toBe(false)
    expect(next?.updateCenter).toMatchObject({
      channel: "beta",
      backgroundDownloadDesktop: false,
      rolloutBucket: 42,
    })
  })

  it("serializes updater preference patches without losing earlier changes", async () => {
    const commit = mockUpdaterWrites()
    useSettingsStore.setState({ settings: baseSettings() })

    await act(async () => {
      await Promise.all([
        useSettingsStore.getState().saveUpdateSettings({ autoDownload: true }),
        useSettingsStore.getState().saveUpdateSettings({ checkIntervalMinutes: 15 }),
      ])
    })

    expect(commit).toHaveBeenLastCalledWith({
      updates: expect.objectContaining({ autoDownload: true, checkIntervalMinutes: 15 }),
    })
  })

  it("continues the updater settings queue after a failed write", async () => {
    const initialUpdates = { ...DEFAULT_UPDATE_SETTINGS }
    const settings = baseSettings({ updates: initialUpdates })
    useSettingsStore.setState({ settings })
    const commit = mockUpdaterWrites(settings)
    commit.mockRejectedValueOnce(new Error("db unavailable"))

    await expect(
      useSettingsStore.getState().saveUpdateSettings({ autoDownload: true })
    ).rejects.toThrow("db unavailable")
    await expect(
      useSettingsStore.getState().saveUpdateSettings({ useProxy: false })
    ).resolves.toBeUndefined()

    expect(commit).toHaveBeenLastCalledWith({
      updates: { ...initialUpdates, useProxy: false },
    })
  })
})

// ---- resetSettings ----

describe("resetSettings", () => {
  it("resets all preferences via save, keeping secrets/identity out of the patch", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ theme: "system" }))
    await act(async () => {
      await useSettingsStore.getState().resetSettings()
    })
    const patch = dbSettings.saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(patch).not.toHaveProperty("apiKey")
    expect(patch).not.toHaveProperty("apiBaseUrl")
    expect(patch).not.toHaveProperty("id")
    expect(patch).not.toHaveProperty("installUuid")
    expect(patch.theme).toBe("system")
  })

  it("keeps a credential the current row holds when resetting everything", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        theme: "dark",
        webdavSync: { enabled: true, baseUrl: "https://dav", password: "pw" },
      } as never),
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ theme: "system" }))
    await act(async () => {
      await useSettingsStore.getState().resetSettings()
    })
    const patch = dbSettings.saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(patch.theme).toBe("system")
    expect(patch).not.toHaveProperty("webdavSync")
  })

  it("resets just the given keys when scoped", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings({}))
    await act(async () => {
      await useSettingsStore.getState().resetSettings(["theme"])
    })
    expect(dbSettings.saveSettings).toHaveBeenLastCalledWith({ theme: "system" })
  })

  it.each([
    [false, ["theme", "modelMappings"]],
    [true, ["theme"]],
  ])("resets the aliases of this device, and never a Host's (paired: %s)", async (paired, keys) => {
    jest.mocked(aliasesFollowHost).mockReturnValue(paired)
    dbSettings.saveSettings.mockResolvedValue(baseSettings({}))
    await act(async () => {
      await useSettingsStore.getState().resetSettings(["theme", "modelMappings"])
    })
    expect(Object.keys(dbSettings.saveSettings.mock.calls.at(-1)?.[0] as object)).toEqual(keys)
    jest.mocked(aliasesFollowHost).mockReturnValue(false)
  })
})

// ---- setPluginSecurityPosture ----

describe("setPluginSecurityPosture", () => {
  it("persists the posture and writes the result back", async () => {
    const next = baseSettings({ pluginSecurityPosture: "strict" })
    dbSettings.saveSettings.mockResolvedValue(next)
    await act(async () => {
      await useSettingsStore.getState().setPluginSecurityPosture("strict")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ pluginSecurityPosture: "strict" })
    expect(useSettingsStore.getState().settings?.pluginSecurityPosture).toBe("strict")
  })
})

// ---- toggleAlwaysAllow ----

describe("toggleAlwaysAllow", () => {
  it("adds a tool when enabling and reloads", async () => {
    dbSettings.getSettings.mockResolvedValue(baseSettings({ alwaysAllowTools: ["Write"] }))
    await act(async () => {
      await useSettingsStore.getState().toggleAlwaysAllow("Write", true)
    })
    expect(dbSettings.addAlwaysAllow).toHaveBeenCalledWith("Write")
    expect(dbSettings.removeAlwaysAllow).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.alwaysAllowTools).toContain("Write")
  })

  it("removes a tool when disabling and reloads", async () => {
    dbSettings.getSettings.mockResolvedValue(baseSettings({ alwaysAllowTools: [] }))
    await act(async () => {
      await useSettingsStore.getState().toggleAlwaysAllow("Write", false)
    })
    expect(dbSettings.removeAlwaysAllow).toHaveBeenCalledWith("Write")
    expect(dbSettings.addAlwaysAllow).not.toHaveBeenCalled()
  })
})

// ---- setBuiltinToolEnabled ----

describe("setBuiltinToolEnabled", () => {
  storedRowIsStoreRow()

  beforeEach(() => {
    // Hydrate the store with a baseline settings row.
    useSettingsStore.setState({ settings: baseSettings(), loaded: true })
  })

  it("flips a single category and persists the rest", async () => {
    const after = baseSettings({
      builtinTools: {
        fileExtras: true,
        git: true,
        process: true,
        environment: true,
        shellAdvanced: false,
        terminalRepl: false,
        lsp: false,
      },
    })
    dbSettings.saveSettings.mockResolvedValue(after)
    await act(async () => {
      await useSettingsStore.getState().setBuiltinToolEnabled("process", true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      builtinTools: {
        coreFiles: true,
        fileExtras: true,
        git: true,
        process: true,
        environment: true,
        shellAdvanced: false,
        terminalRepl: false,
        lsp: false,
        astGrep: false,
        codeGraph: false,
        dependencyResearch: false,
        webclone: false,
      },
    })
    expect(useSettingsStore.getState().settings?.builtinTools.process).toBe(true)
  })

  it("falls back to defaults if settings.builtinTools was missing", async () => {
    // Older legacy row that hadn't picked up the field.
    useSettingsStore.setState({
      settings: {
        ...baseSettings(),
        // @ts-expect-error — simulating a legacy row missing the field.
        builtinTools: undefined,
      },
    })
    const after = baseSettings({
      builtinTools: {
        fileExtras: true,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: true,
      },
    })
    dbSettings.saveSettings.mockResolvedValue(after)
    await act(async () => {
      await useSettingsStore.getState().setBuiltinToolEnabled("shellAdvanced", true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      builtinTools: {
        coreFiles: true,
        fileExtras: true,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: true,
        terminalRepl: false,
        lsp: false,
        astGrep: false,
        codeGraph: false,
        dependencyResearch: false,
        webclone: false,
      },
    })
  })

  it("starts from the stored row when the store has not loaded yet", async () => {
    useSettingsStore.setState({ settings: null, loaded: false })
    const after = baseSettings({
      builtinTools: {
        fileExtras: false,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: false,
      },
    })
    dbSettings.saveSettings.mockResolvedValue(after)
    await act(async () => {
      await useSettingsStore.getState().setBuiltinToolEnabled("fileExtras", false)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      builtinTools: expect.objectContaining({ fileExtras: false, git: true }),
    })
  })
})

// ---- setWebToolsEnabled ----

describe("setWebToolsEnabled", () => {
  beforeEach(() => {
    useSettingsStore.setState({ settings: baseSettings(), loaded: true })
  })

  it("persists the web tools flag and writes the result back", async () => {
    const after = baseSettings({ webTools: { enabled: false } })
    dbSettings.saveSettings.mockResolvedValue(after)
    await act(async () => {
      await useSettingsStore.getState().setWebToolsEnabled(false)
    })
    const updater = dbSettings.saveSettings.mock.calls[0]?.[0] as (
      cur: AppSettings
    ) => Partial<AppSettings>
    expect(updater(baseSettings())).toEqual({ webTools: { enabled: false } })
    expect(useSettingsStore.getState().settings?.webTools?.enabled).toBe(false)
  })

  it("preserves preferCognia when toggling enabled", async () => {
    const initial = baseSettings({ webTools: { enabled: true, preferCognia: true } })
    useSettingsStore.setState({ settings: initial, loaded: true })
    dbSettings.saveSettings.mockImplementation(async (patchOrUpdater: unknown) => {
      const cur = useSettingsStore.getState().settings ?? initial
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (c: AppSettings) => Partial<AppSettings>)(cur)
          : (patchOrUpdater as Partial<AppSettings>)
      return baseSettings({ ...cur, ...patch })
    })
    await act(async () => {
      await useSettingsStore.getState().setWebToolsEnabled(false)
    })
    expect(useSettingsStore.getState().settings?.webTools).toEqual({
      enabled: false,
      preferCognia: true,
    })
  })
})

describe("independent reader policy actions", () => {
  function applySaveMock(fallback: () => AppSettings) {
    dbSettings.saveSettings.mockImplementation(async (patchOrUpdater: unknown) => {
      const cur = useSettingsStore.getState().settings ?? fallback()
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (c: AppSettings) => Partial<AppSettings>)(cur)
          : (patchOrUpdater as Partial<AppSettings>)
      return baseSettings({ ...cur, ...patch })
    })
  }

  beforeEach(() => {
    useSettingsStore.setState({
      settings: baseSettings({
        webTools: { enabled: true, alwaysDistill: true },
        searchProviders: DEFAULT_SEARCH_PROVIDER_SETTINGS,
      }),
    })
    applySaveMock(() => baseSettings())
  })

  it("materializes the effective fresh profile without writing provider credentials", async () => {
    await useSettingsStore.getState().setWebReaderEntry("tavily", { enabled: true })
    const expected = freshInstallWebReader()
    expected.readers.tavily!.enabled = true
    expect(useSettingsStore.getState().settings?.webReader).toEqual(expected)
    expect(useSettingsStore.getState().settings?.searchProviders).toBe(
      DEFAULT_SEARCH_PROVIDER_SETTINGS
    )
  })

  it("starts from the fresh policy when the stored profile has a future version", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        webReader: { version: 8, future: "opaque" },
        webTools: { enabled: true, alwaysDistill: true },
      }),
    })
    await useSettingsStore.getState().setWebReaderDefault("jina")
    expect(useSettingsStore.getState().settings?.webReader).toEqual({
      ...freshInstallWebReader(),
      defaultReader: "jina",
    })
  })

  it("persists full profiles and individual settings while preserving reader entries", async () => {
    await useSettingsStore.getState().setWebReader(freshInstallWebReader())
    await useSettingsStore.getState().setWebReaderDistillation("required")
    await useSettingsStore.getState().setWebReaderExternalFallback("configured")
    await useSettingsStore.getState().setWebReaderDefault("direct")
    expect(useSettingsStore.getState().settings?.webReader).toEqual({
      ...freshInstallWebReader(),
      distillation: "required",
      externalFallback: "configured",
      defaultReader: "direct",
    })
    for (const [patchOrUpdater] of dbSettings.saveSettings.mock.calls) {
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (c: AppSettings) => Partial<AppSettings>)(baseSettings())
          : (patchOrUpdater as Partial<AppSettings>)
      expect(Object.keys(patch)).toEqual(["webReader"])
    }
  })

  it("loads the persisted profile if the store has not loaded", async () => {
    useSettingsStore.setState({ settings: null })
    applySaveMock(() => baseSettings({ webReader: freshInstallWebReader() }))
    await useSettingsStore.getState().setWebReaderDistillation("best-effort")
    expect(useSettingsStore.getState().settings?.webReader).toEqual({
      ...freshInstallWebReader(),
      distillation: "best-effort",
    })
  })

  it("keeps the legacy always-distill switch and the Reader distillation in step", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        webTools: { enabled: true },
        webReader: { ...freshInstallWebReader(), distillation: "off" },
      }),
    })
    await useSettingsStore.getState().setWebToolsAlwaysDistill(true)
    expect(useSettingsStore.getState().settings?.webReader).toMatchObject({
      distillation: "required",
    })
    expect(useSettingsStore.getState().settings?.webTools?.alwaysDistill).toBe(true)
    await useSettingsStore.getState().setWebToolsAlwaysDistill(false)
    expect(useSettingsStore.getState().settings?.webReader).toMatchObject({ distillation: "off" })
    // Turning the switch off never overrides a deliberately chosen best-effort.
    await useSettingsStore.getState().setWebReaderDistillation("best-effort")
    await useSettingsStore.getState().setWebToolsAlwaysDistill(false)
    expect(useSettingsStore.getState().settings?.webReader).toMatchObject({
      distillation: "best-effort",
    })
  })

  it("updates per-operation Cognia preferences independently", async () => {
    await useSettingsStore.getState().setWebToolsPreferCogniaSearch(true)
    await useSettingsStore.getState().setWebToolsPreferCogniaFetch(false)
    expect(useSettingsStore.getState().settings?.webTools).toEqual({
      enabled: true,
      alwaysDistill: true,
      preferCogniaSearch: true,
      preferCogniaFetch: false,
    })
  })

  it("reuses the generic provider updater for engine, endpoint, grant and model", async () => {
    const patch = {
      engine: "google",
      baseUrl: "https://search.example",
      allowPrivateEndpoint: true,
      model: "chosen-model",
    }
    await useSettingsStore.getState().setSearchProviderSettings("searxng", patch)
    const updater = dbSettings.saveSettings.mock.calls[0]?.[0] as (
      cur: AppSettings
    ) => Partial<AppSettings>
    expect(typeof updater).toBe("function")
    expect(updater(baseSettings())).toEqual({
      searchProviders: {
        ...DEFAULT_SEARCH_PROVIDER_SETTINGS,
        searxng: { ...DEFAULT_SEARCH_PROVIDER_SETTINGS.searxng, ...patch },
      },
    })
  })
})

// ---- setWebToolsAllowPrivateHosts / setWebToolsAlwaysDistill ----

describe("setWebToolsAllowPrivateHosts / setWebToolsAlwaysDistill", () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: baseSettings({ webTools: { enabled: true, preferCognia: true } }),
      loaded: true,
    })
    dbSettings.saveSettings.mockImplementation(async (patchOrUpdater: unknown) => {
      const cur = useSettingsStore.getState().settings ?? baseSettings()
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (c: AppSettings) => Partial<AppSettings>)(cur)
          : (patchOrUpdater as Partial<AppSettings>)
      return baseSettings({ ...cur, ...patch })
    })
  })

  it("persists allowPrivateHosts while preserving other web-tools flags", async () => {
    await act(async () => {
      await useSettingsStore.getState().setWebToolsAllowPrivateHosts(true)
    })
    expect(useSettingsStore.getState().settings?.webTools).toEqual({
      enabled: true,
      preferCognia: true,
      allowPrivateHosts: true,
    })
  })

  it("persists alwaysDistill while preserving other web-tools flags", async () => {
    await act(async () => {
      await useSettingsStore.getState().setWebToolsAlwaysDistill(true)
    })
    expect(useSettingsStore.getState().settings?.webTools).toEqual({
      enabled: true,
      preferCognia: true,
      alwaysDistill: true,
    })
    expect(useSettingsStore.getState().settings?.webReader).toMatchObject({
      distillation: "required",
    })
  })
})

// ---- setSkillToolEnabled / setSlashCommandToolEnabled ----

describe("self-invocation tool toggles", () => {
  storedRowIsStoreRow()

  beforeEach(() => {
    useSettingsStore.setState({ settings: baseSettings(), loaded: true })
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings(patch))
  })

  it("persists the Skill tool flag, preserving the other toggle", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { slashCommand: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setSkillToolEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { slashCommand: true, skill: true },
    })
  })

  it("persists the SlashCommand tool flag", async () => {
    await act(async () => {
      await useSettingsStore.getState().setSlashCommandToolEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { slashCommand: true },
    })
    expect(useSettingsStore.getState().settings?.selfInvokeTools?.slashCommand).toBe(true)
  })

  it("persists the team-collaboration tool flag, preserving other toggles", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { skill: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setTeamCollaborationToolEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { skill: true, teamCollaboration: true },
    })
  })

  it("persists the spawn-task tool flag, preserving other toggles", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { skill: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setSpawnTaskToolEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { skill: true, spawnTask: true },
    })
  })

  it("persists the pet tool flag, preserving other toggles", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { skill: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setPetToolsEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { skill: true, pet: true },
    })
  })

  it("persists the session-messaging tool flag, preserving other toggles", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { skill: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setSessionMessagingToolEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { skill: true, sessionMessaging: true },
    })
  })

  it("persists the template tools flag, preserving other toggles", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ selfInvokeTools: { skill: true } }),
      loaded: true,
    })
    await act(async () => {
      await useSettingsStore.getState().setTemplateToolsEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      selfInvokeTools: { skill: true, templates: true },
    })
  })
})

// ---- setProviderConfig / setDefaultProvider — Anthropic sidecar restart ----
//
// Regression coverage for the bug where editing a built-in provider's
// baseURL/apiKey persisted to Dexie and pushed to the Rust ApiKeyState but
// never restarted the sidecar — so the Anthropic native dispatcher (which
// only reads env at process spawn) kept using the stale value indefinitely.

describe("setProviderConfig — anthropic env push + debounced restart", () => {
  storedRowIsStoreRow()

  const keyed = (row: Partial<UserProviderSettings> = {}): AppSettings["providerSettings"] => ({
    anthropic: {
      providerId: "anthropic",
      enabled: true,
      defaultModel: "",
      apiKey: "FAKE-ROW",
      ...row,
    },
  })

  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it("pushes env and schedules a debounced restart when editing anthropic's baseURL as the default provider", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://restart-1.example.com" })
    })

    expect(ipc.setProviderEnv.mock.calls).toEqual([
      ["FAKE-ROW", "https://restart-1.example.com", {}],
    ])
    expect(ipc.restartSidecar).not.toHaveBeenCalled()

    jest.advanceTimersByTime(800)

    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it.each(["config", "default"])(
    "does not restart the sidecar when locking during the %s provider update",
    async (operation) => {
      tauri.isTauri.mockReturnValue(true)
      ipc.setProviderEnv.mockImplementationOnce(async () => {
        clearAccountStorageLifecycles()
      })
      ipc.restartSidecar.mockResolvedValue(undefined)
      const previous = baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() })
      useSettingsStore.setState({ settings: previous })
      dbSettings.saveSettings.mockResolvedValue({
        ...previous,
        providerSettings: keyed({ baseURL: "https://locked.example.com" }),
      })

      if (operation === "config") {
        await useSettingsStore
          .getState()
          .setProviderConfig("anthropic", { baseURL: "https://locked.example.com" })
      } else {
        await useSettingsStore.getState().setDefaultProvider("anthropic")
      }
      expect(ipc.setProviderEnv).toHaveBeenCalledTimes(1)
      jest.advanceTimersByTime(800)
      expect(ipc.restartSidecar).not.toHaveBeenCalled()
      expect(useSettingsStore.getState().settings).toBeNull()
    }
  )

  it("cancels a scheduled provider restart when its account locks", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await useSettingsStore
      .getState()
      .setProviderConfig("anthropic", { baseURL: "https://locked.example.com" })
    expect(ipc.setProviderEnv).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBeGreaterThan(0)
    clearAccountStorageLifecycles()
    jest.advanceTimersByTime(800)
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("coalesces rapid successive edits into a single restart", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://coalesce-1.example.com" })
    })
    jest.advanceTimersByTime(400)
    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://coalesce-2.example.com" })
    })
    jest.advanceTimersByTime(400)
    expect(ipc.restartSidecar).not.toHaveBeenCalled()

    jest.advanceTimersByTime(400)
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("does not schedule an extra restart when the resolved (apiKey, baseURL) pair is unchanged", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://dedup.example.com" })
    })
    jest.advanceTimersByTime(800)
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://dedup.example.com" })
    })
    jest.advanceTimersByTime(800)
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("does not schedule a redundant debounced restart after switching to anthropic when a following edit is identical", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    const anthropicCfg = {
      providerId: "anthropic",
      enabled: true,
      defaultModel: "",
      apiKey: "sk-switch",
      baseURL: "https://switch.example.com",
    }
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({
        defaultProvider: "anthropic",
        providerSettings: { anthropic: anthropicCfg },
        ...patch,
      })
    )

    // Switching the default to anthropic restarts immediately.
    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("anthropic")
    })
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)

    // A following config edit with the same (apiKey, baseURL) must NOT schedule
    // a second (debounced) restart — the immediate one already applied it.
    await act(async () => {
      await useSettingsStore.getState().setProviderConfig("anthropic", {
        apiKey: "sk-switch",
        baseURL: "https://switch.example.com",
      })
    })
    jest.advanceTimersByTime(800)
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("does NOT push env or restart for a non-anthropic provider, even as the default", async () => {
    tauri.isTauri.mockReturnValue(true)
    useSettingsStore.setState({ settings: baseSettings({ defaultProvider: "openrouter" }) })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "openrouter", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("openrouter", { baseURL: "https://openrouter-proxy.example.com" })
    })
    jest.advanceTimersByTime(800)

    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("keeps the Host's copy current without a restart while another provider is the default", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "openrouter", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "openrouter", ...patch })
    )

    await act(async () => {
      await useSettingsStore.getState().setProviderConfig("anthropic", {
        baseURL: "https://not-default.example.com",
        customHeaders: { "X-Team": "two" },
      })
    })
    jest.advanceTimersByTime(800)

    expect(ipc.setProviderEnv.mock.calls).toEqual([
      ["FAKE-ROW", "https://not-default.example.com", { "X-Team": "two" }],
    ])
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("takes a removed key away from the Host and the running process", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "openrouter", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "openrouter", ...patch })
    )

    await act(async () => {
      await useSettingsStore.getState().setProviderConfig("anthropic", { apiKey: "" })
    })
    jest.advanceTimersByTime(800)

    expect(ipc.setProviderEnv.mock.calls).toEqual([[null, null, {}]])
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("ends an active CC Switch relay when the row's key is edited", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({
        defaultProvider: "anthropic",
        activeProviderId: "ccswitch:claude:relay",
        apiKey: "FAKE-RELAY",
        apiBaseUrl: "https://relay.example/v1",
        providerSettings: keyed({ apiKey: "FAKE-RELAY", baseURL: "https://relay.example/v1" }),
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { apiKey: "FAKE-MINE", baseURL: "" })
    })

    expect(useSettingsStore.getState().settings).toMatchObject({
      activeProviderId: undefined,
      apiKey: undefined,
      apiBaseUrl: undefined,
    })
    expect(ipc.setProviderEnv.mock.calls).toEqual([["FAKE-MINE", null, {}]])
  })

  it("does NOT push env or restart when not in Tauri", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore
        .getState()
        .setProviderConfig("anthropic", { baseURL: "https://web-mode.example.com" })
    })
    jest.advanceTimersByTime(800)

    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("does NOT push env when the patch touches neither apiKey nor baseURL", async () => {
    tauri.isTauri.mockReturnValue(true)
    useSettingsStore.setState({
      settings: baseSettings({ defaultProvider: "anthropic", providerSettings: keyed() }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ defaultProvider: "anthropic", ...patch })
    )

    await act(async () => {
      await useSettingsStore.getState().setProviderConfig("anthropic", { defaultModel: "opus" })
    })
    jest.advanceTimersByTime(800)

    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })
})

describe("provider mutation persistence", () => {
  storedRowIsStoreRow()

  it("updates provider UI preferences optimistically while persistence is pending", async () => {
    const initial = baseSettings({
      providerUIPreferences: { statusFilter: "all", sortBy: "name" },
    })
    useSettingsStore.setState({ settings: initial })
    let resolveWrite!: () => void
    dbSettings.saveSettings.mockImplementationOnce(
      (patch) =>
        new Promise((resolve) => {
          resolveWrite = () => resolve(baseSettings({ ...initial, ...patch }))
        })
    )

    const pending = useSettingsStore.getState().setProviderUIPreferences({ statusFilter: "error" })
    await Promise.resolve()
    await Promise.resolve()

    expect(useSettingsStore.getState().providerUIPreferences.statusFilter).toBe("error")

    resolveWrite()
    await pending
  })

  it("rolls back optimistic provider UI preferences when persistence fails", async () => {
    const initial = baseSettings({
      providerUIPreferences: { statusFilter: "all", sortBy: "name" },
    })
    useSettingsStore.setState({ settings: initial })
    dbSettings.saveSettings.mockRejectedValueOnce(new Error("db unavailable"))

    await expect(
      useSettingsStore.getState().setProviderUIPreferences({ statusFilter: "error" })
    ).rejects.toThrow("db unavailable")

    expect(useSettingsStore.getState().providerUIPreferences.statusFilter).toBe("all")
    expect(useSettingsStore.getState().settings?.providerUIPreferences?.statusFilter).toBe("all")
  })

  it("serializes rapid provider patches without losing fields from an earlier write", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({
        providerSettings: {
          openai: {
            providerId: "openai",
            enabled: true,
            defaultModel: "gpt-4.1",
          },
        },
      }),
    })

    let releaseFirst!: () => void
    dbSettings.saveSettings
      .mockImplementationOnce(
        (patch) =>
          new Promise((resolve) => {
            releaseFirst = () => resolve(baseSettings(patch))
          })
      )
      .mockImplementationOnce(async (patch) => baseSettings(patch))

    const first = useSettingsStore.getState().setProviderConfig("openai", {
      apiKey: "sk-new",
    })
    const second = useSettingsStore.getState().setProviderConfig("openai", {
      baseURL: "https://proxy.example.com/v1",
    })

    await waitForSaveStart()

    releaseFirst()
    await Promise.all([first, second])

    expect(dbSettings.saveSettings).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        providerSettings: expect.objectContaining({
          openai: expect.objectContaining({
            apiKey: "sk-new",
            baseURL: "https://proxy.example.com/v1",
          }),
        }),
      })
    )
  })

  it("continues the provider mutation queue after a failed write", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({ settings: baseSettings({ providerSettings: {} }) })
    dbSettings.saveSettings
      .mockRejectedValueOnce(new Error("db unavailable"))
      .mockImplementationOnce(async (patch) => baseSettings(patch))

    await expect(
      useSettingsStore.getState().setProviderConfig("openai", { apiKey: "lost" })
    ).rejects.toThrow("db unavailable")
    await expect(
      useSettingsStore.getState().setProviderConfig("openai", { apiKey: "saved" })
    ).resolves.toBeUndefined()

    expect(dbSettings.saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerSettings: expect.objectContaining({
          openai: expect.objectContaining({ apiKey: "saved" }),
        }),
      })
    )
  })

  it("removes dangling default, routing, and UI references with a custom provider", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({
        defaultProvider: "custom-gateway",
        defaultModel: "custom-model",
        providerSettings: {
          openai: {
            providerId: "openai",
            enabled: true,
            defaultModel: "gpt-4.1",
          },
        },
        customProviders: [
          {
            id: "custom-gateway",
            providerId: "custom-gateway",
            isCustom: true,
            name: "Custom Gateway",
            customName: "Custom Gateway",
            baseURL: "https://gateway.example.com/v1",
            apiProtocol: "openai",
            customModels: ["custom-model"],
            models: ["custom-model"],
            defaultModel: "custom-model",
            enabled: true,
          },
        ],
        modelMappings: [
          {
            id: "mixed",
            alias: "balanced",
            providers: [
              { providerId: "custom-gateway", modelId: "custom-model" },
              { providerId: "openai", modelId: "gpt-4.1" },
            ],
            distribution: "priority",
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        providerUIPreferences: {
          selectedProviderId: "custom-gateway",
        },
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({
        ...useSettingsStore.getState().settings,
        ...patch,
      })
    )

    await useSettingsStore.getState().removeCustomProvider("custom-gateway")

    expect(dbSettings.saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        customProviders: [],
        // Nothing picks the next default for the user.
        defaultProvider: undefined,
        defaultModel: undefined,
        modelMappings: [
          expect.objectContaining({
            providers: [{ providerId: "openai", modelId: "gpt-4.1" }],
          }),
        ],
        providerUIPreferences: expect.objectContaining({
          selectedProviderId: undefined,
        }),
      })
    )
  })
})

describe("setDefaultProvider — anthropic env push + immediate restart", () => {
  storedRowIsStoreRow()

  it("pushes env and restarts immediately when switching the default provider to anthropic", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockResolvedValue(undefined)
    ipc.restartSidecar.mockResolvedValue(undefined)
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            defaultModel: "",
            apiKey: "sk-anthropic",
            baseURL: "https://proxy.example.com",
          },
        },
        ...patch,
      })
    )

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("anthropic")
    })

    expect(ipc.setProviderEnv).toHaveBeenCalledWith("sk-anthropic", "https://proxy.example.com", {})
    expect(ipc.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("does NOT push env or restart when switching the default provider to a non-anthropic provider", async () => {
    tauri.isTauri.mockReturnValue(true)
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("openrouter")
    })

    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("does NOT push env or restart when not in Tauri", async () => {
    tauri.isTauri.mockReturnValue(false)
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("anthropic")
    })

    expect(ipc.setProviderEnv).not.toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })

  it("warns when setProviderEnv rejects", async () => {
    tauri.isTauri.mockReturnValue(true)
    ipc.setProviderEnv.mockRejectedValue(new Error("ipc gone"))
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("anthropic")
    })

    expect(console.warn).toHaveBeenCalled()
    expect(ipc.restartSidecar).not.toHaveBeenCalled()
  })
})

// ---- setDefaultProvider — defaultModel pairing ----
//
// Switching the default provider must keep the (defaultModel, defaultProvider)
// pair coherent: a stale model from the previous provider would otherwise be
// sent to the new provider's base URL on the next turn.

describe("setDefaultProvider — defaultModel sync", () => {
  storedRowIsStoreRow()

  it("rewrites a foreign defaultModel to the new provider's configured default", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
        providerSettings: {
          deepseek: { providerId: "deepseek", enabled: true, defaultModel: "deepseek-v4-pro" },
        },
      } as never),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("deepseek")
    })

    expect(dbSettings.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" })
    )
  })

  it("keeps the current defaultModel when the new provider can serve it", async () => {
    tauri.isTauri.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({
        defaultProvider: "openai",
        defaultModel: "deepseek-v4-pro",
        providerSettings: {
          deepseek: { providerId: "deepseek", enabled: true, enabledModels: ["deepseek-v4-pro"] },
        },
      } as never),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))

    await act(async () => {
      await useSettingsStore.getState().setDefaultProvider("deepseek")
    })

    const patch = dbSettings.saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(patch.defaultProvider).toBe("deepseek")
    expect("defaultModel" in patch).toBe(false)
  })
})

// ---- Web search setters (top-level) ----

describe("simple search setters delegating to saveSettings", () => {
  const cases: Array<[keyof ReturnType<typeof useSettingsStore.getState>, unknown, string]> = [
    ["setSearchEnabled", true, "searchEnabled"],
    ["setSearchMaxResults", 25, "searchMaxResults"],
    ["setSearchFallbackEnabled", false, "searchFallbackEnabled"],
    ["setDefaultSearchProvider", "tavily", "defaultSearchProvider"],
    ["setDefaultSearchType", "news", "defaultSearchType"],
    ["setDefaultSearchDepth", "advanced", "defaultSearchDepth"],
    ["setDefaultSearchRecency", "week", "defaultSearchRecency"],
    ["setDefaultSearchCountry", "US", "defaultSearchCountry"],
    ["setDefaultSearchLanguage", "en", "defaultSearchLanguage"],
    ["setDefaultIncludeDomains", ["a.com"], "defaultIncludeDomains"],
    ["setDefaultExcludeDomains", ["b.com"], "defaultExcludeDomains"],
    ["setDefaultIncludeAnswer", true, "defaultIncludeAnswer"],
    ["setDefaultIncludeRawContent", true, "defaultIncludeRawContent"],
    ["setSearchCacheEnabled", true, "searchCacheEnabled"],
    ["setSearchCacheTTL", 60_000, "searchCacheTTL"],
    ["setSearchCacheMaxEntries", 200, "searchCacheMaxEntries"],
    ["setSearchSafeSearchEnabled", true, "searchSafeSearchEnabled"],
    ["setSearchSafeSearchLevel", "strict", "searchSafeSearchLevel"],
    ["setDefaultSearchSources", ["src-1"], "defaultSearchSources"],
    ["setRoutingFallbackEnabled", false, "routingFallbackEnabled"],
  ]

  it.each(cases)("%s persists patch and updates state", async (action, value, fieldName) => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fn = (useSettingsStore.getState() as any)[action]
      await fn(value)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ [fieldName]: value })
  })

  it("setSourceVerificationSettings merges atomically via functional saveSettings updater", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSourceVerificationSettings({
        enabled: true,
        minimumCredibilityScore: 0.5,
        autoFilterLowCredibility: true,
        showVerificationBadges: true,
        trustedDomains: ["example.com"],
        blockedDomains: [],
      })
    })
    const updater = dbSettings.saveSettings.mock.calls[0]?.[0]
    expect(typeof updater).toBe("function")
    expect(
      (updater as (cur: AppSettings) => Partial<AppSettings>)(baseSettings())
        .sourceVerificationSettings
    ).toMatchObject({
      enabled: true,
      minimumCredibilityScore: 0.5,
      trustedDomains: ["example.com"],
    })
  })
})

// ---- Skill bundle mirrors ----

describe("setSkillBundleMirrors", () => {
  it("applies defaults (both on) when no prior value exists", async () => {
    useSettingsStore.setState({ settings: baseSettings(), loaded: true })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSkillBundleMirrors({ codex: false })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      skillBundleMirrors: { claude: true, codex: false },
    })
  })

  it("merges with existing partial value rather than replacing", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ skillBundleMirrors: { claude: false, codex: true } }),
      loaded: true,
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSkillBundleMirrors({ codex: false })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      skillBundleMirrors: { claude: false, codex: false },
    })
  })
})

describe("resolveSkillBundleMirrors", () => {
  it("returns both-on defaults when settings is null", async () => {
    const { resolveSkillBundleMirrors } = await import("./settings-store")
    expect(resolveSkillBundleMirrors(null)).toEqual({ claude: true, codex: true })
    expect(resolveSkillBundleMirrors(undefined)).toEqual({ claude: true, codex: true })
  })

  it("returns both-on when skillBundleMirrors is missing", async () => {
    const { resolveSkillBundleMirrors } = await import("./settings-store")
    expect(resolveSkillBundleMirrors(baseSettings())).toEqual({ claude: true, codex: true })
  })

  it("preserves user-set false values", async () => {
    const { resolveSkillBundleMirrors } = await import("./settings-store")
    expect(
      resolveSkillBundleMirrors(
        baseSettings({ skillBundleMirrors: { claude: false, codex: false } })
      )
    ).toEqual({ claude: false, codex: false })
  })
})

// ---- Skill panel prefs ----

describe("setSkillPanelPrefs", () => {
  it("persists a partial patch when no prior value exists", async () => {
    useSettingsStore.setState({ settings: baseSettings(), loaded: true })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSkillPanelPrefs({ density: "compact", viewMode: "grid" })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      skillPanelPrefs: { density: "compact", viewMode: "grid" },
    })
  })

  it("merges over an existing partial rather than replacing it", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ skillPanelPrefs: { density: "compact", showTags: true } }),
      loaded: true,
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore
        .getState()
        .setSkillPanelPrefs({ showTags: false, autoEnableNew: false })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      skillPanelPrefs: { density: "compact", showTags: false, autoEnableNew: false },
    })
  })
})

describe("setLastSkillView", () => {
  it("merges over the existing last-view snapshot", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ lastSkillView: { tab: "browse", sort: "name" } }),
      loaded: true,
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setLastSkillView({ sort: "usage", tag: "yaml" })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      lastSkillView: { tab: "browse", sort: "usage", tag: "yaml" },
    })
  })
})

describe("resolveSkillPanelPrefs (re-export)", () => {
  it("applies defaults when settings has no prefs", async () => {
    const { resolveSkillPanelPrefs } = await import("./settings-store")
    const resolved = resolveSkillPanelPrefs(baseSettings().skillPanelPrefs)
    expect(resolved.density).toBe("comfortable")
    expect(resolved.autoEnableNew).toBe(true)
    expect(resolved.showDescription).toBe(true)
  })

  it("honors stored overrides", async () => {
    const { resolveSkillPanelPrefs } = await import("./settings-store")
    const resolved = resolveSkillPanelPrefs({ density: "compact", enabledWarnThreshold: 5 })
    expect(resolved.density).toBe("compact")
    expect(resolved.enabledWarnThreshold).toBe(5)
  })
})

// ---- Per-provider mutators ----

function resolveSaveArg(
  callArg: unknown,
  current: AppSettings = baseSettings()
): Partial<AppSettings> {
  return typeof callArg === "function"
    ? (callArg as (cur: AppSettings) => Partial<AppSettings>)(current)
    : (callArg as Partial<AppSettings>)
}

describe("setSearchProviderEnabled / ApiKey / Priority / Settings", () => {
  it("falls back to default providers when settings is null", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderEnabled("tavily", true)
    })
    const calledWith = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0]) as {
      searchProviders: typeof DEFAULT_SEARCH_PROVIDER_SETTINGS
    }
    expect(calledWith.searchProviders.tavily.enabled).toBe(true)
    // Other providers untouched
    expect(calledWith.searchProviders.perplexity.enabled).toBe(
      DEFAULT_SEARCH_PROVIDER_SETTINGS.perplexity.enabled
    )
  })

  it("merges into the existing providers map", async () => {
    const cur = baseSettings({
      searchProviders: {
        ...DEFAULT_SEARCH_PROVIDER_SETTINGS,
        tavily: { providerId: "tavily", apiKey: "old", enabled: false, priority: 1 },
      },
    })
    useSettingsStore.setState({ settings: cur })
    dbSettings.saveSettings.mockResolvedValue(cur)
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderApiKey("tavily", "new-key")
    })
    const arg = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0], cur) as {
      searchProviders: { tavily: { apiKey: string; enabled: boolean } }
    }
    expect(arg.searchProviders.tavily.apiKey).toBe("new-key")
    // Untouched fields preserved
    expect(arg.searchProviders.tavily.enabled).toBe(false)
  })

  it("setSearchProviderPriority writes priority", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderPriority("tavily", 9)
    })
    const arg = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0]) as {
      searchProviders: { tavily: { priority: number } }
    }
    expect(arg.searchProviders.tavily.priority).toBe(9)
  })

  it("setSearchProviderSettings merges a partial patch", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore
        .getState()
        .setSearchProviderSettings("tavily", { enabled: true, priority: 4 })
    })
    const arg = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0]) as {
      searchProviders: {
        tavily: { providerId: string; apiKey: string; enabled: boolean; priority: number }
      }
    }
    expect(arg.searchProviders.tavily).toEqual({
      providerId: "tavily",
      apiKey: "",
      enabled: true,
      priority: 4,
    })
  })

  it("setSearchProviderEnabled accepts a batch of ids atomically and promotes default when needed", async () => {
    const cur = baseSettings({
      defaultSearchProvider: "tavily",
      searchProviders: {
        ...DEFAULT_SEARCH_PROVIDER_SETTINGS,
        brave: { providerId: "brave", apiKey: "BSA-key", enabled: false, priority: 2 },
        exa: { providerId: "exa", apiKey: "exa-key", enabled: false, priority: 3 },
      },
    })
    dbSettings.saveSettings.mockResolvedValue(cur)
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderEnabled(["brave", "exa"], true)
    })
    const patch = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0], cur)
    expect(patch.searchProviders?.brave?.enabled).toBe(true)
    expect(patch.searchProviders?.exa?.enabled).toBe(true)
    expect(patch.defaultSearchProvider).toBe("brave")
  })
})

// ---- Provider circuit breaker ----

describe("setSearchProviderHealthSettings", () => {
  beforeEach(() => {
    // The breaker is a process-wide singleton — drop it so a prior test's
    // setConfig can't leak into this one.
    resetProviderHealth()
  })

  it("normalizes+clamps the patch, applies it to the live breaker, and persists it", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings(patch))
    const setConfigSpy = jest.spyOn(getProviderHealth(), "setConfig")

    await act(async () => {
      await useSettingsStore
        .getState()
        .setSearchProviderHealthSettings({ failureThreshold: 99, cooldownMs: 1 })
    })

    const expected = { enabled: true, failureThreshold: 10, cooldownMs: 5000 }
    expect(setConfigSpy).toHaveBeenCalledWith(expected)
    expect(getProviderHealth().getConfig()).toEqual(expected)
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ searchProviderHealth: expected })
    expect(useSettingsStore.getState().settings?.searchProviderHealth).toEqual(expected)
  })

  it("merges over the persisted value instead of replacing it", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        searchProviderHealth: { enabled: false, failureThreshold: 5, cooldownMs: 60_000 },
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings(patch))

    await act(async () => {
      await useSettingsStore.getState().setSearchProviderHealthSettings({ cooldownMs: 120_000 })
    })

    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      searchProviderHealth: { enabled: false, failureThreshold: 5, cooldownMs: 120_000 },
    })
    expect(getProviderHealth().getConfig()).toEqual({
      enabled: false,
      failureThreshold: 5,
      cooldownMs: 120_000,
    })
  })
})

describe("resetSearchProviderHealth", () => {
  beforeEach(() => {
    resetProviderHealth()
  })

  it("clears runtime breaker state without touching persistence", async () => {
    const health = getProviderHealth()
    health.recordResult("tavily", false)
    health.recordResult("tavily", false)
    health.recordResult("tavily", false)
    expect(health.snapshotAll(["tavily"]).tavily.consecutiveFailures).toBeGreaterThan(0)

    useSettingsStore.getState().resetSearchProviderHealth("tavily")

    expect(health.snapshotAll(["tavily"]).tavily.consecutiveFailures).toBe(0)
    expect(health.circuitState("tavily")).toBe("closed")
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("clears every provider when no id is given", () => {
    const health = getProviderHealth()
    health.recordResult("tavily", false)
    health.recordResult("exa", false)

    useSettingsStore.getState().resetSearchProviderHealth()

    expect(health.snapshotAll(["tavily", "exa"]).tavily.consecutiveFailures).toBe(0)
    expect(health.snapshotAll(["tavily", "exa"]).exa.consecutiveFailures).toBe(0)
  })
})

// ---- incrementSearchUsage ----

describe("incrementSearchUsage", () => {
  it("is a no-op when settings is null", () => {
    useSettingsStore.getState().incrementSearchUsage("tavily", 100, true)
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("seeds default usage stats on first call and increments counters", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())

    act(() => {
      useSettingsStore.getState().incrementSearchUsage("tavily", 250, true)
    })

    const stats = useSettingsStore.getState().settings?.searchUsageStats
    expect(stats?.tavily.searchCount).toBe(1)
    expect(stats?.tavily.totalResponseTime).toBe(250)
    expect(stats?.tavily.errorCount).toBe(0)
    expect(stats?.tavily.lastUsedAt).not.toBeNull()
  })

  it("counts errors when success is false", () => {
    useSettingsStore.setState({
      settings: baseSettings({
        searchUsageStats: {
          ...createDefaultSearchUsageStats(),
          tavily: { ...createDefaultSearchUsageEntry(), searchCount: 5 },
        },
      }),
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())

    act(() => {
      useSettingsStore.getState().incrementSearchUsage("tavily", 50, false)
    })

    const stats = useSettingsStore.getState().settings?.searchUsageStats
    expect(stats?.tavily.searchCount).toBe(6)
    expect(stats?.tavily.errorCount).toBe(1)
  })

  it("warns when the background save rejects", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    dbSettings.saveSettings.mockRejectedValue(new Error("disk full"))
    act(() => {
      useSettingsStore.getState().incrementSearchUsage("tavily", 1, true)
    })
    // Allow the microtask queue to flush so the .catch fires
    await Promise.resolve()
    await Promise.resolve()
    expect(console.warn).toHaveBeenCalled()
  })

  it("resetSearchUsageStats writes a fresh stats object", async () => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    await act(async () => {
      await useSettingsStore.getState().resetSearchUsageStats()
    })
    const arg = dbSettings.saveSettings.mock.calls[0]?.[0] as {
      searchUsageStats: ReturnType<typeof createDefaultSearchUsageStats>
    }
    expect(arg.searchUsageStats.tavily).toEqual(createDefaultSearchUsageEntry())
  })
})

// ---- Custom search sources ----

describe("custom search sources", () => {
  const source = { id: "src1", name: "Source 1", url: "https://x.com", domain: "x.com" }

  it("addCustomSearchSource adds a new entry", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customSearchSources: [] }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ customSearchSources: [source] }))
    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await useSettingsStore.getState().addCustomSearchSource(source as any)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ customSearchSources: [source] })
  })

  it("addCustomSearchSource is a no-op when the id already exists", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customSearchSources: [source] }) })
    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await useSettingsStore.getState().addCustomSearchSource(source as any)
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("addCustomSearchSource handles the no-existing-list case (empty default)", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customSearchSources: undefined }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ customSearchSources: [source] }))
    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await useSettingsStore.getState().addCustomSearchSource(source as any)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ customSearchSources: [source] })
  })

  it("removeCustomSearchSource filters by id and tolerates missing list", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customSearchSources: [source] }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ customSearchSources: [] }))
    await act(async () => {
      await useSettingsStore.getState().removeCustomSearchSource(source.id)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ customSearchSources: [] })

    // No source list — must still call save with [] (filter on undefined defaults to [])
    useSettingsStore.setState({ settings: baseSettings({ customSearchSources: undefined }) })
    dbSettings.saveSettings.mockClear()
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ customSearchSources: [] }))
    await act(async () => {
      await useSettingsStore.getState().removeCustomSearchSource("anything")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ customSearchSources: [] })
  })
})

// ---- Coverage for fallback branches ----

describe("fallback branches (existing-map-missing-id and friends)", () => {
  it("setSearchProviderEnabled falls back to DEFAULT entry when providers map lacks the id", async () => {
    // providers map exists but is empty — forces `providers[id] ?? defaults[id]` fallback
    const cur = baseSettings({
      searchProviders: {} as Record<string, never>,
    })
    useSettingsStore.setState({ settings: cur })
    dbSettings.saveSettings.mockResolvedValue(cur)
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderEnabled("tavily", true)
    })
    const arg = resolveSaveArg(dbSettings.saveSettings.mock.calls[0]?.[0], cur) as {
      searchProviders: { tavily: { providerId: string; enabled: boolean } }
    }
    expect(arg.searchProviders.tavily.enabled).toBe(true)
    expect(arg.searchProviders.tavily.providerId).toBe("tavily")
  })

  it("setSearchProviderApiKey, Priority, Settings all use the same fallback", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ searchProviders: {} as Record<string, never> }),
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())

    await act(async () => {
      await useSettingsStore.getState().setSearchProviderApiKey("tavily", "X")
    })
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderPriority("tavily", 7)
    })
    await act(async () => {
      await useSettingsStore.getState().setSearchProviderSettings("tavily", { enabled: true })
    })

    expect(dbSettings.saveSettings).toHaveBeenCalledTimes(3)
  })

  it("incrementSearchUsage seeds an entry from defaults when stats is present but lacks the id", () => {
    useSettingsStore.setState({
      settings: baseSettings({
        searchUsageStats: {} as Record<string, never>,
      }),
    })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    act(() => {
      useSettingsStore.getState().incrementSearchUsage("tavily", 100, true)
    })
    const stats = useSettingsStore.getState().settings?.searchUsageStats
    expect(stats?.tavily.searchCount).toBe(1)
    expect(stats?.tavily.totalResponseTime).toBe(100)
  })
})

// ----------------------------------------------------------------------------
// Appearance setters
// ----------------------------------------------------------------------------

describe("appearance setters", () => {
  it("refreshes the effective language in system mode without writing device changes to the host", () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-Hans-CN"])
    try {
      useSettingsStore.setState({
        settings: baseSettings({
          language: "en",
          languageMode: "system",
        }),
      })
      useSettingsStore.getState().refreshSystemLanguage()
      expect(useSettingsStore.getState().settings?.language).toBe("zh-CN")
      expect(useSettingsStore.getState().language).toBe("zh-CN")
      expect(dbSettings.saveSettings).not.toHaveBeenCalled()
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings!,
          language: "en",
          languageMode: "manual",
        },
      })
      useSettingsStore.getState().refreshSystemLanguage()
      expect(useSettingsStore.getState().settings?.language).toBe("en")
    } finally {
      languages.mockRestore()
    }
  })

  const { DEFAULT_BACKGROUND_SETTINGS } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@cognia/plugin-contract/types/appearance/index") as {
      DEFAULT_BACKGROUND_SETTINGS: {
        enabled: boolean
        activeId: string | null
        scope: "all" | "global" | "chat" | "canvas" | "sidebar"
        blurPx: number
        opacity: number
        position: "cover" | "contain" | "tile" | "center"
      }
    }

  type Wallpaper = {
    id: string
    name: string
    kind: "image" | "gradient" | "color"
    builtin: boolean
    createdAt: number
    source: { kind: "gradient"; css: string } | { kind: "color"; value: string }
  }

  const wp = (id: string, builtin = false): Wallpaper => ({
    id,
    name: id,
    kind: "gradient",
    builtin,
    createdAt: 1,
    source: { kind: "gradient", css: "linear-gradient(0deg, #fff, #000)" },
  })

  it("setBackground merges patch into the saved row", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ background: { ...DEFAULT_BACKGROUND_SETTINGS } }),
    })
    dbSettings.saveSettings.mockImplementation(async (patch) =>
      baseSettings({ background: patch.background })
    )
    await act(async () => {
      await useSettingsStore.getState().setBackground({ blurPx: 8, opacity: 0.7 })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      background: { ...DEFAULT_BACKGROUND_SETTINGS, blurPx: 8, opacity: 0.7 },
    })
  })

  it("chooseTheme points at one theme, drops the others and emits what it wrote", () => {
    useSettingsStore.setState({ settings: baseSettings({ activeCustomThemeId: "ct-1" }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    act(() => {
      useSettingsStore.getState().chooseTheme({ kind: "plugin", id: "demo.neon" })
    })
    const patch = {
      colorTheme: "default",
      activePluginThemeId: "demo.neon",
      activeCustomThemeId: null,
      activeThemePackId: null,
    }
    const s = useSettingsStore.getState()
    expect(s.settings).toMatchObject(patch)
    // Flat projection kept in sync by the `set` wrapper.
    expect(s.activePluginThemeId).toBe("demo.neon")
    expect(dbSettings.saveSettings).toHaveBeenCalledWith(patch)
    expect(mockedEmit).toHaveBeenCalledWith(messageBus.SystemEvents.THEME_CHANGED, patch)
  })

  it("chooseTheme for one mode leaves the other as it was", () => {
    const nord = { kind: "preset", id: "nord" } as const
    useSettingsStore.setState({ settings: baseSettings({ activeCustomThemeId: "ct-1" }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
    act(() => useSettingsStore.getState().chooseTheme(nord, "dark"))
    expect(useSettingsStore.getState()).toMatchObject({
      activeCustomThemeId: "ct-1",
      darkModeTheme: nord,
    })
    act(() => useSettingsStore.getState().chooseTheme({ kind: "preset", id: "ocean" }, "light"))
    expect(useSettingsStore.getState()).toMatchObject({
      colorTheme: "ocean",
      activeCustomThemeId: null,
      darkModeTheme: nord,
    })
    act(() => useSettingsStore.getState().chooseTheme({ kind: "preset", id: "moss" }))
    expect(useSettingsStore.getState()).toMatchObject({ colorTheme: "moss", darkModeTheme: null })
  })

  it("dropTheme and deleteCustomTheme clear a theme from whichever mode had it", () => {
    const mine = { kind: "custom", id: "ct-1" } as const
    const row = { id: "ct-1", name: "Mine" }
    const state = () => useSettingsStore.getState()
    dbSettings.saveSettings.mockResolvedValue(baseSettings())

    useSettingsStore.setState({ settings: baseSettings({ darkModeTheme: mine }) })
    act(() => state().dropTheme({ kind: "plugin", id: "ct-1" }))
    expect(state().darkModeTheme).toEqual(mine)
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
    act(() => state().dropTheme(mine))
    expect(state().darkModeTheme).toEqual({ kind: "preset", id: "default" })

    useSettingsStore.setState({
      settings: baseSettings({ customThemes: [row], darkModeTheme: mine, colorTheme: "ocean" }),
    })
    act(() => state().deleteCustomTheme("ct-1"))
    expect(state()).toMatchObject({
      customThemes: [],
      darkModeTheme: { kind: "preset", id: "ocean" },
    })
  })

  it("setAccentColor persists the override and emits THEME_CHANGED", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().setAccentColor("#ff0000")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ accentColor: "#ff0000" })
    expect(useSettingsStore.getState().accentColor).toBe("#ff0000")
    expect(mockedEmit).toHaveBeenCalledWith(messageBus.SystemEvents.THEME_CHANGED, {
      accentColor: "#ff0000",
    })
  })

  it("setAccentColor(null) clears the override", async () => {
    useSettingsStore.setState({ settings: baseSettings({ accentColor: "#ff0000" }) })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().setAccentColor(null)
    })
    expect(useSettingsStore.getState().accentColor).toBeNull()
  })

  it("addWallpaper ignores duplicates by id", async () => {
    const existing = wp("a")
    useSettingsStore.setState({ settings: baseSettings({ wallpapers: [existing] }) })
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ wallpapers: [existing] }))
    await act(async () => {
      await useSettingsStore.getState().addWallpaper(existing)
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("addWallpaper appends a new wallpaper", async () => {
    useSettingsStore.setState({ settings: baseSettings({ wallpapers: [] }) })
    const incoming = wp("b")
    dbSettings.saveSettings.mockResolvedValue(baseSettings({ wallpapers: [incoming] }))
    await act(async () => {
      await useSettingsStore.getState().addWallpaper(incoming)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ wallpapers: [incoming] })
  })

  it("updateWallpaper merges into the matching row, preserving id", async () => {
    const existing = wp("a")
    useSettingsStore.setState({ settings: baseSettings({ wallpapers: [existing] }) })
    dbSettings.saveSettings.mockImplementation(async (p) =>
      baseSettings({ wallpapers: p.wallpapers })
    )
    await act(async () => {
      await useSettingsStore
        .getState()
        .updateWallpaper("a", { name: "renamed", id: "ignored" } as Partial<Wallpaper>)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      wallpapers: [{ ...existing, name: "renamed" }],
    })
  })

  it("updateWallpaper is a no-op when id is unknown", async () => {
    useSettingsStore.setState({ settings: baseSettings({ wallpapers: [wp("a")] }) })
    await act(async () => {
      await useSettingsStore.getState().updateWallpaper("missing", { name: "x" })
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("deleteWallpaper refuses built-in wallpapers", async () => {
    const builtin = wp("preset", true)
    useSettingsStore.setState({ settings: baseSettings({ wallpapers: [builtin] }) })
    await act(async () => {
      await useSettingsStore.getState().deleteWallpaper("preset")
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("deleteWallpaper clears active background when the deleted one was active", async () => {
    const a = wp("a")
    const b = wp("b")
    useSettingsStore.setState({
      settings: baseSettings({
        wallpapers: [a, b],
        background: {
          ...DEFAULT_BACKGROUND_SETTINGS,
          enabled: true,
          activeId: "a",
        },
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().deleteWallpaper("a")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      wallpapers: [b],
      background: { ...DEFAULT_BACKGROUND_SETTINGS, activeId: null, enabled: false },
    })
  })

  it("deleteWallpaper without active match only filters the list", async () => {
    const a = wp("a")
    const b = wp("b")
    useSettingsStore.setState({
      settings: baseSettings({
        wallpapers: [a, b],
        background: { ...DEFAULT_BACKGROUND_SETTINGS, activeId: "b", enabled: true },
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().deleteWallpaper("a")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ wallpapers: [b] })
  })

  it("setActiveWallpaper enables background when given an id", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ background: { ...DEFAULT_BACKGROUND_SETTINGS } }),
    })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().setActiveWallpaper("wp-1")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      background: { ...DEFAULT_BACKGROUND_SETTINGS, activeId: "wp-1", enabled: true },
    })
  })

  it("setActiveWallpaper(null) disables background", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        background: { ...DEFAULT_BACKGROUND_SETTINGS, activeId: "x", enabled: true },
      }),
    })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().setActiveWallpaper(null)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      background: { ...DEFAULT_BACKGROUND_SETTINGS, activeId: null, enabled: false },
    })
  })

  it("setCustomCss + setCustomCssEnabled save through", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().setCustomCss("body { color: red; }")
      await useSettingsStore.getState().setCustomCssEnabled(true)
    })
    expect(dbSettings.saveSettings).toHaveBeenNthCalledWith(1, {
      customCss: "body { color: red; }",
    })
    expect(dbSettings.saveSettings).toHaveBeenNthCalledWith(2, { customCssEnabled: true })
  })

  it("addImportedTheme replaces an existing record for the same customThemeId", async () => {
    const r1 = {
      customThemeId: "ct-1",
      sourceName: "old",
      sourceVariant: "dark" as const,
      importedAt: 1,
      origin: { kind: "json" as const, fileName: "a.json" },
    }
    const r2 = { ...r1, sourceName: "new", importedAt: 2 }
    useSettingsStore.setState({ settings: baseSettings({ importedVscodeThemes: [r1] }) })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().addImportedTheme(r2)
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({ importedVscodeThemes: [r2] })
  })

  it("removeImportedTheme filters by customThemeId", async () => {
    const records = [
      {
        customThemeId: "ct-1",
        sourceName: "a",
        sourceVariant: "light" as const,
        importedAt: 1,
        origin: { kind: "json" as const, fileName: "a.json" },
      },
      {
        customThemeId: "ct-2",
        sourceName: "b",
        sourceVariant: "dark" as const,
        importedAt: 2,
        origin: { kind: "json" as const, fileName: "b.json" },
      },
    ]
    useSettingsStore.setState({ settings: baseSettings({ importedVscodeThemes: records }) })
    dbSettings.saveSettings.mockImplementation(async (p) => baseSettings(p))
    await act(async () => {
      await useSettingsStore.getState().removeImportedTheme("ct-1")
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      importedVscodeThemes: [records[1]],
    })
  })
})

describe("repairImportedVscodeThemes", () => {
  const { repairImportedVscodeThemes } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("./settings-store") as typeof import("./settings-store")

  it("returns the same object reference when nothing needs repair", () => {
    const s = baseSettings({
      customThemes: [{ id: "ct-1", name: "Dracula" }],
      importedVscodeThemes: [
        {
          customThemeId: "ct-1",
          sourceKey: "json:dracula.json:Dracula",
          sourceName: "Dracula",
          sourceVariant: "dark",
          importedAt: 1,
          origin: { kind: "json", fileName: "dracula.json" },
        },
      ],
    })
    expect(repairImportedVscodeThemes(s)).toBe(s)
  })

  it("drops history rows whose customThemeId no longer exists", () => {
    const s = baseSettings({
      customThemes: [{ id: "ct-keep", name: "Kept" }],
      importedVscodeThemes: [
        {
          customThemeId: "ct-orphan",
          sourceKey: "json:gone.json:Gone",
          sourceName: "Gone",
          sourceVariant: "dark",
          importedAt: 1,
          origin: { kind: "json", fileName: "gone.json" },
        },
        {
          customThemeId: "ct-keep",
          sourceKey: "json:k.json:Kept",
          sourceName: "Kept",
          sourceVariant: "light",
          importedAt: 2,
          origin: { kind: "json", fileName: "k.json" },
        },
      ],
    })
    const out = repairImportedVscodeThemes(s)
    expect(out).not.toBe(s)
    expect(out.importedVscodeThemes).toHaveLength(1)
    expect(out.importedVscodeThemes?.[0].customThemeId).toBe("ct-keep")
  })

  it("collapses duplicate sourceKey rows to the most recent importedAt", () => {
    const s = baseSettings({
      customThemes: [
        { id: "ct-1", name: "Night Owl" },
        { id: "ct-2", name: "Night Owl" },
      ],
      importedVscodeThemes: [
        {
          customThemeId: "ct-1",
          sourceKey: "vsix:night-owl.vsix:themes/Night Owl-color-theme.json",
          sourceName: "Night Owl",
          sourceVariant: "dark",
          importedAt: 100,
          origin: {
            kind: "vsix",
            vsixName: "night-owl.vsix",
            themePath: "themes/Night Owl-color-theme.json",
          },
        },
        {
          customThemeId: "ct-2",
          sourceKey: "vsix:night-owl.vsix:themes/Night Owl-color-theme.json",
          sourceName: "Night Owl",
          sourceVariant: "dark",
          importedAt: 200,
          origin: {
            kind: "vsix",
            vsixName: "night-owl.vsix",
            themePath: "themes/Night Owl-color-theme.json",
          },
        },
      ],
    })
    const out = repairImportedVscodeThemes(s)
    expect(out.importedVscodeThemes).toHaveLength(1)
    expect(out.importedVscodeThemes?.[0].customThemeId).toBe("ct-2")
  })

  it("preserves rows that have no sourceKey (pre-fix data) instead of folding them by name", () => {
    const s = baseSettings({
      customThemes: [
        { id: "ct-1", name: "Old A" },
        { id: "ct-2", name: "Old B" },
      ],
      importedVscodeThemes: [
        {
          customThemeId: "ct-1",
          sourceName: "Old A",
          sourceVariant: "dark",
          importedAt: 1,
          origin: { kind: "json", fileName: "old.json" },
        },
        {
          customThemeId: "ct-2",
          sourceName: "Old B",
          sourceVariant: "dark",
          importedAt: 2,
          origin: { kind: "json", fileName: "old.json" },
        },
      ],
    })
    const out = repairImportedVscodeThemes(s)
    expect(out).toBe(s)
  })
})

// ---- Alias routing actions ----

describe("routing actions", () => {
  storedRowIsStoreRow()

  const mapping = (id: string, alias: string) => ({
    id,
    alias,
    providers: [{ providerId: "openai", modelId: "gpt-4o" }],
    distribution: "priority" as const,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })

  beforeEach(() => {
    dbSettings.saveSettings.mockImplementation(async (p: Partial<AppSettings>) =>
      baseSettings({ ...(useSettingsStore.getState().settings ?? {}), ...p })
    )
  })

  it("setRoutingConfig merges the patch over the current (or default) config", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    await act(async () => {
      await useSettingsStore.getState().setRoutingConfig({ strategy: "cost" })
    })
    expect(dbSettings.saveSettings).toHaveBeenCalledWith({
      routingConfig: expect.objectContaining({ strategy: "cost", maxFallbackAttempts: 3 }),
    })
  })

  it("setRoutingConfig hands an edit the stored config", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    await act(async () => {
      await useSettingsStore.getState().setRoutingConfig(({ maxFallbackAttempts }) => ({
        maxFallbackAttempts: maxFallbackAttempts + 1,
      }))
    })
    expect(useSettingsStore.getState().settings?.routingConfig?.maxFallbackAttempts).toBe(4)
  })

  it("upsertModelMapping appends a new mapping and stamps updatedAt", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    await act(async () => {
      await useSettingsStore.getState().upsertModelMapping(mapping("m1", "fast"))
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0].modelMappings
    expect(saved).toHaveLength(1)
    expect(saved[0].alias).toBe("fast")
    expect(saved[0].updatedAt).toBeGreaterThan(1)
  })

  it("skips a queued tier refresh when the stored row already has the right mappings", async () => {
    const stored = baseSettings({ modelMappings: [mapping("custom", "review")] })
    storedRowIs(stored)
    useSettingsStore.setState({
      loaded: true,
      settings: baseSettings({
        providerSettings: {
          openai: { enabled: true },
        } as unknown as AppSettings["providerSettings"],
      }),
    })

    await useSettingsStore.getState().refreshTierMappings()

    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings).toEqual(stored)
  })

  it("upsertModelMapping replaces an existing mapping by id", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ modelMappings: [mapping("m1", "fast"), mapping("m2", "smart")] }),
    })
    await act(async () => {
      await useSettingsStore.getState().upsertModelMapping({ ...mapping("m1", "faster") })
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0].modelMappings
    expect(saved).toHaveLength(2)
    expect(saved.find((m: { id: string }) => m.id === "m1")?.alias).toBe("faster")
  })

  it("upsertModelMapping refuses the name of another alias and of automatic routing", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ modelMappings: [mapping("m1", "fast")] }),
    })
    const { upsertModelMapping } = useSettingsStore.getState()
    await expect(upsertModelMapping(mapping("m2", "Fast"))).rejects.toMatchObject({
      problem: "taken",
    })
    await expect(upsertModelMapping(mapping("m2", "auto"))).rejects.toMatchObject({
      problem: "reserved",
    })
    expect(useSettingsStore.getState().settings?.modelMappings).toHaveLength(1)
  })

  it("removeModelMapping drops by id", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ modelMappings: [mapping("m1", "fast"), mapping("m2", "smart")] }),
    })
    await act(async () => {
      await useSettingsStore.getState().removeModelMapping("m1")
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0].modelMappings
    expect(saved.map((m: { id: string }) => m.id)).toEqual(["m2"])
  })

  it("activateRoutingPreset(merge) snapshots, adapts to enabled providers, and merges by alias", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        modelMappings: [mapping("m1", "fast"), mapping("m2", "custom-alias")],
        providerSettings: {
          deepseek: { providerId: "deepseek", enabled: true, defaultModel: "" },
          groq: { providerId: "groq", enabled: false, defaultModel: "" },
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().activateRoutingPreset("budget", "merge")
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0]
    // Snapshot captured for revert.
    expect(saved.routingPresets.activePresetId).toBe("preset-budget")
    expect(saved.routingPresets.preActivationSnapshot.mappings).toHaveLength(2)
    // Strategy comes from the preset.
    expect(saved.routingConfig.strategy).toBe("cost")
    // The user's non-preset alias survives a merge; the preset's "fast"
    // replaces the user's "fast".
    const aliases = saved.modelMappings.map((m: { alias: string }) => m.alias)
    expect(aliases).toContain("custom-alias")
    expect(aliases.filter((a: string) => a === "fast")).toHaveLength(1)
    // groq is disabled -> no groq entries survive adaptation (deepseek +
    // always-enabled anthropic remain eligible).
    const providers = saved.modelMappings.flatMap((m: { providers: { providerId: string }[] }) =>
      m.providers.map((p) => p.providerId)
    )
    expect(providers).not.toContain("groq")
  })

  it("activateRoutingPreset(overwrite) replaces the whole mapping list", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        modelMappings: [mapping("m2", "custom-alias")],
        providerSettings: {
          deepseek: { providerId: "deepseek", enabled: true, defaultModel: "" },
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().activateRoutingPreset("budget", "overwrite")
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0]
    expect(saved.modelMappings.map((m: { alias: string }) => m.alias)).not.toContain("custom-alias")
  })

  it("revertRoutingPreset restores the snapshot and clears activation state", async () => {
    const original = [mapping("m1", "fast")]
    useSettingsStore.setState({
      settings: baseSettings({
        modelMappings: [mapping("p1", "preset-thing")],
        routingPresets: {
          customPresets: [],
          activePresetId: "preset-budget",
          preActivationSnapshot: {
            strategy: "balanced",
            mappings: original,
            routingConfig: {
              strategy: "balanced",
              providerConstraints: [],
              maxFallbackAttempts: 3,
            },
            timestamp: 1,
          },
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().revertRoutingPreset()
    })
    const saved = dbSettings.saveSettings.mock.calls[0][0]
    expect(saved.modelMappings).toEqual(original)
    expect(saved.routingPresets.activePresetId).toBeNull()
    expect(saved.routingPresets.preActivationSnapshot).toBeNull()
  })

  it("revertRoutingPreset is a no-op without a snapshot", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    await act(async () => {
      await useSettingsStore.getState().revertRoutingPreset()
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })

  it("activateRoutingPreset is a no-op for an unknown preset id", async () => {
    useSettingsStore.setState({ settings: baseSettings() })
    await act(async () => {
      await useSettingsStore.getState().activateRoutingPreset("nope" as never, "merge")
    })
    expect(dbSettings.saveSettings).not.toHaveBeenCalled()
  })
})

// ---- plugin bus mirroring ----

describe("plugin-facing setters emit on the message bus", () => {
  beforeEach(() => {
    dbSettings.saveSettings.mockResolvedValue(baseSettings())
  })

  it("setTheme emits THEME_CHANGED", async () => {
    await act(async () => {
      await useSettingsStore.getState().setTheme("dark")
    })
    expect(mockedEmit).toHaveBeenCalledWith(messageBus.SystemEvents.THEME_CHANGED, {
      theme: "dark",
    })
  })

  it("setLanguage emits SETTINGS_CHANGED", async () => {
    await act(async () => {
      await useSettingsStore.getState().setLanguage("zh-CN" as never)
    })
    expect(mockedEmit).toHaveBeenCalledWith(messageBus.SystemEvents.SETTINGS_CHANGED, {
      language: "zh-CN",
    })
  })
})

// ---- onboarding (ADR-0122) ----

describe("onboarding actions", () => {
  beforeEach(() => {
    dbSettings.saveSettings.mockImplementation(async (p: Partial<AppSettings>) => baseSettings(p))
  })

  const savedProgress = () =>
    (dbSettings.saveSettings.mock.calls[0]?.[0] as Partial<AppSettings>).onboardingProgress

  it("advanceOnboarding records the step without stamping a terminal state", async () => {
    await act(async () => {
      await useSettingsStore.getState().advanceOnboarding("scan")
    })
    expect(savedProgress()).toMatchObject({ lastStep: "scan" })
    expect(savedProgress()?.completedAt).toBeUndefined()
    expect(savedProgress()?.skippedAt).toBeUndefined()
  })

  it("advanceOnboarding preserves an existing record instead of resetting it", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        onboardingProgress: { version: 1, path: "runtime_skipped", lastStep: "welcome" },
        onboardingProfile: { intent: "extract-text" },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().advanceOnboarding("first-run")
    })
    expect(savedProgress()).toMatchObject({
      version: 1,
      path: "runtime_skipped",
      lastStep: "first-run",
    })
  })

  it("completeOnboarding stamps completedAt and drops lastStep", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        onboardingProgress: { version: 1, path: "runtime_skipped", lastStep: "first-run" },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().completeOnboarding()
    })
    // lastStep must go: leaving it set would make a Settings re-run reopen the
    // final step rather than the flow.
    expect(savedProgress()).toMatchObject({ path: "completed" })
    expect(savedProgress()?.lastStep).toBeUndefined()
    expect(Date.parse(savedProgress()!.completedAt!)).not.toBeNaN()
  })

  it("completeOnboarding clears a skip left by an earlier exit", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        onboardingProgress: {
          version: 2,
          path: "provider_skipped",
          lastStep: "provider",
          skippedAt: "2026-08-01T00:00:00.000Z",
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().completeOnboarding()
    })
    expect(savedProgress()).toMatchObject({ path: "completed" })
    expect(savedProgress()?.skippedAt).toBeUndefined()
  })

  it("skipOnboarding clears the completion of a Settings re-run it cut short", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        onboardingProgress: {
          version: 2,
          path: "completed",
          completedAt: "2026-08-01T00:00:00.000Z",
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().skipOnboarding("provider_skipped", "provider")
    })
    expect(savedProgress()).toMatchObject({ path: "provider_skipped", lastStep: "provider" })
    expect(savedProgress()?.completedAt).toBeUndefined()
  })

  it("skipOnboarding records why and where, so re-entry can resume", async () => {
    await act(async () => {
      await useSettingsStore.getState().skipOnboarding("provider_skipped", "provider")
    })
    expect(savedProgress()).toMatchObject({ path: "provider_skipped", lastStep: "provider" })
    expect(Date.parse(savedProgress()!.skippedAt!)).not.toBeNaN()
  })

  it("dismissOnboardingFinishBar flips only the bar flag", async () => {
    useSettingsStore.setState({
      settings: baseSettings({
        onboardingProgress: {
          version: 1,
          path: "runtime_skipped",
          skippedAt: "2026-08-01T00:00:00.000Z",
        },
      }),
    })
    await act(async () => {
      await useSettingsStore.getState().dismissOnboardingFinishBar()
    })
    expect(savedProgress()).toMatchObject({
      path: "runtime_skipped",
      skippedAt: "2026-08-01T00:00:00.000Z",
      finishBarDismissed: true,
    })
  })

  it("setOnboardingProfile merges rather than replaces", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ onboardingProfile: { intent: "read-folder" } }),
    })
    await act(async () => {
      await useSettingsStore.getState().setOnboardingProfile({ characterId: "char-1" })
    })
    const saved = dbSettings.saveSettings.mock.calls[0]?.[0] as Partial<AppSettings>
    expect(saved.onboardingProfile).toEqual({ intent: "read-folder", characterId: "char-1" })
  })
})

// The flat plugin-facing fields are re-derived on every `set({ settings })`,
// and the derive allocates fresh objects (`{...DEFAULTS, ...slice}`) while
// `saveSettings` resolves a wholly fresh row. Subscribers therefore used to
// receive a new `background`/`wallpapers` reference on EVERY unrelated write
// — `BackgroundApplier` re-ran its pipeline and re-minted the wallpaper's
// blob URL, the visible flash when generating a theme. The reconciler keeps
// references stable when the contents did not actually change.
describe("flat field reference stability", () => {
  const stableBackground = () => ({
    ...DEFAULT_BACKGROUND_SETTINGS,
    enabled: true,
    activeId: "wp-1",
    opacity: 0.8,
  })

  const gradientRow = (id: string) => ({
    id,
    name: id,
    kind: "gradient" as const,
    builtin: false,
    createdAt: 1,
    source: { kind: "gradient" as const, css: "linear-gradient(0deg, #fff, #000)" },
  })

  it("keeps untouched slices referentially stable across the create+activate theme pair", async () => {
    const bg = stableBackground()
    const list = [gradientRow("a")]
    dbSettings.saveSettings.mockImplementation(async (patch) => ({
      ...baseSettings({ background: { ...bg }, wallpapers: [...list] }),
      ...patch,
    }))
    // Seed the flat fields via a wrapped write (setState bypasses it).
    useSettingsStore.setState({
      settings: baseSettings({ background: bg, wallpapers: list }),
    })
    await act(async () => {
      await useSettingsStore.getState().setAccentColor("#123456")
    })
    const backgroundBefore = useSettingsStore.getState().background
    const wallpapersBefore = useSettingsStore.getState().wallpapers
    expect(backgroundBefore.opacity).toBe(0.8)

    act(() => {
      const id = useSettingsStore.getState().createCustomTheme({
        name: "Generated",
        baseVariant: "dark",
      })
      useSettingsStore.getState().chooseTheme({ kind: "custom", id })
    })

    const state = useSettingsStore.getState()
    expect(state.activeCustomThemeId).not.toBeNull()
    expect(state.background).toBe(backgroundBefore)
    expect(state.wallpapers).toBe(wallpapersBefore)
  })

  it("keeps references stable when a save returns a fresh-but-identical row", async () => {
    const bg = stableBackground()
    // Every resolution returns NEW nested objects with identical content —
    // exactly what a fresh Dexie read hands back.
    dbSettings.saveSettings.mockImplementation(async (patch) => ({
      ...baseSettings({ background: { ...bg } }),
      ...patch,
    }))
    useSettingsStore.setState({ settings: baseSettings({ background: { ...bg } }) })
    await act(async () => {
      await useSettingsStore.getState().setAccentColor("#123456")
    })
    const before = useSettingsStore.getState().background

    await act(async () => {
      await useSettingsStore.getState().setAccentColor("#654321")
    })
    expect(useSettingsStore.getState().background).toBe(before)
  })

  it("still delivers a new object when the slice actually changed", async () => {
    const bg = stableBackground()
    dbSettings.saveSettings.mockImplementation(async (patch) => ({
      ...baseSettings({ background: { ...bg } }),
      ...patch,
    }))
    useSettingsStore.setState({ settings: baseSettings({ background: { ...bg } }) })
    await act(async () => {
      await useSettingsStore.getState().setAccentColor("#123456")
    })
    const before = useSettingsStore.getState().background

    await act(async () => {
      await useSettingsStore.getState().setBackground({ blurPx: 9 })
    })
    const after = useSettingsStore.getState().background
    expect(after).not.toBe(before)
    expect(after.blurPx).toBe(9)
    expect(after.opacity).toBe(0.8)
  })
})

describe("custom provider writes keep the submitted transport", () => {
  storedRowIsStoreRow()

  const draft = {
    customName: "Gateway",
    baseURL: "https://gw.example/v1",
    apiKey: "",
    apiProtocol: "anthropic" as const,
    customModels: ["m"],
  }

  function savedCustomProviders() {
    const patch = dbSettings.saveSettings.mock.calls.at(-1)?.[0] as Partial<AppSettings>
    return patch.customProviders ?? []
  }

  beforeEach(() => {
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))
  })

  it("keeps headers and inference defaults on first creation", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [] }) })
    await useSettingsStore.getState().addCustomProvider({
      ...draft,
      customHeaders: { "x-tenant-id": "acme" },
      inferenceDefaults: { temperature: 0.1 },
    })
    expect(savedCustomProviders()[0]).toMatchObject({
      customHeaders: { "x-tenant-id": "acme" },
      inferenceDefaults: { temperature: 0.1 },
    })
  })

  it("keeps the name/models aliases in step with the edited fields", async () => {
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [] }) })
    const id = await useSettingsStore.getState().addCustomProvider(draft)
    useSettingsStore.setState({
      settings: baseSettings({ customProviders: savedCustomProviders() }),
    })
    await useSettingsStore
      .getState()
      .updateCustomProvider(id, { customName: "Renamed", customModels: ["m2"] })
    expect(savedCustomProviders()[0]).toMatchObject({
      customName: "Renamed",
      name: "Renamed",
      customModels: ["m2"],
      models: ["m2"],
    })
  })

  it("drops a discovered model list when the endpoint changes", async () => {
    const row = {
      id: "c",
      providerId: "c",
      isCustom: true as const,
      enabled: true,
      defaultModel: "m",
      apiKey: "k",
      baseURL: "https://old.example/v1",
      apiProtocol: "openai" as const,
      customName: "C",
      name: "C",
      customModels: ["m"],
      models: ["m"],
      discoveredModels: [{ id: "old-engine-model" }],
      discoveredModelsLastFetched: 1,
    }
    useSettingsStore.setState({ settings: baseSettings({ customProviders: [row] }) })
    await useSettingsStore.getState().updateCustomProvider("c", { baseURL: "https://new/v1" })
    expect(savedCustomProviders()[0].discoveredModels).toBeUndefined()
    expect(savedCustomProviders()[0].discoveredModelsLastFetched).toBeUndefined()
  })
})

describe("setProviderConfig — discovered model identity", () => {
  storedRowIsStoreRow()

  beforeEach(() => {
    dbSettings.saveSettings.mockImplementation(async (patch) => baseSettings({ ...patch }))
  })

  const existing = {
    providerId: "ollama",
    enabled: true,
    defaultModel: "llama",
    baseURL: "http://engine-a:11434",
    discoveredModels: [{ id: "llama" }],
    discoveredModelsLastFetched: 5,
  }

  function savedOllama() {
    const patch = dbSettings.saveSettings.mock.calls.at(-1)?.[0] as Partial<AppSettings>
    return patch.providerSettings?.ollama
  }

  it("drops the list when the endpoint or key changes", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ providerSettings: { ollama: existing } }),
    })
    await useSettingsStore.getState().setProviderConfig("ollama", { baseURL: "http://engine-b" })
    expect(savedOllama()?.discoveredModels).toBeUndefined()
  })

  it("keeps the list across unrelated edits and when the write supplies a new one", async () => {
    useSettingsStore.setState({
      settings: baseSettings({ providerSettings: { ollama: existing } }),
    })
    await useSettingsStore.getState().setProviderConfig("ollama", { defaultModel: "qwen" })
    expect(savedOllama()?.discoveredModels).toEqual([{ id: "llama" }])

    await useSettingsStore.getState().setProviderConfig("ollama", {
      baseURL: "http://engine-b",
      discoveredModels: [{ id: "qwen" }],
      discoveredModelsLastFetched: 9,
    })
    expect(savedOllama()?.discoveredModels).toEqual([{ id: "qwen" }])
  })
})

describe("webReader and webTools atomic functional updates", () => {
  it("uses functional saveSettings updaters so concurrent toggles never clobber each other", async () => {
    let persisted = baseSettings()
    dbSettings.saveSettings.mockImplementation(async (patchOrUpdater: unknown) => {
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (cur: AppSettings) => Partial<AppSettings>)(persisted)
          : (patchOrUpdater as Partial<AppSettings>)
      persisted = { ...persisted, ...patch }
      return persisted
    })
    useSettingsStore.setState({ settings: persisted })

    await Promise.all([
      useSettingsStore.getState().setWebReaderEntry("jina", { enabled: true }),
      useSettingsStore.getState().setWebReaderDistillation("best-effort"),
      useSettingsStore.getState().setWebToolsPreferCogniaSearch(true),
      useSettingsStore.getState().setWebToolsAllowPrivateHosts(true),
    ])

    expect(persisted.webReader).toMatchObject({
      distillation: "best-effort",
      readers: expect.objectContaining({ jina: expect.objectContaining({ enabled: true }) }),
    })
    expect(persisted.webTools).toMatchObject({
      preferCogniaSearch: true,
      allowPrivateHosts: true,
    })
  })
})
