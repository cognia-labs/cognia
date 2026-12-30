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
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { readGithubAccess } from "./github-access"
import {
  __resetGithubAccountUpgradeForTesting,
  onIntegrationPluginReady,
  recheckUnverifiedGithubAccount,
  signInToGithubAccount,
  upgradeGithubAccounts,
} from "./github-account-upgrade"
import { connectGithubToken } from "./github-connection"
import { openGithubCredential } from "./github-request"
import {
  classic,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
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
        save: async () => {},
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
