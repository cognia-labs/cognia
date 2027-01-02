/** @jest-environment jsdom */
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => {}),
}))

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import {
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
  startJobExecutionRun,
  finishToolExecutionRun,
} from "@/lib/execution/acting-authority"
import { liveQuery } from "dexie"
import type {
  IntegrationActionHandler,
  IntegrationActionHandlerContext,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"

import {
  __markEmptyDbSeededForTesting,
  __resetDbForTesting,
  captureDatabaseScope,
  getDb,
} from "@/lib/db/schema"
import { invalidateBootCapability, markBootCapabilityReady } from "@/lib/boot/capabilities"
import { detectPlatform } from "@/lib/platform/detect"
import {
  detachPluginRuntimeWork,
  isPluginRuntimeDetached,
  releasePluginRuntimeWork,
} from "@/lib/plugin/lifecycle/runtime-state"
import * as botBinding from "@/lib/plugin/api/bot-integration-binding"
import {
  createIntegrationAccount,
  claimIntegrationActionJob,
  cancelIntegrationActionJobRecord,
  cancelIntegrationActionJobsByPlugin,
  enqueueIntegrationActionJob,
  getIntegrationActionJob,
  setIntegrationAccountOutboundRecipients,
  updateIntegrationActionJob,
} from "@/lib/db/integrations"
import { putCapabilityGrant, putServiceConnection } from "@/lib/db/external-services"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  registerAuthenticationProvider,
  releaseAuthProviderOwnership,
} from "@/lib/plugin/auth/auth-provider-registry"
import { setGithubAccess } from "./github-access"
import {
  connectScriptedApp,
  installGithubHost,
  installGithubPlugin,
  type GithubPluginOptions,
  scriptedGithubApp,
} from "./github-test-support"
import {
  __resetIntegrationRegistryForTesting,
  getRegisteredIntegration,
  registerIntegrationDefinitions,
  unregisterIntegrationsByPlugin,
} from "./registry"
import { pushHeldIntegrationJob, withdrawHeldIntegrationJob } from "./outbound-hold"
import { buildShadowReport } from "@/lib/policy/action-review/shadow-report"
import { configuredGithubHosts } from "./github-auth"
import { AuthConnectionManager, getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import {
  ConnectionCredentialStore,
  HostAuthSecrets,
} from "@/lib/plugin/auth/connection-credentials"
import { withNamedLock } from "@/lib/locks/named-lock"
import { parseGithubHost } from "@/lib/github/host"
import { isIntegrationRuntimeOwner } from "./runtime-owner"
import { WorkflowLeaseLostError } from "@/lib/workflow/runtime/run-lease"
import {
  approveIntegrationActionJob,
  authenticatedIntegrationRequest,
  sanitizeForIntegrationPiiScan,
  cancelIntegrationActionJob,
  cancelIntegrationActionJobsForAccounts,
  executeIntegrationAction,
  finishedIntegrationActionJob,
  drainIntegrationActionJobs,
  runIntegrationActionJob,
  resolveIntegrationActionAvailability,
  setGithubIssueLoopDesktopHostAvailableForTesting,
  setGithubIssueLoopExecutorForTesting,
  setIntegrationAuthenticatedRequestExecutorForTesting,
} from "./action-runner"

jest.mock("dexie", () => {
  const actual = jest.requireActual("dexie")
  return {
    ...actual,
    __esModule: true,
    default: actual.default ?? actual,
    liveQuery: jest.fn(actual.liveQuery),
  }
})

jest.mock("@/lib/plugin/auth/connection-manager", () => ({
  ...jest.requireActual("@/lib/plugin/auth/connection-manager"),
  getConnectionManager: jest.fn(
    jest.requireActual("@/lib/plugin/auth/connection-manager").getConnectionManager
  ),
}))

jest.mock("@/lib/db/integrations", () => {
  const actual = jest.requireActual("@/lib/db/integrations")
  return {
    ...actual,
    cancelIntegrationActionJobRecord: jest.fn(actual.cancelIntegrationActionJobRecord),
    updateIntegrationActionJob: jest.fn(actual.updateIntegrationActionJob),
  }
})

jest.mock("@/lib/plugin/api/bot-integration-binding", () => ({
  ...jest.requireActual("@/lib/plugin/api/bot-integration-binding"),
  assertBotIntegrationAction: jest.fn(),
}))

let outboundSettings: object = { agentPermissions: {} }
jest.mock("@/lib/policy/action-review/plan-context", () => ({
  ...jest.requireActual("@/lib/policy/action-review/plan-context"),
  readAppSettings: jest.fn(async () => outboundSettings),
}))

jest.mock("./outbound-hold", () => ({
  pushHeldIntegrationJob: jest.fn(async () => undefined),
  withdrawHeldIntegrationJob: jest.fn(),
}))

jest.mock("./runtime-owner", () => ({ isIntegrationRuntimeOwner: jest.fn(async () => true) }))

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(jest.requireActual("@/lib/platform/detect").detectPlatform),
}))

jest.mock("./github-auth", () => ({
  ...jest.requireActual("./github-auth"),
  configuredGithubHosts: jest.fn(async () => []),
}))

/** The jobs one drain ran, as they are stored now. */
const drained = async () =>
  Promise.all(
    (await drainIntegrationActionJobs()).map(async (id) => (await getIntegrationActionJob(id))!)
  )

