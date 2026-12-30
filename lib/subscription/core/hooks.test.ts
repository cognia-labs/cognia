/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"
import {
  getSecretStoreReadiness,
  setSecretStoreReadiness,
} from "@/lib/credentials/secret-store-readiness"

import type {
  AccountSummary,
  ProviderPreset,
} from "@cognia/plugin-contract/types/subscription/index"

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const isTauriMock = jest.fn(() => true)
const localAccount = { unlockedAccountId: "local-a" as string | null }
const settingsState: { settings: Record<string, unknown> } = { settings: { customProviders: [] } }
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(settingsState),
}))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (state: unknown) => unknown) => selector(localAccount),
}))
jest.mock("@/lib/tauri", () => ({
  isTauri: () => isTauriMock(),
}))

const transport = {
  listAccounts: jest.fn<Promise<AccountSummary[]>, [unknown]>(),
  listSubscriptionProviderIds: jest.fn<Promise<string[]>, [boolean?]>(),
  getActiveAccount: jest.fn<Promise<{ activeAccountId?: string; env: [] }>, [unknown]>(),
  setActiveAccount: jest.fn<Promise<void>, [unknown, string | null]>(),
  renameAccount: jest.fn<Promise<void>, [unknown, string, string | null]>(),
  deleteAccount: jest.fn<Promise<void>, unknown[]>(),
  listPresets: jest.fn<Promise<ProviderPreset[]>, [unknown]>(),
  getProviderPreset: jest.fn<Promise<ProviderPreset | null>, [unknown]>(),
  saveProviderPreset: jest.fn<Promise<void>, [unknown, unknown]>(),
  deleteProviderPreset: jest.fn<Promise<void>, [unknown, unknown]>(),
  setDefaultPreset: jest.fn<Promise<void>, [unknown, unknown]>(),
}

jest.mock("./transport", () => ({
  // Account fns referenced by the module but unused in this suite.
  deleteAccount: (...args: unknown[]) => transport.deleteAccount(...args),
  getAccount: jest.fn(),
  getActiveAccount: (...args: [unknown]) => transport.getActiveAccount(...args),
  listAccounts: (...args: [unknown]) => transport.listAccounts(...args),
  listSubscriptionProviderIds: (...args: [boolean?]) =>
    transport.listSubscriptionProviderIds(...args),
  renameAccount: (...args: [unknown, string, string | null]) => transport.renameAccount(...args),
  setActiveAccount: (...args: [unknown, string | null]) => transport.setActiveAccount(...args),
  listPresets: (...args: [unknown]) => transport.listPresets(...args),
  getProviderPreset: (...args: [unknown]) => transport.getProviderPreset(...args),
  saveProviderPreset: (...args: [unknown, unknown]) => transport.saveProviderPreset(...args),
  deleteProviderPreset: (...args: [unknown, unknown]) => transport.deleteProviderPreset(...args),
  setDefaultPreset: (...args: [unknown, unknown]) => transport.setDefaultPreset(...args),
}))

jest.mock("./account-lifecycle", () => ({
  deleteProviderAccount: ({
    provider,
    accountId,
    replacementAccountId,
    signOutRemotely,
  }: Record<string, unknown>) =>
    transport.deleteAccount(provider, accountId, replacementAccountId, signOutRemotely),
}))

import {
  findSubscriptionDefinition,
  resolveEffectiveSubscriptionAccount,
  useAccounts,
  useEffectiveSubscriptionAccount,
  useProviderPresets,
  useSubscriptionAccounts,
  useSubscriptionWriteOwner,
} from "./hooks"
import { listSubscriptionProviders } from "./provider-registry"
import { notifySubscriptionChanged } from "./subscription-events"

const PRESET_A: ProviderPreset = { id: "a", label: "Bedrock", baseUrl: "https://a.example" }
const PRESET_B: ProviderPreset = { id: "b", label: "Azure", baseUrl: "https://b.example" }

