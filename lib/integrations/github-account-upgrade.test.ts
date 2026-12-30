import { updateBackupDestinationsSettings } from "@/lib/data/destinations/config"
import { getAuthConnection, type AuthConnectionRow } from "@/lib/db/auth-connections"
import { putCapabilityGrant } from "@/lib/db/external-services"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  enqueueIntegrationActionJob,
  getIntegrationActionJob,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { readGithubAccess } from "./github-access"
import {
  __resetGithubAccountUpgradeForTesting,
  onIntegrationPluginReady,
  recheckUnverifiedGithubAccount,
  recheckUnverifiedGithubApp,
  signInToGithubAccount,
  signInToGithubAppAccount,
  unverifiedGithubAppAccount,
  upgradeGithubAccounts,
} from "./github-account-upgrade"
import { authenticatedGithubAppRequest, githubAppIdentity } from "./github-app"
import { connectGithubToken } from "./github-connection"
import { openGithubCredential } from "./github-request"
import {
  appKey,
  classic,
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
  uninstallGithubPlugin,
} from "./github-test-support"

jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))

const own = fineGrained("own")
const team = fineGrained("team")
const wide = classic("wide")
const person = { credentialContext: { localAuthorization: LOCAL_PERSON_RUN } } as const
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
let clock: number
let stored = 0
const deps = () => ({ fetch: github.fetch, now: () => clock })
const upgrade = (options = {}) => upgradeGithubAccounts(options, deps())
const asked = () => github.requests.map(({ token }) => token)
const account = async (id: string) => (await getDb().integrationAccounts.get(id))!
const connections = () => getDb().authConnections.toArray() as Promise<AuthConnectionRow[]>

/** An account as an earlier version stored it: under a typed name, never checked. */
async function earlier(session: string, token: string | null, label = session, hostUrl?: string) {
  if (token)
    host.stored.set(`pat:${session}`, JSON.stringify({ token, accountLabel: label, hostUrl }))
  const { id } = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: session,
    remoteAccountId: label,
    label,
  })
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, (stored += 1))).toISOString()
  await getDb().integrationAccounts.update(id, { createdAt })
  return id
}

beforeEach(async () => {
  await restoreDb()
  __resetGithubAccountUpgradeForTesting()
  clock = Date.parse("2026-12-30T10:00:00.000Z")
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({
    [own]: githubUser(42, "octo"),
    [team]: githubUser(42, "octo"),
    [wide]: githubUser(42, "octo"),
  })
})
afterEach(() => host.dispose())

