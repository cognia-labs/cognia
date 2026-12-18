import {
  AccountDeletionError,
  accountDeletionUrl,
  canRequestDeletion,
  cancelAccountDeletion,
  checkDeletionWindow,
  confirmAccountDeletion,
  readAccountDeletion,
  requestAccountDeletion,
} from "./official-account-deletion"
import { officialDeployment } from "./official-deployment"

import type { LogtoClientConfig, LogtoDrivers, LogtoSession } from "@/lib/logto/client"

const ISSUER = "https://id.cognia.cn/api/auth"
const URL_ = "https://id.cognia.cn/api/account/deletion"

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
}

function respond(status: number, body: unknown) {
  return jest.fn(async () => new Response(JSON.stringify(body), { status }))
}

const current = { issuer: ISSUER, accessToken: token({ sub: "usr_ada" }) }
const drivers: LogtoDrivers = { openUrl: jest.fn(), waitForCode: jest.fn() }

describe("the deletion endpoint", () => {
  it("lives beside the issuer, on its origin", () => {
    expect(accountDeletionUrl(ISSUER)).toBe(URL_)
    expect(accountDeletionUrl("http://localhost:8787/api/auth")).toBe(
      "http://localhost:8787/api/account/deletion"
    )
  })

  it("reads the state with the bearer token", async () => {
    const fetchImpl = respond(200, {
      status: "pending",
      requestedAt: "2026-10-05T00:00:00.000Z",
      purgeAfter: "2026-10-12T00:00:00.000Z",
    })
    await expect(readAccountDeletion(current, { fetchImpl })).resolves.toEqual({
      status: "pending",
      requestedAt: "2026-10-05T00:00:00.000Z",
      purgeAfter: "2026-10-12T00:00:00.000Z",
    })
    expect(fetchImpl).toHaveBeenCalledWith(URL_, {
      method: "GET",
      headers: { authorization: `Bearer ${current.accessToken}`, accept: "application/json" },
      signal: expect.any(AbortSignal),
    })
  })

  it("reads the confirmation capability only from an explicit declaration", async () => {
    await expect(
      readAccountDeletion(current, {
        fetchImpl: respond(200, {
          status: "none",
          coolingOffDays: 7,
          confirmsCoolingOffDays: true,
        }),
      })
    ).resolves.toEqual({ status: "none", coolingOffDays: 7, confirmsCoolingOffDays: true })
    for (const confirmsCoolingOffDays of [false, "true", 1]) {
      await expect(
        readAccountDeletion(current, {
          fetchImpl: respond(200, { status: "none", coolingOffDays: 7, confirmsCoolingOffDays }),
        })
      ).resolves.toEqual({ status: "none", coolingOffDays: 7 })
    }
    // A fractional window cannot be confirmed exactly, so it is unknown.
    await expect(
      readAccountDeletion(current, {
        fetchImpl: respond(200, { status: "none", coolingOffDays: 7.5 }),
      })
    ).resolves.toEqual({ status: "none" })
  })

  it("cancels with DELETE, preserves coolingOffDays, and rejects malformed statuses", async () => {
    const fetchImpl = respond(200, { status: "cancelled", coolingOffDays: 14 })
    await expect(cancelAccountDeletion(current, { fetchImpl })).resolves.toEqual({
      status: "cancelled",
      coolingOffDays: 14,
    })
    expect(fetchImpl).toHaveBeenCalledWith(URL_, expect.objectContaining({ method: "DELETE" }))

    // A malformed answer to a write leaves its effect unknown; to a read it is a failure.
    await expect(
      cancelAccountDeletion(current, { fetchImpl: respond(200, { status: "weird" }) })
    ).rejects.toMatchObject({ code: "unknown-outcome" })
    await expect(
      readAccountDeletion(current, { fetchImpl: respond(200, { status: "weird" }) })
    ).rejects.toMatchObject({ code: "failed" })

    await expect(
      readAccountDeletion(current, {
        fetchImpl: respond(200, { status: "purging", coolingOffDays: 7 }),
      })
    ).resolves.toEqual({ status: "purging", coolingOffDays: 7 })

    await expect(
      cancelAccountDeletion(current, {
        fetchImpl: respond(409, {
          error: "deletion_in_progress",
          error_description: "already purging",
        }),
      })
    ).rejects.toMatchObject({ code: "in-progress", message: "already purging" })
  })

  it("tells a read without an answer (offline, timeout) from a server error", async () => {
    await expect(
      readAccountDeletion(current, {
        fetchImpl: jest.fn(async () => {
          throw new TypeError("Failed to fetch")
        }),
      })
    ).rejects.toMatchObject({ code: "offline" })
    await expect(
      readAccountDeletion(current, {
        fetchImpl: jest.fn(() => new Promise<Response>(() => undefined)),
        timeoutMs: 5,
      })
    ).rejects.toMatchObject({ code: "offline" })
    await expect(
      readAccountDeletion(current, { fetchImpl: respond(503, { error: "x" }) })
    ).rejects.toMatchObject({ code: "failed" })
  })

  it("passes the caller's abort through unchanged", async () => {
    const controller = new AbortController()
    controller.abort()
    const fetchImpl = jest.fn()
    await expect(
      readAccountDeletion(current, { fetchImpl, signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("calls a write without a definite answer unknown, never failed", async () => {
    const fresh = { ...current, idToken: "proof" }
    const lost = [
      jest.fn(async () => {
        throw new TypeError("Failed to fetch")
      }),
      jest.fn(() => new Promise<Response>(() => undefined)),
      respond(503, { error: "unavailable" }),
      respond(200, { status: "weird" }),
      jest.fn(async () => new Response("not json", { status: 200 })),
    ]
    for (const fetchImpl of lost) {
      await expect(
        requestAccountDeletion(fresh, { fetchImpl, timeoutMs: 5, expectedCoolingOffDays: 7 })
      ).rejects.toMatchObject({ code: "unknown-outcome" })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await expect(
        cancelAccountDeletion(current, { fetchImpl, timeoutMs: 5 })
      ).rejects.toMatchObject({ code: "unknown-outcome" })
    }
  })

  it("names a refused token, a stale sign-in, and anything else", async () => {
    await expect(
      readAccountDeletion(current, {
        fetchImpl: respond(401, { error: "invalid_token", error_description: "expired" }),
      })
    ).rejects.toMatchObject({ code: "unauthorized", message: "expired" })
    await expect(
      readAccountDeletion(current, { fetchImpl: respond(403, { error: "x" }) })
    ).rejects.toMatchObject({ code: "stale-sign-in", message: "HTTP 403" })
    await expect(
      readAccountDeletion(current, {
        fetchImpl: jest.fn(async () => new Response("oops", { status: 503 })),
      })
    ).rejects.toMatchObject({ code: "failed" })
  })

  it("sends the reviewed period and tells the caller when it changed", async () => {
    const fetchImpl = respond(409, { error: "period_changed" })
    await expect(
      requestAccountDeletion(
        { ...current, idToken: "proof" },
        { fetchImpl, expectedCoolingOffDays: 12 }
      )
    ).rejects.toMatchObject({ code: "period-changed" })
    expect(fetchImpl).toHaveBeenCalledWith(
      URL_,
      expect.objectContaining({
        body: JSON.stringify({ id_token: "proof", expectedCoolingOffDays: 12 }),
      })
    )
  })
  it("requests with the fresh ID token and the confirmed days, and refuses without either", async () => {
    const fetchImpl = respond(200, { status: "pending", purgeAfter: "p" })
    await requestAccountDeletion(
      { ...current, idToken: "id.token.sig" },
      { fetchImpl, expectedCoolingOffDays: 7 }
    )
    expect(fetchImpl).toHaveBeenCalledWith(URL_, {
      method: "POST",
      headers: {
        authorization: `Bearer ${current.accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id_token: "id.token.sig", expectedCoolingOffDays: 7 }),
      signal: expect.any(AbortSignal),
    })
    await expect(
      requestAccountDeletion(current, { expectedCoolingOffDays: 7 })
    ).rejects.toBeInstanceOf(AccountDeletionError)

    const unsent = jest.fn()
    for (const expectedCoolingOffDays of [0, 7.5, Number.NaN, undefined as unknown as number]) {
      await expect(
        requestAccountDeletion(
          { ...current, idToken: "id.token.sig" },
          { fetchImpl: unsent, expectedCoolingOffDays }
        )
      ).rejects.toMatchObject({ code: "unknown-period" })
    }
    expect(unsent).not.toHaveBeenCalled()
  })

  it("treats a purging account as in progress on request too", async () => {
    await expect(
      requestAccountDeletion(
        { ...current, idToken: "proof" },
        {
          fetchImpl: respond(409, { error: "deletion_in_progress" }),
          expectedCoolingOffDays: 7,
        }
      )
    ).rejects.toMatchObject({ code: "in-progress" })
  })
})

describe("canRequestDeletion", () => {
  it("offers a new request only on a declaring Worker with a known whole-day window", () => {
    expect(
      canRequestDeletion({ status: "none", coolingOffDays: 7, confirmsCoolingOffDays: true })
    ).toBe(true)
    expect(
      canRequestDeletion({ status: "cancelled", coolingOffDays: 7, confirmsCoolingOffDays: true })
    ).toBe(true)
    // An older Worker ignores the confirmed window.
    expect(canRequestDeletion({ status: "none", coolingOffDays: 7 })).toBe(false)
    expect(canRequestDeletion({ status: "none", confirmsCoolingOffDays: true })).toBe(false)
    expect(
      canRequestDeletion({ status: "none", coolingOffDays: 7.5, confirmsCoolingOffDays: true })
    ).toBe(false)
    expect(
      canRequestDeletion({ status: "pending", coolingOffDays: 7, confirmsCoolingOffDays: true })
    ).toBe(false)
    expect(
      canRequestDeletion({ status: "purging", coolingOffDays: 7, confirmsCoolingOffDays: true })
    ).toBe(false)
  })
})

describe("checkDeletionWindow", () => {
  it("measures the scheduled window between UTC instants", () => {
    const seven = {
      requestedAt: "2026-10-05T09:30:00.000Z",
      purgeAfter: "2026-10-12T09:30:00.000Z",
    }
    expect(checkDeletionWindow(seven, 7)).toEqual({ kind: "matches", actualDays: 7 })
    expect(checkDeletionWindow(seven, 30)).toEqual({ kind: "differs", actualDays: 7 })
    // Offsets are honoured: 7 days in UTC even though the wall clocks differ.
    expect(
      checkDeletionWindow(
        { requestedAt: "2026-03-26T12:00:00+08:00", purgeAfter: "2026-04-02T04:00:00Z" },
        7
      )
    ).toEqual({ kind: "matches", actualDays: 7 })
    // Across a daylight-saving change in some zone, a day is still 24 hours.
    expect(
      checkDeletionWindow(
        { requestedAt: "2026-03-28T12:00:00+01:00", purgeAfter: "2026-04-04T12:00:00+02:00" },
        7
      ).kind
    ).toBe("differs")
    // Second-precision storage still matches.
    expect(
      checkDeletionWindow(
        { requestedAt: "2026-10-05T09:30:00.400Z", purgeAfter: "2026-10-12T09:30:00Z" },
        7
      ).kind
    ).toBe("matches")
  })

  it("refuses to measure local times, missing or reversed timestamps", () => {
    expect(
      checkDeletionWindow(
        { requestedAt: "2026-10-05T09:30:00", purgeAfter: "2026-10-12T09:30:00" },
        7
      )
    ).toEqual({ kind: "unverifiable" })
    expect(checkDeletionWindow({ purgeAfter: "2026-10-12T09:30:00Z" }, 7)).toEqual({
      kind: "unverifiable",
    })
    expect(
      checkDeletionWindow({ requestedAt: "soon", purgeAfter: "2026-10-12T09:30:00Z" }, 7)
    ).toEqual({ kind: "unverifiable" })
    expect(
      checkDeletionWindow(
        { requestedAt: "2026-10-12T09:30:00Z", purgeAfter: "2026-10-05T09:30:00Z" },
        7
      )
    ).toEqual({ kind: "unverifiable" })
  })
})

describe("confirmAccountDeletion", () => {
  const deployment = officialDeployment({})!

  function freshLogin(sub: string) {
    let seen: LogtoClientConfig | undefined
    const login = jest.fn(async (config: LogtoClientConfig) => {
      seen = config
      return {
        issuer: ISSUER,
        clientId: "cognia-app",
        resource: "https://sync.cognia.cn",
        accessToken: token({ sub }),
        idToken: "fresh.id.token",
        scopes: [],
      } satisfies LogtoSession
    })
    return { login, config: () => seen }
  }

  it("signs in afresh as the same person and requests with that sign-in", async () => {
    const { login, config } = freshLogin("usr_ada")
    const fetchImpl = respond(200, { status: "pending", purgeAfter: "p" })
    const state = await confirmAccountDeletion(
      deployment,
      drivers,
      { redirectUri: "cn.cognia.app:/auth/callback", clientKind: "native" },
      current,
      { login, fetchImpl, expectedCoolingOffDays: 7 }
    )
    expect(state).toEqual({ status: "pending", purgeAfter: "p" })
    expect(config()).toMatchObject({ freshLogin: true, clientId: "cognia-app" })
    expect(login).toHaveBeenCalledWith(expect.anything(), drivers)
    expect(fetchImpl).toHaveBeenCalledWith(
      URL_,
      expect.objectContaining({
        body: JSON.stringify({ id_token: "fresh.id.token", expectedCoolingOffDays: 7 }),
      })
    )
  })

  it("does not open a sign-in without a confirmed whole-day window", async () => {
    const { login } = freshLogin("usr_ada")
    const fetchImpl = jest.fn()
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        current,
        { login, fetchImpl, expectedCoolingOffDays: 0 }
      )
    ).rejects.toMatchObject({ code: "unknown-period" })
    expect(login).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("reports a lost POST answer as unknown and does not send it twice", async () => {
    const { login } = freshLogin("usr_ada")
    const fetchImpl = jest.fn(async () => {
      throw new TypeError("Failed to fetch")
    })
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        current,
        { login, fetchImpl, expectedCoolingOffDays: 7 }
      )
    ).rejects.toMatchObject({ code: "unknown-outcome" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("refuses when the fresh sign-in is somebody else, before asking the Worker", async () => {
    const { login } = freshLogin("usr_mallory")
    const fetchImpl = jest.fn()
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        current,
        { login, fetchImpl, expectedCoolingOffDays: 7 }
      )
    ).rejects.toMatchObject({ code: "different-person" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("refuses a profile whose session names nobody", async () => {
    const { login } = freshLogin("usr_ada")
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        { accessToken: "opaque" },
        { login, expectedCoolingOffDays: 7 }
      )
    ).rejects.toMatchObject({ code: "unauthorized" })
    expect(login).not.toHaveBeenCalled()
  })

  it("fences POST when aborted or when assertActive rejects after fresh login", async () => {
    const controller = new AbortController()
    const fetchImpl = jest.fn()
    const login = jest.fn(async () => {
      controller.abort()
      return {
        issuer: ISSUER,
        clientId: "cognia-web",
        resource: "https://sync.cognia.cn",
        accessToken: token({ sub: "usr_ada" }),
        idToken: "fresh.id.token",
        scopes: [],
      } satisfies LogtoSession
    })
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        current,
        { login, fetchImpl, signal: controller.signal, expectedCoolingOffDays: 7 }
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchImpl).not.toHaveBeenCalled()

    const { login: okLogin } = freshLogin("usr_ada")
    await expect(
      confirmAccountDeletion(
        deployment,
        drivers,
        { redirectUri: "x", clientKind: "web" },
        current,
        {
          login: okLogin,
          fetchImpl,
          expectedCoolingOffDays: 7,
          assertActive: () => {
            throw new AccountDeletionError("unauthorized", "signed out")
          },
        }
      )
    ).rejects.toMatchObject({ code: "unauthorized" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
