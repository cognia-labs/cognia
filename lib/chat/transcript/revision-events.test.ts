/** @jest-environment jsdom */

import { editedInMirror } from "@/lib/chat/engine-session"
import { isTauri } from "@/lib/platform/detect"
import {
  acknowledgeTranscriptRuntime,
  invalidateTranscriptRuntime,
  publishTranscriptRevision,
  TRANSCRIPT_REVISION_TURN_KEYS_MAX,
  transcriptTurnKeysOf,
  withTranscriptRuntimeLock,
  createTranscriptRuntimeFence,
} from "./revision-events"

const emit = jest.fn()
const subscribeLocal = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { subscribe: (...args: unknown[]) => subscribeLocal(...args) },
}))
const closeSession = jest.fn()
const sessionGet = jest.fn()
/** What the transactional engine-pointer writer stored, when it changed anything. */
const engineUpdate = jest.fn()
let databaseName = "runtime-lock-test"
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    name: databaseName,
    sessions: { get: sessionGet },
    transaction: async (_mode: unknown, _table: unknown, callback: () => Promise<void>) =>
      callback(),
  }),
}))

describe("withTranscriptRuntimeLock", () => {
  it("refuses a queued action when the database changes before lock admission", async () => {
    const action = jest.fn(async () => "sent")
    const request = jest.fn(async (_key: string, run: () => Promise<string>) => {
      databaseName = "different-account"
      return run()
    })
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } })
    try {
      await expect(withTranscriptRuntimeLock("s1", action)).rejects.toThrow(
        "Transcript database changed while waiting for runtime lock"
      )
      expect(action).not.toHaveBeenCalled()
    } finally {
      databaseName = "runtime-lock-test"
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined })
    }
  })

  it("does not let a send hydrate between runtime invalidation and mutation commit", async () => {
    let releaseMutation!: () => void
    let enteredMutation!: () => void
    const entered = new Promise<void>((resolve) => {
      enteredMutation = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      releaseMutation = resolve
    })
    let transcript = "old"
    const mutation = withTranscriptRuntimeLock("locked", async () => {
      enteredMutation()
      await barrier
      transcript = "surviving"
    })
    await entered
    const hydrate = jest.fn(async () => transcript)
    const send = withTranscriptRuntimeLock("locked", hydrate)
    await Promise.resolve()
    await Promise.resolve()
    expect(hydrate).not.toHaveBeenCalled()
    releaseMutation()
    await mutation
    await expect(send).resolves.toBe("surviving")
  })

  it("releases the lane after a rejected mutation", async () => {
    await expect(
      withTranscriptRuntimeLock("failed", async () => {
        throw new Error("refused")
      })
    ).rejects.toThrow("refused")
    await expect(withTranscriptRuntimeLock("failed", async () => "next")).resolves.toBe("next")
  })

  it("uses the same database-scoped Web Lock across renderer windows", async () => {
    const request = jest.fn(async (_key: string, action: () => Promise<string>) => action())
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } })
    try {
      await expect(withTranscriptRuntimeLock("s1", async () => "sent")).resolves.toBe("sent")
      expect(request).toHaveBeenCalledWith(
        "cognia:transcript-runtime:runtime-lock-test:s1",
        expect.any(Function)
      )
    } finally {
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined })
    }
  })
})
const standalone = jest.fn(() => false)
jest.mock("@/lib/db/sessions", () => ({
  getSession: (...args: unknown[]) => sessionGet(...args),
  updateEngineSession: async (
    id: string,
    next: (current: unknown, row: unknown) => unknown
  ): Promise<unknown> => {
    const row = (await sessionGet(id)) as { engineSession?: unknown } | undefined
    const value = next(row?.engineSession, row)
    if (value !== row?.engineSession) engineUpdate(id, value)
    return value
  },
}))
const pairedHost = jest.fn(() => false)
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: (...args: unknown[]) => closeSession(...args),
  turnsRunOnPairedHost: () => pairedHost(),
}))
jest.mock("@/lib/runtime/standalone-mode", () => ({ isStandaloneChatMode: () => standalone() }))
jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@tauri-apps/api/event", () => ({ emit: (...args: unknown[]) => emit(...args) }))

