/** @jest-environment jsdom */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
jest.mock("@/lib/credentials/keyring-store", () => ({
  ...jest.requireActual("@/lib/credentials/keyring-store"),
  createKeyringStore: jest.fn(),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("./github-event-needs", () => ({
  neededRepositoryEvents: jest.fn(async () => new Set()),
}))

import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  getIntegrationAccount,
  listIntegrationSubscriptions,
  removeIntegrationSubscription,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { connectGithubToken } from "./github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "./github-test-support"
import {
  GithubRepoWebhookError,
  repoHookEvents,
  syncGithubRepoWebhook,
  type GithubRepoWebhookDeps,
} from "./github-repo-webhook"

const URL = "https://hooks.example.com/integration/route-1"
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

interface Hook {
  id: number
  events: string[]
  config: { url: string; secret?: string }
}

/** The webhooks of one repository, as GitHub keeps them. */
class FakeRepository {
  hooks: Hook[] = []
  calls: string[] = []
  statuses: number[] = []
  needed = new Set<string>()
  secret: string | null = "shh"

  deps: GithubRepoWebhookDeps = {
    request: (async (
      _account: unknown,
      path: string,
      init: { method?: string; body?: Omit<Hook, "id"> } = {}
    ) => {
      const method = init.method ?? "GET"
      this.calls.push(`${method} ${path}`)
      const status = this.statuses.shift()
      if (status) return { status, data: {} }
      const url = new globalThis.URL(path, "https://api.github.com")
      const id = Number(url.pathname.split("/")[5])
      if (method === "GET") {
        const page = Number(url.searchParams.get("page"))
        return { status: 200, data: this.hooks.slice((page - 1) * 100, page * 100) }
      }
      if (method === "POST") {
        const hook = { id: 1000 + this.hooks.length, ...init.body! }
        this.hooks.push(hook)
        return { status: 201, data: hook }
      }
      const index = this.hooks.findIndex((hook) => hook.id === id)
      if (index === -1) return { status: 404, data: {} }
      if (method === "DELETE") {
        this.hooks.splice(index, 1)
        return { status: 204, data: null }
      }
      this.hooks[index] = { ...this.hooks[index], ...init.body! }
      return { status: 200, data: this.hooks[index] }
    }) as unknown as GithubRepoWebhookDeps["request"],
    loadSecret: async () => this.secret,
    listSubscriptions: (account) => listIntegrationSubscriptions(account.pluginId, account.id),
    stillNeeded: async (_account, _repo, events) =>
      new Set(events.filter((event) => this.needed.has(event))),
  }
}

const ingressEndpoint = {
  id: "ep",
  accountId: "",
  routeId: "route-1",
  secretHandle: "handle-1",
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

async function tokenAccount(over: { providerId?: string; endpoint?: false } = {}) {
  const { id } = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: over.providerId ?? "github-pat",
    authSessionId: "s",
    remoteAccountId: "octocat",
    label: "octocat",
  })
  if (over.endpoint !== false) {
    await updateIntegrationAccount("github-delivery", id, {
      ingressEndpoint: { ...ingressEndpoint, accountId: id },
    })
  }
  return (await getIntegrationAccount("github-delivery", id)) as IntegrationAccountRow
}
const subscribe = (
  account: IntegrationAccountRow,
  eventTypes: string[],
  resourceId: string | undefined = "acme/app"
) =>
  createIntegrationSubscription("github-delivery", {
    integrationId: "github",
    accountId: account.id,
    resourceId,
    eventTypes,
  })
const sync = (account: IntegrationAccountRow, repository: FakeRepository, webhookUrl = URL) =>
  syncGithubRepoWebhook({ account, repoFullName: "acme/app", webhookUrl }, repository.deps)

describe("repoHookEvents", () => {
  it("maps event types to hook event names and drops App lifecycle events", () => {
    expect(
      repoHookEvents([
        "issues.closed",
        "issues.opened",
        "push.received",
        "pull_request_review_comment.created",
        "installation.created",
        "github_app_authorization.revoked",
      ])
    ).toEqual(["issues", "pull_request_review_comment", "push"])
  })
})

describe("syncGithubRepoWebhook", () => {
  it("creates one hook with the endpoint's secret for all subscriptions of the repository", async () => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    await subscribe(account, ["issues.closed"], "Acme/App")
    await subscribe(account, ["push.received"], undefined)
    await subscribe(account, ["release.published"], "acme/other")
    expect(await sync(account, github)).toEqual({
      status: "created",
      hookId: 1000,
      events: ["issues", "push"],
    })
    expect(github.hooks).toEqual([
      expect.objectContaining({
        events: ["issues", "push"],
        config: { url: URL, content_type: "json", insecure_ssl: "0", secret: "shh" },
      }),
    ])
    expect((await sync(account, github)).status).toBe("updated")
    expect(github.hooks).toHaveLength(1)
  })

  it("drops an event with its last subscription, keeps the other's, and ends with the last one", async () => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    const issues = await subscribe(account, ["issues.closed", "push.received"])
    const pushes = await subscribe(account, ["push.received"])
    await sync(account, github)

    await removeIntegrationSubscription("github-delivery", issues.id)
    await sync(account, github)
    expect(github.hooks[0].events).toEqual(["push"])

    await removeIntegrationSubscription("github-delivery", pushes.id)
    expect(await sync(account, github)).toEqual({ status: "removed", hookId: 1000 })
    expect(github.hooks).toEqual([])
    expect(await sync(account, github)).toEqual({ status: "skipped" })
  })

  it("keeps an event a workflow, a Bot or the board still listens to", async () => {
    const github = new FakeRepository()
    github.needed.add("issues")
    const account = await tokenAccount()
    const { id } = await subscribe(account, ["issues.closed", "push.received"])
    await sync(account, github)
    await removeIntegrationSubscription("github-delivery", id)
    await sync(account, github)
    expect(github.hooks[0].events).toEqual(["issues"])
    // Once nothing listens any more it goes, though it was kept before.
    github.needed.clear()
    expect((await sync(account, github)).status).toBe("removed")
  })

  it("never takes away an event somebody else put on the hook", async () => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    const { id } = await subscribe(account, ["issues.closed"])
    await sync(account, github)
    github.hooks[0].events.push("star")
    await removeIntegrationSubscription("github-delivery", id)
    await sync(account, github)
    expect(github.hooks[0].events).toEqual(["star"])
  })

  it("only adds to a hook this Host did not create", async () => {
    const github = new FakeRepository()
    github.hooks = [
      { id: 7, events: ["push"], config: { url: "https://other.example.com/x" } },
      { id: 9, events: ["pull_request"], config: { url: URL } },
    ]
    const account = await tokenAccount()
    const { id } = await subscribe(account, ["issues.closed"])
    expect(await sync(account, github)).toEqual({
      status: "updated",
      hookId: 9,
      events: ["issues", "pull_request"],
    })
    await removeIntegrationSubscription("github-delivery", id)
    expect(await sync(account, github)).toEqual({ status: "skipped" })
    expect(github.hooks.map((hook) => hook.events)).toEqual([["push"], ["issues", "pull_request"]])
  })

  it("moves its hook to a new public address instead of adding a second one", async () => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    await subscribe(account, ["issues.closed"])
    await sync(account, github)
    await sync(account, github, "https://new.example.com/integration/route-1")
    expect(github.hooks.map((hook) => hook.config.url)).toEqual([
      "https://new.example.com/integration/route-1",
    ])
  })

  it("walks every page of hooks before deciding to create", async () => {
    const github = new FakeRepository()
    github.hooks = Array.from({ length: 101 }, (_, id) => ({
      id,
      events: [],
      config: { url: id === 100 ? URL : `https://x/${id}` },
    }))
    const account = await tokenAccount()
    await subscribe(account, ["issues.closed"])
    expect(await sync(account, github)).toMatchObject({ status: "updated", hookId: 100 })
  })

  it("asks for nothing when only App lifecycle events are subscribed to", async () => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    await subscribe(account, ["installation.created"])
    expect(await sync(account, github)).toEqual({ status: "skipped" })
    expect(github.calls).toEqual([])
  })

  it("refuses an App account, a loopback address, and an account without endpoint or secret", async () => {
    const github = new FakeRepository()
    // Its App hook already delivers every repository.
    await expect(
      sync(await tokenAccount({ providerId: "github-app" }), github)
    ).rejects.toMatchObject({ code: "not-pat" })
    await restoreDb()
    await expect(
      sync(await tokenAccount(), github, "http://127.0.0.1:4455/integration/route-1")
    ).rejects.toMatchObject({ code: "not-public" })
    await restoreDb()
    await expect(sync(await tokenAccount({ endpoint: false }), github)).rejects.toMatchObject({
      code: "no-endpoint",
    })
    await restoreDb()
    github.secret = null
    await expect(sync(await tokenAccount(), github)).rejects.toMatchObject({ code: "no-secret" })
    expect(github.calls).toEqual([])
  })

  it.each([
    [[404], "forbidden"],
    [[0, 403], "forbidden"],
    [[502], "failed"],
    [[0, 422], "failed"],
  ])("reports what GitHub answered %j as %s, and notes no hook", async (statuses, code) => {
    const github = new FakeRepository()
    const account = await tokenAccount()
    await subscribe(account, ["issues.closed"])
    github.statuses = statuses
    const failure = await sync(account, github).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GithubRepoWebhookError)
    expect(failure).toMatchObject({ code })
    expect(
      (await getIntegrationAccount("github-delivery", account.id))?.repoWebhooks
    ).toBeUndefined()
  })

  describe("with a connected account", () => {
    const own = fineGrained("own")
    const team = fineGrained("team")
    const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
    let host: ReturnType<typeof installGithubHost>
    let github: ReturnType<typeof scriptedGithub>
    beforeEach(() => {
      host = installGithubHost()
      installGithubPlugin()
      github = scriptedGithub({ [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") })
      github.answer = ({ method }) =>
        method === "GET" ? { body: [] } : { status: 201, body: { id: 42 } }
      jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
      jest.mocked(createKeyringStore).mockReturnValue({ load: async () => "secret" } as never)
    })
    afterEach(() => host.dispose())

    async function connected() {
      const { account } = await connectGithubToken({ token: own })
      await connectGithubToken({ token: team, reach: { kind: "owner", owner: "acme" } })
      await updateIntegrationAccount("github-delivery", account.id, { ingressEndpoint })
      await subscribe(account, ["issues.closed"])
      github.requests.length = 0
      return {
        account: (await getIntegrationAccount("github-delivery", account.id))!,
        repoFullName: "acme/app",
        webhookUrl: URL,
      }
    }

    it("uses the repository owner's token, and only for a person who asked", async () => {
      const input = await connected()
      await expect(syncGithubRepoWebhook(input)).rejects.toThrow(
        "Personal credential github-user refused"
      )
      expect(github.requests).toEqual([])
      await expect(syncGithubRepoWebhook({ ...input, credentialContext })).resolves.toMatchObject({
        status: "created",
        hookId: 42,
      })
      expect(github.requests.map(({ method, token }) => [method, token])).toEqual([
        ["GET", team],
        ["POST", team],
      ])
    })

    it("does nothing with an account GitHub was never asked about", async () => {
      const account = await tokenAccount()
      await subscribe(account, ["issues.closed"])
      await expect(
        syncGithubRepoWebhook({
          account,
          repoFullName: "acme/app",
          webhookUrl: URL,
          credentialContext,
        })
      ).rejects.toThrow("has not been checked")
      expect(github.requests).toEqual([])
    })
  })
})
