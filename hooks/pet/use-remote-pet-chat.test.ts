/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import type { PetRemoteClient } from "@/lib/pet/remote/client"
import type { PetChatListResult, PetChatSendResult } from "@/lib/pet/remote/types"
import { useRemotePetChat, type UseRemotePetChatDeps } from "./use-remote-pet-chat"

const listChat = jest.fn<Promise<PetChatListResult>, [unknown?]>()
const sendChat = jest.fn<Promise<PetChatSendResult>, [string, string, unknown?]>()
const clearChat = jest.fn()
const client = { listChat, sendChat, clearChat } as unknown as PetRemoteClient
const deps: UseRemotePetChatDeps = {
  getClient: () => client,
  now: () => 100_000,
  pendingPollsMs: [1_000, 2_000],
}

const turn = (id: string, userText: string, at = 100_500) => ({
  id,
  at,
  userText,
  reply: `re: ${userText}`,
})

beforeEach(() => {
  listChat.mockReset().mockResolvedValue({ items: [] })
  sendChat.mockReset()
  clearChat.mockReset()
})

function setup(enabled = true) {
  return renderHook(() => useRemotePetChat({ enabled, locale: "zh-CN" }, deps))
}

describe("useRemotePetChat", () => {
  it("loads the desktop's transcript on request, newest page", async () => {
    listChat.mockResolvedValue({ items: [turn("a", "hi")] })
    const { result } = setup()
    expect(result.current.turns).toBeUndefined()
    await act(async () => {
      expect(await result.current.refresh()).toEqual({ ok: true })
    })
    expect(listChat).toHaveBeenCalledWith({ pageSize: 50 })
    expect(result.current.turns).toEqual([turn("a", "hi")])
  })

  it("reports an unreachable desktop instead of throwing", async () => {
    listChat.mockRejectedValue(new Error("offline"))
    const { result } = setup()
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.refresh()
    })
    expect(outcome).toMatchObject({ ok: false, reason: "unreachable" })
    expect(result.current.turns).toBeUndefined()
  })

  it("shows a reply at once and sends the phone's locale", async () => {
    sendChat.mockResolvedValue({ ok: true, status: "replied", reply: "re: hi" })
    listChat.mockResolvedValue({ items: [turn("real", "hi")] })
    const { result } = setup()
    await act(async () => {
      await result.current.send("  hi  ")
    })
    expect(sendChat).toHaveBeenCalledWith(
      "hi",
      "zh-CN",
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    )
    expect(result.current.pending).toBeNull()
    expect(result.current.inFlight).toBe(false)
    // The desktop's own row replaces the optimistic one.
    expect(result.current.turns).toEqual([turn("real", "hi")])
  })

  it("keeps a degraded turn on screen under its reason", async () => {
    sendChat.mockResolvedValue({ ok: true, status: "degraded", reason: "rateLimited" })
    const { result } = setup()
    await act(async () => {
      await result.current.send("hi")
    })
    expect(result.current.pending).toBe("hi")
    expect(result.current.degradeReason).toBe("rateLimited")
  })

  it("turns a refusal into an outcome and drops the pending text", async () => {
    sendChat.mockResolvedValue({ ok: false, refusal: { code: "host-starting" } })
    const { result } = setup()
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.send("hi")
    })
    expect(outcome).toEqual({
      ok: false,
      reason: "refused",
      message: { key: "outcomes.remote.hostStarting" },
    })
    expect(result.current.pending).toBeNull()
  })

  it("waits for a pending reply by polling the exact idempotencyKey until settled", async () => {
    jest.useFakeTimers()
    try {
      sendChat
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "replied", reply: "re: slow one" })
      const { result } = setup()
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.send("slow one")
      })
      expect(outcome).toEqual({ ok: true, pending: true })
      expect(result.current.awaitingReply).toBe(true)
      expect(result.current.pending).toBe("slow one")

      // First poll: still pending on the host.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(sendChat).toHaveBeenCalledTimes(2)
      expect(result.current.awaitingReply).toBe(true)

      // Second poll: host settles our exact intent key and transcript refresh picks up the row.
      listChat.mockResolvedValue({ items: [turn("t1", "slow one")] })
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.pending).toBeNull()
      expect(result.current.turns).toEqual([turn("t1", "slow one")])
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not send twice while a turn is in flight", async () => {
    let finish!: (r: PetChatSendResult) => void
    sendChat.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { result } = setup()
    let first!: Promise<unknown>
    act(() => {
      first = result.current.send("one")
    })
    await act(async () => {
      await result.current.send("two")
    })
    expect(sendChat).toHaveBeenCalledTimes(1)
    await act(async () => {
      finish({ ok: true, status: "degraded", reason: "error" })
      await first
    })
  })

  it("clears the desktop's conversation", async () => {
    listChat.mockResolvedValue({ items: [turn("a", "hi")] })
    clearChat.mockResolvedValue({ ok: true })
    const { result } = setup()
    await act(async () => {
      await result.current.refresh()
    })
    await act(async () => {
      expect(await result.current.clear()).toEqual({ ok: true })
    })
    expect(result.current.turns).toEqual([])

    clearChat.mockRejectedValue(new Error("offline"))
    await act(async () => {
      expect(await result.current.clear()).toMatchObject({ ok: false, reason: "unreachable" })
    })
  })

  it("reads nothing while disabled", async () => {
    const { result } = setup(false)
    await act(async () => {
      await result.current.refresh()
    })
    expect(listChat).not.toHaveBeenCalled()
  })

  it("keeps a successful remote reply visible across refresh when desktop memory is off (F1)", async () => {
    sendChat.mockResolvedValue({ ok: true, status: "replied", reply: "ephemeral remote reply" })
    listChat.mockResolvedValue({ items: [] })
    const { result } = setup()

    await act(async () => {
      await result.current.send("hello")
    })
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.turns).toEqual([
      expect.objectContaining({ userText: "hello", reply: "ephemeral remote reply" }),
    ])
  })

  it("does not falsely settle a repeated pending message on an older row and settles via idempotencyKey (F5)", async () => {
    jest.useFakeTimers()
    try {
      const older = turn("old-1", "hi", 95_000)
      listChat.mockResolvedValue({ items: [older] })
      sendChat
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "replied", reply: "fresh reply" })

      const { result } = setup()
      await act(async () => {
        await result.current.refresh()
      })
      await act(async () => {
        await result.current.send("hi")
      })
      expect(result.current.awaitingReply).toBe(true)

      // Poll 1: still pending, listChat still returns only older identical text → must NOT settle.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(result.current.awaitingReply).toBe(true)
      expect(result.current.pending).toBe("hi")

      // Poll 2: host settles with the same idempotencyKey (even if memory is off / clocks skewed).
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.pending).toBeNull()
      expect(result.current.turns).toEqual([
        older,
        expect.objectContaining({ userText: "hi", reply: "fresh reply" }),
      ])
      expect(sendChat.mock.calls[0][2]).toEqual(sendChat.mock.calls[2][2])
    } finally {
      jest.useRealTimers()
    }
  })

  it("surfaces a late degrade on pending poll instead of polling forever (F5)", async () => {
    jest.useFakeTimers()
    try {
      sendChat
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "degraded", reason: "error" })
      const { result } = setup()
      await act(async () => {
        await result.current.send("slow fail")
      })
      expect(result.current.awaitingReply).toBe(true)

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.degradeReason).toBe("error")
      expect(result.current.pending).toBe("slow fail")
    } finally {
      jest.useRealTimers()
    }
  })

  it("prevents a delayed Host A transcript fetch from overwriting Host B (F22)", async () => {
    let resolveHostA!: (page: PetChatListResult) => void
    const clientA = {
      listChat: jest.fn(() => new Promise<PetChatListResult>((r) => (resolveHostA = r))),
      sendChat: jest.fn(),
      clearChat: jest.fn(),
    } as unknown as PetRemoteClient
    const clientB = {
      listChat: jest.fn().mockResolvedValue({ items: [turn("b1", "from B")] }),
      sendChat: jest.fn(),
      clearChat: jest.fn(),
    } as unknown as PetRemoteClient

    let activeClient = clientA
    const { result, rerender } = renderHook(
      ({ hostId }: { hostId: string }) =>
        useRemotePetChat(
          { enabled: true, locale: "en", hostId },
          { getClient: () => activeClient, now: () => 100_000 }
        ),
      { initialProps: { hostId: "host-a" } }
    )

    let refreshA!: Promise<unknown>
    act(() => {
      refreshA = result.current.refresh()
    })

    // Switch to Host B and load its transcript.
    activeClient = clientB
    rerender({ hostId: "host-b" })
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.turns).toEqual([turn("b1", "from B")])

    // Delayed response from Host A arrives — must be ignored.
    await act(async () => {
      resolveHostA({ items: [turn("a1", "stale from A")] })
      await refreshA
    })
    expect(result.current.turns).toEqual([turn("b1", "from B")])
  })

  it("does not let another device's new same-text turn settle our pending request or cancel polling (F45)", async () => {
    jest.useFakeTimers()
    try {
      const otherDeviceTurn = {
        id: "other-device-1",
        at: 100_100,
        userText: "hello",
        reply: "reply to B",
      }
      listChat.mockResolvedValue({ items: [] })
      sendChat
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "replied", reply: "reply to A" })

      const { result } = setup()
      await act(async () => {
        await result.current.send("hello")
      })
      expect(result.current.awaitingReply).toBe(true)

      // Another device sends "hello" and its turn lands in the persisted transcript.
      listChat.mockResolvedValue({ items: [otherDeviceTurn] })
      await act(async () => {
        await result.current.refresh()
      })
      // Must STILL be awaiting our own exact request; polling must NOT be cancelled.
      expect(result.current.awaitingReply).toBe(true)
      expect(result.current.pending).toBe("hello")

      // Next scheduled poll receives OUR exact key's reply.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.pending).toBeNull()
      expect(result.current.turns).toEqual([
        otherDeviceTurn,
        expect.objectContaining({ userText: "hello", reply: "reply to A" }),
      ])
    } finally {
      jest.useRealTimers()
    }
  })

  it("resumes the exact pending idempotencyKey on refresh after scheduled polls end with memory off, and expires past TTL (F46)", async () => {
    jest.useFakeTimers()
    try {
      let currentNow = 100_000
      listChat.mockResolvedValue({ items: [] })
      sendChat
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "pending" })
        .mockResolvedValueOnce({ ok: true, status: "replied", reply: "late memory-off reply" })

      const { result } = renderHook(() =>
        useRemotePetChat(
          { enabled: true, locale: "en" },
          { ...deps, now: () => currentNow, newKey: () => "slow-mem-off-key" }
        )
      )

      await act(async () => {
        await result.current.send("ping")
      })
      // Exhaust all scheduled polls (1s and 2s) while still pending.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_000)
      })
      expect(result.current.awaitingReply).toBe(true)

      // Reply settles after polling stopped; a manual refresh re-queries the exact key.
      await act(async () => {
        await result.current.refresh()
      })
      expect(sendChat).toHaveBeenLastCalledWith("ping", "en", {
        idempotencyKey: "slow-mem-off-key",
      })
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.pending).toBeNull()
      expect(result.current.turns).toEqual([
        expect.objectContaining({ userText: "ping", reply: "late memory-off reply" }),
      ])

      // If a pending request never settles past host TTL (10 min), refresh transitions to terminal
      // error WITHOUT re-sending the key: the host has forgotten it, so a re-send would start a
      // second model turn for the same text.
      sendChat.mockResolvedValue({ ok: true, status: "pending" })
      await act(async () => {
        await result.current.send("forever")
      })
      const sendsBeforeExpiry = sendChat.mock.calls.length
      currentNow += 10 * 60 * 1000
      await act(async () => {
        await result.current.refresh()
      })
      expect(sendChat).toHaveBeenCalledTimes(sendsBeforeExpiry)
      expect(result.current.awaitingReply).toBe(false)
      expect(result.current.degradeReason).toBe("error")
    } finally {
      jest.useRealTimers()
    }
  })
})
