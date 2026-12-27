/** @jest-environment jsdom */
// Provider edits against the real settings row: what is stored, and what the
// store shows, after edits that overlap.

import type { AppSettings } from "@cognia/agent-config-types"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"

import { __resetDbForTesting, activateAccountDatabase, getDb } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { settlePendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { getRetrievalSettings, saveRetrievalSettings } from "@/lib/retrieval/settings-store"
import {
  __resetProviderSecretStoreForTesting,
  __setProviderSecretBackendForTesting,
} from "@/lib/settings/provider-secret-store"

jest.mock("@/lib/subscription/core/transport", () => ({
  listAccounts: async () => [{ id: "old" }, { id: "new" }],
  getActiveAccount: async () => ({ activeAccountId: "old", env: [] }),
  deleteAccount: async () => undefined,
}))

import { deleteProviderAccount } from "@/lib/subscription/core/account-lifecycle"
import { useSettingsStore } from "./settings-store"

const fixture = createRecreatedDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  useSettingsStore.setState({ settings: null, loaded: false, loadFailed: false, loadError: null })
})

function customProvider(id: string, patch: Partial<CustomProviderSettings> = {}) {
  return {
    id,
    providerId: id,
    isCustom: true as const,
    customName: id,
    name: id,
    customModels: ["m"],
    models: ["m"],
    baseURL: `https://${id}.example/v1`,
    apiKey: `fake-${id}`,
    apiProtocol: "openai" as const,
    enabled: true,
    defaultModel: "m",
    ...patch,
  }
}

async function loadWith(settings: Partial<AppSettings>) {
  await saveSettings(settings)
  await useSettingsStore.getState().load()
}

const store = () => useSettingsStore.getState()

describe("credentials", () => {
  it("keeps every key when an account is deleted and another provider is edited after it", async () => {
    await loadWith({
      defaultAccountIds: { anthropic: "old" },
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          defaultModel: "gpt-4.1",
          apiKey: "fake-openai",
        },
        groq: {
          providerId: "groq",
          enabled: true,
          defaultModel: "",
          apiKeys: ["fake-g1", "fake-g2"],
        },
      },
      customProviders: [customProvider("gateway")],
    })

    await deleteProviderAccount({
      provider: "anthropic",
      accountId: "old",
      replacementAccountId: "new",
    })
    expect(store().settings?.defaultAccountIds).toEqual({ anthropic: "new" })
    expect(store().settings?.providerSettings?.openai.apiKey).toBe("fake-openai")

    await store().setProviderConfig("mistral", { enabled: true })

    const stored = await getSettings()
    expect(stored.providerSettings?.openai.apiKey).toBe("fake-openai")
    expect(stored.providerSettings?.groq.apiKeys).toEqual(["fake-g1", "fake-g2"])
    expect(stored.customProviders?.[0].apiKey).toBe("fake-gateway")
  })
})

