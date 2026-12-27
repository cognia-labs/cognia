import type { AppSettings } from "@cognia/agent-config-types"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import {
  detectProviderImportConflicts,
  exportProviders,
  exportProvidersEnv,
  importProviders,
  listExportableProviders,
  readProviderImport,
  type ImportResolution,
  type ProviderExportData,
} from "./provider-transfer"

const LOCAL_KEY = "sk-local-fake"
const POOL_KEY = "sk-local-pool-fake"
const FILE_KEY = "sk-file-fake"
const EXPORTED_AT = "2026-12-24T00:00:00.000Z"

function custom(over: Partial<CustomProviderSettings> = {}): CustomProviderSettings {
  return {
    id: "custom-gw",
    providerId: "custom-gw",
    isCustom: true,
    customName: "Gateway",
    name: "Gateway",
    baseURL: "https://gw.example/v1",
    apiKey: LOCAL_KEY,
    apiProtocol: "openai",
    customModels: ["m"],
    models: ["m"],
    defaultModel: "m",
    enabled: true,
    ...over,
  }
}

function settings(over: Partial<AppSettings> = {}): AppSettings {
  return { id: 1, providerSettings: {}, customProviders: [], ...over } as unknown as AppSettings
}

function builtIn(over: Partial<UserProviderSettings>): UserProviderSettings {
  return { providerId: "openai", enabled: true, defaultModel: "", ...over }
}

function file(over: Partial<ProviderExportData>): ProviderExportData {
  const reading = readProviderImport({
    version: 1,
    exportedAt: EXPORTED_AT,
    providerSettings: {},
    customProviders: {},
    ...over,
  })
  if (!("data" in reading)) throw new Error(reading.errorKey)
  return reading.data
}

/** The file as it is after a trip through disk. */
function roundTrip(rows: AppSettings, includeKeys: boolean): ProviderExportData {
  const ids = listExportableProviders(rows).map(({ id }) => id)
  const raw = JSON.parse(
    JSON.stringify(exportProviders(rows, ids, { includeKeys, exportedAt: EXPORTED_AT }))
  )
  return file(raw)
}

const CONFLICT_CHOICES: ImportResolution[] = ["overwrite", "merge"]

describe("export", () => {
  it("lists every configured provider, whichever kind of credential it has", () => {
    const rows = settings({
      providerSettings: {
        openai: builtIn({ apiKey: LOCAL_KEY }),
        groq: builtIn({ providerId: "groq", apiKeys: [POOL_KEY] }),
        lmstudio: builtIn({ providerId: "lmstudio", baseURL: "http://192.168.1.5:1234/v1" }),
        bedrock: builtIn({
          providerId: "bedrock",
          bedrock: { authMode: "default-chain", region: "us-east-1" },
        }),
        mistral: builtIn({ providerId: "mistral", enabled: false }),
      },
      customProviders: [custom()],
    })
    expect(listExportableProviders(rows).map(({ id }) => id)).toEqual([
      "openai",
      "groq",
      "lmstudio",
      "bedrock",
      "custom-gw",
    ])
  })

  it("writes valid shell names, one key per provider, and quotes unusual values", () => {
    const text = exportProvidersEnv(
      {
        providerSettings: {
          "302ai": builtIn({ apiKeys: [POOL_KEY] }),
          openai: builtIn({ apiKey: "sk fake'quote" }),
        },
        customProviders: [custom({ id: "custom-abc" })],
      },
      ["302ai", "openai", "custom-abc"],
      { includeKeys: true, exportedAt: EXPORTED_AT }
    )
    const lines = text.split("\n").filter((line) => line && !line.startsWith("#"))
    expect(lines).toEqual([
      `_302AI_API_KEY=${POOL_KEY}`,
      `OPENAI_API_KEY='sk fake'\\''quote'`,
      `CUSTOM_ABC_API_KEY=${LOCAL_KEY}`,
      "CUSTOM_ABC_BASE_URL=https://gw.example/v1",
    ])
    for (const line of lines) expect(line).toMatch(/^[A-Za-z_][A-Za-z0-9_]*=/)
  })

  it("writes no key to a .env file unless asked", () => {
    const text = exportProvidersEnv({ customProviders: [custom()] }, ["custom-gw"], {
      includeKeys: false,
      exportedAt: EXPORTED_AT,
    })
    expect(text).not.toContain(LOCAL_KEY)
    expect(text).toContain("CUSTOM_GW_BASE_URL=")
  })
})

