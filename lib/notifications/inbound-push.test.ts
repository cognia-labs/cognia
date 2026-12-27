import type { PushDelivery } from "@/lib/push/push-notifications"

jest.mock("./runtime", () => ({ notify: jest.fn().mockResolvedValue("id") }))
jest.mock("@/lib/push/push-notifications", () => ({ subscribeToPushNotifications: jest.fn() }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(async (namespace: string) => {
    const messages: Record<string, string> = {
      "notificationCenter.sources.scheduler": "Scheduler",
      "notificationCenter.sources.connector": "Messages",
      "notificationCenter.sources.workflow": "Workflows",
    }
    return (key: string, values?: Record<string, unknown>) =>
      key === "push.untitledTitle"
        ? `New activity · ${String(values?.source)}`
        : (messages[`${namespace}.${key}`] ?? `${namespace}.${key}`)
  }),
}))

import { notify } from "./runtime"
import { subscribeToPushNotifications } from "@/lib/push/push-notifications"
import {
  pushToInput,
  installPushNotificationBridge,
  __uninstallPushNotificationBridge,
} from "./inbound-push"

const mockNotify = notify as jest.Mock
const mockSubscribe = subscribeToPushNotifications as jest.Mock

function delivery(over: Partial<PushDelivery> = {}): PushDelivery {
  return { title: "New message", body: "hi", data: {}, foreground: false, ...over }
}

beforeEach(async () => {
  await __uninstallPushNotificationBridge()
  jest.clearAllMocks()
  mockSubscribe.mockResolvedValue(async () => {})
})

describe("pushToInput", () => {
  it("records background push to the center only", () => {
    const input = pushToInput(delivery({ foreground: false }))
    expect(input?.channels).toEqual(["center"])
  })

  it("records foreground push while the native shell owns presentation", () => {
    const input = pushToInput(delivery({ foreground: true }))
    expect(input?.channels).toEqual(["center"])
  })

  it("blocks duplicate toast/os/push/im fan-out even on critical inbound pushes and stamps operationKey (N03)", () => {
    const input = pushToInput(
      delivery({
        foreground: true,
        data: { level: "critical", notificationId: "ntf-crit-1", href: "//evil.example" },
      })
    )
    expect(input).toMatchObject({
      level: "critical",
      channels: ["center"],
      disallowChannels: ["toast", "os", "push", "im"],
      operationKey: "push:ntf-crit-1",
    })
    expect(input?.href).toBeUndefined()
  })

  it("maps deep-link, conversation key, and source from data", () => {
    const input = pushToInput(
      delivery({
        data: { href: "/inbox/c/abc", conversationKey: "tg:1", source: "connector" },
      })
    )
    expect(input?.href).toBe("/inbox/c/abc")
    expect(input?.dedupeKey).toBe("tg:1")
    expect(input?.groupKey).toBe("tg:1")
  })

  it("keeps the device id the push was addressed to, so its record opens on that Host", () => {
    expect(
      pushToInput(delivery({ data: { href: "/scheduler", deviceId: "dev-b" } }))?.meta
    ).toEqual({ pushDeviceId: "dev-b" })
    expect(pushToInput(delivery({ data: { href: "/scheduler" } }))).not.toHaveProperty("meta")
  })

  it("restores metadata-only Notification Center pushes without private text", () => {
    const input = pushToInput(
      delivery({
        title: "Cognia",
        body: "Open Cognia to view new activity",
        data: {
          notificationId: "notification-1",
          source: "scheduler",
          level: "error",
          href: "/inbox",
        },
      })
    )

    expect(input).toEqual(
      expect.objectContaining({
        source: "scheduler",
        level: "error",
        href: "/inbox",
        dedupeKey: "notification-1",
        groupKey: "notification-1",
      })
    )
  })

  it("returns null when there is nothing to show", () => {
    expect(pushToInput(delivery({ title: undefined, body: undefined }))).toBeNull()
  })

  it("names an untitled tap only when given a fallback and the data describes it (F21)", () => {
    const tap = delivery({
      title: undefined,
      body: undefined,
      data: { notificationId: "n-1", source: "scheduler" },
    })
    expect(pushToInput(tap)).toBeNull()
    expect(pushToInput(tap, { fallbackTitle: "New activity" })?.title).toBe("New activity")
    // A foreground delivery without text, or a tap with no usable data, stays unrecorded.
    expect(pushToInput({ ...tap, foreground: true }, { fallbackTitle: "x" })).toBeNull()
    expect(
      pushToInput(delivery({ title: undefined, body: undefined, data: {} }), {
        fallbackTitle: "x",
      })
    ).toBeNull()
  })

  it("falls back to body as the title when title is absent", () => {
    const input = pushToInput(delivery({ title: undefined, body: "just body" }))
    expect(input?.title).toBe("just body")
    expect(input?.body).toBeUndefined()
  })
})

