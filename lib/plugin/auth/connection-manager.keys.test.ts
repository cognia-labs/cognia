/** Connections that hold several keys (ADR-0287), on the real metadata store. */
import "fake-indexeddb/auto"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { AuthConnectionRow } from "@/lib/db/auth-connections"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  listIntegrationSubscriptions,
} from "@/lib/db/integrations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { AuthenticationProvider } from "./auth-provider-registry"
import type { NewConnectionKey } from "./connection-keys"
import { ConnectionCredentialStore, HostAuthSecrets } from "./connection-credentials"
import {
  AuthConnectionManager,
  ConnectionKeyReachTaken,
  ConnectionLastKey,
  ReconnectIdentityMismatch,
  registerConnectionKeyExchange,
} from "./connection-manager"

const db = createDbTestFixture()
beforeAll(() => db.initialize())
afterEach(() => db.restore())
afterAll(() => db.dispose())

const credentialContext: PersonalCredentialContext = { localAuthorization: LOCAL_PERSON_RUN }
const local = { credentialContext }
const self: NewConnectionKey = { reach: { kind: "self" }, secret: "own-token" }
const acme: NewConnectionKey = { reach: { kind: "owner", owner: "acme" }, secret: "acme-token" }

function setup() {
  const secrets = new Map<string, string>()
  let clock = 1_000
  let registered = true
  const provider: AuthenticationProvider = {
    id: "github-pat",
    label: "GitHub",
    pluginId: null,
    getSessions: async () => [],
    createSession: async () => {
      throw new Error("unused")
    },
    removeSession: async () => {},
  }
  const makeManager = () =>
    new AuthConnectionManager({
      credentials: new ConnectionCredentialStore(
        new HostAuthSecrets("auth-connections", {
          native: false,
          store: {
            load: async (key) => secrets.get(key) ?? null,
            save: async (key, value) => void secrets.set(key, value),
            delete: async (key) => void secrets.delete(key),
            isPersistent: () => true,
          },
        })
      ),
      provider: (id) => (registered && id === provider.id ? provider : undefined),
      providerIdentity: async () => ({
        providerId: provider.id,
        ownerPluginId: null,
        publisher: "cognia",
        contractMajor: 1,
      }),
      now: () => clock,
    })
  const manager = makeManager()
  const person = (id = "42", accountLabel = "octo") => ({
    issuer: "https://github.com",
    clientId: "personal-access-token",
    principal: { id, kind: "user" as const },
    accountLabel,
    scopes: [],
  })
  const row = async (ref: string) => (await getDb().authConnections.get(ref)) as AuthConnectionRow
  const use = async (ref: string, keyId: string) => {
    const key = (await row(ref)).keys!.find((candidate) => candidate.id === keyId)!
    return { id: key.id, revision: key.revision }
  }
  return {
    secrets,
    provider,
    manager,
    makeManager,
    person,
    row,
    use,
    tick: (ms: number) => void (clock += ms),
    register: (value: boolean) => void (registered = value),
    connect: (key: NewConnectionKey, who = person()) => manager.connectKey(provider, who, key),
  }
}

it("puts every token of one person on one connection, without a secret in the database", async () => {
  const f = setup()
  const first = await f.connect(self)
  const second = await f.connect(acme, f.person("42", "octo-renamed"))
  expect(second).toEqual({ ref: first.ref, keyId: expect.any(String), created: false })
  expect(first.created).toBe(true)
  const row = await f.row(first.ref)
  expect(row).toMatchObject({
    accountLabel: "octo-renamed",
    status: "connected",
    revision: 1,
    credentialRevision: 2,
    authMethod: "api-key",
  })
  expect(row.keys).toHaveLength(2)
  expect(JSON.stringify(row)).not.toMatch(/own-token|acme-token/)
  await expect(
    f.manager.getCredentials(first.ref, { ...local, target: { owner: "Acme", access: "write" } })
  ).resolves.toMatchObject({ accessToken: "acme-token", key: { id: second.keyId, revision: 1 } })
  await expect(
    f.manager.getCredentials(first.ref, { ...local, target: { owner: "globex", access: "write" } })
  ).rejects.toMatchObject({ reason: "no-key-for-owner" })
})

