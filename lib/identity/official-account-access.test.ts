import { officialDeployment } from "./official-deployment"
import {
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
