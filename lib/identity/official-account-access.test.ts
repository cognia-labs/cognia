import { officialDeployment } from "./official-deployment"
import {
  AccountAccessError,
  readAccountAccess,
  latestRecoveryNotice,
  endAccountSessions,
  changeRecoveryPasskey,
} from "./official-account-access"

const deployment = officialDeployment({})!
const session = {
  issuer: deployment.issuer,
  clientId: deployment.webClientId,
  accessToken: "h." + Buffer.from(JSON.stringify({ sub: "usr_ada" })).toString("base64url") + ".s",
  resource: deployment.audience,
  scopes: [],
}
const drivers = {
  drivers: { openUrl: jest.fn(), waitForCode: jest.fn() },
  redirectUri: "https://app.test/logto/callback",
  clientKind: "web" as const,
}
const now = new Date().toISOString()
const snapshot = {
  sessions: [
    {
      id: "one",
      current: true,
      userAgent: null,
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now,
    },
  ],
  passkeys: [{ id: "added", name: null, createdAt: now }],
  activity: [{ kind: "passkeyAdded", at: now, id: 2 }],
}

it("keeps login management on the official issuer and scopes every action", async () => {
  const fetchImpl = jest.fn(async () => Response.json(snapshot))
  await expect(readAccountAccess(session, { fetchImpl })).resolves.toEqual(snapshot)
  await endAccountSessions(session, { sessionId: "two" }, { fetchImpl })
  await endAccountSessions(session, { others: true }, { fetchImpl })
  const url = deployment.issuer.replace("/api/auth", "/api/account/access")
  expect(fetchImpl).toHaveBeenNthCalledWith(
    1,
    url,
    expect.objectContaining({
      method: "GET",
      headers: expect.objectContaining({ authorization: "Bearer " + session.accessToken }),
    })
  )
  expect(fetchImpl).toHaveBeenNthCalledWith(
    2,
    url,
    expect.objectContaining({ method: "DELETE", body: JSON.stringify({ sessionId: "two" }) })
  )
  expect(fetchImpl).toHaveBeenNthCalledWith(
    3,
    url,
    expect.objectContaining({ method: "DELETE", body: JSON.stringify({ others: true }) })
  )
})

it("checks enrollment against a new server snapshot and uses fresh sign-in on removal", async () => {
  const login = jest.fn(async () => ({ ...session, idToken: "proof" }))
  const fetchImpl = jest.fn(async () => Response.json(snapshot))
  await changeRecoveryPasskey(deployment, session, drivers, { enroll: true }, { login, fetchImpl })
  expect(login).toHaveBeenCalledWith(
    expect.objectContaining({ freshLogin: true, enrollPasskeyFor: "usr_ada" }),
    drivers.drivers
  )
  await changeRecoveryPasskey(
    deployment,
    session,
    drivers,
    { passkeyId: "added" },
    { login, fetchImpl }
  )
  expect(fetchImpl).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({
      method: "DELETE",
      body: JSON.stringify({ passkeyId: "added", id_token: "proof" }),
    })
  )
})
it("distinguishes absent support, a vanished login and a malformed response", async () => {
  await expect(
    readAccountAccess(session, { fetchImpl: async () => Response.json({}, { status: 404 }) })
  ).rejects.toMatchObject({ code: "unsupported" })
  await expect(
    endAccountSessions(
      session,
      { sessionId: "stale" },
      { fetchImpl: async () => Response.json({}, { status: 404 }) }
    )
  ).rejects.toMatchObject({ code: "stale" })
  await expect(
    readAccountAccess(session, { fetchImpl: async () => Response.json({}) })
  ).rejects.toThrow()
})

it("sends exactly the chosen target, once, and never widens one login to all others", async () => {
  const fetchImpl = jest.fn(async () => Response.json(snapshot))
  await endAccountSessions(
    session,
    { others: true, sessionId: "two" } as unknown as { others: true },
    { fetchImpl }
  )
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(fetchImpl).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ method: "DELETE", body: JSON.stringify({ sessionId: "two" }) })
  )
})

it("names a refused session, an offline read and other failures", async () => {
  for (const status of [401, 403]) {
    await expect(
      readAccountAccess(session, { fetchImpl: async () => Response.json({}, { status }) })
    ).rejects.toMatchObject({ code: "expired" })
  }
  await expect(
    readAccountAccess(session, {
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch")
      },
    })
  ).rejects.toMatchObject({ code: "offline" })
  await expect(
    readAccountAccess(session, {
      fetchImpl: () => new Promise<Response>(() => undefined),
      timeoutMs: 5,
    })
  ).rejects.toMatchObject({ code: "offline" })
  await expect(
    readAccountAccess(session, { fetchImpl: async () => Response.json({}, { status: 503 }) })
  ).rejects.toMatchObject({ code: "failed" })
  const rejection = readAccountAccess(session, { fetchImpl: async () => Response.json({}) })
  await expect(rejection).rejects.toBeInstanceOf(AccountAccessError)
  await expect(rejection).rejects.toMatchObject({ code: "failed" })
})

it("leaves a write without a definite answer unconfirmed and never resends it", async () => {
  const lost = [
    jest.fn(async () => {
      throw new TypeError("Failed to fetch")
    }),
    jest.fn(() => new Promise<Response>(() => undefined)),
    jest.fn(async () => Response.json({}, { status: 502 })),
    jest.fn(async () => Response.json({ sessions: "nope" })),
  ]
  for (const fetchImpl of lost) {
    await expect(
      endAccountSessions(session, { others: true }, { fetchImpl, timeoutMs: 5 })
    ).rejects.toMatchObject({ code: "unconfirmed" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  }
  await expect(
    endAccountSessions(
      session,
      { sessionId: "two" },
      { fetchImpl: async () => Response.json({ error: "invalid_request" }, { status: 400 }) }
    )
  ).rejects.toMatchObject({ code: "failed" })
})

it("refuses removing the last passkey with lastMethod", async () => {
  const login = jest.fn(async () => ({ ...session, idToken: "proof" }))
  await expect(
    changeRecoveryPasskey(
      deployment,
      session,
      drivers,
      { passkeyId: "added" },
      {
        login,
        fetchImpl: async () => Response.json({ error: "passkey_unavailable" }, { status: 409 }),
      }
    )
  ).rejects.toMatchObject({ code: "lastMethod" })
})

it("reads a compact account recovery notification independently of session management", async () => {
  const notice = { kind: "passkeyUsed", id: 3, at: now }
  const fetchImpl = jest.fn(async () => Response.json({ notice }))
  await expect(latestRecoveryNotice(session, { fetchImpl })).resolves.toEqual(notice)
  expect(fetchImpl).toHaveBeenCalledWith(
    expect.stringContaining("/api/account/access?notice=latest"),
    expect.anything()
  )
  await expect(
    latestRecoveryNotice(session, { fetchImpl: async () => new Response(null, { status: 404 }) })
  ).resolves.toBeNull()
})
