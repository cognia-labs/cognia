/** @jest-environment jsdom */

import { waitFor } from "@testing-library/react"
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  insertIntegrationEvent,
  pruneIntegrationRetention,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import {
  publishIntegrationEvent,
  recoverIntegrationEventProjections,
  retryIntegrationEvent,
  type IntegrationTargetCounts,
} from "./events"
import { integrationEventIdentity } from "@/lib/db/integration-types"
import { acquireSyncLease } from "@/lib/external-services/sync-lease"
import { claimSyncLease } from "@/lib/db/sync-leases"

const ensureTriggerSubscriptions = jest.fn()
const explainTriggerMatches = jest.fn()
const dispatchTrigger = jest.fn()

jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  ensureTriggerSubscriptions: () => ensureTriggerSubscriptions(),
  explainTriggerMatches: (...args: unknown[]) => explainTriggerMatches(...args),
}))
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  dispatchTrigger: (...args: unknown[]) => dispatchTrigger(...args),
}))
jest.mock("@/lib/diagnostics/bus", () => ({ dispatchDiagnostic: jest.fn() }))
const refreshIssues = jest.fn()
jest.mock("@/lib/issues/github-event-refresh", () => ({
  GithubEventIssueRefresher: {
    relevant: (event: { pluginId: string; eventType: string }) =>
      event.pluginId === "github-delivery" && event.eventType.startsWith("issues."),
  },
  getGithubEventIssueRefresher: () => ({ handle: (...args: unknown[]) => refreshIssues(...args) }),
}))

/** The published workflows that take the event, each with one trigger. */
function publishedFor(...workflowIds: string[]) {
  explainTriggerMatches.mockReturnValue(
    workflowIds.map((workflowId) => ({ trigger: { workflowId, nodeId: "trigger-1", params: {} } }))
  )
}
const admitted = (runId = "run-1") => ({ kind: "admitted", receipt: { kind: "run", runId } })
const counts = (over: Partial<IntegrationTargetCounts> = {}): IntegrationTargetCounts => ({
  matched: 0,
  admitted: 0,
  skipped: 0,
  failed: 0,
  ...over,
})
const ONE_ADMITTED = counts({ matched: 1, admitted: 1 })

function storedEvent(event: { accountId: string; deliveryId: string; id: string }) {
  return getDb().integrationEvents.get(integrationEventIdentity(event))
}

