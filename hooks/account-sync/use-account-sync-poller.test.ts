/** @jest-environment jsdom */

jest.mock("@/lib/account-sync/approval-notifications", () => ({
  notifyIncomingRequest: jest.fn(async () => "n"),
  clearRequestNotification: jest.fn(async () => {}),
}))
jest.mock("@/lib/account-sync/sync-session", () => ({
  officialSyncSession: jest.fn(async () => null),
}))

import { act, renderHook } from "@testing-library/react"

import {
  clearRequestNotification,
  notifyIncomingRequest,
} from "@/lib/account-sync/approval-notifications"
import type { IncomingRequest } from "@/lib/account-sync/enrollment/approve"
import type { AccountSyncContext } from "@/lib/account-sync/enrollment/context"
import { ACCOUNT_SYNC_POLL_MS, type PollResult } from "@/lib/account-sync/poll"
import { officialSyncSession } from "@/lib/account-sync/sync-session"
import { useAccountSyncStore } from "@/stores/account-sync/account-sync-store"

import { ACCOUNT_SYNC_SOCKET_POLL_MS, useAccountSyncPoller } from "./use-account-sync-poller"
import type { LockManagerLike } from "@/lib/account-sync/data/engine"

const context = {} as AccountSyncContext
const request = (requestId: string) =>
  ({ requestId, state: "pending", expiresAt: 1, displayName: "X" }) as IncomingRequest
const text = () => ({ title: "t", body: "b", open: "o" })

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true })
  document.dispatchEvent(new Event("visibilitychange"))
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  jest.useFakeTimers()
  useAccountSyncStore.getState().reset()
  setVisibility("visible")
  jest.clearAllMocks()
})
afterEach(() => jest.useRealTimers())