it("refuses another person's token when renewing, and stores nothing", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  const before = [await f.row(ref), new Map(f.secrets)]
  await expect(
    f.manager.connectKey(
      f.provider,
      f.person("7", "someone"),
      { ...self, secret: "theirs", replaceKeyId: keyId },
      { reconnect: ref }
    )
  ).rejects.toBeInstanceOf(ReconnectIdentityMismatch)
  expect([await f.row(ref), new Map(f.secrets)]).toEqual(before)
})

it("ends one refused key, and ignores a refusal of the token it replaced", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  await f.connect(acme)
  const stale = await f.use(ref, keyId)
  await f.connect({ ...self, secret: "renewed" })
  await f.manager.rejectConnectionKey(ref, stale)
  expect((await f.row(ref)).keys!.map((key) => key.status)).toEqual(["valid", "valid"])

  await f.manager.rejectConnectionKey(ref, await f.use(ref, keyId))
  expect(await f.row(ref)).toMatchObject({ status: "connected", revision: 1 })
  await expect(
    f.manager.getCredentials(ref, { ...local, target: { owner: "octo", access: "read" } })
  ).rejects.toMatchObject({ reason: "key-rejected", keyId })
  await expect(
    f.manager.getCredentials(ref, { ...local, target: { owner: "acme", access: "read" } })
  ).resolves.toMatchObject({ accessToken: "acme-token" })
})

it("pauses without cleaning up when the last key is refused, and goes on once it is renewed", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  const account = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: ref,
    connectionId: ref,
    remoteAccountId: "42",
    label: "octo",
  })
  await createIntegrationSubscription("github-delivery", {
    integrationId: "github",
    accountId: account.id,
    eventTypes: ["issues"],
  })
  await f.manager.rejectConnectionKey(ref, await f.use(ref, keyId))
  expect((await f.row(ref)).status).toBe("needs-reauth")
  await expect(f.manager.getConnection(ref)).rejects.toMatchObject({ reason: "needs-reauth" })
  await expect(f.manager.getCredentials(ref, local)).rejects.toMatchObject({
    reason: "key-rejected",
  })
  expect(await listIntegrationSubscriptions("github-delivery")).toHaveLength(1)
  expect((await getDb().integrationAccounts.get(account.id))?.enabled).toBe(true)
  expect(
    await getDb().integrationAudit.where("kind").equals("access.cleanup.pending").count()
  ).toBe(0)

  await f.connect({ ...self, secret: "renewed" })
  expect(await f.row(ref)).toMatchObject({ status: "connected", revision: 1 })
  await expect(f.manager.getCredentials(ref, local)).resolves.toMatchObject({
    accessToken: "renewed",
  })
})

it("restores a refused key only through a check of that same token", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  await f.manager.rejectConnectionKey(ref, await f.use(ref, keyId))
  const opened = await f.manager.openConnectionKey(ref, keyId, credentialContext)
  expect(opened).toEqual({ id: keyId, revision: 1, secret: "own-token" })
  await expect(f.manager.openConnectionKey(ref, keyId, {})).rejects.toThrow("missing-identity")
  f.tick(50)
  await f.manager.confirmConnectionKey(ref, opened, { accountLabel: "octo2" })
  expect(await f.row(ref)).toMatchObject({
    status: "connected",
    accountLabel: "octo2",
    keys: [{ status: "valid", checkedAt: 1_050 }],
  })
})

it("states an owner, refuses a second key for it, and never removes the last key", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  const added = await f.connect({ ...acme, reach: { kind: "unknown" } })
  await expect(
    f.manager.stateKeyReach(ref, added.keyId, { kind: "owner", owner: "OCTO" })
  ).rejects.toEqual(new ConnectionKeyReachTaken(keyId))
  await f.manager.stateKeyReach(ref, added.keyId, { kind: "owner", owner: "acme" })
  expect((await f.row(ref)).keys![1].reach).toEqual({ kind: "owner", owner: "acme" })

  await f.manager.removeConnectionKey(ref, keyId)
  expect((await f.row(ref)).keys!.map((key) => key.id)).toEqual([added.keyId])
  expect([...f.secrets.values()].join()).not.toContain("own-token")
  await expect(f.manager.removeConnectionKey(ref, added.keyId)).rejects.toBeInstanceOf(
    ConnectionLastKey
  )
})

