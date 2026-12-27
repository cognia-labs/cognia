import type { PluginIntegrationDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  createIntegrationAccount,
  getIntegrationAccount,
  listIntegrationSubscriptions,
} from "@/lib/db/integrations"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { githubAppKey } from "./github-auth"
import { GithubRepoWebhookError, syncGithubRepoWebhook } from "./github-repo-webhook"
import { rotateGithubWebhookSecret } from "./github-webhook"
import { getRegisteredIntegration } from "./registry"
import {
  addIntegrationSubscription,
  IngressSecretRequired,
  offeredEventTypes,
  removeSubscription,
  type AddSubscriptionInput,
} from "./subscription-setup"

jest.mock("./ingress-client", () => ({
  ...jest.requireActual("./ingress-client"),
  getIntegrationIngressPublicUrl: jest.fn(
    async (routeId: string) => `http://127.0.0.1:4455/integration/${routeId}`
  ),
  syncIntegrationIngressRoutes: jest.fn(async () => 1),
}))
jest.mock("./github-repo-webhook", () => ({
  ...jest.requireActual("./github-repo-webhook"),
  syncGithubRepoWebhook: jest.fn(),
}))
jest.mock("./github-webhook", () => ({ rotateGithubWebhookSecret: jest.fn() }))
jest.mock("./github-auth", () => ({
  ...jest.requireActual("./github-auth"),
  githubAppKey: jest.fn(),
}))
jest.mock("./registry", () => ({
  ...jest.requireActual("./registry"),
  getRegisteredIntegration: jest.fn(),
}))
const mockSecrets = new Map<string, string>()
jest.mock("@/lib/credentials/keyring-store", () => ({
  ...jest.requireActual("@/lib/credentials/keyring-store"),
  createKeyringStore: jest.fn(() => ({
    save: async (handle: string, secret: string) => void mockSecrets.set(handle, secret),
    load: async (handle: string) => mockSecrets.get(handle) ?? null,
    delete: async (handle: string) => void mockSecrets.delete(handle),
  })),
}))

const PLUGIN = "github-delivery"
const BASE = "https://hooks.example.com"
const eventType = (id: string) => ({
  id,
  label: id,
  resourceKinds: [id.startsWith("installation") ? "installation" : "repository"],
})
const view = {
  label: "Issues",
  threadKeyPointer: "/issue/number",
  titlePointer: "/issue/title",
  bodyPointer: "/issue/body",
}
const GITHUB: PluginIntegrationDef = {
  id: "github",
  label: "GitHub",
  authStrategies: [],
  resourceKinds: ["repository", "installation"],
  ingress: { handler: "verify" },
  eventTypes: ["issues.closed", "push.received", "installation.suspend"].map(eventType),
  inboxProjections: [{ ...view, id: "issue-thread", eventTypes: ["issues.closed"] }],
  actions: [],
} as never
const sync = jest.mocked(syncGithubRepoWebhook)
const rotate = jest.mocked(rotateGithubWebhookSecret)

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  mockSecrets.clear()
  sync.mockReset().mockResolvedValue({ status: "created", hookId: 1, events: ["issues"] })
  rotate.mockReset().mockResolvedValue(undefined as never)
  jest.mocked(githubAppKey).mockReset().mockResolvedValue("github.com/7")
  jest.mocked(getRegisteredIntegration).mockReturnValue({ definition: GITHUB } as never)
})
afterAll(fixture.dispose)

async function account(providerId = "github-pat", name = "octo", dedicated = true) {
  const { id } = await createIntegrationAccount(PLUGIN, {
    integrationId: "github",
    providerId,
    authSessionId: name,
    remoteAccountId: name,
    label: name,
    dedicatedAppConfirmed: providerId === "github-app" ? dedicated : undefined,
  })
  return (await getIntegrationAccount(PLUGIN, id))!
}
type Row = Awaited<ReturnType<typeof account>>

const add = async (row: Row, over: Partial<AddSubscriptionInput> = {}) =>
  addIntegrationSubscription({
    definition: GITHUB,
    account: (await getIntegrationAccount(PLUGIN, row.id))!,
    resourceKind: "repository",
    resourceId: "acme/app",
    eventTypes: ["issues.closed"],
    ingressSecret: "shh",
    publicBaseUrl: BASE,
    ...over,
  })
