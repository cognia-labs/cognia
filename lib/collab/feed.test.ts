import type { PlatformWebSocketHandlers } from "@/lib/network/platform-websocket"

import { CollabError, type CollabClient } from "./client"
import {
  FEED_COALESCE_MS,
  FEED_RECONNECT_MAX_MS,
  feedReconnectDelay,
  installCollabFeed,
  legsForFrame,
  parseFeedFrame,
  publishCollabNotificationSignal,
  subscribeCollabAccessSignals,
  subscribeCollabIssueCommentSignals,
  subscribeCollabNotificationSignals,
  type CollabNotificationSignal,
} from "./feed"
import { onOrgFileSharingPolicyChange } from "./file-sharing-policy"
import { isCollabFeedLive, requestCollabRefresh } from "./refresh-scheduler"

const ORG = "org_acme"

describe("parseFeedFrame / legsForFrame", () => {
  it("maps each entity to the leg that owns it", () => {
    const leg = (entity: string) =>
      legsForFrame(parseFeedFrame(JSON.stringify({ kind: "invalidate", entity, id: "x" }))!)
    expect(leg("issue")).toEqual(["issues"])
    expect(leg("issue_event")).toEqual(["issues"])
    expect(leg("plan")).toEqual(["activity"])
    expect(leg("run")).toEqual(["activity"])
    expect(leg("workspace")).toEqual(["workspaces"])
    // A membership change can reveal or hide rows everywhere.
    expect(leg("membership")).toEqual(["workspaces", "issues", "activity"])
  })

  it("treats resync as a full refresh and refreshes no mirror leg for a notification", () => {
    expect(legsForFrame({ kind: "resync" })).toEqual(["workspaces", "issues", "activity"])
    // A notification frame goes to the notification sync, not to a mirror.
    expect(legsForFrame({ kind: "notification", recipientUserId: "u", seq: 1 })).toBeNull()
  })

  it("parses a notification frame and refuses one without a recipient or seq", () => {
    expect(
      parseFeedFrame(JSON.stringify({ kind: "notification", recipientUserId: "usr_a", seq: 7 }))
    ).toEqual({ kind: "notification", recipientUserId: "usr_a", seq: 7 })
    expect(parseFeedFrame(JSON.stringify({ kind: "notification", seq: 7 }))).toBeNull()
    expect(
      parseFeedFrame(JSON.stringify({ kind: "notification", recipientUserId: "usr_a" }))
    ).toBeNull()
  })

  it("refuses malformed and unknown frames", () => {
    expect(parseFeedFrame("not json")).toBeNull()
    expect(parseFeedFrame(JSON.stringify({ kind: "surprise" }))).toBeNull()
    expect(parseFeedFrame(JSON.stringify({ kind: "invalidate", id: 1 }))).toBeNull()
    expect(parseFeedFrame(JSON.stringify(null))).toBeNull()
  })

  it("backs reconnects off exponentially up to a minute", () => {
    expect(feedReconnectDelay(0)).toBe(1_000)
    expect(feedReconnectDelay(3)).toBe(8_000)
    expect(feedReconnectDelay(30)).toBe(FEED_RECONNECT_MAX_MS)
  })
})

