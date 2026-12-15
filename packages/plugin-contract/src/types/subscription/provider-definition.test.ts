import {
  isDescriptorUsageDefinition,
  isVolcengineUsageDefinition,
  validateSubscriptionProvider,
  volcengineUsageDestination,
  type PluginSubscriptionProviderDefinition,
  type SubscriptionDescriptorUsageDefinition,
} from "./provider-definition"

const legacy: PluginSubscriptionProviderDefinition = {
  id: "example",
  name: "Example",
  baseUrl: "http://localhost:8000/v1",
  protocol: "openai",
  models: ["model-1"],
}

const usage: SubscriptionDescriptorUsageDefinition = {
  request: { path: "/coding/v1/usages", useBaseUrlOrigin: true },
  extract: {
    kind: "window",
    windows: [
      {
        id: "session",
        labelKey: "subscription.limits.meter.session",
        remainingPath: "usage.remaining",
        totalPath: "usage.limit",
        resetAtPath: "usage.resetTime",
        resetUnit: "unix",
      },
    ],
  },
}

function definition(overrides: Record<string, unknown> = {}): PluginSubscriptionProviderDefinition {
  return {
    ...legacy,
    baseUrl: "https://api.kimi.com/coding/v1",
    billingMode: "subscription",
    brandId: "kimi",
    relatedProviderIds: ["moonshot", "kimi-coding"],
    usage: structuredClone(usage),
    ...overrides,
  } as PluginSubscriptionProviderDefinition
}

