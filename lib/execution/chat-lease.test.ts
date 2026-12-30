import {
  acquireChatLease,
  cancelQueuedChatTurn,
  chatTurnHostPhase,
  hasChatLease,
  holdChatLeaseUntilStopped,
  isChatTurnQueued,
  isQueuedChatTurnCancellation,
  noteChatTurnOnHost,
  releaseChatLease,
  switchChatLeaseProvider,
  __resetChatLeasesForTesting,
} from "./chat-lease"
import {
  ExecutionAbortError,
  ExecutionBroker,
  __resetExecutionBrokerForTesting,
  getExecutionBroker,
} from "./broker"
import { useChatStore } from "@/stores/chat"
import { interruptSession } from "@/lib/ai/agent/execution/sidecar-client"

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  interruptSession: jest.fn().mockResolvedValue(undefined),
}))

const interruptMock = interruptSession as jest.MockedFunction<typeof interruptSession>

const setStatus = (id: string, status: "idle" | "streaming" | "awaiting_approval" | "error") => {
  useChatStore.getState().setSessionStatus(id, status)
}

beforeEach(() => {
  __resetChatLeasesForTesting()
  __resetExecutionBrokerForTesting(new ExecutionBroker({ limits: { "ai-turn": 3 } }))
  useChatStore.getState().clear()
  interruptMock.mockClear()
})

afterEach(() => {
  __resetChatLeasesForTesting()
  __resetExecutionBrokerForTesting()
})

describe("chat-lease — a turn for a paired Host", () => {
  it("follows the Host from no answer to running, and never back", async () => {
    expect(chatTurnHostPhase("s")).toBeUndefined()
    await acquireChatLease({ sessionId: "s", label: "chat" })
    expect(chatTurnHostPhase("s")).toBe("none")
    noteChatTurnOnHost("s", "accepted")
    expect(chatTurnHostPhase("s")).toBe("accepted")
    noteChatTurnOnHost("s", "running")
    // The Host can start the turn before its answer arrives.
    noteChatTurnOnHost("s", "accepted")
    expect(chatTurnHostPhase("s")).toBe("running")
  })

  it("keeps the phase through a provider switch, not into the next turn", async () => {
    await acquireChatLease({ sessionId: "s", label: "chat", providerId: "a" })
    noteChatTurnOnHost("s", "running")
    await switchChatLeaseProvider("s", "b", undefined)
    expect(chatTurnHostPhase("s")).toBe("running")

    releaseChatLease("s")
    await acquireChatLease({ sessionId: "s", label: "chat" })
    expect(chatTurnHostPhase("s")).toBe("none")
  })
})

describe("chat-lease — hasChatLease", () => {
  it("is true from admission until the session settles, false otherwise", async () => {
    expect(hasChatLease("s")).toBe(false)
    await acquireChatLease({ sessionId: "s", label: "chat" })
    expect(hasChatLease("s")).toBe(true)
    setStatus("s", "streaming")
    expect(hasChatLease("s")).toBe(true)
    setStatus("s", "idle")
    expect(hasChatLease("s")).toBe(false)
  })

  it("is false after an explicit release", async () => {
    await acquireChatLease({ sessionId: "s", label: "chat" })
    releaseChatLease("s")
    expect(hasChatLease("s")).toBe(false)
  })
})

describe("chat-lease — a turn that has to wait", () => {
  it("says what it is waiting for BEFORE the wait, then runs when the tree frees", async () => {
    const broker = getExecutionBroker()
    const plan = await broker.acquire({
      kind: "workflow-step",
      label: "Ship the refactor",
      slotKey: "dir:/repo",
    })
    const onQueued = jest.fn()
    let admitted = false
    const pending = acquireChatLease({
      sessionId: "s",
      label: "chat",
      slotKey: "dir:/repo",
      onQueued,
    }).then(() => {
      admitted = true
    })
    // Synchronous: the message can be shown as queued before anything awaits.
    expect(onQueued).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "slot",
        holder: expect.objectContaining({ kind: "workflow-step", label: "Ship the refactor" }),
      })
    )
    expect(isChatTurnQueued("s")).toBe(true)
    await Promise.resolve()
    expect(admitted).toBe(false)
    plan.release("ok")
    await pending
    expect(admitted).toBe(true)
    expect(isChatTurnQueued("s")).toBe(false)
  })

  it("never reports a turn that is admitted straight away as queued", async () => {
    const onQueued = jest.fn()
    await acquireChatLease({ sessionId: "s", label: "chat", slotKey: "dir:/repo", onQueued })
    expect(onQueued).not.toHaveBeenCalled()
    expect(isChatTurnQueued("s")).toBe(false)
  })

  it("lets the user withdraw a queued turn, rejecting as a cancellation", async () => {
    const broker = getExecutionBroker()
    await broker.acquire({ kind: "workflow-step", label: "plan", slotKey: "dir:/repo" })
    const pending = acquireChatLease({ sessionId: "s", label: "chat", slotKey: "dir:/repo" })
    expect(cancelQueuedChatTurn("s")).toBe(true)
    const error = await pending.catch((reason: unknown) => reason)
    expect(isQueuedChatTurnCancellation(error)).toBe(true)
    expect(isChatTurnQueued("s")).toBe(false)
    // Nothing is left waiting on the tree.
    expect(broker.slotQueueLength("dir:/repo")).toBe(0)
    expect(cancelQueuedChatTurn("s")).toBe(false)
  })
})

