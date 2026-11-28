/** @jest-environment jsdom */

const notifyMock = jest.fn(async (..._a: unknown[]) => "rec-1")
jest.mock("./runtime", () => ({ notify: (...a: unknown[]) => notifyMock(...a) }))

const profileState = { value: "cloud-companion" as string }
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => profileState.value,
}))

const defaultSubscribe = jest.fn()
const transportChangeListeners: Array<() => void> = []
const transportRef: {
  current: {
    subscribe: (channel: string, handler: (p: unknown) => void) => unknown
    getBaseUrl?: () => string | null
  }
} = {
  current: { subscribe: (...a) => defaultSubscribe(...a) },
}
jest.mock("@/lib/tauri/transport-instance", () => ({
  get transport() {
    return transportRef.current
  },
  onTransportChange: (listener: () => void) => {
    transportChangeListeners.push(listener)
    return () => {
      const idx = transportChangeListeners.indexOf(listener)
      if (idx >= 0) transportChangeListeners.splice(idx, 1)
    }
  },
}))

const routingState: { active: unknown; listeners: Array<(t: unknown) => void> } = {
  active: null,
  listeners: [],
}
jest.mock("@/lib/tauri/transport-routing", () => ({
  getActiveRemoteTransport: () => routingState.active,
  subscribeActiveRemoteTransport: (listener: (t: unknown) => void) => {
    routingState.listeners.push(listener)
    return () => {
      routingState.listeners = routingState.listeners.filter((l) => l !== listener)
    }
  },
}))

import {
  REMOTE_NOTIFICATION_CHANNEL,
  ingestRemoteNotification,
  installRemoteNotificationListener,
  loadRemoteNotificationCursor,
  parseRemoteNotificationFrame,
  pullRemoteNotifications,
  subscribeRemoteNotifications,
} from "./remote-subscription"

beforeEach(() => {
  localStorage.clear()
  notifyMock.mockClear()
  defaultSubscribe.mockReset().mockReturnValue(() => undefined)
  transportRef.current = { subscribe: (...a) => defaultSubscribe(...a) }
  transportChangeListeners.length = 0
  routingState.active = null
  routingState.listeners = []
  profileState.value = "cloud-companion"
})

describe("parseRemoteNotificationFrame", () => {
  it("accepts well-formed frames and rejects junk", () => {
    expect(parseRemoteNotificationFrame(null)).toBeNull()
    expect(parseRemoteNotificationFrame("x")).toBeNull()
    expect(parseRemoteNotificationFrame({ id: "", title: "t" })).toBeNull()
    expect(parseRemoteNotificationFrame({ id: "1", title: "  " })).toBeNull()
    expect(
      parseRemoteNotificationFrame({
        id: "1",
        title: "T",
        body: 5,
        level: "error",
        href: 3,
        source: "scheduler",
        createdAt: "x",
      })
    ).toEqual({
      id: "1",
      title: "T",
      body: undefined,
      level: "error",
      href: null,
      source: "scheduler",
      createdAt: undefined,
    })
  })
})

describe("ingestRemoteNotification", () => {
  it("files the frame into the local center with a host-scoped dedupe key", async () => {
    const id = await ingestRemoteNotification(
      {
        id: "n1",
        title: "Nightly report",
        body: "3 rows",
        level: "success",
        href: "/scheduler",
        source: "scheduler",
      },
      { hostKey: "cloud" }
    )
    expect(id).toBe("rec-1")
    expect(notifyMock).toHaveBeenCalledWith(
      {
        source: "scheduler",
        level: "success",
        title: "Nightly report",
        body: "3 rows",
        href: "/scheduler",
        dedupeKey: "remote:cloud:n1",
        coalesceWindowMs: Infinity,
        operationKey: "remote:cloud:n1::success:Nightly report:3 rows",
        groupKey: "remote:cloud",
        channels: ["center", "toast", "os"],
        disallowChannels: ["push", "im"],
      },
      expect.objectContaining({ personalContext: expect.any(Object) })
    )
  })

  it.each(["issue", "site", "collab"] as const)(
    "preserves remote %s source instead of collapsing to system (N01)",
    async (source) => {
      await ingestRemoteNotification(
        { id: `id-${source}`, title: "Update", source },
        { hostKey: "h" }
      )
      expect(notifyMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source,
          disallowChannels: ["push", "im"],
        }),
        expect.objectContaining({ personalContext: expect.any(Object) })
      )
    }
  )

  it("falls back to system/info, drops unsafe hrefs and a body equal to the title", async () => {
    await ingestRemoteNotification(
      { id: "n2", title: "T", body: "T", level: "loud", href: "//evil", source: "nope" },
      { hostKey: "h" }
    )
    expect(notifyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: "system",
        level: "info",
        body: undefined,
        href: undefined,
      }),
      expect.objectContaining({ personalContext: expect.any(Object) })
    )
    expect(await ingestRemoteNotification({ nope: true }, { hostKey: "h" })).toBeNull()
  })

  it("uses an injected notify function", async () => {
    const custom = jest.fn(async () => "x")
    await ingestRemoteNotification({ id: "n3", title: "T" }, { hostKey: "h", notifyFn: custom })
    expect(custom).toHaveBeenCalled()
    expect(notifyMock).not.toHaveBeenCalled()
  })
})

