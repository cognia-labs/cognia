/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"

const listAccountsMock = jest.fn()
const getActiveAccountMock = jest.fn()
const deleteAccountMock = jest.fn()
const saveAccountMock = jest.fn()
const setActiveAccountMock = jest.fn()

jest.mock("./transport", () => ({
  listAccounts: (...args: unknown[]) => listAccountsMock(...args),
  getActiveAccount: (...args: unknown[]) => getActiveAccountMock(...args),
  deleteAccount: (...args: unknown[]) => deleteAccountMock(...args),
  saveAccount: (...args: unknown[]) => saveAccountMock(...args),
  setActiveAccount: (...args: unknown[]) => setActiveAccountMock(...args),
}))

const settingsStoreState: { settings: Record<string, unknown> | null } = { settings: null }
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: {
    getState: () => settingsStoreState,
    setState: (patch: { settings?: Record<string, unknown> }) => {
      if (patch.settings) settingsStoreState.settings = patch.settings
    },
  },
}))

import {
  activateProviderAccount,
  deleteProviderAccount,
  inspectProviderAccountReferences,
  persistProviderAccount,
  setProviderDefaultAccount,
} from "./account-lifecycle"

const TARGET = "account-target"
const REPLACEMENT = "account-replacement"

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  jest.clearAllMocks()
  await restoreDb()
  await Promise.all([
    getDb().sessions.clear(),
    getDb().characters.clear(),
    getDb().settings.clear(),
  ])
  settingsStoreState.settings = null
  listAccountsMock.mockResolvedValue([
    { id: TARGET, label: "Old" },
    { id: REPLACEMENT, label: "New" },
  ])
  getActiveAccountMock.mockResolvedValue({ activeAccountId: TARGET, env: [] })
  deleteAccountMock.mockResolvedValue(undefined)
  saveAccountMock.mockResolvedValue(undefined)
})

async function seedReferences() {
  await getDb().sessions.bulkPut([
    {
      id: "session-1",
      title: "Pinned chat",
      accountId: TARGET,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "session-2",
      title: "Unrelated chat",
      accountId: "other",
      createdAt: 1,
      updatedAt: 1,
    },
  ] as never[])
  await getDb().characters.put({
    id: "character-1",
    name: "Pinned character",
    accountIdOverride: TARGET,
    createdAt: 1,
    updatedAt: 1,
  } as never)
  await getDb().settings.put({
    id: "singleton",
    defaultProvider: "anthropic",
    defaultAccountIds: { anthropic: TARGET },
    updatedAt: 1,
  } as never)
}