describe("chat-lease — a stopped turn that is still winding down", () => {
  const TREE = "dir:/repo"
  /** A turn in `TREE`, and another conversation waiting for that directory. */
  async function stoppedWithAWaiter() {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "stopped", slotKey: TREE })
    setStatus("s", "streaming")
    let admitted = false
    const other = broker
      .acquire({ kind: "chat", label: "other", sessionId: "other", slotKey: TREE })
      .then((lease) => {
        admitted = true
        return lease
      })
    let ended!: () => void
    const stopped = new Promise<void>((resolve) => (ended = resolve))
    return { broker, other, ended, stopped, isAdmitted: () => admitted }
  }
  const settle = async () => {
    for (let round = 0; round < 4; round += 1) await Promise.resolve()
  }

  it("keeps the directory until the turn has really ended", async () => {
    const h = await stoppedWithAWaiter()
    holdChatLeaseUntilStopped("s", h.stopped, 5_000)
    setStatus("s", "idle")
    await settle()
    expect(h.isAdmitted()).toBe(false)
    h.ended()
    await h.other
    expect(hasChatLease("s")).toBe(false)
  })

  it("gives the directory up after the deadline when no end is ever reported", async () => {
    jest.useFakeTimers()
    try {
      const h = await stoppedWithAWaiter()
      holdChatLeaseUntilStopped("s", h.stopped, 5_000)
      setStatus("s", "idle")
      jest.advanceTimersByTime(4_999)
      await settle()
      expect(h.isAdmitted()).toBe(false)
      jest.advanceTimersByTime(1)
      await h.other
      expect(hasChatLease("s")).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it("treats a failed interrupt as the end of the wait", async () => {
    const h = await stoppedWithAWaiter()
    holdChatLeaseUntilStopped("s", Promise.reject(new Error("sidecar gone")), 5_000)
    setStatus("s", "idle")
    await h.other
    expect(hasChatLease("s")).toBe(false)
  })

  it("leaves a turn that never went idle to its own settle", async () => {
    await acquireChatLease({ sessionId: "s", label: "x", slotKey: TREE })
    setStatus("s", "streaming")
    holdChatLeaseUntilStopped("s", Promise.resolve(), 5_000)
    await settle()
    expect(hasChatLease("s")).toBe(true)
    setStatus("s", "idle")
    expect(hasChatLease("s")).toBe(false)
  })

  it("queues the conversation's own next turn behind the stopped one", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "stopped", slotKey: TREE })
    setStatus("s", "streaming")
    let ended!: () => void
    holdChatLeaseUntilStopped("s", new Promise<void>((resolve) => (ended = resolve)), 5_000)
    setStatus("s", "idle")
    const onQueued = jest.fn()
    let admitted = false
    const next = acquireChatLease({ sessionId: "s", label: "next", slotKey: TREE, onQueued }).then(
      () => (admitted = true)
    )
    expect(onQueued).toHaveBeenCalledTimes(1)
    expect(onQueued).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "slot",
        slotKey: TREE,
        holder: expect.objectContaining({ label: "stopped" }),
      })
    )
    expect(isChatTurnQueued("s")).toBe(true)
    await settle()
    expect(admitted).toBe(false)
    ended()
    await next
    expect(isChatTurnQueued("s")).toBe(false)
    // A lease of its own: the stopped turn's end did not take it away.
    expect(broker.list()).toEqual([
      expect.objectContaining({ label: "next", sessionId: "s", state: "running" }),
    ])
    expect(broker.permitsInUse()).toBe(1)
    let otherAdmitted = false
    void broker
      .acquire({ kind: "chat", label: "other", sessionId: "other", slotKey: TREE })
      .then(() => (otherAdmitted = true))
    await settle()
    expect(otherAdmitted).toBe(false)
  })

  it("lets the user take that next message back while it waits", async () => {
    await acquireChatLease({ sessionId: "s", label: "stopped", slotKey: TREE })
    setStatus("s", "streaming")
    let ended!: () => void
    holdChatLeaseUntilStopped("s", new Promise<void>((resolve) => (ended = resolve)), 5_000)
    setStatus("s", "idle")
    const next = acquireChatLease({ sessionId: "s", label: "next", slotKey: TREE })
    expect(cancelQueuedChatTurn("s")).toBe(true)
    const error = await next.catch((reason: unknown) => reason)
    expect(isQueuedChatTurnCancellation(error)).toBe(true)
    expect(isChatTurnQueued("s")).toBe(false)
    ended()
    await settle()
    expect(getExecutionBroker().list()).toEqual([])
  })

  it("holds nothing for a turn that has no directory", async () => {
    await acquireChatLease({ sessionId: "s", label: "x" })
    setStatus("s", "streaming")
    holdChatLeaseUntilStopped("s", new Promise(() => {}), 5_000)
    setStatus("s", "idle")
    expect(hasChatLease("s")).toBe(false)
    expect(() => holdChatLeaseUntilStopped("never-held", Promise.resolve(), 1)).not.toThrow()
  })
})

