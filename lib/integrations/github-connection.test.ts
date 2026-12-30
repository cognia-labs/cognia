import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getAuthConnection } from "@/lib/db/auth-connections"
import { reprojectIntegrationAccountsForPlugin } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { parseGithubHost } from "@/lib/github/host"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import { readGithubAccess, refreshGithubAccess, setGithubAccess } from "./github-access"
import {
  connectGithubToken,
  githubTokenFormat,
  recheckGithubToken,
  refuseGithubToken,
  removeGithubToken,
  verifyGithubToken,
  type ConnectGithubTokenInput,
} from "./github-connection"
import {
  classic,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  uninstallGithubPlugin,
} from "./github-test-support"

const own = fineGrained("own")
const team = fineGrained("team")
const wide = classic("wide")
const local: PersonalCredentialContext = { localAuthorization: LOCAL_PERSON_RUN }

const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({
    [own]: githubUser(42, "octo"),
    [team]: githubUser(42, "octo"),
    [wide]: githubUser(42, "octo"),
  })
})
afterEach(() => host.dispose())

const connect = (input: ConnectGithubTokenInput) =>
  connectGithubToken(input, { fetch: github.fetch })
const nothingStored = async () => {
  expect(await getDb().authConnections.count()).toBe(0)
  expect(await getDb().integrationAccounts.count()).toBe(0)
  expect(host.everySecret()).not.toMatch(/gh[pousr]_|github_pat_/)
}

describe("connecting a token", () => {
  it("stores the account GitHub names, and lets it read only", async () => {
    github.users[own] = githubUser(42, "octo", {
      "github-authentication-token-expiration": "2027-03-01 08:00:00 +0800",
    })
    const connected = await connect({ token: ` ${own}\n` })
    expect(connected).toMatchObject({ login: "octo", created: true })
    expect(connected.account).toMatchObject({
      pluginId: "github-delivery",
      remoteAccountId: "42",
      label: "octo",
      connectionId: connected.connectionRef,
      authSessionId: connected.connectionRef,
      health: "healthy",
    })
    expect(await getAuthConnection(connected.connectionRef)).toMatchObject({
      issuer: "https://github.com",
      principalId: "42",
      keys: [
        {
          reach: { kind: "self" },
          format: "fine-grained",
          status: "valid",
          expiresAt: "2027-03-01T00:00:00.000Z",
        },
      ],
    })
    expect(await readGithubAccess(connected.account)).toBe("read")
    expect(github.requests).toHaveLength(1)
  })

  it("asks GitHub once when the form is submitted twice", async () => {
    const [first, second] = await Promise.all([connect({ token: own }), connect({ token: own })])
    expect(github.requests).toHaveLength(1)
    expect(second.connectionRef).toBe(first.connectionRef)
    expect(await getDb().integrationAccounts.count()).toBe(1)
    expect((await getAuthConnection(first.connectionRef))?.keys).toHaveLength(1)
  })

  it.each<[string, Parameters<typeof scriptedGithub>[0][string], object]>([
    ["a refusal", { status: 401 }, { problem: "refused" }],
    ["no network", { offline: true }, { problem: "offline" }],
    ["a server fault", { status: 502 }, { problem: "unexpected", detail: { status: 502 } }],
    ["an answer without a person", { body: { login: "octo" } }, { problem: "unexpected" }],
    ["a blocked user", { status: 403 }, { problem: "blocked" }],
    [
      "too many failed logins",
      { status: 403, body: { message: "Maximum number of login attempts exceeded." } },
      { problem: "paused", detail: { until: expect.any(Number) } },
    ],
  ])("stores nothing after %s", async (_name, answer, expected) => {
    github.users[own] = answer
    const failure = await connect({ token: own }).catch((error: unknown) => error)
    expect(failure).toMatchObject(expected)
    expect(String((failure as Error).stack)).not.toContain(own)
    await nothingStored()
  })

  it.each(["", "short", `ghs_${"a".repeat(36)}`, `ghr_${"a".repeat(36)}`, `${wide} x`])(
    "does not send %j, which cannot be a person's token",
    async (token) => {
      await expect(connect({ token })).rejects.toMatchObject({ problem: "malformed" })
      expect(github.requests).toHaveLength(0)
      await nothingStored()
    }
  )

  it("asks GitHub nothing while the plugin does not run", async () => {
    uninstallGithubPlugin()
    await expect(connect({ token: own })).rejects.toThrow("not running")
    expect(github.requests).toEqual([])
    expect(await getDb().authConnections.count()).toBe(0)
  })

  it("lets the account read later when the plugin stops during the check", async () => {
    const answer = github.fetch
    github.fetch = async (...request) => {
      uninstallGithubPlugin()
      return answer(...request)
    }
    const { account } = await connect({ token: own })
    expect(account).toMatchObject({ accessWhenReady: "read", health: "healthy" })
    installGithubPlugin()
    await reprojectIntegrationAccountsForPlugin(account.pluginId)
    await refreshGithubAccess([account])
    expect(await readGithubAccess(account)).toBe("read")
  })

  it("leaves nothing behind when the account cannot be created", async () => {
    const put = jest
      .spyOn(getDb().integrationAccounts, "put")
      .mockRejectedValueOnce(new Error("disk full"))
    jest.spyOn(getDb().integrationAccounts, "add").mockRejectedValueOnce(new Error("disk full"))
    await expect(connect({ token: own })).rejects.toThrow("disk full")
    put.mockRestore()
    jest.restoreAllMocks()
    expect((await getDb().authConnections.toArray()).map((row) => row.status)).toEqual([
      "tombstoned",
    ])
    expect(host.everySecret()).not.toContain(own)
  })

  it("sends an Enterprise token to its own server and keeps the people apart", async () => {
    const ghes = parseGithubHost("https://ghe.example.com")!
    const first = await connect({ token: own })
    const second = await connect({ token: wide, host: ghes })
    expect(github.requests[1].url).toBe("https://ghe.example.com/api/v3/user")
    expect(second.connectionRef).not.toBe(first.connectionRef)
  })
})

