import { mimoBalanceAdapter } from "./mimo"

const Q = {
  providerKey: "mimo",
  accountId: "acc-mimo",
  baseUrl: "https://api.xiaomimimo.com/v1",
  token: "sk-test-mimo",
}

describe("mimoBalanceAdapter", () => {
  it("matches mimo, xiaomi-mimo, xiaomi-mimo-anthropic, and api.xiaomimimo.com while excluding regional token-plan hosts", () => {
    expect(mimoBalanceAdapter.matches({ providerKey: "mimo" })).toBe(true)
    expect(mimoBalanceAdapter.matches({ providerKey: "xiaomi-mimo" })).toBe(true)
    expect(mimoBalanceAdapter.matches({ providerKey: "xiaomi-mimo-anthropic" })).toBe(true)
    expect(mimoBalanceAdapter.matches({ baseUrl: "https://api.xiaomimimo.com/anthropic" })).toBe(
      true
    )
    expect(mimoBalanceAdapter.matches({ baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" })).toBe(
      false
    )
    expect(
      mimoBalanceAdapter.matches({ baseUrl: "https://token-plan-ams.xiaomimimo.com/v1" })
    ).toBe(false)
    expect(
      mimoBalanceAdapter.matches({ baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" })
    ).toBe(false)
    // Even if providerKey matches, a token-plan baseUrl must stay excluded.
    expect(
      mimoBalanceAdapter.matches({
        providerKey: "mimo",
        baseUrl: "https://token-plan-cn.xiaomimimo.com/anthropic",
      })
    ).toBe(false)
  })

  it("builds an origin-anchored /v1/platform/balance request", () => {
    expect(mimoBalanceAdapter.request(Q)).toEqual({
      url: "https://api.xiaomimimo.com/v1/platform/balance",
      headers: { Authorization: "Bearer sk-test-mimo", Accept: "application/json" },
    })
  })

  it("computes remaining and total without double-counting frozen_balance and accepts zero balance", () => {
    const snap = mimoBalanceAdapter.parse(
      200,
      JSON.stringify({
        balance_infos: [
          {
            currency: "CNY",
            cash_balance: "10.00",
            gift_balance: "2.50",
            frozen_balance: "1.00",
            credit_available: "0",
            total_available: "11.50",
          },
        ],
      }),
      Q
    )
    expect(snap.error).toBeUndefined()
    // The snapshot is stored per provider login under the balance contract's key.
    expect(snap.accountId).toBe("acc-mimo")
    expect(snap.remaining).toBe(11.5)
    expect(snap.total).toBe(12.5)
    expect(snap.currency).toBe("CNY")

    // When total_available is omitted, falls back to cash + gift + credit - frozen, and total = remaining + frozen.
    const fallbackSnap = mimoBalanceAdapter.parse(
      200,
      JSON.stringify({
        balance_infos: [
          {
            currency: "USD",
            cash_balance: "8.00",
            gift_balance: "2.00",
            frozen_balance: "1.50",
          },
        ],
      }),
      Q
    )
    expect(fallbackSnap.error).toBeUndefined()
    expect(fallbackSnap.remaining).toBe(8.5)
    expect(fallbackSnap.total).toBe(10)

    const zeroSnap = mimoBalanceAdapter.parse(
      200,
      JSON.stringify({
        balance_infos: [{ currency: "CNY", total_available: "0.00", cash_balance: "0" }],
      }),
      Q
    )
    expect(zeroSnap.error).toBeUndefined()
    expect(zeroSnap.remaining).toBe(0)
  })

  it("surfaces HTTP, empty list, and missing balance fields as errors", () => {
    expect(mimoBalanceAdapter.parse(401, "{}", Q).error).toBe("HTTP 401")
    expect(mimoBalanceAdapter.parse(200, JSON.stringify({ balance_infos: [] }), Q).error).toBe(
      "no balance_infos"
    )
    expect(
      mimoBalanceAdapter.parse(200, JSON.stringify({ balance_infos: [{ currency: "CNY" }] }), Q)
        .error
    ).toBe("missing balance fields")
  })
})
