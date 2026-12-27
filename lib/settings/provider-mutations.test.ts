import type { AppSettings } from "@cognia/agent-config-types"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"

import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"
import { DEFAULTS } from "@/lib/db/settings"

import {
  chooseDefaultProvider,
  patchCustomProvider,
  patchProvider,
  putCustomProvider,
  removeCustomProvider,
  withoutLostChoices,
} from "./provider-mutations"

jest.mock("@/lib/ai/routing/alias-authority", () => ({ aliasesFollowHost: jest.fn(() => false) }))

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULTS, ...patch }
}

function custom(id: string, patch: Partial<CustomProviderSettings> = {}): CustomProviderSettings {
  return {
    id,
    providerId: id,
    isCustom: true,
    customName: id,
    name: id,
    customModels: ["m"],
    models: ["m"],
    baseURL: `https://${id}.example/v1`,
    apiKey: "fake-key",
    apiProtocol: "openai",
    enabled: true,
    defaultModel: "m",
    ...patch,
  }
}

const mapping = (id: string, ...providerIds: string[]) => ({
  id,
  alias: id,
  providers: providerIds.map((providerId) => ({ providerId, modelId: "m" })),
  distribution: "priority" as const,
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
})

describe("patchProvider", () => {
  it("does not switch a provider off by writing its first row", () => {
    // Anthropic runs on the host's sign-in before it has a row; openai does not.
    const current = settings({ providerSettings: {} })
    const first = (id: string) =>
      patchProvider(current, id, { apiProtocol: "anthropic" })?.providerSettings?.[id].enabled
    expect(first("anthropic")).toBe(true)
    expect(first("openai")).toBe(false)
  })

  it("gives a function the row as it is", () => {
    const current = settings({
      providerSettings: {
        groq: { providerId: "groq", enabled: true, defaultModel: "", apiKeys: ["fake-1"] },
      },
    })
    const edit = patchProvider(current, "groq", (row) => ({
      apiKeys: [...row!.apiKeys!, "fake-2"],
    }))
    expect(edit?.providerSettings?.groq.apiKeys).toEqual(["fake-1", "fake-2"])
  })

  it("writes nothing when the function has nothing to write", () => {
    const current = settings({ customProviders: [custom("a")] })
    expect(patchProvider(current, "groq", () => null)).toBeNull()
    expect(patchCustomProvider(current, "a", () => null)).toBeNull()
  })

  it("keeps a key's refusal for as long as the key goes to the same address", () => {
    const usage = { usageCount: 1, errorCount: 1, lastUsed: 1 }
    const current = settings({
      providerSettings: {
        groq: {
          providerId: "groq",
          enabled: true,
          defaultModel: "",
          apiKey: "one",
          apiKeys: ["two"],
          apiKeyUsageStats: { one: { ...usage, refusedAt: 1 }, two: { ...usage, refusedAt: 2 } },
        },
      },
    })
    const refusedAfter = (patch: Parameters<typeof patchProvider>[2]) =>
      Object.entries(
        patchProvider(current, "groq", patch)!.providerSettings!.groq.apiKeyUsageStats!
      )
        .filter(([, { refusedAt }]) => refusedAt !== undefined)
        .map(([key]) => key)
    expect(refusedAfter({ defaultModel: "m", enabled: false })).toEqual(["one", "two"])
    expect(refusedAfter({ apiKey: "three" })).toEqual(["two"])
    expect(refusedAfter({ apiKeys: [] })).toEqual(["one"])
    expect(refusedAfter({ baseURL: "https://relay.example/v1" })).toEqual([])
    expect(refusedAfter({ customHeaders: { "x-org": "a" } })).toEqual([])

    const relay = settings({
      customProviders: [
        custom("relay", { apiKeyUsageStats: { "fake-key": { ...usage, refusedAt: 1 } } }),
      ],
    })
    const moved = patchCustomProvider(relay, "relay", { baseURL: "https://other.example/v1" })
    expect(moved!.customProviders![0].apiKeyUsageStats).toEqual({ "fake-key": usage })
  })

  it("brings the untouched tier aliases up to a provider that was switched on", () => {
    const current = settings({ providerSettings: {} })
    const seeded = settings({
      ...current,
      ...patchProvider(current, "openai", { enabled: true, apiKey: "fake-key" }),
    })
    const providersOf = (row: AppSettings) =>
      new Set(row.modelMappings?.flatMap(({ providers }) => providers.map((p) => p.providerId)))
    expect(providersOf(seeded)).toContain("openai")

    const off = patchProvider(seeded, "openai", { enabled: false })
    expect(providersOf(settings({ ...seeded, ...off }))).not.toContain("openai")
  })

  it("does not touch the aliases for an edit that changes no candidate", () => {
    const edit = patchProvider(settings({ providerSettings: {} }), "openai", {
      apiKeyRotationStrategy: "round-robin",
    })
    expect(Object.keys(edit!)).toEqual(["providerSettings"])
  })
})