describe("several tokens of one person", () => {
  it("joins them in one account under the current login", async () => {
    const first = await connect({ token: own })
    github.users[team] = githubUser(42, "octo-renamed")
    const second = await connect({ token: team, reach: { kind: "owner", owner: "acme" } })
    expect(second).toMatchObject({ connectionRef: first.connectionRef, created: false })
    expect(second.account.id).toBe(first.account.id)
    expect(await getAuthConnection(first.connectionRef)).toMatchObject({
      accountLabel: "octo-renamed",
      keys: [{ reach: { kind: "self" } }, { reach: { kind: "owner", owner: "acme" } }],
    })
  })

  it("knows a classic token reaches everything, whatever was stated", async () => {
    const { connectionRef } = await connect({ token: wide, reach: { kind: "self" } })
    expect((await getAuthConnection(connectionRef))?.keys?.[0].reach).toEqual({ kind: "all" })
    expect(githubTokenFormat("0123456789012345678901234567890123456789")).toBe("classic")
  })

  it("refuses someone else's token for an open account, and says whose it is", async () => {
    const { connectionRef } = await connect({ token: own })
    github.users[wide] = githubUser(7, "stranger")
    await expect(connect({ token: wide, connectionRef })).rejects.toMatchObject({
      problem: "other-person",
      detail: { login: "stranger" },
    })
    expect((await getAuthConnection(connectionRef))?.keys).toHaveLength(1)
    expect(await getDb().authConnections.count()).toBe(1)
    expect(host.everySecret()).not.toContain(wide)
  })

  it("keeps what a person allowed when a token is added", async () => {
    const { account } = await connect({ token: own })
    await setGithubAccess(account, "full")
    await connect({ token: team, reach: { kind: "owner", owner: "acme" } })
    expect(await readGithubAccess(account)).toBe("full")
  })
})

