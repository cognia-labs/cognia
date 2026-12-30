/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { saveGithubDeliveryCatchUp } from "./github-installation-store"
import { createIntegrationAccount, getIntegrationAccount } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { connectGithubToken } from "./github-connection"
import {
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
} from "./github-test-support"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"
import { checkIntegrationAccountHealth, listIntegrationResources } from "./providers"
import { setIntegrationAuthenticatedRequestExecutorForTesting } from "./action-runner"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { HOST_BACKGROUND, pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"

jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))

describe("Integration resource and health providers", () => {
  afterEach(() => setIntegrationAuthenticatedRequestExecutorForTesting())
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetIntegrationRegistryForTesting()
  })

  /** The GitHub integration, whose two providers each make one request in `context`. */
  async function setup(context: PersonalCredentialContext) {
    const request = jest.fn().mockResolvedValue({ status: 200, headers: {}, data: {} })
    setIntegrationAuthenticatedRequestExecutorForTesting(request)
    const invocation = () => pluginExecutionContext("github-delivery")
    registerIntegrationDefinitions({
      pluginId: "github-delivery",
      definitions: [
        {
          id: "github",
          label: "GitHub",
          authStrategies: [],
          resourceKinds: ["repository"],
          resourceProvider: { handler: "resources", kinds: ["repository"] },
          healthProvider: { handler: "health" },
          eventTypes: [],
          actions: [],
        },
      ],
      handlers: {},
      resourceProviders: {
        github: async (_query, ctx) => {
          expect(invocation()).toEqual(context)
          await ctx.authenticatedRequest("https://api.github.com/user/repos")
          return { items: [], syncedAt: "2026-11-01T00:00:00.000Z" }
        },
      },
      accountStatusProviders: {
        github: async (ctx) => {
          expect(invocation()).toEqual(context)
          await ctx.authenticatedRequest("https://api.github.com/user")
          return { health: "healthy", checkedAt: "2026-11-01T00:00:00.000Z" }
        },
      },
    })
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "example-token",
      authSessionId: "session",
      remoteAccountId: "owner",
      label: "GitHub",
    })
    return { request, account }
  }

  it.each(["Host person", "executing run", "verified Bot binding"] as const)(
    "preserves %s admission through discovery and health requests",
    async (origin) => {
      const run =
        origin === "Host person"
          ? undefined
          : await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
      const context: PersonalCredentialContext = run
        ? { sessionId: "chat", executionRunId: run.id }
        : { localAuthorization: LOCAL_PERSON_RUN }
      const { request, account } = await setup(context)
      const verified =
        origin === "verified Bot binding"
          ? {
              pluginId: "github-delivery",
              integrationAccountId: account.id,
              binding: { pluginId: "bot", ref: { runId: run!.id, slotId: "github" } },
            }
          : undefined
      await listIntegrationResources(
        "github-delivery",
        { accountId: account.id, kind: "repository" },
        context,
        verified
      )
      await checkIntegrationAccountHealth("github-delivery", account.id, context, verified)
      expect(request).toHaveBeenCalledTimes(2)
      for (const [pluginId, accountId, , init] of request.mock.calls) {
        expect([pluginId, accountId]).toEqual(["github-delivery", account.id])
        // The Host adds its own operation lineage beside the caller's authority.
        expect(init.credentialContext).toMatchObject(context)
        expect(init.verifiedBotAccount).toEqual(verified)
      }
    }
  )

  it.each([
    ["a run the Host does not know", { sessionId: "chat", executionRunId: "unknown" }],
    ["plugin code outside any invocation", undefined],
  ] as const)("refuses discovery and health requests from %s", async (_origin, context) => {
    const { request, account } = await setup(context ?? HOST_BACKGROUND)
    await expect(
      listIntegrationResources(
        "github-delivery",
        { accountId: account.id, kind: "repository" },
        context
      )
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    await expect(
      checkIntegrationAccountHealth("github-delivery", account.id, context)
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(request).not.toHaveBeenCalled()
  })

  it("bounds discovery pages and persists normalized health state", async () => {
    const resourceProvider = jest.fn(async () => ({
      items: [{ kind: "repository", id: "cognia/app", name: "cognia/app" }],
      syncedAt: "2026-08-09T00:00:00.000Z",
    }))
    registerIntegrationDefinitions({
      pluginId: "github-delivery",
      definitions: [
        {
          id: "github",
          label: "GitHub",
          authStrategies: [],
          resourceKinds: ["repository"],
          resourceProvider: { handler: "resources", kinds: ["repository"] },
          healthProvider: { handler: "health" },
          eventTypes: [],
          actions: [],
        },
      ],
      handlers: {},
      resourceProviders: { github: resourceProvider },
      accountStatusProviders: {
        github: async () => ({
          health: "degraded",
          checkedAt: "2026-08-09T00:00:00.000Z",
          requiredPermissions: ["issues:write", "contents:write", "issues:write"],
          grantedPermissions: ["contents:write"],
        }),
      },
    })
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "example-token",
      authSessionId: "session",
      remoteAccountId: "42",
      label: "GitHub",
    })

    await listIntegrationResources("github-delivery", {
      accountId: account.id,
      kind: "repository",
      limit: 1000,
    })
    expect(resourceProvider).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
      expect.any(Object)
    )

    const progress = { unread: [], settledGuids: [], missed: [], newestId: "7" }
    await saveGithubDeliveryCatchUp([account.id], progress)
    await checkIntegrationAccountHealth("github-delivery", account.id)
    const checked = await getIntegrationAccount("github-delivery", account.id)
    expect(checked).toMatchObject({
      health: "degraded",
      status: {
        requiredPermissions: ["contents:write", "issues:write"],
        grantedPermissions: ["contents:write"],
      },
      deliveryCatchUp: progress,
    })

    // Reading deliveries in the meantime takes nothing from the check.
    await saveGithubDeliveryCatchUp([account.id], { ...progress, newestId: "9" })
    expect(await getIntegrationAccount("github-delivery", account.id)).toEqual({
      ...checked,
      deliveryCatchUp: { ...progress, newestId: "9" },
    })
  })

  it("rejects missing accounts and unavailable providers", async () => {
    await expect(
      listIntegrationResources("github-delivery", {
        accountId: "missing",
        kind: "repository",
      })
    ).rejects.toThrow("was not found")

    registerIntegrationDefinitions({
      pluginId: "github-delivery",
      definitions: [
        {
          id: "github",
          label: "GitHub",
          authStrategies: [],
          resourceKinds: ["repository"],
          eventTypes: [],
          actions: [],
        },
      ],
      handlers: {},
    })
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "example-token",
      authSessionId: "session",
      remoteAccountId: "octocat",
      label: "GitHub",
    })

    await expect(
      listIntegrationResources("github-delivery", {
        accountId: account.id,
        kind: "repository",
      })
    ).rejects.toThrow("does not provide resource discovery")
    await expect(checkIntegrationAccountHealth("github-delivery", account.id)).rejects.toThrow(
      "does not provide health checks"
    )
  })

  it("validates kinds, provider output, and lower/default page bounds", async () => {
    const resourceProvider = jest
      .fn()
      .mockResolvedValueOnce({ items: [], syncedAt: "2026-08-09T00:00:00.000Z" })
      .mockResolvedValueOnce({
        items: [{ kind: "installation", id: "42", name: "octocat" }],
        syncedAt: "2026-08-09T00:00:00.000Z",
      })
    registerIntegrationDefinitions({
      pluginId: "github-delivery",
      definitions: [
        {
          id: "github",
          label: "GitHub",
          authStrategies: [],
          resourceKinds: ["repository"],
          resourceProvider: { handler: "resources", kinds: ["repository"] },
          eventTypes: [],
          actions: [],
        },
      ],
      handlers: {},
      resourceProviders: { github: resourceProvider },
    })
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "example-token",
      authSessionId: "session",
      remoteAccountId: "42",
      label: "GitHub",
    })

    await listIntegrationResources("github-delivery", {
      accountId: account.id,
      kind: "repository",
      limit: -10,
    })
    expect(resourceProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 1 }),
      expect.any(Object)
    )

    await expect(
      listIntegrationResources("github-delivery", {
        accountId: account.id,
        kind: "repository",
      })
    ).rejects.toThrow("unexpected resource kind")
    expect(resourceProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 50 }),
      expect.any(Object)
    )

    await expect(
      listIntegrationResources("github-delivery", {
        accountId: account.id,
        kind: "installation",
      })
    ).rejects.toThrow('resource kind "installation" is not discoverable')
  })
})

