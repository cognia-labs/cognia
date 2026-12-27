import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  getIntegrationIngressEndpoint,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { syncGithubRepoWebhook } from "./github-repo-webhook"
import { rotateGithubWebhookSecret } from "./github-webhook"
import { IngressRouteSyncError, syncIntegrationIngressRoutes } from "./ingress-client"
import { changeIngressWebhook } from "./ingress-webhook"
import { getRegisteredIntegration } from "./registry"

jest.mock("./ingress-client", () => ({
  ...jest.requireActual("./ingress-client"),
  getIntegrationIngressPublicUrl: jest.fn(
    async (routeId: string) => `http://127.0.0.1:4455/integration/${routeId}`
  ),
  syncIntegrationIngressRoutes: jest.fn(async () => 1),
}))
jest.mock("./github-repo-webhook", () => ({
  ...jest.requireActual("./github-repo-webhook"),
  syncGithubRepoWebhook: jest.fn(async () => ({ status: "updated", hookId: 1, events: [] })),
}))
jest.mock("./github-webhook", () => ({ rotateGithubWebhookSecret: jest.fn(async () => undefined) }))
jest.mock("./registry", () => ({
  ...jest.requireActual("./registry"),
  getRegisteredIntegration: jest.fn(),
}))
const mockSecrets = new Map<string, string>()
jest.mock("@/lib/credentials/keyring-store", () => ({
  ...jest.requireActual("@/lib/credentials/keyring-store"),
  createKeyringStore: () => ({
    save: async (handle: string, secret: string) => void mockSecrets.set(handle, secret),
    load: async (handle: string) => mockSecrets.get(handle) ?? null,
    delete: async (handle: string) => void mockSecrets.delete(handle),
  }),
}))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  mockSecrets.clear()
  mockSecrets.set("old", "old-secret")
  jest.mocked(syncIntegrationIngressRoutes).mockResolvedValue(1)
  jest
    .mocked(getRegisteredIntegration)
    .mockReturnValue({ definition: { id: "github", actions: [] } } as never)
})
afterAll(fixture.dispose)

async function seed(
  name: string,
  over: { providerId?: string; publicBaseUrl?: string; dedicated?: boolean } = {}
): Promise<string> {
  const account = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: over.providerId ?? "github-pat",
    authSessionId: name,
    remoteAccountId: name,
    label: name,
    dedicatedAppConfirmed: over.dedicated,
  })
  await updateIntegrationAccount("github-delivery", account.id, {
    ingressEndpoint: {
      id: "endpoint",
      accountId: account.id,
      routeId: "route",
      secretHandle: "old",
      publicBaseUrl: over.publicBaseUrl,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    },
  })
  return account.id
}

const subscribe = (accountId: string, resourceId?: string, eventTypes = ["issues.closed"]) =>
  createIntegrationSubscription("github-delivery", {
    integrationId: "github",
    accountId,
    eventTypes,
    resourceId,
  })

const change = (accountId: string, input: { secret?: string; publicBaseUrl?: string }) =>
  changeIngressWebhook({ pluginId: "github-delivery", accountId, ...input })

it("reuses the endpoint for another subscription and changes it only here, for all who share it", async () => {
  const first = await seed("one")
  const second = await seed("two")
  await createIntegrationSubscription("github-delivery", {
    integrationId: "github",
    accountId: first,
    eventTypes: ["issues.closed"],
    ingressSecretHandle: "another",
  })
  expect(await getIntegrationIngressEndpoint("github-delivery", first)).toMatchObject({
    routeId: "route",
    secretHandle: "old",
  })

  await expect(change(first, { secret: "new-secret" })).resolves.toEqual({
    remote: "manual",
    failedRepositories: [],
  })
  const endpoints = await Promise.all(
    [first, second].map((id) => getIntegrationIngressEndpoint("github-delivery", id))
  )
  const handle = endpoints[0]!.secretHandle
  expect(handle).not.toBe("old")
  expect(endpoints[1]!.secretHandle).toBe(handle)
  expect([...mockSecrets]).toEqual([[handle, "new-secret"]])
  expect(syncIntegrationIngressRoutes).toHaveBeenCalled()
})

