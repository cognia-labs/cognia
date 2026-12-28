import { captureSystemDeliveryContext, listeningWorkflowTriggers } from "./event-context"
import { triggerKey } from "@/lib/workflow/runtime/trigger-subscriptions"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
const mockIndex = {
  ensure: jest.fn(async () => undefined),
  list: jest.fn((_kind: string): Array<{ workflowId: string; nodeId: string }> => []),
}
jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  ...jest.requireActual("@/lib/workflow/runtime/trigger-subscriptions"),
  ensureTriggerSubscriptions: () => mockIndex.ensure(),
  listSubscribedTriggers: (kind: string) => mockIndex.list(kind),
}))
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
it("rolls back interaction occurrence dedup when atomic audit capture fails", async () => {
  const event = {
    platform: "matrix",
    adapterId: "a",
    selfId: "bot",
    originEventId: "menu",
    messageId: "menu",
    kind: "system",
    systemKind: "interaction",
    interaction: { kind: "menu", featureId: "help" },
    conversationKey: "matrix:a:chat",
    conversationRef: { platform: "matrix", adapterId: "a" },
    channel: { id: "chat", kind: "private" },
    sender: { id: "user", platform: "matrix", adapterId: "a", remoteUserId: "user" },
    segments: [],
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    timestamp: Date.now(),
    raw: {},
  } satisfies NormalizedInboundEvent
  const spy = jest.spyOn(getDb().connectorAudit, "add").mockRejectedValueOnce(new Error("disk"))
  await expect(captureSystemDeliveryContext(event)).rejects.toThrow("disk")
  spy.mockRestore()
  expect(await getDb().connectorInboundJobs.count()).toBe(0)
  expect(await captureSystemDeliveryContext(event)).toMatchObject({
    accepted: true,
    job: { automationFanOut: { state: "pending" } },
  })
  expect(await captureSystemDeliveryContext(event)).toEqual({ accepted: false })
  expect(await getDb().connectorAudit.count()).toBe(1)
  expect(await getDb().connectorInboundJobs.count()).toBe(1)
})
it("captures event authority and consent once, retaining the newest decision", async () => {
  const time = Date.now() - 1000
  const event = {
    kind: "system",
    selfId: "bot",
    sender: { id: "user", platform: "qq-official", adapterId: "a", remoteUserId: "user" },
    segments: [],
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    raw: {},
    originEventId: "event",
    platform: "qq-official",
    adapterId: "a",
    messageId: "event",
    conversationKey: "qq-official:a:chat",
    conversationRef: {
      platform: "qq-official",
      adapterId: "a",
      scene: "c2c",
      sceneId: "chat",
      eventId: "event",
      receivedAt: time,
    },
    channel: { id: "chat", kind: "private" },
    timestamp: time,
    deliveryPermissionChange: { proactive: true },
    passiveEvent: { id: "event", expiresAt: time + 300000 },
  } satisfies NormalizedInboundEvent
  expect(await captureSystemDeliveryContext(event)).toEqual({ accepted: true })
  expect(await captureSystemDeliveryContext(event)).toEqual({ accepted: false })
  expect(
    (await getDb().connectorConversationStates.get(event.conversationKey))?.deliveryPermissions
      ?.proactive
  ).toBe(true)
  await captureSystemDeliveryContext({
    ...event,
    originEventId: "new",
    timestamp: time + 500,
    deliveryPermissionChange: { proactive: false },
  })
  await captureSystemDeliveryContext({ ...event, originEventId: "delayed" })
  expect(
    (await getDb().connectorConversationStates.get(event.conversationKey))?.deliveryPermissions
      ?.proactive
  ).toBe(false)
})

describe("the workflow triggers listening when an event arrives", () => {
  const listening = () => listeningWorkflowTriggers("trigger.connector.system")

  it("are named by workflow and trigger node", async () => {
    mockIndex.ensure.mockResolvedValueOnce(undefined)
    mockIndex.list.mockReturnValueOnce([{ workflowId: "wf", nodeId: "n" }])
    expect(await listening()).toEqual([triggerKey({ workflowId: "wf", nodeId: "n" })])
    expect(mockIndex.list).toHaveBeenCalledWith("trigger.connector.system")
  })

  it("are unknown, not none, while their index cannot be read", async () => {
    mockIndex.ensure.mockRejectedValueOnce(new Error("unreadable"))
    expect(await listening()).toBeUndefined()
  })
})