describe("Integration event publication", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetIntegrationRegistryForTesting()
    ensureTriggerSubscriptions.mockReset().mockResolvedValue(undefined)
    explainTriggerMatches.mockReset()
    dispatchTrigger.mockReset().mockResolvedValue(admitted())
    publishedFor("wf-1")
  })

  function registerExample() {
    registerIntegrationDefinitions({
      pluginId: "example-delivery",
      definitions: [
        {
          id: "example",
          label: "Example",
          authStrategies: [],
          resourceKinds: ["issue"],
          eventTypes: [
            {
              id: "issue.updated",
              label: "Issue updated",
              resourceKinds: ["issue"],
            },
          ],
          actions: [],
          inboxProjections: [
            {
              id: "issue-thread",
              label: "Issue thread",
              eventTypes: ["issue.updated"],
              threadKeyPointer: "/issue/id",
              titlePointer: "/issue/title",
              bodyPointer: "/comment/body",
              urlPointer: "/issue/url",
            },
          ],
        },
      ],
      handlers: {},
    })
  }

  async function setup() {
    registerExample()
    const account = await createIntegrationAccount("example-delivery", {
      integrationId: "example",
      providerId: "example-oauth",
      authSessionId: "opaque",
      remoteAccountId: "acct",
      label: "Example",
    })
    const subscription = await createIntegrationSubscription("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      resourceKind: "issue",
      resourceId: "EX-1",
      eventTypes: ["issue.updated"],
      inboxProjectionId: "issue-thread",
    })
    return { account, subscription }
  }

  function issueEvent(accountId: string, id: string) {
    return {
      schemaVersion: 1 as const,
      id,
      pluginId: "example-delivery",
      integrationId: "example",
      accountId,
      deliveryId: `delivery-${id}`,
      eventType: "issue.updated",
      resource: { kind: "issue", id: "EX-1" },
      occurredAt: "2026-07-28T00:00:00.000Z",
      receivedAt: "2026-07-28T00:00:01.000Z",
      payload: {
        issue: { id: "EX-1", title: "Recover me" },
        comment: { body: `body ${id}` },
      },
    }
  }

  it("rejects a stale sync owner before writing a delivery or cursor", async () => {
    const { account } = await setup()
    await getDb().authConnections.put({ id: "ref", status: "connected" } as never)
    const lease = (await acquireSyncLease("ref", "ingress", { ttlMs: 1000 }))!
    await getDb().syncLeases.update(lease.row.key, { expiresAt: Date.now() - 1 })
    expect(await claimSyncLease("ref", "ingress", "B", 1000)).not.toBeNull()
    const event = {
      schemaVersion: 1 as const,
      id: "stale",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "stale",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    await expect(
      publishIntegrationEvent("example-delivery", event, { syncLease: lease })
    ).rejects.toThrow("lease")
    expect(await storedEvent(event)).toBeUndefined()
    expect(dispatchTrigger).not.toHaveBeenCalled()
    await lease.release()
  })

  it("fences a projection cursor when its sync lease is lost during dispatch", async () => {
    const { account } = await setup()
    await getDb().authConnections.put({ id: "ref", status: "connected" } as never)
    const lease = (await acquireSyncLease("ref", "ingress"))!
    let entered!: () => void
    let finish!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const paused = new Promise<void>((resolve) => {
      finish = resolve
    })
    dispatchTrigger.mockImplementationOnce(async () => {
      entered()
      await paused
    })
    const event = {
      schemaVersion: 1 as const,
      id: "mid-dispatch",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "mid-dispatch",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    const pending = publishIntegrationEvent("example-delivery", event, { syncLease: lease })
    const failed = expect(pending).rejects.toThrow("lease")
    await ready
    const cursor = await storedEvent(event)
    await getDb().syncLeases.update(lease.row.key, { expiresAt: Date.now() - 1 })
    expect(await claimSyncLease("ref", "ingress", "B", 30_000)).not.toBeNull()
    finish()
    await failed
    // The claim is still the lost pass's: nothing was recorded on the event.
    expect(await storedEvent(event)).toMatchObject({
      projectionState: "pending",
      projectionClaim: cursor?.projectionClaim,
      projectionAttempts: 0,
    })
    expect(await getDb().integrationAudit.where("kind").equals("event.issue.updated").count()).toBe(
      0
    )
    await lease.release()
  })

  it("projection recovery waits for the connection drainer without claiming or charging its event", async () => {
    const { account } = await setup()
    await getDb().authConnections.put({ id: "ref", status: "connected" } as never)
    await getDb().integrationAccounts.update(account.id, { connectionId: "ref" })
    const lease = (await acquireSyncLease("ref", "ingress"))!
    const event = {
      schemaVersion: 1 as const,
      id: "due",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "due",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    await insertIntegrationEvent(event, 1)
    const cursor = await storedEvent(event)
    expect(await recoverIntegrationEventProjections()).toBe(0)
    expect(await storedEvent(event)).toEqual(cursor)
    expect(dispatchTrigger).not.toHaveBeenCalled()
    await lease.release()
    expect(await recoverIntegrationEventProjections()).toBe(1)
    expect(await storedEvent(event)).toMatchObject({
      projectionState: "complete",
    })
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(await getDb().syncLeases.count()).toBe(0)
  })

  it("recovers every connection's events however long a busy one's backlog is", async () => {
    const { account: busy, subscription } = await setup()
    const other = await createIntegrationAccount("example-delivery", {
      integrationId: "example",
      providerId: "example-oauth",
      authSessionId: "opaque-2",
      remoteAccountId: "acct-2",
      label: "Other",
    })
    const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = subscription
    await createIntegrationSubscription("example-delivery", { ...copy, accountId: other.id })
    await getDb().authConnections.put({ id: "ref", status: "connected" } as never)
    await getDb().integrationAccounts.update(busy.id, { connectionId: "ref" })
    const lease = (await acquireSyncLease("ref", "ingress"))!
    const stored = (accountId: string, id: string) => ({
      schemaVersion: 1 as const,
      id,
      pluginId: "example-delivery",
      integrationId: "example",
      accountId,
      deliveryId: id,
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    })
    for (let i = 0; i < 4; i += 1) await insertIntegrationEvent(stored(busy.id, `busy-${i}`), i)
    await insertIntegrationEvent(stored(other.id, "owed"), 10)
    const reads = jest.spyOn(getDb().integrationEvents, "get")

    expect(await recoverIntegrationEventProjections({ limit: 3 })).toBe(1)
    expect(await storedEvent(stored(other.id, "owed"))).toMatchObject({
      projectionState: "complete",
    })
    // One refusal is enough to know that the whole connection is busy.
    const busyIds = await getDb().integrationEvents.where("accountId").equals(busy.id).primaryKeys()
    expect(reads.mock.calls.filter(([id]) => busyIds.includes(id as never))).toHaveLength(1)
    reads.mockRestore()

    await lease.release()
    expect(await recoverIntegrationEventProjections({ limit: 3 })).toBe(3)
    expect(await recoverIntegrationEventProjections({ limit: 3 })).toBe(1)
  })

  it("goes on with other connections while one of them is still at work", async () => {
    const { account } = await setup()
    const event = (id: string) => ({
      schemaVersion: 1 as const,
      id,
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: id,
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    })
    await insertIntegrationEvent(event("slow"), 1)
    let finish!: () => void
    const reached = new Promise<void>((resolve) => {
      dispatchTrigger.mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>((done) => (finish = done))
        return { kind: "run", runId: "run-slow" }
      })
    })
    const slow = recoverIntegrationEventProjections()
    await reached
    const other = await createIntegrationAccount("example-delivery", {
      integrationId: "example",
      providerId: "example-oauth",
      authSessionId: "opaque-2",
      remoteAccountId: "acct-2",
      label: "Other",
    })
    await insertIntegrationEvent({ ...event("next"), accountId: other.id }, 1)
    const sweep = recoverIntegrationEventProjections()
    await waitFor(async () =>
      expect(await storedEvent({ ...event("next"), accountId: other.id })).toMatchObject({
        projectionState: "complete",
      })
    )
    finish()
    await expect(Promise.all([slow, sweep])).resolves.toEqual([1, 2])
  })

  it("rejects late ingress and skips stored projections after access teardown disabled the account", async () => {
    const { account } = await setup()
    const event = {
      schemaVersion: 1 as const,
      id: "late",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "late",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    await insertIntegrationEvent(event, 1)
    await getDb().integrationAccounts.update(account.id, { enabled: false })
    await expect(publishIntegrationEvent("example-delivery", event)).rejects.toThrow(
      "does not belong"
    )
    await recoverIntegrationEventProjections()
    expect(dispatchTrigger).not.toHaveBeenCalled()
    expect(
      await getDb()
        .sessions.filter((row) => row.integrationBinding?.accountId === account.id)
        .count()
    ).toBe(0)
  })

  it("fences a publisher whose account read completed before teardown", async () => {
    const { account } = await setup()
    const db = getDb()
    const original = db.integrationAccounts.get.bind(db.integrationAccounts)
    let release!: () => void
    let entered!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const read = jest.spyOn(db.integrationAccounts, "get").mockImplementationOnce((async () => {
      const snapshot = await original(account.id)
      entered()
      await paused
      return snapshot
    }) as never)
    const event = {
      schemaVersion: 1 as const,
      id: "raced",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "raced",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    const publishing = publishIntegrationEvent("example-delivery", event)
    const rejected = expect(publishing).rejects.toThrow("Integration account unavailable")
    try {
      await started
      await db.integrationAccounts.update(account.id, { enabled: false })
      await db.integrationEvents.where("accountId").equals(account.id).delete()
      release()
      await rejected
      expect(await storedEvent(event)).toBeUndefined()
      expect(await db.integrationAudit.where("kind").equals("event.issue.updated").count()).toBe(0)
    } finally {
      release()
      read.mockRestore()
    }
  })

  it("does not recreate event audit after an in-flight projection is purged", async () => {
    const { account } = await setup()
    let release!: () => void
    let entered!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    dispatchTrigger.mockImplementationOnce(async () => {
      entered()
      await paused
    })
    const event = {
      schemaVersion: 1 as const,
      id: "projecting",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "projecting",
      eventType: "issue.updated",
      occurredAt: "",
      receivedAt: "",
      payload: {},
    }
    const publishing = publishIntegrationEvent("example-delivery", event)
    await started
    await getDb().integrationAccounts.update(account.id, { enabled: false })
    await getDb().integrationEvents.where("accountId").equals(account.id).delete()
    release()
    await publishing
    expect(await getDb().integrationAudit.where("kind").equals("event.issue.updated").count()).toBe(
      0
    )
  })

  it("fans a normalized event to Workflow and a host-owned Inbox thread once", async () => {
    const { account, subscription } = await setup()
    const event = {
      schemaVersion: 1 as const,
      id: "event-1",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "delivery-1",
      eventType: "issue.updated",
      resource: { kind: "issue", id: "EX-1" },
      occurredAt: "2026-07-28T00:00:00.000Z",
      receivedAt: "2026-07-28T00:00:01.000Z",
      payload: {
        issue: { id: "EX-1", title: "Fix the integration", url: "https://example.test/EX-1" },
        comment: { body: "Ready for review" },
      },
    }

    await expect(publishIntegrationEvent("example-delivery", event)).resolves.toEqual({
      inserted: true,
      // No Bot is installed in this fixture. Zero is the honest count, not a
      // sign the Bot plane was skipped.
      botDeliveries: 0,
      workflows: ONE_ADMITTED,
      inbox: ONE_ADMITTED,
    })
    await expect(publishIntegrationEvent("example-delivery", event)).resolves.toEqual({
      inserted: false,
      workflows: counts(),
      inbox: counts(),
      botDeliveries: 0,
    })

    expect(explainTriggerMatches).toHaveBeenCalledWith("trigger.integration.event", {
      pluginId: "example-delivery",
      integrationId: "example",
      integrationAccountId: account.id,
      eventType: "issue.updated",
      resourceKind: "issue",
      resourceId: "EX-1",
    })
    expect(dispatchTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "wf-1",
        triggerId: "trigger-1",
        kind: "trigger.integration.event",
        payload: expect.objectContaining({ subscriptionId: subscription.id }),
        // The run is keyed on the event, not on when it arrived.
        occurrenceKey: integrationEventIdentity(event),
      }),
      { onAdmitted: expect.any(Function) }
    )

    const sessions = await getDb().sessions.toArray()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      programmaticCreator: "integration-event",
      title: "Fix the integration",
      integrationBinding: {
        pluginId: "example-delivery",
        integrationId: "example",
        accountId: account.id,
        projectionId: "issue-thread",
        threadKey: "EX-1",
      },
    })
    const messages = await getDb().messages.where("sessionId").equals(sessions[0].id).toArray()
    expect(messages).toHaveLength(1)
    expect(messages[0].parts).toEqual([
      { type: "text", text: "Ready for review\n\nhttps://example.test/EX-1" },
    ])
  })

  it("dispatches each Workflow trigger once when multiple subscriptions match", async () => {
    const { account, subscription } = await setup()
    const second = await createIntegrationSubscription("example-delivery", {
      integrationId: "example",
      accountId: account.id,
      eventTypes: ["issue.updated"],
      inboxProjectionId: "issue-thread",
    })

    await publishIntegrationEvent("example-delivery", {
      schemaVersion: 1,
      id: "event-many-subscriptions",
      pluginId: "example-delivery",
      integrationId: "example",
      accountId: account.id,
      deliveryId: "delivery-many-subscriptions",
      eventType: "issue.updated",
      resource: { kind: "issue", id: "EX-1" },
      occurredAt: "2026-07-28T00:00:00.000Z",
      receivedAt: "2026-07-28T00:00:01.000Z",
      payload: {
        issue: { id: "EX-1", title: "Fix duplicate dispatches" },
        comment: { body: null },
      },
    })

    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    const subscriptionIds = [subscription.id, second.id].sort()
    expect(dispatchTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          subscriptionId: subscriptionIds[0],
          subscriptionIds,
        }),
      }),
      { onAdmitted: expect.any(Function) }
    )
    const messages = await getDb().messages.toArray()
    expect(messages).toHaveLength(1)
    expect(messages[0].parts).toEqual([{ type: "text", text: "Fix duplicate dispatches" }])
  })

  describe("GitHub pull request conversation", () => {
    async function setupThreads() {
      registerIntegrationDefinitions({
        pluginId: "github-delivery",
        definitions: [
          {
            id: "github",
            label: "GitHub",
            authStrategies: [],
            resourceKinds: ["repository"],
            eventTypes: [
              "pull_request.opened",
              "pull_request_review_comment.created",
              "issue_comment.created",
            ].map((id) => ({ id, label: id, resourceKinds: ["repository"] })),
            actions: [],
            inboxProjections: [
              {
                id: "pull-request-thread",
                label: "PR",
                eventTypes: ["pull_request.opened", "pull_request_review_comment.created"],
                threadKeyPointer: "/pull_request/number",
                titlePointer: "/pull_request/title",
                bodyFallbackPointers: ["/comment/body", "/review/body"],
                bodyPointer: "/pull_request/body",
                urlFallbackPointers: ["/comment/html_url"],
                urlPointer: "/pull_request/html_url",
              },
              {
                id: "issue-comment-thread",
                label: "Comments",
                eventTypes: ["issue_comment.created"],
                threadKeyPointer: "/issue/number",
                titlePointer: "/issue/title",
                bodyPointer: "/comment/body",
                urlPointer: "/comment/html_url",
                threadAlias: {
                  whenPointer: "/issue/pull_request",
                  projectionId: "pull-request-thread",
                },
              },
            ],
          },
        ],
        handlers: {},
      })
      const account = await createIntegrationAccount("github-delivery", {
        integrationId: "github",
        providerId: "github-pat",
        authSessionId: "opaque",
        remoteAccountId: "octocat",
        label: "octocat",
      })
      for (const [eventTypes, inboxProjectionId] of [
        [["pull_request.opened", "pull_request_review_comment.created"], "pull-request-thread"],
        [["issue_comment.created"], "issue-comment-thread"],
      ] as const) {
        await createIntegrationSubscription("github-delivery", {
          integrationId: "github",
          accountId: account.id,
          eventTypes: [...eventTypes],
          inboxProjectionId,
        })
      }
      return account
    }

    function github(
      accountId: string,
      id: string,
      eventType: string,
      payload: Record<string, unknown>
    ) {
      return {
        schemaVersion: 1 as const,
        id,
        pluginId: "github-delivery",
        integrationId: "github",
        accountId,
        deliveryId: id,
        eventType,
        resource: { kind: "repository", id: "acme/app" },
        occurredAt: "2026-07-28T00:00:00.000Z",
        receivedAt: "2026-07-28T00:00:01.000Z",
        payload,
      }
    }

    it("keeps a PR's line comments and conversation comments in the PR's one thread", async () => {
      const account = await setupThreads()
      const pr = { number: 5, title: "Add retries", body: "PR description", html_url: "pr-url" }
      await publishIntegrationEvent(
        "github-delivery",
        github(account.id, "e1", "pull_request.opened", { pull_request: pr })
      )
      await publishIntegrationEvent(
        "github-delivery",
        github(account.id, "e2", "pull_request_review_comment.created", {
          pull_request: pr,
          comment: { body: "nit: rename", html_url: "line-url" },
        })
      )
      await publishIntegrationEvent(
        "github-delivery",
        github(account.id, "e3", "issue_comment.created", {
          issue: { number: 5, title: "Add retries", pull_request: { url: "x" } },
          comment: { body: "LGTM", html_url: "comment-url" },
        })
      )
      // A plain issue with the same number is a different conversation.
      await publishIntegrationEvent(
        "github-delivery",
        github(account.id, "e4", "issue_comment.created", {
          issue: { number: 6, title: "Bug" },
          comment: { body: "Repro attached", html_url: "issue-url" },
        })
      )

      const sessions = await getDb().sessions.toArray()
      expect(sessions.map((s) => s.integrationBinding?.projectionId).sort()).toEqual([
        "issue-comment-thread",
        "pull-request-thread",
      ])
      const prThread = sessions.find(
        (s) => s.integrationBinding?.projectionId === "pull-request-thread"
      )!
      const texts = (await getDb().messages.where("sessionId").equals(prThread.id).toArray()).map(
        (m) => (m.parts[0] as { text: string }).text
      )
      expect(texts.sort()).toEqual(
        ["LGTM\n\ncomment-url", "PR description\n\npr-url", "nit: rename\n\nline-url"].sort()
      )
    })
  })

  describe("issue board refresh", () => {
    async function setupGithub() {
      registerIntegrationDefinitions({
        pluginId: "github-delivery",
        definitions: [
          {
            id: "github",
            label: "GitHub",
            authStrategies: [],
            resourceKinds: ["repository"],
            eventTypes: [
              { id: "issues.closed", label: "Issue closed", resourceKinds: ["repository"] },
            ],
            actions: [],
          },
        ],
        handlers: {},
      })
      return createIntegrationAccount("github-delivery", {
        integrationId: "github",
        providerId: "github-pat",
        authSessionId: "opaque",
        remoteAccountId: "octocat",
        label: "octocat",
      })
    }

    function closed(accountId: string, id = "gh-1") {
      return {
        schemaVersion: 1 as const,
        id,
        pluginId: "github-delivery",
        integrationId: "github",
        accountId,
        deliveryId: id,
        eventType: "issues.closed",
        resource: { kind: "repository", id: "acme/app" },
        occurredAt: "2026-07-28T00:00:00.000Z",
        receivedAt: "2026-07-28T00:00:01.000Z",
        payload: { action: "closed", issue: { number: 7 } },
      }
    }

    beforeEach(() => refreshIssues.mockReset())

    it("hands a GitHub issue event to the board refresher", async () => {
      const account = await setupGithub()
      const event = closed(account.id)
      await publishIntegrationEvent("github-delivery", event)
      expect(refreshIssues).toHaveBeenCalledWith(event)
    })

    it("does not schedule another refresh for an already projected delivery", async () => {
      const account = await setupGithub()
      const event = closed(account.id)
      await publishIntegrationEvent("github-delivery", event)
      await publishIntegrationEvent("github-delivery", event)
      expect(refreshIssues).toHaveBeenCalledTimes(1)
    })

    it("still delivers the event when the board refresh throws", async () => {
      const account = await setupGithub()
      refreshIssues.mockRejectedValue(new Error("dexie closed"))
      await expect(
        publishIntegrationEvent("github-delivery", closed(account.id, "gh-2"))
      ).resolves.toMatchObject({ inserted: true, workflows: { admitted: 1 } })
    })

    it("does not refresh for other integrations", async () => {
      const { account } = await setup()
      await publishIntegrationEvent("example-delivery", {
        schemaVersion: 1 as const,
        id: "event-x",
        pluginId: "example-delivery",
        integrationId: "example",
        accountId: account.id,
        deliveryId: "delivery-x",
        eventType: "issue.updated",
        resource: { kind: "issue", id: "EX-1" },
        occurredAt: "2026-07-28T00:00:00.000Z",
        receivedAt: "2026-07-28T00:00:01.000Z",
        payload: {},
      })
      expect(refreshIssues).not.toHaveBeenCalled()
    })
  })

  describe("projection recovery", () => {
    const FAR_FUTURE = Date.now() + 24 * 60 * 60 * 1000

    it("settles a fully projected event and treats a redelivery as a duplicate", async () => {
      const { account } = await setup()
      await publishIntegrationEvent("example-delivery", issueEvent(account.id, "ok"))
      const row = await storedEvent(issueEvent(account.id, "ok"))
      expect(row).toMatchObject({ projectionState: "complete", projectionAttempts: 0 })
      expect(row?.projectionDueAt).toBeUndefined()
    })

    it("records a throwing consumer instead of losing the event, then finishes it", async () => {
      const { account } = await setup()
      dispatchTrigger.mockRejectedValueOnce(new Error("workflow store closed"))

      await expect(
        publishIntegrationEvent("example-delivery", issueEvent(account.id, "wf-fail"))
      ).resolves.toMatchObject({
        inserted: true,
        workflows: counts({ matched: 1, failed: 1 }),
        inbox: ONE_ADMITTED,
        pendingSteps: ["workflow"],
      })
      // Reported, not swallowed: the old best-effort path dropped this silently.
      expect(dispatchDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "workflow store closed",
          meta: expect.objectContaining({
            extra: expect.objectContaining({ step: "workflow", eventId: "wf-fail" }),
          }),
        }),
        { kind: "background" },
        {
          unverifiedReason:
            "integration projection error may contain plugin/run output without a producer",
        }
      )
      const pending = await storedEvent(issueEvent(account.id, "wf-fail"))
      expect(pending).toMatchObject({ projectionState: "pending", projectionAttempts: 1 })
      expect(pending?.projectionSteps?.workflow).toMatchObject({ status: "pending" })
      expect(pending?.projectionSteps?.inbox).toMatchObject({ status: "complete" })

      // A redelivery before the backoff passes does not race the recovery.
      await expect(
        publishIntegrationEvent("example-delivery", issueEvent(account.id, "wf-fail"))
      ).resolves.toEqual({
        inserted: false,
        workflows: counts(),
        inbox: counts(),
        botDeliveries: 0,
      })

      await expect(recoverIntegrationEventProjections({ now: () => FAR_FUTURE })).resolves.toBe(1)
      expect(dispatchTrigger).toHaveBeenCalledTimes(2)
      expect(await storedEvent(issueEvent(account.id, "wf-fail"))).toMatchObject({
        projectionState: "complete",
      })
      // The inbox step had already finished: recovery did not post it twice.
      expect(await getDb().messages.count()).toBe(1)
    })

    it("resumes an event whose process died before recording the outcome", async () => {
      const { account } = await setup()
      // Exactly what a crash right after the insert leaves behind.
      await insertIntegrationEvent(issueEvent(account.id, "crash"), 0)

      await expect(recoverIntegrationEventProjections({ now: () => FAR_FUTURE })).resolves.toBe(1)
      expect(dispatchTrigger).toHaveBeenCalledTimes(1)
      expect(await getDb().messages.count()).toBe(1)
      expect(await storedEvent(issueEvent(account.id, "crash"))).toMatchObject({
        projectionState: "complete",
      })
    })

    it("resumes on a redelivery once the lease of a dead pass has expired", async () => {
      const { account } = await setup()
      await insertIntegrationEvent(issueEvent(account.id, "redeliver"), 0)
      await expect(
        publishIntegrationEvent("example-delivery", issueEvent(account.id, "redeliver"))
      ).resolves.toMatchObject({ inserted: false, resumed: true, workflows: { admitted: 1 } })
    })

    it("deadletters an event whose consumer keeps failing", async () => {
      const { account } = await setup()
      dispatchTrigger.mockRejectedValue(new Error("permanently broken"))
      await publishIntegrationEvent("example-delivery", issueEvent(account.id, "dead"))
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await recoverIntegrationEventProjections({ now: () => FAR_FUTURE * (attempt + 2) })
      }
      const row = await storedEvent(issueEvent(account.id, "dead"))
      expect(row).toMatchObject({ projectionState: "deadletter", projectionAttempts: 5 })
      // A deadlettered row is not picked up again.
      await expect(
        recoverIntegrationEventProjections({ now: () => FAR_FUTURE * 10 })
      ).resolves.toBe(0)
    })

    it("never prunes an event whose projections are unfinished", async () => {
      const { account } = await setup()
      dispatchTrigger.mockRejectedValueOnce(new Error("later"))
      await publishIntegrationEvent("example-delivery", issueEvent(account.id, "keep"))
      await publishIntegrationEvent("example-delivery", issueEvent(account.id, "drop"))
      const later = Date.parse("2026-07-28T00:00:01.000Z") + 31 * 24 * 60 * 60 * 1000
      await expect(pruneIntegrationRetention(later)).resolves.toMatchObject({ events: 1 })
      expect(await storedEvent(issueEvent(account.id, "keep"))).toBeDefined()
      expect(await storedEvent(issueEvent(account.id, "drop"))).toBeUndefined()
    })
  })

  describe("claims", () => {
    const MINUTE = 60_000

    /** A dispatch that neither admits nor fails until the test says so. */
    function heldDispatch() {
      let settle!: { resolve: (value: unknown) => void; reject: (error: unknown) => void }
      let entered!: () => void
      const started = new Promise<void>((resolve) => (entered = resolve))
      dispatchTrigger.mockImplementationOnce(() => {
        entered()
        return new Promise((resolve, reject) => (settle = { resolve, reject }))
      })
      return { started, settle: () => settle }
    }

    it.each([
      ["failure", (held: { reject: (e: unknown) => void }) => held.reject(new Error("too late"))],
      ["success", (held: { resolve: (v: unknown) => void }) => held.resolve(admitted("stale"))],
    ] as const)("ignores the late %s of a pass that lost its claim", async (_name, end) => {
      const { account } = await setup()
      const event = issueEvent(account.id, "slow")
      const held = heldDispatch()
      const first = publishIntegrationEvent("example-delivery", event)
      await held.started

      await expect(
        recoverIntegrationEventProjections({ now: () => Date.now() + 3 * MINUTE })
      ).resolves.toBe(1)
      const settled = await storedEvent(event)
      expect(settled).toMatchObject({ projectionState: "complete" })
      expect(settled?.projectionSteps?.workflow.targets).toMatchObject([
        { status: "admitted", runId: "run-1" },
      ])

      end(held.settle() as never)
      await first
      expect(await storedEvent(event)).toEqual(settled)
      expect(
        await getDb().integrationAudit.where("kind").equals("event.issue.updated").count()
      ).toBe(1)
    })

    it("counts each lease of a long sweep from its own claim", async () => {
      const { account } = await setup()
      const events = ["one", "two"].map((id) => issueEvent(account.id, id))
      for (const event of events) await insertIntegrationEvent(event, 0)
      let time = Date.now()
      const dueAt: Array<number | undefined> = []
      dispatchTrigger.mockImplementation(async (trigger: { occurrenceKey: string }) => {
        dueAt.push((await getDb().integrationEvents.get(trigger.occurrenceKey))?.projectionDueAt)
        time += 5 * MINUTE
        return admitted()
      })
      const start = time
      await recoverIntegrationEventProjections({ now: () => time })
      expect(dueAt).toEqual([start + 2 * MINUTE, start + 7 * MINUTE])
    })
  })

  describe("targets", () => {
    const LATER = { now: () => Date.now() + 60 * 60_000 }
    const dispatchedTo = () =>
      dispatchTrigger.mock.calls.map(([trigger]) => (trigger as { workflowId: string }).workflowId)
    const audits = async () => getDb().integrationAudit.toArray()

    it("retries only the target that failed and never a workflow published since", async () => {
      const { account } = await setup()
      publishedFor("wf-a", "wf-b")
      dispatchTrigger.mockImplementation(async ({ workflowId }: { workflowId: string }) => {
        if (workflowId === "wf-b") throw Object.assign(new Error("x"), { code: "queue-full" })
        return admitted("run-a")
      })
      const event = issueEvent(account.id, "partial")
      await expect(publishIntegrationEvent("example-delivery", event)).resolves.toMatchObject({
        workflows: counts({ matched: 2, admitted: 1, failed: 1 }),
      })
      expect((await storedEvent(event))?.projectionSteps?.workflow).toEqual({
        status: "pending",
        errorCode: "queue-full",
        targets: [
          { workflowId: "wf-a", nodeId: "trigger-1", status: "admitted", runId: "run-a" },
          {
            workflowId: "wf-b",
            nodeId: "trigger-1",
            status: "failed",
            errorCode: "queue-full",
          },
        ],
      })

      publishedFor("wf-a", "wf-c")
      dispatchTrigger.mockClear().mockResolvedValue(admitted("run-b"))
      await expect(recoverIntegrationEventProjections(LATER)).resolves.toBe(1)
      expect(dispatchedTo()).toEqual(["wf-b"])
      expect(await storedEvent(event)).toMatchObject({ projectionState: "complete" })
      const retried = (await audits()).find((entry) => entry.detail?.retry)
      expect(retried?.detail).toMatchObject({ workflows: counts({ matched: 2, admitted: 2 }) })
    })

    it("settles a target that was unpublished meanwhile as skipped", async () => {
      const { account } = await setup()
      dispatchTrigger.mockRejectedValueOnce(new Error("busy"))
      const event = issueEvent(account.id, "unpublished")
      await publishIntegrationEvent("example-delivery", event)
      dispatchTrigger.mockResolvedValue({ kind: "ignored", reason: "not-deployed" })
      await recoverIntegrationEventProjections(LATER)
      const row = await storedEvent(event)
      expect(row?.projectionState).toBe("complete")
      expect(row?.projectionSteps?.workflow.targets).toMatchObject([
        { status: "skipped", reason: "gone" },
      ])
    })

    it.each([
      ["removed", "gone", (id: string) => getDb().integrationSubscriptions.delete(id)],
      [
        "switched off",
        "paused",
        (id: string) => getDb().integrationSubscriptions.update(id, { enabled: false }),
      ],
    ])("skips an inbox subscription %s before the retry as %s", async (_name, reason, change) => {
      const { account, subscription } = await setup()
      const failing = jest.spyOn(getDb().messages, "get").mockRejectedValueOnce(new Error("io"))
      const event = issueEvent(account.id, "unsubscribed")
      await expect(publishIntegrationEvent("example-delivery", event)).resolves.toMatchObject({
        inbox: counts({ matched: 1, failed: 1 }),
      })
      failing.mockRestore()
      await change(subscription.id)
      await recoverIntegrationEventProjections(LATER)
      expect((await storedEvent(event))?.projectionSteps?.inbox.targets).toMatchObject([
        { subscriptionId: subscription.id, status: "skipped", reason },
      ])
      expect(await getDb().messages.count()).toBe(0)
    })

    it("reports a paused workflow as skipped, never as a dispatch", async () => {
      const { account, subscription } = await setup()
      await getDb().integrationSubscriptions.delete(subscription.id)
      dispatchTrigger.mockResolvedValue({ kind: "ignored", reason: "paused" })
      const event = issueEvent(account.id, "paused")
      await expect(publishIntegrationEvent("example-delivery", event)).resolves.toMatchObject({
        workflows: counts({ matched: 1, skipped: 1 }),
      })
      expect(await audits()).toMatchObject([
        {
          outcome: "skipped",
          detail: { skipped: [{ target: "wf-1", reason: "paused" }] },
        },
      ])
      // A pause is a decision: the event is not replayed when it ends.
      dispatchTrigger.mockClear()
      await expect(recoverIntegrationEventProjections(LATER)).resolves.toBe(0)
      expect(dispatchTrigger).not.toHaveBeenCalled()
    })

    it("keeps an event owed while the published workflows cannot be read", async () => {
      const { account } = await setup()
      ensureTriggerSubscriptions.mockRejectedValueOnce(new Error("db closed"))
      const event = issueEvent(account.id, "unread")
      await expect(publishIntegrationEvent("example-delivery", event)).resolves.toMatchObject({
        workflows: counts(),
        pendingSteps: ["workflow"],
      })
      await recoverIntegrationEventProjections(LATER)
      expect(dispatchedTo()).toEqual(["wf-1"])
    })

    it("is done with a run once it is admitted, however long it takes or ends", async () => {
      const { account } = await setup()
      let failRun!: (error: Error) => void
      dispatchTrigger.mockImplementationOnce((_trigger, { onAdmitted }) => {
        onAdmitted({ kind: "run", runId: "long-run" })
        return new Promise((_resolve, reject) => (failRun = reject))
      })
      const event = issueEvent(account.id, "long")
      await expect(publishIntegrationEvent("example-delivery", event)).resolves.toMatchObject({
        workflows: ONE_ADMITTED,
        inbox: ONE_ADMITTED,
      })
      failRun(new Error("the run failed"))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(await storedEvent(event)).toMatchObject({
        projectionState: "complete",
        projectionSteps: { workflow: { targets: [{ runId: "long-run" }] } },
      })
    })

    it("delivers to the inbox while a workflow is still being admitted", async () => {
      const { account } = await setup()
      let admit!: () => void
      dispatchTrigger.mockImplementationOnce(
        () => new Promise((resolve) => (admit = () => resolve(admitted())))
      )
      const publishing = publishIntegrationEvent(
        "example-delivery",
        issueEvent(account.id, "blocked")
      )
      await waitFor(async () => expect(await getDb().messages.count()).toBe(1))
      admit()
      await expect(publishing).resolves.toMatchObject({ workflows: ONE_ADMITTED })
    })
  })

  describe("conversations", () => {
    /** The setup's account, with its subscription widened to every resource. */
    async function setupInbox() {
      const { account, subscription } = await setup()
      await getDb().integrationSubscriptions.update(subscription.id, { resourceId: undefined })
      return { account, subscription }
    }
    const threadEvent = (accountId: string, id: string, resourceId: string, thread = "7") => ({
      ...issueEvent(accountId, id),
      resource: { kind: "issue", id: resourceId },
      payload: { issue: { id: thread, title: `Thread ${thread}` }, comment: { body: id } },
    })
    const publish = (event: ReturnType<typeof threadEvent>) =>
      publishIntegrationEvent("example-delivery", event)
    async function texts(resourceId: string) {
      const session = (await getDb().sessions.toArray()).find(
        (row) => row.integrationBinding?.resourceId === resourceId
      )
      const rows = await getDb().messages.where("sessionId").equals(session!.id).toArray()
      return rows.map((row) => (row.parts[0] as { text: string }).text).sort()
    }

    it("keeps the same thread number in two repositories apart", async () => {
      const { account } = await setupInbox()
      await publish(threadEvent(account.id, "one", "acme/web"))
      await publish(threadEvent(account.id, "two", "acme/api"))
      await publish(threadEvent(account.id, "three", "acme/web"))
      expect(await getDb().sessions.count()).toBe(2)
      expect(await texts("acme/web")).toEqual(["one", "three"])
      expect(await texts("acme/api")).toEqual(["two"])
    })

    it("puts the same thread of two accounts into two conversations", async () => {
      const { account, subscription } = await setupInbox()
      const other = await createIntegrationAccount("example-delivery", {
        integrationId: "example",
        providerId: "example-oauth",
        authSessionId: "opaque-2",
        remoteAccountId: "acct-2",
        label: "Second",
      })
      const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = subscription
      await createIntegrationSubscription("example-delivery", {
        ...copy,
        resourceId: undefined,
        accountId: other.id,
      })
      await publish(threadEvent(account.id, "one", "acme/web"))
      await publish(threadEvent(other.id, "two", "acme/web"))
      const sessions = await getDb().sessions.toArray()
      expect(sessions.map((row) => row.integrationBinding?.accountId).sort()).toEqual(
        [account.id, other.id].sort()
      )
    })

    it("opens one conversation for first messages that arrive together and keeps them all", async () => {
      const { account } = await setupInbox()
      const ids = ["a", "b", "c", "d", "e"]
      await Promise.all(ids.map((id) => publish(threadEvent(account.id, id, "acme/web"))))
      expect(await getDb().sessions.count()).toBe(1)
      expect(await texts("acme/web")).toEqual(ids)
    })

    it("adds an event once to each conversation its subscriptions name", async () => {
      const { account, subscription } = await setupInbox()
      __resetIntegrationRegistryForTesting()
      const view = {
        label: "View",
        eventTypes: ["issue.updated"],
        threadKeyPointer: "/issue/id",
        titlePointer: "/issue/title",
        bodyPointer: "/comment/body",
      }
      registerIntegrationDefinitions({
        pluginId: "example-delivery",
        definitions: [
          {
            id: "example",
            label: "Example",
            authStrategies: [],
            resourceKinds: ["issue"],
            eventTypes: [{ id: "issue.updated", label: "Updated", resourceKinds: ["issue"] }],
            actions: [],
            inboxProjections: [
              { id: "issue-thread", ...view },
              { id: "issue-digest", ...view },
            ],
          },
        ],
        handlers: {},
      })
      const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = subscription
      await createIntegrationSubscription("example-delivery", {
        ...copy,
        resourceId: undefined,
        inboxProjectionId: "issue-digest",
      })
      const event = threadEvent(account.id, "both", "acme/web")
      await expect(publish(event)).resolves.toMatchObject({
        inbox: counts({ matched: 2, admitted: 2 }),
      })
      const messages = await getDb().messages.toArray()
      expect(new Set(messages.map((row) => row.sessionId)).size).toBe(2)
    })

    it("reads no more of a long conversation than of a short one", async () => {
      const { account } = await setupInbox()
      await publish(threadEvent(account.id, "first", "acme/web"))
      const [{ id: sessionId }] = await getDb().sessions.toArray()
      let read = 0
      const countRead = (row: unknown) => {
        if (row) read += 1
        return row as never
      }
      const appendReads = async (id: string) => {
        read = 0
        getDb().messages.hook("reading", countRead)
        try {
          await publish(threadEvent(account.id, id, "acme/web"))
        } finally {
          getDb().messages.hook("reading").unsubscribe(countRead)
        }
        return read
      }
      const short = await appendReads("second")
      await getDb().messages.bulkPut(
        Array.from({ length: 200 }, (_unused, index) => ({
          id: `old-${index}`,
          sessionId,
          role: "assistant" as const,
          parts: [{ type: "text" as const, text: "old" }],
          createdAt: index,
        }))
      )
      expect(await appendReads("third")).toBe(short)
      expect(await getDb().messages.count()).toBe(203)
    })
  })

  describe("event identity", () => {
    const occurrenceKeys = () =>
      dispatchTrigger.mock.calls.map(
        ([trigger]) => (trigger as { occurrenceKey: string }).occurrenceKey
      )

    it("keeps every event of one delivery and adds none when it is replayed", async () => {
      const { account } = await setup()
      const events = ["first", "second"].map((id) => ({
        ...issueEvent(account.id, id),
        deliveryId: "one-delivery",
      }))
      for (const _delivery of [1, 2]) {
        for (const event of events) await publishIntegrationEvent("example-delivery", event)
      }
      expect(await getDb().integrationEvents.count()).toBe(2)
      expect(await getDb().messages.count()).toBe(2)
      expect(occurrenceKeys()).toEqual(events.map(integrationEventIdentity))
    })

    it("keeps equal event ids of two accounts apart", async () => {
      const { account, subscription } = await setup()
      const other = await createIntegrationAccount("example-delivery", {
        integrationId: "example",
        providerId: "example-oauth",
        authSessionId: "opaque-2",
        remoteAccountId: "acct-2",
        label: "Second",
      })
      const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = subscription
      await createIntegrationSubscription("example-delivery", { ...copy, accountId: other.id })
      for (const accountId of [account.id, other.id]) {
        await expect(
          publishIntegrationEvent("example-delivery", issueEvent(accountId, "same"))
        ).resolves.toMatchObject({ inserted: true, inbox: ONE_ADMITTED })
      }
      expect(new Set(occurrenceKeys()).size).toBe(2)
      expect(await getDb().messages.count()).toBe(2)
    })
  })

  describe("a given-up event", () => {
    const DAY = 24 * 60 * 60_000

    /** Two workflows matched; `wf-b` failed until the event was given up on. */
    async function givenUp() {
      const { account } = await setup()
      publishedFor("wf-a", "wf-b")
      dispatchTrigger.mockImplementation(async ({ workflowId }: { workflowId: string }) => {
        if (workflowId === "wf-b") throw new Error("broken")
        return admitted("run-a")
      })
      const event = issueEvent(account.id, "given-up")
      await publishIntegrationEvent("example-delivery", event)
      for (let attempt = 1; attempt < 5; attempt += 1) {
        await recoverIntegrationEventProjections({ now: () => Date.now() + attempt * DAY })
      }
      expect(await storedEvent(event)).toMatchObject({ projectionState: "deadletter" })
      dispatchTrigger.mockReset().mockResolvedValue(admitted("run-b"))
      return event
    }

    it.each([
      ["a redelivery", (event) => publishIntegrationEvent("example-delivery", event)],
      ["a person's retry", (event) => retryIntegrationEvent(integrationEventIdentity(event))],
    ] satisfies Array<[string, (event: ReturnType<typeof issueEvent>) => Promise<unknown>]>)(
      "runs only its unfinished target on %s",
      async (_name, resume) => {
        const event = await givenUp()
        await resume(event)
        expect(dispatchTrigger.mock.calls.map(([trigger]) => trigger.workflowId)).toEqual(["wf-b"])
        expect(await getDb().messages.count()).toBe(1)
        expect((await storedEvent(event))?.projectionSteps?.workflow.targets).toMatchObject([
          { workflowId: "wf-a", runId: "run-a" },
          { workflowId: "wf-b", status: "admitted", runId: "run-b" },
        ])
      }
    )

    it("gets a fresh set of attempts when it is retried and fails again", async () => {
      const event = await givenUp()
      dispatchTrigger.mockRejectedValue(new Error("still broken"))
      await expect(retryIntegrationEvent(integrationEventIdentity(event))).resolves.toBe("pending")
      expect(await storedEvent(event)).toMatchObject({ projectionAttempts: 1 })
    })

    it("answers undefined for an event that is no longer stored", async () => {
      await expect(retryIntegrationEvent("gone")).resolves.toBeUndefined()
    })
  })

  describe("events that cannot be dispatched yet", () => {
    const MINUTE = 60_000
    const DAY = 24 * 60 * MINUTE

    it("does not let events of paused accounts hold back another account's", async () => {
      const { account: paused, subscription } = await setup()
      const active = await createIntegrationAccount("example-delivery", {
        integrationId: "example",
        providerId: "example-oauth",
        authSessionId: "opaque-2",
        remoteAccountId: "acct-2",
        label: "Active",
      })
      const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = subscription
      await createIntegrationSubscription("example-delivery", { ...copy, accountId: active.id })
      for (const id of ["1", "2", "3"]) await insertIntegrationEvent(issueEvent(paused.id, id), 0)
      const owed = issueEvent(active.id, "owed")
      await insertIntegrationEvent(owed, 1)
      await updateIntegrationAccount("example-delivery", paused.id, { enabled: false })

      await expect(recoverIntegrationEventProjections({ limit: 2 })).resolves.toBe(1)
      expect(await storedEvent(owed)).toMatchObject({ projectionState: "complete" })
      expect(await storedEvent(issueEvent(paused.id, "1"))).toMatchObject({
        projectionState: "waiting",
        projectionAttempts: 0,
      })
    })

    it("waits as long as a pause lasts and delivers once the account is enabled", async () => {
      const { account } = await setup()
      const event = issueEvent(account.id, "paused")
      await insertIntegrationEvent(event, 0)
      await updateIntegrationAccount("example-delivery", account.id, { enabled: false })
      for (const day of [0, 30, 400]) {
        await recoverIntegrationEventProjections({ now: () => Date.now() + day * DAY })
      }
      expect(await storedEvent(event)).toMatchObject({ projectionState: "waiting" })
      expect(dispatchTrigger).not.toHaveBeenCalled()

      await updateIntegrationAccount("example-delivery", account.id, { enabled: true })
      await expect(recoverIntegrationEventProjections()).resolves.toBe(1)
      expect(await storedEvent(event)).toMatchObject({ projectionState: "complete" })
    })

    it("waits for a missing plugin without spending attempts and delivers when it is back", async () => {
      const { account } = await setup()
      const event = issueEvent(account.id, "no-plugin")
      await insertIntegrationEvent(event, 0)
      __resetIntegrationRegistryForTesting()
      for (const day of [0, 3, 6]) {
        await recoverIntegrationEventProjections({ now: () => Date.now() + day * DAY })
      }
      expect(await storedEvent(event)).toMatchObject({
        projectionState: "waiting",
        projectionAttempts: 0,
      })
      registerExample()
      await expect(
        recoverIntegrationEventProjections({ now: () => Date.now() + 6 * DAY })
      ).resolves.toBe(1)
      expect(await storedEvent(event)).toMatchObject({ projectionState: "complete" })
    })

    it("gives up on an event whose plugin stays away and leaves it to be retried", async () => {
      const { account } = await setup()
      const event = issueEvent(account.id, "plugin-gone")
      await insertIntegrationEvent(event, 0)
      __resetIntegrationRegistryForTesting()
      await recoverIntegrationEventProjections()
      const later = Date.now() + 8 * DAY
      await recoverIntegrationEventProjections({ now: () => later })
      expect(await storedEvent(event)).toMatchObject({
        projectionState: "deadletter",
        projectionDueAt: later + 30 * DAY,
        projectionSteps: { workflow: { errorCode: "plugin_unavailable" } },
      })
      expect(await getDb().integrationAudit.toArray()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            outcome: "failed",
            detail: expect.objectContaining({
              eventId: "plugin-gone",
              reason: "plugin_unavailable",
            }),
          }),
        ])
      )
      registerExample()
      await expect(retryIntegrationEvent(integrationEventIdentity(event))).resolves.toBe("complete")
    })
  })
})