describe("the health of a connected GitHub user", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  const own = fineGrained("own")
  const team = fineGrained("team")
  const person = { localAuthorization: LOCAL_PERSON_RUN } as const
  let host: ReturnType<typeof installGithubHost>
  let github: ReturnType<typeof scriptedGithub>
  let accountId: string
  beforeEach(async () => {
    await restoreDb()
    host = installGithubHost()
    installGithubPlugin()
    github = scriptedGithub({ [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") })
    jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
    accountId = (await connectGithubToken({ token: own })).account.id
    await connectGithubToken({ token: team, reach: { kind: "owner", owner: "acme" } })
    github.requests.length = 0
  })
  afterEach(() => host.dispose())
  const check = (context?: PersonalCredentialContext) =>
    checkIntegrationAccountHealth("github-delivery", accountId, context)
  const asked = () => github.requests.map(({ url, token }) => [url, token])

  it("has every token checked for a person, the refused ones too", async () => {
    github.users = { [own]: githubUser(42, "octo") }
    await expect(check(person)).resolves.toMatchObject({ health: "healthy" })
    await check(person)
    const user = "https://api.github.com/user"
    expect(asked()).toEqual([
      [user, own],
      [user, team],
      [user, own],
      [user, team],
    ])
  })

  it("asks once for a plugin, and never with a refused token", async () => {
    await expect(check()).resolves.toMatchObject({ health: "healthy" })
    expect(asked()).toEqual([["https://api.github.com/user", own]])
    github.users = {}
    await check(person)
    github.requests.length = 0
    await expect(check()).resolves.toMatchObject({ health: "revoked", code: "token-refused" })
    expect(asked()).toEqual([])
  })

  it("cannot say anything about an account GitHub was never asked about", async () => {
    await getDb().integrationAccounts.update(accountId, { connectionId: undefined })
    await expect(check(person)).rejects.toThrow("has not been checked")
  })
})

describe("the health of a GitHub App installation", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  const person = { localAuthorization: LOCAL_PERSON_RUN } as const
  let host: ReturnType<typeof installGithubHost>
  let github: ReturnType<typeof scriptedGithubApp>
  let accountId: string
  beforeEach(async () => {
    await restoreDb()
    github = scriptedGithubApp({
      42: { owner: "acme", permissions: { contents: "write", issues: "write" } },
    })
    host = installGithubHost({ fetch: github.fetch as typeof fetch })
    installGithubPlugin()
    jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
    accountId = (await connectScriptedApp(github)).id
    github.appRequests.length = 0
  })
  afterEach(() => host.dispose())
  const check = (context?: PersonalCredentialContext) =>
    checkIntegrationAccountHealth("github-delivery", accountId, context)

  it("comes from the installation itself, an address GitHub publishes", async () => {
    await expect(check()).resolves.toMatchObject({
      health: "healthy",
      requiredPermissions: ["contents:write", "issues:write", "metadata:read"],
    })
    expect(github.appRequests.map(({ url }) => url)).toEqual([
      "https://api.github.com/app/installations/42",
    ])
    expect(github.requests).toEqual([])
  })

  it("names what the installation was not given", async () => {
    github.installations[42].permissions = { contents: "read" }
    await expect(check(person)).resolves.toMatchObject({
      health: "degraded",
      requiredPermissions: ["contents:write", "issues:write", "metadata:read"],
      grantedPermissions: ["contents:read", "metadata:read"],
    })
  })

  it("settles a suspension whose end nobody reported", async () => {
    github.installations[42].suspended = true
    await check()
    const installation = async () =>
      (await getIntegrationAccount("github-delivery", accountId))?.installation
    expect(await installation()).toBe("suspended")
    github.installations[42].suspended = false
    await expect(check()).resolves.toMatchObject({ health: "healthy" })
    expect(await installation()).toBeUndefined()
  })

  it("asks again about a refused key only for a person", async () => {
    github.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
    await expect(check()).resolves.toMatchObject({ health: "revoked", code: "token-refused" })
    github.appRequests.length = 0
    await expect(check()).resolves.toMatchObject({ health: "revoked" })
    expect(github.appRequests).toEqual([])
    github.asApp = () => undefined
    await expect(check(person)).resolves.toMatchObject({ health: "healthy" })
  })
})