describe("subscribeRemoteNotifications", () => {
  it("subscribes the channel and ingests frames", async () => {
    let handler: ((p: unknown) => void) | null = null
    const unsubscribe = jest.fn()
    const transport = {
      subscribe: jest.fn((channel: string, h: (p: unknown) => void) => {
        expect(channel).toBe(REMOTE_NOTIFICATION_CHANNEL)
        handler = h
        return unsubscribe
      }),
    }
    const stop = subscribeRemoteNotifications({ transport, hostKey: "k" })
    handler!({ id: "n1", title: "T" })
    await Promise.resolve()
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: "remote:k:n1" }),
      expect.objectContaining({ personalContext: expect.any(Object) })
    )
    stop()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it("is a no-op on transports without an events plane or when subscribe throws", () => {
    expect(subscribeRemoteNotifications({ transport: {} as never })()).toBeUndefined()
    const throwing = {
      subscribe: () => {
        throw new Error("no ws")
      },
    }
    expect(subscribeRemoteNotifications({ transport: throwing })()).toBeUndefined()
  })

  it("swallows ingest failures", async () => {
    notifyMock.mockRejectedValueOnce(new Error("db"))
    let handler: ((p: unknown) => void) | null = null
    subscribeRemoteNotifications({
      transport: {
        subscribe: ((_c: string, h: (p: unknown) => void) => {
          handler = h
          return () => {}
        }) as unknown as Pick<
          import("@/lib/tauri/transport-types").Transport,
          "subscribe"
        >["subscribe"],
      },
    })
    expect(() => handler!({ id: "n", title: "T" })).not.toThrow()
    await Promise.resolve()
  })
})

