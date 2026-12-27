import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  claimIntegrationActionJob,
  createIntegrationAccount,
  createIntegrationSubscription,
  enqueueIntegrationActionJob,
  updateIntegrationAccount,
  updateIntegrationActionJob,
} from "@/lib/db/integrations"
import { sweepAccessTeardowns } from "@/lib/external-services/access-teardown"
import { getProvider, removeSession } from "@/lib/plugin/auth/auth-provider-registry"
import { transport } from "@/lib/tauri"
import { deleteIntegrationAccount } from "./ingress-client"

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: { call: jest.fn(async () => null), subscribe: jest.fn(() => jest.fn()) },
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => "tauri",
}))
jest.mock("@/lib/plugin/auth/auth-provider-registry", () => ({
  ...jest.requireActual("@/lib/plugin/auth/auth-provider-registry"),
  getProvider: jest.fn(),
  removeSession: jest.fn(async () => undefined),
}))
const mockDeleteSecret = jest.fn(async (_handle: string) => undefined)
jest.mock("@/lib/credentials/keyring-store", () => ({
  ...jest.requireActual("@/lib/credentials/keyring-store"),
  createKeyringStore: () => ({ delete: (handle: string) => mockDeleteSecret(handle) }),
}))

const PLUGIN = "demo-delivery"
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  jest.mocked(getProvider).mockReturnValue({ pluginId: null } as never)
})
afterAll(fixture.dispose)

async function seed(name: string, routeId = `route-${name}`): Promise<string> {
  const account = await createIntegrationAccount(PLUGIN, {
    integrationId: "demo",
    providerId: "demo-token",
    authSessionId: `session-${name}`,
    remoteAccountId: name,
    label: name,
  })
  await updateIntegrationAccount(PLUGIN, account.id, {
    ingressEndpoint: {
      id: `endpoint-${name}`,
      accountId: account.id,
      routeId,
      secretHandle: `secret-of-${routeId}`,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    },
  })
  await createIntegrationSubscription(PLUGIN, {
    integrationId: "demo",
    accountId: account.id,
    eventTypes: ["changed"],
  })
  await getDb().integrationEvents.put({
    schemaVersion: 1,
    id: `event-${name}`,
    eventId: name,
    pluginId: PLUGIN,
    integrationId: "demo",
    accountId: account.id,
    deliveryId: name,
    eventType: "changed",
    occurredAt: "",
    receivedAt: "",
    payload: {},
  })
  return account.id
}

function job(accountId: string, over: Record<string, unknown> = {}) {
  return enqueueIntegrationActionJob({
    pluginId: PLUGIN,
    integrationId: "demo",
    accountId,
    actionId: "comment",
    input: { body: "hello" },
    status: "queued",
    risk: "write",
    source: "manual",
    attempts: 0,
    maxAttempts: 3,
    ...over,
  } as Parameters<typeof enqueueIntegrationActionJob>[0])
}

const purges = () =>
  jest
    .mocked(transport.call)
    .mock.calls.filter(([name]) => name === "integration_ingress_unregister")
    .map(([, args]) => args)

async function expectGone(accountId: string): Promise<void> {
  const db = getDb()
  expect(await db.integrationAccounts.get(accountId)).toBeUndefined()
  expect(await db.integrationSubscriptions.where("accountId").equals(accountId).count()).toBe(0)
  expect(await db.integrationEvents.where("accountId").equals(accountId).count()).toBe(0)
  expect(await db.integrationAudit.where("kind").equals("access.cleanup.pending").count()).toBe(0)
}

it("removes everything of the account except the writes nobody knows the outcome of", async () => {
  const account = await seed("one")
  const other = await seed("two")
  const done = await job(account)
  await updateIntegrationActionJob(done.id, { status: "succeeded" })
  const waiting = await job(account)
  const known = await job(account, { status: "cancelled", remoteOutcome: "unknown" })
  const running = await job(account)
  const claimed = await claimIntegrationActionJob(running.id, { owner: "me", leaseMs: 60_000 })
  await updateIntegrationActionJob(
    running.id,
    { remoteWriteStartedAt: new Date().toISOString() },
    { claimToken: claimed!.claimToken }
  )

  await expect(deleteIntegrationAccount(PLUGIN, account)).resolves.toBe(true)

  await expectGone(account)
  expect(purges()).toEqual([{ routeId: "route-one", purge: true }])
  expect(mockDeleteSecret).toHaveBeenCalledWith("secret-of-route-one")
  expect(removeSession).toHaveBeenCalledWith("demo-token", "session-one")
  const db = getDb()
  expect(await db.integrationActionJobs.get(done.id)).toBeUndefined()
  expect(await db.integrationActionJobs.get(waiting.id)).toBeUndefined()
  expect(await db.integrationActionJobs.get(known.id)).toMatchObject({ remoteOutcome: "unknown" })
  expect(await db.integrationActionJobs.get(running.id)).toMatchObject({
    status: "cancelled",
    remoteOutcome: "unknown",
    input: { body: "hello" },
  })
  expect(await db.integrationAccounts.get(other)).toMatchObject({ enabled: true })
  expect(await db.integrationEvents.get("event-two")).toBeDefined()
})

it.each([
  [
    "the listener",
    () => jest.mocked(transport.call).mockRejectedValueOnce(new Error("connection lost")),
  ],
  ["the webhook secret", () => mockDeleteSecret.mockRejectedValueOnce(new Error("locked"))],
  [
    "the account's credential",
    () => jest.mocked(removeSession).mockRejectedValueOnce(new Error("locked")),
  ],
  [
    "a provider that registers later",
    () => jest.mocked(getProvider).mockReturnValueOnce(undefined),
  ],
])("switches the account off first and finishes after a restart when %s fails", async (_, fail) => {
  const account = await seed("one")
  fail()
  await expect(deleteIntegrationAccount(PLUGIN, account)).resolves.toBe(false)
  expect(await getDb().integrationAccounts.get(account)).toMatchObject({ enabled: false })
  await expect(updateIntegrationAccount(PLUGIN, account, { enabled: true })).rejects.toThrow(
    "being removed"
  )

  await sweepAccessTeardowns()
  await expectGone(account)
  expect(removeSession).toHaveBeenLastCalledWith("demo-token", "session-one")
})

it("leaves a shared endpoint and a shared credential to the accounts that still use them", async () => {
  const first = await seed("one", "shared")
  const second = await seed("two", "shared")
  await getDb().integrationAccounts.update(second, { authSessionId: "session-one" })

  await expect(deleteIntegrationAccount(PLUGIN, first)).resolves.toBe(true)
  expect(purges()).toEqual([])
  expect(mockDeleteSecret).not.toHaveBeenCalled()
  expect(removeSession).not.toHaveBeenCalled()

  await expect(deleteIntegrationAccount(PLUGIN, second)).resolves.toBe(true)
  expect(purges()).toEqual([{ routeId: "shared", purge: true }])
  expect(mockDeleteSecret).toHaveBeenCalledTimes(1)
  expect(removeSession).toHaveBeenCalledTimes(1)
})

it("touches nothing for another plugin's account", async () => {
  const account = await seed("one")
  await expect(deleteIntegrationAccount("another-plugin", account)).resolves.toBe(true)
  expect(await getDb().integrationAccounts.get(account)).toMatchObject({ enabled: true })
})
