/** @jest-environment node */
import { getAuthConnection } from "@/lib/db/auth-connections"
import { listIntegrationAccounts, updateIntegrationAccount } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { GITHUB_DOT_COM, parseGithubHost } from "@/lib/github/host"
import { GithubPausedError } from "@/lib/github/rate-limit"
import { __resetAuthRegistryForTesting } from "@/lib/plugin/auth/auth-provider-registry"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { GithubAccessUnavailable, readGithubAccess, setGithubAccess } from "./github-access"
import {
  authenticatedGithubAppRequest,
  connectGithubApp,
  githubAppIdentity,
  githubAppKey,
  listGithubAppConnections,
  recheckGithubAppKey,
  renewGithubAppKey,
} from "./github-app"
import {
  appKey,
  connectScriptedApp,
  installGithubHost,
  installGithubPlugin,
  scriptedGithubApp,
  uninstallGithubPlugin,
} from "./github-test-support"

const PERMISSIONS = { contents: "write", issues: "write" }
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithubApp>
let now: number
const deps = () => ({ fetch: github.fetch, now: () => now })

beforeEach(async () => {
  await restoreDb()
  __resetAuthRegistryForTesting()
  now = Date.now()
  github = scriptedGithubApp({
    42: { owner: "acme", permissions: PERMISSIONS },
    43: { owner: "beta", permissions: PERMISSIONS },
  })
  host = installGithubHost(deps())
  installGithubPlugin()
})
afterEach(() => host.dispose())

const input = {
  pluginId: "github-delivery",
  integrationId: "github",
  appId: 7,
  installationId: "42",
  privateKey: appKey("app", "pkcs1"),
  host: GITHUB_DOT_COM,
}
const row = async (id: string) => (await getDb().integrationAccounts.get(id))!
const connection = async (ref: string) => (await getAuthConnection(ref))!
const audits = async () =>
  (await getDb().integrationAudit.toArray())
    .map(({ kind }) => kind)
    .filter((kind) => kind.startsWith("github.token."))
    .sort()

describe("connecting an installation", () => {
  it("keeps the key on a connection of its own and lets the plugin read", async () => {
    const { account, outcome } = await connectGithubApp(
      { ...input, dedicatedAppConfirmed: true },
      deps()
    )
    expect(outcome).toBe("connected")
    // Asked once, with an endpoint GitHub publishes.
    expect(github.appRequests.map(({ url }) => new URL(url).pathname)).toEqual([
      "/app/installations/42",
    ])
    expect(account).toMatchObject({
      providerId: "github-app",
      remoteAccountId: "42",
      label: "acme",
      authSessionId: account.connectionId,
      health: "healthy",
      dedicatedAppConfirmed: true,
      status: {
        requiredPermissions: ["contents:write", "issues:write", "metadata:read"],
        grantedPermissions: ["contents:write", "issues:write", "metadata:read"],
      },
    })
    expect(await connection(account.connectionId!)).toMatchObject({
      issuer: "https://github.com",
      clientId: "github-app:7",
      principalId: "42",
      // Never a "bot": that would let a standing grant write without a person.
      principalKind: "service",
      authMethod: "client-credentials",
      accountLabel: "acme",
      keys: [{ status: "valid", format: "app-key", reach: { kind: "all" } }],
    })
    expect(await readGithubAccess(account)).toBe("read")
    expect(host.everySecret()).toContain("BEGIN PRIVATE KEY")
    expect(await audits()).toEqual(["github.token.added"])
  })

  it.each([
    ["is no key", { privateKey: "KEY" }, undefined, "malformed"],
    ["is refused", {}, { status: 401 }, "refused"],
    [
      "is for an App that is not installed there",
      { installationId: "99" },
      undefined,
      "not-installed",
    ],
    ["cannot be checked", {}, { offline: true }, "offline"],
  ])("leaves nothing behind when the key %s", async (_name, patch, answer, problem) => {
    if (answer) github.asApp = () => answer
    await expect(connectGithubApp({ ...input, ...patch }, deps())).rejects.toMatchObject({
      problem,
    })
    expect(host.everySecret()).toBe("")
    expect(await listGithubAppConnections()).toEqual([])
    expect(await listIntegrationAccounts("github-delivery")).toEqual([])
  })

  it("asks nothing while the integration does not run", async () => {
    uninstallGithubPlugin()
    await expect(connectGithubApp(input, deps())).rejects.toBeInstanceOf(GithubAccessUnavailable)
    expect(github.appRequests).toEqual([])
  })

  it("takes the connection back when the account cannot be stored", async () => {
    const add = jest
      .spyOn(getDb().integrationAccounts, "add")
      .mockRejectedValue(new Error("the disk is full"))
    await expect(connectGithubApp(input, deps())).rejects.toThrow("the disk is full")
    add.mockRestore()
    expect(await listGithubAppConnections()).toEqual([])
    expect(host.everySecret()).not.toContain("PRIVATE KEY")
  })

  it("renews the key of one that is here, and keeps what a person allowed", async () => {
    const first = await connectScriptedApp(github, {}, () => now)
    await setGithubAccess(first, "full")
    const { account, outcome } = await connectGithubApp(
      { ...input, privateKey: appKey("newer"), dedicatedAppConfirmed: true },
      deps()
    )
    expect(outcome).toBe("keyReplaced")
    expect(account).toMatchObject({ id: first.id, dedicatedAppConfirmed: true })
    expect(await readGithubAccess(account)).toBe("full")
    expect((await connection(account.connectionId!)).keys).toHaveLength(1)
  })

  it("says what the owner has not allowed, and that an installation is suspended", async () => {
    github.installations[42].permissions = { contents: "read", issues: "write" }
    const { account } = await connectGithubApp(input, deps())
    expect(account).toMatchObject({
      health: "degraded",
      status: { code: "permissions_missing", message: "Missing permissions: contents:write" },
    })
    github.installations[43].suspended = true
    const other = await connectGithubApp({ ...input, installationId: "43" }, deps())
    expect(other.account).toMatchObject({ health: "degraded", installation: "suspended" })
  })
})