describe("subscription manifest contract", () => {
  it("preserves legacy declarations and accepts explicit pay-as-you-go services", () => {
    expect(() => validateSubscriptionProvider(legacy)).not.toThrow()
    expect(() =>
      validateSubscriptionProvider({ ...legacy, billingMode: "pay-as-you-go" })
    ).not.toThrow()
  })

  it.each([
    ["kimi", usage],
    [
      "zhipu",
      {
        baseUrl: "https://open.bigmodel.cn",
        request: {
          path: "/api/monitor/usage/quota/limit",
          headers: { Authorization: "{{token}}" },
        },
        extract: {
          kind: "window",
          windows: [
            {
              id: "session",
              labelKey: "subscription.limits.meter.session",
              usedPctPath: "percentage",
              select: { arrayPath: "data.limits", by: "type", equals: "TOKENS_LIMIT" },
            },
          ],
        },
      },
    ],
    [
      "minimax",
      {
        baseUrl: "https://api.minimaxi.com",
        request: {
          path: "/v1/token_plan/remains",
          method: "GET",
          headers: { Authorization: "Bearer {{token}}" },
        },
        extract: {
          kind: "window",
          windows: [
            {
              id: "session",
              labelKey: "subscription.limits.meter.session",
              usedPctPath: "current_interval_remaining_percent",
              invert: true,
              select: { arrayPath: "model_remains", by: "model_name", equals: "general" },
            },
          ],
        },
      },
    ],
  ])("accepts %s declarative usage without executing plugin code", (_vendor, declaration) => {
    expect(() => validateSubscriptionProvider(definition({ usage: declaration }))).not.toThrow()
  })

  it.each([
    { billingMode: "metered" },
    { billingMode: false },
    { brandId: "../../kimi" },
    { brandId: "Kimi" },
    { brandId: {} },
    { relatedProviderIds: ["moonshot", "moonshot"] },
    { relatedProviderIds: [42] },
    { relatedProviderIds: "moonshot" },
    { relatedProviderIds: Array.from({ length: 33 }, (_, index) => `provider-${index}`) },
    { baseUrl: "http://api.kimi.com/coding/v1" },
  ])("rejects invalid billing and provider identity: %j", (overrides) => {
    expect(() => validateSubscriptionProvider(definition(overrides))).toThrow()
  })

  it.each([
    "https://evil.example/?token={{token}}",
    "//evil.example",
    "/../secret",
    "/api/./usage",
    "/%2e%2e/secret",
    "/%2f%2fevil.example",
    "/api\\usage",
    "/api\r\nHost: evil.example",
    "/usage?token={{token}}",
    "/{{token}}",
    "/usage#fragment",
    "relative/path",
  ])("rejects exfiltration or unsafe usage path %j", (path) => {
    const value = structuredClone(usage)
    value.request.path = path
    expect(() => validateSubscriptionProvider(definition({ usage: value }))).toThrow()
  })

  it.each([
    { Host: "evil.example" },
    { Cookie: "session=x" },
    { "X-Cognia-Host-Token": "{{token}}" },
    { "Proxy-Authorization": "{{token}}" },
    { Authorization: "Bearer {{token}}\r\nHost: evil.example" },
    { Authorization: "Bearer {{accountId}}" },
    { Authorization: "Bearer {{baseUrl}}" },
    { Authorization: "Bearer {{ token }}" },
    { "Invalid:header": "value" },
    { Authorization: "{{token}}", authorization: "other" },
    { Accept: 1 },
  ])("rejects unsafe headers %j", (headers) => {
    const value = {
      ...structuredClone(usage),
      request: { ...usage.request, headers },
    }
    expect(() => validateSubscriptionProvider(definition({ usage: value }))).toThrow()
  })

  it.each([
    { baseUrl: "http://usage.example" },
    { baseUrl: "https://user:pass@usage.example" },
    { baseUrl: "https://usage.example/?token=secret" },
    { baseUrl: "https://usage.example/#secret" },
    { baseUrl: "https://{{token}}.example" },
    { baseUrl: 42 },
    { request: { path: "/usage", method: "POST" } },
    { request: { path: "/usage", useBaseUrlOrigin: "true" } },
    { request: { path: "/usage", callback: () => 1 } },
    { request: { path: "/usage", headers: { Accept: undefined } } },
    { callback: () => 1 },
    { extract: { kind: "window", windows: [] } },
    {
      extract: {
        kind: "window",
        windows: Array.from({ length: 17 }, () =>
          usage.extract?.kind === "window" ? usage.extract.windows[0] : {}
        ),
      },
    },
    {
      extract: {
        kind: "window",
        windows: [{ id: "session", labelKey: "usage", totalPath: "total" }],
      },
    },
    { extract: { kind: "balance" } },
    { extract: { kind: "balance", remainingPath: "__proto__.token" } },
    { extract: { kind: "balance", remainingPath: "data.constructor.secret" } },
    { extract: { kind: "balance", remainingPath: "data.balance", scale: Infinity } },
    { extract: { kind: "balance", remainingPath: "data.balance", scale: -1 } },
    { extract: { kind: "balance", remainingPath: "data.balance", currency: "USD\n" } },
  ])("rejects malformed JSON usage declarations %j", (overrides) => {
    expect(() =>
      validateSubscriptionProvider(definition({ usage: { ...usage, ...overrides } }))
    ).toThrow()
  })

  it.each([
    { usedPctScale: 0 },
    { usedPctScale: NaN },
    { usedPctScale: 1e13 },
    { invert: "yes" },
    { resetUnit: "hours" },
    { resetAtPath: undefined, resetUnit: "iso" },
    { select: { arrayPath: "data", by: "type", equals: true } },
    { select: { arrayPath: "data", by: "prototype", equals: "session" } },
    { select: { arrayPath: "data", by: "type", equals: "session", callback: "eval" } },
  ])("rejects invalid usage window fields %j", (overrides) => {
    const value = structuredClone(usage)
    if (value.extract?.kind !== "window") throw new Error("Expected window fixture")
    Object.assign(value.extract.windows[0], overrides)
    expect(() => validateSubscriptionProvider(definition({ usage: value }))).toThrow()
  })

  it("rejects unsafe object keys, accessors, and cycles", () => {
    const poisoned = JSON.parse(
      '{"request":{"path":"/usage"},"extract":{"kind":"balance","remainingPath":"balance"},"__proto__":{}}'
    )
    expect(() => validateSubscriptionProvider(definition({ usage: poisoned }))).toThrow()
    const getter = {
      ...usage,
      get baseUrl() {
        throw new Error("Getter executed")
      },
    }
    expect(() => validateSubscriptionProvider(definition({ usage: getter }))).toThrow("only JSON")
    const cyclic: Record<string, unknown> = { ...usage }
    cyclic.self = cyclic
    expect(() => validateSubscriptionProvider(definition({ usage: cyclic }))).toThrow()
  })

  it("accepts balance extraction and count-based usage with a meaningful denominator", () => {
    expect(() =>
      validateSubscriptionProvider(
        definition({
          usage: {
            request: { path: "/balance" },
            extract: {
              kind: "balance",
              remainingPath: "data.remaining",
              scale: 0.01,
              currency: "CNY",
            },
          },
        })
      )
    ).not.toThrow()
    const value = structuredClone(usage)
    if (value.extract?.kind !== "window") throw new Error("Expected window fixture")
    delete value.extract.windows[0].remainingPath
    value.extract.windows[0].usedPath = "usage.used"
    expect(() => validateSubscriptionProvider(definition({ usage: value }))).not.toThrow()
  })

  it.each(["agent-plan", "coding-plan", "agent-plan-team", "coding-plan-team"] as const)(
    "accepts host volcengine-ark usage adapter for product %s",
    (product) => {
      const adapterUsage = { adapter: "volcengine-ark" as const, product }
      expect(() =>
        validateSubscriptionProvider(
          definition({
            baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
            brandId: "volcengine",
            relatedProviderIds: ["volcengine", "doubao"],
            usage: adapterUsage,
          })
        )
      ).not.toThrow()
      expect(isVolcengineUsageDefinition(adapterUsage)).toBe(true)
      expect(isDescriptorUsageDefinition(adapterUsage)).toBe(false)
      expect(isDescriptorUsageDefinition(usage)).toBe(true)
      expect(isVolcengineUsageDefinition(usage)).toBe(false)
    }
  )

  it.each([
    { adapter: "unknown-adapter", product: "agent-plan" },
    { adapter: "volcengine-ark", product: "unknown-plan" },
    { adapter: "volcengine-ark" },
    { adapter: "volcengine-ark", product: "agent-plan", extra: "bad" },
    { adapter: "volcengine-ark", product: "agent-plan", accessKeyId: "secret" },
  ])("rejects invalid adapter usage declarations %j", (badUsage) => {
    expect(() =>
      validateSubscriptionProvider(
        definition({
          baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
          usage: badUsage,
        })
      )
    ).toThrow()
  })

  it.each([
    {
      label: "non-subscription billingMode",
      overrides: {
        billingMode: "pay-as-you-go",
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      },
    },
    {
      label: "omitted billingMode",
      overrides: {
        billingMode: undefined,
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      },
    },
    {
      label: "unrelated host",
      overrides: { baseUrl: "https://evil.example.com/api/plan/v3" },
    },
    {
      label: "spoofed suffix host",
      overrides: { baseUrl: "https://volces.com.attacker.tld/api/plan/v3" },
    },
    {
      label: "spoofed byteplus suffix host",
      overrides: { baseUrl: "https://bytepluses.com.attacker.tld/api/coding/v3" },
    },
  ])("rejects volcengine-ark adapter with $label", ({ overrides }) => {
    expect(() =>
      validateSubscriptionProvider(
        definition({
          ...overrides,
          usage: { adapter: "volcengine-ark", product: "agent-plan" },
        })
      )
    ).toThrow()
  })

  it("derives the Volcengine control-plane destination strictly by domain suffix", () => {
    expect(volcengineUsageDestination("https://ark.cn-beijing.volces.com/api/plan/v3")).toBe(
      "https://open.volcengineapi.com"
    )
    expect(
      volcengineUsageDestination("https://ark.ap-southeast.bytepluses.com/api/coding/v3")
    ).toBe("https://open.byteplusapi.com")
    expect(volcengineUsageDestination("https://bytepluses.com.attacker.tld/api/coding/v3")).toBe(
      "https://open.volcengineapi.com"
    )
    expect(volcengineUsageDestination(undefined)).toBe("https://open.volcengineapi.com")
  })

  it("accepts visual metadata, localization keys, and literal window labels", () => {
    expect(() =>
      validateSubscriptionProvider({
        id: "acme-plan",
        name: "Acme Plan",
        nameKey: "providers.acme.name",
        description: "Acme subscription",
        descriptionKey: "providers.acme.description",
        icon: "assets/acme.svg",
        iconDark: "assets/acme-dark.png",
        brandColor: "#1a2b3c",
        billingMode: "subscription",
        baseUrl: "https://api.acme.example/v1",
        protocol: "openai",
        models: ["acme-1"],
        usage: {
          request: { path: "/v1/usage", method: "GET" },
          extract: {
            kind: "window",
            windows: [
              { id: "plan", label: "Monthly Pool", usedPctPath: "pct" },
              {
                id: "burst",
                labelKey: "meters.burst",
                label: "Burst Window",
                usedPctPath: "burst_pct",
              },
            ],
          },
        },
      })
    ).not.toThrow()
  })

  it("rejects unsafe icon paths, malformed colors, bad localization keys, and unlabelled windows", () => {
    const base = {
      id: "acme-plan",
      name: "Acme Plan",
      baseUrl: "https://api.acme.example/v1",
      protocol: "openai" as const,
      models: ["acme-1"],
    }
    for (const badIcon of [
      "../escape.png",
      "/abs/icon.png",
      "https://evil.example/icon.png",
      "data:image/png;base64,AAA",
      "assets/icon.exe",
      "assets/%2e%2e/icon.png",
      "assets/./icon.png",
      "",
    ]) {
      expect(() => validateSubscriptionProvider({ ...base, icon: badIcon })).toThrow()
      expect(() => validateSubscriptionProvider({ ...base, iconDark: badIcon })).toThrow()
    }
    for (const badColor of ["#fff", "red", "#12345g", "123456"]) {
      expect(() => validateSubscriptionProvider({ ...base, brandColor: badColor })).toThrow()
    }
    for (const badKey of ["", "has space", "bad:colon", "__proto__.x", "a..b"]) {
      expect(() => validateSubscriptionProvider({ ...base, nameKey: badKey })).toThrow()
      expect(() => validateSubscriptionProvider({ ...base, descriptionKey: badKey })).toThrow()
    }
    expect(() =>
      validateSubscriptionProvider({
        ...base,
        usage: {
          request: { path: "/usage" },
          extract: {
            kind: "window",
            windows: [{ id: "session", usedPctPath: "pct" }],
          },
        },
      })
    ).toThrow(/labelKey or label/)
  })

  it("validates and expands multi-variant subscription families with inherited defaults", async () => {
    const { expandPluginSubscriptionProviders } = await import("./provider-definition")
    const family = {
      id: "kimi-code",
      name: "Kimi Code",
      nameKey: "providers.kimi.name",
      description: "Shared description",
      icon: "assets/kimi.svg",
      brandColor: "#1783ff",
      billingMode: "subscription" as const,
      relatedProviderIds: ["moonshot"],
      models: ["kimi-for-coding", "k3"],
      apiKeyUrl: "https://www.kimi.com/code/console",
      usage: {
        request: { useBaseUrlOrigin: true, path: "/coding/v1/usages", method: "GET" as const },
        extract: {
          kind: "window" as const,
          windows: [
            {
              id: "plan",
              labelKey: "subscription.limits.meter.plan",
              usedPath: "u",
              totalPath: "t",
            },
          ],
        },
      },
      variants: [
        {
          id: "kimi-code",
          name: "China · OpenAI",
          region: "cn",
          protocol: "openai" as const,
          apiFlavor: "chat" as const,
          baseUrl: "https://api.kimi.com/coding/v1",
        },
        {
          id: "kimi-code-anthropic-intl",
          name: "International · Anthropic",
          region: "intl",
          protocol: "anthropic" as const,
          baseUrl: "https://api.kimi.ai/coding/",
          icon: "assets/kimi-intl.svg",
        },
      ],
    }

    expect(() => validateSubscriptionProvider(family)).not.toThrow()
    const expanded = expandPluginSubscriptionProviders(family)
    expect(expanded).toHaveLength(2)
    expect(expanded[0]).toMatchObject({
      id: "kimi-code",
      groupLocalId: "kimi-code",
      groupName: "Kimi Code",
      groupNameKey: "providers.kimi.name",
      icon: "assets/kimi.svg",
      models: ["kimi-for-coding", "k3"],
      region: "cn",
    })
    expect(expanded[1]).toMatchObject({
      id: "kimi-code-anthropic-intl",
      groupLocalId: "kimi-code",
      icon: "assets/kimi-intl.svg",
      models: ["kimi-for-coding", "k3"],
      region: "intl",
    })

    // Duplicate variant id and empty variants are rejected.
    expect(() =>
      validateSubscriptionProvider({
        ...family,
        variants: [family.variants[0], family.variants[0]],
      })
    ).toThrow(/Duplicate subscription provider variant id/)
    expect(() => validateSubscriptionProvider({ ...family, variants: [] })).toThrow(
      /non-empty array/
    )
  })

  it("validates declarative usage-scoped credentials schema and pure usage.parser declarations", () => {
    const valid = {
      id: "acme-plan",
      name: "Acme Plan",
      billingMode: "subscription" as const,
      baseUrl: "https://api.acme.example/v1",
      protocol: "openai" as const,
      models: ["acme-1"],
      credentials: {
        title: "Usage API credentials",
        hint: "Used only for quota queries.",
        missingHint: "Add usage credentials to enable automatic quota reads.",
        extra: [
          {
            id: "accessKeyId",
            kind: "secret" as const,
            scope: "usage" as const,
            label: "AK",
            required: true,
          },
          {
            id: "seatId",
            kind: "text" as const,
            scope: "usage" as const,
            label: "Seat ID",
            pattern: "^[a-z0-9-]+$",
          },
          {
            id: "region",
            kind: "select" as const,
            scope: "usage" as const,
            label: "Region",
            options: [{ value: "cn", label: "China" }],
          },
        ],
      },
      usage: {
        request: { useBaseUrlOrigin: true, path: "/v1/usages", method: "GET" as const },
        parser: { entry: "dist/usage-parser.js", export: "parseUsage" },
      },
    }
    expect(() => validateSubscriptionProvider(valid)).not.toThrow()

    // Non-usage scope on extra credentials is rejected.
    expect(() =>
      validateSubscriptionProvider({
        ...valid,
        credentials: {
          extra: [
            {
              id: "bad",
              kind: "secret",
              scope: "inference" as unknown as "usage",
              label: "Bad",
            },
          ],
        },
      })
    ).toThrow(/usage-scoped/)

    // Non-compiled or escaping usage.parser entry paths are rejected.
    for (const badEntry of [
      "../escape.js",
      "/abs/parser.js",
      "src/parser.ts",
      "https://evil.example/p.js",
    ]) {
      expect(() =>
        validateSubscriptionProvider({
          ...valid,
          usage: { request: { path: "/v1/usages" }, parser: { entry: badEntry } },
        })
      ).toThrow()
    }

    // ReDoS-prone credential field patterns are rejected.
    for (const redos of ["^(a+)+$", "(a*)*$", "(a|b+)+", "(a)\\1", "(?=foo)bar"]) {
      expect(() =>
        validateSubscriptionProvider({
          ...valid,
          credentials: {
            extra: [{ id: "org", kind: "text", scope: "usage", label: "Org", pattern: redos }],
          },
        })
      ).toThrow(/pattern/)
    }
  })
})