describe("Integration action runner", () => {
  it("startup drain settles orphaned executions before selecting runnable jobs", async () => {
    const account = await setup()
    const terminal = await queue(account.id)
    const missing = await enqueueIntegrationActionJob({ ...terminal, idempotencyKey: "missing" })
    const held = await enqueueIntegrationActionJob({ ...terminal, idempotencyKey: "held" })
    for (const job of [terminal, missing, held]) await startJobExecutionRun(`integration:${job.id}`)
    await getDb().integrationActionJobs.update(terminal.id, { status: "failed" })
    await getDb().integrationActionJobs.delete(missing.id)
    await getDb().integrationActionJobs.update(held.id, { status: "awaiting_approval" })
    expect(await drainIntegrationActionJobs()).toEqual([])
    for (const [id, status] of [
      [terminal.id, "failed"],
      [missing.id, "cancelled"],
      [held.id, "running"],
    ])
      expect(await getDb().executionRuns.get(`execution:job:integration:${id}`)).toMatchObject({
        status,
      })
  })

  it("does not create a live execution when a legacy terminal job is explicitly run", async () => {
    const account = await setup()
    const job = await queue(account.id)
    await updateIntegrationActionJob(job.id, { status: "failed" })
    await runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    expect(await getDb().executionRuns.get(`execution:job:integration:${job.id}`)).toBeUndefined()
  })
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    const actualDb = jest.requireActual("@/lib/db/integrations")
    jest
      .mocked(cancelIntegrationActionJobRecord)
      .mockReset()
      .mockImplementation(actualDb.cancelIntegrationActionJobRecord)
    jest
      .mocked(updateIntegrationActionJob)
      .mockReset()
      .mockImplementation(actualDb.updateIntegrationActionJob)
    jest.mocked(liveQuery).mockReset().mockImplementation(jest.requireActual("dexie").liveQuery)
    outboundSettings = { agentPermissions: {} }
    jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(true)
    jest.mocked(configuredGithubHosts).mockReset().mockResolvedValue([])
    jest.mocked(pushHeldIntegrationJob).mockClear()
    jest.mocked(withdrawHeldIntegrationJob).mockClear()
    jest.mocked(botBinding.assertBotIntegrationAction).mockReset()
    await restoreDb()
    __resetIntegrationRegistryForTesting()
    setIntegrationAuthenticatedRequestExecutorForTesting(async <T>() => ({
      status: 200,
      headers: {},
      data: { ok: true } as T,
    }))
  })

  afterEach(() => {
    releasePluginRuntimeWork("example-delivery")
    invalidateBootCapability("plugin-runtime")
    jest
      .mocked(detectPlatform)
      .mockImplementation(jest.requireActual("@/lib/platform/detect").detectPlatform)
    jest.useRealTimers()
    jest.restoreAllMocks()
    setIntegrationAuthenticatedRequestExecutorForTesting()
    setGithubIssueLoopExecutorForTesting()
    setGithubIssueLoopDesktopHostAvailableForTesting()
  })

  // Creation stamps the provider owner; a test that registers the provider
  // after creating the account stamps it the same way.
  const stampProviderOwner = (accountId: string, owner: string | null) =>
    getDb().integrationAccounts.update(accountId, { providerOwnerPluginId: owner })

  async function setup(
    updateHandler: (
      input: Record<string, unknown>,
      context: IntegrationActionHandlerContext
    ) => Promise<unknown> = async (input) => ({
      updated: input.issueId,
    }),
    allowedOrigins = ["https://api.example.test"],
    idempotency: "required" | "supported" = "required",
    providerId = "example-oauth",
    timeoutMs?: number
  ) {
    registerIntegrationDefinitions({
      pluginId: "example-delivery",
      definitions: [
        {
          id: "example",
          label: "Example",
          authStrategies: [
            {
              id: "oauth",
              type: "oauth2",
              label: "OAuth",
              providerId,
            },
          ],
          resourceKinds: ["issue"],
          eventTypes: [],
          actions: [
            {
              id: "issue.read",
              label: "Read issue",
              handler: "readIssue",
              inputSchema: { type: "object" },
              risk: "read",
              idempotency: "supported",
            },
            {
              id: "issue.update",
              label: "Update issue",
              handler: "updateIssue",
              inputSchema: { type: "object" },
              risk: "write",
              idempotency,
              timeoutMs,
            },
            {
              id: "issue.delete",
              label: "Delete issue",
              handler: "deleteIssue",
              inputSchema: { type: "object" },
              risk: "destructive",
              idempotency: "none",
            },
          ],
          allowedOrigins,
        },
      ],
      handlers: {
        "example:issue.read": async (_input, context) =>
          context.authenticatedRequest("https://api.example.test/issues/1"),
        "example:issue.update": updateHandler,
        "example:issue.delete": async () => ({ deleted: true }),
      },
    })
    const account = await createIntegrationAccount("example-delivery", {
      integrationId: "example",
      providerId,
      authSessionId: "opaque",
      remoteAccountId: "acct",
      label: "Example account",
    })
    return account
  }

  it("keeps a deferred plugin handler inside its Host job execution until settlement", async () => {
    let expected = ""
    const account = await setup(async () => {
      await Promise.resolve()
      expect(pluginExecutionContext("example-delivery")?.executionRunId).toBe(expected)
      return {}
    })
    const job = await queue(account.id)
    expected = `execution:job:integration:${job.id}`
    await expect(
      runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    ).resolves.toMatchObject({ status: "succeeded" })
    expect(pluginExecutionContext("example-delivery")).toBeUndefined()
    expect(await getDb().executionRuns.get(expected)).toMatchObject({ status: "completed" })
  })

  it("preserves the requested connection ref and refuses a changed account binding before transport", async () => {
    const account = await setup()
    setIntegrationAuthenticatedRequestExecutorForTesting()
    await expect(
      authenticatedIntegrationRequest(
        "example-delivery",
        account.id,
        "https://api.example.test/issues/1",
        {
          connectionRef:
            "different-ref" as import("@cognia/plugin-contract/types/plugin/plugin-auth").AuthConnectionRef,
        }
      )
    ).rejects.toMatchObject({
      name: "ConnectionUnavailableError",
      reason: "connection-binding-changed",
    })
  })

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  it.each([
    [401, undefined, "needs-reauth", "degraded", "api-key", "{}"],
    [401, "refresh", "connected", "degraded", "oauth-pkce", "{}"],
    [403, undefined, "connected", "degraded", "api-key", "{}"],
    [200, undefined, "connected", "healthy", "api-key", "{}"],
    [401, undefined, "connected", "degraded", "oauth-pkce", "{}"],
    [401, undefined, "needs-reauth", "degraded", "api-key", "invalid-json"],
    [503, undefined, "connected", "degraded", "api-key", "invalid-json"],
    [200, undefined, "connected", "healthy", "api-key", ""],
    [
      200,
      undefined,
      "connected",
      "unknown",
      "api-key",
      JSON.stringify({ ok: false, error: "invalid_arguments" }),
      "https://slack.com/api/conversations.list",
    ],
  ] as const)(
    "HTTP %s with refresh lineage %s preserves health and sets %s",
    async (
      status,
      refreshToken,
      expected,
      health,
      authMethod,
      body,
      url: string = "https://api.example.test/issues/1"
    ) => {
      const account = await setup(undefined, [new URL(url).origin])
      const provider = {
        id: account.providerId,
        label: "Key provider",
        pluginId: "example-delivery",
        getSessions: async () => [],
        createSession: jest.fn(),
        removeSession: jest.fn(),
        refresh: jest.fn(),
        describe: async () => ({
          issuer: "https://api.example.test",
          clientId: "key",
          principal: { id: "person", kind: "user" as const },
          accountLabel: "Key account",
          scopes: [],
        }),
      }
      const dispose = registerAuthenticationProvider(provider)
      await stampProviderOwner(account.id, provider.pluginId)
      const values = new Map<string, string>()
      const lock: typeof import("@/lib/plugin/auth/connection-credentials").withAuthLock = (
        name,
        task
      ) => withNamedLock(name, task, { mode: "in-process" })
      const manager = new AuthConnectionManager({
        credentials: new ConnectionCredentialStore(
          new HostAuthSecrets("test", {
            native: false,
            lock,
            store: {
              load: async (key) => values.get(key) ?? null,
              save: async (key, value) => {
                values.set(key, value)
              },
              delete: async (key) => {
                values.delete(key)
              },
              isPersistent: () => true,
            },
          })
        ),
        lock,
        providerIdentity: async () => ({
          providerId: provider.id,
          ownerPluginId: provider.pluginId,
          publisher: null,
          contractMajor: 1,
        }),
      })
      jest.mocked(getConnectionManager).mockReturnValue(manager)
      const ref = await manager.createConnectionFromCredentials(
        provider,
        {
          accessToken: "key-secret",
          refreshToken,
          scopes: [],
        },
        { authMethod }
      )
      await getDb().integrationAccounts.update(account.id, { connectionId: ref })
      setIntegrationAuthenticatedRequestExecutorForTesting()
      const fetchMock = jest
        .spyOn(global, "fetch")
        .mockResolvedValue(
          new Response(body, { status, headers: { "content-type": "application/json" } })
        )
      try {
        const pending = authenticatedIntegrationRequest("example-delivery", account.id, url)
        if (body === "invalid-json") await expect(pending).rejects.toBeInstanceOf(SyntaxError)
        else if (body === "") await expect(pending).resolves.toMatchObject({ status, data: "" })
        else await expect(pending).resolves.toMatchObject({ status })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe(
          "Bearer key-secret"
        )
        expect(await getDb().authConnections.get(ref)).toMatchObject({ status: expected })
        expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({ health })
        expect(provider.refresh).not.toHaveBeenCalled()
      } finally {
        dispose()
        jest
          .mocked(getConnectionManager)
          .mockImplementation(
            jest.requireActual("@/lib/plugin/auth/connection-manager").getConnectionManager
          )
      }
    }
  )

  async function queue(accountId: string, actionId = "issue.update") {
    return enqueueIntegrationActionJob({
      pluginId: "example-delivery",
      integrationId: "example",
      accountId,
      actionId,
      input: {},
      status: "queued",
      risk: "write",
      attempts: 0,
      maxAttempts: 5,
      idempotencyKey: "once",
      source: "manual",
    })
  }

  it("access teardown aborts an in-flight executor and cancels only the affected account", async () => {
    const entered = deferred<IntegrationActionHandlerContext>()
    const release = deferred<void>()
    const account = await setup(async (_input, context) => {
      entered.resolve(context)
      await release.promise
      return {}
    })
    const active = await queue(account.id)
    const other = await queue("other-account")
    const execution = runIntegrationActionJob(active.id, { localAuthorization: LOCAL_PERSON_RUN })
    const context = await entered.promise
    await cancelIntegrationActionJobsForAccounts([account.id])
    expect(context.signal.aborted).toBe(true)
    release.resolve()
    expect(await execution).toMatchObject({ status: "cancelled" })
    expect(await getIntegrationActionJob(other.id)).toMatchObject({ status: "queued" })
  })

  it("claims one queued job once when two executors race", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const job = await queue(account.id)
    await Promise.all([
      runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN }),
      runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN }),
    ])
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await getIntegrationActionJob(job.id)).toMatchObject({
      status: "succeeded",
      attempts: 1,
    })
  })

  function replacementIntegration(pluginId: string, integrationId: string) {
    const { definition } = getRegisteredIntegration(pluginId, integrationId)!
    const handler = jest.fn(async () => ({ updated: true }))
    const register = () =>
      registerIntegrationDefinitions({
        pluginId,
        definitions: [definition],
        handlers: Object.fromEntries(
          definition.actions.map(({ id }) => [`${integrationId}:${id}`, handler])
        ),
      })
    return { handler, register }
  }

  it.each(["headless", "web"] as const)(
    "runs a %s job without the desktop plugin boot signal",
    async (platform) => {
      jest.mocked(detectPlatform).mockReturnValue(platform)
      const account = await setup()
      const job = await queue(account.id)
      expect(await drained()).toMatchObject([{ id: job.id, status: "succeeded", attempts: 1 }])
    }
  )

  it("waits for a renderer that has explicitly started plugin registration", async () => {
    const account = await setup()
    const job = await queue(account.id)
    const initial = window.__cogniaPluginRuntimeReady
    try {
      window.__cogniaPluginRuntimeReady = false
      expect(await runIntegrationActionJob(job.id)).toEqual(job)
      expect(await drainIntegrationActionJobs()).toEqual([])
      markBootCapabilityReady("plugin-runtime")
      expect(await drained()).toMatchObject([{ id: job.id, status: "succeeded", attempts: 1 }])
    } finally {
      window.__cogniaPluginRuntimeReady = initial
    }
  })

  it("waits for desktop registration after reopening the same database with a new epoch", async () => {
    const account = await setup()
    const job = await queue(account.id)
    const { handler, register } = replacementIntegration(job.pluginId, job.integrationId)
    const missing = await enqueueIntegrationActionJob({
      ...job,
      pluginId: "uninstalled",
      idempotencyKey: "missing",
      status: "retry_wait",
      attempts: 1,
      nextAttemptAt: new Date(0).toISOString(),
    })
    const before = captureDatabaseScope()
    markBootCapabilityReady("plugin-runtime")
    detachPluginRuntimeWork(job.pluginId, before, false)
    unregisterIntegrationsByPlugin(job.pluginId)
    invalidateBootCapability("plugin-runtime")
    __resetDbForTesting()
    const reopened = getDb()
    __markEmptyDbSeededForTesting()
    await reopened.open()
    expect(captureDatabaseScope().databaseName).toBe(before.databaseName)
    expect(before.isActive()).toBe(false)
    expect(isPluginRuntimeDetached(job.pluginId)).toBe(false)
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    const attempted = await drainIntegrationActionJobs()
    expect(await getIntegrationActionJob(job.id)).toEqual(job)
    expect(attempted).toEqual([])
    expect(await runIntegrationActionJob(job.id)).toEqual(job)
    expect(await getIntegrationActionJob(missing.id)).toEqual(missing)

    register()
    expect(await drainIntegrationActionJobs()).toEqual([])
    markBootCapabilityReady("plugin-runtime")
    expect(await drained()).toMatchObject([
      { id: missing.id, status: "failed", attempts: 2 },
      { id: job.id, status: "succeeded", attempts: 1 },
    ])
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("defers a desktop lease if the owner loses plugin readiness during the write", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const job = await queue(account.id)
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    markBootCapabilityReady("plugin-runtime")
    const table = getDb().integrationActionJobs
    const invalidate = () => invalidateBootCapability("plugin-runtime")
    table.hook("updating", invalidate)
    try {
      await drainIntegrationActionJobs()
    } finally {
      table.hook("updating").unsubscribe(invalidate)
    }
    expect(await getIntegrationActionJob(job.id)).toEqual(job)
    expect(handler).not.toHaveBeenCalled()
    markBootCapabilityReady("plugin-runtime")
    expect(await drained()).toMatchObject([{ id: job.id, status: "succeeded", attempts: 1 }])
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("drains queued jobs and due retries only after the replacement runtime commits", async () => {
    const account = await setup()
    const queued = await queue(account.id)
    const retry = await enqueueIntegrationActionJob({
      ...queued,
      idempotencyKey: "retry",
      status: "retry_wait",
      attempts: 2,
      nextAttemptAt: new Date(0).toISOString(),
      error: "busy",
    })
    const missing = await enqueueIntegrationActionJob({
      ...queued,
      idempotencyKey: "missing",
      pluginId: "uninstalled",
    })
    const { pluginId, integrationId } = queued
    const { handler, register } = replacementIntegration(pluginId, integrationId)
    detachPluginRuntimeWork(pluginId, captureDatabaseScope(), false)
    unregisterIntegrationsByPlugin(pluginId)
    const attempted = await drainIntegrationActionJobs()
    expect(await getIntegrationActionJob(queued.id)).toEqual(queued)
    expect(await getIntegrationActionJob(retry.id)).toEqual(retry)
    expect(attempted).toEqual([missing.id])
    expect(await getIntegrationActionJob(missing.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      error: 'Integration action "issue.update" is unavailable',
    })
    expect(await runIntegrationActionJob(queued.id)).toEqual(queued)
    expect(
      await getDb().executionRuns.get(`execution:job:integration:${queued.id}`)
    ).toBeUndefined()

    register()
    expect(await drainIntegrationActionJobs()).toEqual([])
    expect(handler).not.toHaveBeenCalled()
    releasePluginRuntimeWork(pluginId)
    expect(await drained()).toMatchObject([
      { id: retry.id, status: "succeeded", attempts: 3 },
      { id: queued.id, status: "succeeded", attempts: 1 },
    ])
    expect(await drainIntegrationActionJobs()).toEqual([])
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it("leaves the job intact when the plugin detaches during the lease write", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const job = await queue(account.id)
    const table = getDb().integrationActionJobs
    const detach = jest.fn(() =>
      detachPluginRuntimeWork(job.pluginId, captureDatabaseScope(), false)
    )
    table.hook("updating", detach)
    try {
      await drainIntegrationActionJobs()
    } finally {
      table.hook("updating").unsubscribe(detach)
    }
    expect(detach).toHaveBeenCalled()
    expect(await getIntegrationActionJob(job.id)).toEqual(job)
    expect(handler).not.toHaveBeenCalled()
    releasePluginRuntimeWork(job.pluginId)
    expect(await drained()).toMatchObject([{ id: job.id, status: "succeeded", attempts: 1 }])
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("settles uncertain writes while detached and reclaims only the undispatched lease on return", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const job = await queue(account.id)
    const expired = (await claimIntegrationActionJob(
      job.id,
      { owner: "old-window", leaseMs: 1000 },
      Date.now() - 2000
    ))!
    const sent = await enqueueIntegrationActionJob({
      ...expired,
      idempotencyKey: "sent",
      claimToken: "sent",
      remoteWriteStartedAt: expired.updatedAt,
    })
    const retry = await enqueueIntegrationActionJob({
      ...job,
      idempotencyKey: "unknown-retry",
      status: "retry_wait",
      attempts: 1,
      remoteOutcome: "unknown",
      nextAttemptAt: expired.updatedAt,
    })
    detachPluginRuntimeWork(job.pluginId, captureDatabaseScope(), false)
    expect(await drained()).toMatchObject([
      { id: sent.id, status: "cancelled", attempts: 1, remoteOutcome: "unknown" },
      { id: retry.id, status: "failed", attempts: 1, remoteOutcome: "unknown" },
    ])
    expect(await getIntegrationActionJob(job.id)).toEqual(expired)
    expect(handler).not.toHaveBeenCalled()
    releasePluginRuntimeWork(job.pluginId)
    expect(await drained()).toMatchObject([{ id: job.id, status: "succeeded", attempts: 2 }])
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("gives up the slots of handlers that ignore their signal, and lets them send nothing more", async () => {
    const release = deferred<void>()
    const late: Array<Promise<unknown>> = []
    const entered: string[] = []
    const account = await setup(async (_input, context) => {
      entered.push(context.jobId)
      if (entered.length > 4)
        return context.authenticatedRequest("https://api.example.test/issues", { method: "POST" })
      await release.promise
      const sent = context.authenticatedRequest("https://api.example.test/issues", {
        method: "POST",
      })
      late.push(sent.catch((error: Error) => error.message))
      await sent
      return { updated: true }
    })
    const request = jest.fn()
    setIntegrationAuthenticatedRequestExecutorForTesting(async <T>() => {
      request()
      return { status: 200, headers: {}, data: {} as T }
    })
    const jobs: string[] = []
    for (let index = 0; index < 5; index += 1) {
      const job = await queue(account.id)
      await getDb().integrationActionJobs.update(job.id, { idempotencyKey: undefined })
      jobs.push(job.id)
    }
    const drain = drainIntegrationActionJobs()
    while (entered.length < 4) await new Promise((resolve) => setTimeout(resolve, 5))
    const stuck = [...entered]
    for (const id of stuck) await cancelIntegrationActionJob(id)
    // The drain ends although none of the four handlers has returned.
    await drain
    const [fifth] = jobs.filter((id) => !stuck.includes(id))
    expect(await getIntegrationActionJob(fifth)).toMatchObject({ status: "succeeded" })
    expect(request).toHaveBeenCalledTimes(1)

    release.resolve()
    while (late.length < 4) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await Promise.all(late)).toEqual(Array(4).fill("Action cancelled or timed out"))
    expect(request).toHaveBeenCalledTimes(1)
    for (const id of stuck)
      expect(await getIntegrationActionJob(id)).toMatchObject({ status: "cancelled" })
  })

  it("stops a request by its own signal as well as by the job's", async () => {
    const seen: Array<AbortSignal | undefined> = []
    setIntegrationAuthenticatedRequestExecutorForTesting(
      async <T>(
        _plugin: string,
        _account: string,
        _url: string,
        init?: { signal?: AbortSignal }
      ) => {
        seen.push(init?.signal)
        return new Promise<{ status: number; headers: Record<string, string>; data: T }>(
          (_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
        )
      }
    )
    const url = "https://api.example.test/issues/1"
    const account = await setup(async (_input, context) => {
      const already = AbortSignal.abort(new Error("not wanted"))
      await expect(context.authenticatedRequest(url, { signal: already })).rejects.toThrow(
        "not wanted"
      )
      expect(seen).toHaveLength(0)

      const own = new AbortController()
      const sent = context.authenticatedRequest(url, { signal: own.signal })
      while (!seen.length) await new Promise((resolve) => setTimeout(resolve, 1))
      own.abort(new Error("took too long"))
      await expect(sent).rejects.toThrow("took too long")
      // Only the request ended: the job goes on.
      expect(context.signal.aborted).toBe(false)
      return { updated: true }
    })
    const job = await queue(account.id)
    expect(
      await runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    ).toMatchObject({ status: "succeeded" })
  })

  describe("a caller that is stopped", () => {
    const workflow = (signal: AbortSignal) =>
      ({ kind: "workflow", workflowId: "wf_1", runId: "wr_1", signal }) as const
    const update = (accountId: string, key: string) => ({
      integrationId: "example",
      accountId,
      actionId: "issue.update",
      input: { issueId: "EX-1" },
      idempotencyKey: key,
    })
    beforeEach(async () => {
      await startToolExecutionRun(undefined, {
        runId: "execution:workflow:wr_1",
        automation: "schedule",
      })
    })

    it("starts nothing, and cancels the job it was waiting for", async () => {
      const entered = deferred<AbortSignal>()
      const release = deferred<void>()
      const account = await setup(async (_input, context) => {
        entered.resolve(context.signal)
        await release.promise
      })
      await expect(
        executeIntegrationAction(
          "example-delivery",
          update(account.id, "before"),
          workflow(AbortSignal.abort(new Error("run stopped")))
        )
      ).rejects.toThrow("run stopped")
      expect(await getDb().integrationActionJobs.count()).toBe(0)

      const run = new AbortController()
      const waiting = await executeIntegrationAction(
        "example-delivery",
        update(account.id, "during"),
        workflow(run.signal)
      )
      expect(waiting).toMatchObject({ status: "awaiting_approval" })
      const running = approveIntegrationActionJob(waiting.id, { signal: run.signal })
      const jobSignal = await entered.promise
      run.abort(new Error("run stopped"))
      expect(await running).toMatchObject({ status: "cancelled" })
      expect(jobSignal.aborted).toBe(true)
      release.resolve()
    })

    it("cancels a job that waits for a person, unless the run only moved elsewhere", async () => {
      const handler = jest.fn(async () => ({ updated: true }))
      const account = await setup(handler)
      const waiting = (key: string) =>
        executeIntegrationAction(
          "example-delivery",
          update(account.id, key),
          workflow(new AbortController().signal)
        )
      const stopped = await waiting("stopped")
      const run = new AbortController()
      const ended = finishedIntegrationActionJob(stopped.id, run.signal)
      run.abort(new Error("run stopped"))
      expect(await ended).toMatchObject({ id: stopped.id, status: "cancelled" })

      const moved = await waiting("moved")
      const lease = new AbortController()
      const left = finishedIntegrationActionJob(moved.id, lease.signal)
      lease.abort(new WorkflowLeaseLostError())
      await expect(left).rejects.toBeInstanceOf(WorkflowLeaseLostError)
      expect(await getIntegrationActionJob(moved.id)).toMatchObject({
        status: "awaiting_approval",
      })

      // The next executor waits for the same job and gets its result.
      const next = finishedIntegrationActionJob(moved.id, new AbortController().signal)
      await approveIntegrationActionJob(moved.id)
      expect(await next).toMatchObject({ id: moved.id, status: "succeeded" })
      expect(handler).toHaveBeenCalledTimes(1)
    })
  })

  it("keeps cancellation terminal when a handler ignores abort and resolves late", async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const account = await setup(async () => {
      entered.resolve()
      await release.promise
      return { updated: true }
    })
    const job = await queue(account.id)
    const execution = runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    await entered.promise
    await cancelIntegrationActionJob(job.id)
    release.resolve()
    expect(await execution).toMatchObject({ status: "cancelled" })
    expect(await getIntegrationActionJob(job.id)).toMatchObject({ status: "cancelled" })
    expect(
      await getDb()
        .integrationAudit.filter((entry) => entry.outcome === "succeeded")
        .count()
    ).toBe(0)
  })

  it.each([false, true])(
    "persists timeout cancellation under the active claim before the handler settles (dispatched=%s)",
    async (dispatchWrite) => {
      const entered = deferred<IntegrationActionHandlerContext>()
      const dispatched = deferred<void>()
      const release = deferred<void>()
      const account = await setup(
        async (_input, context) => {
          entered.resolve(context)
          if (dispatchWrite) {
            return context.authenticatedRequest("https://api.example.test/issues", {
              method: "POST",
            })
          }
          await release.promise
          return { updated: true }
        },
        ["https://api.example.test"],
        "required",
        "example-oauth",
        1000
      )
      const request = jest.fn()
      setIntegrationAuthenticatedRequestExecutorForTesting(async <T>() => {
        request()
        dispatched.resolve()
        await release.promise
        return { status: 200, headers: {}, data: { ok: true } as T }
      })
      const job = await queue(account.id)
      // IndexedDB still needs its real task/microtask scheduling while the action clock is controlled.
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
      const execution = runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
      let settled = false
      void execution.then(() => {
        settled = true
      })
      try {
        const context = await entered.promise
        if (dispatchWrite) await dispatched.promise
        const claimed = await getIntegrationActionJob(job.id)
        expect(claimed).toMatchObject({ status: "running", claimToken: expect.any(String) })
        expect(claimed?.remoteWriteStartedAt).toEqual(dispatchWrite ? expect.any(String) : null)
        expect(request).toHaveBeenCalledTimes(dispatchWrite ? 1 : 0)

        await jest.advanceTimersByTimeAsync(999)
        expect(context.signal.aborted).toBe(false)
        expect(cancelIntegrationActionJobRecord).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)
        expect(context.signal.aborted).toBe(true)
        for (const call of jest.mocked(cancelIntegrationActionJobRecord).mock.calls)
          expect(call).toEqual([
            job.id,
            { error: "Action cancelled or timed out" },
            claimed!.claimToken,
          ])
        await jest.mocked(cancelIntegrationActionJobRecord).mock.results[0].value
        // The job ends here; the handler it left behind is still waiting.
        await expect(execution).resolves.toMatchObject({ status: "cancelled" })
        expect(settled).toBe(true)
        const cancelled = await getIntegrationActionJob(job.id)
        expect(cancelled).toMatchObject({
          status: "cancelled",
          error: "Action cancelled or timed out",
        })
        expect(cancelled?.remoteOutcome).toBe(dispatchWrite ? "unknown" : undefined)
        const audit = await getDb()
          .integrationAudit.where("kind")
          .equals("action.issue.update.cancelled")
          .first()
        expect(audit?.detail?.remoteOutcome).toBe(dispatchWrite ? "unknown" : undefined)
      } finally {
        release.resolve()
        await execution
        jest.useRealTimers()
      }
      expect(await getIntegrationActionJob(job.id)).toMatchObject({ status: "cancelled" })
    }
  )

  it("cancels the active claim if the live job watch errors", async () => {
    const entered = deferred<IntegrationActionHandlerContext>()
    const release = deferred<void>()
    const account = await setup(async (_input, context) => {
      entered.resolve(context)
      await release.promise
      return { updated: true }
    })
    const unsubscribe = jest.fn()
    let failWatch!: (error: unknown) => void
    const subscribe = jest.fn((observer: { error: (error: unknown) => void }) => {
      failWatch = observer.error
      return { unsubscribe }
    })
    jest
      .mocked(liveQuery)
      .mockReturnValueOnce({ subscribe } as unknown as ReturnType<typeof liveQuery>)
    const job = await queue(account.id)
    const execution = runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    try {
      const context = await entered.promise
      const claimed = await getIntegrationActionJob(job.id)
      expect(subscribe).toHaveBeenCalledTimes(1)
      failWatch(new Error("Watch failed"))
      expect(context.signal.aborted).toBe(true)
      expect(cancelIntegrationActionJobRecord).toHaveBeenCalledWith(
        job.id,
        { error: "Execution lease could not be verified" },
        claimed!.claimToken
      )
      await jest.mocked(cancelIntegrationActionJobRecord).mock.results[0].value
      expect(await getIntegrationActionJob(job.id)).toMatchObject({
        status: "cancelled",
        error: "Execution lease could not be verified",
      })
    } finally {
      release.resolve()
      await execution
    }
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(await getIntegrationActionJob(job.id)).toMatchObject({
      status: "cancelled",
      error: "Execution lease could not be verified",
    })
  })

  /** An installation that may write: its key belongs to nobody, so no run needs a person's say. */
  async function withGithubApp(
    options: GithubPluginOptions,
    task: (account: IntegrationAccountRow) => Promise<void>
  ) {
    const github = scriptedGithubApp({ 42: { owner: "acme", permissions: { issues: "write" } } })
    const host = installGithubHost({ fetch: github.fetch as typeof globalThis.fetch })
    // Another test's manager may hold this database already, with its own store.
    const manager = new AuthConnectionManager()
    jest.mocked(getConnectionManager).mockReturnValue(manager)
    try {
      installGithubPlugin(options)
      const account = await connectScriptedApp(github)
      await setGithubAccess(account, "full")
      await task(account)
    } finally {
      jest
        .mocked(getConnectionManager)
        .mockImplementation(
          jest.requireActual("@/lib/plugin/auth/connection-manager").getConnectionManager
        )
      host.dispose()
    }
  }

  it.each(["GET", "POST"])(
    "passes the signal to fetch and records ambiguity only for writes (%s)",
    async (method) => {
      const dispatched = deferred<AbortSignal | null | undefined>()
      const response = deferred<Response>()
      let handlerSignal: AbortSignal | undefined
      const createIssue: IntegrationActionHandler = async (_input, context) => {
        handlerSignal = context.signal
        return context.authenticatedRequest("https://api.github.com/repos/acme/app/issues", {
          method,
        })
      }
      setIntegrationAuthenticatedRequestExecutorForTesting()
      const originalFetch = global.fetch
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        dispatched.resolve(init?.signal)
        return response.promise
      })
      global.fetch = fetchMock
      try {
        await withGithubApp({ handlers: { createIssue } }, async (account) => {
          const job = await enqueueIntegrationActionJob({
            pluginId: account.pluginId,
            integrationId: account.integrationId,
            accountId: account.id,
            actionId: "createIssue",
            input: {},
            status: "queued",
            risk: "write",
            attempts: 0,
            maxAttempts: 5,
            idempotencyKey: "once",
            source: "manual",
          })
          const execution = runIntegrationActionJob(job.id, {
            localAuthorization: LOCAL_PERSON_RUN,
          })
          const signal = await dispatched.promise
          expect(signal).toBe(handlerSignal)
          expect(signal?.aborted).toBe(false)
          const cancelled = await cancelIntegrationActionJob(job.id)
          expect(signal?.aborted).toBe(true)
          expect(cancelled.remoteOutcome).toBe(method === "POST" ? "unknown" : undefined)
          response.resolve({
            status: 200,
            headers: new Headers(),
            text: async () => "ok",
          } as Response)
          expect(await execution).toMatchObject({ status: "cancelled" })
          const audit = await getDb()
            .integrationAudit.where("kind")
            .equals("action.createIssue.cancelled")
            .first()
          expect(audit?.detail?.remoteOutcome).toBe(method === "POST" ? "unknown" : undefined)
          expect(fetchMock).toHaveBeenCalledTimes(1)
        })
      } finally {
        global.fetch = originalFetch
      }
    }
  )

  it("aborts running work on unregister; disable cancels queued and held work", async () => {
    const entered = deferred<IntegrationActionHandlerContext>()
    const release = deferred<void>()
    const handler = jest.fn(async (_input, context: IntegrationActionHandlerContext) => {
      entered.resolve(context)
      await release.promise
      await expect(
        context.authenticatedRequest("https://api.example.test/issues", { method: "POST" })
      ).rejects.toThrow(/cancelled|claim/)
      return { updated: true }
    })
    const account = await setup(handler)
    const active = await queue(account.id)
    const queued = await enqueueIntegrationActionJob({ ...active, idempotencyKey: "queued" })
    const held = await enqueueIntegrationActionJob({
      ...active,
      idempotencyKey: "held",
      status: "awaiting_approval",
    })
    const unrelated = await enqueueIntegrationActionJob({
      ...active,
      pluginId: "other",
      idempotencyKey: "other",
    })
    const execution = runIntegrationActionJob(active.id, { localAuthorization: LOCAL_PERSON_RUN })
    const context = await entered.promise
    unregisterIntegrationsByPlugin("example-delivery")
    expect(context.signal.aborted).toBe(true)
    release.resolve()
    expect(await execution).toMatchObject({ status: "cancelled" })
    // Unregister also runs on every re-activation, so the durable queue survives it.
    expect(await getIntegrationActionJob(queued.id)).toMatchObject({ status: "queued" })
    expect(await getIntegrationActionJob(held.id)).toMatchObject({ status: "awaiting_approval" })
    // Disabling the plugin (manager.cancelIntegrationJobsOnDisable) cancels the rest.
    await cancelIntegrationActionJobsByPlugin("example-delivery")
    expect(await getIntegrationActionJob(queued.id)).toMatchObject({ status: "cancelled" })
    expect(await getIntegrationActionJob(held.id)).toMatchObject({ status: "cancelled" })
    expect(await getIntegrationActionJob(unrelated.id)).toMatchObject({ status: "queued" })
  })

  it("observes cancellation persisted by another window and aborts its in-flight request", async () => {
    const dispatched = deferred<AbortSignal>()
    setIntegrationAuthenticatedRequestExecutorForTesting(
      async (_pluginId, _accountId, _input, init) => {
        const signal = init!.signal!
        dispatched.resolve(signal)
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("Request aborted")), {
            once: true,
          })
        })
      }
    )
    const account = await setup(async (_input, context) =>
      context.authenticatedRequest("https://api.example.test/issues")
    )
    const job = await queue(account.id)
    const execution = runIntegrationActionJob(job.id, { localAuthorization: LOCAL_PERSON_RUN })
    const signal = await dispatched.promise
    await cancelIntegrationActionJobRecord(job.id)
    expect(await execution).toMatchObject({ status: "cancelled" })
    expect(signal.aborted).toBe(true)
  })

  it("does not replay an expired non-idempotent job", async () => {
    const account = await setup()
    const job = await queue(account.id, "issue.delete")
    await startJobExecutionRun(`integration:${job.id}`)
    await getDb().integrationActionJobs.update(job.id, {
      status: "running",
      claimToken: "crashed",
      claimOwner: "old-window",
      claimLeaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    })
    const [recovered] = await drained()
    expect(recovered).toMatchObject({ status: "cancelled", remoteOutcome: "unknown", attempts: 0 })
    expect(await getDb().executionRuns.get(`execution:job:integration:${job.id}`)).toMatchObject({
      status: "cancelled",
    })
    expect(
      await getDb().integrationAudit.where("kind").equals("action.issue.delete.cancelled").first()
    ).toMatchObject({ detail: { jobId: job.id, remoteOutcome: "unknown" } })
  })

  it.each(["supported", "required"] as const)(
    "review regression: never replays an expired dispatched write with idempotency %s",
    async (idempotency) => {
      const handler = jest.fn(async () => ({ updated: true }))
      const account = await setup(handler, ["https://api.example.test"], idempotency)
      const job = await queue(account.id)
      await getDb().integrationActionJobs.update(job.id, {
        status: "running",
        claimToken: "crashed",
        claimOwner: "old-window",
        claimLeaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        remoteWriteStartedAt: new Date().toISOString(),
      })
      const [recovered] = await drained()
      expect(recovered).toMatchObject({ status: "cancelled", remoteOutcome: "unknown" })
      expect(handler).not.toHaveBeenCalled()
    }
  )

  it.each(["issue.delete", "issue.read"])(
    "fault injection: runner B respects runner A's lease and recovers %s safely",
    async (actionId) => {
      const account = await setup()
      const job = await queue(account.id, actionId)
      const now = Date.now()
      const clock = jest.spyOn(Date, "now").mockReturnValue(now)
      const remote = jest.fn(async <T>() => ({ status: 200, headers: {}, data: { ok: true } as T }))
      setIntegrationAuthenticatedRequestExecutorForTesting(remote as never)
      try {
        const first = (await claimIntegrationActionJob(
          job.id,
          { owner: "runner-A", leaseMs: 1000 },
          now
        ))!
        if (actionId === "issue.delete")
          await updateIntegrationActionJob(
            job.id,
            { remoteWriteStartedAt: new Date(now).toISOString() },
            { claimToken: first.claimToken }
          )
        clock.mockReturnValue(now + 999)
        expect(await drainIntegrationActionJobs()).toEqual([])
        expect((await getIntegrationActionJob(job.id))?.claimOwner).toBe("runner-A")
        clock.mockReturnValue(now + 1000)
        const [recovered] = await drained()
        expect(recovered).toMatchObject(
          actionId === "issue.delete"
            ? { status: "cancelled", remoteOutcome: "unknown", attempts: 1 }
            : { status: "succeeded", attempts: 2 }
        )
        expect(remote).toHaveBeenCalledTimes(actionId === "issue.read" ? 1 : 0)
        if (actionId === "issue.read") expect(recovered.claimToken).not.toBe(first.claimToken)
        expect(
          await updateIntegrationActionJob(
            job.id,
            { status: "succeeded", output: "late-A" },
            { claimToken: first.claimToken }
          )
        ).toEqual(recovered)
        expect(await drainIntegrationActionJobs()).toEqual([])
      } finally {
        clock.mockRestore()
      }
    }
  )

  it("review regression: recovers an expired claim with no dispatched write exactly once", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const job = await queue(account.id)
    const claimed = await claimIntegrationActionJob(job.id, {
      owner: "old-window",
      leaseMs: 1000,
    })
    await getDb().integrationActionJobs.update(job.id, {
      claimLeaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    })
    await Promise.all([drainIntegrationActionJobs(), drainIntegrationActionJobs()])
    const recovered = await getIntegrationActionJob(job.id)
    expect(recovered).toMatchObject({ status: "succeeded", attempts: 2 })
    expect(recovered?.claimToken).not.toBe(claimed?.claimToken)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("review regression: recovers a non-idempotent action only when no write was dispatched", async () => {
    const account = await setup()
    const job = await queue(account.id, "issue.delete")
    await claimIntegrationActionJob(
      job.id,
      { owner: "old-window", leaseMs: 1000 },
      Date.now() - 2000
    )
    const [recovered] = await drained()
    expect(recovered).toMatchObject({ status: "succeeded", attempts: 2, output: { deleted: true } })
  })

  it("review regression: reserves the account cap before concurrent durable claims", async () => {
    let active = 0
    let peak = 0
    const account = await setup(async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 30))
      active -= 1
      return { updated: true }
    })
    for (let index = 0; index < 9; index++) {
      const job = await queue(account.id)
      await getDb().integrationActionJobs.update(job.id, { idempotencyKey: undefined })
    }
    await drainIntegrationActionJobs()
    expect(peak).toBe(4)
    expect(await getDb().integrationActionJobs.where("status").equals("succeeded").count()).toBe(9)
  })

  it("runs a second account's job while the first account's backlog still waits", async () => {
    const release = deferred<void>()
    const order: string[] = []
    const account = await setup(async (_input, context) => {
      order.push(context.accountId)
      if (context.accountId === account.id) await release.promise
      return { updated: true }
    })
    const other = await createIntegrationAccount("example-delivery", {
      ...account,
      remoteAccountId: "other",
    })
    for (const accountId of [...Array(12).fill(account.id), other.id]) {
      const job = await queue(accountId)
      await getDb().integrationActionJobs.update(job.id, { idempotencyKey: undefined })
    }
    const drain = drainIntegrationActionJobs()
    while (!order.includes(other.id)) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(order.filter((id) => id === account.id)).toHaveLength(4)
    release.resolve()
    expect(await drain).toHaveLength(13)
    expect(order).toHaveLength(13)
  })

  it("review regression: refuses a retained account after its provider owner is replaced", async () => {
    setIntegrationAuthenticatedRequestExecutorForTesting()
    const session = {
      id: "opaque",
      accessToken: "host-secret",
      account: { id: "acct", label: "Account" },
      scopes: [],
    }
    const provider = {
      id: "review-oauth",
      label: "Provider",
      getSessions: jest.fn(async () => [session]),
      createSession: async () => session,
      removeSession: async () => undefined,
    }
    registerAuthenticationProvider({ ...provider, pluginId: "provider-a" })
    const account = await setup(undefined, ["https://api.example.test"], "required", provider.id)
    expect(account).toMatchObject({ providerOwnerPluginId: "provider-a" })
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
    )
    try {
      await authenticatedIntegrationRequest(
        "example-delivery",
        account.id,
        "https://api.example.test/items",
        undefined,
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({
        providerOwnerPluginId: "provider-a",
      })
      releaseAuthProviderOwnership("provider-a")
      const replacement = jest.fn(async () => [session])
      registerAuthenticationProvider({
        ...provider,
        pluginId: "provider-b",
        getSessions: replacement,
      })
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          "https://api.example.test/items",
          undefined,
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/provider.*owner.*changed/i)
      expect(replacement).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({
        providerOwnerPluginId: "provider-a",
        health: "revoked",
        status: { code: "provider-owner-changed", recoveryAction: "reconnect" },
      })
    } finally {
      releaseAuthProviderOwnership("provider-a")
      releaseAuthProviderOwnership("provider-b")
    }
  })

  it("refuses an account without a recorded provider owner and asks for a reconnect", async () => {
    setIntegrationAuthenticatedRequestExecutorForTesting()
    const session = {
      id: "opaque",
      accessToken: "host-secret",
      account: { id: "acct", label: "Account" },
      scopes: [],
    }
    const getSessions = jest.fn(async () => [session])
    registerAuthenticationProvider({
      id: "review-oauth",
      label: "Provider",
      pluginId: "provider-a",
      getSessions,
      createSession: async () => session,
      removeSession: async () => undefined,
    })
    const account = await setup(undefined, ["https://api.example.test"], "required", "review-oauth")
    await getDb().integrationAccounts.update(account.id, { providerOwnerPluginId: undefined })
    const fetchMock = jest.spyOn(global, "fetch")
    try {
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          "https://api.example.test/items",
          undefined,
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/provider.*owner.*changed/i)
      expect(getSessions).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      const stored = await getDb().integrationAccounts.get(account.id)
      expect(stored?.providerOwnerPluginId).toBeUndefined()
      expect(stored).toMatchObject({
        health: "revoked",
        status: { code: "provider-owner-changed", recoveryAction: "reconnect" },
      })
    } finally {
      fetchMock.mockRestore()
      releaseAuthProviderOwnership("provider-a")
    }
  })

  it("queues secondary-window approval for the owner drain without executing there", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const awaiting = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.update",
      input: {},
      idempotencyKey: "owner",
    })
    jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(false)
    expect(await approveIntegrationActionJob(awaiting.id)).toMatchObject({ status: "queued" })
    expect(await drainIntegrationActionJobs()).toEqual([])
    expect(handler).not.toHaveBeenCalled()
    jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(true)
    expect(await drained()).toEqual([expect.objectContaining({ status: "succeeded" })])
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("executes read actions immediately through the host request boundary", async () => {
    const account = await setup()
    const job = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.read",
      input: {},
    })

    expect(job.status).toBe("succeeded")
    expect(job.output).toEqual({ status: 200, headers: {}, data: { ok: true } })
  })

  it("fails closed before an authenticated request can send PII", async () => {
    await expect(
      authenticatedIntegrationRequest(
        "example-delivery",
        "account-1",
        "https://api.example.test/issues",
        { body: JSON.stringify({ email: "person@example.com" }) },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
    ).rejects.toThrow("blocked by the PII gate")
  })

  it("classifies PII refusal without echoing sender metadata", async () => {
    await expect(
      authenticatedIntegrationRequest(
        "example-delivery",
        "account-1",
        "https://api.example.test/issues",
        { headers: { From: "responder@example.com" } },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
    ).rejects.toMatchObject({
      name: "IntegrationPiiPolicyError",
      category: "pii_policy",
      message: expect.not.stringContaining("responder@example.com"),
    })
  })

  it("keeps PagerDuty sender metadata behind approval and stops retrying a PII refusal", async () => {
    const { acknowledgePagerDutyIncident } = await import("@/plugins/pagerduty/src/index")
    const transport = jest.fn()
    setIntegrationAuthenticatedRequestExecutorForTesting(transport)
    const account = await setup(acknowledgePagerDutyIncident, ["https://api.pagerduty.com"])
    const awaiting = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.update",
      input: { incidentId: "P12345", from: "responder@example.com" },
      idempotencyKey: "pagerduty-ack",
    })
    expect(awaiting.status).toBe("awaiting_approval")
    const failed = await approveIntegrationActionJob(awaiting.id)
    expect(failed).toMatchObject({
      status: "failed",
      attempts: 1,
      error: expect.stringContaining("blocked by the PII gate"),
    })
    expect(failed.nextAttemptAt).toBeUndefined()
    const audit = await getDb().integrationAudit.where("kind").equals("action.issue.update").first()
    expect(audit?.detail).toMatchObject({ retryable: false, statusClass: "pii_policy" })
    expect(JSON.stringify(audit)).not.toContain("responder@example.com")
    expect(transport).not.toHaveBeenCalled()
  })

  it("never retries a withheld personal sink as a network failure", async () => {
    const account = await setup(async () => {
      throw new PersonalSinkWithheldError([], "unknown")
    })
    const awaiting = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.update",
      input: {},
      idempotencyKey: "personal-sink-denied",
    })
    const failed = await approveIntegrationActionJob(awaiting.id)
    expect(failed.status).toBe("failed")
    expect(failed.nextAttemptAt).toBeUndefined()
  })

  it("requires host approval before write actions and preserves idempotency", async () => {
    const account = await setup()
    const origin = await startToolExecutionRun("desktop", { localAuthorization: LOCAL_PERSON_RUN })
    const caller = { kind: "tool-call" as const, sessionId: "desktop", executionRunId: origin.id }
    const input = {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.update",
      input: { issueId: "EX-1" },
      idempotencyKey: "workflow-run-1",
    } as const

    const awaiting = await executeIntegrationAction("example-delivery", input, caller)
    const duplicate = await executeIntegrationAction("example-delivery", input, caller)
    expect(awaiting.status).toBe("awaiting_approval")
    expect(duplicate.id).toBe(awaiting.id)

    const approved = await approveIntegrationActionJob(awaiting.id)
    expect(approved).toMatchObject({
      status: "succeeded",
      output: { updated: "EX-1" },
    })
  })

  it.each(["succeeded", "queued"] as const)(
    "round 4: refuses cross-root replay of a personal %s job through the real runner",
    async (status) => {
      const account = await setup(undefined, undefined, "supported", "example-pat")
      const resolveCredential = jest.fn(async () => ({ accessToken: "private-pat" }))
      const disposeProvider = registerAuthenticationProvider({
        id: "example-pat",
        label: "PAT",
        pluginId: "example-delivery",
        getSessions: async () => [
          {
            id: "opaque",
            accessToken: "private-pat",
            account: { id: "acct", label: "Account" },
            scopes: [],
          },
        ],
        resolveRequestCredential: resolveCredential,
        createSession: async () => {
          throw new Error("unused")
        },
        removeSession: async () => {},
      })
      await stampProviderOwner(account.id, "example-delivery")
      const previousFetch = global.fetch
      global.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ privateResult: "owner-only" }), {
            headers: { "content-type": "application/json" },
          })
      ) as typeof fetch
      setIntegrationAuthenticatedRequestExecutorForTesting()
      try {
        const origin = await startToolExecutionRun("desktop", {
          localAuthorization: LOCAL_PERSON_RUN,
        })
        const input = {
          integrationId: "example",
          accountId: account.id,
          actionId: "issue.read",
          input: { issueId: "private" },
          idempotencyKey: "personal-replay",
        }
        const caller = {
          kind: "tool-call" as const,
          sessionId: "desktop",
          executionRunId: origin.id,
        }
        if (status === "queued") jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(false)
        const original = await executeIntegrationAction("example-delivery", input, caller)
        if (status === "succeeded") {
          // A historical 2C-1 completion remains protected on replay, even though
          // 2C-2 now refuses this first opaque HTTP send after credential admission.
          expect(original).toMatchObject({
            status: "failed",
            error: expect.stringContaining("private content"),
          })
          expect(global.fetch).not.toHaveBeenCalled()
          await getDb().integrationActionJobs.update(original.id, {
            status: "succeeded",
            output: { privateResult: "owner-only" },
            error: undefined,
          })
          original.status = "succeeded"
        } else expect(original.status).toBe(status)
        jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(true)
        // A local-person run with a different root is also not this job's caller.
        const outsider = await startToolExecutionRun("desktop", {
          localAuthorization: LOCAL_PERSON_RUN,
        })
        const nonOwner = await startToolExecutionRun("im")
        for (const requester of [
          { ...caller, executionRunId: outsider.id },
          { kind: "tool-call" as const, sessionId: "im", executionRunId: nonOwner.id },
          { ...caller, sessionId: "im" },
          undefined,
          { kind: "person", surface: "settings", localAuthorization: LOCAL_PERSON_RUN } as const,
        ]) {
          await expect(
            executeIntegrationAction("example-delivery", input, requester)
          ).rejects.toThrow(/idempotency.*identity/i)
        }
        for (const changed of [
          { ...input, actionId: "issue.update" },
          { ...input, input: { issueId: "different" } },
        ]) {
          await expect(
            executeIntegrationAction("example-delivery", changed, caller)
          ).rejects.toThrow(/idempotency.*content/i)
        }
        expect(await getIntegrationActionJob(original.id)).toMatchObject({ status })
        expect(await getDb().integrationActionJobs.count()).toBe(1)
        expect(resolveCredential).toHaveBeenCalledTimes(status === "succeeded" ? 1 : 0)
        // A real child keeps the same root even after the originating turn ends.
        const child = await startToolExecutionRun("desktop", { parentRunId: origin.id })
        await finishToolExecutionRun(origin.id)
        await expect(
          executeIntegrationAction("example-delivery", input, {
            ...caller,
            executionRunId: child.id,
          })
        ).resolves.toMatchObject({
          id: original.id,
          status: status === "succeeded" ? "succeeded" : "failed",
        })
        expect(resolveCredential).toHaveBeenCalledTimes(1)
      } finally {
        global.fetch = previousFetch
        disposeProvider()
      }
    }
  )

  it.each(["queued", "retry_wait", "succeeded"] as const)(
    "round 5: the original direct UI operation resumes its %s job without adopting another root",
    async (status) => {
      const account = await setup(async () => {
        if (status === "retry_wait") throw Object.assign(new Error("busy"), { status: 429 })
        return { published: "remote-issue" }
      })
      const input = {
        integrationId: "example",
        accountId: account.id,
        actionId: status === "queued" ? "issue.read" : "issue.update",
        input: { issueId: "local-ui" },
        idempotencyKey: "issue-publish:local-ui:repo",
      }
      const caller = {
        kind: "person",
        surface: "settings",
        localAuthorization: LOCAL_PERSON_RUN,
      } as const
      jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(status !== "queued")
      const enqueued = await executeIntegrationAction("example-delivery", input, caller)
      if (status !== "queued") expect(enqueued.status).toBe("awaiting_approval")
      const original =
        status === "queued" ? enqueued : await approveIntegrationActionJob(enqueued.id)
      expect(original.status).toBe(status)
      const executionId = `execution:job:integration:${original.id}`
      expect(await getDb().executionRuns.get(executionId)).toMatchObject({
        actingIdentity: {
          rootRunId: executionId,
          trigger: "local",
          authorizingPrincipal: { kind: "local-person" },
        },
      })
      const outsider = await startToolExecutionRun("outsider", {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      for (const unverified of [
        undefined,
        { kind: "person", surface: "settings" } as const,
        {
          kind: "person",
          surface: "settings",
          localAuthorization: Symbol("host-local-person-run"),
        } as never,
        { kind: "tool-call", sessionId: "outsider", executionRunId: outsider.id } as const,
      ]) {
        await expect(
          executeIntegrationAction("example-delivery", input, unverified)
        ).rejects.toThrow(/idempotency.*identity/i)
      }
      await expect(
        executeIntegrationAction(
          "example-delivery",
          { ...input, input: { issueId: "changed" } },
          caller
        )
      ).rejects.toThrow(/idempotency.*content/i)
      await expect(
        executeIntegrationAction("example-delivery", input, caller)
      ).resolves.toMatchObject({
        id: original.id,
        status,
        ...(status === "succeeded" ? { output: original.output } : {}),
      })
      expect(await getDb().integrationActionJobs.count()).toBe(1)
    }
  )

  it("round 4: concurrent idempotent callers cannot adopt the winner's identity", async () => {
    const account = await setup()
    jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(false)
    const origins = await Promise.all([
      startToolExecutionRun("local", { localAuthorization: LOCAL_PERSON_RUN }),
      startToolExecutionRun("im"),
    ])
    const results = await Promise.allSettled(
      origins.map((origin) =>
        executeIntegrationAction(
          "example-delivery",
          {
            integrationId: "example",
            accountId: account.id,
            actionId: "issue.read",
            input: {},
            idempotencyKey: "racing-key",
          },
          { kind: "tool-call", sessionId: origin.sessionId, executionRunId: origin.id }
        )
      )
    )
    const winningIndex = results.findIndex((result) => result.status === "fulfilled")
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringMatching(/idempotency.*identity/i) }),
    })
    const jobs = await getDb().integrationActionJobs.toArray()
    expect(jobs).toHaveLength(1)
    expect(
      await getDb().executionRuns.get(`execution:job:integration:${jobs[0]!.id}`)
    ).toMatchObject({ actingIdentity: { rootRunId: origins[winningIndex]!.id } })
  })

  const withIssueLoop = (task: (accountId: string) => Promise<void>) =>
    withGithubApp(
      {
        repositoryWrites: ["runIssueLoop"],
        handlers: {
          runIssueLoop: async () => {
            throw new Error("plugin handler must not receive host privileges")
          },
        },
      },
      ({ id }) => task(id)
    )
  const issueLoop = (accountId: string) =>
    executeIntegrationAction("github-delivery", {
      integrationId: "github",
      accountId,
      actionId: "runIssueLoop",
      input: { repoFullName: "acme/app" },
      idempotencyKey: "issue-loop",
    })

  it("routes the first-party Issue Loop through the allowlisted host executor", () =>
    withIssueLoop(async (accountId) => {
      const hostExecutor = jest.fn(async () => ({ pullRequestNumber: 11 }))
      setGithubIssueLoopExecutorForTesting(hostExecutor)
      setGithubIssueLoopDesktopHostAvailableForTesting(true)
      const awaiting = await issueLoop(accountId)

      const completed = await approveIntegrationActionJob(awaiting.id)
      expect(completed).toMatchObject({ status: "succeeded", output: { pullRequestNumber: 11 } })
      expect(hostExecutor).toHaveBeenCalledTimes(1)
    }))

  it("gates Issue Loop outside the desktop host while leaving HTTP actions available", () =>
    withIssueLoop(async (accountId) => {
      const hostExecutor = jest.fn(async () => ({ pullRequestNumber: 11 }))
      setGithubIssueLoopExecutorForTesting(hostExecutor)
      setGithubIssueLoopDesktopHostAvailableForTesting(false)
      const awaiting = await issueLoop(accountId)

      await expect(approveIntegrationActionJob(awaiting.id)).resolves.toMatchObject({
        status: "failed",
        error: "GitHub Issue Loop requires a desktop host.",
      })
      expect(hostExecutor).not.toHaveBeenCalled()
      expect(resolveIntegrationActionAvailability("github-delivery", "github", "openPr")).toEqual({
        available: true,
      })
    }))

  it("never bypasses approval for destructive actions and supports cancellation", async () => {
    const account = await setup()
    const awaiting = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.delete",
      input: { issueId: "EX-1" },
    })

    expect(awaiting.status).toBe("awaiting_approval")
    await expect(cancelIntegrationActionJob(awaiting.id)).resolves.toMatchObject({
      status: "cancelled",
    })
  })

  it("does not revive or audit approval when cancellation wins between the approval read and write", async () => {
    const handler = jest.fn(async () => ({ updated: true }))
    const account = await setup(handler)
    const queued = await queue(account.id)
    await getDb().integrationActionJobs.update(queued.id, { status: "awaiting_approval" })
    const actualDb =
      jest.requireActual<typeof import("@/lib/db/integrations")>("@/lib/db/integrations")
    jest
      .mocked(updateIntegrationActionJob)
      .mockImplementationOnce(async (jobId, patch, condition) => {
        expect(await getIntegrationActionJob(jobId)).toMatchObject({ status: "awaiting_approval" })
        expect(patch).toMatchObject({ status: "queued" })
        expect(condition).toMatchObject({ statuses: ["awaiting_approval"] })
        await cancelIntegrationActionJobRecord(jobId)
        return actualDb.updateIntegrationActionJob(jobId, patch, condition)
      })

    await expect(approveIntegrationActionJob(queued.id)).resolves.toMatchObject({
      status: "cancelled",
    })
    expect(updateIntegrationActionJob).toHaveBeenCalledTimes(1)
    expect(await getIntegrationActionJob(queued.id)).toMatchObject({
      status: "cancelled",
      attempts: 0,
    })
    expect(handler).not.toHaveBeenCalled()
    expect(
      await getDb().integrationAudit.where("kind").equals("action.issue.update.approved").count()
    ).toBe(0)
    expect(
      await getDb().integrationAudit.where("kind").equals("action.issue.update.cancelled").count()
    ).toBe(1)
  })

  it("honors retry-after signals for idempotent actions", async () => {
    const account = await setup(async () => {
      throw Object.assign(new Error("rate limited"), {
        retryAfter: "30",
        requestId: "github-request-1",
        status: 429,
        category: "rate_limit",
        rateLimitReset: "1786240000",
      })
    })
    const awaiting = await executeIntegrationAction("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      actionId: "issue.update",
      input: { issueId: "EX-1" },
      idempotencyKey: "retry-1",
    })
    const before = Date.now()
    const retrying = await approveIntegrationActionJob(awaiting.id)
    expect(retrying.status).toBe("retry_wait")
    expect(new Date(retrying.nextAttemptAt!).getTime()).toBeGreaterThanOrEqual(before + 29_000)
    await expect(
      getDb().integrationAudit.where("kind").equals("action.issue.update").first()
    ).resolves.toMatchObject({
      detail: expect.objectContaining({
        requestId: "github-request-1",
        status: 429,
        statusClass: "rate_limit",
        nextRetryAt: retrying.nextAttemptAt,
      }),
    })
  })

  it("injects provider-specific credential headers inside the host boundary", async () => {
    setIntegrationAuthenticatedRequestExecutorForTesting()
    registerIntegrationDefinitions({
      pluginId: "header-delivery",
      definitions: [
        {
          id: "header",
          label: "Header",
          authStrategies: [
            {
              id: "token",
              type: "personal-access-token",
              label: "Token",
              providerId: "header-token",
              requestAuth: { type: "header", name: "private-token", prefix: "token " },
            },
          ],
          resourceKinds: [],
          eventTypes: [],
          actions: [],
          allowedOrigins: ["https://gitlab.example.test"],
        },
      ],
      handlers: {},
    })
    const dispose = registerAuthenticationProvider({
      id: "header-token",
      label: "Header token",
      pluginId: "header-delivery",
      getSessions: async () => [
        {
          id: "opaque-session",
          accessToken: "secret-value",
          account: { id: "remote", label: "Remote" },
          scopes: [],
        },
      ],
      createSession: async () => {
        throw new Error("not used")
      },
      removeSession: async () => undefined,
    })
    const account = await createIntegrationAccount("header-delivery", {
      integrationId: "header",
      providerId: "header-token",
      authSessionId: "opaque-session",
      remoteAccountId: "remote",
      label: "Header account",
    })
    const originalFetch = global.fetch
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
    )
    global.fetch = fetchMock as unknown as typeof fetch

    try {
      await authenticatedIntegrationRequest(
        "header-delivery",
        account.id,
        "https://gitlab.example.test/api/v4/user",
        { headers: { "Private-Token": "plugin-attempt" } },
        { localAuthorization: LOCAL_PERSON_RUN }
      )

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers
      expect(headers.get("private-token")).toBe("token secret-value")
      expect(headers.get("authorization")).toBeNull()
    } finally {
      global.fetch = originalFetch
      dispose()
    }
  })

  it("passes a plugin AbortSignal to the Host transport and refuses an already-aborted request", async () => {
    const executor = jest.fn(
      async <T>(
        _plugin: string,
        _account: string,
        _input: string,
        init?: { signal?: AbortSignal }
      ) => ({
        status: 200,
        headers: {},
        data: { aborted: init?.signal?.aborted } as T,
      })
    )
    setIntegrationAuthenticatedRequestExecutorForTesting(executor as never)
    try {
      const controller = new AbortController()
      await authenticatedIntegrationRequest(
        "example-delivery",
        "acct",
        "https://api.example.test/x",
        {
          signal: controller.signal,
        },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(executor.mock.calls[0]?.[3]?.signal).toBe(controller.signal)
      controller.abort()
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          "acct",
          "https://api.example.test/x",
          {
            signal: controller.signal,
          },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/cancelled/)
      expect(executor).toHaveBeenCalledTimes(1)
    } finally {
      setIntegrationAuthenticatedRequestExecutorForTesting()
    }
  })

  it("resolves short-lived credentials inside the host request boundary", async () => {
    setIntegrationAuthenticatedRequestExecutorForTesting()
    registerIntegrationDefinitions({
      pluginId: "app-delivery",
      definitions: [
        {
          id: "app",
          label: "App",
          authStrategies: [
            {
              id: "app",
              type: "app",
              label: "App",
              providerId: "dynamic-app",
              requestAuth: { type: "bearer" },
            },
          ],
          resourceKinds: [],
          eventTypes: [],
          actions: [],
          allowedOrigins: ["https://api.example.test"],
        },
      ],
      handlers: {},
    })
    const resolveRequestCredential = jest.fn(async () => ({
      accessToken: "short-lived-token",
      expiresAt: "2026-08-09T12:00:00.000Z",
    }))
    const dispose = registerAuthenticationProvider({
      id: "dynamic-app",
      label: "Dynamic App",
      pluginId: null,
      getSessions: async () => [
        {
          id: "app-session",
          accessToken: "host-owned-placeholder",
          account: { id: "42", label: "Installation 42" },
          scopes: [],
        },
      ],
      createSession: async () => {
        throw new Error("not used")
      },
      removeSession: async () => undefined,
      resolveRequestCredential,
    })
    const account = await createIntegrationAccount("app-delivery", {
      integrationId: "app",
      providerId: "dynamic-app",
      authSessionId: "app-session",
      remoteAccountId: "42",
      label: "Installation 42",
    })
    const originalFetch = global.fetch
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
    )
    global.fetch = fetchMock as unknown as typeof fetch

    try {
      await authenticatedIntegrationRequest(
        "app-delivery",
        account.id,
        "https://api.example.test/app/installations/42",
        undefined,
        { localAuthorization: LOCAL_PERSON_RUN }
      )

      expect(resolveRequestCredential).toHaveBeenCalledWith("app-session", {
        connectorAccountId: account.id,
        origin: "https://api.example.test",
      })
      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers
      expect(headers.get("authorization")).toBe("Bearer short-lived-token")
    } finally {
      global.fetch = originalFetch
      dispose()
    }
  })
  it("runs an exact approved Bot action through its bound provider and replays once", async () => {
    const handler = jest.fn().mockResolvedValue({ updated: true })
    const account = await setup(handler)
    const authorize = jest
      .spyOn(botBinding, "assertBotIntegrationAction")
      .mockResolvedValue({ account } as Awaited<
        ReturnType<typeof botBinding.assertBotIntegrationAction>
      >)
    const input = {
      integrationId: "example",
      accountId: "",
      actionId: "issue.update",
      input: { issueId: "1", repoFullName: "owner/repo" },
      binding: { runId: "run", slotId: "github" },
      approval: { interruptId: "approval" },
      idempotencyKey: "once",
    }
    const first = await executeIntegrationAction("bot", input)
    expect(first).toMatchObject({
      status: "succeeded",
      pluginId: "example-delivery",
      botBinding: { pluginId: "bot", runId: "run", approvalId: "approval" },
      idempotencyKey: "bot:run:once",
    })
    expect(authorize).toHaveBeenCalledTimes(2)
    expect((await executeIntegrationAction("bot", input)).id).toBe(first.id)
    expect(handler).toHaveBeenCalledTimes(1)
    await expect(
      executeIntegrationAction("bot", { ...input, input: { issueId: "2" } })
    ).rejects.toThrow("different approved content")
    await expect(
      executeIntegrationAction("bot", { ...input, accountId: "someone-else" })
    ).rejects.toThrow("does not match")
  })

  it("rechecks Bot approval at dispatch and refuses revoked authority before writes", async () => {
    const handler = jest.fn().mockResolvedValue({ updated: true })
    const account = await setup(handler)
    jest
      .spyOn(botBinding, "assertBotIntegrationAction")
      .mockResolvedValueOnce({ account } as Awaited<
        ReturnType<typeof botBinding.assertBotIntegrationAction>
      >)
      .mockRejectedValueOnce(new Error("Approval expired"))
    const job = await executeIntegrationAction("bot", {
      integrationId: "example",
      accountId: "",
      actionId: "issue.update",
      input: { issueId: "1" },
      binding: { runId: "run", slotId: "github" },
      approval: { interruptId: "approval" },
      idempotencyKey: "once",
    })
    expect(job).toMatchObject({ status: "failed", error: "Approval expired" })
    expect(handler).not.toHaveBeenCalled()
  })

  it("injects only the host publication SHA and revalidates even a succeeded action replay", async () => {
    const handler = jest.fn().mockResolvedValue({ updated: true })
    const account = await setup(handler)
    const sha = "a".repeat(40)
    jest.mocked(botBinding.assertBotIntegrationAction).mockResolvedValue({
      account,
      repository: "owner/repo",
      approvedPublication: { branch: "bot/fix", headSha: sha },
    } as Awaited<ReturnType<typeof botBinding.assertBotIntegrationAction>>)
    let remoteSha = sha
    setIntegrationAuthenticatedRequestExecutorForTesting(async <T>() => ({
      status: 200,
      headers: {},
      data: { sha: remoteSha } as T,
    }))
    const input = {
      integrationId: "example",
      accountId: "",
      actionId: "issue.update",
      input: { issueId: "1", expectedHeadSha: "caller-controlled" },
      binding: { runId: "run", slotId: "github" },
      approval: { interruptId: "approval" },
      idempotencyKey: "head-check",
    }
    const result = await executeIntegrationAction("bot", input)
    expect(result.status).toBe("succeeded")
    expect(handler.mock.calls[0][0].expectedHeadSha).toBe(sha)
    expect(result.input).toEqual(input.input)
    remoteSha = "b".repeat(40)
    await expect(executeIntegrationAction("bot", input)).rejects.toThrow("head SHA changed")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("refuses a publication when approval is revoked during provider preparation", async () => {
    const handler = jest.fn().mockImplementation(async (_input, context) =>
      context.authenticatedRequest("https://api.github.com/repos/owner/repo/pulls", {
        method: "POST",
        body: JSON.stringify({ title: "Fix" }),
      })
    )
    const account = await setup(handler)
    const binding = { account } as Awaited<ReturnType<typeof botBinding.assertBotIntegrationAction>>
    jest
      .mocked(botBinding.assertBotIntegrationAction)
      .mockResolvedValueOnce(binding)
      .mockResolvedValueOnce(binding)
      .mockRejectedValueOnce(new Error("Approval expired during preparation"))
    const request = jest.fn()
    setIntegrationAuthenticatedRequestExecutorForTesting(request)
    const result = await executeIntegrationAction("bot", {
      integrationId: "example",
      accountId: "",
      actionId: "issue.update",
      input: { issueId: "1" },
      binding: { runId: "run", slotId: "github" },
      approval: { interruptId: "approval" },
      idempotencyKey: "late-revoke",
    })
    expect(result.error).toContain("Approval expired during preparation")
    expect(request).not.toHaveBeenCalled()
  })

  describe("raw integration write authorization", () => {
    const enforceIntegration = {
      agentPermissions: { outboundAuthorizationByCategory: { integration: "enforce" } },
    }
    const url = "https://api.example.test/calendar/events/1?view=private-query#private-fragment"

    it.each(["missing account", "unregistered integration"])(
      "refuses a raw write with a %s before dispatch",
      async (unavailable) => {
        const account = await setup()
        if (unavailable === "missing account") await getDb().integrationAccounts.delete(account.id)
        else unregisterIntegrationsByPlugin("example-delivery")
        const request = jest.fn()
        setIntegrationAuthenticatedRequestExecutorForTesting(request)

        await expect(
          authenticatedIntegrationRequest(
            "example-delivery",
            account.id,
            url,
            { method: "POST" },
            { localAuthorization: LOCAL_PERSON_RUN }
          )
        ).rejects.toThrow("Integration request account is unavailable")
        expect(request).not.toHaveBeenCalled()
        expect(await getDb().actionReviewReceipts.count()).toBe(0)
      }
    )

    it("observes a calendar DELETE with metadata and a shadow report, without query or body", async () => {
      const account = await setup()
      const request = jest.fn().mockResolvedValue({ status: 204, headers: {}, data: {} })
      setIntegrationAuthenticatedRequestExecutorForTesting(request)
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          url,
          {
            method: "delete",
            body: '{"event":"private-body"}',
          },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).resolves.toMatchObject({ status: 204 })
      expect(request).toHaveBeenCalledTimes(1)
      const receipts = await getDb().actionReviewReceipts.toArray()
      expect(receipts).toHaveLength(1)
      expect(receipts[0]).toMatchObject({
        request: {
          origin: { scope: "integration" },
          subject: {
            ref: "plugin:example-delivery",
            title: "DELETE",
            input: {
              integrationAccount: { pluginId: "example-delivery", accountId: account.id },
              integrationRequest: {
                integrationId: "example",
                method: "DELETE",
                url: "https://api.example.test/calendar/events/1",
              },
            },
            targets: [{ channel: "integration", fingerprint: expect.any(String) }],
          },
          plan: { outcome: "park", enforced: false },
        },
        decision: { outcome: "allow" },
      })
      expect(JSON.stringify(receipts)).not.toMatch(/private-query|private-fragment|private-body/)
      const report = buildShadowReport({
        receipts,
        candidates: [],
        botLists: new Map(),
        adapterLists: new Map(),
      })
      expect(report.integration).toMatchObject({ sends: 1, totals: { park: 1 } })
      expect(report.github.sends).toBe(0)
    })

    it("blocks a calendar DELETE before fetching under integration enforcement", async () => {
      outboundSettings = enforceIntegration
      const account = await setup()
      const request = jest.fn()
      setIntegrationAuthenticatedRequestExecutorForTesting(request)
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          url,
          { method: "DELETE" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
      expect(request).not.toHaveBeenCalled()
      expect(await getDb().actionReviewReceipts.toArray()).toEqual([
        expect.objectContaining({
          request: expect.objectContaining({ plan: { outcome: "park", enforced: true } }),
          decision: expect.objectContaining({ outcome: "deny" }),
        }),
      ])
    })

    it.each([undefined, "GET", "head", "OPTIONS"])("never plans a read (%s)", async (method) => {
      outboundSettings = enforceIntegration
      const account = await setup()
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          url,
          { method },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).resolves.toMatchObject({ status: 200 })
      expect(await getDb().actionReviewReceipts.toArray()).toEqual([])
    })

    it("routes a non-GitHub-id integration's api.github.com POST through GitHub policy", async () => {
      outboundSettings = {
        agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } },
      }
      const account = await setup(undefined, ["https://api.github.com"])
      const request = jest.fn()
      setIntegrationAuthenticatedRequestExecutorForTesting(request)
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          "https://api.github.com/repos/acme/web/pulls",
          { method: "POST" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
      expect(request).not.toHaveBeenCalled()
      const receipts = await getDb().actionReviewReceipts.toArray()
      expect(receipts[0]).toMatchObject({
        request: {
          origin: { scope: "github", channel: "github-delivery" },
          subject: { targets: [{ channel: "github", fingerprint: expect.any(String) }] },
          plan: { enforced: true, outcome: "park" },
        },
      })
      // GitHub receipts retain the existing fingerprint-only recipient contract.
      expect(JSON.stringify(receipts)).not.toContain("acme/web")
    })

    it("uses GitHub policy for a generic provider writing to a configured Enterprise host", async () => {
      outboundSettings = {
        agentPermissions: {
          outboundAuthorizationByCategory: { github: "enforce", integration: "shadow" },
        },
      }
      const host = parseGithubHost("https://ghe.corp.test:8443/api/v3")!
      jest.mocked(configuredGithubHosts).mockResolvedValue([host])
      const account = await setup(undefined, [new URL(host.apiBaseUrl).origin])
      const request = jest.fn()
      setIntegrationAuthenticatedRequestExecutorForTesting(request)
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          `${host.apiBaseUrl}/repos/acme/web/pulls`,
          { method: "POST" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
      expect(request).not.toHaveBeenCalled()
      expect((await getDb().actionReviewReceipts.toArray())[0]).toMatchObject({
        request: {
          origin: { scope: "github" },
          subject: { targets: [{ channel: "github", fingerprint: expect.any(String) }] },
          plan: { enforced: true, outcome: "park" },
        },
      })
    })

    it.each([
      undefined,
      { kind: "tool-call", sessionId: "s1" },
      {
        kind: "workflow",
        workflowId: "wf1",
        runId: "wr1",
      },
    ] as const)("also blocks handler requests for caller %j without retrying", async (caller) => {
      outboundSettings = enforceIntegration
      const request = jest.fn()
      setIntegrationAuthenticatedRequestExecutorForTesting(request)
      const account = await setup(async (_input, context) =>
        context.authenticatedRequest(url, { method: "DELETE" })
      )
      const hostCaller =
        caller?.kind === "tool-call"
          ? {
              ...caller,
              executionRunId: (
                await startToolExecutionRun(caller.sessionId, { automation: "service" })
              ).id,
            }
          : caller
      if (caller?.kind === "workflow")
        await startToolExecutionRun(undefined, {
          runId: `execution:workflow:${caller.runId}`,
          automation: "schedule",
        })
      const held = await executeIntegrationAction(
        "example-delivery",
        {
          integrationId: "example",
          accountId: account.id,
          actionId: "issue.update",
          input: {},
          idempotencyKey: "calendar-delete",
        },
        hostCaller
      )
      const failed = await approveIntegrationActionJob(held.id)
      expect(failed).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/^outbound_held/),
      })
      expect(request).not.toHaveBeenCalled()
    })
  })

  describe("outbound authorization of GitHub writes (ADR-0239 phase 2)", () => {
    const enforceGithub = {
      agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } },
    }

    async function setupGithub(
      comment: (
        input: Record<string, unknown>,
        context: Parameters<
          Parameters<typeof registerIntegrationDefinitions>[0]["handlers"][string]
        >[1]
      ) => Promise<unknown> = async () => ({ commented: true })
    ) {
      registerIntegrationDefinitions({
        pluginId: "github-delivery",
        definitions: [
          {
            id: "github",
            label: "GitHub",
            authStrategies: [
              { id: "oauth", type: "oauth2", label: "OAuth", providerId: "github-oauth" },
            ],
            resourceKinds: ["repository"],
            eventTypes: [],
            actions: [
              {
                id: "commentPr",
                label: "Comment on pull request",
                handler: "commentPr",
                inputSchema: { type: "object" },
                risk: "write",
                idempotency: "required",
                scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }],
              },
            ],
          },
        ],
        handlers: { "github:commentPr": comment },
      })
      return createIntegrationAccount("github-delivery", {
        integrationId: "github",
        providerId: "github-oauth",
        authSessionId: "opaque",
        remoteAccountId: "octocat",
        label: "GitHub",
      })
    }

    const comment = (accountId: string, key: string, prNumber = 12) => ({
      integrationId: "github",
      accountId,
      actionId: "commentPr",
      input: { repoFullName: "acme/web", prNumber, body: "hi" },
      idempotencyKey: key,
    })

    const receipts = () => getDb().actionReviewReceipts.toArray()

    it("holds a write nothing authorized, pushes it, and lets only a person release it", async () => {
      outboundSettings = enforceGithub
      const handler = jest.fn(async () => ({ commented: true }))
      const account = await setupGithub(handler)
      const origin = await startToolExecutionRun("plugin-run")
      const credentialContext = { sessionId: origin.sessionId, executionRunId: origin.id }
      const held = await executeIntegrationAction(
        "github-delivery",
        comment(account.id, "k1"),
        undefined,
        credentialContext
      )
      expect(held).toMatchObject({
        status: "awaiting_approval",
        outbound: { ownerRef: "plugin:github-delivery", held: { receiptId: expect.any(String) } },
      })
      expect(held.authorizedBy).toBeUndefined()
      expect(pushHeldIntegrationJob).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: held.id,
          origin: "plugin",
          toolName: "integration__github-delivery__github__commentpr",
          label: "GitHub: Comment on pull request",
          review: expect.objectContaining({
            enforced: true,
            targets: [
              expect.objectContaining({
                kind: "repository",
                recipient: "github:github.com/acme/web",
                thread: "12",
              }),
            ],
          }),
        })
      )
      const [hold] = await receipts()
      expect(hold).toMatchObject({
        id: held.outbound!.held!.receiptId,
        request: {
          origin: { channel: "github-delivery" },
          subject: { kind: "integration-action", ref: "plugin:github-delivery" },
          plan: { outcome: "park", enforced: true },
        },
      })

      // An automatic approval (a bridge with a capability grant) leaves it held.
      await expect(approveIntegrationActionJob(held.id)).resolves.toMatchObject({
        status: "awaiting_approval",
      })
      expect(handler).not.toHaveBeenCalled()

      const released = await approveIntegrationActionJob(held.id, { actor: "person" })
      expect(released).toMatchObject({
        status: "succeeded",
        outbound: { ownerRef: "plugin:github-delivery" },
        authorizedBy: { authority: "human", grantScope: "once" },
      })
      expect(released.outbound?.held).toBeUndefined()
      expect(withdrawHeldIntegrationJob).toHaveBeenCalledWith(held.id)
      expect(handler).toHaveBeenCalledTimes(1)
      const answer = (await receipts()).find((r) => r.id === released.authorizedBy?.receiptId)
      expect(answer?.decision).toMatchObject({ outcome: "allow", authority: "human" })

      // A replay keeps the job's plan: no second hold, no second push.
      await executeIntegrationAction(
        "github-delivery",
        comment(account.id, "k1"),
        undefined,
        credentialContext
      )
      expect(pushHeldIntegrationJob).toHaveBeenCalledTimes(1)
    })

    it("holds a chat call's write even after its capability grant approves it", async () => {
      outboundSettings = enforceGithub
      const account = await setupGithub()
      const hostRun = await startToolExecutionRun("s1", { automation: "service" })
      const held = await executeIntegrationAction(
        "github-delivery",
        { ...comment(account.id, "k1", 13), source: "chat" },
        { kind: "tool-call", sessionId: "s1", executionRunId: hostRun.id }
      )
      expect(held.outbound?.ownerRef).toBe("tool-call:s1")
      await expect(approveIntegrationActionJob(held.id)).resolves.toMatchObject({
        status: "awaiting_approval",
      })
    })

    it("holds a Bot's policy-approved write that leaves the event's thread instead of queueing it", async () => {
      outboundSettings = enforceGithub
      const handler = jest.fn(async () => ({ commented: true }))
      const account = await setupGithub(handler)
      jest.mocked(botBinding.assertBotIntegrationAction).mockResolvedValue({
        account,
        installation: { id: "boti_1" },
      } as Awaited<ReturnType<typeof botBinding.assertBotIntegrationAction>>)
      const job = await executeIntegrationAction("comment-bot", {
        ...comment("", "k1"),
        binding: { runId: "run_bot_1", slotId: "github" },
        approval: { interruptId: "approval" },
      })
      expect(job).toMatchObject({
        status: "awaiting_approval",
        outbound: { ownerRef: "bot:boti_1", rootSessionId: "bot:boti_1", held: expect.any(Object) },
      })
      expect(pushHeldIntegrationJob).toHaveBeenCalledWith(
        expect.objectContaining({ origin: "bot" })
      )
      expect(handler).not.toHaveBeenCalled()
    })

    const repoGrant = (repository: string) => ({
      recipient: {
        kind: "repository" as const,
        channel: "github",
        recipient: `github:github.com/${repository}`,
      },
      addedAt: 1,
      addedBy: "local-user" as const,
    })

    it("lets a write go to a repository on the account's list, and its raw requests", async () => {
      outboundSettings = enforceGithub
      const handler = jest.fn(async () => ({ commented: true }))
      const account = await setupGithub(handler)
      await setIntegrationAccountOutboundRecipients("github-delivery", account.id, [
        repoGrant("acme/web"),
      ])
      const job = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
      expect(job.outbound?.held).toBeUndefined()
      expect(job.authorizedBy).toMatchObject({
        authority: "policy-rule",
        policyRef: `integration-account:${account.id}`,
      })
      expect(pushHeldIntegrationJob).not.toHaveBeenCalled()
      await expect(
        authenticatedIntegrationRequest(
          "github-delivery",
          account.id,
          "https://api.github.com/repos/acme/web/issues/3/comments",
          { method: "POST", body: "{}" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).resolves.toMatchObject({ status: 200 })
      // Another repository is still held.
      await expect(
        authenticatedIntegrationRequest(
          "github-delivery",
          account.id,
          "https://api.github.com/repos/acme/api/issues/3/comments",
          { method: "POST", body: "{}" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
    })

    it("lets a repository-scoped capability grant cover the action, not a raw request", async () => {
      outboundSettings = enforceGithub
      const account = await setupGithub()
      const now = new Date().toISOString()
      await putServiceConnection({
        id: "conn_1",
        pluginId: "github-delivery",
        serviceId: "github",
        providerId: "github",
        runtimeTargetId: "local",
        status: "connected",
        providerFingerprint: "fp",
        providerRef: { kind: "integration", accountId: account.id },
        enabledSurfaces: ["chat"],
        createdAt: now,
        updatedAt: now,
      } as Parameters<typeof putServiceConnection>[0])
      await putCapabilityGrant({
        id: "grant_1",
        connectionId: "conn_1",
        providerFingerprint: "fp",
        operationPatterns: ["commentPr"],
        resourceScopes: [{ kind: "repository", values: ["acme/web"] }],
        createdAt: now,
        updatedAt: now,
      })
      const job = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
      expect(job.outbound?.held).toBeUndefined()
      expect(job.authorizedBy).toMatchObject({ policyRef: "capability-grant:grant_1" })
      await expect(
        authenticatedIntegrationRequest(
          "github-delivery",
          account.id,
          "https://api.github.com/repos/acme/web/issues/3/comments",
          { method: "POST", body: "{}" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
    })

    it("lets a Bot that publishes without a person write to its installation's repository", async () => {
      outboundSettings = enforceGithub
      const account = await setupGithub()
      jest.mocked(botBinding.assertBotIntegrationAction).mockResolvedValue({
        account,
        installation: { id: "boti_1" },
        repository: "acme/web",
      } as Awaited<ReturnType<typeof botBinding.assertBotIntegrationAction>>)
      const job = await executeIntegrationAction("comment-bot", {
        ...comment("", "k1"),
        binding: { runId: "run_bot_1", slotId: "github" },
      })
      expect(job.outbound?.held).toBeUndefined()
      expect(job.status).toBe("succeeded")
      expect(job.authorizedBy).toMatchObject({ policyRef: "bot-scope:boti_1" })
    })

    it("lets a write a person confirmed by hand through, as theirs", async () => {
      outboundSettings = enforceGithub
      const handler = jest.fn(async () => ({ commented: true }))
      const account = await setupGithub(handler)
      const job = await executeIntegrationAction("github-delivery", comment(account.id, "k1"), {
        kind: "person",
        surface: "issue-writeback",
      })
      expect(job.outbound).toEqual({ ownerRef: "person:issue-writeback" })
      expect(job.authorizedBy).toMatchObject({ authority: "human", grantScope: "once" })
      expect(pushHeldIntegrationJob).not.toHaveBeenCalled()
      // The dialog's own approval runs it.
      await expect(approveIntegrationActionJob(job.id)).resolves.toMatchObject({
        status: "succeeded",
      })
      expect((await receipts())[0]).toMatchObject({
        request: { subject: { ref: "person:issue-writeback" }, plan: { outcome: "allow" } },
        decision: { authority: "human", actor: { kind: "local-user" } },
      })
    })

    it("fences the recipients a person refused for the rest of the request", async () => {
      outboundSettings = enforceGithub
      const account = await setupGithub()
      const workflow = { kind: "workflow", workflowId: "wf_1", runId: "wr_1" } as const
      await startToolExecutionRun(undefined, {
        runId: "execution:workflow:wr_1",
        automation: "schedule",
      })
      const held = await executeIntegrationAction(
        "github-delivery",
        comment(account.id, "k1"),
        workflow
      )
      expect(held.outbound).toMatchObject({ rootSessionId: "workflow-run:wr_1" })
      const cancelled = await cancelIntegrationActionJob(held.id, { actor: "person" })
      expect(cancelled.status).toBe("cancelled")
      expect(withdrawHeldIntegrationJob).toHaveBeenCalledWith(held.id)
      expect(
        (await receipts()).map((r) => [r.decision.outcome, r.decision.authority])
      ).toContainEqual(["deny", "human"])

      // Another write to the same repository in the same run is refused, not asked.
      const fenced = await executeIntegrationAction(
        "github-delivery",
        comment(account.id, "k2", 40),
        workflow
      )
      expect(fenced).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/^outbound_fenced/),
      })
      expect(
        await getDb().executionRuns.get(`execution:job:integration:${fenced.id}`)
      ).toBeUndefined()
      expect(pushHeldIntegrationJob).toHaveBeenCalledTimes(1)
      expect(
        (await getDb().integrationAudit.toArray()).some(
          (entry) => entry.kind === "action.commentPr.fenced"
        )
      ).toBe(true)
      // A new run is a new request.
      await startToolExecutionRun(undefined, {
        runId: "execution:workflow:wr_2",
        automation: "schedule",
      })
      await expect(
        executeIntegrationAction("github-delivery", comment(account.id, "k3", 40), {
          ...workflow,
          runId: "wr_2",
        })
      ).resolves.toMatchObject({ status: "awaiting_approval" })
    })

    it("keeps the receipt of the answer a held job took, and not of the one that came second", async () => {
      outboundSettings = enforceGithub
      const actualDb =
        jest.requireActual<typeof import("@/lib/db/integrations")>("@/lib/db/integrations")
      const handler = jest.fn(async () => ({ commented: true }))
      const account = await setupGithub(handler)
      const human = async () =>
        (await receipts())
          .filter((r) => r.decision.authority === "human")
          .map((r) => r.decision.outcome)

      // The refusal is stored while the approval is on its way.
      const refused = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
      jest
        .mocked(updateIntegrationActionJob)
        .mockImplementationOnce(async (jobId, patch, condition) => {
          await cancelIntegrationActionJob(jobId, { actor: "person" })
          return actualDb.updateIntegrationActionJob(jobId, patch, condition)
        })
      await expect(
        approveIntegrationActionJob(refused.id, { actor: "person" })
      ).resolves.toMatchObject({ status: "cancelled" })
      expect(await human()).toEqual(["deny"])
      expect(handler).not.toHaveBeenCalled()

      // And the other way round: it has run by the time the refusal is stored.
      await getDb().actionReviewReceipts.clear()
      const released = await executeIntegrationAction("github-delivery", comment(account.id, "k2"))
      jest
        .mocked(cancelIntegrationActionJobRecord)
        .mockImplementationOnce(async (jobId, patch, token) => {
          await approveIntegrationActionJob(jobId, { actor: "person" })
          return actualDb.cancelIntegrationActionJobRecord(jobId, patch, token)
        })
      await expect(
        cancelIntegrationActionJob(released.id, { actor: "person" })
      ).resolves.toMatchObject({ status: "succeeded" })
      expect(await human()).toEqual(["allow"])
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it("withdraws a held job's push when its plugin cancels it, without a person's refusal", async () => {
      outboundSettings = enforceGithub
      const account = await setupGithub()
      const held = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
      const cancelled = await cancelIntegrationActionJob(held.id)
      expect(cancelled).toMatchObject({ status: "cancelled" })
      expect(cancelled.outbound?.held).toBeUndefined()
      expect(withdrawHeldIntegrationJob).toHaveBeenCalledWith(held.id)
      expect((await receipts()).some((r) => r.decision.authority === "human")).toBe(false)
    })

    it("changes nothing in shadow mode but records what enforcement would have held", async () => {
      const account = await setupGithub()
      const job = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
      expect(job.status).toBe("awaiting_approval")
      expect(job.outbound).toEqual({ ownerRef: "plugin:github-delivery" })
      expect(pushHeldIntegrationJob).not.toHaveBeenCalled()
      await expect(approveIntegrationActionJob(job.id)).resolves.toMatchObject({
        status: "succeeded",
      })
      const [observed] = await receipts()
      expect(observed).toMatchObject({
        request: { plan: { outcome: "park", enforced: false } },
        decision: { outcome: "allow", authority: "policy-default" },
      })
    })

    it("keeps action approval separate and observes other integrations' raw writes", async () => {
      outboundSettings = enforceGithub
      const account = await setup()
      const job = await executeIntegrationAction("example-delivery", {
        integrationId: "example",
        accountId: account.id,
        actionId: "issue.update",
        input: { issueId: "1" },
        idempotencyKey: "x",
      })
      expect(job.status).toBe("awaiting_approval")
      expect(job.outbound).toBeUndefined()
      await expect(
        authenticatedIntegrationRequest(
          "example-delivery",
          account.id,
          "https://api.example.test/x",
          {
            method: "POST",
          },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).resolves.toMatchObject({ status: 200 })
      expect(await receipts()).toEqual([
        expect.objectContaining({
          request: expect.objectContaining({
            origin: expect.objectContaining({ scope: "integration" }),
            plan: { outcome: "park", enforced: false },
          }),
        }),
      ])
    })

    describe("raw requests", () => {
      it("refuses a write the policy holds, since a request cannot wait", async () => {
        outboundSettings = enforceGithub
        const account = await setupGithub()
        await expect(
          authenticatedIntegrationRequest(
            "github-delivery",
            account.id,
            "https://api.github.com/repos/acme/web/issues/3/comments",
            { method: "POST", body: "{}" },
            { localAuthorization: LOCAL_PERSON_RUN }
          )
        ).rejects.toThrow(/^outbound_held/)
        await expect(
          authenticatedIntegrationRequest(
            "github-delivery",
            account.id,
            "https://api.github.com/graphql",
            { method: "post", body: "{}" },
            { localAuthorization: LOCAL_PERSON_RUN }
          )
        ).rejects.toThrow(/^outbound_held/)
        await expect(
          authenticatedIntegrationRequest(
            "github-delivery",
            account.id,
            "https://api.github.com/repos/acme/web/pulls",
            undefined,
            { localAuthorization: LOCAL_PERSON_RUN }
          )
        ).resolves.toMatchObject({ status: 200 })
        expect((await receipts()).map((r) => r.request.subject.title)).toEqual(["POST", "POST"])
      })

      it("only records in shadow mode", async () => {
        const account = await setupGithub()
        await expect(
          authenticatedIntegrationRequest(
            "github-delivery",
            account.id,
            "https://api.github.com/repos/acme/web/pulls",
            { method: "POST", body: "{}" },
            { localAuthorization: LOCAL_PERSON_RUN }
          )
        ).resolves.toMatchObject({ status: 200 })
        expect((await receipts())[0]).toMatchObject({
          request: { plan: { outcome: "park", enforced: false } },
        })
      })
    })

    describe("requests a running job makes", () => {
      it("lets the Issue Loop open its pull request in the repository it was approved for", async () => {
        outboundSettings = enforceGithub
        setGithubIssueLoopDesktopHostAvailableForTesting(true)
        const request = jest.fn().mockResolvedValue({ status: 201, headers: {}, data: {} })
        setIntegrationAuthenticatedRequestExecutorForTesting(request)
        setGithubIssueLoopExecutorForTesting(async (input, context) =>
          context.authenticatedRequest(
            `https://api.github.com/repos/${String(input.repoFullName)}/pulls`,
            { method: "POST", body: "{}" }
          )
        )
        registerIntegrationDefinitions({
          pluginId: "github-delivery",
          definitions: [
            {
              id: "github",
              label: "GitHub",
              authStrategies: [
                { id: "oauth", type: "oauth2", label: "OAuth", providerId: "github-oauth" },
              ],
              resourceKinds: ["repository"],
              eventTypes: [],
              actions: [
                {
                  id: "runIssueLoop",
                  label: "Issue Loop",
                  handler: "runIssueLoop",
                  inputSchema: { type: "object" },
                  risk: "write",
                  idempotency: "required",
                  scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }],
                },
              ],
            },
          ],
          handlers: { "github:runIssueLoop": async () => ({}) },
        })
        const account = await createIntegrationAccount("github-delivery", {
          integrationId: "github",
          providerId: "github-oauth",
          authSessionId: "opaque",
          remoteAccountId: "octocat",
          label: "GitHub",
        })
        const held = await executeIntegrationAction("github-delivery", {
          integrationId: "github",
          accountId: account.id,
          actionId: "runIssueLoop",
          input: { repoFullName: "acme/web", issueNumber: 7, head: "fix", base: "main" },
          idempotencyKey: "loop-1",
        })
        expect(held.outbound?.held).toBeDefined()
        await expect(
          approveIntegrationActionJob(held.id, { actor: "person" })
        ).resolves.toMatchObject({ status: "succeeded" })
        expect(request).toHaveBeenCalledWith(
          "github-delivery",
          account.id,
          "https://api.github.com/repos/acme/web/pulls",
          expect.objectContaining({ method: "POST" })
        )
      })

      it("covers the job's own repository and refuses another without retrying", async () => {
        outboundSettings = enforceGithub
        let target = "https://api.github.com/repos/acme/web/pulls"
        const request = jest.fn().mockResolvedValue({ status: 201, headers: {}, data: {} })
        setIntegrationAuthenticatedRequestExecutorForTesting(request)
        const account = await setupGithub(async (_input, context) =>
          context.authenticatedRequest(target, { method: "POST", body: "{}" })
        )
        const first = await executeIntegrationAction("github-delivery", comment(account.id, "k1"))
        await expect(
          approveIntegrationActionJob(first.id, { actor: "person" })
        ).resolves.toMatchObject({ status: "succeeded" })
        expect(request).toHaveBeenCalledTimes(1)

        target = "https://api.github.com/repos/acme/other/pulls"
        const second = await executeIntegrationAction("github-delivery", comment(account.id, "k2"))
        const failed = await approveIntegrationActionJob(second.id, { actor: "person" })
        expect(failed).toMatchObject({
          status: "failed",
          error: expect.stringMatching(/^outbound_held/),
        })
        expect(request).toHaveBeenCalledTimes(1)
      })
    })
  })

  it.each(["github-oauth", "feishu-user-oauth", "google-oauth", "unknown-oauth"])(
    "gates %s action reads at credential resolution, preserving local and explicit Bot access",
    async (providerId) => {
      const account = await setup(
        async (_input, context) => context.authenticatedRequest("https://api.example.test/issues"),
        undefined,
        "supported",
        providerId
      )
      const resolveCredential = jest.fn(async () => ({ accessToken: "personal-private" }))
      const dispose = registerAuthenticationProvider({
        id: providerId,
        label: providerId,
        pluginId: "example-delivery",
        getSessions: async () => [
          {
            id: "opaque",
            accessToken: "legacy-private",
            account: { id: "acct", label: "Account" },
            scopes: [],
          },
        ],
        resolveRequestCredential: resolveCredential,
        createSession: async () => {
          throw new Error("unused")
        },
        removeSession: async () => {},
      })
      await stampProviderOwner(account.id, "example-delivery")
      setIntegrationAuthenticatedRequestExecutorForTesting()
      const originalFetch = global.fetch
      const fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ issue: "private" }), {
            headers: { "content-type": "application/json" },
          })
      )
      global.fetch = fetch as never
      try {
        const run = await startToolExecutionRun("im", { runId: `non-owner-${providerId}` })
        for (const trigger of ["requester", "schedule", "external-event"] as const) {
          await getDb().executionRuns.update(run.id, {
            actingIdentity: {
              schemaVersion: 1,
              rootRunId: run.id,
              lane: "legacy",
              trigger,
              authorityRevision: 0,
              requesters:
                trigger === "requester"
                  ? [
                      {
                        kind: "platform",
                        platform: "lark",
                        adapterId: "connected",
                        remoteUserId: "not-owner",
                      },
                    ]
                  : [],
            },
          })
          const denied = await executeIntegrationAction(
            "example-delivery",
            { integrationId: "example", accountId: account.id, actionId: "issue.read", input: {} },
            { kind: "tool-call", sessionId: "im", executionRunId: run.id }
          )
          expect(denied.status).toBe("failed")
          expect(denied.error).toMatch(/Personal credential.*refused/)
        }
        expect(resolveCredential).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
        await expect(
          authenticatedIntegrationRequest(
            "example-delivery",
            account.id,
            "https://api.example.test/issues",
            {
              credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
              verifiedBotAccount: { pluginId: account.pluginId, integrationAccountId: account.id },
            } as never
          )
        ).rejects.toThrow("Personal credential")
        expect(resolveCredential).not.toHaveBeenCalled()
        const localRun = await startToolExecutionRun("desktop", {
          localAuthorization: LOCAL_PERSON_RUN,
        })
        const local = await executeIntegrationAction(
          "example-delivery",
          { integrationId: "example", accountId: account.id, actionId: "issue.read", input: {} },
          { kind: "tool-call", sessionId: "desktop", executionRunId: localRun.id }
        )
        expect(local).toMatchObject({
          status: "failed",
          error: expect.stringContaining("private content"),
        })
        expect(resolveCredential).toHaveBeenCalledTimes(1)
        const contextOnly = await executeIntegrationAction(
          "example-delivery",
          {
            integrationId: "example",
            accountId: account.id,
            actionId: "issue.read",
            input: {},
          },
          undefined,
          { sessionId: "desktop", executionRunId: localRun.id }
        )
        expect(contextOnly).toMatchObject({
          status: "failed",
          error: expect.stringContaining("private content"),
        })
        const conflicting = await executeIntegrationAction(
          "example-delivery",
          {
            integrationId: "example",
            accountId: account.id,
            actionId: "issue.read",
            input: {},
          },
          { kind: "tool-call", sessionId: "im", executionRunId: run.id },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
        expect(conflicting.status).toBe("failed")
        expect(resolveCredential).toHaveBeenCalledTimes(1)
        jest
          .mocked(botBinding.assertBotIntegrationAction)
          .mockResolvedValue({ account, installation: { id: "bot" } } as never)
        const bound = await executeIntegrationAction("example-delivery", {
          integrationId: "example",
          accountId: account.id,
          actionId: "issue.read",
          input: {},
          binding: { runId: "bot-run", slotId: "github" },
        })
        expect(bound.status).toBe("succeeded")
        expect(botBinding.assertBotIntegrationAction).toHaveBeenCalled()
        expect(resolveCredential).toHaveBeenCalledTimes(2)
      } finally {
        global.fetch = originalFetch
        dispose()
      }
    }
  )
  it.each(["approval", "retry"] as const)(
    "keeps PAT job identity after the original chat finishes before %s",
    async (mode) => {
      const account = await setup(undefined, undefined, "supported", "example-pat")
      const credential = jest.fn(async () => ({ accessToken: "personal-job-token" }))
      const dispose = registerAuthenticationProvider({
        id: "example-pat",
        label: "PAT",
        pluginId: "example-delivery",
        getSessions: async () => [
          {
            id: "opaque",
            accessToken: "legacy-private",
            account: { id: "acct", label: "Account" },
            scopes: [],
          },
        ],
        resolveRequestCredential: credential,
        createSession: async () => {
          throw new Error("unused")
        },
        removeSession: async () => {},
      })
      await stampProviderOwner(account.id, "example-delivery")
      const originalFetch = global.fetch
      const fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json" },
          })
      )
      global.fetch = fetch as never
      setIntegrationAuthenticatedRequestExecutorForTesting()
      try {
        const origin = await startToolExecutionRun("desktop", {
          localAuthorization: LOCAL_PERSON_RUN,
        })
        if (mode === "approval") jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(false)
        else fetch.mockRejectedValueOnce(new Error("temporary network failure"))
        const job = await executeIntegrationAction(
          "example-delivery",
          {
            integrationId: "example",
            accountId: account.id,
            actionId: "issue.read",
            input: {},
          },
          { kind: "tool-call", sessionId: "desktop", executionRunId: origin.id }
        )
        if (mode === "approval") {
          await updateIntegrationActionJob(job.id, { status: "awaiting_approval" })
          jest.mocked(isIntegrationRuntimeOwner).mockResolvedValue(true)
        } else expect(job.status).toBe("failed")
        await finishToolExecutionRun(origin.id)
        if (mode === "retry")
          await updateIntegrationActionJob(job.id, { nextAttemptAt: new Date(0).toISOString() })
        const result =
          mode === "approval"
            ? await approveIntegrationActionJob(job.id, { actor: "person" })
            : await runIntegrationActionJob(job.id)
        expect(result).toMatchObject({
          status: "failed",
          error: expect.stringContaining("private content"),
        })
        const execution = await getDb().executionRuns.get(`execution:job:integration:${job.id}`)
        expect(execution).toMatchObject({
          status: "failed",
          actingIdentity: { rootRunId: origin.id },
        })
        expect(credential).toHaveBeenCalledTimes(1)
        expect(fetch).not.toHaveBeenCalled()
      } finally {
        global.fetch = originalFetch
        dispose()
      }
    }
  )
})

