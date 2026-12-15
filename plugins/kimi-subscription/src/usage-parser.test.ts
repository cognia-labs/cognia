import { parseUsage } from "./usage-parser"

describe("kimi usage-parser", () => {
  it("extracts rolling 5h/weekly windows from limits[] alongside the top-level plan aggregate", () => {
    const output = parseUsage({
      status: 200,
      now: Date.parse("2026-10-18T12:00:00Z"),
      locale: "en",
      providerId: "cognia-kimi-subscription:kimi-code",
      body: JSON.stringify({
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", remaining: "65", resetTime: "2026-10-18T17:00:00Z" },
          },
          {
            window: { duration: 7, timeUnit: "TIME_UNIT_DAY" },
            detail: { limit: "1000", used: "200", resetTime: 1792929600 },
          },
        ],
        usage: { limit: "2000", used: "500", resetTime: "2026-11-01T00:00:00Z" },
      }),
    })

    expect(output?.meters).toEqual([
      expect.objectContaining({
        id: "session",
        labelKey: "subscription.limits.meter.session",
        usedPct: 35,
        resetAt: Date.parse("2026-10-18T17:00:00Z"),
      }),
      expect.objectContaining({
        id: "weekly",
        labelKey: "subscription.limits.meter.weekly",
        usedPct: 20,
        resetAt: 1792929600 * 1000,
      }),
      expect.objectContaining({
        id: "plan",
        labelKey: "subscription.limits.meter.plan",
        usedPct: 25,
        resetAt: Date.parse("2026-11-01T00:00:00Z"),
      }),
    ])
  })

  it("extracts usages.limit_5h and usages.limit_7d when limits[] is absent", () => {
    const output = parseUsage({
      status: 200,
      now: 0,
      locale: "zh-CN",
      providerId: "cognia-kimi-subscription:kimi-code",
      body: JSON.stringify({
        usages: {
          limit_5h: { limit: 100, used: 40, resetTime: "2026-10-18T15:00:00Z" },
          limit_7d: { limit: 500, remaining: 250, resetTime: "2026-10-25T00:00:00Z" },
        },
      }),
    })
    expect(output?.meters.map((m) => [m.id, m.usedPct])).toEqual([
      ["session", 40],
      ["weekly", 50],
    ])
  })

  it("returns null on non-2xx or invalid JSON", () => {
    expect(
      parseUsage({ status: 401, body: "{}", now: 0, locale: "en", providerId: "a:b" })
    ).toBeNull()
    expect(
      parseUsage({ status: 200, body: "not-json", now: 0, locale: "en", providerId: "a:b" })
    ).toBeNull()
  })
})