const subscriptions = (row: Row) => listIntegrationSubscriptions(PLUGIN, row.id)

describe("offeredEventTypes", () => {
  const offered = (providerId: string, scope?: Parameters<typeof offeredEventTypes>[2]) =>
    offeredEventTypes(GITHUB, { providerId }, scope).map(({ id }) => id)

  it("leaves out what the account's webhook, the resource or the view cannot take", () => {
    expect(offered("github-app")).toEqual([
      "issues.closed",
      "push.received",
      "installation.suspend",
    ])
    expect(offered("github-pat")).toEqual(["issues.closed", "push.received"])
    expect(offered("github-app", { resourceKind: "repository" })).toEqual([
      "issues.closed",
      "push.received",
    ])
    expect(offered("github-app", { inboxViewId: "issue-thread" })).toEqual(["issues.closed"])
    expect(offered("github-app", { inboxViewId: "gone" })).toEqual([])
  })
})

describe("adding a subscription with a token", () => {
  it("stores it, then sets up the repository's webhook", async () => {
    const row = await account()
    const { subscriptionId, remote } = await add(row, { inboxProjectionId: "issue-thread" })
    expect(remote).toEqual({ state: "ready", repository: "acme/app" })
    expect(await subscriptions(row)).toEqual([
      expect.objectContaining({
        id: subscriptionId,
        resourceKind: "repository",
        resourceId: "acme/app",
        inboxProjectionId: "issue-thread",
        enabled: true,
      }),
    ])
    const { secretHandle, routeId } = (await getIntegrationAccount(PLUGIN, row.id))!
      .ingressEndpoint!
    expect(mockSecrets).toEqual(new Map([[secretHandle, "shh"]]))
    expect(sync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repoFullName: "acme/app",
        webhookUrl: `${BASE}/integration/${routeId}`,
      })
    )
  })

  it("goes on with the stored one when the remote side failed", async () => {
    const row = await account()
    sync.mockRejectedValue(new GithubRepoWebhookError("forbidden", "no"))
    const first = await add(row)
    expect(first.remote).toEqual({ state: "failed", code: "forbidden", repository: "acme/app" })
    expect(await subscriptions(row)).toHaveLength(1)

    sync.mockResolvedValue({ status: "created", hookId: 1, events: [] })
    const second = await add(row, {
      continueId: first.subscriptionId,
      eventTypes: ["push.received", "issues.closed"],
      publicBaseUrl: undefined,
      ingressSecret: undefined,
    })
    expect(second).toEqual({
      subscriptionId: first.subscriptionId,
      remote: { state: "ready", repository: "acme/app" },
    })
    expect(await subscriptions(row)).toEqual([
      expect.objectContaining({ eventTypes: ["issues.closed", "push.received"] }),
    ])
    expect(mockSecrets.size).toBe(1)
  })

  it("adds none when the same one is sent again after a restart", async () => {
    const row = await account()
    sync.mockRejectedValue(new Error("offline"))
    const first = await add(row)
    expect(first.remote).toEqual({ state: "failed", repository: "acme/app" })
    const again = await add(row, { publicBaseUrl: undefined })
    expect(again.subscriptionId).toBe(first.subscriptionId)
    expect(await subscriptions(row)).toHaveLength(1)
  })

  it("replaces the unfinished one when it was for the wrong repository", async () => {
    const row = await account()
    sync.mockRejectedValueOnce(new GithubRepoWebhookError("forbidden", "no"))
    sync.mockRejectedValueOnce(new GithubRepoWebhookError("forbidden", "no"))
    const { subscriptionId } = await add(row)
    await add(row, { continueId: subscriptionId, resourceId: "acme/other" })
    expect((await subscriptions(row)).map(({ resourceId }) => resourceId)).toEqual(["acme/other"])
  })

  it("says what is missing instead of calling GitHub", async () => {
    const row = await account()
    expect((await add(row, { publicBaseUrl: undefined })).remote).toEqual({
      state: "needsPublicUrl",
    })
    expect(sync).not.toHaveBeenCalled()
    expect((await add(row, { resourceId: undefined })).remote).toEqual({
      state: "needsRepository",
      url: expect.stringContaining(BASE),
    })
  })

  it("stores nothing without the secret the first webhook needs", async () => {
    const row = await account()
    await expect(add(row, { ingressSecret: undefined })).rejects.toThrow(IngressSecretRequired)
    expect(await subscriptions(row)).toEqual([])
  })

  it("leaves no secret behind when the subscription cannot be stored", async () => {
    const row = await account()
    await expect(add(row, { account: { ...row, integrationId: "other" } })).rejects.toThrow()
    expect(mockSecrets.size).toBe(0)
    expect(createKeyringStore).toHaveBeenCalledWith("integration-ingress")
  })
})