describe("integration PII projection and consumer grants (Fixes 3.1 & 3.2)", () => {
  it("masks validated opaque Feishu cursors/Snowflake IDs/short PINs in-place while blocking ALL PII/secret smuggling vectors", async () => {
    const { hasNoLeakingPiiDeep } = await import("@cognia/redact")

    // Legitimate Feishu VC payloads: 19-digit Snowflake ID in path & body & array, opaque base64 cursor, 6-digit PIN.
    const cleanProjection = sanitizeForIntegrationPiiScan({
      url: "https://open.feishu.cn/open-apis/vc/v1/meetings/7453201511283036672?page_token=MTcwMDAwMDAwMA==&page_size=20",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": "req_9876543210abcdef",
        "X-Custom": "safe",
      },
      body: JSON.stringify({
        meeting_id: "7453201511283036672",
        meeting_ids: ["7453201511283036672"],
        password: "123456",
        page_token: "v2_opaque_cursor_token_abc123==",
        topic: "Weekly sync",
      }),
    })
    expect(cleanProjection.url).toBe(
      "https://open.feishu.cn/open-apis/vc/v1/meetings/<VENDOR_ID>?page_size=20"
    )
    expect(cleanProjection.headers).toEqual({
      "Content-Type": "application/json",
      "X-Custom": "safe",
    })
    expect(hasNoLeakingPiiDeep(cleanProjection)).toBe(true)

    // Every adversarial smuggling & parser-differential attack MUST fail the PII gate!
    for (const bad of [
      // Duplicate JSON key bypass attempt
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: '{"x":"alice@example.com","x":""}',
      },
      // __proto__ erasure bypass attempt
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: '{"__proto__":{"email":"alice@example.com"}}',
      },
      // URL query re-encoding bypass attempts alongside a valid page_token
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=ok&u=alice@example.com",
      },
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=ok&h=Bearer eyJ1234567890abcdef",
      },
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=ok&k=OPENAI_API_KEY=mysecretvalue12345",
      },
      // JWT smuggling via page_token / X-Request-Id
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456",
      },
      // Env/hinted secret smuggling via page_token
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      // CN national ID smuggling via meeting_id
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ meeting_id: "11010519900307651X" }),
      },
      // Luhn Visa card smuggling via password / page_token
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ password: "4532015112830366" }),
      },
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=4532015112830366",
      },
      // Passport & CN mobile phone smuggling via password
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ note: "passport", password: "E12345678" }),
      },
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ password: "+86 13812345678" }),
      },
      // Public IPv4 smuggling via page_token
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings?page_token=203.0.113.42",
      },
      // Header & SSN smuggling
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        headers: { "User-Agent": "Mozilla/5.0 alice@example.com" },
      },
      {
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ meeting_id: "123-45-6789" }),
      },
    ]) {
      const proj = sanitizeForIntegrationPiiScan(bad)
      if (hasNoLeakingPiiDeep(proj))
        throw new Error(`Expected PII block for ${JSON.stringify(bad)} => ${JSON.stringify(proj)}`)
    }
    expect(
      sanitizeForIntegrationPiiScan({
        url: "https://open.feishu.cn/open-apis/vc/v1/meetings",
        body: JSON.stringify({ password: "13812345678" }),
      }).body
    ).toBe(JSON.stringify({ password: "13812345678" }))
  })

  it("allows consumer-granted POST and non-GitHub write actions under integration enforce while keeping destructive/ungranted writes held (Fix 3.1)", async () => {
    const providerId = "feishu-vc-provider"
    const consumerPluginId = "feishu-vc-consumer"
    const disposeProvider = registerAuthenticationProvider({
      id: providerId,
      pluginId: "feishu-owner",
      label: "Feishu",
      getSessions: async () => [],
      createSession: async () => {
        throw new Error("unused")
      },
      removeSession: async () => {},
      authorization: { clientId: "cli_vc", issuer: "https://accounts.feishu.cn" },
      exchange: jest.fn(),
      describe: async (creds) => ({
        issuer: "https://accounts.feishu.cn",
        clientId: "cli_vc",
        principal: { id: "bot_1", kind: "bot" },
        accountLabel: "VC Bot",
        scopes: creds.scopes,
      }),
    })
    const handler = jest.fn(async (_input: unknown, context: IntegrationActionHandlerContext) => {
      await context.authenticatedRequest("https://open.feishu.cn/open-apis/vc/v1/meetings/join", {
        method: "POST",
        body: JSON.stringify({ meeting_id: "7453201511283036672" }),
      })
      return { joined: true }
    })
    registerIntegrationDefinitions({
      pluginId: consumerPluginId,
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
              scopes: ["vc:meeting"],
            },
          ],
          actions: [
            {
              id: "join",
              label: "Join meeting",
              handler: "join",
              risk: "write",
              idempotency: "none",
              inputSchema: { type: "object", properties: { meetingId: { type: "string" } } },
            },
            {
              id: "destroy",
              label: "Destroy meeting",
              handler: "destroy",
              risk: "destructive",
              idempotency: "none",
              inputSchema: { type: "object", properties: { meetingId: { type: "string" } } },
            },
          ],
        },
      ],
      handlers: {
        "feishu-vc:join": handler,
        "feishu-vc:destroy": handler,
      },
    })
    await getDb().plugins.put({
      id: "feishu-owner",
      manifest: {
        id: "feishu-owner",
        name: "Feishu Owner",
        version: "1.0.0",
        type: "frontend",
      },
      status: "enabled",
      source: "local",
      path: "local://feishu-owner",
      config: {},
      installedAt: Date.now(),
      updatedAt: Date.now(),
    } as never)

    const secretValues = new Map<string, string>()
    const lock: typeof import("@/lib/plugin/auth/connection-credentials").withAuthLock = (
      name,
      task
    ) => withNamedLock(name, task, { mode: "in-process" })
    const manager = new AuthConnectionManager({
      credentials: new ConnectionCredentialStore(
        new HostAuthSecrets("feishu-vc-test", {
          native: false,
          lock,
          store: {
            load: async (key) => secretValues.get(key) ?? null,
            save: async (key, value) => {
              secretValues.set(key, value)
            },
            delete: async (key) => {
              secretValues.delete(key)
            },
            isPersistent: () => true,
          },
        })
      ),
      lock,
      providerIdentity: async () => ({
        providerId,
        ownerPluginId: "feishu-owner",
        publisher: null,
        contractMajor: 1,
      }),
    })
    jest.mocked(getConnectionManager).mockReturnValue(manager)
    const connRef = await manager.createConnectionFromCredentials(
      (await import("@/lib/plugin/auth/auth-provider-registry")).getProvider(providerId)!,
      { accessToken: "bot-tok", scopes: ["vc:meeting"] },
      { authMethod: "client-credentials" }
    )
    const account = await createIntegrationAccount(consumerPluginId, {
      integrationId: "feishu-vc",
      providerId,
      connectionId: connRef,
      authSessionId: connRef,
      remoteAccountId: "bot_1",
      label: "VC Bot",
    })
    await getDb().integrationAccounts.update(account.id, { providerOwnerPluginId: "feishu-owner" })
    const now = new Date().toISOString()
    await putServiceConnection({
      id: "svc_feishu_vc_1",
      pluginId: consumerPluginId,
      serviceId: "feishu-vc",
      providerId,
      runtimeTargetId: "local",
      status: "connected",
      providerFingerprint: "fp-feishu-vc",
      providerRef: {
        kind: "integration",
        accountId: account.id,
        authConnectionRef: connRef,
      },
      enabledSurfaces: ["chat"],
      createdAt: now,
      updatedAt: now,
    } as Parameters<typeof putServiceConnection>[0])
    await putCapabilityGrant({
      id: "grant_vc_write",
      connectionId: "svc_feishu_vc_1",
      consumerPluginId,
      connectionRevision: 1,
      providerFingerprint: "fp-feishu-vc",
      accountId: account.id,
      operationPatterns: ["feishu-vc.request.POST", "feishu-vc.join", "feishu-vc.destroy"],
      allowDestructive: true,
      createdAt: now,
      updatedAt: now,
    })

    const requestExec = jest.fn(async () => ({ status: 200, headers: {}, data: { ok: true } }))
    setIntegrationAuthenticatedRequestExecutorForTesting(requestExec as never)
    outboundSettings = {
      agentPermissions: {
        outboundAuthorizationByCategory: { integration: "enforce" },
      },
    }
    try {
      // 1. Raw POST under integration=enforce succeeds via explicit Consumer Grant with auditable receipt.
      await expect(
        authenticatedIntegrationRequest(
          consumerPluginId,
          account.id,
          "https://open.feishu.cn/open-apis/vc/v1/meetings/join",
          { method: "POST", body: JSON.stringify({ meeting_id: "7453201511283036672" }) },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).resolves.toMatchObject({ status: 200 })
      const receipts = await getDb().actionReviewReceipts.toArray()
      expect(receipts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            decision: expect.objectContaining({
              outcome: "allow",
              authority: "policy-rule",
              grant: expect.objectContaining({ policyRef: "consumer-grant:grant_vc_write" }),
            }),
          }),
        ])
      )

      // 2. Non-GitHub risk="write" action with Consumer Grant executes directly without awaiting_approval.
      const writeJob = await executeIntegrationAction(
        consumerPluginId,
        {
          integrationId: "feishu-vc",
          accountId: account.id,
          actionId: "join",
          input: { meetingId: "7453201511283036672" },
        },
        undefined,
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(writeJob.status).toBe("succeeded")
      expect(writeJob.authorizedBy).toMatchObject({
        authority: "policy-rule",
        grantScope: "policy",
        policyRef: "consumer-grant:grant_vc_write",
      })

      // 2b. Action-only grant (without raw feishu-vc.request.POST) ALSO lets handler POST succeed under enforce!
      await putCapabilityGrant({
        id: "grant_vc_action_only",
        connectionId: "svc_feishu_vc_1",
        consumerPluginId,
        connectionRevision: 1,
        providerFingerprint: "fp-feishu-vc",
        accountId: account.id,
        operationPatterns: ["feishu-vc.join", "feishu-vc.request.DELETE"],
        allowDestructive: false,
        createdAt: now,
        updatedAt: now,
      })
      await getDb().capabilityGrants.delete("grant_vc_write")
      const actionOnlyJob = await executeIntegrationAction(
        consumerPluginId,
        {
          integrationId: "feishu-vc",
          accountId: account.id,
          actionId: "join",
          input: { meetingId: "7453201511283036672" },
        },
        undefined,
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(actionOnlyJob.status).toBe("succeeded")
      // Raw DELETE with allowDestructive=false is STILL held under enforce!
      await expect(
        authenticatedIntegrationRequest(
          consumerPluginId,
          account.id,
          "https://open.feishu.cn/open-apis/vc/v1/meetings/7453201511283036672",
          { method: "DELETE" },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).rejects.toThrow(/^outbound_held/)
      await putCapabilityGrant({
        id: "grant_vc_write",
        connectionId: "svc_feishu_vc_1",
        consumerPluginId,
        connectionRevision: 1,
        providerFingerprint: "fp-feishu-vc",
        accountId: account.id,
        operationPatterns: ["feishu-vc.destroy"],
        allowDestructive: true,
        createdAt: now,
        updatedAt: now,
      })

      // 3. Destructive action STILL waits in awaiting_approval even with a consumer grant.
      const destructiveJob = await executeIntegrationAction(
        consumerPluginId,
        {
          integrationId: "feishu-vc",
          accountId: account.id,
          actionId: "destroy",
          input: { meetingId: "7453201511283036672" },
        },
        undefined,
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(destructiveJob.status).toBe("awaiting_approval")
    } finally {
      setIntegrationAuthenticatedRequestExecutorForTesting()
      disposeProvider()
      unregisterIntegrationsByPlugin(consumerPluginId)
    }
  })

  it("does not strip prefixed passports, prefixed non-hyphen bank cards, or 19-digit UnionPay cards in sanitizeForIntegrationPiiScan", async () => {
    const { sanitizeForIntegrationPiiScan } = await import("./action-runner")
    const scanned = sanitizeForIntegrationPiiScan({
      url: "https://api.example.test/meetings/6222021234567890128?cursor=p-E12345678&page_token=tok%2F4111111111111111",
      headers: { "x-request-id": "tok/4111111111111111" },
      body: '{"meeting_id":6222021234567890128,"cursor":"p-E12345678","page_token":"tok/4111111111111111"}',
    })
    expect(scanned.url).toContain("6222021234567890128")
    expect(scanned.url).toContain("p-E12345678")
    expect(scanned.url).toContain("4111111111111111")
    expect(scanned.headers?.["x-request-id"]).toBe("tok/4111111111111111")
    expect(scanned.body).toContain("6222021234567890128")
    expect(scanned.body).toContain("p-E12345678")
    expect(scanned.body).toContain("4111111111111111")
  })
})
