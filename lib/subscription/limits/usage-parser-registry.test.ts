import {
  __resetSubscriptionUsageParsersForTesting,
  getSubscriptionUsageParser,
  registerSubscriptionUsageParsersForPlugin,
  runUsageParser,
  unregisterSubscriptionUsageParsersByPlugin,
} from "./usage-parser-registry"

describe("usage-parser-registry", () => {
  beforeEach(() => {
    __resetSubscriptionUsageParsersForTesting()
  })

  it("loads deduplicated parser modules resolved under installRoot across family variants and cleans up on unregister (F11)", async () => {
    const installRoot = "/plugins/acme-sub"
    const parseUsage = jest.fn(() => ({
      meters: [{ id: "session", labelKey: "meters.short", used: 30, total: 100 }],
      notice: "Plus Plan",
    }))
    const importer = jest.fn(async (entry: string) => {
      if (!entry.startsWith(`${installRoot}/`)) {
        throw new Error(`Entry ${entry} is outside the declared root ${installRoot}`)
      }
      return { parseUsage }
    })

    const result = await registerSubscriptionUsageParsersForPlugin(
      {
        id: "acme-sub",
        subscriptionProviders: [
          {
            id: "acme",
            name: "Acme",
            models: ["m1"],
            usage: {
              request: { path: "/usage" },
              parser: { entry: "dist/usage-parser.js", export: "parseUsage" },
            },
            variants: [
              { id: "cn", name: "CN", protocol: "openai", baseUrl: "https://cn.acme.example/v1" },
              {
                id: "intl",
                name: "Intl",
                protocol: "anthropic",
                baseUrl: "https://intl.acme.example",
              },
            ],
          },
        ],
      },
      importer,
      installRoot
    )

    expect(result).toEqual({ registered: 2, errors: [] })
    expect(importer).toHaveBeenCalledTimes(1)
    expect(importer).toHaveBeenCalledWith("/plugins/acme-sub/dist/usage-parser.js")
    expect(getSubscriptionUsageParser("acme-sub:cn")).toBe(parseUsage)
    expect(getSubscriptionUsageParser("acme-sub:intl")).toBe(parseUsage)

    expect(unregisterSubscriptionUsageParsersByPlugin("acme-sub")).toBe(2)
    expect(getSubscriptionUsageParser("acme-sub:cn")).toBeUndefined()
  })

  it("rejects traversal parser paths before calling importer (F11)", async () => {
    const importer = jest.fn(async () => ({ parseUsage: jest.fn() }))
    const result = await registerSubscriptionUsageParsersForPlugin(
      {
        id: "acme-sub",
        subscriptionProviders: [
          {
            id: "evil",
            name: "Evil",
            protocol: "openai",
            models: ["m1"],
            baseUrl: "https://evil.example/v1",
            usage: {
              request: { path: "/usage" },
              parser: { entry: "../outside.js", export: "parseUsage" },
            },
          },
        ],
      },
      importer,
      "/plugins/acme-sub"
    )
    expect(result.registered).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].message).toMatch(/traversal/i)
    expect(importer).not.toHaveBeenCalled()
  })

  it("sanitizes parsed meters, derives host status, prefixes plugin labelKeys, and bounds count", () => {
    const parser = () => ({
      meters: [
        {
          id: "session",
          labelKey: "meters.short",
          label: "5h\nWindow",
          used: 95,
          total: 100,
          resetAt: 1_700_000_000_000,
        },
        {
          id: "weekly",
          labelKey: "subscription.limits.meter.weekly",
          usedPct: 120,
        },
        {
          id: "INVALID ID",
          usedPct: 50,
        },
        {
          id: "wallet",
          kind: "balance" as const,
          label: "Extra Wallet",
          remaining: 12.5,
          currency: "USD",
        },
      ],
      notice: "Active\r\nTier",
    })

    const limits = runUsageParser(
      parser,
      { status: 200, body: "{}", now: 1_000, locale: "en", providerId: "acme-sub:cn" },
      {
        provider: "acme-sub:cn",
        providerAccountId: "acc-1",
        accountLabel: "Work",
        pluginId: "acme-sub",
      }
    )

    expect(limits).toEqual({
      provider: "acme-sub:cn",
      accountId: "acc-1",
      accountLabel: "Work",
      fetchedAt: 1_000,
      notice: "Active Tier",
      meters: [
        expect.objectContaining({
          id: "session",
          labelKey: "plugin.acme-sub.meters.short",
          label: "5h Window",
          usedPct: 95,
          status: "warn",
        }),
        expect.objectContaining({
          id: "weekly",
          labelKey: "subscription.limits.meter.weekly",
          usedPct: 120,
          status: "exceeded",
        }),
        expect.objectContaining({
          id: "wallet",
          kind: "balance",
          label: "Extra Wallet",
          remaining: 12.5,
          currency: "USD",
          status: "ok",
        }),
      ],
    })
  })

  it("returns null safely when parser throws and surfaces sanitized error messages", () => {
    expect(
      runUsageParser(
        () => {
          throw new Error("boom")
        },
        { status: 200, body: "", now: 1, locale: "en", providerId: "a:b" },
        { provider: "a:b", providerAccountId: "acc" }
      )
    ).toBeNull()

    expect(
      runUsageParser(
        () => ({ meters: [], error: "Plan expired\r\nrenew" }),
        { status: 403, body: "", now: 1, locale: "en", providerId: "a:b" },
        { provider: "a:b", providerAccountId: "acc" }
      )
    ).toMatchObject({ error: "Plan expired renew", meters: [] })
  })
})