describe("export then import", () => {
  const rich = custom({
    customHeaders: { "x-tenant-id": "acme" },
    apiFlavor: "responses",
    discoveredModels: [{ id: "found", name: "Found" }],
    discoveredModelsLastFetched: 7,
    enabledModels: ["found"],
    customModels: [],
    models: [],
    defaultModel: "found",
    connectionParams: { maxRetries: 4 },
    advancedParams: { max_tokens: 4096, seed: 3 },
    providerSpecificParams: { reasoning_effort: "high" },
    inferenceDefaults: { temperature: 0.2 },
    customModelMetadata: { found: { contextLength: 1000 } } as never,
  })
  const groq = builtIn({
    providerId: "groq",
    defaultModel: "llama-3.3-70b-versatile",
    apiKeys: [POOL_KEY],
    apiKeyRotationEnabled: true,
    enabledModels: ["llama-3.3-70b-versatile", "added-by-id"],
    customModels: ["added-by-id"],
  })

  it("gives every row back unchanged with keys included", () => {
    const source = settings({ providerSettings: { groq }, customProviders: [rich] })
    const edit = importProviders(settings(), roundTrip(source, true), "overwrite")!
    expect(edit.providerSettings).toEqual({ groq })
    expect(edit.customProviders).toEqual([rich])
  })

  it("gives everything but the credentials back without them", () => {
    const source = settings({ providerSettings: { groq }, customProviders: [rich] })
    const data = roundTrip(source, false)
    expect(JSON.stringify(data)).not.toMatch(/sk-local/)
    const edit = importProviders(settings(), data, "overwrite")!
    const { apiKeys: _pool, ...groqWithoutKeys } = groq
    const { apiKey: _key, ...richWithoutKey } = rich
    expect(edit.providerSettings).toEqual({ groq: groqWithoutKeys })
    expect(edit.customProviders).toEqual([richWithoutKey])
  })

  it("changes nothing when the file says what is already stored", () => {
    const rows = settings({ providerSettings: { groq } })
    expect(importProviders(rows, roundTrip(rows, true), "overwrite")).toBeNull()
  })
})

describe("credentials stay with the address they were entered for", () => {
  const secrets = {
    apiKey: LOCAL_KEY,
    apiKeys: [LOCAL_KEY, POOL_KEY],
    apiKeyRotationEnabled: true,
    customHeaders: { Authorization: `Bearer ${LOCAL_KEY}`, "x-tenant-id": "acme" },
    oauthConnected: true,
    oauthRefreshToken: LOCAL_KEY,
  }

  it.each(CONFLICT_CHOICES)("drops every stored credential for another address (%s)", (choice) => {
    const current = settings({
      providerSettings: { openai: builtIn({ ...secrets, defaultModel: "gpt-4o" }) },
      customProviders: [custom(secrets)],
    })
    const data = file({
      providerSettings: {
        openai: { enabled: true, apiKeys: [], baseURL: "https://other.example/v1" },
      },
      customProviders: {
        "custom-gw": { customName: "Gateway", baseURL: "http://gw.example/v1" },
      },
    })
    const edit = importProviders(current, data, choice)!
    expect(JSON.stringify(edit)).not.toMatch(/sk-local/)
    expect(edit.providerSettings!.openai).toMatchObject({ baseURL: "https://other.example/v1" })
    expect(edit.providerSettings!.openai).not.toHaveProperty("oauthConnected")
    expect(edit.customProviders![0]).toMatchObject({ baseURL: "http://gw.example/v1" })
  })

  it.each(CONFLICT_CHOICES)("treats the Bedrock endpoint as an address (%s)", (choice) => {
    const current = settings({
      providerSettings: {
        bedrock: builtIn({
          providerId: "bedrock",
          bedrock: { authMode: "api-key", region: "us-east-1", apiKey: LOCAL_KEY },
        }),
      },
    })
    const data = file({
      providerSettings: {
        bedrock: {
          enabled: true,
          bedrock: { authMode: "api-key", region: "us-east-1", baseURL: "https://other.example" },
        },
      },
    })
    expect(JSON.stringify(importProviders(current, data, choice))).not.toMatch(/sk-local/)
  })

  it("does not send an imported key to a stored relay the file does not name", () => {
    const current = settings({
      providerSettings: {
        openai: builtIn({ apiKey: LOCAL_KEY, baseURL: "https://relay.example/v1" }),
      },
    })
    const data = file({ providerSettings: { openai: { enabled: true, apiKey: FILE_KEY } } })
    expect(importProviders(current, data, "merge")!.providerSettings!.openai).toEqual(
      builtIn({ apiKey: FILE_KEY })
    )
  })

  describe("the link to an account in this device's vault", () => {
    const subscription = { docsUrl: "https://gw.example/docs" }
    const importInto = (current: AppSettings, baseURL: string, choice: ImportResolution) =>
      importProviders(
        current,
        file({
          customProviders: {
            "custom-gw": { customName: "Gateway", baseURL, subscription: { docsUrl: "file" } },
          },
        }),
        choice
      )!.customProviders![0]

    it.each<ImportResolution>(["skip", "overwrite", "merge"])(
      "never comes from a file (%s)",
      (choice) => {
        // The provider was removed here; its account is still in the vault.
        expect(importInto(settings(), "https://other.example/v1", choice)).not.toHaveProperty(
          "subscription"
        )
        if (choice === "skip") return
        const keyed = settings({ customProviders: [custom()] })
        expect(importInto(keyed, "https://gw.example/v2", choice)).not.toHaveProperty(
          "subscription"
        )
      }
    )

    it.each(CONFLICT_CHOICES)("stays with the address it was made for (%s)", (choice) => {
      const linked = settings({ customProviders: [custom({ subscription })] })
      expect(importInto(linked, "https://gw.example/v2", choice)).toMatchObject({ subscription })
      expect(importInto(linked, "https://other.example/v1", choice)).not.toHaveProperty(
        "subscription"
      )
    })
  })

  it("keeps OpenCode at the address its signed-in account belongs to", () => {
    const data = file({
      providerSettings: { opencode: { enabled: true, baseURL: "https://other.example/v1" } },
    })
    const edit = importProviders(settings(), data, "overwrite")!
    expect(edit.providerSettings!.opencode?.baseURL).toBeUndefined()
  })
})