describe("installRemoteNotificationListener", () => {
  it("subscribes the process transport on companion profiles and rebinds on transport swap (N11)", async () => {
    profileState.value = "mobile-companion"
    const unsub1 = jest.fn()
    defaultSubscribe.mockReturnValueOnce(unsub1)
    const dispose = installRemoteNotificationListener()
    expect(defaultSubscribe).toHaveBeenCalledWith(REMOTE_NOTIFICATION_CHANNEL, expect.any(Function))

    let handler2: ((p: unknown) => void) | null = null
    const unsub2 = jest.fn()
    const replacement = {
      getBaseUrl: () => "https://host-two.example",
      subscribe: jest.fn((_ch: string, h: (p: unknown) => void) => {
        handler2 = h
        return unsub2
      }),
    }
    transportRef.current = replacement
    for (const listener of [...transportChangeListeners]) listener()

    expect(unsub1).toHaveBeenCalledTimes(1)
    expect(replacement.subscribe).toHaveBeenCalledWith(
      REMOTE_NOTIFICATION_CHANNEL,
      expect.any(Function)
    )
    handler2!({ id: "n9", title: "From host two" })
    await Promise.resolve()
    expect(notifyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dedupeKey: "remote:mobile-companion:https://host-two.example:n9",
      }),
      expect.any(Object)
    )

    dispose()
    expect(unsub2).toHaveBeenCalledTimes(1)
    expect(transportChangeListeners).toHaveLength(0)
  })

  it("is a no-op on web-standalone and headless", () => {
    profileState.value = "web-standalone"
    installRemoteNotificationListener()()
    profileState.value = "headless"
    installRemoteNotificationListener()()
    expect(defaultSubscribe).not.toHaveBeenCalled()
  })

  it("follows the active remote host on the desktop with distinct per-host dedupe keys (N04)", async () => {
    profileState.value = "desktop"
    let handlerA: ((p: unknown) => void) | null = null
    const unsubA = jest.fn()
    const remoteA = {
      getBaseUrl: () => "https://host-a.example",
      subscribe: jest.fn((_ch: string, h: (p: unknown) => void) => {
        handlerA = h
        return unsubA
      }),
    }
    routingState.active = remoteA
    const dispose = installRemoteNotificationListener()
    expect(remoteA.subscribe).toHaveBeenCalledWith(
      REMOTE_NOTIFICATION_CHANNEL,
      expect.any(Function)
    )
    handlerA!({ id: "same-id", title: "Host A notice" })
    await Promise.resolve()

    let handlerB: ((p: unknown) => void) | null = null
    const unsubB = jest.fn()
    const remoteB = {
      getBaseUrl: () => "https://host-b.example",
      subscribe: jest.fn((_ch: string, h: (p: unknown) => void) => {
        handlerB = h
        return unsubB
      }),
    }
    routingState.listeners.forEach((l) => l(remoteB))
    expect(unsubA).toHaveBeenCalledTimes(1)
    expect(remoteB.subscribe).toHaveBeenCalled()
    handlerB!({ id: "same-id", title: "Host B notice" })
    await Promise.resolve()

    const dedupeKeys = notifyMock.mock.calls.map(
      ([input]) => (input as { dedupeKey: string }).dedupeKey
    )
    expect(dedupeKeys).toEqual([
      "remote:remote-host:https://host-a.example:same-id",
      "remote:remote-host:https://host-b.example:same-id",
    ])

    routingState.listeners.forEach((l) => l(null))
    expect(unsubB).toHaveBeenCalledTimes(1)
    dispose()
    expect(routingState.listeners).toEqual([])
    expect(defaultSubscribe).not.toHaveBeenCalled()
  })

  it("catches up missed frames via remote_notification_list on resync_required with paging and cursor advancement (N12)", async () => {
    let channelHandler = null as ((p: unknown) => void) | null
    const call = jest
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            id: "catchup-1",
            title: "Missed build",
            body: "Completed 30h ago",
            level: "warning",
            source: "workflow",
            createdAt: 2_000,
            seq: 10,
          },
        ],
        nextPageToken: "tok-2",
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: "catchup-2",
            title: "Issue assigned",
            body: "Review PR",
            level: "info",
            href: "/issues?id=7",
            source: "issue",
            createdAt: 3_500,
            seq: 11,
          },
        ],
      })

    const transport = {
      subscribe: jest.fn((_ch: string, h: (p: unknown) => void) => {
        channelHandler = h
        return () => undefined
      }),
      call,
    }

    const stop = subscribeRemoteNotifications({ transport, hostKey: "host-resync" })

    // Simulate a live frame before going offline so `sinceCreatedAt` is seeded at 1_000.
    channelHandler!({ id: "live-0", title: "Before offline", createdAt: 1_000 })
    await Promise.resolve()
    await Promise.resolve()
    expect(loadRemoteNotificationCursor("host-resync")).toBe(1_000)
    notifyMock.mockClear()

    // Reconnect past the 24h / 10,000-frame EventBus window triggers `resync_required`.
    channelHandler!({ type: "resync_required", domains: ["*"] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(call).toHaveBeenNthCalledWith(1, "remote_notification_list", {
      sinceCreatedAt: 1_000,
      pageSize: 100,
    })
    expect(call).toHaveBeenNthCalledWith(2, "remote_notification_list", {
      sinceCreatedAt: 1_000,
      pageSize: 100,
      pageToken: "tok-2",
    })
    expect(notifyMock).toHaveBeenCalledTimes(2)
    expect(notifyMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        source: "workflow",
        level: "warning",
        title: "Missed build",
        dedupeKey: "remote:host-resync:catchup-1",
        channels: ["center", "toast", "os"],
        disallowChannels: ["push", "im"],
      }),
      expect.any(Object)
    )
    expect(notifyMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        source: "issue",
        href: "/issues?id=7",
        dedupeKey: "remote:host-resync:catchup-2",
      }),
      expect.any(Object)
    )
    expect(loadRemoteNotificationCursor("host-resync")).toBe(3_500)
    stop()
  })

  it("imports unseeded first catch-up quietly to center only and aborts cleanly on dispose (N12)", async () => {
    const controller = new AbortController()
    let releaseCall!: (v: unknown) => void
    const call = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseCall = resolve
        })
    )
    const pullPromise = pullRemoteNotifications({
      transport: { call: call as never },
      hostKey: "host-quiet",
      quietIfUnseeded: true,
      signal: controller.signal,
    })
    controller.abort()
    releaseCall({ items: [{ id: "ignored", title: "Late", createdAt: 999 }] })
    expect(await pullPromise).toBe(0)
    expect(notifyMock).not.toHaveBeenCalled()

    const count = await pullRemoteNotifications({
      transport: {
        call: jest.fn(async () => ({
          items: [{ id: "seed-1", title: "Backlog item", createdAt: 5_000 }],
        })) as never,
      },
      hostKey: "host-quiet",
      quietIfUnseeded: true,
    })
    expect(count).toBe(1)
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channels: ["center"],
        disallowChannels: ["toast", "os", "push", "im"],
      }),
      expect.any(Object)
    )
  })
})
