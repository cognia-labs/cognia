/** @jest-environment jsdom */
// The broker unit suites mock the personal gate; this suite keeps the actual
// gate and receipts to prove raw read requests cannot bypass confidentiality.
import { getDb } from "@/lib/db/schema"
import { waitFor } from "@testing-library/react"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { bindPersonalOperationSources } from "@/lib/execution/personal-operation"
import { withPluginExecutionContext, HOST_BACKGROUND } from "@/lib/plugin/core/invocation-identity"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { authenticatedIntegrationRequest, runIntegrationActionJob } from "./action-runner"
import { isIntegrationRuntimeOwner } from "./runtime-owner"

jest.mock("./runtime-owner", () => ({ isIntegrationRuntimeOwner: jest.fn(async () => true) }))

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

it("keeps direct Host actions subject to the account check and refuses ambiguous provenance", async () => {
  const direct = { localAuthorization: LOCAL_PERSON_RUN } as const
  const request = () =>
    authenticatedIntegrationRequest("plugin", "missing", "https://api.test/read")
  await expect(withPluginExecutionContext("plugin", direct, request)).rejects.toThrow(
    'Integration account "missing" is disabled'
  )
  for (const context of [
    HOST_BACKGROUND,
    { ...direct, executionRunId: "" },
    { ...direct, sessionId: "unverified" },
    { ...direct, personalEgressBlocked: true as const },
    bindPersonalOperationSources({ ...direct }, [HOST_BACKGROUND]),
  ]) {
    await expect(withPluginExecutionContext("plugin", context, request)).rejects.toBeInstanceOf(
      PersonalSinkWithheldError
    )
  }
})

it.each(["background", "outside"])(
  "does not lend a new UI invocation to a pending %s request",
  async (origin) => {
    await withBotAccount(async ({ pluginId, accountId, fetchMock }) => {
      const api = createIntegrationsAPI(pluginId, () => true)
      let pending!: Promise<unknown>
      const dispatch = () => {
        pending = api.authenticatedRequest(
          accountId,
          "https://open.feishu.cn/open-apis/vc/v1/meetings"
        )
      }
      if (origin === "background") withPluginExecutionContext(pluginId, HOST_BACKGROUND, dispatch)
      else dispatch()
      await withPluginExecutionContext(pluginId, { localAuthorization: LOCAL_PERSON_RUN }, () =>
        expect(pending).rejects.toBeInstanceOf(PersonalSinkWithheldError)
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })
  }
)

async function withBotAccount(
  check: (fixture: {
    pluginId: string
    accountId: string
    fetchMock: jest.Mock
    setGrant: (operations: string[]) => Promise<void>
    beforeRequest: jest.Mock
  }) => Promise<void>
) {
  const { createIntegrationAccount } = await import("@/lib/db/integrations")
  const { registerIntegrationDefinitions, unregisterIntegrationsByPlugin } =
    await import("./registry")
  const { registerAuthenticationProvider } =
    await import("@/lib/plugin/auth/auth-provider-registry")
  const { getConnectionManager, registerHostConnectionDriver } =
    await import("@/lib/plugin/auth/connection-manager")
  const { putCapabilityGrant, putServiceConnection } = await import("@/lib/db/external-services")

  const pluginId = "feishu-vc-personal-test"
  const beforeRequest = jest.fn(async () => {})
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
        actions: [
          { id: "sendText" },
          { id: "rawAlias", operationId: "feishu-vc.request.POST" },
          { id: "request.POST" },
          { id: "*" },
        ].map((action) => ({
          ...action,
          label: "Send",
          handler: "sendText",
          inputSchema: { type: "object" },
          risk: "write",
          idempotency: "none",
        })),
      },
    ],
    handlers: {
      "feishu-vc:rawAlias": async () => ({}),
      "feishu-vc:request.POST": async () => ({}),
      "feishu-vc:*": async () => ({}),
      "feishu-vc:sendText": async (input, ctx) => {
        await beforeRequest()
        return ctx.authenticatedRequest("https://open.feishu.cn/open-apis/vc/v1/bots/messages", {
          method: "POST",
          body: JSON.stringify(input),
        })
      },
    },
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
  const setGrant = async (operationPatterns: string[]) => {
    await putCapabilityGrant({
      id: "grant_personal_bot_get",
      connectionId: "svc_personal_bot_1",
      consumerPluginId: pluginId,
      connectionRevision: 1,
      providerFingerprint: "fp-bot",
      accountId: account.id,
      operationPatterns,
      createdAt: now,
      updatedAt: now,
    })
  }
  await setGrant(["feishu-vc.request.GET"])
  const originalFetch = global.fetch
  const fetchMock = jest.fn(
    async () =>
      new Response(JSON.stringify({ items: [] }), {
        headers: { "content-type": "application/json" },
      })
  )
  global.fetch = fetchMock as never
  try {
    await check({ pluginId, accountId: account.id, fetchMock, setGrant, beforeRequest })
  } finally {
    global.fetch = originalFetch
    disposeProvider()
    disposeDriver()
    unregisterIntegrationsByPlugin(pluginId)
    await waitFor(async () => {
      expect((await getDb().authConnections.get(connRef))?.status).toBe("provider-unavailable")
    })
  }
}