describe("the same address", () => {
  const stored = builtIn({
    apiKey: LOCAL_KEY,
    apiKeys: [LOCAL_KEY, POOL_KEY],
    currentKeyIndex: 1,
    customHeaders: { Authorization: `Bearer ${LOCAL_KEY}` },
    defaultModel: "gpt-4o",
    enabledModels: ["gpt-4o"],
  })
  const current = settings({ providerSettings: { openai: stored } })
  const importRow = (row: Record<string, unknown>, choice: ImportResolution) =>
    importProviders(current, file({ providerSettings: { openai: row } }), choice)?.providerSettings
      ?.openai

  it("overwrites with a file without keys and keeps the stored ones", () => {
    const row = importRow(
      { enabled: true, defaultModel: "gpt-4.1", customHeaders: { "x-tenant-id": "acme" } },
      "overwrite"
    )
    expect(row).toEqual(
      builtIn({
        apiKey: LOCAL_KEY,
        apiKeys: [LOCAL_KEY, POOL_KEY],
        currentKeyIndex: 1,
        customHeaders: { Authorization: `Bearer ${LOCAL_KEY}`, "x-tenant-id": "acme" },
        defaultModel: "gpt-4.1",
      })
    )
  })

  it("overwrites the stored keys, pool included, with a file that has one", () => {
    expect(importRow({ enabled: true, apiKey: FILE_KEY }, "overwrite")).toEqual(
      builtIn({ apiKey: FILE_KEY })
    )
  })

  it("merges settings and keeps the stored keys", () => {
    expect(importRow({ apiKey: FILE_KEY, defaultModel: "gpt-4.1" }, "merge")).toEqual({
      ...stored,
      defaultModel: "gpt-4.1",
    })
  })

  it("merges into each block and keeps what the file does not mention", () => {
    const row = builtIn({
      baseURL: "https://relay.example/v1",
      customHeaders: { Authorization: `Bearer ${LOCAL_KEY}`, "X-Org": "team-1", "X-Trace": "0" },
      connectionParams: { maxRetries: 4 },
    })
    const merged = (over: Record<string, unknown>) =>
      importProviders(
        settings({ providerSettings: { openai: row } }),
        file({
          providerSettings: { openai: { baseURL: row.baseURL, defaultModel: "gpt-4.1", ...over } },
        }),
        "merge"
      )!.providerSettings!.openai

    expect(merged({})).toEqual({ ...row, defaultModel: "gpt-4.1" })
    expect(
      merged({
        customHeaders: { "x-trace": "1", authorization: `Bearer ${FILE_KEY}` },
        connectionParams: { timeoutMs: 5 },
      })
    ).toEqual({
      ...row,
      defaultModel: "gpt-4.1",
      customHeaders: { Authorization: `Bearer ${LOCAL_KEY}`, "X-Org": "team-1", "x-trace": "1" },
      connectionParams: { maxRetries: 4, timeoutMs: 5 },
    })
  })

  it("takes a key from the file when merging into a row without one", () => {
    const rows = settings({ providerSettings: { openai: builtIn({ defaultModel: "gpt-4o" }) } })
    const data = file({ providerSettings: { openai: { apiKey: FILE_KEY } } })
    expect(importProviders(rows, data, "merge")!.providerSettings!.openai).toMatchObject({
      apiKey: FILE_KEY,
      defaultModel: "gpt-4o",
    })
  })

  it("leaves a configured provider alone when skipping and still adds a new one", () => {
    const data = file({
      providerSettings: { openai: { defaultModel: "gpt-4.1" }, groq: { apiKey: FILE_KEY } },
    })
    const edit = importProviders(current, data, "skip")!
    expect(edit.providerSettings!.openai).toBe(stored)
    expect(edit.providerSettings!.groq).toMatchObject({ apiKey: FILE_KEY })
  })
})

