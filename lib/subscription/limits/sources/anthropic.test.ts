import { createAnthropicLimitsSource } from "./anthropic"

import type { LimitsSourceContext } from "@cognia/plugin-contract/types/subscription/index"

const probeOnceMock = jest.fn()
jest.mock("@/lib/subscription/anthropic/usage-probe", () => ({
  probeOnce: (...args: unknown[]) => probeOnceMock(...args),
}))

function ctx(over: Partial<LimitsSourceContext> = {}): LimitsSourceContext {
  return {
    provider: "anthropic",
    accountId: "acc-1",
    accountLabel: "Max",
    token: "sk-ant",
    authedGet: async () => "",
    now: 1_000_000,
    ...over,
  }
}

/** An expired bearer, as `fetchOAuthUsage` reports it. */
const authFailure = () => ({
  ok: false as const,
  kind: "auth" as const,
  status: 401,
  message: "401 Unauthorized: {}",
})

/** A throttled endpoint, as `fetchOAuthUsage` reports it. */
const rateLimitFailure = () => ({
  ok: false as const,
  kind: "rate_limited" as const,
  status: 429,
  message: "429 Too Many Requests: slow down",
})

/** A free-endpoint usage body carrying all four windows. */
function usageBody(): string {
  return JSON.stringify({
    five_hour: { utilization: 33, resets_at: "2026-01-01T05:00:00.000Z" },
    seven_day: { utilization: 12, resets_at: "2026-01-08T00:00:00.000Z" },
    seven_day_opus: { utilization: 60, resets_at: "2026-01-08T00:00:00.000Z" },
    seven_day_sonnet: { utilization: 4, resets_at: "2026-01-08T00:00:00.000Z" },
  })
}

describe("anthropicLimitsSource — the free endpoint", () => {
  it("matches only the anthropic provider", () => {
    const s = createAnthropicLimitsSource()
    expect(s.matches({ provider: "anthropic" })).toBe(true)
    expect(s.matches({ provider: "codex" })).toBe(false)
  })

  it("maps all four windows", async () => {
    const s = createAnthropicLimitsSource({})
    const snap = await s.fetch(ctx({ authedGet: async () => usageBody() }))
    expect(snap?.meters.map((m) => m.id)).toEqual([
      "session",
      "weekly",
      "weekly_opus",
      "weekly_sonnet",
    ])
    expect(snap?.meters[0]).toMatchObject({ usedPct: 33, kind: "window" })
    expect(snap?.meters[2].usedPct).toBe(60)
  })

  it("returns null when there is no token", async () => {
    expect(await createAnthropicLimitsSource().fetch(ctx({ token: null }))).toBeNull()
  })
})

describe("anthropicLimitsSource — reactive refresh", () => {
  it("refreshes the token and retries the endpoint once on a 401", async () => {
    const fetchUsage = jest.fn(async (token: string) =>
      token === "fresh"
        ? {
            ok: true as const,
            meters: [
              { id: "session", kind: "window" as const, usedPct: 33, status: "ok" as const },
            ],
          }
        : authFailure()
    )
    const s = createAnthropicLimitsSource({
      fetchUsage,
    })
    const snap = await s.fetch(ctx({ token: "stale", refreshToken: async () => "fresh" }))
    expect(fetchUsage).toHaveBeenCalledTimes(2)
    expect(snap?.meters[0]).toMatchObject({ usedPct: 33 })
  })

  // A throttle is not an expired bearer. Refreshing on a 429 rotates the token
  // pair for nothing and still can't read the quota.
  it("does not refresh on a 429, and surfaces the throttle", async () => {
    const fetchUsage = jest.fn(async () => rateLimitFailure())
    const refreshToken = jest.fn(async () => "fresh")
    const s = createAnthropicLimitsSource({ fetchUsage })
    const snap = await s.fetch(ctx({ token: "stale", refreshToken }))
    expect(refreshToken).not.toHaveBeenCalled()
    expect(fetchUsage).toHaveBeenCalledTimes(1)
    expect(snap?.error).toContain("429")
  })

  it("surfaces the auth error when the refresh yields no new token", async () => {
    const fetchUsage = jest.fn(async () => authFailure())
    const s = createAnthropicLimitsSource({ fetchUsage })
    const snap = await s.fetch(ctx({ token: "stale", refreshToken: async () => null }))
    expect(fetchUsage).toHaveBeenCalledTimes(1)
    expect(snap?.error).toContain("401")
    expect(snap?.meters).toEqual([])
  })

  it("does not retry when refresh returns the same token", async () => {
    const fetchUsage = jest.fn(async () => authFailure())
    const s = createAnthropicLimitsSource({ fetchUsage })
    const snap = await s.fetch(ctx({ token: "same", refreshToken: async () => "same" }))
    expect(fetchUsage).toHaveBeenCalledTimes(1)
    expect(snap?.error).toContain("401")
  })
})

describe("anthropicLimitsSource — failures surface instead of vanishing", () => {
  // The regression this guards: every failure used to collapse into `null`, so
  // the panel rendered blank next to a stale number with nothing in the log.
  it.each([
    ["rate_limited", rateLimitFailure(), "429"],
    [
      "http",
      { ok: false as const, kind: "http" as const, status: 500, message: "500: boom" },
      "500",
    ],
    [
      "network",
      { ok: false as const, kind: "network" as const, message: "request failed: dns" },
      "dns",
    ],
    [
      "parse",
      {
        ok: false as const,
        kind: "parse" as const,
        message: "unrecognized usage response: <html>",
      },
      "unrecognized",
    ],
  ])("reports a %s failure as an error snapshot", async (_kind, failure, needle) => {
    const s = createAnthropicLimitsSource({ fetchUsage: async () => failure })
    const snap = await s.fetch(ctx())
    expect(snap).toMatchObject({ provider: "anthropic", accountId: "acc-1", meters: [] })
    expect(snap?.error).toContain(needle)
  })

  it("normalizes a fetchUsage that throws instead of reporting", async () => {
    const s = createAnthropicLimitsSource({
      fetchUsage: async () => {
        throw new Error("429 Too Many Requests: bucket")
      },
    })
    expect((await s.fetch(ctx()))?.error).toContain("429")
  })
})

describe("anthropicLimitsSource — no windows reported", () => {
  // The user turned on a free query. An empty answer is an empty answer, never
  // a reason to spend quota on an inference request.
  it.each([
    ["an empty object", "{}"],
    ["windows that are all null", '{"five_hour":null,"seven_day":null}'],
  ])("answers %s with no data and sends nothing else", async (_name, body) => {
    const authedGet = jest.fn(async () => body)
    expect(await createAnthropicLimitsSource().fetch(ctx({ authedGet }))).toBeNull()
    expect(authedGet).toHaveBeenCalledTimes(1)
    expect(probeOnceMock).not.toHaveBeenCalled()
  })
})