describe("installCollabFeed", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  function harness(
    openImpl?: () => Promise<never>,
    onNotification?: (signal: CollabNotificationSignal) => void
  ) {
    const handlers: PlatformWebSocketHandlers[] = []
    const closed = jest.fn(async () => undefined)
    const client = {
      openWorkspaceFeed: jest.fn(async (_org: string, h: PlatformWebSocketHandlers) => {
        if (openImpl) return openImpl()
        handlers.push(h)
        return { id: "s", kind: "browser" as const, send: async () => undefined, close: closed }
      }),
    } as unknown as CollabClient
    const refreshLegs = jest.fn(
      async (_id: string, legs: readonly string[]) => ({ status: "refreshed", legs }) as never
    )
    return {
      client,
      handlers,
      closed,
      refreshLegs,
      install: (account: string) =>
        installCollabFeed(account, {
          resolve: async () => ({ client, orgId: ORG, userId: "self" }),
          refreshLegs,
          ...(onNotification ? { onNotification } : {}),
        }),
      /** Installed, connected, and past the catch-up every connect runs. */
      async settle(account: string) {
        const stop = this.install(account)
        await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
        refreshLegs.mockClear()
        return stop
      },
    }
  }

  const frame = (entity: string) => JSON.stringify({ kind: "invalidate", entity, id: "x" })

  it("goes live, coalesces a burst into one refresh of the union of legs, and stops cleanly", async () => {
    const h = harness()
    const stop = await h.settle("acct-burst")
    expect(isCollabFeedLive("acct-burst")).toBe(true)

    h.handlers[0]!.onMessage!(frame("issue"))
    h.handlers[0]!.onMessage!(frame("plan"))
    h.handlers[0]!.onMessage!(frame("issue_event"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenCalledTimes(1)
    expect([...h.refreshLegs.mock.calls[0]![1]].sort()).toEqual(["activity", "issues"])

    stop()
    expect(isCollabFeedLive("acct-burst")).toBe(false)
    expect(h.closed).toHaveBeenCalled()
  })

  it("drops the cached file-sharing policy on its frame and refreshes no mirror", async () => {
    const heard = jest.fn()
    const unsubscribe = onOrgFileSharingPolicyChange(heard)
    const h = harness()
    const stop = h.install("acct-policy")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    h.refreshLegs.mockClear()
    h.handlers[0]!.onMessage!(
      JSON.stringify({ kind: "invalidate", entity: "file_sharing_policy", id: ORG, revision: 2 })
    )
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(heard).toHaveBeenCalledTimes(1)
    expect(h.refreshLegs).not.toHaveBeenCalled()
    stop()
    unsubscribe()
  })

  it("backs off failed reads separately from fresh frames and stops retrying on teardown", async () => {
    const h = harness()
    const stop = await h.settle("acct-backoff")
    h.refreshLegs.mockResolvedValueOnce(null as never)
    h.handlers[0]!.onMessage!(frame("issue"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    h.handlers[0]!.onMessage!(frame("plan"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-backoff", ["activity"])
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0) - FEED_COALESCE_MS - 1)
    expect(h.refreshLegs).toHaveBeenCalledTimes(2)
    h.refreshLegs.mockResolvedValue(null as never)
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS + 1)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-backoff", ["issues"])
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(1) - FEED_COALESCE_MS - 1)
    expect(h.refreshLegs).toHaveBeenCalledTimes(3)
    stop()
    await jest.advanceTimersByTimeAsync(FEED_RECONNECT_MAX_MS)
    expect(h.refreshLegs).toHaveBeenCalledTimes(3)
  })

  it("keeps the backoff when an unrelated refresh finishes after a retry becomes due", async () => {
    const h = harness()
    const stop = await h.settle("acct-overlap")
    let finish!: (value: never) => void
    h.refreshLegs
      .mockResolvedValue(null as never)
      .mockResolvedValueOnce(null as never)
      .mockImplementationOnce(
        () =>
          new Promise<never>((resolve) => {
            finish = resolve
          })
      )
    h.handlers[0]!.onMessage!(frame("issue"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    h.handlers[0]!.onMessage!(frame("plan"))
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0) + FEED_COALESCE_MS)
    finish({ status: "refreshed", legs: ["activity"], orgId: ORG } as never)
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(1) - 1)
    expect(h.refreshLegs).toHaveBeenCalledTimes(3)
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS + 1)
    expect(h.refreshLegs).toHaveBeenCalledTimes(4)
    stop()
  })

  it("retains the targeted roster scope when retrying a partial refresh", async () => {
    const h = harness()
    const stop = await h.settle("acct-roster")
    h.refreshLegs.mockResolvedValueOnce({
      status: "partial",
      legs: ["workspaces", "issues"],
      failedLegs: ["workspaces"],
      orgId: ORG,
    } as never)
    h.handlers[0]!.onMessage!(
      JSON.stringify({
        kind: "invalidate",
        entity: "membership",
        userId: "peer",
        workspaceId: "a",
        id: "peer",
      })
    )
    h.handlers[0]!.onMessage!(frame("issue"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS + feedReconnectDelay(0) - 1)
    expect(h.refreshLegs).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS + 1)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-roster", ["workspaces"], ["a"])
    stop()
  })

  it("groups peer seat changes by workspace and broadens to a full read when my own seat changes", async () => {
    const h = harness()
    const stop = await h.settle("acct-peer")
    const emit = (userId: string, workspaceId: string) =>
      h.handlers[0]!.onMessage!(
        JSON.stringify({
          kind: "invalidate",
          entity: "membership",
          userId,
          workspaceId,
          id: userId,
        })
      )
    emit("other", "a")
    emit("third", "a")
    emit("other", "b")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenCalledWith("acct-peer", ["workspaces"], ["a", "b"])
    emit("other", "a")
    emit("self", "b")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-peer", [
      "workspaces",
      "issues",
      "activity",
    ])
    stop()
  })

  it("waits out a refresh already running before it starts its own", async () => {
    const h = harness()
    const stop = await h.settle("acct-wait")
    let finishOlder!: (value: never) => void
    const older = requestCollabRefresh(
      "acct-wait",
      () =>
        new Promise((done) => {
          finishOlder = done
        })
    )
    h.handlers[0]!.onMessage!(frame("run"))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).not.toHaveBeenCalled()
    finishOlder({ status: "skipped", reason: "no-org" } as never)
    await older
    await jest.advanceTimersByTimeAsync(0)
    expect(h.refreshLegs).toHaveBeenCalledWith("acct-wait", ["activity"])
    stop()
  })

  it("catches up once connected: the gap before the subscription reached nobody", async () => {
    const h = harness()
    const stop = h.install("acct-first")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    // Nothing is known to be lost yet, so the legs read as little as they can.
    expect(h.refreshLegs.mock.calls).toEqual([["acct-first", ["workspaces", "issues", "activity"]]])
    stop()
  })

  it("tells access readers who or what changed, and refreshes no mirror for a request or an invitation", async () => {
    const h = harness()
    const heard = jest.fn()
    const stop = await h.settle("acct-access")
    const unsubscribe = subscribeCollabAccessSignals("acct-access", heard)
    const send = (body: object) =>
      h.handlers[0]!.onMessage!(JSON.stringify({ kind: "invalidate", id: "x", ...body }))

    send({ entity: "access_request", workspaceId: "ws" })
    send({ entity: "invitation" })
    send({ entity: "access_review", workspaceId: "ws" })
    send({ entity: "run_grant", userId: "usr_a" })
    send({ entity: "issue", workspaceId: "ws" })
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(heard.mock.calls).toEqual([
      [{ reason: "changed", entity: "access_request", workspaceId: "ws" }],
      [{ reason: "changed", entity: "invitation" }],
      [{ reason: "changed", entity: "access_review", workspaceId: "ws" }],
      [{ reason: "changed", entity: "run_grant", userId: "usr_a" }],
    ])
    expect(h.refreshLegs.mock.calls.map(([, legs]) => legs)).toEqual([["issues"]])

    unsubscribe()
    stop()
  })

  it("names the issue a comment landed on, and says when one may have been missed", async () => {
    const h = harness()
    const heard = jest.fn()
    const unsubscribe = subscribeCollabIssueCommentSignals("acct-comment", heard)
    const stop = await h.settle("acct-comment")
    expect(heard.mock.calls).toEqual([[{ reason: "gap" }]])
    const send = (body: object) => h.handlers[0]!.onMessage!(JSON.stringify(body))
    send({ kind: "invalidate", entity: "issue", id: "iss_1", workspaceId: "ws" })
    expect(heard).toHaveBeenCalledTimes(1)
    send({ kind: "invalidate", entity: "issue_event", id: "iss_1", workspaceId: "ws" })
    expect(heard).toHaveBeenLastCalledWith({ reason: "changed", issueId: "iss_1" })
    send({ kind: "resync" })
    expect(heard).toHaveBeenLastCalledWith({ reason: "gap" })
    unsubscribe()
    stop()
  })

  it("tells access readers of a gap after a resync or a reconnect, not on the first connect", async () => {
    const h = harness()
    const heard = jest.fn()
    const unsubscribe = subscribeCollabAccessSignals("acct-gap", heard)
    const stop = await h.settle("acct-gap")
    expect(heard).not.toHaveBeenCalled()
    h.handlers[0]!.onMessage!(JSON.stringify({ kind: "resync" }))
    expect(heard.mock.calls).toEqual([[{ reason: "gap" }]])

    h.handlers[0]!.onClose!({ code: 1006, reason: null })
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0))
    expect(heard).toHaveBeenCalledTimes(2)
    unsubscribe()
    stop()
  })

  it("reads everything after a reconnect, not at the close (C01)", async () => {
    const h = harness()
    const stop = await h.settle("acct-close")
    h.handlers[0]!.onClose!({ code: 1006, reason: null })
    expect(isCollabFeedLive("acct-close")).toBe(false)
    // A refresh here would finish before the outage does, and miss the rest of it.
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0) - 1)
    expect(h.refreshLegs).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(1)
    expect(h.client.openWorkspaceFeed).toHaveBeenCalledTimes(2)
    expect(isCollabFeedLive("acct-close")).toBe(true)
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs.mock.calls).toEqual([
      ["acct-close", ["workspaces", "issues", "activity"], undefined, { full: true }],
    ])
    stop()
  })

  it("names the workspaces a batch touched, and widens when a frame cannot (P01)", async () => {
    const h = harness()
    const stop = await h.settle("acct-scope")
    const emit = (entity: string, workspaceId?: string) =>
      h.handlers[0]!.onMessage!(
        JSON.stringify({ kind: "invalidate", entity, id: "x", workspaceId })
      )
    emit("issue", "a")
    emit("run", "b")
    emit("issue_event", "a")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenLastCalledWith(
      "acct-scope",
      ["issues", "activity"],
      undefined,
      { workspaceIds: ["a", "b"] }
    )
    emit("issue", "a")
    emit("issue")
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-scope", ["issues"])
    emit("issue", "a")
    h.handlers[0]!.onMessage!(JSON.stringify({ kind: "resync" }))
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenLastCalledWith(
      "acct-scope",
      ["issues", "workspaces", "activity"],
      undefined,
      { full: true }
    )
    stop()
  })

  it("retries a failed scoped refresh with the scope it had", async () => {
    const h = harness()
    const stop = await h.settle("acct-scope-retry")
    h.refreshLegs.mockResolvedValueOnce(null as never)
    h.handlers[0]!.onMessage!(
      JSON.stringify({ kind: "invalidate", entity: "issue", id: "x", workspaceId: "a" })
    )
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0) + FEED_COALESCE_MS)
    expect(h.refreshLegs).toHaveBeenCalledTimes(2)
    expect(h.refreshLegs).toHaveBeenLastCalledWith("acct-scope-retry", ["issues"], undefined, {
      workspaceIds: ["a"],
    })
    stop()
  })

  it("hands a notification frame to the notification sync without refreshing a leg", async () => {
    const signals: CollabNotificationSignal[] = []
    const h = harness(undefined, (signal) => signals.push(signal))
    const stop = await h.settle("acct-notify")
    // Connecting is itself a signal: frames sent while the socket was down reached nobody.
    expect(signals).toEqual([{ reason: "connected" }])

    h.handlers[0]!.onMessage!(
      JSON.stringify({ kind: "notification", recipientUserId: "usr_ada", seq: 9 })
    )
    await jest.advanceTimersByTimeAsync(FEED_COALESCE_MS)
    expect(signals.at(-1)).toEqual({ reason: "frame", recipientUserId: "usr_ada", seq: 9 })
    expect(h.refreshLegs).not.toHaveBeenCalled()
    stop()
  })

  it("signals again after a reconnect", async () => {
    const signals: CollabNotificationSignal[] = []
    const h = harness(undefined, (signal) => signals.push(signal))
    const stop = h.install("acct-notify-reconnect")
    await jest.advanceTimersByTimeAsync(0)
    h.handlers[0]!.onClose!({ code: 1006, reason: null })
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0) + FEED_COALESCE_MS)
    expect(signals.filter((signal) => signal.reason === "connected")).toHaveLength(2)
    stop()
  })

  it("publishes to this profile's subscribers by default", async () => {
    const heard: CollabNotificationSignal[] = []
    const other: CollabNotificationSignal[] = []
    const unsubscribe = subscribeCollabNotificationSignals("acct-default", (s) => heard.push(s))
    const unsubscribeOther = subscribeCollabNotificationSignals("acct-other", (s) => other.push(s))
    const h = harness()
    const stop = h.install("acct-default")
    await jest.advanceTimersByTimeAsync(0)
    h.handlers[0]!.onMessage!(
      JSON.stringify({ kind: "notification", recipientUserId: "usr_ada", seq: 2 })
    )
    expect(heard).toEqual([
      { reason: "connected" },
      { reason: "frame", recipientUserId: "usr_ada", seq: 2 },
    ])
    expect(other).toEqual([])
    unsubscribe()
    unsubscribeOther()
    stop()
  })

  it("stops asking a server that has no feed", async () => {
    const h = harness(async () => {
      throw new CollabError(404, "not found")
    })
    const stop = h.install("acct-nofeed")
    await jest.advanceTimersByTimeAsync(FEED_RECONNECT_MAX_MS * 2)
    expect(h.client.openWorkspaceFeed).toHaveBeenCalledTimes(1)
    expect(isCollabFeedLive("acct-nofeed")).toBe(false)
    stop()
  })

  it("retries a transient failure with backoff", async () => {
    const h = harness(async () => {
      throw new CollabError(503, "busy")
    })
    const stop = h.install("acct-retry")
    await jest.advanceTimersByTimeAsync(0)
    await jest.advanceTimersByTimeAsync(feedReconnectDelay(0))
    expect(h.client.openWorkspaceFeed).toHaveBeenCalledTimes(2)
    stop()
  })

  it("does nothing when collaboration is not configured", async () => {
    const refreshLegs = jest.fn()
    const stop = installCollabFeed("acct-none", { resolve: async () => null, refreshLegs })
    await jest.advanceTimersByTimeAsync(FEED_RECONNECT_MAX_MS)
    expect(isCollabFeedLive("acct-none")).toBe(false)
    expect(refreshLegs).not.toHaveBeenCalled()
    stop()
  })
})

describe("notification signal registry", () => {
  it("delivers to every subscriber, survives a throwing one, and stops after unsubscribe", () => {
    const heard: CollabNotificationSignal[] = []
    const unsubscribeThrower = subscribeCollabNotificationSignals("acct-registry", () => {
      throw new Error("boom")
    })
    const unsubscribe = subscribeCollabNotificationSignals("acct-registry", (s) => heard.push(s))
    publishCollabNotificationSignal("acct-registry", { reason: "connected" })
    expect(heard).toEqual([{ reason: "connected" }])

    unsubscribe()
    unsubscribeThrower()
    publishCollabNotificationSignal("acct-registry", { reason: "connected" })
    expect(heard).toHaveLength(1)
  })
})