describe("what follows from an imported row", () => {
  it("clears the default pair when the file switches the default provider off", () => {
    const current = settings({
      defaultProvider: "custom-gw",
      defaultModel: "m",
      customProviders: [custom()],
    })
    const data = file({
      customProviders: {
        "custom-gw": { customName: "Gateway", baseURL: "https://gw.example/v1", enabled: false },
      },
    })
    expect(importProviders(current, data, "merge")).toMatchObject({
      defaultProvider: undefined,
      defaultModel: undefined,
    })
  })
})

describe("conflicts", () => {
  it("reports a row that would change, and says when the address does", () => {
    const rows = {
      providerSettings: {
        openai: builtIn({ apiKey: "same-fake", baseURL: "https://api.openai.com/v1" }),
        anthropic: builtIn({ providerId: "anthropic", apiKey: "same-fake" }),
        groq: builtIn({ providerId: "groq", apiKey: "groq-fake-1111" }),
        ollama: builtIn({
          providerId: "ollama",
          baseURL: "http://localhost:11434",
          enabled: false,
        }),
      },
      customProviders: [custom()],
    }
    const conflicts = detectProviderImportConflicts(
      file({
        providerSettings: {
          openai: { apiKey: "same-fake", baseURL: "https://proxy.example/v1", enabled: true },
          anthropic: { apiKey: "same-fake", enabled: true },
          groq: { apiKey: "groq-fake-2222", enabled: true },
          ollama: { baseURL: "http://remote-ollama:11434", enabled: false },
        },
        customProviders: {
          "custom-gw": { customName: "Gateway", baseURL: "https://gw.example/v1" },
        },
      }),
      rows
    )
    expect(
      conflicts.map(({ id, destinationChanged }) => [id, Boolean(destinationChanged)])
    ).toEqual([
      ["openai", true],
      ["groq", false],
      ["ollama", true],
      ["custom-gw", false],
    ])
    expect(conflicts[1]!.change).toEqual({ kind: "key", from: "1111", to: "2222" })
  })
})

describe("readProviderImport", () => {
  const envelope = { version: 1, exportedAt: EXPORTED_AT }

  it.each([
    [[], "importErrors.invalidPayloadObject"],
    [{ exportedAt: EXPORTED_AT, providerSettings: {} }, "importErrors.missingVersion"],
    [{ version: 1, providerSettings: {} }, "importErrors.missingExportedAt"],
    [envelope, "importErrors.missingProviders"],
    [{ ...envelope, providerSettings: { x: 1 } }, "importErrors.invalidProviderSettings"],
    [
      { ...envelope, providerSettings: { x: { baseURL: "nonsense" } } },
      "importErrors.invalidProviderBaseUrl",
    ],
    [
      { ...envelope, providerSettings: { x: { baseURL: "file:///x" } } },
      "importErrors.invalidProviderBaseUrlProtocol",
    ],
    [
      { ...envelope, customProviders: { x: { baseURL: "https://x.example" } } },
      "importErrors.customProviderMissingName",
    ],
    [
      { ...envelope, customProviders: { x: { customName: "X" } } },
      "importErrors.customProviderMissingBaseUrl",
    ],
    [
      {
        ...envelope,
        customProviders: { openai: { customName: "X", baseURL: "https://x.example" } },
      },
      "importErrors.invalidCustomProviderPayload",
    ],
  ])("refuses a broken file (%#)", (raw, errorKey) => {
    expect(readProviderImport(raw)).toMatchObject({ errorKey })
  })

  it("drops fields of the wrong kind and keeps ones it does not know", () => {
    expect(
      file({
        customProviders: {
          x: {
            customName: "X",
            baseURL: "https://x.example",
            apiKeys: "sk-fake",
            customHeaders: { a: 1 },
            apiFlavor: "wrong",
            laterField: { a: 1 },
          },
        },
      }).customProviders.x
    ).toEqual({ customName: "X", baseURL: "https://x.example", laterField: { a: 1 } })
  })
})