describe("an account switch during a save", () => {
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("does not write the previous account's keys to the account just opened", async () => {
    await loadWith({
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey: "fake-of-a" },
      },
    })
    const settings = getDb().settings
    const read = settings.get.bind(settings)
    settings.get = (async (key: string) => {
      const row = await read(key as never)
      activateAccountDatabase("local_acct_bbbbbbbb")
      return row
    }) as never

    await expect(store().setProviderConfig("groq", { enabled: true })).rejects.toThrow(
      "database scope changed"
    )
    expect(await getDb().settings.get("singleton")).toBeUndefined()
  })

  describe("between two accounts that both have providers", () => {
    const A = "local_acct_aaaaaaaa"
    const B = "local_acct_bbbbbbbb"
    /** The system keychain, which can take a while to store a key. */
    class Keychain implements KeyringStore {
      readonly values = new Map<string, string>()
      onSave: () => void | Promise<void> = () => undefined
      async save(key: string, value: string) {
        await this.onSave()
        this.values.set(key, value)
      }
      async load(key: string) {
        return this.values.get(key) ?? null
      }
      async delete(key: string) {
        this.values.delete(key)
      }
    }
    let keychain: Keychain

    const keysOf = async (account: string) => {
      activateAccountDatabase(account)
      const { providerSettings } = await getSettings()
      return Object.fromEntries(
        Object.entries(providerSettings ?? {}).map(([id, row]) => [id, row.apiKey])
      )
    }

    beforeEach(async () => {
      keychain = new Keychain()
      __setProviderSecretBackendForTesting(keychain)
      for (const [account, apiKey] of [
        [B, "fake-of-b"],
        [A, "fake-of-a"],
      ]) {
        activateAccountDatabase(account)
        await saveSettings({
          providerSettings: {
            openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey },
          },
        })
      }
      await store().load()
    })
    afterEach(async () => {
      for (const account of [A, B]) {
        activateAccountDatabase(account)
        await getDb().delete()
      }
      __resetProviderSecretStoreForTesting()
    })

    it("refuses an edit when the switch comes while the keychain stores its key", async () => {
      keychain.onSave = () => activateAccountDatabase(B)
      await expect(
        store().setProviderConfig("groq", { apiKey: "fake-typed-in-a" })
      ).rejects.toThrow("database scope changed")
      keychain.onSave = () => undefined

      expect(await keysOf(B)).toEqual({ openai: "fake-of-b" })
      expect(await keysOf(A)).toEqual({ openai: "fake-of-a" })
    })

    it("refuses the edits still queued behind it, whoever queued them", async () => {
      let release!: () => void
      keychain.onSave = () => new Promise<void>((resolve) => (release = resolve))
      const first = store().setProviderConfig("openai", { apiKey: "fake-newer" })
      while (!release) await new Promise((resolve) => setTimeout(resolve))
      const outcomes = Promise.allSettled([
        first,
        store().setProviderConfig("groq", { apiKey: "fake-typed-in-a" }),
        store().setDefaultProvider("openai"),
        store().setProviderUIPreferences({ sortBy: "name" }),
        store().save({ userName: "a" }),
      ])
      activateAccountDatabase(B)
      keychain.onSave = () => undefined
      release()

      expect((await outcomes).map(({ status }) => status)).toEqual(Array(5).fill("rejected"))
      expect(await keysOf(B)).toEqual({ openai: "fake-of-b" })
      const { defaultProvider, userName, providerUIPreferences } = await getSettings()
      expect(userName).not.toBe("a")
      expect(defaultProvider).not.toBe("openai")
      expect(providerUIPreferences?.sortBy).not.toBe("name")
      expect(store().settings?.providerSettings?.openai.apiKey).not.toBe("fake-newer")
    })

    it("lands every edit in its own account when the switch waits, as real ones do", async () => {
      keychain.onSave = () => new Promise((resolve) => setTimeout(resolve, 5))
      const edits = Promise.all([
        store().setProviderConfig("openai", { apiKey: "fake-newer" }),
        store().setProviderConfig("groq", { apiKey: "fake-typed-in-a" }),
      ])
      await settlePendingAccountWrites()
      activateAccountDatabase(B)
      await edits

      expect(await keysOf(B)).toEqual({ openai: "fake-of-b" })
      expect(await keysOf(A)).toEqual({ openai: "fake-newer", groq: "fake-typed-in-a" })
    })

    it("holds the switch for a save that did not go through the store", async () => {
      keychain.onSave = () => new Promise((resolve) => setTimeout(resolve, 5))
      const save = saveSettings(({ providerSettings }) => ({
        providerSettings: {
          ...providerSettings,
          openai: { ...providerSettings!.openai, apiKey: "fake-newer" },
        },
      }))
      await settlePendingAccountWrites()
      activateAccountDatabase(B)
      await save

      expect(await keysOf(B)).toEqual({ openai: "fake-of-b" })
      expect(await keysOf(A)).toEqual({ openai: "fake-newer" })
    })

    it("loads the account that is open when the read ends", async () => {
      useSettingsStore.setState({ settings: null, loaded: false })
      const load = keychain.load.bind(keychain)
      __setProviderSecretBackendForTesting(keychain)
      keychain.load = async (key) => {
        keychain.load = load
        activateAccountDatabase(B)
        return load(key)
      }
      await store().load()
      expect(store().loadFailed).toBe(false)
      expect(store().settings?.providerSettings?.openai.apiKey).toBe("fake-of-b")
      expect(await keysOf(A)).toEqual({ openai: "fake-of-a" })
    })
  })
})

