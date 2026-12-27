/** @jest-environment jsdom */
// ADR-0256: provider credentials never reach the persisted settings row.
// Every assertion about storage reads the raw IndexedDB row, never getSettings.

import { createRecreatedDbTestFixture } from "./test-fixture"
import Dexie from "dexie"
import type { AppSettings } from "@cognia/agent-config-types"
import { holdsSecret } from "@/lib/settings/profile-transfer"
import { splitSettingsSecrets } from "@/lib/settings/provider-secret-split"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import {
  __resetProviderSecretStoreForTesting,
  __setProviderSecretBackendForTesting,
  PROVIDER_SECRETS_REF_FIELD,
  ProviderSecretStoreUnavailableError,
} from "@/lib/settings/provider-secret-store"
import {
  adoptCopiedProviderSecrets,
  getSettings,
  saveSettings,
  withRestoredProviderSecrets,
} from "./settings"
import { CogniaDB, getDb } from "./schema"

const SECRET = "sk-synthetic-provider-secret"

class MemoryBackend implements KeyringStore {
  readonly values = new Map<string, string>()
  saves = 0
  failing = false
  async save(key: string, value: string) {
    if (this.failing) throw new Error("keyring down")
    this.saves += 1
    this.values.set(key, value)
  }
  async load(key: string) {
    if (this.failing) throw new Error("keyring down")
    return this.values.get(key) ?? null
  }
  async delete(key: string) {
    if (this.failing) throw new Error("keyring down")
    this.values.delete(key)
  }
}

let backend: MemoryBackend

async function rawRow(db: Dexie = getDb()): Promise<Record<string, unknown> | undefined> {
  return (await db.table("settings").get("singleton")) as Record<string, unknown> | undefined
}

function withKeys(): Partial<AppSettings> {
  return {
    apiKey: `${SECRET}-top`,
    providerSettings: {
      openai: {
        providerId: "openai",
        enabled: true,
        apiKey: SECRET,
        apiKeys: [SECRET, `${SECRET}-2`],
        apiKeyUsageStats: { [SECRET]: { usageCount: 1, lastUsed: 1, errorCount: 0 } },
        customHeaders: { Authorization: `Bearer ${SECRET}`, "x-tenant": "acme" },
        bedrock: { authMode: "iam", region: "us-east-1", secretAccessKey: SECRET },
      },
    } as unknown as AppSettings["providerSettings"],
    customProviders: [
      {
        id: "custom-1",
        providerName: "Relay",
        baseURL: "https://relay.example/v1",
        apiKey: `${SECRET}-custom`,
        enabled: true,
      },
    ] as unknown as AppSettings["customProviders"],
  }
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  __resetProviderSecretStoreForTesting()
  backend = new MemoryBackend()
  __setProviderSecretBackendForTesting(backend)
  await dbFixture.restore()
  await getDb().settings.clear()
})

afterAll(() => __resetProviderSecretStoreForTesting())