it("keeps the working secret when the listener refuses the new one", async () => {
  const account = await seed("one")
  jest
    .mocked(syncIntegrationIngressRoutes)
    .mockRejectedValueOnce(new IngressRouteSyncError(new Map([["route", new Error("down")]])))
  await expect(change(account, { secret: "new-secret" })).rejects.toThrow("down")
  expect(await getIntegrationIngressEndpoint("github-delivery", account)).toMatchObject({
    secretHandle: "old",
  })
  expect([...mockSecrets]).toEqual([["old", "old-secret"]])

  // Some other account's route is not a reason to undo this one.
  jest
    .mocked(syncIntegrationIngressRoutes)
    .mockRejectedValueOnce(new IngressRouteSyncError(new Map([["other", new Error("down")]])))
  await change(account, { secret: "new-secret" })
  expect([...mockSecrets.values()]).toEqual(["new-secret"])
})

it("updates every repository webhook of a token account and names the ones that failed", async () => {
  const account = await seed("one", { publicBaseUrl: "https://hooks.example.com" })
  await subscribe(account, "acme/app")
  await subscribe(account, "acme/app", ["push.received"])
  await subscribe(account, "acme/site")
  await getDb().integrationAccounts.update(account, {
    repoWebhooks: [
      { repository: "acme/app", hookId: 1, events: [] },
      { repository: "acme/left", hookId: 2, events: [] },
    ],
  })
  jest.mocked(syncGithubRepoWebhook).mockImplementation(async ({ repoFullName }) => {
    if (repoFullName === "acme/site") throw new Error("forbidden")
    return { status: "updated", hookId: 1, events: [] }
  })
  await expect(change(account, { secret: "new-secret" })).resolves.toEqual({
    remote: "updated",
    url: "https://hooks.example.com/integration/route",
    failedRepositories: ["acme/site"],
  })
  const [first] = jest.mocked(syncGithubRepoWebhook).mock.calls[0]!
  expect(first.account.ingressEndpoint?.secretHandle).not.toBe("old")
  expect(
    jest
      .mocked(syncGithubRepoWebhook)
      .mock.calls.map(([{ repoFullName }]) => repoFullName)
      .sort()
  ).toEqual(["acme/app", "acme/left", "acme/site"])
})

it("points an App's own webhook at a new public address with the secret it already has", async () => {
  const account = await seed("one", { providerId: "github-app", dedicated: true })
  await expect(
    change(account, { publicBaseUrl: "https://hooks.example.com" })
  ).resolves.toMatchObject({ remote: "updated" })
  expect(rotateGithubWebhookSecret).toHaveBeenCalledWith(
    expect.objectContaining({ id: account }),
    "https://hooks.example.com/integration/route",
    "old-secret"
  )
})

it("goes back to the previous address when GitHub refuses the change, but not while it is open", async () => {
  const account = await seed("one", {
    providerId: "github-app",
    dedicated: true,
    publicBaseUrl: "https://old.example.com",
  })
  const publicBaseUrl = async () =>
    (await getIntegrationIngressEndpoint("github-delivery", account))?.publicBaseUrl
  jest.mocked(rotateGithubWebhookSecret).mockRejectedValueOnce(new Error("refused"))
  await expect(change(account, { publicBaseUrl: "https://new.example.com" })).rejects.toThrow(
    "refused"
  )
  expect(await publicBaseUrl()).toBe("https://old.example.com")

  jest.mocked(rotateGithubWebhookSecret).mockImplementationOnce(async ({ id }, webhookUrl) => {
    await getDb().integrationAccounts.update(id, {
      webhookChange: { secretHandle: "next", webhookUrl, retiredHandles: [] },
    })
    throw new Error("the answer was lost")
  })
  await expect(change(account, { publicBaseUrl: "https://new.example.com" })).rejects.toThrow(
    "the answer was lost"
  )
  expect(await publicBaseUrl()).toBe("https://new.example.com")
})

it("refuses an account that has no endpoint", async () => {
  const account = await seed("one")
  await getDb().integrationAccounts.update(account, { ingressEndpoint: undefined })
  await expect(change(account, { secret: "x" })).rejects.toThrow("no webhook endpoint")
})