describe("models chosen by an alias that is left with no provider", () => {
  const ALIAS = "budget-writer"
  const mapping = (id: string, alias: string, providerId: string) => ({
    id,
    alias,
    providers: [{ providerId, modelId: "m" }],
    distribution: "priority" as const,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  /** The default model, the title model and both retrieval models name the alias. */
  async function chosenEverywhere() {
    await loadWith({
      customProviders: [customProvider("a"), customProvider("b")],
      modelMappings: [mapping("m1", ALIAS, "a"), mapping("m2", "kept-alias", "b")],
      defaultProvider: "b",
      defaultModel: ALIAS,
      conversationTitle: { enabled: true, model: ALIAS },
    })
    const retrieval = await getRetrievalSettings()
    await saveRetrievalSettings({
      ...retrieval,
      reranker: { enabled: true, model: { model: ALIAS } },
      queryExpansion: { ...retrieval.queryExpansion, model: { providerOverride: "a", model: "m" } },
    })
  }

  it.each([
    ["the provider is removed", () => store().removeCustomProvider("a"), true],
    [
      "the provider is switched off",
      () => store().updateCustomProvider("a", { enabled: false }),
      false,
    ],
    ["the alias is deleted", () => store().removeModelMapping("m1"), false],
    [
      "the alias is switched off",
      () => store().upsertModelMapping({ ...mapping("m1", ALIAS, "a"), enabled: false }),
      false,
    ],
  ])("are cleared, retrieval's included, when %s", async (_case, edit, providerGone) => {
    await chosenEverywhere()
    await edit()

    const stored = await getSettings()
    expect(stored.defaultProvider).toBeUndefined()
    expect(stored.defaultModel).toBeUndefined()
    expect(stored.conversationTitle).toEqual({ enabled: true })
    expect(store().settings?.defaultModel).toBeUndefined()

    const retrieval = await getRetrievalSettings()
    expect(retrieval.reranker).toEqual({ enabled: true })
    // Named by its provider, not the alias: it goes only with the provider.
    expect(retrieval.queryExpansion.model).toEqual(
      providerGone ? undefined : { providerOverride: "a", model: "m" }
    )
  })

  it("leave the retrieval settings alone while the alias still has a provider", async () => {
    await chosenEverywhere()
    await store().updateCustomProvider("b", { enabled: false })
    expect((await getRetrievalSettings()).reranker.model).toEqual({ model: ALIAS })
  })

  it("keep a provider edit whose retrieval clean-up fails", async () => {
    await chosenEverywhere()
    const settings = getDb().settings
    const read = settings.get.bind(settings)
    settings.get = (async (key: string) => {
      if (key === "retrieval-runtime") throw new Error("fake read failure")
      return read(key as never)
    }) as never
    try {
      await store().removeCustomProvider("a")
    } finally {
      settings.get = read as never
    }
    expect(store().settings?.customProviders?.map(({ id }) => id)).toEqual(["b"])
    expect((await getSettings()).customProviders?.map(({ id }) => id)).toEqual(["b"])
  })
})

describe("overlapping edits", () => {
  it("keeps an edit saved behind the store's back", async () => {
    await loadWith({ customProviders: [customProvider("a"), customProvider("b")] })
    // Another window, or the row follower that has not caught up yet.
    await saveSettings((current) => ({
      customProviders: current.customProviders!.map((row) =>
        row.id === "b" ? { ...row, customName: "Renamed", apiKey: "fake-new" } : row
      ),
      providerSettings: {
        ...current.providerSettings,
        openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey: "fake-openai" },
      },
    }))

    await store().updateCustomProvider("a", { enabled: false })
    await store().setProviderConfig("groq", { enabled: true })

    const stored = await getSettings()
    expect(stored.customProviders?.find(({ id }) => id === "b")).toMatchObject({
      customName: "Renamed",
      apiKey: "fake-new",
    })
    expect(stored.customProviders?.find(({ id }) => id === "a")?.enabled).toBe(false)
    expect(stored.providerSettings?.openai.apiKey).toBe("fake-openai")
    expect(stored.providerSettings?.groq.enabled).toBe(true)
  })

  /** What an older version left when the Anthropic provider was edited after a switch. */
  const replacedRelay = {
    activeProviderId: "ccswitch:claude:relay",
    apiKey: "fake-relay",
    apiBaseUrl: "https://relay.example",
    providerSettings: {
      anthropic: { providerId: "anthropic", enabled: true, defaultModel: "", apiKey: "fake-own" },
    },
  }

  it("ends a relay on load that a later edit of the provider had replaced", async () => {
    await loadWith(replacedRelay)
    for (const settings of [await getSettings(), store().settings]) {
      expect(settings?.activeProviderId).toBeUndefined()
      expect(settings?.apiKey).toBeUndefined()
      expect(settings?.apiBaseUrl).toBeUndefined()
      expect(settings?.providerSettings?.anthropic.apiKey).toBe("fake-own")
    }
  })

  it("keeps an alias another window adds while the settings load", async () => {
    await saveSettings(replacedRelay)
    const added = {
      id: "added",
      alias: "added",
      providers: [{ providerId: "groq", modelId: "m" }],
      distribution: "priority" as const,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }
    // Asked for after the load has begun to read, and stored before its repairs.
    await Promise.all([
      store().load(),
      saveSettings(({ modelMappings }) => ({ modelMappings: [...(modelMappings ?? []), added] })),
    ])
    for (const settings of [await getSettings(), store().settings]) {
      expect(settings?.modelMappings?.map(({ alias }) => alias)).toContain("added")
    }
  })

  it("applies every patch that depends on the row to the row the last one left", async () => {
    await loadWith({
      providerSettings: {
        groq: { providerId: "groq", enabled: true, defaultModel: "", apiKeys: ["fake-1"] },
      },
    })
    const add = (key: string) =>
      store().setProviderConfig("groq", (row) => ({ apiKeys: [...(row?.apiKeys ?? []), key] }))
    await Promise.all([add("fake-2"), add("fake-3")])

    expect((await getSettings()).providerSettings?.groq.apiKeys).toEqual([
      "fake-1",
      "fake-2",
      "fake-3",
    ])
  })

  it("does not bring back a provider removed before a late result", async () => {
    await loadWith({ customProviders: [customProvider("a")] })
    const removed = store().removeCustomProvider("a")
    const late = store().updateCustomProvider("a", { verificationStatus: "verified" })
    await Promise.all([removed, late])
    expect((await getSettings()).customProviders).toEqual([])
  })

  it("imports a file in one write, over the row as it is then", async () => {
    await loadWith({ customProviders: [customProvider("a")] })
    const edit = store().updateCustomProvider("a", { apiKey: "fake-newer" })
    const row = (baseURL: string) => ({ customName: "a", baseURL, customModels: ["m"] })
    const imported = store().importProviders(
      {
        version: 1,
        exportedAt: "2026-12-24T00:00:00.000Z",
        providerSettings: { groq: { enabled: true, apiKeys: ["fake-g1"] } },
        customProviders: { a: row("https://a.example/v2"), b: row("https://b.example/v1") },
      },
      "overwrite"
    )
    await Promise.all([edit, imported])
    const stored = await getSettings()
    expect(stored.providerSettings?.groq.apiKeys).toEqual(["fake-g1"])
    expect(stored.customProviders).toMatchObject([
      { id: "a", baseURL: "https://a.example/v2", apiKey: "fake-newer" },
      { id: "b", baseURL: "https://b.example/v1" },
    ])
    expect(store().customProviders).toHaveLength(2)
  })

  it("keeps a preference change made while another setting is being saved", async () => {
    await loadWith({ providerUIPreferences: { sortBy: "name" } })
    await Promise.all([
      store().save({ accentColor: "#123456" }),
      store().setProviderUIPreferences({ statusFilter: "error" }),
      store().setProviderUIPreferences({ selectedProviderId: "openai" }),
    ])
    const stored = await getSettings()
    expect(stored.accentColor).toBe("#123456")
    expect(stored.providerUIPreferences).toMatchObject({
      sortBy: "name",
      statusFilter: "error",
      selectedProviderId: "openai",
    })
    expect(store().providerUIPreferences).toMatchObject({ statusFilter: "error" })
  })
})

describe("providerEditsSettled", () => {
  it("resolves after the edits made before it are stored and visible", async () => {
    await loadWith({})
    void store().setProviderConfig("openai", { apiKey: "fake-typed" })
    await store().providerEditsSettled()
    expect(store().settings?.providerSettings?.openai.apiKey).toBe("fake-typed")
  })

  it("resolves after a failed edit too", async () => {
    await loadWith({})
    const failed = store().setProviderConfig("openai", () => {
      throw new Error("bad patch")
    })
    await expect(store().providerEditsSettled()).resolves.toBeUndefined()
    await expect(failed).rejects.toThrow("bad patch")
  })
})

describe("identity after a save", () => {
  it("keeps every part of the settings an unrelated save did not change", async () => {
    await loadWith({
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          defaultModel: "",
          enabledModels: ["gpt-4.1"],
        },
        groq: { providerId: "groq", enabled: true, defaultModel: "" },
      },
      customProviders: [customProvider("a"), customProvider("b")],
      alwaysAllowTools: ["Read"],
    })
    const before = store()

    await store().save({ accentColor: "#654321" })
    let after = store()
    expect(after.settings).not.toBe(before.settings)
    for (const key of Object.keys(before.settings!) as (keyof AppSettings)[]) {
      if (key === "updatedAt" || key === "accentColor") continue
      expect({ key, same: after.settings![key] === before.settings![key] }).toEqual({
        key,
        same: true,
      })
    }
    expect(after.providerSettings).toBe(before.providerSettings)
    expect(after.background).toBe(before.background)

    // An edit of one row leaves its neighbours as they were.
    await store().updateCustomProvider("b", { customName: "B2" })
    after = store()
    expect(after.customProviders[0]).toBe(before.customProviders[0])
    expect(after.customProviders[1]).not.toBe(before.customProviders[1])
    expect(after.providerSettings).toBe(before.providerSettings)
  })
})