describe("an active CC Switch relay", () => {
  const relay = {
    activeProviderId: "ccswitch:claude:relay",
    apiKey: "FAKE-RELAY",
    apiBaseUrl: "https://relay.example",
  }
  const onRelay = () =>
    ({
      id: "singleton",
      ...relay,
      providerSettings: {
        anthropic: {
          providerId: "anthropic",
          enabled: true,
          defaultModel: "claude-sonnet-5-5",
          apiKey: "FAKE-RELAY",
          baseURL: "https://relay.example",
        },
      },
    }) as unknown as AppSettings
  const ended = { activeProviderId: undefined, apiKey: undefined, apiBaseUrl: undefined }

  it.each([
    ["key", { apiKey: "FAKE-MINE" }],
    ["key pool", { apiKeys: ["FAKE-MINE"] }],
    ["address", { baseURL: "https://corp.example" }],
    ["headers", { customHeaders: { "X-Corp": "one" } }],
  ])("ends when Anthropic's %s is edited", (_name, patch) => {
    const edit = patchProvider(onRelay(), "anthropic", patch)
    expect(edit).toMatchObject(ended)
    expect(Object.keys(edit!)).toEqual(expect.arrayContaining(Object.keys(ended)))
  })

  it.each([
    ["anthropic", { defaultModel: "claude-opus-5-5" }],
    ["anthropic", { apiKey: "FAKE-RELAY" }],
    ["openai", { apiKey: "FAKE-OPENAI" }],
  ])("stays through an edit of %s that changes nothing of it", (providerId, patch) => {
    expect(patchProvider(onRelay(), providerId, patch)).not.toHaveProperty("activeProviderId")
  })
})

describe("the app default pair", () => {
  const onOpenai = (patch: Partial<AppSettings> = {}) =>
    settings({
      defaultProvider: "openai",
      defaultModel: "gpt-4.1",
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          defaultModel: "gpt-4.1",
          apiKey: "fake-key",
        },
      },
      ...patch,
    })

  it("follows the default provider's own default model", () => {
    expect(patchProvider(onOpenai(), "openai", { defaultModel: "gpt-6-luna" })).toMatchObject({
      defaultModel: "gpt-6-luna",
    })
  })

  it("is the Host's on a paired device, whatever happens to the row here", () => {
    jest.mocked(aliasesFollowHost).mockReturnValue(true)
    try {
      for (const patch of [{ enabled: false }, { defaultModel: "gpt-6-luna" }]) {
        const edit = patchProvider(onOpenai(), "openai", patch)
        expect(Object.keys(edit!)).toEqual(["providerSettings"])
      }
    } finally {
      jest.mocked(aliasesFollowHost).mockReturnValue(false)
    }
  })

  it("follows a provider whose own default was still the catalog's", () => {
    const current = onOpenai({ providerSettings: {} })
    const catalogDefault = chooseDefaultProvider(settings(), "openai").defaultModel
    const edit = patchProvider({ ...current, defaultModel: catalogDefault }, "openai", {
      defaultModel: "gpt-6-luna",
    })
    expect(edit?.defaultModel).toBe("gpt-6-luna")
  })

  it("stays on a model the user chose for the app", () => {
    const edit = patchProvider(onOpenai({ defaultModel: "gpt-6-luna" }), "openai", {
      defaultModel: "gpt-6-astra",
    })
    expect(edit).not.toHaveProperty("defaultModel")
    expect(edit).not.toHaveProperty("defaultProvider")
  })

  it("never keeps a model the provider stopped offering", () => {
    const current = settings({
      defaultProvider: "gateway",
      defaultModel: "picked",
      customProviders: [custom("gateway", { customModels: ["m", "picked"], defaultModel: "m" })],
    })
    expect(
      patchCustomProvider(current, "gateway", { customModels: ["m-new"], defaultModel: "m-new" })
    ).toMatchObject({ defaultModel: "m-new" })
  })

  it("leaves Auto and an alias alone", () => {
    for (const defaultModel of ["auto", "fast"]) {
      const edit = patchProvider(
        onOpenai({ defaultModel, modelMappings: [mapping("fast", "openai")] }),
        "openai",
        { defaultModel: "gpt-6-luna" }
      )
      expect(edit).not.toHaveProperty("defaultModel")
    }
  })

  it("is not moved by another provider's edit", () => {
    const edit = patchProvider(onOpenai(), "groq", { enabled: false, defaultModel: "x" })
    expect(edit).not.toHaveProperty("defaultModel")
    expect(edit).not.toHaveProperty("defaultProvider")
  })

  it.each([
    ["switching off a built-in", () => patchProvider(onOpenai(), "openai", { enabled: false })],
    [
      "switching off a custom provider",
      () => patchCustomProvider(onGateway(), "gateway", { enabled: false }),
    ],
    ["removing a custom provider", () => removeCustomProvider(onGateway(), "gateway")],
  ])("is cleared, and nothing picks a successor, by %s", (_name, run) => {
    const edit = run()
    expect(edit).toHaveProperty("defaultProvider", undefined)
    expect(edit).toHaveProperty("defaultModel", undefined)
  })

  function onGateway() {
    return settings({
      defaultProvider: "gateway",
      defaultModel: "m",
      customProviders: [custom("gateway"), custom("other")],
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey: "fake-key" },
      },
    })
  }
})