describe("chat-lease", () => {
  it("acquires a broker leg and releases it when the turn settles", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", projectId: "p1", label: "My chat" })
    expect(broker.countRunning()).toBe(1)
    const leg = broker.list()[0]
    expect(leg).toMatchObject({ kind: "chat", label: "My chat", projectId: "p1", sessionId: "s" })

    // Observe the active state, then settle → released.
    setStatus("s", "streaming")
    setStatus("s", "idle")
    expect(broker.countRunning()).toBe(0)
  })

  it("releases as error when the turn ends in error", async () => {
    const broker = getExecutionBroker()
    const outcomes: string[] = []
    broker.onEvent((e) => {
      if (e.type === "leg-completed") outcomes.push(e.outcome)
    })
    await acquireChatLease({ sessionId: "s", label: "x" })
    setStatus("s", "streaming")
    setStatus("s", "error")
    expect(outcomes).toEqual(["error"])
    expect(broker.countRunning()).toBe(0)
  })

  it("does not release before the turn has been observed active", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x" })
    // An idle status arriving before the `streaming` flip must NOT release.
    setStatus("s", "idle")
    expect(broker.countRunning()).toBe(1)
    // Once it streams then settles, it releases.
    setStatus("s", "streaming")
    setStatus("s", "idle")
    expect(broker.countRunning()).toBe(0)
  })

  it("is a no-op for a continuation (session already holds a lease)", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "first" })
    await acquireChatLease({ sessionId: "s", label: "second" })
    expect(broker.countRunning()).toBe(1)
    setStatus("s", "streaming")
    setStatus("s", "idle")
    expect(broker.countRunning()).toBe(0)
  })

  it("names the run its leg carries, and the next one when the turn goes on (O10)", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x", runId: "run:s:1" })
    expect(broker.list()[0]).toMatchObject({ runId: "run:s:1" })

    const seen: (string | undefined)[] = []
    const unsubscribe = broker.subscribe(() => seen.push(broker.getSnapshot()[0]?.runId))
    await acquireChatLease({ sessionId: "s", label: "x", runId: "run:s:2" })
    expect(seen).toEqual(["run:s:2"])
    expect(broker.list()).toHaveLength(1)
    // A leg that is asked for again without a run keeps the one it has.
    await acquireChatLease({ sessionId: "s", label: "x" })
    expect(broker.list()[0]).toMatchObject({ runId: "run:s:2" })
    unsubscribe()
  })

  it("keeps the run's name when the turn moves to another provider (O10)", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x", providerId: "a", runId: "run:s:1" })
    await acquireChatLease({ sessionId: "s", label: "x", runId: "run:s:2" })
    await switchChatLeaseProvider("s", "b", undefined)
    expect(broker.list()).toEqual([expect.objectContaining({ providerId: "b", runId: "run:s:2" })])
  })

  it("bridges a broker-side cancel to interruptSession", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x" })
    expect(broker.cancelBySession("s")).toBe(1)
    expect(interruptMock).toHaveBeenCalledWith("s")
  })

  it("acquires with kind 'team' and routes broker cancels through onCancel", async () => {
    const broker = getExecutionBroker()
    const onCancel = jest.fn()
    await acquireChatLease({ sessionId: "team-1", label: "Team", kind: "team", onCancel })
    expect(broker.list()[0]).toMatchObject({ kind: "team", sessionId: "team-1" })

    expect(broker.cancelBySession("team-1")).toBe(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
    // The default interrupt bridge is replaced, not stacked.
    expect(interruptMock).not.toHaveBeenCalled()
  })

  it("releaseChatLease releases immediately and is idempotent", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x" })
    releaseChatLease("s", "cancelled")
    expect(broker.countRunning()).toBe(0)
    // Second call is a no-op.
    expect(() => releaseChatLease("s")).not.toThrow()
    expect(() => releaseChatLease("never-held")).not.toThrow()
  })

  it("moves a held turn onto the fallback provider lane", async () => {
    const broker = getExecutionBroker()
    const outcomes: string[] = []
    broker.onEvent((event) => {
      if (event.type === "leg-completed") outcomes.push(event.outcome)
    })
    await acquireChatLease({
      sessionId: "s",
      label: "x",
      providerId: "openai",
      providerLimit: 1,
    })
    expect(broker.providerPermitsInUse("openai")).toBe(1)

    await switchChatLeaseProvider("s", "anthropic", 2)

    expect(outcomes).toEqual(["error"])
    expect(broker.providerPermitsInUse("openai")).toBe(0)
    expect(broker.providerPermitsInUse("anthropic")).toBe(1)
    expect(broker.list()[0]).toMatchObject({
      providerId: "anthropic",
      providerLimit: 2,
      sessionId: "s",
    })
  })

  it("switches lanes without queueing behind a saturated pool", async () => {
    // The regression: releasing first hands the freed permit to whatever is
    // already queued, so the re-acquire for a turn that is mid-flight parks
    // behind it and the routing fallback never issues its retry.
    __resetExecutionBrokerForTesting(new ExecutionBroker({ limits: { "ai-turn": 1 } }))
    const broker = getExecutionBroker()
    await acquireChatLease({
      sessionId: "s",
      label: "x",
      providerId: "openai",
      providerLimit: 1,
    })
    // A background leg queued behind the only permit, ready to take it.
    let queuedAdmitted = false
    void broker.acquire({ kind: "chat", label: "queued", sessionId: "other" }).then(() => {
      queuedAdmitted = true
    })
    await Promise.resolve()
    expect(queuedAdmitted).toBe(false)

    await switchChatLeaseProvider("s", "anthropic", 1)

    expect(broker.providerPermitsInUse("anthropic")).toBe(1)
    expect(broker.list()).toContainEqual(
      expect.objectContaining({ sessionId: "s", providerId: "anthropic" })
    )
    // The turn never stopped running, so its permit was never free.
    await Promise.resolve()
    expect(queuedAdmitted).toBe(false)
    expect(broker.permitsInUse()).toBe(1)
    releaseChatLease("s")
    await Promise.resolve()
    expect(queuedAdmitted).toBe(true)
  })

  it("keeps the working tree to itself across a provider fallback", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({
      sessionId: "s",
      label: "x",
      slotKey: "/repo",
      providerId: "openai",
      providerLimit: 1,
    })
    let otherAdmitted = false
    void broker
      .acquire({ kind: "chat", label: "other", sessionId: "other", slotKey: "/repo" })
      .then(() => {
        otherAdmitted = true
      })

    await switchChatLeaseProvider("s", "anthropic", 1)
    await Promise.resolve()
    expect(otherAdmitted).toBe(false)
    expect(broker.countRunning()).toBe(1)

    releaseChatLease("s")
    await Promise.resolve()
    expect(otherAdmitted).toBe(true)
  })

  it("bridges a cancel to the interrupt after a provider fallback", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x", providerId: "openai", providerLimit: 1 })
    await switchChatLeaseProvider("s", "anthropic", 1)
    expect(interruptMock).not.toHaveBeenCalled()
    expect(broker.cancelBySession("s")).toBe(1)
    expect(interruptMock).toHaveBeenCalledWith("s")
  })

  it("does not move a turn that was cancelled onto another provider", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x", providerId: "openai", providerLimit: 1 })
    broker.cancelBySession("s")
    await expect(switchChatLeaseProvider("s", "anthropic", 1)).rejects.toThrow(ExecutionAbortError)
    expect(broker.providerPermitsInUse("openai")).toBe(1)
    expect(broker.providerPermitsInUse("anthropic")).toBe(0)
    releaseChatLease("s", "cancelled")
    expect(broker.countRunning()).toBe(0)
    expect(broker.permitsInUse()).toBe(0)
  })

  it("reset releases held leases and detaches the watcher", async () => {
    const broker = getExecutionBroker()
    await acquireChatLease({ sessionId: "s", label: "x" })
    expect(broker.countRunning()).toBe(1)
    __resetChatLeasesForTesting()
    expect(broker.countRunning()).toBe(0)
    // After reset, status changes must not throw (watcher detached).
    expect(() => setStatus("s", "streaming")).not.toThrow()
  })
})
