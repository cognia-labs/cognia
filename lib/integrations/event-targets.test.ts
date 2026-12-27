/** @jest-environment jsdom */

import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  updateIntegrationAccount,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  readJsonPointer,
  resolveInboxTargets,
  resolveIntegrationEventTargets,
  resolveWorkflowTargets,
} from "./event-targets"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"

const ensureTriggerSubscriptions = jest.fn()
const explainTriggerMatches = jest.fn()
const resolveIntegrationEventBots = jest.fn()
const relevant = jest.fn()

jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  ensureTriggerSubscriptions: () => ensureTriggerSubscriptions(),
  explainTriggerMatches: (...args: unknown[]) => explainTriggerMatches(...args),
}))
jest.mock("@/lib/bot/sources/integration-event", () => ({
  resolveIntegrationEventBots: (...args: unknown[]) => resolveIntegrationEventBots(...args),
}))
jest.mock("@/lib/issues/github-event-refresh", () => ({
  GithubEventIssueRefresher: { relevant: (event: unknown) => relevant(event) },
}))

const PLUGIN = "example-delivery"
const NO_BOTS = { deliveries: [], bindings: [], unresolved: [], retryable: [], recipients: [] }

describe("integration event targets", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetIntegrationRegistryForTesting()
    ensureTriggerSubscriptions.mockReset().mockResolvedValue(undefined)
    explainTriggerMatches.mockReset().mockReturnValue([])
    resolveIntegrationEventBots.mockReset().mockResolvedValue(NO_BOTS)
    relevant.mockReset().mockReturnValue(false)
  })

  async function setup() {
    const view = {
      label: "View",
      threadKeyPointer: "/issue/id",
      titlePointer: "/issue/title",
      bodyPointer: "/comment/body",
      urlPointer: "/comment/url",
    }
    registerIntegrationDefinitions({
      pluginId: PLUGIN,
      definitions: [
        {
          id: "example",
          label: "Example",
          authStrategies: [],
          resourceKinds: ["issue"],
          eventTypes: ["issue.updated", "issue.closed"].map((id) => ({
            id,
            label: id,
            resourceKinds: ["issue"],
          })),
          actions: [],
          inboxProjections: [
            { ...view, id: "updates", eventTypes: ["issue.updated"] },
            {
              ...view,
              id: "reviews",
              eventTypes: ["issue.updated"],
              threadAlias: { whenPointer: "/issue/shared", projectionId: "updates" },
            },
          ],
        },
      ],
      handlers: {},
    })
    const account = await createIntegrationAccount(PLUGIN, {
      integrationId: "example",
      providerId: "example-oauth",
      authSessionId: "opaque",
      remoteAccountId: "acct",
      label: "Example",
    })
    const subscribe = (inboxProjectionId?: string) =>
      createIntegrationSubscription(PLUGIN, {
        integrationId: "example",
        accountId: account.id,
        eventTypes: ["issue.updated", "issue.closed"],
        inboxProjectionId,
      })
    const event: IntegrationEventEnvelope = {
      schemaVersion: 1,
      id: "event-1",
      pluginId: PLUGIN,
      integrationId: "example",
      accountId: account.id,
      deliveryId: "delivery-1",
      eventType: "issue.updated",
      resource: { kind: "issue", id: "EX-1" },
      occurredAt: "2026-07-28T00:00:00.000Z",
      receivedAt: "2026-07-28T00:00:01.000Z",
      payload: { issue: { id: 7, title: "Broken" }, comment: { body: "Fix it", url: "https://x" } },
    }
    return { account, subscribe, event }
  }

  it("asks for the published workflows only once they have been read", async () => {
    const { event } = await setup()
    const taking = { trigger: { workflowId: "wf-1", nodeId: "n", params: {} } }
    const refusing = {
      trigger: { workflowId: "wf-2", nodeId: "n", params: {} },
      mismatch: { field: "eventType" },
    }
    explainTriggerMatches.mockReturnValue([taking, refusing])
    await expect(resolveWorkflowTargets(event)).resolves.toEqual({
      targets: [taking.trigger],
      refused: [refusing],
    })
    expect(explainTriggerMatches).toHaveBeenCalledWith("trigger.integration.event", {
      pluginId: PLUGIN,
      integrationId: "example",
      integrationAccountId: event.accountId,
      eventType: "issue.updated",
      resourceKind: "issue",
      resourceId: "EX-1",
    })
    ensureTriggerSubscriptions.mockRejectedValue(new Error("db closed"))
    await expect(resolveWorkflowTargets(event)).rejects.toThrow("db closed")
  })

  it("names the conversation and the text of an inbox delivery", async () => {
    const { subscribe, event } = await setup()
    const subscription = await subscribe("updates")
    const { targets, refused } = await resolveInboxTargets(event)
    expect(refused).toEqual([])
    expect(targets).toEqual([
      expect.objectContaining({
        subscriptionId: subscription.id,
        projectionId: "updates",
        title: "Broken",
        text: "Fix it\n\nhttps://x",
        threadKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        binding: expect.objectContaining({ projectionId: "updates", threadKey: "7" }),
      }),
    ])
  })

  it("gives two views one conversation only when the view says they share it", async () => {
    const { subscribe, event } = await setup()
    await subscribe("updates")
    await subscribe("reviews")
    const keys = async (payload: Record<string, unknown>) => {
      const { targets } = await resolveInboxTargets({ ...event, payload })
      return new Set(targets.map((target) => target.threadKey)).size
    }
    const issue = { id: 7, title: "Broken" }
    await expect(keys({ issue })).resolves.toBe(2)
    await expect(keys({ issue: { ...issue, shared: true } })).resolves.toBe(1)
  })

  it.each([
    ["no-subscription", undefined, {}],
    ["no-view", null, {}],
    ["view-missing", "removed", {}],
    ["view-event-type", "updates", { eventType: "issue.closed" }],
    ["missing-fields", "updates", { payload: { issue: { id: 7 } } }],
  ])("says %s when nothing reaches the inbox", async (reason, view, over) => {
    const { subscribe, event } = await setup()
    if (view !== undefined) await subscribe(view ?? undefined)
    const { targets, refused } = await resolveInboxTargets({ ...event, ...over })
    expect(targets).toEqual([])
    expect(refused).toEqual([expect.objectContaining({ reason })])
  })

  it("does not count a subscription that is switched off or covers another resource", async () => {
    const { subscribe, event } = await setup()
    const off = await subscribe("updates")
    await updateIntegrationSubscription(PLUGIN, off.id, { enabled: false })
    await getDb().integrationSubscriptions.add({
      ...off,
      id: "elsewhere",
      enabled: true,
      resourceId: "EX-2",
    })
    await expect(resolveInboxTargets(event)).resolves.toEqual({
      targets: [],
      refused: [{ reason: "no-subscription" }],
    })
  })

  it("covers a resource a person spelled in another case", async () => {
    const { subscribe, event } = await setup()
    const { id } = await subscribe("updates")
    await getDb().integrationSubscriptions.update(id, { resourceId: "ex-1" })
    expect((await resolveInboxTargets(event)).targets).toHaveLength(1)
  })

  it("answers for every consumer at once and stores nothing", async () => {
    const { account, subscribe, event } = await setup()
    await subscribe("updates")
    relevant.mockReturnValue(true)
    await expect(resolveIntegrationEventTargets(event)).resolves.toMatchObject({
      workflow: { targets: [], refused: [] },
      bots: NO_BOTS,
      issues: { refreshes: true },
      inbox: { targets: [{ projectionId: "updates" }] },
    })
    expect(await getDb().integrationEvents.count()).toBe(0)
    expect(await getDb().sessions.count()).toBe(0)

    await updateIntegrationAccount(PLUGIN, account.id, { enabled: false })
    await expect(resolveIntegrationEventTargets(event)).resolves.toMatchObject({
      blocked: "account-paused",
    })
    await updateIntegrationAccount(PLUGIN, account.id, { enabled: true })
    __resetIntegrationRegistryForTesting()
    await expect(resolveIntegrationEventTargets(event)).resolves.toMatchObject({
      blocked: "plugin-missing",
    })
    await expect(
      resolveIntegrationEventTargets({ ...event, accountId: "gone" })
    ).resolves.toMatchObject({ blocked: "account-missing" })
  })

  it("reads escaped and missing JSON pointers", () => {
    const value = { "a/b": { "c~d": [10, 20] } }
    expect(readJsonPointer(value, "")).toBe(value)
    expect(readJsonPointer(value, "/a~1b/c~0d/1")).toBe(20)
    expect(readJsonPointer(value, "/a~1b/none/1")).toBeUndefined()
    expect(readJsonPointer(value, "a")).toBeUndefined()
  })
})