describe("custom provider rows", () => {
  it("does nothing for a provider that is gone", () => {
    expect(patchCustomProvider(settings(), "gone", { enabled: true })).toBeNull()
    expect(removeCustomProvider(settings(), "gone")).toBeNull()
  })

  it("replaces the row with the same id instead of adding a second", () => {
    const current = settings({ customProviders: [custom("a"), custom("b")] })
    const edit = putCustomProvider(current, custom("a", { customName: "Renamed" }))
    expect(edit.customProviders?.map(({ name }) => name)).toEqual(["Renamed", "b"])
  })
})

describe("a model chosen by an alias", () => {
  const gateway = (id: string) => ({
    kind: "cognia" as const,
    binding: { providerId: id, modelId: "drafts" },
  })
  /** `drafts` goes to `aliasOn`, and every setting that can name an alias names it. */
  const choosing = (aliasOn: string[], patch: Partial<AppSettings> = {}) =>
    settings({
      defaultProvider: "host",
      defaultModel: "Drafts",
      customProviders: [custom("host"), custom("a"), custom("b")],
      providerSettings: { groq: { providerId: "groq", enabled: true, defaultModel: "" } },
      modelMappings: [mapping("drafts", ...aliasOn), mapping("other", "host")],
      conversationTitle: { enabled: true, model: "drafts" },
      composerAssistance: { model: { enabled: true, model: "drafts" } } as never,
      compaction: { compressionModel: { model: "drafts" } },
      harnessEvolution: { models: { editor: { providerId: "host", model: "drafts" } } },
      evalSettings: { defaultK: 3, judgeModel: "drafts" } as never,
      externalAgentModelDefaults: { codex: gateway("host") },
      ...patch,
    })
  /** The settings that still name the alias after an edit. */
  const naming = (current: AppSettings, edit: ReturnType<typeof patchProvider>) => {
    const { modelMappings: _aliases, ...next } = { ...current, ...edit }
    return Object.entries(next)
      .filter(([, value]) => /"drafts"/i.test(JSON.stringify(value) ?? ""))
      .map(([key]) => key)
  }
  const EVERYWHERE = [
    "defaultModel",
    "conversationTitle",
    "composerAssistance",
    "compaction",
    "harnessEvolution",
    "evalSettings",
    "externalAgentModelDefaults",
  ]

  it.each([
    [
      "its only provider is removed",
      choosing(["a"]),
      (row: AppSettings) => removeCustomProvider(row, "a"),
    ],
    [
      "its only custom provider is switched off",
      choosing(["a"]),
      (row: AppSettings) => patchCustomProvider(row, "a", { enabled: false }),
    ],
    [
      "its only built-in provider is switched off",
      choosing(["groq"]),
      (row: AppSettings) => patchProvider(row, "groq", { enabled: false }),
    ],
    [
      "the last provider it still had is switched off",
      choosing(["a", "b"], {
        customProviders: [custom("host"), custom("a"), custom("b", { enabled: false })],
      }),
      (row: AppSettings) => patchCustomProvider(row, "a", { enabled: false }),
    ],
    [
      "the alias itself is deleted",
      choosing(["a"]),
      (row: AppSettings) => withoutLostChoices(row, { modelMappings: [mapping("other", "host")] }),
    ],
  ])("is cleared everywhere when %s", (_case, current, edit) => {
    expect(naming(current, {}).sort()).toEqual([...EVERYWHERE].sort())
    const result = edit(current)
    expect(naming(current, result)).toEqual([])
    // Nothing is put in its place, and what the choice sat in keeps its other values.
    expect(result).toMatchObject({
      defaultProvider: undefined,
      defaultModel: undefined,
      conversationTitle: { enabled: true, model: undefined },
      evalSettings: { defaultK: 3 },
      externalAgentModelDefaults: {},
    })
  })

  it("leaves a model of the same name that was picked at its provider", () => {
    const pair = { providerId: "openai", modelId: "gpt-4o" }
    const current = settings({
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "" },
        groq: { providerId: "groq", enabled: true, defaultModel: "" },
      },
      modelMappings: [mapping("gpt-4o", "groq")],
      conversationTitle: { enabled: true, providerOverride: "openai", model: "gpt-4o" },
      externalAgentModelDefaults: { codex: { kind: "cognia", binding: pair } },
    })
    for (const edit of [
      withoutLostChoices(current, { modelMappings: [] }),
      patchProvider(current, "groq", { enabled: false }),
    ]) {
      expect({ ...current, ...edit }).toMatchObject({
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
        conversationTitle: current.conversationTitle,
        externalAgentModelDefaults: current.externalAgentModelDefaults,
      })
    }
  })

  it("stays while the alias has another provider that is on", () => {
    const current = choosing(["a", "b"])
    expect(naming(current, patchCustomProvider(current, "a", { enabled: false })).sort()).toEqual(
      [...EVERYWHERE].sort()
    )
    expect(naming(current, removeCustomProvider(current, "a")).sort()).toEqual(
      [...EVERYWHERE].sort()
    )
  })

  it("is not touched by an edit that is not what emptied the alias", () => {
    const current = choosing(["a"], {
      customProviders: [custom("host"), custom("a", { enabled: false }), custom("b")],
    })
    const edit = patchCustomProvider(current, "b", { enabled: false })
    expect(Object.keys(edit!)).toEqual(["customProviders"])
  })

  it("stays on a paired device, where the alias still runs on its Host", () => {
    jest.mocked(aliasesFollowHost).mockReturnValue(true)
    const current = choosing(["a"])
    for (const edit of [
      patchCustomProvider(current, "a", { enabled: false }),
      removeCustomProvider(current, "a"),
    ]) {
      expect(naming(current, edit).sort()).toEqual([...EVERYWHERE].sort())
      expect(edit).not.toHaveProperty("modelMappings")
    }
    jest.mocked(aliasesFollowHost).mockReturnValue(false)
  })
})

