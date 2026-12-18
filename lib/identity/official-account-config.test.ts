import { officialDeployment } from "./official-deployment"
import {
  AccountServiceUnreachable,
  accountConfigUrl,
  callAccountService,
  fetchOfficialAccountConfig,
  passkeyRecoveryAvailability,
  positiveWholeDays,
  resetOfficialAccountConfigCache,
} from "./official-account-config"

const deployment = officialDeployment({})!

beforeEach(() => {
  resetOfficialAccountConfigCache()
})

describe("official-account-config", () => {
  it("enables recovery only when the issuer advertises it", async () => {
    expect(
      await fetchOfficialAccountConfig(deployment, {
        fetchImpl: async () => Response.json({ providers: [], passkeyRecovery: true }),
      })
    ).toMatchObject({ passkeyRecovery: true })
  })

  it("leaves a missing deletion window unknown", async () => {
    expect(
      await fetchOfficialAccountConfig(deployment, {
        fetchImpl: async () => Response.json({ providers: ["github"] }),
      })
    ).toEqual({ providers: ["github"] })
  })

  it("resolves /api/account/config on the issuer origin", () => {
    expect(accountConfigUrl("https://id.cognia.cn/api/auth")).toBe(
      "https://id.cognia.cn/api/account/config"
    )
  })

  it("parses known providers, preserves server order, and caches per issuer", async () => {
    const fetchImpl = jest.fn(async () =>
      Response.json({
        providers: ["github", "feishu", "unknown-future-idp", "github"],
        coolingOffDays: 14,
      })
    ) as unknown as typeof fetch

    const first = await fetchOfficialAccountConfig(deployment, { fetchImpl })
    expect(first).toEqual({
      providers: ["github", "feishu"],
      coolingOffDays: 14,
    })

    const second = await fetchOfficialAccountConfig(deployment, { fetchImpl })
    expect(second).toEqual(first)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    await fetchOfficialAccountConfig(deployment, { fetchImpl, forceRefresh: true })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("refreshes an expired deployment policy within the same app run", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1)
    try {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(Response.json({ providers: ["feishu"], coolingOffDays: 7 }))
        .mockResolvedValueOnce(Response.json({ providers: ["github"], coolingOffDays: 14 }))
      await fetchOfficialAccountConfig(deployment, { fetchImpl })
      now.mockReturnValue(1 + 5 * 60_000)
      await expect(fetchOfficialAccountConfig(deployment, { fetchImpl })).resolves.toEqual({
        providers: ["github"],
        coolingOffDays: 14,
      })
    } finally {
      now.mockRestore()
    }
  })

  it("returns null on HTTP error, malformed JSON, or network failure", async () => {
    expect(
      await fetchOfficialAccountConfig(deployment, {
        fetchImpl: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
      })
    ).toBeNull()

    expect(
      await fetchOfficialAccountConfig(deployment, {
        fetchImpl: (async () => Response.json({ coolingOffDays: 7 })) as unknown as typeof fetch,
      })
    ).toBeNull()

    expect(
      await fetchOfficialAccountConfig(deployment, {
        fetchImpl: (async () => {
          throw new Error("offline")
        }) as unknown as typeof fetch,
      })
    ).toBeNull()
  })

  it("returns null when the config request runs past its deadline", async () => {
    const fetchImpl = jest.fn(() => new Promise<Response>(() => undefined))
    await expect(
      fetchOfficialAccountConfig(deployment, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 5,
      })
    ).resolves.toBeNull()
  })

  it("keeps only a whole, positive cooling-off window", async () => {
    for (const coolingOffDays of [7.5, 0, -1, "7", null]) {
      resetOfficialAccountConfigCache()
      await expect(
        fetchOfficialAccountConfig(deployment, {
          fetchImpl: async () => Response.json({ providers: [], coolingOffDays }),
        })
      ).resolves.toEqual({ providers: [] })
    }
    expect(positiveWholeDays(30)).toBe(30)
    expect(positiveWholeDays(2 ** 53)).toBeUndefined()
  })

  it("promises passkey recovery only for an explicit true", async () => {
    for (const passkeyRecovery of [false, "true", 1, undefined]) {
      resetOfficialAccountConfigCache()
      const config = await fetchOfficialAccountConfig(deployment, {
        fetchImpl: async () => Response.json({ providers: [], passkeyRecovery }),
      })
      expect(config).toEqual({ providers: [] })
      expect(passkeyRecoveryAvailability(config)).toBe("not-offered")
    }
    expect(passkeyRecoveryAvailability({ providers: [], passkeyRecovery: true })).toBe("available")
    expect(passkeyRecoveryAvailability(null)).toBe("unknown")
  })
})

describe("callAccountService", () => {
  const url = "https://id.test/api/account/access"

  it("passes the request with its own signal and reads the JSON answer", async () => {
    const fetchImpl = jest.fn(async () => Response.json({ ok: 1 }, { status: 201 }))
    await expect(
      callAccountService(url, { method: "DELETE", body: "{}" }, { fetchImpl })
    ).resolves.toEqual({ status: 201, ok: true, body: { ok: 1 } })
    expect(fetchImpl).toHaveBeenCalledWith(url, {
      method: "DELETE",
      body: "{}",
      signal: expect.any(AbortSignal),
    })
  })

  it("reads a missing or non-JSON body as null", async () => {
    await expect(
      callAccountService(
        url,
        {},
        { fetchImpl: async () => new Response("<html>", { status: 502 }) }
      )
    ).resolves.toEqual({ status: 502, ok: false, body: null })
    await expect(
      callAccountService(url, {}, { fetchImpl: async () => new Response(null, { status: 204 }) })
    ).resolves.toEqual({ status: 204, ok: true, body: null })
  })

  it("names a transport failure as unreachable network", async () => {
    const rejection = callAccountService(
      url,
      {},
      {
        fetchImpl: async () => {
          throw new TypeError("Failed to fetch")
        },
      }
    )
    await expect(rejection).rejects.toBeInstanceOf(AccountServiceUnreachable)
    await expect(rejection).rejects.toMatchObject({ reason: "network" })
  })

  it("times out a request whose headers or body never arrive, even if fetch ignores the signal", async () => {
    await expect(
      callAccountService(
        url,
        {},
        { fetchImpl: () => new Promise<Response>(() => undefined), timeoutMs: 5 }
      )
    ).rejects.toMatchObject({ name: "AccountServiceUnreachable", reason: "timeout" })

    const endless = new ReadableStream<Uint8Array>({ start: () => undefined })
    await expect(
      callAccountService(
        url,
        {},
        { fetchImpl: async () => new Response(endless, { status: 200 }), timeoutMs: 5 }
      )
    ).rejects.toMatchObject({ reason: "timeout" })
  })

  it("rethrows the caller's own abort instead of calling it unreachable", async () => {
    const controller = new AbortController()
    const pending = callAccountService(
      url,
      {},
      { fetchImpl: () => new Promise<Response>(() => undefined), signal: controller.signal }
    )
    const reason = new DOMException("stopped", "AbortError")
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)

    const fetchImpl = jest.fn()
    await expect(
      callAccountService(url, {}, { fetchImpl, signal: controller.signal })
    ).rejects.toBe(reason)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
