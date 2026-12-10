/** @jest-environment jsdom */
// The broker unit suites mock the personal gate; this suite keeps the actual
// gate and receipts to prove raw read requests cannot bypass confidentiality.
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { authenticatedIntegrationRequest } from "./action-runner"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

it("withholds raw GET query/header content before account lookup, credential access, or fetch", async () => {
  const run = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
  await getDb().executionRuns.update(run.id, {
    personalMarks: [{ person: { kind: "local-person" }, source: "calendar", markedAt: 1 }],
  })
  const originalFetch = global.fetch
  const fetch = jest.fn()
  global.fetch = fetch
  try {
    await expect(
      authenticatedIntegrationRequest(
        "plugin",
        "nonexistent-account",
        "https://api.test/search?q=private-summary",
        { method: "GET", headers: { "X-Context": "private-summary" } },
        { sessionId: "chat", executionRunId: run.id }
      )
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(fetch).not.toHaveBeenCalled()
    const [receipt] = await getDb().actionReviewReceipts.toArray()
    expect(receipt.personal).toMatchObject({
      outcome: "withheld",
      originalTarget: "https://api.test/search?q=private-summary",
      contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
  } finally {
    global.fetch = originalFetch
  }
})

it("fails closed for an unresolvable raw-request execution before reading an account", async () => {
  await expect(
    authenticatedIntegrationRequest(
      "plugin",
      "nonexistent-account",
      "https://api.test/read",
      undefined,
      { executionRunId: "unresolvable-host-run" }
    )
  ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
})

it("allows a bot-connection GET inside an untainted Agent Tool run while withholding once the run is tainted (ADR-0243)", async () => {
  const { createIntegrationAccount } = await import("@/lib/db/integrations")
  const { registerIntegrationDefinitions, unregisterIntegrationsByPlugin } =
    await import("./registry")
  const { registerAuthenticationProvider } =
    await import("@/lib/plugin/auth/auth-provider-registry")
  const { getConnectionManager, registerHostConnectionDriver } =
    await import("@/lib/plugin/auth/connection-manager")
  const { putCapabilityGrant, putServiceConnection } = await import("@/lib/db/external-services")

  const pluginId = "feishu-vc-personal-test"
  const providerId = "feishu-personal-bot-provider"
  const disposeDriver = registerHostConnectionDriver(providerId, {
    publisher: "cognia",
    synchronize: async () => {},
    disconnect: async () => {},
    getCredentials: async () => ({ accessToken: "bot-tok", scopes: ["vc:read"] }),
  })
  const disposeProvider = registerAuthenticationProvider({
    id: providerId,
    pluginId: null,
    label: "Feishu Host Bot",
    getSessions: async () => [],
    createSession: async () => {
      throw new Error("unused")
    },
    removeSession: async () => {},
  })
  registerIntegrationDefinitions({
    pluginId,
    definitions: [
      {
        id: "feishu-vc",
        label: "Feishu VC",
        allowedOrigins: ["https://open.feishu.cn"],
        resourceKinds: [],
        eventTypes: [],
        authStrategies: [
          {
            id: "feishu-bot",
            label: "Feishu Bot",
            type: "oauth2",
            providerId,
            scopes: ["vc:read"],
          },
        ],
        actions: [],
      },
    ],
    handlers: {},
  })
  const connRef = await getConnectionManager().reconcileHostConnection(
    providerId,
    {
      issuer: "https://accounts.feishu.cn",
      clientId: "cli_1",
      principal: { id: "bot_1", kind: "bot" },
      accountLabel: "VC Bot",
      scopes: ["vc:read"],
    },
    {
      adapterId: "adapter_bot_1",
      authorizationEpoch: "epoch_1",
      bot: true,
    },
    true
  )
  const account = await createIntegrationAccount(pluginId, {
    integrationId: "feishu-vc",
    providerId,
    connectionId: connRef,
    authSessionId: connRef,
    remoteAccountId: "bot_1",
    label: "VC Bot",
  })
  await getDb().integrationAccounts.update(account.id, { providerOwnerPluginId: null })
  const now = new Date().toISOString()
  await putServiceConnection({
    id: "svc_personal_bot_1",
    pluginId,
    serviceId: "feishu-vc",
    providerId,
    runtimeTargetId: "local",
    status: "connected",
    providerFingerprint: "fp-bot",
    providerRef: { kind: "integration", accountId: account.id, authConnectionRef: connRef },
    enabledSurfaces: ["chat"],
    createdAt: now,
    updatedAt: now,
  } as Parameters<typeof putServiceConnection>[0])
  await putCapabilityGrant({
    id: "grant_personal_bot_get",
    connectionId: "svc_personal_bot_1",
    consumerPluginId: pluginId,
    connectionRevision: 1,
    providerFingerprint: "fp-bot",
    accountId: account.id,
    operationPatterns: ["feishu-vc.request.GET"],
    createdAt: now,
    updatedAt: now,
  })

  const run = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
  const originalFetch = global.fetch
  const fetchMock = jest.fn(
    async () =>
      ({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ items: [] }),
      }) as Response
  )
  global.fetch = fetchMock as never
  try {
    // 1. Untainted Agent Tool run + bot connection GET succeeds end-to-end.
    const res = await authenticatedIntegrationRequest(
      pluginId,
      account.id,
      "https://open.feishu.cn/open-apis/vc/v1/meetings?page_size=20&status=started",
      { method: "GET", headers: { Accept: "application/json" } },
      { sessionId: "chat", executionRunId: run.id }
    )
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 2. Once the run holds personal taint, ADR-0243 withholds plugin GET before fetch.
    await getDb().executionRuns.update(run.id, {
      personalMarks: [{ person: { kind: "local-person" }, source: "calendar", markedAt: 1 }],
    })
    await expect(
      authenticatedIntegrationRequest(
        pluginId,
        account.id,
        "https://open.feishu.cn/open-apis/vc/v1/meetings?page_size=20",
        { method: "GET" },
        { sessionId: "chat", executionRunId: run.id }
      )
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    global.fetch = originalFetch
    disposeProvider()
    disposeDriver()
    unregisterIntegrationsByPlugin(pluginId)
  }
})