describe("installPushNotificationBridge", () => {
  it("subscribes once, exposes deliveries, routes them to notify(), and tears down", async () => {
    const unsubscribe = jest.fn().mockResolvedValue(undefined)
    const observer = jest.fn()
    mockSubscribe.mockResolvedValueOnce(unsubscribe)

    const cleanup = await installPushNotificationBridge(observer)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    handler(delivery({ title: "Ping" }))

    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ title: "Ping" }))
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Ping" }),
      expect.objectContaining({ personalContext: expect.any(Object) })
    )

    await cleanup()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("ignores empty deliveries", async () => {
    await installPushNotificationBridge()
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    handler(delivery({ title: undefined, body: undefined }))
    expect(mockNotify).not.toHaveBeenCalled()
  })

  it("records an Android FCM tap that carries only its id and data (F21)", async () => {
    const observer = jest.fn()
    await installPushNotificationBridge(observer)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    const tap: PushDelivery = {
      data: {
        notificationId: "notification-7",
        source: "scheduler",
        level: "warning",
        href: "/inbox",
      },
      foreground: false,
      id: "0:fcm-7",
      actionId: "tap",
    }

    handler(tap)

    expect(observer).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "New activity · Scheduler",
        source: "scheduler",
        level: "warning",
        href: "/inbox",
        channels: ["center"],
        operationKey: "push:notification-7",
      }),
      expect.objectContaining({ personalContext: expect.any(Object) })
    )
  })

  it("files a push under the topic the owner of its ids names", async () => {
    const observer = jest.fn()
    const topicOf = jest.fn((data: PushDelivery["data"]) =>
      data?.interruptId
        ? { href: "/bots?approval=i-1" }
        : data?.runId
          ? { source: "workflow" as const, href: "/workflows?form=hir-1" }
          : null
    )
    await installPushNotificationBridge(observer, topicOf)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    const tap: PushDelivery = {
      data: { runId: "run-1", requestId: "hir-1" },
      foreground: false,
      id: "0:fcm-8",
      actionId: "tap",
    }

    // An Android tap has no text of its own.
    handler(tap)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockNotify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "New activity · Workflows",
        source: "workflow",
        href: "/workflows?form=hir-1",
      }),
      expect.anything()
    )
    expect(observer).toHaveBeenLastCalledWith(tap)

    // The entry replaces the page the Host named; the source it named stands.
    handler(delivery({ id: "2", data: { interruptId: "i-1", source: "system", href: "/bots" } }))
    expect(mockNotify).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "system", href: "/bots?approval=i-1" }),
      expect.anything()
    )

    // A push nobody claims keeps the default.
    handler(delivery({ id: "3", data: {} }))
    expect(mockNotify).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "connector", href: undefined }),
      expect.anything()
    )
  })

  it("handles the same tap delivered twice once (F21)", async () => {
    const observer = jest.fn()
    await installPushNotificationBridge(observer)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    const tap = delivery({ id: "0:fcm-dup", actionId: "tap", data: { sessionId: "s-1" } })

    handler(tap)
    handler({ ...tap })

    expect(observer).toHaveBeenCalledTimes(1)
    expect(mockNotify).toHaveBeenCalledTimes(1)

    // Receiving it in the foreground and tapping it are separate deliveries.
    handler({ ...tap, foreground: true })
    expect(observer).toHaveBeenCalledTimes(2)
  })

  it("never suppresses deliveries that carry no identity", async () => {
    const observer = jest.fn()
    await installPushNotificationBridge(observer)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    handler(delivery({ title: "Ping" }))
    handler(delivery({ title: "Ping" }))
    expect(observer).toHaveBeenCalledTimes(2)
  })

  it("keeps navigating when recording the delivery fails", async () => {
    mockNotify.mockRejectedValueOnce(new Error("database scope changed"))
    const observer = jest.fn()
    await installPushNotificationBridge(observer)
    const handler = mockSubscribe.mock.calls[0][0] as (d: PushDelivery) => void
    handler(delivery({ title: "Ping" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(observer).toHaveBeenCalledTimes(1)
  })

  it("is idempotent — subscribes once", async () => {
    const firstCleanup = await installPushNotificationBridge()
    const duplicateCleanup = await installPushNotificationBridge()

    await duplicateCleanup()
    expect(mockSubscribe).toHaveBeenCalledTimes(1)

    await firstCleanup()
  })

  it("makes a stale cleanup harmless after the bridge was reset", async () => {
    const unsubscribe = jest.fn().mockResolvedValue(undefined)
    mockSubscribe.mockResolvedValueOnce(unsubscribe)

    const cleanup = await installPushNotificationBridge()
    await __uninstallPushNotificationBridge()
    await cleanup()

    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