it("allows a bot-connection GET inside an untainted Agent Tool run while withholding once the run is tainted (ADR-0243)", async () => {
  await withBotAccount(async ({ pluginId, accountId, fetchMock }) => {
    const run = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
    // 1. Untainted Agent Tool run + bot connection GET succeeds end-to-end.
    const res = await authenticatedIntegrationRequest(
      pluginId,
      accountId,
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
        accountId,
        "https://open.feishu.cn/open-apis/vc/v1/meetings?page_size=20",
        { method: "GET" },
        { sessionId: "chat", executionRunId: run.id }
      )
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

it("runs only an explicitly granted outside-dispatch bot action as a service", async () => {
  await withBotAccount(async ({ pluginId, accountId, fetchMock, setGrant, beforeRequest }) => {
    const api = createIntegrationsAPI(pluginId, () => true)
    const send = (actionId = "sendText") =>
      api.executeAction({
        integrationId: "feishu-vc",
        accountId,
        actionId,
        input: { meetingId: "meeting", text: "Hello" },
      })
    await setGrant(["feishu-vc.request.POST", "feishu-vc.*"])
    await expect(send()).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    for (const action of ["rawAlias", "request.POST", "*"]) {
      await expect(send(action)).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    }
    await setGrant(["feishu-vc.sendText"])
    await expect(
      withPluginExecutionContext(pluginId, HOST_BACKGROUND, send)
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(fetchMock).not.toHaveBeenCalled()
    const job = await send()
    expect(job).toMatchObject({ status: "succeeded", outbound: { ownerRef: `plugin:${pluginId}` } })
    const run = await getDb().executionRuns.get(`execution:job:integration:${job.id}`)
    expect(run?.actingIdentity?.lane).toBe("service")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    beforeRequest.mockImplementationOnce(() => setGrant(["feishu-vc.*"]))
    await expect(send()).resolves.toMatchObject({
      status: "deadlettered",
      error: "Bot action grant changed",
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await setGrant(["feishu-vc.request.POST"])
    await expect(send()).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

it.each(["missing", "disabled", "mismatched"])(
  "does not invoke a queued bot handler with a %s account",
  async (change) => {
    await withBotAccount(async ({ pluginId, accountId, fetchMock, setGrant, beforeRequest }) => {
      await setGrant(["feishu-vc.sendText"])
      jest.mocked(isIntegrationRuntimeOwner).mockResolvedValueOnce(false)
      const queued = await createIntegrationsAPI(pluginId, () => true).executeAction({
        integrationId: "feishu-vc",
        accountId,
        actionId: "sendText",
        input: { meetingId: "meeting", text: "Hello" },
      })
      expect(queued.status).toBe("queued")
      if (change === "missing") await getDb().integrationAccounts.delete(accountId)
      else
        await getDb().integrationAccounts.update(
          accountId,
          change === "disabled" ? { enabled: false } : { integrationId: "another" }
        )
      await expect(runIntegrationActionJob(queued.id)).resolves.toMatchObject({
        status: "deadlettered",
      })
      expect(beforeRequest).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    })
  }
)

describe("requests of invocations one plugin has open at the same time", () => {
  const sendBoth = async (
    {
      pluginId,
      accountId,
      setGrant,
      beforeRequest,
    }: Parameters<Parameters<typeof withBotAccount>[0]>[0],
    whileOpen: (jobIds: string[]) => Promise<void> = async () => {}
  ) => {
    await setGrant(["feishu-vc.sendText"])
    jest.mocked(isIntegrationRuntimeOwner).mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    const api = createIntegrationsAPI(pluginId, () => true)
    const jobIds: string[] = []
    for (const meetingId of ["first", "second"])
      jobIds.push(
        (
          await api.executeAction({
            integrationId: "feishu-vc",
            accountId,
            actionId: "sendText",
            input: { meetingId, text: "Hello" },
          })
        ).id
      )
    // Neither handler sends before both are open.
    let open = 0
    let release!: () => void
    const bothOpen = new Promise<void>((resolve) => (release = resolve))
    beforeRequest.mockImplementation(async () => {
      if (++open === 2) {
        await whileOpen(jobIds)
        release()
      }
      await bothOpen
    })
    return Promise.all(jobIds.map((jobId) => runIntegrationActionJob(jobId)))
  }

  it("sends for both of two concurrent jobs, each as its own execution", async () => {
    await withBotAccount(async (fixture) => {
      const jobs = await sendBoth(fixture)
      expect(jobs.map((job) => [job.status, job.error])).toEqual([
        ["succeeded", undefined],
        ["succeeded", undefined],
      ])
      expect(fixture.fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it("still withholds both while either one holds a person's private content", async () => {
    await withBotAccount(async (fixture) => {
      const jobs = await sendBoth(fixture, async ([first]) => {
        await getDb().executionRuns.update(`execution:job:integration:${first}`, {
          personalMarks: [{ person: { kind: "local-person" }, source: "calendar", markedAt: 1 }],
        })
      })
      expect(jobs.map((job) => job.status)).not.toContain("succeeded")
      expect(fixture.fetchMock).not.toHaveBeenCalled()
    })
  })

  it("lets a person's provider read through while a job is running", async () => {
    await withBotAccount(async ({ pluginId, accountId, fetchMock, setGrant, beforeRequest }) => {
      await setGrant(["feishu-vc.sendText", "feishu-vc.request.GET"])
      const read = () =>
        withPluginExecutionContext(pluginId, { localAuthorization: LOCAL_PERSON_RUN }, () =>
          authenticatedIntegrationRequest(
            pluginId,
            accountId,
            "https://open.feishu.cn/open-apis/vc/v1/meetings",
            undefined,
            { localAuthorization: LOCAL_PERSON_RUN },
            undefined,
            true
          )
        )
      beforeRequest.mockImplementation(async () => {
        await expect(read()).resolves.toMatchObject({ status: 200 })
      })
      const job = await createIntegrationsAPI(pluginId, () => true).executeAction({
        integrationId: "feishu-vc",
        accountId,
        actionId: "sendText",
        input: { meetingId: "meeting", text: "Hello" },
      })
      expect([job.status, job.error]).toEqual(["succeeded", undefined])
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })
})