describe("provider account lifecycle", () => {
  it("routes account persistence through the atomic host save command", async () => {
    const account = {
      id: TARGET,
      credential: { provider: "anthropic" },
      createdAtMs: 1,
      lastUsedAtMs: 1,
    } as never
    await persistProviderAccount("anthropic", account)
    expect(saveAccountMock).toHaveBeenCalledWith("anthropic", account, undefined)
    // A person-started save carries the account its flow began in.
    await persistProviderAccount("anthropic", account, { owner: "local_acct_a" })
    expect(saveAccountMock).toHaveBeenLastCalledWith("anthropic", account, {
      owner: "local_acct_a",
    })
  })
  it("reports session, character, default, and active references", async () => {
    await seedReferences()

    await expect(inspectProviderAccountReferences("anthropic", TARGET)).resolves.toMatchObject({
      sessions: [{ id: "session-1", title: "Pinned chat" }],
      characters: [{ id: "character-1", name: "Pinned character" }],
      isDefault: true,
      isActive: true,
    })
  })

  it("atomically rewrites references before deleting with the selected replacement", async () => {
    await seedReferences()

    await deleteProviderAccount({
      provider: "anthropic",
      accountId: TARGET,
      replacementAccountId: REPLACEMENT,
    })

    expect((await getDb().sessions.get("session-1"))?.accountId).toBe(REPLACEMENT)
    expect((await getDb().characters.get("character-1"))?.accountIdOverride).toBe(REPLACEMENT)
    expect((await getDb().settings.get("singleton"))?.defaultAccountIds).toEqual({
      anthropic: REPLACEMENT,
    })
    expect(deleteAccountMock).toHaveBeenCalledWith("anthropic", TARGET, REPLACEMENT, false)
  })

  it("keeps every reference when the remote sign-out it was asked for fails", async () => {
    await seedReferences()
    deleteAccountMock.mockRejectedValueOnce(new Error("remote_sign_out_failed: 503"))

    await expect(
      deleteProviderAccount({
        provider: "anthropic",
        accountId: TARGET,
        replacementAccountId: REPLACEMENT,
        signOutRemotely: true,
      })
    ).rejects.toThrow(/remote_sign_out_failed/)

    expect(deleteAccountMock).toHaveBeenCalledWith("anthropic", TARGET, REPLACEMENT, true)
    expect((await getDb().sessions.get("session-1"))?.accountId).toBe(TARGET)
  })

  it("restores references when keyring deletion fails", async () => {
    await seedReferences()
    deleteAccountMock.mockRejectedValueOnce(new Error("keyring delete failed"))

    await expect(
      deleteProviderAccount({
        provider: "anthropic",
        accountId: TARGET,
        replacementAccountId: REPLACEMENT,
      })
    ).rejects.toThrow(/keyring delete failed/)

    expect((await getDb().sessions.get("session-1"))?.accountId).toBe(TARGET)
    expect((await getDb().characters.get("character-1"))?.accountIdOverride).toBe(TARGET)
    expect((await getDb().settings.get("singleton"))?.defaultAccountIds).toEqual({
      anthropic: TARGET,
    })
  })

  it("clears references when deleting the provider's final account", async () => {
    await seedReferences()
    listAccountsMock.mockResolvedValue([{ id: TARGET, label: "Only" }])

    await deleteProviderAccount({
      provider: "anthropic",
      accountId: TARGET,
      replacementAccountId: null,
    })

    expect((await getDb().sessions.get("session-1"))?.accountId).toBeUndefined()
    expect((await getDb().characters.get("character-1"))?.accountIdOverride).toBeUndefined()
    expect((await getDb().settings.get("singleton"))?.defaultAccountIds).toEqual({})
    expect(deleteAccountMock).toHaveBeenCalledWith("anthropic", TARGET, null, false)
  })

  it("sets and clears a provider default without changing other providers", async () => {
    await getDb().settings.put({
      id: "singleton",
      defaultAccountIds: { codex: "codex-account" },
      updatedAt: 1,
    } as never)

    await setProviderDefaultAccount("anthropic", TARGET)
    expect((await getDb().settings.get("singleton"))?.defaultAccountIds).toEqual({
      anthropic: TARGET,
      codex: "codex-account",
    })

    await setProviderDefaultAccount("anthropic", null)
    expect((await getDb().settings.get("singleton"))?.defaultAccountIds).toEqual({
      codex: "codex-account",
    })
  })

  describe("an active CC Switch relay", () => {
    beforeEach(async () => {
      await getDb().settings.put({
        id: "singleton",
        activeProviderId: "ccswitch:claude:relay",
        apiBaseUrl: "https://relay.example",
      } as never)
    })
    const activeRelay = async () => (await getDb().settings.get("singleton"))?.activeProviderId

    it("ends when the person activates an Anthropic account", async () => {
      await activateProviderAccount("anthropic", TARGET)
      expect(setActiveAccountMock).toHaveBeenCalledWith("anthropic", TARGET)
      expect(await activeRelay()).toBeUndefined()
      expect((await getDb().settings.get("singleton"))?.apiBaseUrl).toBeUndefined()
    })

    it("ends when the person makes one the default", async () => {
      await setProviderDefaultAccount("anthropic", TARGET)
      expect(await activeRelay()).toBeUndefined()
    })

    it("stays when an account of another provider is chosen, or none", async () => {
      await activateProviderAccount("codex", "codex-account")
      await setProviderDefaultAccount("codex", "codex-account")
      await activateProviderAccount("anthropic", null)
      await setProviderDefaultAccount("anthropic", null)
      expect(await activeRelay()).toBe("ccswitch:claude:relay")
    })
  })

  it("shows only the account fields of the row it wrote", async () => {
    await seedReferences()
    const onScreen = {
      id: "singleton",
      defaultAccountIds: { anthropic: TARGET },
      providerSettings: { openai: { providerId: "openai", apiKey: "fake-key" } },
      updatedAt: 1,
    }
    settingsStoreState.settings = onScreen

    await deleteProviderAccount({
      provider: "anthropic",
      accountId: TARGET,
      replacementAccountId: REPLACEMENT,
    })

    const stored = await getDb().settings.get("singleton")
    expect(settingsStoreState.settings).toEqual({
      ...onScreen,
      defaultAccountIds: { anthropic: REPLACEMENT },
      updatedAt: stored?.updatedAt,
    })
  })

  it("leaves the stamp of a store that missed an earlier write, so the row is read again", async () => {
    await seedReferences()
    settingsStoreState.settings = { id: "singleton", updatedAt: 0 }

    await deleteProviderAccount({
      provider: "anthropic",
      accountId: TARGET,
      replacementAccountId: REPLACEMENT,
    })

    expect(settingsStoreState.settings).toEqual({
      id: "singleton",
      defaultAccountIds: { anthropic: REPLACEMENT },
      updatedAt: 0,
    })
  })

  it("shows the restored default after a failed deletion", async () => {
    await seedReferences()
    settingsStoreState.settings = {
      id: "singleton",
      defaultAccountIds: { anthropic: TARGET },
      providerSettings: { openai: { providerId: "openai", apiKey: "fake-key" } },
      updatedAt: 1,
    }
    deleteAccountMock.mockRejectedValueOnce(new Error("keyring delete failed"))

    await expect(
      deleteProviderAccount({
        provider: "anthropic",
        accountId: TARGET,
        replacementAccountId: REPLACEMENT,
      })
    ).rejects.toThrow(/keyring delete failed/)

    const stored = await getDb().settings.get("singleton")
    expect(settingsStoreState.settings).toMatchObject({
      defaultAccountIds: { anthropic: TARGET },
      providerSettings: { openai: { apiKey: "fake-key" } },
      updatedAt: stored?.updatedAt,
    })
  })
})