describe("removeCustomProvider", () => {
  const GONE = "gone-provider"

  it("leaves nothing in the settings that names the provider", () => {
    const utility = { enabled: true, providerOverride: GONE, model: "m" }
    const base = settings()
    const current = settings({
      defaultProvider: GONE,
      defaultModel: "m",
      customProviders: [custom(GONE), custom("kept")],
      modelMappings: [
        {
          ...mapping("mixed", GONE, "kept"),
          specialFallbacks: {
            contextWindowExceeded: [{ providerId: GONE, modelId: "m" }],
            contentPolicy: [
              { providerId: GONE, modelId: "m" },
              { providerId: "kept", modelId: "m" },
            ],
          },
        },
        mapping("only", GONE),
      ],
      routingConfig: {
        ...base.routingConfig!,
        providerConstraints: [
          { providerId: GONE, enabled: false },
          { providerId: "kept", enabled: true },
        ] as never,
      },
      routingPresets: {
        activePresetId: "p",
        customPresets: [
          {
            id: "p",
            name: "P",
            description: "",
            isBuiltIn: false,
            strategy: "cost",
            mappings: [mapping("mixed", GONE, "kept")],
            createdAt: 1,
          },
        ],
        preActivationSnapshot: {
          strategy: "cost",
          mappings: [mapping("only", GONE), mapping("kept", "kept")],
          routingConfig: {
            ...base.routingConfig!,
            providerConstraints: [{ providerId: GONE, enabled: false }] as never,
          },
          timestamp: 1,
        },
      },
      autoRouting: {
        ...base.autoRouting!,
        preferredProviders: [GONE, "openai"] as never,
        excludedProviders: [GONE] as never,
        fallbackProvider: GONE as never,
        routerModel: { providerId: GONE, modelId: "m" } as never,
        dataPolicy: { allowedProviderIds: [GONE], excludedProviderIds: [GONE, "openai"] } as never,
      },
      difficultyRouting: {
        enabled: true,
        weakModel: { providerId: GONE, modelId: "m" },
        strongModel: { providerId: "openai", modelId: "gpt-4.1" },
      } as never,
      routerFusion: {
        restrictedGrantProviderIds: [GONE, "openai"],
        llmClassifier: { enabled: true, routerProviderId: GONE, routerModelId: "m" },
        actionOverrides: {
          cascade: { roles: { draft: `${GONE}::m`, judge: "openai::gpt-4.1" } },
        },
      } as never,
      conversationTitle: utility,
      conversationTimeline: { enabled: true, expanded: false, labelSummary: utility },
      composerAssistance: { model: utility } as never,
      agentPermissions: { autoApprove: { judgeModel: utility } } as never,
      gitSettings: {
        commitMessageAI: { ...utility, source: "agent", conventionalCommits: true },
        reviewAI: utility,
        explainAI: utility,
      } as never,
      compaction: { compressionModel: { provider: GONE, model: "m" } },
      harnessEvolution: { models: { editor: { providerId: GONE, model: "m" } } },
      evalSettings: { defaultK: 3, judgeProvider: GONE, judgeModel: "m" } as never,
      externalAgentModelDefaults: {
        "claude-code": { kind: "cognia", binding: { providerId: GONE, modelId: "m" } },
        codex: { kind: "cognia", binding: { providerId: "kept", modelId: "m" } },
        native: { kind: "native", modelId: "m" },
      },
      knowledgeReading: { summaryProviderId: GONE },
      videoGeneration: { ...base.videoGeneration!, providerId: GONE, model: "m" },
      dictation: { providerId: GONE, modelId: "m", allowUpload: true, uploadBinding: "b" },
      defaultAccountIds: { [GONE]: "account", openai: "kept-account" } as never,
      costBudget: {
        perProviderDailyUsd: { [GONE]: 1, openai: 2 },
        perProviderMonthlyUsd: { [GONE]: 1 },
      } as never,
      providerDiagnostics: {
        primaryBalanceSourceByProvider: { [GONE]: "s", openai: "s" },
      } as never,
      providerUIPreferences: {
        selectedProviderId: GONE,
        comparisonModelKeys: [`${GONE}:m`, "openai:gpt-4.1"],
      },
    })

    const next = { ...current, ...removeCustomProvider(current, GONE) }

    expect(JSON.stringify(next)).not.toContain(GONE)
    // What named another provider is still there.
    expect(next.customProviders?.map(({ id }) => id)).toEqual(["kept"])
    expect(next.modelMappings?.find(({ id }) => id === "mixed")).toMatchObject({
      providers: [{ providerId: "kept" }],
      specialFallbacks: { contentPolicy: [{ providerId: "kept" }] },
    })
    expect(next.routingConfig?.providerConstraints).toHaveLength(1)
    expect(next.routingPresets?.preActivationSnapshot?.mappings).toHaveLength(1)
    expect(next.autoRouting).toMatchObject({
      preferredProviders: ["openai"],
      // Emptied, the allow list still allows nothing.
      dataPolicy: { allowedProviderIds: [], excludedProviderIds: ["openai"] },
    })
    expect(next.routerFusion?.restrictedGrantProviderIds).toEqual(["openai"])
    expect(next.routerFusion?.actionOverrides.cascade.roles).toEqual({ judge: "openai::gpt-4.1" })
    expect(next.conversationTitle?.enabled).toBe(true)
    expect(next.evalSettings).toEqual({ defaultK: 3 })
    expect(Object.keys(next.externalAgentModelDefaults!)).toEqual(["codex", "native"])
    expect(next.dictation?.allowUpload).toBe(false)
    expect(next.defaultAccountIds).toEqual({ openai: "kept-account" })
    expect(next.costBudget?.perProviderDailyUsd).toEqual({ openai: 2 })
    expect(next.providerUIPreferences?.comparisonModelKeys).toEqual(["openai:gpt-4.1"])
  })

  it("keeps a tier Cognia fills when its last provider goes, and drops an alias of the user's", () => {
    const current = {
      id: "singleton",
      customProviders: [custom(GONE)],
      modelMappings: [
        { ...mapping("fast", GONE), isDefault: true },
        { ...mapping("powerful", GONE), isDefault: true, updatedAt: 2 },
        mapping("drafts", GONE),
      ],
    } as unknown as AppSettings
    const { modelMappings } = { ...current, ...removeCustomProvider(current, GONE) }
    expect(modelMappings?.map(({ alias }) => alias)).toEqual(["fast"])
  })

  it("adds no block the settings did not have", () => {
    const current = {
      id: "singleton",
      customProviders: [custom(GONE)],
      modelMappings: [],
    } as unknown as AppSettings
    const edit = removeCustomProvider(current, GONE)!
    expect(Object.keys(edit).filter((key) => key !== "modelMappings")).toEqual(["customProviders"])
  })
})