it("keeps the longest wait across windows", async () => {
  const f = setup()
  const { ref } = await f.connect(self)
  await f.manager.pauseConnection(ref, 9_000)
  await f.makeManager().pauseConnection(ref, 5_000)
  expect((await f.row(ref)).pausedUntil).toBe(9_000)
  await f.connect({ ...self, secret: "renewed" })
  expect((await f.row(ref)).pausedUntil).toBe(9_000)
})

it("comes back from a missing provider in the state its keys had", async () => {
  const f = setup()
  const { ref, keyId } = await f.connect(self)
  f.register(false)
  await f.manager.markProviderUnavailable("github-pat")
  await f.manager.rejectConnectionKey(ref, await f.use(ref, keyId))
  expect((await f.row(ref)).status).toBe("provider-unavailable")
  f.register(true)
  await f.manager.restoreProvider("github-pat")
  expect((await f.row(ref)).status).toBe("needs-reauth")
  await f.connect(self)
  await f.manager.markProviderUnavailable("github-pat")
  await f.manager.restoreProvider("github-pat")
  expect((await f.row(ref)).status).toBe("connected")
})

it("deletes every token on disconnect, so the same person can connect again", async () => {
  const f = setup()
  const { ref } = await f.connect(self)
  await f.connect(acme)
  await f.manager.disconnect(ref, { revoke: true, ...local })
  expect((await f.row(ref)).status).toBe("tombstoned")
  expect([...f.secrets.values()].join()).not.toMatch(/token/)
  const again = await f.connect(self)
  expect(again.created).toBe(true)
  expect(again.ref).not.toBe(ref)
})

describe("a key that only signs", () => {
  const signing = { reach: { kind: "all" }, secret: "private-key" } as const
  const app = {
    issuer: "https://github.com",
    clientId: "github-app:7",
    principal: { id: "42", kind: "service" as const },
    accountLabel: "acme",
    scopes: [],
  }
  const connectApp = (f: ReturnType<typeof setup>) =>
    f.manager.connectKey(f.provider, app, signing, { authMethod: "client-credentials" })
  const target = { access: "read" as const, need: { repository: "acme/web" } }

  it("never leaves the Host: a request gets what it was exchanged for", async () => {
    const f = setup()
    const { ref, keyId } = await connectApp(f)
    const exchange = jest.fn(async () => ({
      accessToken: "short-lived",
      expiresAt: "2026-12-30T11:00:00.000Z",
    }))
    const dispose = registerConnectionKeyExchange("github-pat", exchange)
    try {
      expect(() => registerConnectionKeyExchange("github-pat", exchange)).toThrow("already")
      // It belongs to nobody, so no person has to be there.
      await expect(f.manager.getCredentials(ref, { target })).resolves.toEqual({
        accessToken: "short-lived",
        expiresAt: "2026-12-30T11:00:00.000Z",
        scopes: [],
        key: { id: keyId, revision: 1 },
      })
      expect(exchange).toHaveBeenCalledWith(
        expect.objectContaining({ id: ref, principalKind: "service" }),
        { id: keyId, revision: 1, secret: "private-key" },
        target
      )
    } finally {
      dispose()
    }
    // Without the exchange there is no credential, and the key is not one.
    await expect(f.manager.getCredentials(ref, { target })).rejects.toThrow("provider-unavailable")
  })

  it("stays with a person's own word where a person is behind it", async () => {
    const f = setup()
    const { ref, keyId } = await connectApp(f)
    await expect(f.manager.openConnectionKey(ref, keyId)).resolves.toMatchObject({
      secret: "private-key",
    })
    const own = await f.connect(self)
    await expect(f.manager.openConnectionKey(own.ref, own.keyId)).rejects.toMatchObject({
      name: "PersonalCredentialRefusedError",
    })
  })

  it("remembers what the service calls it, also after a new key", async () => {
    const f = setup()
    const { ref } = await connectApp(f)
    const actor = { login: "helper[bot]", id: "77", resolvedAt: 5 }
    await f.manager.describeConnection(ref, { actor })
    await f.manager.describeConnection(ref, { accountLabel: "acme-inc" })
    expect(await f.row(ref)).toMatchObject({ actor, accountLabel: "acme-inc", revision: 1 })
    await connectApp(f)
    expect(await f.row(ref)).toMatchObject({ actor })
    await f.manager.disconnect(ref)
    await f.manager.describeConnection(ref, { accountLabel: "late" })
    expect((await f.row(ref)).accountLabel).toBe("acme")
  })
})