describe("the installations of one App", () => {
  it("share its key: a new one serves all, a refused one is refused for all", async () => {
    const acme = await connectScriptedApp(github, {}, () => now)
    const beta = await connectScriptedApp(github, { installationId: "43" })
    const foreign = await connectScriptedApp(github, { appId: 8, installationId: "43" })
    github.asApp = () => ({ status: 401 })
    await authenticatedGithubAppRequest(acme.connectionId!, "/app/hook/config", {}, deps())
    for (const account of [acme, beta]) {
      expect((await connection(account.connectionId!)).status).toBe("needs-reauth")
      expect((await row(account.id)).health).toBe("revoked")
    }
    // Another App happens to have the same installation number and key here.
    expect((await connection(foreign.connectionId!)).status).toBe("connected")

    github.asApp = () => undefined
    await renewGithubAppKey(beta.connectionId!, appKey("newer", "pkcs1"), deps())
    for (const account of [acme, beta]) {
      expect((await connection(account.connectionId!)).status).toBe("connected")
      expect((await row(account.id)).health).toBe("healthy")
    }
  })

  it("does not refuse a key an installation got since", async () => {
    const acme = await connectScriptedApp(github, {}, () => now)
    const beta = await connectScriptedApp(github, { installationId: "43" })
    const manager = getConnectionManager()
    const { keys } = await connection(acme.connectionId!)
    const old = await manager.openConnectionKey(acme.connectionId as never, keys![0].id)
    await renewGithubAppKey(acme.connectionId!, appKey("newer"), deps())
    const { refuseGithubAppKey } = await import("./github-app")
    await refuseGithubAppKey(acme.connectionId!, old)
    for (const account of [acme, beta])
      expect((await connection(account.connectionId!)).status).toBe("connected")
  })

  it("do not come back with a new key once a person removed one", async () => {
    const acme = await connectScriptedApp(github, {}, () => now)
    const beta = await connectScriptedApp(github, { installationId: "43" })
    const manager = getConnectionManager()
    const connectKey = manager.connectKey.bind(manager)
    const spy = jest.spyOn(manager, "connectKey").mockImplementation(async (...given) => {
      // The removal comes in after the installations were listed.
      if (given[1].principal.id === "43") {
        await manager.disconnect(beta.connectionId as never)
        await getDb().integrationAccounts.delete(beta.id)
      }
      return connectKey(...given)
    })
    await renewGithubAppKey(acme.connectionId!, appKey("newer"), deps())
    spy.mockRestore()
    expect((await listGithubAppConnections()).map(({ id }) => id)).toEqual([acme.connectionId])
  })

  it("are told apart from another App's, on any server", async () => {
    const enterprise = parseGithubHost("https://ghe.example.com")!
    const keyOf = async (patch: Parameters<typeof connectScriptedApp>[1]) =>
      githubAppKey((await connectScriptedApp(github, patch)).connectionId!)
    const first = await keyOf({})
    expect(first).toBe("github.com/7")
    expect(await keyOf({ installationId: "43" })).toBe(first)
    expect(await keyOf({ appId: 8 })).toBe("github.com/8")
    expect(await keyOf({ host: enterprise })).toBe("ghe.example.com/7")
    expect(await githubAppKey("gone")).toBeUndefined()
  })
})