describe("invalidateTranscriptRuntime", () => {
  it.each(["before close", "after close"])("rejects a stale activation %s", async (stage) => {
    let active = true
    const assertActive = () => {
      if (!active) throw new Error("database scope changed")
    }
    closeSession.mockImplementationOnce(async () => {
      active = false
    })
    const task = invalidateTranscriptRuntime("stale", { assertActive })
    if (stage === "before close") active = false
    await expect(task).rejects.toThrow("database scope changed")
    expect(closeSession).toHaveBeenCalledTimes(stage === "before close" ? 0 : 1)
    expect(engineUpdate).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    closeSession.mockReset()
    engineUpdate.mockReset()
    standalone.mockReturnValue(false)
  })

  it("awaits the retained runtime close before allowing a mutation", async () => {
    let finish!: () => void
    closeSession.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    let finished = false
    const task = invalidateTranscriptRuntime("s1").then(() => {
      finished = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(finished).toBe(false)
    expect(engineUpdate).not.toHaveBeenCalled()
    finish()
    await task
    expect(closeSession).toHaveBeenCalledWith("s1")
    expect(engineUpdate).toHaveBeenCalledWith("s1", {
      invalidated: expect.any(String),
      generation: expect.any(String),
    })
  })

  it("marks a change to a device's copy as the device's own", async () => {
    closeSession.mockResolvedValue(undefined)
    await invalidateTranscriptRuntime("s1")
    expect(editedInMirror(engineUpdate.mock.lastCall![1])).toBe(false)
    pairedHost.mockReturnValueOnce(true)
    await invalidateTranscriptRuntime("s1")
    expect(editedInMirror(engineUpdate.mock.lastCall![1])).toBe(true)
  })

  it("forgets rewindable conversations on a destructive edit and keeps them for a rewind", async () => {
    closeSession.mockResolvedValue(undefined)
    sessionGet.mockResolvedValue({
      engineSession: { engine: "claude-agent-sdk", nativeId: "cc-1", rewindable: ["cc-1"] },
    })
    await invalidateTranscriptRuntime("s1")
    expect(engineUpdate).toHaveBeenLastCalledWith("s1", {
      engine: "claude-agent-sdk",
      nativeId: "cc-1",
      generation: expect.any(String),
      invalidated: expect.any(String),
    })
    await invalidateTranscriptRuntime("s1", { rewind: true })
    expect(engineUpdate).toHaveBeenLastCalledWith("s1", {
      engine: "claude-agent-sdk",
      nativeId: "cc-1",
      rewindable: ["cc-1"],
      generation: expect.any(String),
      invalidated: expect.any(String),
    })
  })

  it("fences pending writes before close can finish and accepts only the replacement generation", async () => {
    sessionGet.mockResolvedValue({})
    const cancelled = jest.fn()
    const fence = createTranscriptRuntimeFence(cancelled)
    const pending = await fence.capture("fenced", undefined)
    expect(pending.shouldPersist?.()).toBe(true)
    let finish!: () => void
    closeSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const invalidating = invalidateTranscriptRuntime("fenced")
    while (!finish) await Promise.resolve()
    expect(pending.shouldPersist?.()).toBe(false)
    expect(cancelled).toHaveBeenCalledWith("fenced")
    // The DB still holds the old generation while close is in flight.
    expect((await fence.capture("fenced", undefined)).shouldPersist?.()).toBe(false)
    finish()
    await invalidating
    const generation = engineUpdate.mock.calls.at(-1)![1].generation
    expect((await fence.capture("fenced", undefined)).shouldPersist?.()).toBe(false)
    expect((await fence.capture("fenced", generation)).shouldPersist?.()).toBe(true)
    fence.dispose()
  })

  it("propagates close failure instead of approving stale publication", async () => {
    closeSession.mockRejectedValue(new Error("host unavailable"))
    await expect(invalidateTranscriptRuntime("s1")).rejects.toThrow("host unavailable")
    expect(engineUpdate).not.toHaveBeenCalled()
  })

  it("does not call a nonexistent sidecar in standalone mode", async () => {
    standalone.mockReturnValue(true)
    await invalidateTranscriptRuntime("s1")
    expect(closeSession).not.toHaveBeenCalled()
  })
})

describe("acknowledgeTranscriptRuntime", () => {
  beforeEach(() => {
    sessionGet.mockReset()
    engineUpdate.mockReset()
  })
  it("clears only the exact generation restored by the initialized runtime", async () => {
    sessionGet.mockResolvedValue({
      engineSession: {
        engine: "ai-sdk",
        nativeId: "native-kept",
        generation: "g1",
        invalidated: "g1",
      },
    })
    await acknowledgeTranscriptRuntime("s1", "g1")
    expect(engineUpdate).toHaveBeenCalledWith("s1", {
      engine: "ai-sdk",
      nativeId: "native-kept",
      generation: "g1",
    })
  })
  it("preserves a newer invalidation when an old runtime initialization arrives", async () => {
    sessionGet.mockResolvedValue({ engineSession: { invalidated: "g2" } })
    await acknowledgeTranscriptRuntime("s1", "g1")
    expect(engineUpdate).not.toHaveBeenCalled()
  })
})

describe("publishTranscriptRevision", () => {
  it("invalidates the desktop window from the local transport and releases its listener", async () => {
    jest.mocked(isTauri).mockReturnValueOnce(true)
    const release = jest.fn()
    subscribeLocal.mockReturnValueOnce(release)
    sessionGet.mockResolvedValue({ engineSession: { generation: "before" } })
    const invalidated = jest.fn()
    const fence = createTranscriptRuntimeFence(invalidated)
    try {
      const old = await fence.capture("desktop-window", "before")
      expect(subscribeLocal).toHaveBeenCalledWith("transcript://revision", expect.any(Function))
      sessionGet.mockResolvedValue({ engineSession: { generation: "after" } })
      subscribeLocal.mock.calls[0][1]({
        sessionId: "desktop-window",
        revision: 4,
        databaseName: "runtime-lock-test",
        runtimeGeneration: "after",
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(invalidated).toHaveBeenCalledWith("desktop-window")
      expect(old.shouldPersist?.()).toBe(false)
    } finally {
      fence.dispose()
    }
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("accepts a replacement frame before its cross-window notification arrives", async () => {
    sessionGet.mockResolvedValue({ engineSession: { generation: "before" } })
    const invalidated = jest.fn()
    const fence = createTranscriptRuntimeFence(invalidated)
    const old = await fence.capture("early-frame", "before")
    sessionGet.mockResolvedValue({ engineSession: { generation: "after" } })
    const current = await fence.capture("early-frame", "after")
    expect(current.shouldPersist?.()).toBe(true)
    expect(old.shouldPersist?.()).toBe(false)
    expect(invalidated).toHaveBeenCalledWith("early-frame")
    sessionGet.mockClear()
    expect((await fence.capture("early-frame", "before")).shouldPersist?.()).toBe(false)
    expect((await fence.capture("early-frame", "before")).shouldPersist?.()).toBe(false)
    expect(sessionGet).toHaveBeenCalledTimes(1)
    sessionGet.mockClear()
    expect((await fence.capture("early-frame", "after")).shouldPersist?.()).toBe(true)
    expect(sessionGet).not.toHaveBeenCalled()
    fence.dispose()
  })

  it("rejects another window's old generation and ignores duplicate notifications", async () => {
    sessionGet.mockResolvedValue({ engineSession: { generation: "before" } })
    const invalidated = jest.fn()
    const fence = createTranscriptRuntimeFence(invalidated)
    const old = await fence.capture("other-window", "before")
    sessionGet.mockResolvedValue({ engineSession: { generation: "after" } })
    const notify = () =>
      window.dispatchEvent(
        new CustomEvent("transcript://revision", {
          detail: {
            sessionId: "other-window",
            revision: 4,
            databaseName: "runtime-lock-test",
            runtimeGeneration: "after",
          },
        })
      )
    notify()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const current = await fence.capture("other-window", "after")
    notify()
    expect(old.shouldPersist?.()).toBe(false)
    expect(current.shouldPersist?.()).toBe(true)
    expect(invalidated).toHaveBeenCalledTimes(1)
    fence.dispose()
    // Unmount flushes still have the DB generation guard after listener cleanup.
    expect(current.shouldPersist?.()).toBe(true)
  })

  it.each(["failed", "committed"] as const)(
    "releases pending admission after a %s generation write when invalidation stops",
    async (state) => {
      standalone.mockReturnValue(false)
      sessionGet.mockResolvedValue({ engineSession: { generation: "old" } })
      const fence = createTranscriptRuntimeFence(jest.fn())
      try {
        const prior = await fence.capture("switch-generation", "old")
        let active = true
        closeSession.mockResolvedValueOnce(undefined)
        engineUpdate.mockImplementationOnce(() => {
          if (state === "failed") throw new Error("generation write failed")
          active = false
        })
        await expect(
          invalidateTranscriptRuntime("switch-generation", {
            assertActive: () => {
              if (!active) throw new Error("scope expired")
            },
          })
        ).rejects.toThrow(state === "failed" ? "generation write failed" : "scope expired")
        expect(prior.shouldPersist?.()).toBe(false)
        if (state === "failed")
          expect((await fence.capture("switch-generation", "old")).shouldPersist?.()).toBe(true)
        sessionGet.mockResolvedValue({ engineSession: { generation: "newer" } })
        expect((await fence.capture("switch-generation", "newer")).shouldPersist?.()).toBe(true)
      } finally {
        fence.dispose()
      }
    }
  )

  it("restores admission after a failed close without reviving previously queued writes", async () => {
    standalone.mockReturnValue(false)
    sessionGet.mockResolvedValue({ engineSession: { generation: "preserved" } })
    const fence = createTranscriptRuntimeFence(jest.fn())
    const pending = await fence.capture("failed-close", "preserved")
    closeSession.mockRejectedValueOnce(new Error("offline"))
    await expect(invalidateTranscriptRuntime("failed-close")).rejects.toThrow("offline")
    expect(pending.shouldPersist?.()).toBe(false)
    expect((await fence.capture("failed-close", "preserved")).shouldPersist?.()).toBe(true)
    fence.dispose()
  })
  it("dispatches a local event without requiring Tauri", async () => {
    const listener = jest.fn()
    window.addEventListener("transcript://revision", listener)

    await publishTranscriptRevision("s1", 4)

    expect(listener).toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    window.removeEventListener("transcript://revision", listener)
  })

  // The headless brain shims `window` to the Node global, which has no event
  // target: a person brain's replayed turn reached this through invalidation.
  it("still publishes when the window shim has no event target", async () => {
    const { setHostEventPublisher } = await import("@/lib/companion/host-event-publisher")
    const publisher = jest.fn()
    const release = setHostEventPublisher(publisher)
    Object.defineProperty(window, "dispatchEvent", { value: undefined, configurable: true })
    try {
      await expect(publishTranscriptRevision("s1", 7)).resolves.toBeUndefined()
      expect(publisher).toHaveBeenCalled()
    } finally {
      delete (window as unknown as Record<string, unknown>).dispatchEvent
      release()
    }
    expect(typeof window.dispatchEvent).toBe("function")
  })

  // The defect: only Tauri was tried, so the headless brain — which keeps a
  // paired browser's replies — never told that browser its transcript moved.
  it("publishes through the headless brain's host-event publisher", async () => {
    const { setHostEventPublisher } = await import("@/lib/companion/host-event-publisher")
    const publisher = jest.fn()
    const release = setHostEventPublisher(publisher)
    try {
      await publishTranscriptRevision("s1", 6)
    } finally {
      release()
    }

    expect(publisher).toHaveBeenCalledWith("transcript://revision", {
      sessionId: "s1",
      revision: 6,
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it("forwards the bounded revision envelope through Tauri", async () => {
    ;(isTauri as jest.Mock).mockReturnValueOnce(true)

    await publishTranscriptRevision("s1", 5)

    expect(emit).toHaveBeenCalledWith("transcript://revision", {
      sessionId: "s1",
      revision: 5,
    })
  })
})

describe("transcriptTurnKeysOf", () => {
  it("names explicit turns and the implicit turn a user row anchors", () => {
    expect(
      transcriptTurnKeysOf([
        { id: "u", role: "user" },
        { id: "a", role: "assistant", turnKey: "t1" },
        { id: "b", role: "assistant", turnKey: "t1" },
      ])
    ).toEqual(["turn:u", "t1"])
    expect(transcriptTurnKeysOf([], [{ id: "a", role: "assistant", turnKey: "t2" }])).toEqual([
      "t2",
    ])
  })

  it("names nothing when a row's turn is implied by rows the writer does not hold", () => {
    // An assistant row without a key belongs to whichever user row precedes it.
    expect(transcriptTurnKeysOf([{ id: "a", role: "assistant" }])).toBeUndefined()
    // Removing a key-less user row merges the rows after it into the turn before.
    expect(transcriptTurnKeysOf([], [{ id: "u", role: "user" }])).toBeUndefined()
    expect(transcriptTurnKeysOf([])).toBeUndefined()
    expect(
      transcriptTurnKeysOf(
        Array.from({ length: TRANSCRIPT_REVISION_TURN_KEYS_MAX + 1 }, (_, index) => ({
          id: `r${index}`,
          role: "assistant",
          turnKey: `t${index}`,
        }))
      )
    ).toBeUndefined()
  })
})