describe("a token GitHub refuses", () => {
  const refuse = async (ref: string) => {
    const key = (await getAuthConnection(ref))!.keys![0]
    await refuseGithubToken(ref, { id: key.id, revision: key.revision })
    return key.id
  }
  const kinds = async () =>
    (await getDb().integrationAudit.toArray())
      .map((row) => row.kind)
      .filter((kind) => kind.startsWith("github.token"))

  it("ends the account's use at once and says so once", async () => {
    const { connectionRef, account } = await connect({ token: own })
    await Promise.all([refuse(connectionRef), refuse(connectionRef)])
    await refuse(connectionRef)
    expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({
      enabled: true,
      health: "revoked",
      status: { code: "token-refused", recoveryAction: "reconnect" },
    })
    expect(new Set(await kinds())).toEqual(new Set(["github.token.added", "github.token.refused"]))
  })

  it("comes back with a new token for the same account", async () => {
    const { connectionRef, account } = await connect({ token: own })
    const replaceKeyId = await refuse(connectionRef)
    const renewed = await connect({ token: team, connectionRef, replaceKeyId })
    expect(renewed.keyId).toBe(replaceKeyId)
    expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({ health: "healthy" })
    expect(await kinds()).toContain("github.token.renewed")
    expect(host.everySecret()).not.toContain(own)
  })

  it("comes back when a check a person asks for succeeds, and not by itself", async () => {
    const { connectionRef, account } = await connect({ token: own })
    const keyId = await refuse(connectionRef)
    await expect(
      recheckGithubToken(connectionRef, keyId, {}, { fetch: github.fetch })
    ).rejects.toThrow("missing-identity")
    expect(github.requests).toHaveLength(1)
    github.users[own] = { status: 401 }
    const recheck = () => recheckGithubToken(connectionRef, keyId, local, { fetch: github.fetch })
    await expect(recheck()).resolves.toBe("refused")
    github.users[own] = { offline: true }
    await expect(recheck()).rejects.toMatchObject({ problem: "offline" })
    expect((await getAuthConnection(connectionRef))?.status).toBe("needs-reauth")
    github.users[own] = githubUser(42, "octo")
    await expect(recheck()).resolves.toBe("valid")
    expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({ health: "healthy" })
  })

  it("does not ask GitHub while the person has to wait", async () => {
    const { connectionRef, keyId } = await connect({ token: own })
    const until = Date.now() + 60_000
    await getConnectionManager().pauseConnection(connectionRef as AuthConnectionRef, until)
    const paused = { problem: "paused", detail: { until } }
    await expect(
      recheckGithubToken(connectionRef, keyId, local, { fetch: github.fetch })
    ).rejects.toMatchObject(paused)
    await expect(connect({ token: team, connectionRef })).rejects.toMatchObject(paused)
    expect(github.requests).toHaveLength(1)
  })

  it("keeps a wait GitHub asks for during a check", async () => {
    const { connectionRef, keyId } = await connect({ token: own })
    github.users[own] = { status: 429, headers: { "retry-after": "120" } }
    await expect(
      recheckGithubToken(connectionRef, keyId, local, { fetch: github.fetch, now: () => 1_000 })
    ).rejects.toMatchObject({ problem: "paused" })
    expect(await getAuthConnection(connectionRef)).toMatchObject({
      status: "connected",
      pausedUntil: 121_000,
    })
  })
})

it("removes one token and leaves the account with the rest", async () => {
  const { connectionRef, keyId } = await connect({ token: own })
  await expect(removeGithubToken(connectionRef, keyId)).rejects.toThrow("only token")
  await connect({ token: team, reach: { kind: "owner", owner: "acme" } })
  await removeGithubToken(connectionRef, keyId)
  expect((await getAuthConnection(connectionRef))?.keys).toMatchObject([
    { reach: { kind: "owner", owner: "acme" } },
  ])
  expect(host.everySecret()).not.toContain(own)
})

it("reads the zone GitHub gives an expiry in", async () => {
  const expiry = async (header: string) => {
    github.users[own] = githubUser(1, "a", { "github-authentication-token-expiration": header })
    return (await verifyGithubToken(own, undefined, { fetch: github.fetch })).expiresAt
  }
  expect(await expiry("2027-03-01 08:00:00 UTC")).toBe("2027-03-01T08:00:00.000Z")
  expect(await expiry("soon")).toBeUndefined()
})