describe("a new key for a connected App", () => {
  it("is not stored before GitHub confirmed it", async () => {
    const account = await connectScriptedApp(github, {}, () => now)
    const before = host.everySecret()
    github.asApp = () => ({ status: 401 })
    await expect(
      renewGithubAppKey(account.connectionId!, appKey("other"), deps())
    ).rejects.toMatchObject({ problem: "refused" })
    expect(host.everySecret()).toBe(before)
    // The key in use was not the one GitHub refused.
    expect((await connection(account.connectionId!)).status).toBe("connected")
  })

  it("keeps the time GitHub asked to wait for", async () => {
    const { connectionId } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ status: 429, headers: { "retry-after": "120" } })
    await expect(renewGithubAppKey(connectionId!, appKey("other"), deps())).rejects.toMatchObject({
      problem: "paused",
    })
    expect((await connection(connectionId!)).pausedUntil).toBe(now + 120_000)
  })
})

describe("checking an installation", () => {
  const check = async (id: string) => {
    const { connectionId } = await row(id)
    const { keys } = await connection(connectionId!)
    return recheckGithubAppKey(connectionId!, keys![0].id, deps())
  }

  it("follows what GitHub says about it", async () => {
    const { id } = await connectScriptedApp(github, {}, () => now)
    github.installations[42] = { owner: "acme-inc", permissions: { issues: "write" } }
    await expect(check(id)).resolves.toBe("valid")
    expect(await row(id)).toMatchObject({
      health: "degraded",
      status: {
        code: "permissions_missing",
        grantedPermissions: ["issues:write", "metadata:read"],
      },
    })
    expect((await connection((await row(id)).connectionId!)).accountLabel).toBe("acme-inc")

    github.installations[42].suspended = true
    await check(id)
    expect((await row(id)).installation).toBe("suspended")
    github.installations[42] = { owner: "acme-inc", permissions: PERMISSIONS }
    await check(id)
    expect(await row(id)).toMatchObject({ health: "healthy" })
    expect((await row(id)).installation).toBeUndefined()

    delete github.installations[42]
    // The key is fine; only the installation is gone.
    await expect(check(id)).resolves.toBe("valid")
    expect(await row(id)).toMatchObject({ installation: "revoked", health: "revoked" })
  })

  it("takes a refused key back once GitHub accepts it, and says so", async () => {
    const { id } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ status: 401 })
    await expect(check(id)).resolves.toBe("refused")
    expect((await row(id)).health).toBe("revoked")
    github.asApp = () => undefined
    await expect(check(id)).resolves.toBe("valid")
    expect((await row(id)).health).toBe("healthy")
    expect(await audits()).toEqual([
      "github.token.added",
      "github.token.refused",
      "github.token.restored",
    ])
  })

  it("waits when GitHub asked for it, and does not ask before", async () => {
    const { id } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ status: 429, headers: { "retry-after": "60" } })
    await expect(check(id)).rejects.toMatchObject({ problem: "paused", until: now + 60_000 })
    const asked = github.appRequests.length
    await expect(check(id)).rejects.toMatchObject({ problem: "paused", until: now + 60_000 })
    expect(github.appRequests).toHaveLength(asked)
  })
})