describe("the automatic check", () => {
  it("makes two accounts of one person one connection, and loses neither token", async () => {
    const first = await earlier("s1", own, "octo")
    const second = await earlier("s2", wide, "Work token")
    await upgrade()
    const [connection, ...others] = await connections()
    expect(others).toEqual([])
    expect(connection).toMatchObject({ principalId: "42", accountLabel: "octo" })
    expect(connection.keys).toMatchObject([
      { reach: { kind: "unknown" }, status: "valid" },
      { reach: { kind: "all" }, status: "valid" },
    ])
    for (const [index, id] of [first, second].entries())
      expect(await account(id)).toMatchObject({
        connectionId: connection.id,
        authSessionId: connection.id,
        remoteAccountId: "42",
        label: "octo",
        health: "healthy",
        connectionKeyId: connection.keys![index].id,
      })
    // Neither token is left behind where nothing would find it any more.
    expect([...host.stored.keys()]).toEqual([])
    expect(asked()).toEqual([own, wide])
  })

  it("lets the account do what it could do, and its work go on", async () => {
    const id = await earlier("s1", own)
    await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: id,
      eventTypes: ["issues.opened"],
    })
    const job = await enqueueIntegrationActionJob({
      pluginId: "github-delivery",
      integrationId: "github",
      accountId: id,
      actionId: "createIssue",
      input: {},
      status: "retry_wait",
      risk: "write",
      source: "manual",
      attempts: 0,
      maxAttempts: 3,
      nextAttemptAt: "2099-01-01T00:00:00.000Z",
    })
    const projection = `integration:${id}:github:api`
    const before = (await getDb().serviceConnections.get(projection))!
    await putCapabilityGrant({
      id: "to-another-plugin",
      connectionId: projection,
      consumerPluginId: "radar",
      providerFingerprint: before.providerFingerprint,
      accountId: id,
      operationPatterns: ["github.getIssue"],
      allowDestructive: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    await upgrade()
    const moved = await account(id)
    expect(await readGithubAccess(moved)).toBe("full")
    expect(moved.accessWhenReady).toBeUndefined()
    const after = (await getDb().serviceConnections.get(projection))!
    expect(after.providerFingerprint).not.toBe(before.providerFingerprint)
    expect(await getDb().capabilityGrants.get("to-another-plugin")).toMatchObject({
      operationPatterns: ["github.getIssue"],
      providerFingerprint: after.providerFingerprint,
      connectionRevision: (await getAuthConnection(moved.connectionId!))!.revision,
    })
    expect(await getDb().integrationSubscriptions.toArray()).toMatchObject([{ accountId: id }])
    const woken = (await getIntegrationActionJob(job.id))!
    expect(Date.parse(woken.nextAttemptAt!)).toBeLessThanOrEqual(Date.now())
  })

  it("prefers the token an account came with", async () => {
    await earlier("s1", own)
    const second = await earlier("s2", team)
    await upgrade()
    const { token } = await openGithubCredential(
      await account(second),
      { access: "read", owner: "acme" },
      person
    )
    expect(token).toBe(team)
  })

  it("never sends a refused token again, not after a restart either", async () => {
    github.users = {}
    const id = await earlier("s1", own)
    await upgrade()
    __resetGithubAccountUpgradeForTesting()
    await upgrade()
    expect(asked()).toEqual([own])
    expect(await account(id)).toMatchObject({
      health: "revoked",
      status: { code: "token-refused", recoveryAction: "reconnect" },
    })
    expect(await connections()).toEqual([])
    // Kept: the person may see that it was only a wrong answer and check again.
    expect(host.stored.has("pat:s1")).toBe(true)
  })

  it("leaves accounts alone that GitHub had refused before the update", async () => {
    const id = await earlier("s1", own)
    await updateIntegrationAccount("github-delivery", id, { health: "revoked" })
    await upgrade()
    expect(asked()).toEqual([])
  })

  it("tries again when GitHub could not be reached, once per round", async () => {
    github.users[own] = { offline: true }
    const first = await earlier("s1", own)
    await earlier("s2", team)
    await upgrade()
    expect(asked()).toHaveLength(1)
    expect(await account(first)).toMatchObject({ health: "unknown" })
    github.users[own] = githubUser(42, "octo")
    await upgrade()
    expect((await account(first)).connectionId).toBeDefined()
  })

  it("stops everything on that deployment when GitHub asks to wait", async () => {
    const limited = { status: 429, headers: { "retry-after": "60" } }
    github.users = { [own]: limited, [team]: limited }
    await earlier("s1", own)
    await earlier("s2", team)
    await upgrade()
    await upgrade()
    // Nor after a restart, or from another window.
    __resetGithubAccountUpgradeForTesting()
    await upgrade()
    expect(asked()).toHaveLength(1)
    github.users = { [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") }
    clock += 61_000
    await upgrade()
    expect(asked()).toHaveLength(3)
    expect(await connections()).toHaveLength(1)
  })

  it("asks about a token once, however many accounts hold it", async () => {
    github.users = { [team]: githubUser(42, "octo") }
    const refused = [await earlier("s1", own), await earlier("s2", own)]
    const valid = [await earlier("s3", team), await earlier("s4", team)]
    await upgrade()
    expect(asked()).toEqual([own, team])
    for (const id of refused) expect(await account(id)).toMatchObject({ health: "revoked" })
    const [connection] = await connections()
    expect(connection.keys).toHaveLength(1)
    for (const id of valid)
      expect(await account(id)).toMatchObject({ connectionId: connection.id, health: "healthy" })
  })

  it("asks once per start when the answer says nothing about the person", async () => {
    github.users[own] = { status: 403, body: { message: "Resource protected by SAML" } }
    const id = await earlier("s1", own)
    await upgrade()
    await upgrade()
    expect(asked()).toEqual([own])
    expect(await account(id)).toMatchObject({
      health: "unknown",
      status: { code: "github-blocked" },
    })
  })

  it("says that an account without its token needs a sign-in, and keeps quiet about a locked store", async () => {
    const gone = await earlier("gone", null)
    await upgrade()
    expect(await account(gone)).toMatchObject({ health: "revoked" })
    host.dispose()
    const { registerGithubIntegrationAuthProviders } = await import("./github-auth")
    const dispose = registerGithubIntegrationAuthProviders({
      store: {
        load: async () => null,
        delete: async () => {},
        isPersistent: () => false,
      },
    })
    const locked = await earlier("locked", null)
    await upgrade()
    dispose()
    expect(await account(locked)).toMatchObject({ health: "unknown" })
  })

  it("asks each token once when two windows start at the same time", async () => {
    await earlier("s1", own)
    await earlier("s2", team)
    await Promise.all([upgrade(), upgrade()])
    expect(asked()).toEqual([own, team])
  })

  it("keeps people and deployments apart", async () => {
    github.users[team] = githubUser(7, "other")
    await earlier("s1", own)
    await earlier("s2", team)
    await earlier("s3", wide, "work", "https://ghe.example.com")
    await upgrade()
    expect((await connections()).map((row) => [row.issuer, row.accountLabel]).sort()).toEqual([
      ["https://ghe.example.com", "octo"],
      ["https://github.com", "octo"],
      ["https://github.com", "other"],
    ])
    expect(github.requests.at(-1)!.url).toBe("https://ghe.example.com/api/v3/user")
  })

  it("moves the backup that was written through the account", async () => {
    await earlier("s1", own)
    await updateBackupDestinationsSettings({
      github: {
        enabled: true,
        repo: "octo/backup",
        credential: { kind: "auth-session", providerId: "github-pat", sessionId: "s1" },
      },
    })
    await upgrade()
    const [connection] = await connections()
    expect((await getSettings()).backupDestinations?.github).toMatchObject({
      repo: "octo/backup",
      credential: { kind: "auth-session", providerId: "github-pat", sessionId: connection.id },
    })
  })

  describe("when a person removes the account while GitHub is asked", () => {
    let id: string
    const remove = async () => {
      await getDb().integrationAccounts.delete(id)
      host.stored.delete("pat:s1")
    }
    /** The removal falls into the moment after the token was stored. */
    const removeOnceStored = () => {
      const manager = getConnectionManager()
      const store = manager.connectKey.bind(manager)
      return jest.spyOn(manager, "connectKey").mockImplementationOnce(async (...key) => {
        const stored = await store(...key)
        await remove()
        return stored
      })
    }

    it("stores nothing", async () => {
      id = await earlier("s1", own)
      const answer = github.fetch
      github.fetch = async (...request) => {
        await remove()
        return answer(...request)
      }
      await upgrade()
      expect(await connections()).toEqual([])
      expect(host.everySecret()).not.toContain(own)
    })

    it("takes back a token it has just stored", async () => {
      id = await earlier("s1", own)
      const store = removeOnceStored()
      await upgrade()
      expect(store).toHaveBeenCalledTimes(1)
      expect((await connections()).map((row) => row.status)).toEqual(["tombstoned"])
      expect(host.everySecret()).not.toContain(own)
    })

    it("leaves the tokens the person has otherwise", async () => {
      await connectGithubToken({ token: team }, { fetch: github.fetch })
      id = await earlier("s1", own)
      removeOnceStored()
      await upgrade()
      const [connection] = await connections()
      expect(connection).toMatchObject({ status: "connected", keys: [{ reach: { kind: "self" } }] })
      expect(host.everySecret()).toContain(team)
      expect(host.everySecret()).not.toContain(own)
    })
  })

  it("repairs an account from before its provider's owner was recorded", async () => {
    const id = await earlier("s1", own)
    await getDb().integrationAccounts.update(id, { providerOwnerPluginId: undefined })
    await upgrade()
    expect(await account(id)).toMatchObject({ providerOwnerPluginId: null })
  })

  it("finishes a move that was interrupted", async () => {
    const id = await earlier("s1", own)
    await updateBackupDestinationsSettings({
      github: {
        enabled: true,
        repo: "octo/backup",
        credential: { kind: "auth-session", providerId: "github-pat", sessionId: "s1" },
      },
    })
    const update = jest
      .spyOn(getDb().integrationAccounts, "put")
      .mockRejectedValueOnce(new Error("disk full"))
    await expect(upgrade()).rejects.toThrow("disk full")
    update.mockRestore()
    expect(host.stored.has("pat:s1")).toBe(true)
    await upgrade()
    const [connection, ...others] = await connections()
    expect(others).toEqual([])
    expect(connection.keys).toHaveLength(1)
    expect(await account(id)).toMatchObject({ connectionId: connection.id })
    // The backup never waits for the account: it would be left behind for good.
    expect((await getSettings()).backupDestinations?.github?.credential).toMatchObject({
      sessionId: connection.id,
    })
  })
})

describe("with the plugin", () => {
  it("waits for it while the app starts, and gives the access once it runs", async () => {
    const id = await earlier("s1", own)
    uninstallGithubPlugin()
    await upgrade({ waitForPlugins: true })
    expect(asked()).toEqual([])
    // It is switched off: the account is checked all the same.
    await upgrade()
    expect(await account(id)).toMatchObject({
      connectionId: expect.any(String),
      accessWhenReady: "full",
    })
    installGithubPlugin()
    const { onIntegrationAccountsReprojected, reprojectIntegrationAccountsForPlugin } =
      await import("@/lib/db/integrations")
    const stop = onIntegrationAccountsReprojected(onIntegrationPluginReady)
    await reprojectIntegrationAccountsForPlugin("github-delivery")
    stop()
    expect(await readGithubAccess(await account(id))).toBe("full")
    expect((await account(id)).accessWhenReady).toBeUndefined()
  })

  it("does not hold a plugin's start up when something goes wrong", async () => {
    const list = jest.spyOn(getDb().integrationAccounts, "where").mockImplementation(() => {
      throw new Error("closed")
    })
    await expect(onIntegrationPluginReady("github-delivery")).resolves.toBeUndefined()
    list.mockRestore()
  })
})

describe("a person", () => {
  it("can have a refused token checked again", async () => {
    github.users = {}
    const id = await earlier("s1", own)
    await upgrade()
    await expect(recheckUnverifiedGithubAccount(id, deps())).resolves.toBe("refused")
    github.users = { [own]: githubUser(42, "octo") }
    await expect(recheckUnverifiedGithubAccount(id, deps())).resolves.toBe("valid")
    expect(await account(id)).toMatchObject({ health: "healthy", label: "octo" })
    await expect(recheckUnverifiedGithubAccount(id, deps())).rejects.toThrow("no longer waiting")
  })

  it("is told to wait instead of adding to a limit", async () => {
    github.users[own] = { status: 429, headers: { "retry-after": "60" } }
    const id = await earlier("s1", own)
    await expect(recheckUnverifiedGithubAccount(id, deps())).rejects.toMatchObject({
      problem: "paused",
    })
    await expect(recheckUnverifiedGithubAccount(id, deps())).rejects.toMatchObject({
      problem: "paused",
    })
    expect(asked()).toHaveLength(1)
  })

  it("signs in to the account with a new token, and the old one is gone", async () => {
    github.users = { [team]: githubUser(42, "Octo") }
    const id = await earlier("s1", own, "octo")
    await upgrade()
    const reach = { kind: "owner", owner: "acme" } as const
    await expect(
      signInToGithubAccount({ integrationAccountId: id, token: ` ${team}\n`, reach }, deps())
    ).resolves.toMatchObject({ login: "Octo" })
    const [connection] = await connections()
    expect(connection.keys).toMatchObject([{ reach, status: "valid" }])
    expect(await account(id)).toMatchObject({ connectionId: connection.id, health: "healthy" })
    expect(await readGithubAccess(await account(id))).toBe("full")
    expect(host.stored.size).toBe(0)
  })

  it("must agree before the account goes on as somebody else", async () => {
    const id = await earlier("s1", null, "Work token")
    const input = { integrationAccountId: id, token: own }
    await expect(signInToGithubAccount(input, deps())).rejects.toMatchObject({
      problem: "other-person",
      detail: { login: "octo" },
    })
    expect(await connections()).toEqual([])
    await expect(
      signInToGithubAccount({ ...input, acceptLogin: "somebody" }, deps())
    ).rejects.toMatchObject({ problem: "other-person" })
    await signInToGithubAccount({ ...input, acceptLogin: "octo" }, deps())
    expect((await connections())[0].keys).toMatchObject([{ reach: { kind: "self" } }])
  })

  it("keeps the old token when the new one is refused", async () => {
    github.users = {}
    const id = await earlier("s1", own, "octo")
    await expect(
      signInToGithubAccount({ integrationAccountId: id, token: team }, deps())
    ).rejects.toMatchObject({ problem: "refused" })
    expect(host.stored.has("pat:s1")).toBe(true)
  })

  it("joins the connection the person made in the meantime", async () => {
    const id = await earlier("s1", own, "octo")
    await connectGithubToken({ token: team, host: GITHUB_DOT_COM }, deps())
    await upgrade()
    const [connection, ...others] = await connections()
    expect(others).toEqual([])
    expect(connection.keys).toHaveLength(2)
    expect((await account(id)).connectionId).toBe(connection.id)
  })
})

describe("an App account of an earlier version", () => {
  let app: ReturnType<typeof scriptedGithubApp>
  const appDeps = () => ({ fetch: app.fetch, now: () => clock })
  beforeEach(() => {
    app = scriptedGithubApp({
      42: { owner: "acme", permissions: { contents: "write", issues: "write" } },
      43: { owner: "beta" },
    })
    host.dispose()
    host = installGithubHost(appDeps() as never)
    installGithubPlugin()
  })

  async function earlierApp(
    session: string,
    { label = "acme", installationId = 42, ...patch }: Record<string, unknown> = {}
  ) {
    host.stored.set(
      `app:${session}`,
      JSON.stringify({
        appId: 7,
        installationId,
        accountLabel: label,
        // The version before took PKCS#8 alone, so that is what it stored.
        privateKey: appKey(),
        ...patch,
      })
    )
    const { id } = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: session,
      remoteAccountId: String(installationId),
      label: String(label),
    })
    return id
  }

  it("moves to its connection without a word to GitHub, and works as before", async () => {
    const identity = { slug: "helper", login: "helper[bot]", id: 77, resolvedAt: clock }
    const id = await earlierApp("s1", { label: "Work", identity })
    await updateBackupDestinationsSettings({
      github: {
        enabled: true,
        repo: "acme/backup",
        credential: { kind: "auth-session", providerId: "github-app", sessionId: "s1" },
      },
    })
    await upgrade()
    expect(app.appRequests).toEqual([])
    const [connection, ...others] = await connections()
    expect(others).toEqual([])
    expect(connection).toMatchObject({
      providerId: "github-app",
      clientId: "github-app:7",
      principalId: "42",
      principalKind: "service",
      keys: [{ status: "valid", format: "app-key" }],
    })
    const moved = await account(id)
    expect(moved).toMatchObject({
      connectionId: connection.id,
      authSessionId: connection.id,
      connectionKeyId: connection.keys![0].id,
      remoteAccountId: "42",
      label: "Work",
      providerOwnerPluginId: null,
    })
    expect(await readGithubAccess(moved)).toBe("full")
    expect((await getSettings()).backupDestinations?.github?.credential).toEqual({
      kind: "auth-session",
      providerId: "github-app",
      sessionId: connection.id,
    })
    // A Bot goes on recognising its own comments.
    await expect(githubAppIdentity(connection.id, appDeps())).resolves.toEqual({
      login: "helper[bot]",
      id: 77,
    })
    expect([...host.stored.keys()]).toEqual([])
    // No person has to be there, and the token reaches one repository.
    const { token } = await openGithubCredential(
      moved,
      { access: "read", owner: "acme", need: { repository: "acme/web", permissions: {} } },
      {}
    )
    expect(app.issued).toMatchObject([{ token, repositories: ["web"] }])
    expect(await account(id)).toMatchObject({ label: "Work", health: "healthy" })
    expect((await connections())[0].accountLabel).toBe("acme")
  })

  it.each([
    ["is gone", { privateKey: undefined }, true],
    ["is none", { privateKey: "KEY" }, false],
  ])("waits for a person when its key %s", async (_name, patch, gone) => {
    const id = await earlierApp("s1", patch)
    if (gone) host.stored.clear()
    await upgrade()
    await upgrade()
    expect(await account(id)).toMatchObject({
      health: "revoked",
      status: { code: "token-refused", recoveryAction: "reconnect" },
    })
    expect(await connections()).toEqual([])
    await expect(recheckUnverifiedGithubApp(id, appDeps())).resolves.toBe("refused")
    expect(app.appRequests).toEqual([])
  })

  it("moves the others when one cannot be, and tries that one again", async () => {
    const [first, second] = [
      await earlierApp("s1"),
      await earlierApp("s2", { label: "beta", installationId: 43 }),
    ]
    const manager = getConnectionManager()
    const store = jest
      .spyOn(manager, "connectKey")
      .mockRejectedValueOnce(new Error("The secret store is locked"))
    await upgrade()
    store.mockRestore()
    expect([await account(first), await account(second)].map((row) => !!row.connectionId)).toEqual([
      false,
      true,
    ])
    expect(await account(first)).not.toMatchObject({ health: "revoked" })
    await upgrade()
    expect((await account(first)).connectionId).toBeDefined()
  })

  it("does not put its key over one that came later", async () => {
    // The connection stays with another plugin's account, say, when this one is gone.
    const { id: gone } = await connectScriptedApp(app, { privateKey: appKey("newer") })
    await getDb().integrationAccounts.delete(gone)
    const id = await earlierApp("s1")
    await upgrade()
    const [connection, ...others] = await connections()
    expect(others).toEqual([])
    const { secret } = await getConnectionManager().openConnectionKey(
      connection.id,
      connection.keys![0].id
    )
    expect(secret.trim()).toBe(appKey("newer").trim())
    expect((await account(id)).connectionId).toBe(connection.id)
  })

  it("does not make a refused key good again by bringing the same one", async () => {
    const { id: gone, connectionId } = await connectScriptedApp(app)
    app.asApp = () => ({ status: 401 })
    await authenticatedGithubAppRequest(connectionId!, "/app/hook/config", {}, appDeps())
    await getDb().integrationAccounts.delete(gone)
    const asked = app.appRequests.length
    const id = await earlierApp("s1")
    await upgrade()
    expect((await account(id)).connectionId).toBe(connectionId)
    expect(await connections()).toMatchObject([
      { status: "needs-reauth", keys: [{ status: "rejected" }] },
    ])
    expect(app.appRequests).toHaveLength(asked)
  })

  it("is not taken for another server's installation of the same number", async () => {
    const [one, two] = ["https://one.example.com", "https://two.example.com"].map((url) =>
      parseGithubHost(url)!
    )
    const find = (at: GithubHost) => unverifiedGithubAppAccount("github-delivery", "42", at)
    const id = await earlierApp("s1", { privateKey: "KEY", hostUrl: one.webBaseUrl })
    expect(await find(one)).toMatchObject({ id })
    expect(await find(two)).toBeUndefined()
    // Where it belongs went with its credential.
    host.stored.clear()
    expect(await find(two)).toBeUndefined()
    expect(await find(GITHUB_DOT_COM)).toMatchObject({ id })
  })

  it("is asked about as soon as a person wants to know", async () => {
    const id = await earlierApp("s1")
    await expect(recheckUnverifiedGithubApp(id, appDeps())).resolves.toBe("valid")
    expect(app.appRequests).toHaveLength(1)
    expect(await account(id)).toMatchObject({
      health: "healthy",
      status: { grantedPermissions: ["contents:write", "issues:write", "metadata:read"] },
    })
  })

  it("goes on with a key a person gives it, for the installation it was", async () => {
    const id = await earlierApp("s1", { label: "Work", privateKey: "KEY" })
    await upgrade()
    expect(await unverifiedGithubAppAccount("github-delivery", "42", GITHUB_DOT_COM)).toMatchObject(
      { id }
    )
    expect(
      await unverifiedGithubAppAccount("github-delivery", "43", GITHUB_DOT_COM)
    ).toBeUndefined()
    const given = { appId: 7, host: GITHUB_DOT_COM, privateKey: appKey("app", "pkcs1") }
    app.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
    await expect(signInToGithubAppAccount(id, given, appDeps())).rejects.toMatchObject({
      problem: "refused",
    })
    expect(await connections()).toEqual([])
    expect(host.stored.has("app:s1")).toBe(true)
    app.asApp = () => undefined
    await expect(signInToGithubAppAccount(id, given, appDeps())).resolves.toMatchObject({
      id,
      label: "acme",
      health: "healthy",
    })
    expect(await readGithubAccess(await account(id))).toBe("full")
    expect(host.stored.size).toBe(0)
    expect(
      await unverifiedGithubAppAccount("github-delivery", "42", GITHUB_DOT_COM)
    ).toBeUndefined()
  })
})