describe("provider credentials in the settings row (ADR-0256)", () => {
  it("persists no raw credential and still returns every credential to readers", async () => {
    await saveSettings(withKeys(), { mirrorToHost: false })

    const raw = await rawRow()
    expect(JSON.stringify(raw)).not.toContain(SECRET)
    expect(raw?.[PROVIDER_SECRETS_REF_FIELD]).toEqual({ db: getDb().name, rev: expect.any(String) })

    __setProviderSecretBackendForTesting(backend) // drop the in-process cache
    const read = await getSettings()
    expect(read.apiKey).toBe(`${SECRET}-top`)
    expect(read.providerSettings?.openai).toMatchObject({
      apiKey: SECRET,
      apiKeys: [SECRET, `${SECRET}-2`],
      customHeaders: { Authorization: `Bearer ${SECRET}`, "x-tenant": "acme" },
      bedrock: { authMode: "iam", region: "us-east-1", secretAccessKey: SECRET },
    })
    expect(read.customProviders?.[0]?.apiKey).toBe(`${SECRET}-custom`)
    expect(PROVIDER_SECRETS_REF_FIELD in read).toBe(false)
  })

  it("does not touch the secret store for a save that leaves credentials alone", async () => {
    await saveSettings(withKeys(), { mirrorToHost: false })
    const saves = backend.saves
    await saveSettings({ theme: "dark" }, { mirrorToHost: false })
    expect(backend.saves).toBe(saves)
    expect((await getSettings()).providerSettings?.openai?.apiKey).toBe(SECRET)
  })

  it("removes the blob when the last credential is cleared", async () => {
    await saveSettings({ apiKey: "only-key" }, { mirrorToHost: false })
    expect(backend.values.size).toBe(1)
    await saveSettings({ apiKey: undefined }, { mirrorToHost: false })
    expect(backend.values.size).toBe(0)
    expect((await rawRow())?.[PROVIDER_SECRETS_REF_FIELD]).toBeUndefined()
  })

  it("ignores credentials found in the persisted row itself", async () => {
    await getDb().settings.put({ id: "singleton", ...withKeys() } as AppSettings)

    const read = await getSettings()
    expect(read.apiKey).toBeUndefined()
    expect(read.providerSettings?.openai?.apiKey).toBeUndefined()
    expect(read.customProviders?.[0]?.apiKey).toBeUndefined()
    expect(read.customProviders?.[0]?.baseURL).toBe("https://relay.example/v1")
    expect(backend.saves).toBe(0)

    await saveSettings({ theme: "dark" }, { mirrorToHost: false })
    expect(JSON.stringify(await rawRow())).not.toContain(SECRET)
    expect(backend.saves).toBe(0)
  })

  it("refuses a credential change when the secret store is unavailable and writes nothing", async () => {
    await saveSettings(withKeys(), { mirrorToHost: false })
    const before = await rawRow()
    __setProviderSecretBackendForTesting(backend)
    backend.failing = true

    await expect(
      saveSettings(
        {
          providerSettings: { openai: { providerId: "openai", apiKey: "sk-new" } },
        } as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
    ).rejects.toBeInstanceOf(ProviderSecretStoreUnavailableError)
    expect(await rawRow()).toEqual(before)
  })

  it("keeps saving other settings, and the pointer, while the store is unavailable", async () => {
    await saveSettings(withKeys(), { mirrorToHost: false })
    const ref = (await rawRow())?.[PROVIDER_SECRETS_REF_FIELD]
    __setProviderSecretBackendForTesting(backend)
    backend.failing = true

    await saveSettings({ theme: "dark" }, { mirrorToHost: false })
    const raw = await rawRow()
    expect(raw?.theme).toBe("dark")
    expect(raw?.[PROVIDER_SECRETS_REF_FIELD]).toEqual(ref)
    expect(JSON.stringify(raw)).not.toContain(SECRET)

    backend.failing = false
    expect((await getSettings()).providerSettings?.openai?.apiKey).toBe(SECRET)
  })

  it("reads keys another context changed instead of writing a stale cache back", async () => {
    await saveSettings({ apiKey: "first" }, { mirrorToHost: false })
    await getSettings() // warm this context's cache

    // Another tab writes a new blob revision and points the row at it.
    const name = getDb().name
    const blob = JSON.parse(backend.values.get(name)!)
    const next = { ...blob, rev: "other-tab", secrets: { ...blob.secrets, apiKey: "second" } }
    backend.values.set(name, JSON.stringify(next))
    await getDb()
      .table("settings")
      .update("singleton", { [PROVIDER_SECRETS_REF_FIELD]: { db: name, rev: "other-tab" } })

    expect((await getSettings()).apiKey).toBe("second")
    await saveSettings({ theme: "dark" }, { mirrorToHost: false })
    expect((await getSettings()).apiKey).toBe("second")
  })

  describe("two windows saving at once", () => {
    type Window = Pick<typeof import("./settings"), "saveSettings">
    const here = { saveSettings }
    let there: Window
    let closeOther: () => void

    beforeEach(async () => {
      await jest.isolateModulesAsync(async () => {
        const secretStore = await import("@/lib/settings/provider-secret-store")
        secretStore.__setProviderSecretBackendForTesting(backend)
        const schema = await import("./schema")
        closeOther = () => schema.getDb().close()
        there = await import("./settings")
      })
      await saveSettings(setProvider("openai", { apiKey: "old" }), { mirrorToHost: false })
    })
    afterEach(() => closeOther())

    const setProvider =
      (id: string, patch: object) =>
      ({ providerSettings }: AppSettings): Partial<AppSettings> => ({
        providerSettings: {
          ...providerSettings,
          [id]: {
            providerId: id,
            enabled: true,
            defaultModel: "",
            ...providerSettings?.[id],
            ...patch,
          },
        },
      })

    /** `second` starts while the secret store is taking the key of `first`. */
    async function overlap(
      first: [Window, Parameters<typeof saveSettings>[0]],
      second: [Window, Parameters<typeof saveSettings>[0]]
    ) {
      const save = ([window, input]: typeof first) =>
        window.saveSettings(input, { mirrorToHost: false })
      const store = backend.save.bind(backend)
      let later!: Promise<AppSettings>
      backend.save = async (key, value) => {
        backend.save = store
        later = save(second)
        // Long enough for the second one to get as far as it can on its own.
        await new Promise((resolve) => setTimeout(resolve, 50))
        return store(key, value)
      }
      await save(first)
      return later
    }

    it("keeps the key each of them typed", async () => {
      await overlap(
        [here, setProvider("openai", { apiKey: "typed-here" })],
        [there, setProvider("groq", { apiKey: "typed-there" })]
      )
      const { providerSettings } = await getSettings()
      expect(providerSettings?.openai.apiKey).toBe("typed-here")
      expect(providerSettings?.groq.apiKey).toBe("typed-there")
    })

    it("keeps both when the first one's key never left the staging slot", async () => {
      const store = backend.save.bind(backend)
      await overlap(
        [here, setProvider("openai", { apiKey: "typed-here" })],
        [
          {
            // The first window's row is written by now, and its commit fails.
            saveSettings: async (...args) => {
              const saving = there.saveSettings(...args)
              let failed = false
              backend.save = async (key, value) => {
                if (failed) return store(key, value)
                failed = true
                throw new Error("keyring busy")
              }
              return saving
            },
          },
          setProvider("groq", { apiKey: "typed-there" }),
        ]
      )
      const { providerSettings } = await getSettings()
      expect(providerSettings?.openai.apiKey).toBe("typed-here")
      expect(providerSettings?.groq.apiKey).toBe("typed-there")
    })

    it("keeps both when the later patch was computed before the save", async () => {
      const saved = await overlap(
        [there, setProvider("groq", { apiKey: "typed-there" })],
        [here, { apiKey: "typed-here" }]
      )
      for (const { apiKey, providerSettings } of [saved, await getSettings()]) {
        expect(apiKey).toBe("typed-here")
        expect(providerSettings?.groq.apiKey).toBe("typed-there")
      }
    })

    it("keeps an edit without a key that the other window stored in the same block", async () => {
      await overlap(
        [here, setProvider("openai", { apiKey: "typed-here", defaultModel: "m" })],
        [there, setProvider("groq", { defaultModel: "chosen-there" })]
      )
      const { providerSettings } = await getSettings()
      expect(providerSettings?.openai).toMatchObject({ apiKey: "typed-here", defaultModel: "m" })
      expect(providerSettings?.groq.defaultModel).toBe("chosen-there")
    })
  })

  describe("a backup restored with its keys", () => {
    const anthropic = (apiKey: string) =>
      ({
        providerSettings: { anthropic: { providerId: "anthropic", enabled: true, apiKey } },
      }) as unknown as AppSettings
    const backup = () => splitSettingsSecrets(anthropic(`${SECRET}-backup`)).secrets
    const scope = () => ({ db: getDb(), assertActive: () => {} })

    it("keeps them when a key is saved during the restore", async () => {
      await saveSettings(withKeys())
      let edit: Promise<unknown> | undefined
      await withRestoredProviderSecrets(backup(), scope(), async (ref) => {
        edit = saveSettings(({ providerSettings }) => ({
          providerSettings: {
            ...providerSettings,
            openai: { ...providerSettings!.openai, apiKey: `${SECRET}-edited` },
          },
        }))
        await new Promise((resolve) => setTimeout(resolve, 20))
        const row = await rawRow()
        await getDb()
          .table("settings")
          .put({
            ...row,
            providerSettings: {
              ...(row!.providerSettings as object),
              anthropic: { providerId: "anthropic", enabled: true },
            },
            [PROVIDER_SECRETS_REF_FIELD]: ref,
          })
      })
      await edit
      const { providerSettings } = await getSettings()
      expect(providerSettings?.anthropic.apiKey).toBe(`${SECRET}-backup`)
      expect(providerSettings?.openai.apiKey).toBe(`${SECRET}-edited`)
    })

    it("leaves this device's keys alone when the restore fails", async () => {
      await saveSettings(withKeys())
      await expect(
        withRestoredProviderSecrets(backup(), scope(), () => Promise.reject(new Error("aborted")))
      ).rejects.toThrow("aborted")
      expect((await getSettings()).providerSettings?.openai.apiKey).toBe(SECRET)
      expect([...backend.values.values()].join()).not.toContain(`${SECRET}-backup`)
    })
  })

  it("follows a row copied to another database and adopts its blob", async () => {
    await saveSettings(withKeys(), { mirrorToHost: false })
    const sourceName = getDb().name
    const copy = new CogniaDB(`${sourceName}-copy-target`, "test")
    await copy.open()
    try {
      await copy.table("settings").put((await rawRow())!)
      const scope = { db: copy, assertActive() {} }

      await getDb().delete() // the migration deletes its source
      expect((await getSettings(scope)).providerSettings?.openai?.apiKey).toBe(SECRET)
      await adoptCopiedProviderSecrets(scope)

      expect((await rawRow(copy))?.[PROVIDER_SECRETS_REF_FIELD]).toMatchObject({ db: copy.name })
      expect(backend.values.has(copy.name)).toBe(true)
      expect(backend.values.has(sourceName)).toBe(false)
      expect((await getSettings(scope)).customProviders?.[0]?.apiKey).toBe(`${SECRET}-custom`)
    } finally {
      copy.close()
      await Dexie.delete(copy.name)
    }
  })

  it("never picks up a blob whose revision the row does not name", async () => {
    await saveSettings({ apiKey: "mine" }, { mirrorToHost: false })
    backend.values.set(
      "another-device-db",
      JSON.stringify({
        v: 1,
        db: "another-device-db",
        rev: "theirs",
        secrets: { apiKey: "theirs", providerSettings: {}, customProviders: {} },
      })
    )
    await getDb()
      .table("settings")
      .update("singleton", {
        [PROVIDER_SECRETS_REF_FIELD]: { db: "another-device-db", rev: "unknown-rev" },
      })
    __setProviderSecretBackendForTesting(backend)
    expect((await getSettings()).apiKey).toBe("mine")
  })

  it("splits search provider apiKey and apiKeys out of the persisted settings row (F2)", async () => {
    await saveSettings(
      {
        searchProviders: {
          tavily: {
            providerId: "tavily",
            enabled: true,
            priority: 1,
            apiKey: `${SECRET}-search`,
            apiKeys: [`${SECRET}-pool-1`, `${SECRET}-pool-2`],
          },
        } as unknown as AppSettings["searchProviders"],
      },
      { mirrorToHost: false }
    )
    const raw = await rawRow()
    expect(JSON.stringify(raw)).not.toContain(SECRET)

    __setProviderSecretBackendForTesting(backend)
    const read = await getSettings()
    expect(read.searchProviders?.tavily).toMatchObject({
      apiKey: `${SECRET}-search`,
      apiKeys: [`${SECRET}-pool-1`, `${SECRET}-pool-2`],
      enabled: true,
    })
  })

  it("splits skillsShToken and leaves no secret-bearing field in the raw settings row (F2)", async () => {
    await saveSettings(
      {
        skillsShToken: `${SECRET}-skills-token`,
        searchProviders: {
          tavily: {
            providerId: "tavily",
            enabled: true,
            priority: 1,
            apiKey: `${SECRET}-search`,
            apiKeys: [`${SECRET}-pool-1`],
          },
        } as unknown as AppSettings["searchProviders"],
      },
      { mirrorToHost: false }
    )
    const raw = await rawRow()
    expect(JSON.stringify(raw)).not.toContain(SECRET)
    expect(raw?.skillsShToken).toBeUndefined()
    expect(holdsSecret(raw)).toBe(false)

    __setProviderSecretBackendForTesting(backend)
    const read = await getSettings()
    expect(read.skillsShToken).toBe(`${SECRET}-skills-token`)
  })
})
