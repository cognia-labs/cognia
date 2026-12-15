import {
  buildSubscriptionNavGroups,
  DEFAULT_SUBSCRIPTION_PANEL,
  SUBSCRIPTION_NAV_GROUPS,
  resolveSubscriptionPanel,
} from "./nav-config"

describe("SUBSCRIPTION_NAV_GROUPS", () => {
  it("uses vendor brand identities for provider navigation", () => {
    const providers = SUBSCRIPTION_NAV_GROUPS.find((group) => group.id === "providersGroup")!
    expect(
      providers.items.filter((item) => item.id !== "accounts").map(({ id, icon }) => [id, icon])
    ).toEqual([
      ["claude", "claude"],
      ["codex", "codex"],
      ["opencode", "opencode"],
      ["commandcode", "commandcode"],
    ])
  })

  it("has no duplicate panel ids across groups", () => {
    const ids = SUBSCRIPTION_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("covers every group exactly once", () => {
    expect(SUBSCRIPTION_NAV_GROUPS.map((g) => g.id)).toEqual([
      "usageGroup",
      "providersGroup",
      "vaultGroup",
    ])
  })
})

describe("resolveSubscriptionPanel", () => {
  it("defaults with no params", () => {
    expect(resolveSubscriptionPanel(null, null)).toBe(DEFAULT_SUBSCRIPTION_PANEL)
  })

  it("passes a valid panel id through", () => {
    expect(resolveSubscriptionPanel("codex", null)).toBe("codex")
    expect(resolveSubscriptionPanel("commandcode", null)).toBe("commandcode")
    expect(resolveSubscriptionPanel("accounts", null)).toBe("accounts")
    expect(resolveSubscriptionPanel("backup", null)).toBe("backup")
    expect(resolveSubscriptionPanel("sync", null)).toBe("sync")
  })

  it("defaults on an unknown panel id", () => {
    expect(resolveSubscriptionPanel("ALIEN", null)).toBe(DEFAULT_SUBSCRIPTION_PANEL)
  })

  // Pre-merge deep links used the nested `?subTab=anthropic&innerTab=X` form.
  describe("legacy links", () => {
    it.each([
      ["overview", "overview"],
      ["usage", "usage"],
      ["account", "accounts"],
      ["settings", "probes"],
    ])("maps innerTab=%s to %s", (inner, expected) => {
      expect(resolveSubscriptionPanel("anthropic", inner)).toBe(expected)
      // `innerTab` was Anthropic-only, so a bare one means the same thing.
      expect(resolveSubscriptionPanel(null, inner)).toBe(expected)
    })

    it("lands a bare subTab=anthropic on the default, as it always did", () => {
      expect(resolveSubscriptionPanel("anthropic", null)).toBe(DEFAULT_SUBSCRIPTION_PANEL)
    })

    it("defaults on an unknown innerTab", () => {
      expect(resolveSubscriptionPanel("anthropic", "ALIEN")).toBe(DEFAULT_SUBSCRIPTION_PANEL)
    })

    // `innerTab` never applied to codex/opencode, so it must not hijack them.
    it("ignores innerTab under a non-anthropic provider", () => {
      expect(resolveSubscriptionPanel("codex", "usage")).toBe("codex")
      expect(resolveSubscriptionPanel("opencode", "account")).toBe("opencode")
    })
  })
})

it("builds dynamic provider navigation and excludes unavailable plugin definitions", () => {
  const groups = buildSubscriptionNavGroups([
    {
      id: "my-provider",
      name: "My Provider",
      baseUrl: "https://provider.example/v1",
      authMode: "api-key",
      source: "custom",
    },
    {
      id: "removed-provider",
      name: "Removed",
      authMode: "api-key",
      source: "unavailable",
      available: false,
    },
  ])
  const items = groups.flatMap((group) => group.items)
  expect(items).toContainEqual(expect.objectContaining({ id: "my-provider", label: "My Provider" }))
  expect(items.some((item) => item.id === "removed-provider")).toBe(false)
  expect(resolveSubscriptionPanel("my-provider", null, new Set(items.map((item) => item.id)))).toBe(
    "my-provider"
  )
})

it("preserves the real provider id for namespaced subscription plugins and localizes nameKey/descriptionKey", async () => {
  const { __resetPluginI18nForTesting, registerPluginI18n } =
    await import("@/lib/i18n/plugin-i18n-registry")
  __resetPluginI18nForTesting()
  registerPluginI18n({
    pluginId: "cognia-kimi-subscription",
    messages: {
      "zh-CN": {
        "plugin.cognia-kimi-subscription.providers.kimi.name": "Kimi 编码套餐",
        "plugin.cognia-kimi-subscription.providers.kimi.desc": "Kimi 会员编码端点",
      },
    },
  })
  try {
    const groups = buildSubscriptionNavGroups(
      [
        {
          id: "cognia-kimi-subscription:kimi-code",
          pluginId: "cognia-kimi-subscription",
          name: "Kimi Code",
          nameKey: "providers.kimi.name",
          description: "Kimi Code API",
          descriptionKey: "providers.kimi.desc",
          brandId: "kimi",
          authMode: "api-key",
          source: "plugin",
          billingMode: "subscription",
        },
      ],
      "zh-CN"
    )
    expect(groups.find((group) => group.id === "providersGroup")?.items).toContainEqual(
      expect.objectContaining({
        id: "cognia-kimi-subscription:kimi-code",
        icon: "cognia-kimi-subscription:kimi-code",
        label: "Kimi 编码套餐",
        description: "Kimi 会员编码端点",
      })
    )
  } finally {
    __resetPluginI18nForTesting()
  }
})

it("collapses multi-variant providers into one sidebar item and resolves variant deep links to the family panel", () => {
  const providers = [
    {
      id: "cognia-kimi-subscription:kimi-code",
      groupId: "cognia-kimi-subscription:kimi-family",
      groupName: "Kimi Code",
      groupDescription: "Kimi membership endpoints",
      name: "China · OpenAI",
      authMode: "api-key" as const,
      source: "plugin" as const,
      billingMode: "subscription" as const,
    },
    {
      id: "cognia-kimi-subscription:kimi-code-intl",
      groupId: "cognia-kimi-subscription:kimi-family",
      groupName: "Kimi Code",
      groupDescription: "Kimi membership endpoints",
      name: "International · OpenAI",
      authMode: "api-key" as const,
      source: "plugin" as const,
      billingMode: "subscription" as const,
    },
  ]
  const groups = buildSubscriptionNavGroups(providers)
  const providerItems = groups.find((g) => g.id === "providersGroup")!.items
  expect(providerItems.filter((item) => item.id !== "accounts")).toEqual([
    expect.objectContaining({
      id: "cognia-kimi-subscription:kimi-family",
      icon: "cognia-kimi-subscription:kimi-family",
      label: "Kimi Code",
      description: "Kimi membership endpoints",
    }),
  ])
  const panelIds = new Set(groups.flatMap((g) => g.items.map((i) => i.id)))
  expect(
    resolveSubscriptionPanel("cognia-kimi-subscription:kimi-code-intl", null, panelIds, providers)
  ).toBe("cognia-kimi-subscription:kimi-family")
})
