/** @jest-environment jsdom */

import { setupDbTestFixture } from "./test-fixture"

import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { getDb } from "./schema"
import {
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "@/lib/external-services/catalog"
import {
  appendIntegrationAudit,
  bindIntegrationAccountConnection,
  cancelIntegrationActionJobRecord,
  claimIntegrationActionJob,
  claimIntegrationEventProjection,
  createIntegrationAccount,
  createIntegrationSubscription,
  enqueueIntegrationActionJob,
  findIntegrationActionJobByIdempotencyKey,
  getIntegrationAccount,
  getIntegrationIngressEndpoint,
  getIntegrationActionJob,
  hasIntegrationHistory,
  INTEGRATION_EVENT_RETENTION_MS,
  INTEGRATION_PLUGIN_WAIT_MS,
  INTEGRATION_PROJECTION_MAX_ATTEMPTS,
  insertIntegrationEvent,
  listAllIntegrationAccounts,
  listDueIntegrationEventProjections,
  listIntegrationEventAccounts,
  listFailedIntegrationEvents,
  listIntegrationAccounts,
  listIntegrationAudit,
  listIntegrationSubscriptions,
  listIntegrationActionJobs,
  type IntegrationJobList,
  listDueIntegrationActionJobIds,
  listIntegrationActionJobAccounts,
  pruneIntegrationEvents,
  pruneIntegrationRetention,
  reconcileWaitingIntegrationEvents,
  recordIntegrationEventProjection,
  removeIntegrationAccount,
  requeueFailedIntegrationEvent,
  saveIntegrationEventStep,
  setIntegrationAccountOutboundRecipients,
  updateIntegrationAccount,
  updateIntegrationSubscription,
  updateIntegrationActionJob,
  wakeIntegrationActionJobs,
  reconcileIntegrationJobExecutions,
  cancelIntegrationActionJobsByPlugin,
} from "./integrations"
import { startJobExecutionRun } from "@/lib/execution/acting-authority"
import {
  registerAuthenticationProvider,
  releaseAuthProviderOwnership,
} from "@/lib/plugin/auth/auth-provider-registry"

describe("Integration persistence", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  const createExecutionJob = async () => {
    const job = await enqueueIntegrationActionJob({
      pluginId: "test",
      integrationId: "test",
      accountId: "account",
      actionId: "write",
      input: {},
      status: "awaiting_approval",
      risk: "write",
      source: "manual",
      attempts: 0,
      maxAttempts: 1,
    })
    await startJobExecutionRun(`integration:${job.id}`)
    return job
  }
  const execution = (id: string) => getDb().executionRuns.get(`execution:job:integration:${id}`)

  it.each(["succeeded", "failed", "deadlettered", "cancelled"] as const)(
    "settles %s through the DB lifecycle without runner finally",
    async (status) => {
      const job = await createExecutionJob()
      if (status === "cancelled") await cancelIntegrationActionJobRecord(job.id)
      else await updateIntegrationActionJob(job.id, { status })
      expect(await execution(job.id)).toMatchObject({
        status:
          status === "succeeded" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
      })
    }
  )

  it("settles held executions when their plugin is unregistered", async () => {
    const job = await createExecutionJob()
    await cancelIntegrationActionJobsByPlugin("test")
    expect(await execution(job.id)).toMatchObject({ status: "cancelled" })
  })

  it("settles bulk account deletion while preserving terminal and unrelated executions", async () => {
    const account = await createIntegrationAccount("test", {
      integrationId: "test",
      providerId: "vendor",
      authSessionId: "auth",
      remoteAccountId: "remote",
      label: "Removed account",
    })
    const held = await createExecutionJob()
    const completed = await createExecutionJob()
    const keep = await createExecutionJob()
    await getDb().integrationActionJobs.update(held.id, { accountId: account.id })
    await getDb().integrationActionJobs.update(completed.id, { accountId: account.id })
    await updateIntegrationActionJob(completed.id, { status: "succeeded" })
    await removeIntegrationAccount("test", account.id)
    expect(await getIntegrationActionJob(held.id)).toBeUndefined()
    expect(await getIntegrationActionJob(completed.id)).toBeUndefined()
    expect(await execution(held.id)).toMatchObject({ status: "cancelled" })
    expect(await execution(completed.id)).toMatchObject({ status: "completed" })
    expect(await getIntegrationActionJob(keep.id)).toBeDefined()
    expect(await execution(keep.id)).toMatchObject({ status: "running" })
  })

  it("reconciles terminal and missing jobs without closing held work", async () => {
    const terminal = await createExecutionJob(),
      missing = await createExecutionJob(),
      held = await createExecutionJob()
    await getDb().integrationActionJobs.update(terminal.id, { status: "failed" })
    await getDb().integrationActionJobs.delete(missing.id)
    await reconcileIntegrationJobExecutions()
    expect(await execution(terminal.id)).toMatchObject({ status: "failed" })
    expect(await execution(missing.id)).toMatchObject({ status: "cancelled" })
    expect(await execution(held.id)).toMatchObject({ status: "running" })
  })

  it("keeps cancelled bound-account writes as security records after uninstall", async () => {
    const account = await createIntegrationAccount("consumer", {
      integrationId: "items",
      providerId: "vendor",
      authSessionId: "unused",
      connectionId: "shared",
      remoteAccountId: "remote",
      label: "Account",
    })
    const job = await enqueueIntegrationActionJob({
      pluginId: "consumer",
      integrationId: "items",
      accountId: account.id,
      actionId: "write",
      status: "running",
      risk: "write",
      source: "manual",
      input: {},
      attempts: 1,
      maxAttempts: 3,
    })
    await cancelIntegrationActionJobRecord(job.id)
    await removeIntegrationAccount("consumer", account.id)
    expect(await getIntegrationActionJob(job.id)).toMatchObject({
      status: "cancelled",
      remoteOutcome: "unknown",
    })
    expect(
      await claimIntegrationActionJob(job.id, { owner: "later", leaseMs: 1000 })
    ).toBeUndefined()
  })

  it("creates and narrowly binds connection-backed accounts without changing legacy handles", async () => {
    const input = {
      integrationId: "example",
      providerId: "oauth",
      authSessionId: "legacy",
      remoteAccountId: "user",
      label: "User",
    }
    const legacy = await createIntegrationAccount("consumer", input)
    expect(legacy.connectionId).toBeUndefined()
    const connected = await createIntegrationAccount("consumer", {
      ...input,
      authSessionId: "connected-session",
      remoteAccountId: "other-user",
      connectionId: "ref-1",
    })
    expect((await getIntegrationAccount("consumer", connected.id))?.connectionId).toBe("ref-1")
    await expect(bindIntegrationAccountConnection("other", legacy.id, "ref-2")).rejects.toThrow(
      "not found"
    )
    await expect(bindIntegrationAccountConnection("consumer", legacy.id, " ")).rejects.toThrow(
      "connection"
    )
    await bindIntegrationAccountConnection("consumer", legacy.id, "ref-2")
    await updateIntegrationAccount("consumer", legacy.id, { connectionId: "forged" } as never)
    expect(await getIntegrationAccount("consumer", legacy.id)).toMatchObject({
      connectionId: "ref-2",
      authSessionId: "legacy",
    })
  })

  it("wakes the waiting jobs of an account, and no others", async () => {
    const later = "2099-01-01T00:00:00.000Z"
    const job = (accountId: string, status: "retry_wait" | "queued" | "failed") =>
      enqueueIntegrationActionJob({
        pluginId: "consumer",
        integrationId: "example",
        accountId,
        actionId: "write",
        input: {},
        status,
        risk: "write",
        source: "manual",
        attempts: 0,
        maxAttempts: 3,
        nextAttemptAt: later,
      })
    const [mine, done, others] = [
      await job("mine", "retry_wait"),
      await job("mine", "failed"),
      await job("other", "retry_wait"),
    ]
    const now = "2026-12-30T10:00:00.000Z"
    await wakeIntegrationActionJobs(["mine"], now)
    const next = async (id: string) => (await getIntegrationActionJob(id))!.nextAttemptAt
    expect(await next(mine.id)).toBe(now)
    expect(await next(done.id)).toBe(later)
    expect(await next(others.id)).toBe(later)
  })

  it("atomically reuses a connection-backed account under concurrent creation", async () => {
    const input = {
      integrationId: "example",
      providerId: "vendor",
      connectionId: "ref",
      authSessionId: "ref",
      remoteAccountId: "user",
      label: "Account",
    }
    const [first, second] = await Promise.all([
      createIntegrationAccount("consumer", input),
      createIntegrationAccount("consumer", input),
    ])
    expect(first.id).toBe(second.id)
    expect(await listIntegrationAccounts("consumer")).toHaveLength(1)
    expect((await createIntegrationAccount("other", input)).id).not.toBe(first.id)
    expect(
      (await createIntegrationAccount("consumer", { ...input, integrationId: "other" })).id
    ).not.toBe(first.id)
    expect(
      (await createIntegrationAccount("consumer", { ...input, connectionId: "other-ref" })).id
    ).not.toBe(first.id)
  })

  it("preserves legacy duplicate-account rejection", async () => {
    const input = {
      integrationId: "example",
      providerId: "vendor",
      authSessionId: "session",
      remoteAccountId: "user",
      label: "Account",
    }
    await createIntegrationAccount("consumer", input)
    await expect(createIntegrationAccount("consumer", input)).rejects.toMatchObject({
      name: "ConstraintError",
    })
  })

  it.each([null, "provider-owner"])(
    "stamps the current provider owner %s when creating an account",
    async (owner) => {
      const dispose = registerAuthenticationProvider({
        id: "review-provider",
        pluginId: owner,
        label: "Provider",
        getSessions: async () => [],
        createSession: async () => {
          throw new Error("not used")
        },
        removeSession: async () => undefined,
      })
      try {
        const account = await createIntegrationAccount("consumer", {
          integrationId: "example",
          providerId: "review-provider",
          authSessionId: "session",
          remoteAccountId: "user",
          label: "User",
          providerOwnerPluginId: "forged-owner",
        } as unknown as Parameters<typeof createIntegrationAccount>[1])
        expect(account.providerOwnerPluginId).toBe(owner)
        expect((await getDb().integrationAccounts.get(account.id))?.providerOwnerPluginId).toBe(
          owner
        )
      } finally {
        dispose()
        if (owner) releaseAuthProviderOwnership(owner)
      }
    }
  )

  it("leaves an account created without a registered provider unbound, even through a patch", async () => {
    const account = await createIntegrationAccount("consumer", {
      integrationId: "example",
      providerId: "unregistered-provider",
      authSessionId: "session",
      remoteAccountId: "user",
      label: "User",
    })
    expect(account.providerOwnerPluginId).toBeUndefined()
    await updateIntegrationAccount("consumer", account.id, {
      providerOwnerPluginId: "forged",
    } as unknown as Parameters<typeof updateIntegrationAccount>[2])
    expect(
      (await getDb().integrationAccounts.get(account.id))?.providerOwnerPluginId
    ).toBeUndefined()
  })

  it("retains pending cleanup and uninstall markers while pruning old audit entries", async () => {
    const old = "2026-01-01T00:00:00.000Z"
    await getDb().integrationAudit.bulkAdd(
      ["access.cleanup.pending", "auth.provider-uninstalling", "action.completed"].map((kind) => ({
        id: kind,
        pluginId: "owner",
        integrationId: "example",
        kind,
        outcome: "succeeded" as const,
        createdAt: old,
      }))
    )
    expect(await pruneIntegrationRetention(Date.parse("2026-10-31T00:00:00Z"))).toMatchObject({
      audit: 1,
    })
    expect((await getDb().integrationAudit.toArray()).map((row) => row.kind).sort()).toEqual([
      "access.cleanup.pending",
      "auth.provider-uninstalling",
    ])
  })

  it("preserves immutable account identity while allowing host health updates", async () => {
    const account = await createIntegrationAccount("owner", {
      integrationId: "example",
      providerId: "oauth",
      authSessionId: "session",
      remoteAccountId: "user",
      label: "User",
    })
    const updated = await updateIntegrationAccount("owner", account.id, {
      id: "forged",
      pluginId: "squatter",
      label: "Renamed",
      health: "healthy",
      ingressEndpoint: "https://ingress.example.com/hook",
    } as unknown as Parameters<typeof updateIntegrationAccount>[2])
    expect(updated).toMatchObject({
      id: account.id,
      pluginId: "owner",
      label: "Renamed",
      health: "healthy",
      ingressEndpoint: "https://ingress.example.com/hook",
    })
    expect(await getDb().integrationAccounts.get("forged")).toBeUndefined()
    expect(await getIntegrationAccount("owner", account.id)).toEqual(updated)
  })

  it("isolates accounts and subscriptions by owning plugin", async () => {
    const github = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-oauth",
      authSessionId: "opaque-gh",
      remoteAccountId: "octocat",
      label: "Octocat",
    })
    await createIntegrationAccount("gitlab-delivery", {
      integrationId: "gitlab",
      providerId: "gitlab-oauth",
      authSessionId: "opaque-gl",
      remoteAccountId: "octocat",
      label: "GitLab Octocat",
    })
    await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: github.id,
      resourceKind: "repository",
      resourceId: "cognia/app",
      eventTypes: ["pull_request.updated"],
    })

    await expect(listIntegrationAccounts("github-delivery")).resolves.toHaveLength(1)
    await expect(listIntegrationSubscriptions("github-delivery", github.id)).resolves.toHaveLength(
      1
    )
    await expect(listIntegrationSubscriptions("gitlab-delivery", github.id)).resolves.toHaveLength(
      0
    )
  })

  it("persists the integration account wire key in projected service connections", async () => {
    registerExternalServices("github-delivery", [
      {
        id: "issues",
        label: "Issues",
        fallbackPolicy: "never",
        providers: [
          {
            id: "github",
            kind: "integration",
            contributionId: "github",
            priority: 1,
            surfaces: ["chat"],
          },
        ],
      },
    ])
    try {
      const account = await createIntegrationAccount("github-delivery", {
        integrationId: "github",
        providerId: "github-pat",
        authSessionId: "opaque",
        remoteAccountId: "octocat",
        label: "Octocat",
      })
      const connection = await getDb().serviceConnections.get(
        `integration:${account.id}:issues:github`
      )
      expect(connection?.providerRef).toEqual({ kind: "integration", accountId: account.id })
    } finally {
      unregisterExternalServicesByPlugin("github-delivery")
    }
  })

  it("stores an account's unattended repository list only through its own writer", async () => {
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-oauth",
      authSessionId: "opaque-gh",
      remoteAccountId: "octocat",
      label: "Octocat",
    })
    const repo = {
      recipient: {
        kind: "repository" as const,
        channel: "github",
        recipient: "github:github.com/acme/web",
      },
      addedAt: 1,
      addedBy: "local-user" as const,
    }
    await expect(
      setIntegrationAccountOutboundRecipients("github-delivery", account.id, [repo])
    ).resolves.toMatchObject({ outboundRecipients: [repo] })

    // A generic patch cannot replace it.
    await updateIntegrationAccount("github-delivery", account.id, {
      label: "Renamed",
      outboundRecipients: [],
    } as Parameters<typeof updateIntegrationAccount>[2])
    await expect(getIntegrationAccount("github-delivery", account.id)).resolves.toMatchObject({
      label: "Renamed",
      outboundRecipients: [repo],
    })

    // Only GitHub repositories, in the engine's form, for an account of this plugin.
    await expect(
      setIntegrationAccountOutboundRecipients("github-delivery", account.id, [
        {
          ...repo,
          recipient: { kind: "conversation", channel: "lark", recipient: "conv:lark:bot:oc_1" },
        },
      ])
    ).rejects.toThrow(/not a GitHub repository/)
    await expect(
      setIntegrationAccountOutboundRecipients("github-delivery", account.id, [
        { ...repo, addedBy: "plugin" } as unknown as typeof repo,
      ])
    ).rejects.toThrow(/Invalid outbound recipients/)
    await expect(
      setIntegrationAccountOutboundRecipients("other-plugin", account.id, [repo])
    ).rejects.toThrow(/was not found/)

    await setIntegrationAccountOutboundRecipients("github-delivery", account.id, [])
    await expect(getIntegrationAccount("github-delivery", account.id)).resolves.toMatchObject({
      outboundRecipients: [],
    })
  })

  it("lists accounts across plugins, narrowed by integration", async () => {
    // A Bot credential slot names an integration, and the account satisfying
    // it may belong to a plugin other than the one that shipped the Bot.
    await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-oauth",
      authSessionId: "opaque-gh",
      remoteAccountId: "octocat",
      label: "Octocat",
    })
    await createIntegrationAccount("some-other-plugin", {
      integrationId: "github",
      providerId: "github-oauth",
      authSessionId: "opaque-gh2",
      remoteAccountId: "hubot",
      label: "Hubot",
    })
    await createIntegrationAccount("gitlab-delivery", {
      integrationId: "gitlab",
      providerId: "gitlab-oauth",
      authSessionId: "opaque-gl",
      remoteAccountId: "octocat",
      label: "GitLab Octocat",
    })

    const github = await listAllIntegrationAccounts({ integrationId: "github" })
    expect(github.map((a) => a.label).sort()).toEqual(["Hubot", "Octocat"])
    await expect(listAllIntegrationAccounts()).resolves.toHaveLength(3)
  })

  it("shares one host-owned ingress endpoint across account subscriptions", async () => {
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: "opaque-gh",
      remoteAccountId: "42",
      label: "Installation 42",
    })
    const first = await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: account.id,
      resourceKind: "repository",
      resourceId: "cognia/one",
      eventTypes: ["issues.opened"],
      ingressSecretHandle: "github-hook-secret",
    })
    const second = await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: account.id,
      resourceKind: "repository",
      resourceId: "cognia/two",
      eventTypes: ["issues.opened"],
      ingressSecretHandle: "github-hook-secret",
    })

    expect(first.ingressRouteId).toBe(second.ingressRouteId)
    expect(await getIntegrationIngressEndpoint("github-delivery", account.id)).toMatchObject({
      accountId: account.id,
      routeId: first.ingressRouteId,
      secretHandle: "github-hook-secret",
    })
    expect((await getIntegrationAccount("github-delivery", account.id))?.ingressEndpoint).toEqual(
      await getIntegrationIngressEndpoint("github-delivery", account.id)
    )
  })

  it("keeps one subscription when the same one is asked for again, even at once", async () => {
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: "opaque-gh",
      remoteAccountId: "42",
      label: "Installation 42",
    })
    const input = {
      integrationId: "github",
      accountId: account.id,
      resourceKind: "repository",
      resourceId: "Cognia/One",
      eventTypes: ["issues.opened", "issue_comment.created"],
      inboxProjectionId: "threads",
    }
    const [first, second] = await Promise.all([
      createIntegrationSubscription("github-delivery", input),
      createIntegrationSubscription("github-delivery", {
        ...input,
        resourceId: "cognia/one",
        eventTypes: [...input.eventTypes].reverse(),
      }),
    ])
    expect(second.id).toBe(first.id)

    await updateIntegrationSubscription("github-delivery", first.id, { enabled: false })
    const again = await createIntegrationSubscription("github-delivery", {
      ...input,
      ingressSecretHandle: "hook-secret",
    })
    expect(again).toMatchObject({
      id: first.id,
      enabled: true,
      ingressSecretHandle: "hook-secret",
      ingressRouteId: expect.any(String),
    })
    expect(await listIntegrationSubscriptions("github-delivery", account.id)).toHaveLength(1)

    for (const other of [
      { resourceId: "cognia/two" },
      { inboxProjectionId: undefined },
      { eventTypes: ["issues.opened"] },
    ]) {
      await createIntegrationSubscription("github-delivery", { ...input, ...other })
    }
    expect(await listIntegrationSubscriptions("github-delivery", account.id)).toHaveLength(4)
  })

  it("pauses a subscription without losing its configuration", async () => {
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: "opaque-gh",
      remoteAccountId: "42",
      label: "Installation 42",
    })
    const subscription = await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: account.id,
      resourceId: "cognia/private",
      eventTypes: ["issues.opened"],
    })
    expect(
      await updateIntegrationSubscription("github-delivery", subscription.id, { enabled: false })
    ).toEqual({ ...subscription, enabled: false, updatedAt: expect.any(String) })
  })

  it("stores only explicitly approved HTTPS self-hosted origins", async () => {
    const account = await createIntegrationAccount("gitlab-delivery", {
      integrationId: "gitlab",
      providerId: "gitlab-token",
      authSessionId: "opaque",
      remoteAccountId: "self-hosted",
      label: "Company GitLab",
      approvedOrigins: ["https://gitlab.example.test/path"],
    })
    expect(account.approvedOrigins).toEqual(["https://gitlab.example.test"])

    await expect(
      createIntegrationAccount("gitlab-delivery", {
        integrationId: "gitlab",
        providerId: "gitlab-token",
        authSessionId: "opaque-2",
        remoteAccountId: "insecure",
        label: "Insecure GitLab",
        approvedOrigins: ["http://gitlab.example.test"],
      })
    ).rejects.toThrow(/must use HTTPS/)
  })

  it("persists action transitions and audit entries", async () => {
    const job = await enqueueIntegrationActionJob({
      pluginId: "linear-delivery",
      integrationId: "linear",
      accountId: "acct-linear",
      actionId: "issue.update",
      input: { issueId: "ENG-1" },
      status: "awaiting_approval",
      risk: "write",
      attempts: 0,
      maxAttempts: 5,
      source: "workflow",
    })

    await updateIntegrationActionJob(job.id, {
      status: "succeeded",
      attempts: 1,
      output: { ok: true },
    })
    await appendIntegrationAudit({
      pluginId: "linear-delivery",
      integrationId: "linear",
      accountId: "acct-linear",
      kind: "action.issue.update",
      outcome: "succeeded",
    })

    await expect(getIntegrationActionJob(job.id)).resolves.toMatchObject({
      status: "succeeded",
      attempts: 1,
      output: { ok: true },
    })
    await expect(getDb().integrationAudit.count()).resolves.toBe(1)
  })

  async function queuedJob() {
    return enqueueIntegrationActionJob({
      pluginId: "example",
      integrationId: "example",
      accountId: "account",
      actionId: "write",
      input: {},
      status: "queued",
      risk: "write",
      attempts: 0,
      maxAttempts: 5,
      source: "manual",
    })
  }

  const lease = { owner: "window-1", leaseMs: 1000 }

  it("checks admission against the durable retry before issuing a new lease", async () => {
    const job = await queuedJob()
    const retry = await updateIntegrationActionJob(job.id, {
      status: "retry_wait",
      attempts: 1,
      nextAttemptAt: new Date(0).toISOString(),
      error: "busy",
    })
    const canClaim = jest.fn(() => false)
    const deferred = { ...lease, canClaim }
    expect(await claimIntegrationActionJob(job.id, deferred)).toBeUndefined()
    expect(canClaim).toHaveBeenCalledWith(retry)
    expect(await getIntegrationActionJob(job.id)).toEqual(retry)
    expect(await claimIntegrationActionJob(job.id, lease)).toMatchObject({
      status: "running",
      attempts: 2,
    })
  })

  it("still settles expired or unresolvable writes while new claims are deferred", async () => {
    const now = Date.now()
    const job = await queuedJob()
    const claim = await claimIntegrationActionJob(job.id, lease, now)
    const deferred = { ...lease, canClaim: () => false }
    expect(await claimIntegrationActionJob(job.id, deferred, now + 999)).toBeUndefined()
    expect(await claimIntegrationActionJob(job.id, deferred, now + 1000)).toBeUndefined()
    expect(await getIntegrationActionJob(job.id)).toEqual(claim)
    await getDb().integrationActionJobs.update(job.id, {
      remoteWriteStartedAt: new Date(now).toISOString(),
    })
    expect(await claimIntegrationActionJob(job.id, deferred, now + 1000)).toBeUndefined()
    expect(await getIntegrationActionJob(job.id)).toMatchObject({
      status: "cancelled",
      remoteOutcome: "unknown",
      attempts: 1,
    })
    const retry = await queuedJob()
    await updateIntegrationActionJob(retry.id, {
      status: "retry_wait",
      attempts: 1,
      remoteOutcome: "unknown",
      nextAttemptAt: new Date(now).toISOString(),
    })
    expect(await claimIntegrationActionJob(retry.id, deferred, now)).toBeUndefined()
    expect(await getIntegrationActionJob(retry.id)).toMatchObject({
      status: "failed",
      remoteOutcome: "unknown",
      attempts: 1,
    })
  })

  it("lists the jobs to run now: expired claims, due retries, then queued by age", async () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString()
    const rows: Array<[string, Partial<IntegrationActionJob>]> = [
      ["queued-new", { status: "queued", createdAt: at(9) }],
      ["queued-old", { status: "queued", createdAt: at(1) }],
      ["retry-later", { status: "retry_wait", nextAttemptAt: at(31) }],
      ["retry-second", { status: "retry_wait", nextAttemptAt: at(30) }],
      ["retry-first", { status: "retry_wait", nextAttemptAt: at(5) }],
      ["claimed", { status: "running", claimLeaseExpiresAt: at(31) }],
      ["expired", { status: "running", claimLeaseExpiresAt: at(30) }],
      ["held", { status: "awaiting_approval" }],
      ["done", { status: "succeeded" }],
    ]
    for (const [id, patch] of rows) {
      const job = await queuedJob()
      await getDb().integrationActionJobs.delete(job.id)
      await getDb().integrationActionJobs.put({ ...job, id, idempotencyKey: id, ...patch })
    }
    expect(await listDueIntegrationActionJobIds(at(30))).toEqual([
      "expired",
      "retry-first",
      "retry-second",
      "queued-old",
      "queued-new",
    ])
    expect(await listIntegrationActionJobAccounts(["done", "gone", "held"])).toEqual([
      { id: "done", accountId: "account" },
      { id: "held", accountId: "account" },
    ])
  })

  it("rejects an expired owner's commit before another runner reclaims", async () => {
    const job = await queuedJob()
    const claim = (await claimIntegrationActionJob(job.id, lease))!
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.parse(claim.claimLeaseExpiresAt!))
    try {
      expect(
        await updateIntegrationActionJob(
          job.id,
          { status: "succeeded", output: "late" },
          {
            claimToken: claim.claimToken,
            audit: {
              pluginId: "example",
              integrationId: "example",
              kind: "late",
              outcome: "succeeded",
            },
          }
        )
      ).toEqual(claim)
      expect(await getDb().integrationAudit.count()).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })

  it("claims atomically, rejects early retries and fences stale executor writes and audits", async () => {
    const job = await queuedJob()
    const now = Date.now()
    await updateIntegrationActionJob(job.id, {
      status: "retry_wait",
      nextAttemptAt: new Date(now + 500).toISOString(),
    })
    expect(await claimIntegrationActionJob(job.id, lease, now)).toBeUndefined()
    const claims = await Promise.all([
      claimIntegrationActionJob(job.id, lease, now + 500),
      claimIntegrationActionJob(job.id, { ...lease, owner: "window-2" }, now + 500),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const first = claims.find(Boolean)!
    expect(first).toMatchObject({ status: "running", attempts: 1, claimToken: expect.any(String) })
    expect(await claimIntegrationActionJob(job.id, lease, now + 1499)).toBeUndefined()
    const replacement = await claimIntegrationActionJob(
      job.id,
      { ...lease, owner: "recovery" },
      now + 1500
    )
    expect(replacement?.claimToken).not.toBe(first.claimToken)
    for (const status of ["succeeded", "failed", "retry_wait"] as const) {
      expect(
        await updateIntegrationActionJob(
          job.id,
          { status, output: "stale" },
          {
            claimToken: first.claimToken,
            audit: {
              pluginId: "example",
              integrationId: "example",
              kind: "stale",
              outcome: "succeeded",
            },
          }
        )
      ).toEqual(replacement)
    }
    expect(await getDb().integrationAudit.count()).toBe(0)
  })

  it("review regression: cancels legacy running rows with no dispatch evidence", async () => {
    const job = await queuedJob()
    await updateIntegrationActionJob(job.id, { status: "running" })
    expect(await listDueIntegrationActionJobIds()).toEqual([job.id])
    expect(await claimIntegrationActionJob(job.id, lease)).toBeUndefined()
    expect(await getIntegrationActionJob(job.id)).toMatchObject({
      status: "cancelled",
      remoteOutcome: "unknown",
    })
    expect(await getDb().integrationAudit.toArray()).toEqual([
      expect.objectContaining({
        kind: "action.write.cancelled",
        detail: { jobId: job.id, remoteOutcome: "unknown" },
      }),
    ])
    expect(await listDueIntegrationActionJobIds()).toEqual([])
  })

  it("serializes dispatch markers and cancellation and cannot resurrect a cancelled row", async () => {
    const job = await queuedJob()
    const claimed = await claimIntegrationActionJob(job.id, lease)
    const condition = { claimToken: claimed!.claimToken }
    await updateIntegrationActionJob(
      job.id,
      { remoteWriteStartedAt: new Date().toISOString() },
      condition
    )
    const cancelled = await cancelIntegrationActionJobRecord(job.id)
    expect(cancelled.remoteOutcome).toBe("unknown")
    expect(await updateIntegrationActionJob(job.id, { status: "succeeded" }, condition)).toEqual(
      cancelled
    )
    expect(await updateIntegrationActionJob(job.id, { status: "queued" })).toEqual(cancelled)
    expect(await cancelIntegrationActionJobRecord(job.id)).toEqual(cancelled)
    expect(await getDb().integrationAudit.count()).toBe(1)
  })

  it("finds a job by its account and idempotency key", async () => {
    const job = await enqueueIntegrationActionJob({
      pluginId: "github-delivery",
      integrationId: "github",
      accountId: "acct-gh",
      actionId: "commentPr",
      input: { repoFullName: "acme/web", prNumber: 1, body: "hi" },
      status: "awaiting_approval",
      risk: "write",
      idempotencyKey: "key-1",
      attempts: 0,
      maxAttempts: 5,
      source: "chat",
      outbound: { ownerRef: "tool-call:s1", held: { receiptId: "r1", heldAt: "now" } },
    })
    await expect(findIntegrationActionJobByIdempotencyKey("acct-gh", "key-1")).resolves.toEqual(job)
    await expect(
      findIntegrationActionJobByIdempotencyKey("acct-other", "key-1")
    ).resolves.toBeUndefined()
    await expect(
      findIntegrationActionJobByIdempotencyKey("acct-gh", "key-2")
    ).resolves.toBeUndefined()
  })

  describe("stored events", () => {
    const DAY = 24 * 60 * 60 * 1000
    const NOW = Date.parse("2026-08-01T00:00:00.000Z")
    const event = {
      schemaVersion: 1 as const,
      id: "evt-1",
      pluginId: "github-delivery",
      integrationId: "github",
      accountId: "acct-1",
      deliveryId: "delivery-1",
      eventType: "issue.updated",
      occurredAt: "2026-07-28T00:00:00.000Z",
      receivedAt: "2026-07-28T00:00:01.000Z",
      payload: { issue: 42 },
    }
    const COMPLETE = {
      lifecycle: { status: "complete" as const },
      workflow: { status: "complete" as const },
      bots: { status: "complete" as const },
      issues: { status: "complete" as const },
      inbox: { status: "complete" as const },
    }
    const OWED = { ...COMPLETE, workflow: { status: "pending" as const, errorCode: "busy" } }

    async function insert(over: Partial<typeof event> = {}, now = NOW) {
      const stored = await insertIntegrationEvent({ ...event, ...over }, now)
      if (!stored.inserted) throw new Error("expected a new event")
      return stored.row
    }
    const stored = (id: string) => getDb().integrationEvents.get(id)

    /** Fail every attempt the event has; the last one gives up at `now`. */
    async function giveUp(over: Partial<typeof event> = {}, now = NOW) {
      let row = await insert(over, now)
      for (let attempt = 1; ; attempt += 1) {
        const next = await recordIntegrationEventProjection(row.id, row.projectionClaim, OWED, now)
        if (attempt === INTEGRATION_PROJECTION_MAX_ATTEMPTS) return next!
        row = (await claimIntegrationEventProjection(row.id, next!.projectionDueAt))!
      }
    }

    it("stores each event of a delivery once", async () => {
      const row = await insert()
      expect(row).toMatchObject({ ...event, id: row.id, eventId: "evt-1" })
      await expect(insertIntegrationEvent(event)).resolves.toMatchObject({
        inserted: false,
        row: { id: row.id },
      })
      expect((await insert({ id: "evt-2" })).id).not.toBe(row.id)
      expect((await insert({ accountId: "acct-2" })).id).not.toBe(row.id)
      expect(await getDb().integrationEvents.count()).toBe(3)
    })

    it("lets only the holder of the claim record on the event", async () => {
      const first = await insert()
      expect(await claimIntegrationEventProjection(first.id, NOW)).toBeUndefined()
      const second = (await claimIntegrationEventProjection(first.id, NOW + 3 * 60_000))!
      expect(second.projectionClaim).not.toBe(first.projectionClaim)

      const targets = { status: "pending" as const, targets: [] }
      const save = (claim: string) => saveIntegrationEventStep(first.id, claim, "workflow", targets)
      await expect(save(first.projectionClaim)).resolves.toBe(false)
      await expect(save(second.projectionClaim)).resolves.toBe(true)
      expect((await stored(first.id))?.projectionSteps?.workflow).toEqual(targets)

      const record = (claim: string, steps: typeof COMPLETE | typeof OWED) =>
        recordIntegrationEventProjection(first.id, claim, steps, NOW)
      await expect(record(first.projectionClaim, OWED)).resolves.toBeUndefined()
      await expect(record(second.projectionClaim, COMPLETE)).resolves.toMatchObject({
        projectionState: "complete",
      })
      // Finished stays finished: even the claim that finished it is spent.
      await expect(record(second.projectionClaim, OWED)).resolves.toBeUndefined()
      expect(await claimIntegrationEventProjection(first.id, NOW + DAY)).toBeUndefined()
      expect(await stored(first.id)).toMatchObject({ projectionState: "complete" })
    })

    it("resumes a given-up event only on request, with a fresh set of attempts", async () => {
      const row = await giveUp()
      expect(row).toMatchObject({
        projectionState: "deadletter",
        projectionDueAt: NOW + INTEGRATION_EVENT_RETENTION_MS,
      })
      expect(await claimIntegrationEventProjection(row.id, NOW + DAY)).toBeUndefined()
      await expect(
        claimIntegrationEventProjection(row.id, NOW + DAY, { resume: true })
      ).resolves.toMatchObject({ projectionAttempts: 0, projectionSteps: OWED })
    })

    it("lists given-up events, latest first, and says when there are more", async () => {
      const early = await giveUp({ id: "early" }, NOW)
      const late = await giveUp({ id: "late" }, NOW + DAY)
      await insert({ id: "in-flight" })
      const ids = async (limit: number) => {
        const { rows, more } = await listFailedIntegrationEvents(limit)
        return { ids: rows.map((row) => row.id), more }
      }
      await expect(ids(1)).resolves.toEqual({ ids: [late.id], more: true })
      await expect(ids(2)).resolves.toEqual({ ids: [late.id, early.id], more: false })

      await expect(requeueFailedIntegrationEvent(early.id, NOW + DAY)).resolves.toBe(true)
      await expect(requeueFailedIntegrationEvent(early.id, NOW + DAY)).resolves.toBe(false)
      await expect(ids(2)).resolves.toEqual({ ids: [late.id], more: false })
      const due = (limit?: number) =>
        listDueIntegrationEventProjections(early.accountId, NOW + DAY, limit)
      expect((await due()).map((row) => row.id)).toEqual([expect.any(String), early.id])
      expect(await due(1)).toHaveLength(1)
      expect(await listDueIntegrationEventProjections("another", NOW + DAY)).toEqual([])
      expect(await listIntegrationEventAccounts()).toEqual([early.accountId])
      expect(await stored(early.id)).toMatchObject({ projectionAttempts: 0 })
    })

    it("moves an event between waiting for its account, its plugin and being due", async () => {
      const account = await createIntegrationAccount("github-delivery", {
        integrationId: "github",
        providerId: "github-app",
        authSessionId: "opaque",
        remoteAccountId: "octocat",
        label: "GitHub",
      })
      const { id } = await insert({ accountId: account.id }, 0)
      const enable = (enabled: boolean) =>
        updateIntegrationAccount("github-delivery", account.id, { enabled })
      const reconcile = (registered: boolean, now: number) =>
        reconcileWaitingIntegrationEvents(() => registered, now)

      await enable(false)
      await reconcile(true, NOW)
      expect(await stored(id)).toMatchObject({ projectionState: "waiting" })
      expect((await stored(id))?.projectionDueAt).toBeUndefined()

      // Enabled, but its plugin is not there yet: now the wait has an end.
      await enable(true)
      await reconcile(false, NOW)
      expect((await stored(id))?.projectionDueAt).toBe(NOW + INTEGRATION_PLUGIN_WAIT_MS)
      await reconcile(false, NOW + DAY)
      expect((await stored(id))?.projectionDueAt).toBe(NOW + INTEGRATION_PLUGIN_WAIT_MS)

      await enable(false)
      await expect(reconcile(false, NOW + 30 * DAY)).resolves.toEqual([])
      expect((await stored(id))?.projectionDueAt).toBeUndefined()

      await enable(true)
      await reconcile(true, NOW + 30 * DAY)
      expect(await stored(id)).toMatchObject({
        projectionState: "pending",
        projectionDueAt: NOW + 30 * DAY,
        projectionAttempts: 0,
      })
    })

    it("removes settled events by age and a given-up one only after its retry window", async () => {
      const settled = await insert({ id: "settled" })
      await recordIntegrationEventProjection(settled.id, settled.projectionClaim, COMPLETE, NOW)
      const owed = await insert({ id: "owed" })
      // It arrived long ago and was given up on only now.
      const gaveUpAt = NOW + 25 * DAY
      const failed = await giveUp({ id: "failed" }, gaveUpAt)

      await expect(pruneIntegrationEvents(NOW + 40 * DAY)).resolves.toBe(1)
      expect(await stored(settled.id)).toBeUndefined()
      expect(await stored(failed.id)).toBeDefined()
      await expect(pruneIntegrationEvents(gaveUpAt + 30 * DAY)).resolves.toBe(1)
      expect(await stored(failed.id)).toBeUndefined()
      expect(await stored(owed.id)).toBeDefined()
    })
  })

  describe("job and audit history", () => {
    async function addJob(over: Partial<IntegrationActionJob>) {
      const job: IntegrationActionJob = {
        ...(await queuedJob()),
        id: `job-${over.createdAt}-${over.status}`,
        ...over,
      }
      await getDb().integrationActionJobs.clear()
      return job
    }
    async function seedJobs(...jobs: Array<Partial<IntegrationActionJob>>) {
      const rows = []
      for (const job of jobs) rows.push(await addJob(job))
      await getDb().integrationActionJobs.bulkAdd(rows)
      return rows.map((row) => row.id)
    }
    const at = (day: number) => `2026-08-${String(day).padStart(2, "0")}T00:00:00.000Z`

    it("lists a page of each kind of job, and how many there are", async () => {
      const [waiting, done, failed, queued, cancelled, older, retry, running] = await seedJobs(
        { status: "awaiting_approval", createdAt: at(1) },
        { status: "succeeded", createdAt: at(2) },
        { status: "failed", createdAt: at(4) },
        { status: "queued", createdAt: at(5) },
        { status: "cancelled", createdAt: at(3) },
        { status: "awaiting_approval", createdAt: "2026-07-01T00:00:00.000Z" },
        { status: "retry_wait", createdAt: at(6) },
        { status: "running", createdAt: at(1) }
      )
      const page = async (list: IntegrationJobList, limit: number) => {
        const { rows, total } = await listIntegrationActionJobs(list, limit)
        return { ids: rows.map((job) => job.id), total }
      }
      await expect(page("waiting", 1)).resolves.toEqual({ ids: [waiting], total: 2 })
      await expect(page("waiting", 5)).resolves.toEqual({ ids: [waiting, older], total: 2 })
      await expect(page("underway", 2)).resolves.toEqual({ ids: [running, queued], total: 3 })
      await expect(page("underway", 5)).resolves.toEqual({
        ids: [running, queued, retry],
        total: 3,
      })
      await expect(page("finished", 2)).resolves.toEqual({ ids: [failed, cancelled], total: 3 })
      await expect(page("finished", 3)).resolves.toEqual({
        ids: [failed, cancelled, done],
        total: 3,
      })
    })

    it("reads no more jobs than it shows, however many wait", async () => {
      const job = await addJob({ status: "awaiting_approval", createdAt: at(1) })
      await getDb().integrationActionJobs.bulkAdd(
        Array.from({ length: 300 }, (_, index) => ({
          ...job,
          id: `waiting-${index}`,
          idempotencyKey: undefined,
          createdAt: new Date(Date.parse(at(1)) + index * 1000).toISOString(),
        }))
      )
      let read = 0
      const count = (row: IntegrationActionJob) => {
        read += 1
        return row
      }
      const table = getDb().integrationActionJobs
      table.hook("reading", count)
      try {
        const { rows, total } = await listIntegrationActionJobs("waiting", 20)
        expect({ shown: rows.length, total, read }).toEqual({ shown: 20, total: 300, read: 20 })
      } finally {
        table.hook("reading").unsubscribe(count)
      }
    })

    it("lists only the latest audit entries", async () => {
      const entry = { pluginId: "p", integrationId: "i", kind: "k", outcome: "succeeded" as const }
      await getDb().integrationAudit.bulkAdd(
        [1, 3, 2].map((day) => ({ ...entry, id: `audit-${day}`, createdAt: at(day) }))
      )
      expect((await listIntegrationAudit(2)).map((row) => row.id)).toEqual(["audit-3", "audit-2"])
    })

    it("knows whether anything was ever recorded", async () => {
      await expect(hasIntegrationHistory()).resolves.toBe(false)
      await queuedJob()
      await expect(hasIntegrationHistory()).resolves.toBe(true)
    })

    it("removes finished jobs after 90 days but never one nobody knows the outcome of", async () => {
      const now = Date.parse(at(1)) + 90 * 24 * 60 * 60 * 1000
      const [, unknown, open, recent] = await seedJobs(
        {
          status: "succeeded",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-07-31T00:00:00.000Z",
        },
        {
          status: "failed",
          createdAt: at(1),
          updatedAt: "2026-01-01T00:00:00.000Z",
          remoteOutcome: "unknown",
        },
        { status: "awaiting_approval", createdAt: at(1), updatedAt: "2026-01-01T00:00:00.000Z" },
        { status: "succeeded", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: at(2) }
      )
      await expect(pruneIntegrationRetention(now)).resolves.toMatchObject({ jobs: 1 })
      const kept = await getDb().integrationActionJobs.toCollection().primaryKeys()
      expect(kept.sort()).toEqual([unknown, open, recent].sort())
    })
  })
})