describe("adding a subscription with a GitHub App", () => {
  it("sets the App's webhook up once and shares it with the App's other accounts", async () => {
    const row = await account("github-app")
    const other = await account("github-app", "hubot")
    rotate.mockImplementation(async (_account, webhookUrl) => {
      await getDb().integrationAccounts.update(row.id, { githubWebhookUrl: webhookUrl })
      return undefined as never
    })
    expect((await add(row)).remote).toEqual({ state: "ready" })
    expect(rotate).toHaveBeenCalledTimes(1)
    expect((await add(row, { resourceId: "acme/two", publicBaseUrl: undefined })).remote).toEqual({
      state: "ready",
    })
    expect(rotate).toHaveBeenCalledTimes(1)
    expect((await getIntegrationAccount(PLUGIN, other.id))!.ingressEndpoint?.routeId).toBe(
      (await getIntegrationAccount(PLUGIN, row.id))!.ingressEndpoint?.routeId
    )
  })

  it("tells a refusal from an answer that never came", async () => {
    const row = await account("github-app")
    rotate.mockRejectedValue(new Error("refused"))
    expect((await add(row)).remote).toEqual({ state: "failed" })
    await getDb().integrationAccounts.update(row.id, {
      webhookChange: { secretHandle: "new", webhookUrl: BASE, retiredHandles: [] } as never,
    })
    expect((await add(row)).remote).toEqual({ state: "pending" })
    expect(await subscriptions(row)).toHaveLength(1)
  })

  it("leaves an App used elsewhere too to the person", async () => {
    const row = await account("github-app", "octo", false)
    expect((await add(row)).remote).toEqual({
      state: "manual",
      url: expect.stringContaining(BASE),
    })
    expect(rotate).not.toHaveBeenCalled()
  })
})

describe("removeSubscription", () => {
  async function hooked() {
    const row = await account()
    const { subscriptionId } = await add(row)
    await getDb().integrationAccounts.update(row.id, {
      repoWebhooks: [
        { repository: "acme/app", hookId: 1, events: ["issues"] },
        { repository: "acme/other", hookId: 2, events: ["issues"] },
      ] as never,
    })
    sync.mockClear()
    return { row, subscriptionId }
  }

  it("brings the repository's webhook in line with what is left", async () => {
    const { row, subscriptionId } = await hooked()
    sync.mockImplementation(async () => {
      expect(await subscriptions(row)).toEqual([])
      return { status: "removed", hookId: 1 }
    })
    await expect(removeSubscription(PLUGIN, subscriptionId)).resolves.toEqual({
      failedRepositories: [],
    })
    expect(sync.mock.calls.map(([input]) => input.repoFullName)).toEqual(["acme/app"])
  })

  it("names the repositories GitHub goes on sending for", async () => {
    const { row, subscriptionId } = await hooked()
    await getDb().integrationSubscriptions.update(subscriptionId, { resourceId: undefined })
    sync.mockRejectedValueOnce(new Error("offline"))
    await expect(removeSubscription(PLUGIN, subscriptionId)).resolves.toEqual({
      failedRepositories: ["acme/app"],
    })
    expect(sync).toHaveBeenCalledTimes(2)
    expect(await subscriptions(row)).toEqual([])
  })

  it("leaves another plugin's subscription alone", async () => {
    const { row, subscriptionId } = await hooked()
    await removeSubscription("other-plugin", subscriptionId)
    expect(await subscriptions(row)).toHaveLength(1)
    expect(sync).not.toHaveBeenCalled()
  })
})