describe("requests as the App itself", () => {
  it("reach only the App's own endpoints", async () => {
    const { connectionId } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ body: [{ id: 100 }] })
    await expect(
      authenticatedGithubAppRequest(connectionId!, "/app/hook/deliveries", {}, deps())
    ).resolves.toMatchObject({ status: 200, data: [{ id: 100 }] })
    for (const path of ["/user", "/apps/other", "https://evil.example/app/x"])
      await expect(authenticatedGithubAppRequest(connectionId!, path, {}, deps())).rejects.toThrow(
        "limited to /app"
      )
    await expect(authenticatedGithubAppRequest("gone", "/app", {}, deps())).rejects.toThrow(
      "no longer connected"
    )
  })

  it("wait when GitHub asked for it, and say so to everything else", async () => {
    const { connectionId } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ status: 429, headers: { "retry-after": "120" } })
    const ask = () => authenticatedGithubAppRequest(connectionId!, "/app/hook/config", {}, deps())
    await expect(ask()).resolves.toMatchObject({ status: 429 })
    expect((await connection(connectionId!)).pausedUntil).toBe(now + 120_000)
    const asked = github.appRequests.length
    await expect(ask()).rejects.toBeInstanceOf(GithubPausedError)
    await expect(githubAppIdentity(connectionId!, deps())).rejects.toBeInstanceOf(GithubPausedError)
    expect(github.appRequests).toHaveLength(asked)
    expect(github.requests).toEqual([])
  })

  it("do not blame the key for this computer's clock", async () => {
    const { connectionId } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({
      status: 401,
      body: { message: "'Issued at' claim ('iat') must be an Integer representing the past" },
    })
    await authenticatedGithubAppRequest(connectionId!, "/app/hook/config", {}, deps())
    expect((await connection(connectionId!)).status).toBe("connected")
  })

  it("are not sent with a key GitHub refused", async () => {
    const { connectionId } = await connectScriptedApp(github, {}, () => now)
    github.asApp = () => ({ status: 401 })
    await authenticatedGithubAppRequest(connectionId!, "/app/hook/deliveries", {}, deps())
    const asked = github.appRequests.length
    await expect(
      authenticatedGithubAppRequest(connectionId!, "/app/hook/deliveries", {}, deps())
    ).rejects.toMatchObject({ reason: "key-rejected" })
    expect(github.appRequests).toHaveLength(asked)
  })
})

describe("who the App posts as", () => {
  let slug: string
  let ref: string
  beforeEach(async () => {
    slug = "cognia-bot"
    ref = (await connectScriptedApp(github, {}, () => now)).connectionId!
    github.asApp = ({ url }) => (url.endsWith("/app") ? { body: { slug } } : undefined)
    github.answer = ({ url }) => ({
      body: { id: decodeURIComponent(url).endsWith("/users/cognia-bot[bot]") ? 77 : 78 },
    })
  })

  it("is asked once, kept with the connection, and asked again each day", async () => {
    await expect(githubAppIdentity(ref, deps())).resolves.toEqual({
      login: "cognia-bot[bot]",
      id: 77,
    })
    // A public profile takes no permission of the installation.
    expect(github.issued.at(-1)).toMatchObject({ permissions: { metadata: "read" } })
    expect((await connection(ref)).actor).toEqual({
      login: "cognia-bot[bot]",
      id: "77",
      resolvedAt: now,
    })
    const asked = github.appRequests.length + github.requests.length
    await githubAppIdentity(ref, deps())
    expect(github.appRequests.length + github.requests.length).toBe(asked)

    now += 24 * 60 * 60_000
    slug = "renamed"
    await expect(githubAppIdentity(ref, deps())).resolves.toEqual({ login: "renamed[bot]", id: 78 })
    // An outage must not make a Bot answer its own comments.
    now += 24 * 60 * 60_000
    github.asApp = () => ({ status: 503 })
    await expect(githubAppIdentity(ref, deps())).resolves.toEqual({ login: "renamed[bot]", id: 78 })
    // A new key is no new App.
    github.asApp = () => undefined
    await renewGithubAppKey(ref, appKey("newer"), deps())
    expect((await connection(ref)).actor).toMatchObject({ id: "78" })
  })

  it("is not made up", async () => {
    github.asApp = () => ({ body: { slug: "../evil" } })
    await expect(githubAppIdentity(ref, deps())).rejects.toThrow("identity lookup failed")
    github.asApp = ({ url }) => (url.endsWith("/app") ? { body: { slug: "bot" } } : undefined)
    github.answer = () => ({ status: 404 })
    await expect(githubAppIdentity(ref, deps())).rejects.toThrow("status 404")
    expect((await connection(ref)).actor).toBeUndefined()
  })
})

it("does not revive an account whose installation is gone with a new key", async () => {
  const account = await connectScriptedApp(github, {}, () => now)
  await updateIntegrationAccount(account.pluginId, account.id, { health: "revoked" })
  await getDb().integrationAccounts.update(account.id, { installation: "revoked" })
  delete github.installations[42]
  await expect(
    renewGithubAppKey(account.connectionId!, appKey("newer"), deps())
  ).rejects.toMatchObject({ problem: "not-installed" })
  expect(await row(account.id)).toMatchObject({ installation: "revoked", health: "revoked" })
})