beforeEach(() => {
  jest.clearAllMocks()
  settingsState.settings = { customProviders: [] }
  isTauriMock.mockReturnValue(true)
  localAccount.unlockedAccountId = "local-a"
  transport.listSubscriptionProviderIds.mockResolvedValue([
    "anthropic",
    "codex",
    "opencode",
    "commandcode",
    "disabled:provider",
  ])
  transport.listPresets.mockResolvedValue([PRESET_A, PRESET_B])
  transport.getProviderPreset.mockResolvedValue(PRESET_A)
  transport.saveProviderPreset.mockResolvedValue(undefined)
  transport.deleteProviderPreset.mockResolvedValue(undefined)
  transport.setDefaultPreset.mockResolvedValue(undefined)
  transport.listAccounts.mockResolvedValue([])
  transport.getActiveAccount.mockResolvedValue({ env: [] })
  transport.setActiveAccount.mockResolvedValue(undefined)
  transport.renameAccount.mockResolvedValue(undefined)
  transport.deleteAccount.mockResolvedValue(undefined)
})

describe("useAccounts", () => {
  const ACCOUNT: AccountSummary = {
    id: "account-a",
    label: "A",
    provider: "anthropic",
    variant: "anthropic",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    expiresAtMs: 2,
    authMode: "subscription",
    credentialSource: "managed",
    health: "ready",
    isExternal: false,
  }

  it("surfaces load failures and allows a retry", async () => {
    transport.listAccounts.mockRejectedValueOnce(new Error("keyring unavailable"))
    const { result } = renderHook(() => useAccounts("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toMatch(/keyring unavailable/)

    transport.listAccounts.mockResolvedValueOnce([ACCOUNT])
    await act(async () => result.current.reload())
    expect(result.current.accounts).toEqual([ACCOUNT])
    expect(result.current.error).toBeNull()
  })

  it("reloads when another subscription surface mutates", async () => {
    transport.listAccounts.mockResolvedValueOnce([]).mockResolvedValueOnce([ACCOUNT])
    const { result } = renderHook(() => useAccounts("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => notifySubscriptionChanged())

    await waitFor(() => expect(result.current.accounts).toEqual([ACCOUNT]))
  })

  it("exposes the pending account action and selected replacement", async () => {
    transport.listAccounts.mockResolvedValue([ACCOUNT])
    let finish!: () => void
    transport.deleteAccount.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve))
    )
    const { result } = renderHook(() => useAccounts("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let removal!: Promise<void>
    act(() => {
      removal = result.current.remove("account-a", "account-b", true)
    })
    expect(result.current.pendingAction).toBe("delete")
    expect(result.current.pendingAccountId).toBe("account-a")
    expect(transport.deleteAccount).toHaveBeenCalledWith(
      "anthropic",
      "account-a",
      "account-b",
      true
    )

    await act(async () => {
      finish()
      await removal
    })
    expect(result.current.pendingAction).toBeNull()
  })

  it("hides the previous provider's accounts immediately while switching providers", async () => {
    transport.listAccounts.mockResolvedValueOnce([ACCOUNT])
    transport.getActiveAccount.mockResolvedValueOnce({ activeAccountId: "account-a", env: [] })
    const { result, rerender } = renderHook(({ provider }) => useAccounts(provider), {
      initialProps: { provider: "anthropic" as const },
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.accounts).toEqual([ACCOUNT])
    expect(result.current.activeAccountId).toBe("account-a")

    let finishCodex!: (list: AccountSummary[]) => void
    transport.listAccounts.mockImplementationOnce(
      () => new Promise<AccountSummary[]>((resolve) => (finishCodex = resolve))
    )
    transport.getActiveAccount.mockResolvedValueOnce({ activeAccountId: "codex-1", env: [] })

    rerender({ provider: "codex" as unknown as "anthropic" })
    expect(result.current.loading).toBe(true)
    expect(result.current.accounts).toEqual([])
    expect(result.current.activeAccountId).toBeNull()

    const CODEX_ACCOUNT = { ...ACCOUNT, id: "codex-1", provider: "codex" }
    await act(async () => {
      finishCodex([CODEX_ACCOUNT])
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.accounts).toEqual([CODEX_ACCOUNT])
    expect(result.current.activeAccountId).toBe("codex-1")
  })

  it("skips keyring IPC and change reloads when disabled", async () => {
    const { result } = renderHook(() => useAccounts("anthropic", { enabled: false }))
    expect(result.current.loading).toBe(false)
    expect(result.current.accounts).toEqual([])
    expect(transport.listAccounts).not.toHaveBeenCalled()
    expect(transport.getActiveAccount).not.toHaveBeenCalled()

    act(() => notifySubscriptionChanged())
    expect(transport.listAccounts).not.toHaveBeenCalled()
  })

  it("does not leave loading stuck true if provider switches mid-reload, and ignores stale overlapping reloads", async () => {
    transport.listAccounts.mockResolvedValueOnce([ACCOUNT])
    transport.getActiveAccount.mockResolvedValueOnce({ activeAccountId: "account-a", env: [] })
    const { result, rerender } = renderHook(({ provider }) => useAccounts(provider), {
      initialProps: { provider: "anthropic" as const },
    })
    await waitFor(() => expect(result.current.loading).toBe(false))

    let finishFirstReload!: (list: AccountSummary[]) => void
    transport.listAccounts.mockImplementationOnce(
      () => new Promise<AccountSummary[]>((resolve) => (finishFirstReload = resolve))
    )
    transport.getActiveAccount.mockResolvedValueOnce({ activeAccountId: "account-a", env: [] })

    let firstReload!: Promise<void>
    act(() => {
      firstReload = result.current.reload()
    })
    expect(result.current.loading).toBe(true)

    // Switch provider while anthropic's reload is still pending.
    const CODEX_ACCOUNT = { ...ACCOUNT, id: "codex-1", provider: "codex" }
    transport.listAccounts.mockResolvedValueOnce([CODEX_ACCOUNT])
    transport.getActiveAccount.mockResolvedValueOnce({ activeAccountId: "codex-1", env: [] })
    rerender({ provider: "codex" as unknown as "anthropic" })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.accounts).toEqual([CODEX_ACCOUNT])

    // Settling the superseded anthropic reload must neither overwrite codex nor re-stick loading.
    await act(async () => {
      finishFirstReload([ACCOUNT])
      await firstReload
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.accounts).toEqual([CODEX_ACCOUNT])

    // Two overlapping reloads on the same provider: the slower older one must not overwrite the newer one.
    let finishOlder!: (list: AccountSummary[]) => void
    let finishNewer!: (list: AccountSummary[]) => void
    transport.listAccounts
      .mockImplementationOnce(
        () => new Promise<AccountSummary[]>((resolve) => (finishOlder = resolve))
      )
      .mockImplementationOnce(
        () => new Promise<AccountSummary[]>((resolve) => (finishNewer = resolve))
      )
    transport.getActiveAccount
      .mockResolvedValueOnce({ activeAccountId: "codex-old", env: [] })
      .mockResolvedValueOnce({ activeAccountId: "codex-new", env: [] })

    let older!: Promise<void>
    let newer!: Promise<void>
    act(() => {
      older = result.current.reload()
      newer = result.current.reload()
    })
    const NEW_CODEX = { ...CODEX_ACCOUNT, id: "codex-new" }
    await act(async () => {
      finishNewer([NEW_CODEX])
      await newer
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.accounts).toEqual([NEW_CODEX])

    await act(async () => {
      finishOlder([{ ...CODEX_ACCOUNT, id: "codex-old" }])
      await older
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.accounts).toEqual([NEW_CODEX])
    expect(result.current.activeAccountId).toBe("codex-new")
  })
})

describe("useProviderPresets", () => {
  it("loads the library and resolves the default preset id", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.presets).toEqual([PRESET_A, PRESET_B])
    expect(result.current.defaultPresetId).toBe("a")
  })

  it("degrades to empty outside Tauri without calling transport", async () => {
    isTauriMock.mockReturnValue(false)
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.presets).toEqual([])
    expect(result.current.defaultPresetId).toBeNull()
    expect(transport.listPresets).not.toHaveBeenCalled()
  })

  it("treats a null resolved default as no default", async () => {
    transport.getProviderPreset.mockResolvedValue(null)
    const { result } = renderHook(() => useProviderPresets("codex"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.defaultPresetId).toBeNull()
  })

  it("upserts a new preset via save (append)", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const fresh: ProviderPreset = { id: "c", label: "New", baseUrl: "https://c.example" }
    await act(async () => {
      await result.current.save(fresh)
    })
    expect(transport.saveProviderPreset).toHaveBeenCalledWith("anthropic", fresh)
    expect(result.current.presets.map((p) => p.id)).toEqual(["a", "b", "c"])
  })

  it("replaces an existing preset in place via save", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const edited: ProviderPreset = { ...PRESET_A, label: "Bedrock v2" }
    await act(async () => {
      await result.current.save(edited)
    })
    expect(result.current.presets).toEqual([edited, PRESET_B])
  })

  it("removes a preset and clears the default when it was the default", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.remove("a")
    })
    expect(transport.deleteProviderPreset).toHaveBeenCalledWith("anthropic", "a")
    expect(result.current.presets).toEqual([PRESET_B])
    expect(result.current.defaultPresetId).toBeNull()
  })

  it("keeps the default when removing a non-default preset", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.remove("b")
    })
    expect(result.current.defaultPresetId).toBe("a")
  })

  it("sets and clears the default preset id", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.setDefault("b")
    })
    expect(transport.setDefaultPreset).toHaveBeenCalledWith("anthropic", "b")
    expect(result.current.defaultPresetId).toBe("b")
    await act(async () => {
      await result.current.setDefault(null)
    })
    expect(result.current.defaultPresetId).toBeNull()
  })

  it("reload re-reads the library", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    transport.listPresets.mockResolvedValue([PRESET_B])
    transport.getProviderPreset.mockResolvedValue(PRESET_B)
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.presets).toEqual([PRESET_B])
    expect(result.current.defaultPresetId).toBe("b")
  })

  it("reload degrades to empty outside Tauri", async () => {
    const { result } = renderHook(() => useProviderPresets("anthropic"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    isTauriMock.mockReturnValue(false)
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.presets).toEqual([])
    expect(result.current.defaultPresetId).toBeNull()
  })
})