describe("useAccountSyncPoller", () => {
  it("does nothing at all when disabled", async () => {
    const poll = jest.fn()
    const resolveContext = jest.fn()
    renderHook(() =>
      useAccountSyncPoller({ enabled: false, notificationText: text, poll, resolveContext })
    )
    await act(async () => {
      jest.advanceTimersByTime(10 * ACCOUNT_SYNC_POLL_MS)
    })
    expect(poll).not.toHaveBeenCalled()
    expect(resolveContext).not.toHaveBeenCalled()
    expect(officialSyncSession).not.toHaveBeenCalled()
  })

  it("looks at once, then every 20 s, and stores the result", async () => {
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    const resolveContext = jest.fn(async () => context)
    renderHook(() =>
      useAccountSyncPoller({ enabled: true, notificationText: text, poll, resolveContext })
    )
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)
    expect(poll).toHaveBeenCalledWith(context)
    expect(useAccountSyncStore.getState().view).toEqual({ kind: "signed-out" })
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("announces a waiting device once and archives the prompt when it ends", async () => {
    const results: PollResult[] = [
      { view: { kind: "signed-out" }, incoming: [request("req_1")] },
      { view: { kind: "signed-out" }, incoming: [request("req_1")] },
      { view: { kind: "signed-out" }, incoming: [] },
    ]
    const poll = jest.fn(
      async () => results.shift() ?? { view: { kind: "signed-out" as const }, incoming: [] }
    )
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
      })
    )
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        jest.advanceTimersByTime(i === 0 ? 0 : ACCOUNT_SYNC_POLL_MS)
      })
      await flush()
    }
    expect(notifyIncomingRequest).toHaveBeenCalledTimes(1)
    expect(notifyIncomingRequest).toHaveBeenCalledWith(request("req_1"), {
      title: "t",
      body: "b",
      open: "o",
    })
    expect(clearRequestNotification).toHaveBeenCalledWith("req_1")
  })

  it("stops while hidden and looks again on becoming visible", async () => {
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    setVisibility("hidden")
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
      })
    )
    await act(async () => {
      jest.advanceTimersByTime(5 * ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).not.toHaveBeenCalled()
    setVisibility("visible")
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)
  })

  it("backs off after a failure and records it", async () => {
    const poll = jest.fn(async (): Promise<PollResult> => Promise.reject(new Error("offline")))
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
      })
    )
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(useAccountSyncStore.getState().error).toEqual({ message: "offline", failures: 1 })
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("looks now when an action asks", async () => {
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
      })
    )
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    act(() => useAccountSyncStore.getState().requestRefresh())
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("resolves the official session by default", async () => {
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    renderHook(() => useAccountSyncPoller({ enabled: true, notificationText: text, poll }))
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(officialSyncSession).toHaveBeenCalled()
    expect(poll).toHaveBeenCalledWith(null)
  })

  it("releases its election on hide and reads again on visibility", async () => {
    const requests: AbortSignal[] = []
    const locks: LockManagerLike = {
      request(_name, { signal }, callback) {
        requests.push(signal)
        return callback()
      },
    }
    const poll = jest.fn().mockResolvedValue({ view: { kind: "signed-out" }, incoming: [] })
    const options = {
      enabled: true,
      notificationText: text,
      poll,
      resolveContext: async () => context,
      locks,
    }
    renderHook(() => useAccountSyncPoller(options))
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    expect(requests[0].aborted).toBe(false)
    setVisibility("hidden")
    expect(requests[0].aborted).toBe(true)
    setVisibility("visible")
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    expect(requests).toHaveLength(2)
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("coalesces refreshes during a slow poll into one immediate follow-up", async () => {
    let release!: (result: PollResult) => void
    const result: PollResult = { view: { kind: "signed-out" }, incoming: [] }
    const poll = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            release = done
          })
      )
      .mockResolvedValue(result)
    const options = {
      enabled: true,
      notificationText: text,
      poll,
      resolveContext: async () => context,
      locks: null,
    }
    renderHook(() => useAccountSyncPoller(options))
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    for (let i = 0; i < 2; i++) {
      act(() => useAccountSyncStore.getState().requestRefresh())
      await act(async () => {
        jest.advanceTimersByTime(0)
      })
    }
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => release(result))
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("reads once per visible tab but elects a single polling leader across tabs via Web Locks", async () => {
    const tails = new Map<string, Promise<void>>()
    const locks: LockManagerLike = {
      request(name, { signal }, callback) {
        const before = tails.get(name) ?? Promise.resolve()
        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        tails.set(
          name,
          before.then(() => held)
        )
        return before.then(async () => {
          if (signal.aborted) {
            release()
            return
          }
          try {
            await callback()
          } finally {
            release()
          }
        })
      },
    }
    const pollA = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    const pollB = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    const first = renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll: pollA,
        resolveContext: async () => context,
        locks,
      })
    )
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll: pollB,
        resolveContext: async () => context,
        locks,
      })
    )
    await flush()
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(pollA).toHaveBeenCalledTimes(1)
    expect(pollB).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    expect(pollA).toHaveBeenCalledTimes(2)
    expect(pollB).toHaveBeenCalledTimes(1)

    // Unmounting leader hands the lock to the waiting tab.
    first.unmount()
    await flush()
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(pollB).toHaveBeenCalledTimes(2)
  })

  it("elects independent polling leaders for separate profiles", async () => {
    const names = new Set<string>()
    const locks: LockManagerLike = {
      request(name, _opts, work) {
        if (names.has(name)) return Promise.resolve()
        names.add(name)
        return work()
      },
    }
    const polls = ["a", "b"].map((localAccountId) => {
      const poll = jest
        .fn()
        .mockResolvedValue({ view: { kind: "signed-out" }, incoming: [request(localAccountId)] })
      const context = {
        session: { localAccountId, spaceId: "same", syncUrl: "https://sync.test" },
      } as AccountSyncContext
      renderHook(() =>
        useAccountSyncPoller({
          enabled: true,
          notificationText: text,
          locks,
          poll,
          resolveContext: async () => context,
        })
      )
      return poll
    })
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    expect(names.size).toBe(2)
    expect(notifyIncomingRequest).toHaveBeenCalledTimes(2)
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    for (const poll of polls) expect(poll).toHaveBeenCalledTimes(2)
  })

  it("backs off to 5-minute cadence while the data engine socket is live and no requests are pending", async () => {
    useAccountSyncStore.getState().setEngineStatus({
      kind: "running",
      live: "socket",
      pending: 0,
      parked: { schema: 0, key: 0 },
      lastSyncedAt: 1,
      tooLarge: [],
      error: null,
      classes: { content: true, settings: true },
    })
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
        locks: null,
      })
    )
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(ACCOUNT_SYNC_SOCKET_POLL_MS - ACCOUNT_SYNC_POLL_MS)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it("wakes immediately when the data engine drops from socket back to poll", async () => {
    useAccountSyncStore.getState().setEngineStatus({
      kind: "running",
      live: "socket",
      pending: 0,
      parked: { schema: 0, key: 0 },
      lastSyncedAt: 1,
      tooLarge: [],
      error: null,
      classes: { content: true, settings: true },
    })
    const poll = jest.fn(async (): Promise<PollResult> => ({
      view: { kind: "signed-out" },
      incoming: [],
    }))
    renderHook(() =>
      useAccountSyncPoller({
        enabled: true,
        notificationText: text,
        poll,
        resolveContext: async () => context,
        locks: null,
      })
    )
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(1)

    // Drop WS -> poll mode: poller wakes immediately instead of waiting 5 min.
    await act(async () => {
      useAccountSyncStore.getState().setEngineStatus({
        kind: "running",
        live: "poll",
        pending: 0,
        parked: { schema: 0, key: 0 },
        lastSyncedAt: 1,
        tooLarge: [],
        error: null,
        classes: { content: true, settings: true },
      })
    })
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    await flush()
    expect(poll).toHaveBeenCalledTimes(2)
  })
})
