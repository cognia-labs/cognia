/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { PetCardChannelLike } from "@/lib/pet/card/bridge"
import { startMainCardBridge, type PetCardAnswer } from "@/lib/pet/card/bridge"
import type { PetCardRequest, PetCardSnapshot } from "@/lib/pet/card/protocol"

import { usePetCardSession, type PetCardFrameSource } from "./use-pet-card-session"

function channelPair(): [PetCardChannelLike, PetCardChannelLike] {
  const make = (): PetCardChannelLike => ({
    onmessage: null,
    postMessage(message: unknown) {
      const peer = this === a ? b : a
      const copy = structuredClone(message)
      queueMicrotask(() => peer.onmessage?.({ data: copy }))
    },
    close() {},
  })
  const a = make()
  const b = make()
  return [a, b]
}

function frameSource() {
  const listeners = new Set<(frame: unknown) => void>()
  const source: PetCardFrameSource = {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { source, emit: (frame: unknown) => listeners.forEach((listener) => listener(frame)) }
}

const snapshot = (overrides: Partial<PetCardSnapshot> = {}): PetCardSnapshot => ({
  offerShortcut: false,
  call: "ready" as const,
  activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
  dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
  pet: { id: "pet", name: "Pebble", avatarColor: "red" } as PetCardSnapshot["pet"],
  conversationId: "c1",
  dndUntil: null,
  state: {
    conversationId: "c1",
    status: "running",
    errorMessage: null,
    queued: [],
    unread: { count: 0, readThrough: 0 },
    revision: 1,
  },
  approvals: [],
  liveTail: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
  ...overrides,
})

const assistantFrame = (id: string, text: string, sessionId = "c1") => ({
  type: "event",
  sessionId,
  event: {
    type: "assistant",
    message: { id, role: "assistant", content: [{ type: "text", text }] },
  },
})

describe("usePetCardSession", () => {
  it("takes a snapshot, replays the frames buffered meanwhile and renews its presence", async () => {
    const [main, card] = channelPair()
    const frames = frameSource()
    const seen: PetCardRequest[] = []
    let answerSnapshot: ((answer: PetCardAnswer) => void) | null = null
    startMainCardBridge({
      channel: main,
      handle: (request) => {
        seen.push(request)
        if (request.kind === "snapshot") {
          // The first snapshot is held so frames arrive while it is in flight;
          // later ones (the main side's start-up `ready` asks again) answer now.
          if (answerSnapshot) return Promise.resolve({ ok: true, value: snapshot() })
          return new Promise((resolve) => {
            answerSnapshot = resolve
          })
        }
        return Promise.resolve({ ok: true, value: { held: true } })
      },
    })
    // Let the main side's start-up `ready` pass before the card connects, so
    // the card takes exactly one snapshot here.
    await Promise.resolve()
    const { result, unmount } = renderHook(() =>
      usePetCardSession({ channel: card, frames: frames.source })
    )
    expect(result.current.phase).toBe("connecting")
    await waitFor(() => expect(answerSnapshot).not.toBeNull())
    // A frame of the pet conversation and one of another arrive before the snapshot.
    act(() => {
      frames.emit(assistantFrame("m1", "Hello"))
      frames.emit(assistantFrame("x1", "elsewhere", "other"))
    })
    await act(async () => answerSnapshot!({ ok: true, value: snapshot({ offerShortcut: true }) }))
    await waitFor(() => expect(result.current.phase).toBe("ready"))
    expect(result.current.snapshot?.offerShortcut).toBe(true)
    expect(result.current.snapshot?.conversationId).toBe("c1")
    expect(result.current.tail.map((message) => message.id)).toEqual(["u1", "m1"])
    await waitFor(() => expect(seen.some((request) => request.kind === "presence")).toBe(true))

    // Later frames of the conversation are reduced as they come.
    act(() => frames.emit(assistantFrame("m2", "More")))
    await waitFor(() => expect(result.current.tail.map((message) => message.id)).toContain("m2"))

    unmount()
    await waitFor(() =>
      expect(seen.some((request) => request.kind === "presence" && request.leaving)).toBe(true)
    )
  })

  it("follows state and approval events, and tells the transcript source of revisions", async () => {
    const [main, card] = channelPair()
    // The main window's snapshot is what its runtime holds at the time.
    let current = snapshot()
    const server = startMainCardBridge({
      channel: main,
      handle: async (request) =>
        request.kind === "snapshot"
          ? { ok: true, value: current }
          : { ok: true, value: { held: true } },
    })
    const { result } = renderHook(() =>
      usePetCardSession({ channel: card, frames: frameSource().source })
    )
    await waitFor(() => expect(result.current.phase).toBe("ready"))
    const revisions: number[] = []
    const callUpdates: unknown[] = []
    const stopCall = result.current.subscribeCall((id, update) => callUpdates.push([id, update]))
    result.current.source.subscribeRevision!("c1", (revision) => revisions.push(revision))
    const state = { ...snapshot().state!, status: "awaiting-approval" as const, revision: 4 }
    const approvals = [
      { requestId: "a1", sessionId: "c1", toolUseID: "t", toolName: "Bash", input: {} },
    ]
    const activity: PetCardSnapshot["activity"] = {
      rows: [
        { id: "run:1", section: "unread", kind: "run", title: "Report", state: "finished", at: 1 },
      ],
      counts: { "needs-you": 0, unread: 1, working: 0 },
    }
    current = { ...current, state, approvals, activity }
    act(() => {
      server.emit({ event: "state", state })
      server.emit({ event: "approvals", conversationId: "c1", approvals })
      server.emit({ event: "activity", activity })
      server.emit({ event: "call", callId: "k", update: { kind: "prompt", toolCallId: "t" } })
      server.emit({
        event: "state",
        state: { ...snapshot().state!, conversationId: "other", revision: 9 },
      })
    })
    await waitFor(() => expect(result.current.state?.status).toBe("awaiting-approval"))
    expect(result.current.approvals.map((entry) => entry.requestId)).toEqual(["a1"])
    expect(result.current.activity).toEqual(activity)
    expect(callUpdates).toEqual([["k", { kind: "prompt", toolCallId: "t" }]])
    stopCall()
    expect(revisions).toEqual([4])
  })

  it("takes a fresh snapshot when the pet conversation changes", async () => {
    const [main, card] = channelPair()
    let current = snapshot()
    const server = startMainCardBridge({
      channel: main,
      handle: async (request) =>
        request.kind === "snapshot"
          ? { ok: true, value: current }
          : { ok: true, value: { held: true } },
    })
    const { result } = renderHook(() =>
      usePetCardSession({ channel: card, frames: frameSource().source })
    )
    await waitFor(() => expect(result.current.snapshot?.conversationId).toBe("c1"))
    current = snapshot({ conversationId: "c2", state: null })
    act(() => server.emit({ event: "conversation-changed", conversationId: "c2" }))
    await waitFor(() => expect(result.current.snapshot?.conversationId).toBe("c2"))
  })

  it("retries a snapshot nobody answers, then is unreachable until retried", async () => {
    const [, card] = channelPair()
    const { result } = renderHook(() =>
      usePetCardSession({
        channel: card,
        frames: frameSource().source,
        timeoutMs: 5,
        retryDelaysMs: [5, 5],
      })
    )
    await waitFor(() => expect(result.current.phase).toBe("unreachable"), { timeout: 2000 })
    expect(result.current.attempt).toBe(3)
    act(() => result.current.retry())
    expect(result.current.phase).toBe("connecting")
  })

  it("releases a finished turn's tail, never a running one", async () => {
    const [main, card] = channelPair()
    const frames = frameSource()
    startMainCardBridge({
      channel: main,
      handle: async (request) =>
        request.kind === "snapshot" ? { ok: true, value: snapshot() } : { ok: true, value: {} },
    })
    const { result } = renderHook(() => usePetCardSession({ channel: card, frames: frames.source }))
    await waitFor(() => expect(result.current.phase).toBe("ready"))
    act(() => result.current.reconcileTail())
    expect(result.current.tail).toHaveLength(1)
    act(() =>
      frames.emit({ type: "event", sessionId: "c1", event: { type: "result", subtype: "success" } })
    )
    act(() => result.current.reconcileTail())
    expect(result.current.tail).toEqual([])
  })

  it("tells the staged files when one moved on and when the main window restarted", async () => {
    const [main, card] = channelPair()
    const bridge = startMainCardBridge({
      channel: main,
      handle: async (request) =>
        request.kind === "snapshot"
          ? { ok: true, value: snapshot() }
          : { ok: true, value: { held: true } },
    })
    const { result, unmount } = renderHook(() =>
      usePetCardSession({ channel: card, frames: frameSource().source })
    )
    await waitFor(() => expect(result.current.phase).toBe("ready"))
    const listener = jest.fn()
    const stop = result.current.subscribeAttachments(listener)
    const heard = jest.fn()
    result.current.subscribeDictation(heard)
    await act(async () => {
      bridge.emit({ event: "attachment", uploadId: "u1", state: { status: "ready" } })
      bridge.emit({ event: "ready" })
      bridge.emit({
        event: "dictation",
        dictationId: "d1",
        update: { kind: "interim", text: "hel" },
      })
    })
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
    expect(listener.mock.calls[0]![0]).toMatchObject({ event: "attachment", uploadId: "u1" })
    expect(listener.mock.calls[1]![0]).toMatchObject({ event: "ready" })
    expect(heard).toHaveBeenCalledWith("d1", { kind: "interim", text: "hel" })
    stop()
    await act(async () => bridge.emit({ event: "ready" }))
    expect(listener).toHaveBeenCalledTimes(2)
    unmount()
  })
})