describe("useSubscriptionAccounts", () => {
  const account = {
    id: "saved",
    provider: "disabled:provider",
    variant: "api-key",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  } as AccountSummary
  it("keeps persisted accounts from disabled plugins discoverable without allowing setup", async () => {
    transport.listAccounts.mockImplementation(async (id) =>
      id === "disabled:provider" ? [account] : []
    )
    const { result } = renderHook(() => useSubscriptionAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.providers.find((p) => p.id === "disabled:provider")).toMatchObject({
      available: false,
      source: "unavailable",
    })
    expect(result.current.byProvider["disabled:provider"].accounts).toEqual([account])
    await act(async () => result.current.byProvider["disabled:provider"].remove("saved"))
    expect(transport.deleteAccount).toHaveBeenCalledWith("disabled:provider", "saved", null, false)
  })
  it("immediately hides the previous local account while the next inventory is loading", async () => {
    transport.listAccounts.mockResolvedValue([account])
    const { result, rerender } = renderHook(() => useSubscriptionAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const staleAction = result.current.byProvider.anthropic.rename
    let finish!: (ids: string[]) => void
    transport.listSubscriptionProviderIds.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    localAccount.unlockedAccountId = "local-b"
    rerender()
    expect(result.current.byProvider.anthropic.accounts).toEqual([])
    expect(result.current.providers.some((p) => p.source === "unavailable")).toBe(false)
    await expect(staleAction("saved", "wrong scope")).rejects.toThrow("Local account changed")
    expect(transport.renameAccount).not.toHaveBeenCalled()
    transport.listAccounts.mockResolvedValue([])
    await act(async () => finish([]))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.byProvider.anthropic.accounts).toEqual([])
  })
  it("isolates provider failures and clears all account rows when locked", async () => {
    transport.listAccounts.mockImplementation(async (id) => {
      if (id === "codex") throw new Error("vault unavailable")
      return [account]
    })
    const { result, rerender } = renderHook(() => useSubscriptionAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.byProvider.codex.error).toBe("vault unavailable")
    expect(result.current.byProvider.anthropic.accounts).toEqual([account])
    localAccount.unlockedAccountId = null
    rerender()
    expect(result.current.byProvider.anthropic.accounts).toEqual([])
    await waitFor(() => expect(result.current.loading).toBe(false))
  })
  it("surfaces inventory errors and supports retry", async () => {
    transport.listSubscriptionProviderIds.mockRejectedValueOnce(new Error("inventory unavailable"))
    const { result } = renderHook(() => useSubscriptionAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe("inventory unavailable")
    await act(async () => result.current.reload())
    expect(result.current.error).toBeNull()
  })

  it("allows keychain interaction only for an explicitly requested reload", async () => {
    const { result } = renderHook(() => useSubscriptionAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(transport.listSubscriptionProviderIds).toHaveBeenLastCalledWith()

    setSecretStoreReadiness("locked")
    await act(async () => result.current.reload({ allowInteraction: true }))
    expect(transport.listSubscriptionProviderIds).toHaveBeenLastCalledWith(true)
    // A successful interactive reload proves the secret store is open again.
    expect(getSecretStoreReadiness()).toBe("ready")

    await act(async () => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(transport.listSubscriptionProviderIds).toHaveBeenLastCalledWith()
  })
})

it("refreshes subscription inventory once for a mutation event", async () => {
  transport.renameAccount.mockImplementation(async () => {
    notifySubscriptionChanged()
  })
  const { result } = renderHook(() => useSubscriptionAccounts())
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(transport.listSubscriptionProviderIds).toHaveBeenCalledTimes(1)
  await act(async () => result.current.byProvider.anthropic.rename("id", "label"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(transport.listSubscriptionProviderIds).toHaveBeenCalledTimes(2)
})

describe("useSubscriptionWriteOwner", () => {
  it("fixes the account unlocked when the dialog opens until it closes", () => {
    localAccount.unlockedAccountId = "local-a"
    const { result, rerender } = renderHook(({ open }) => useSubscriptionWriteOwner(open), {
      initialProps: { open: false },
    })
    expect(result.current).toBeNull()

    rerender({ open: true })
    expect(result.current).toBe("local-a")

    // A switch while the dialog is open does not move its owner.
    localAccount.unlockedAccountId = "local-b"
    rerender({ open: true })
    expect(result.current).toBe("local-a")

    rerender({ open: false })
    expect(result.current).toBeNull()
    rerender({ open: true })
    expect(result.current).toBe("local-b")
  })

  it("takes the unlocked account when it mounts already open", () => {
    localAccount.unlockedAccountId = "local-a"
    const { result } = renderHook(() => useSubscriptionWriteOwner(true))
    expect(result.current).toBe("local-a")
  })
})

describe("findSubscriptionDefinition", () => {
  const providers = listSubscriptionProviders()

  it("matches a subscription provider by its own id or by a plan's chat provider", () => {
    expect(findSubscriptionDefinition(providers, "anthropic")?.id).toBe("anthropic")
    expect(findSubscriptionDefinition(providers, "opencode-go")?.id).toBe("opencode")
  })

  it("finds nothing for a provider no subscription serves", () => {
    expect(findSubscriptionDefinition(providers, "openai")).toBeUndefined()
  })
})

describe("resolveEffectiveSubscriptionAccount", () => {
  const providers = listSubscriptionProviders()
  const anthropic = findSubscriptionDefinition(providers, "anthropic")
  const opencode = findSubscriptionDefinition(providers, "opencode")
  const ACCOUNTS = [
    { id: "acct-1", label: "Personal" },
    { id: "acct-2", label: "Work" },
  ] as AccountSummary[]
  const base = {
    providerId: "anthropic",
    definition: anthropic,
    accounts: ACCOUNTS,
    activeAccountId: "acct-1",
    defaultAccountIds: undefined,
    providerSettings: undefined,
  }

  it("walks the conversation's pin, the character's, the app default, then the active account", () => {
    expect(
      resolveEffectiveSubscriptionAccount({
        ...base,
        sessionAccountId: "s",
        characterAccountIdOverride: "c",
        defaultAccountIds: { anthropic: "d" },
      }).effectiveAccountId
    ).toBe("s")
    expect(
      resolveEffectiveSubscriptionAccount({
        ...base,
        characterAccountIdOverride: "c",
        defaultAccountIds: { anthropic: "d" },
      })
    ).toMatchObject({ inheritedAccountId: "c", effectiveAccountId: "c" })
    expect(
      resolveEffectiveSubscriptionAccount({ ...base, defaultAccountIds: { anthropic: "d" } })
        .effectiveAccountId
    ).toBe("d")
    expect(resolveEffectiveSubscriptionAccount(base)).toMatchObject({
      subscriptionProvider: "anthropic",
      inheritedAccountId: "acct-1",
      effectiveAccountId: "acct-1",
      usesManualKey: false,
    })
  })

  it("runs on a saved key when nothing pins an account, and names no account then", () => {
    const keyed = { ...base, providerId: "opencode", definition: opencode }
    const providerSettings = { enabled: true, apiKey: "sk-test" }
    expect(resolveEffectiveSubscriptionAccount({ ...keyed, providerSettings })).toMatchObject({
      inheritsManualKey: true,
      usesManualKey: true,
      effectiveAccountId: undefined,
    })
    // The conversation's own pin wins over the key.
    expect(
      resolveEffectiveSubscriptionAccount({
        ...keyed,
        providerSettings,
        sessionAccountId: "acct-2",
      })
    ).toMatchObject({ usesManualKey: false, effectiveAccountId: "acct-2" })
  })

  it("never treats an OAuth-only provider as running on a key", () => {
    expect(
      resolveEffectiveSubscriptionAccount({
        ...base,
        providerSettings: { enabled: true, apiKey: "sk-test" },
      })
    ).toMatchObject({ inheritsManualKey: false, effectiveAccountId: "acct-1" })
  })

  it("names no account for a provider no subscription serves", () => {
    expect(
      resolveEffectiveSubscriptionAccount({ ...base, providerId: "openai", definition: undefined })
    ).toMatchObject({ subscriptionProvider: null, accounts: [], effectiveAccountId: undefined })
  })
})

describe("useEffectiveSubscriptionAccount", () => {
  it("resolves the live accounts and the app default for the route's provider", async () => {
    settingsState.settings = { customProviders: [], defaultAccountIds: { anthropic: "acct-2" } }
    transport.listAccounts.mockResolvedValue([
      { id: "acct-1", label: "Personal" },
      { id: "acct-2", label: "Work" },
    ] as AccountSummary[])
    transport.getActiveAccount.mockResolvedValue({ activeAccountId: "acct-1", env: [] })
    const { result } = renderHook(() =>
      useEffectiveSubscriptionAccount({ providerId: "anthropic" })
    )
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    expect(result.current).toMatchObject({
      subscriptionProvider: "anthropic",
      inheritedAccountId: "acct-2",
      effectiveAccountId: "acct-2",
    })
  })

  it("skips keyring IPC when disabled or when no subscription serves the provider", () => {
    renderHook(() => useEffectiveSubscriptionAccount({ providerId: "openai" }))
    renderHook(() => useEffectiveSubscriptionAccount({ providerId: "anthropic", enabled: false }))
    expect(transport.listAccounts).not.toHaveBeenCalled()
    expect(transport.getActiveAccount).not.toHaveBeenCalled()
  })
})
