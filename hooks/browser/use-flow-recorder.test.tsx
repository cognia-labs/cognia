/** @jest-environment jsdom */
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
// Resolves by default: `agent-engine` builds its embedded engine at import time,
// which subscribes (and chains `.catch`) before any `beforeEach` can run.
jest.mock("@/lib/tauri/events", () => ({ onTauriEvent: jest.fn(async () => () => undefined) }))
jest.mock("@/lib/tauri/safe-unlisten", () => ({ safeUnlisten: jest.fn((fn: () => void) => fn()) }))
jest.mock("@/lib/browser/recording/replayer", () => ({ replayFlow: jest.fn() }))
jest.mock("@/lib/browser/client", () => ({
  browserClient: {
    embedStartRecord: jest.fn().mockResolvedValue("1"),
    embedResumeRecord: jest.fn().mockResolvedValue("1"),
    embedStopRecord: jest.fn().mockResolvedValue("1"),
    embedDrainRecord: jest.fn().mockResolvedValue([]),
  },
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { browserClient } from "@/lib/browser/client"
import { BROWSER_EVENTS } from "@/lib/browser/protocol"
import type { RecordedFlow, RecordedStep } from "@/lib/browser/recording/protocol"
import { replayFlow, type ReplayResult } from "@/lib/browser/recording/replayer"
import { isTauri } from "@/lib/tauri"
import { onTauriEvent } from "@/lib/tauri/events"
import { useFlowRecorder } from "./use-flow-recorder"

const onEvent = onTauriEvent as jest.Mock
const replay = replayFlow as jest.Mock
const drainRecord = browserClient.embedDrainRecord as jest.Mock
const resumeRecord = browserClient.embedResumeRecord as jest.Mock

const BASE = "http://localhost:3000"
const handlers = new Map<string, (payload: unknown) => void>()
const unlisten = jest.fn()
const now = () => 1000

function flow(over: Partial<RecordedFlow> = {}): RecordedFlow {
  return { id: "f1", name: "login", baseUrl: BASE, createdAt: 0, updatedAt: 0, steps: [], ...over }
}

beforeEach(() => {
  handlers.clear()
  unlisten.mockClear()
  drainRecord.mockReset().mockResolvedValue([])
  resumeRecord.mockReset().mockResolvedValue("1")
  replay.mockReset().mockResolvedValue({ ok: true, steps: [] })
  onEvent.mockReset().mockImplementation(async (event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return unlisten
  })
})

/** A driver whose page hands over `takes` one drain at a time. */
function pageDriver(...takes: RecordedStep[][]) {
  return {
    start: jest.fn().mockResolvedValue(undefined),
    resume: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    drain: jest.fn(async () => takes.shift() ?? []),
  }
}

const click = (selector: string, at = 1): RecordedStep => ({
  act: "click",
  at,
  target: { selector, role: "button", name: selector, domPath: null },
})

function emit(event: string, payload: unknown) {
  handlers.get(event)?.(payload)
}

describe("recording lifecycle", () => {
  it("leaves recording state after a permanent stop failure", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    drainRecord.mockRejectedValue(
      Object.assign(new Error("invalid recording"), {
        code: "browser_recording_invalid",
      })
    )
    await act(async () => {
      await expect(result.current.stop()).rejects.toThrow("invalid recording")
    })
    expect(result.current.recording).toBe(false)
  })
  it("starts disarmed", () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    expect(result.current.recording).toBe(false)
    expect(result.current.steps).toEqual([])
  })

  it("arms the page and seeds the base url", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    expect(result.current.recording).toBe(true)
    expect(result.current.steps).toEqual([{ act: "navigate", at: 0, url: BASE }])
  })

  it("stops and hands back the finished flow", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    let finished: RecordedFlow | null = null
    await act(async () => {
      finished = await result.current.stop()
    })
    expect(finished).toMatchObject({ baseUrl: BASE, createdAt: 1000 })
    expect(result.current.recording).toBe(false)
  })

  it("falls back to the wall clock when no clock is injected", async () => {
    const before = Date.now()
    const { result } = renderHook(() => useFlowRecorder())
    await act(() => result.current.start(BASE))
    let finished: RecordedFlow | null = null
    await act(async () => {
      finished = await result.current.stop()
    })
    expect(finished!.createdAt).toBeGreaterThanOrEqual(before)
    expect(finished!.id).toMatch(/^flow_\d+$/)
  })

  it("returns null when stopping without a take", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    let finished: RecordedFlow | null = flow()
    await act(async () => {
      finished = await result.current.stop()
    })
    expect(finished).toBeNull()
  })
})

describe("pane events", () => {
  it("records a navigation the pane reports", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await waitFor(() => expect(handlers.has(BROWSER_EVENTS.navigated)).toBe(true))
    await act(() => result.current.start(BASE))
    act(() => emit(BROWSER_EVENTS.navigated, { paneId: "p", url: `${BASE}/next` }))
    expect(result.current.steps).toHaveLength(2)
    expect(result.current.steps[1]).toMatchObject({ act: "navigate", url: `${BASE}/next` })
  })

  it("drains and re-arms the page on load — the buffer would otherwise be lost", async () => {
    drainRecord.mockResolvedValue([
      { act: "click", at: 1, target: { selector: "#go", role: "button", name: "Go", domPath: "" } },
    ])
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await waitFor(() => expect(handlers.has(BROWSER_EVENTS.loaded)).toBe(true))
    await act(() => result.current.start(BASE))
    await act(async () => {
      emit(BROWSER_EVENTS.loaded, { paneId: "p", url: BASE })
      await Promise.resolve()
    })
    await waitFor(() => expect(resumeRecord).toHaveBeenCalled())
    expect(result.current.steps.some((s) => s.act === "click")).toBe(true)
  })

  it("ignores pane events outside a take", async () => {
    renderHook(() => useFlowRecorder({ now }))
    await waitFor(() => expect(handlers.has(BROWSER_EVENTS.loaded)).toBe(true))
    act(() => emit(BROWSER_EVENTS.loaded, { paneId: "p", url: BASE }))
    expect(resumeRecord).not.toHaveBeenCalled()
  })

  // The pane also renders in the browser/mobile shells, where there is no
  // embedded webview and no Tauri event bus to subscribe to.
  it("subscribes to nothing outside Tauri", async () => {
    ;(isTauri as jest.Mock).mockReturnValueOnce(false)
    renderHook(() => useFlowRecorder({ now }))
    await Promise.resolve()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it("unsubscribes on unmount", async () => {
    const { unmount } = renderHook(() => useFlowRecorder({ now }))
    await waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2))
    unmount()
    expect(unlisten).toHaveBeenCalled()
  })

  it("uses an injected engine and recording driver without subscribing to desktop events", async () => {
    const driver = pageDriver()
    const engine = { id: "remote" }
    const { result } = renderHook(() =>
      useFlowRecorder({ now, driver, engine: engine as never, listenToPaneEvents: false })
    )

    await act(() => result.current.start(BASE))
    await act(async () => void (await result.current.replay(flow())))

    expect(onEvent).not.toHaveBeenCalled()
    expect(driver.start).toHaveBeenCalled()
    expect(replay).toHaveBeenCalledWith(expect.anything(), engine, expect.anything())
  })

  it("carries a take over to the page that is shown next", async () => {
    const first = pageDriver([click("#one")])
    const second = pageDriver([click("#two")])
    const { result, rerender } = renderHook(
      ({ driver, pageUrl }) => useFlowRecorder({ now, driver, pageUrl, listenToPaneEvents: false }),
      { initialProps: { driver: first, pageUrl: BASE } }
    )
    await act(() => result.current.start(BASE))
    await act(async () => rerender({ driver: second, pageUrl: `${BASE}/second` }))
    await waitFor(() => expect(second.start).toHaveBeenCalled())
    let finished: RecordedFlow | null = null
    await act(async () => {
      finished = await result.current.stop()
    })

    expect(first.stop).toHaveBeenCalled()
    expect(second.stop).toHaveBeenCalled()
    expect(
      finished!.steps.map((step) => ("target" in step ? step.target?.selector : step.act))
    ).toEqual(["navigate", "#one", "navigate", "#two"])
  })

  it("ends a take that can no longer read its page, and says why", async () => {
    const driver = pageDriver()
    const { result } = renderHook(() => useFlowRecorder({ now, driver, listenToPaneEvents: false }))
    await act(() => result.current.start(BASE))
    const broken = Object.assign(new Error("invalid recording"), {
      code: "browser_recording_invalid",
    })
    driver.drain.mockRejectedValue(broken)
    await waitFor(() => expect(result.current.failure).toBe(broken), { timeout: 3000 })
    await waitFor(() => expect(result.current.recording).toBe(false))
    expect(driver.stop).toHaveBeenCalled()

    driver.drain.mockResolvedValue([])
    await act(() => result.current.start(BASE))
    expect(result.current.failure).toBeNull()
    expect(result.current.recording).toBe(true)
  })

  // A take that outlives the pane leaves the page armed with nobody draining it.
  it("cancels an in-flight take on unmount", async () => {
    const { result, unmount } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    unmount()
    await waitFor(() => expect(browserClient.embedStopRecord).toHaveBeenCalled())
  })
})

describe("editing", () => {
  it("appends an assertion", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    await act(async () => result.current.addAssertion("Welcome"))
    expect(result.current.steps[1]).toMatchObject({ act: "wait_for", text: "Welcome" })
  })

  it("removes a step", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(() => result.current.start(BASE))
    act(() => result.current.removeStep(0))
    expect(result.current.steps).toEqual([])
  })
})

describe("replay", () => {
  it("hands back the result and raises then clears the in-flight flag", async () => {
    let settle: (r: ReplayResult) => void = () => {}
    replay.mockImplementation(() => new Promise<ReplayResult>((resolve) => (settle = resolve)))
    const { result } = renderHook(() => useFlowRecorder({ now }))
    let done: Promise<ReplayResult> | undefined
    act(() => {
      done = result.current.replay(flow())
    })
    // Observed while parked — asserting only the cleared state would pass
    // against a hook that never raised the flag at all.
    expect(result.current.replaying).toBe(true)

    await act(async () => {
      settle({ ok: true, steps: [] })
      await expect(done).resolves.toEqual({ ok: true, steps: [] })
    })
    expect(result.current.replaying).toBe(false)
  })

  it("stops a replay when the pane goes away", async () => {
    let signal: AbortSignal | undefined
    replay.mockImplementation(
      (_f: RecordedFlow, _e: unknown, opts: { signal: AbortSignal }) =>
        new Promise<ReplayResult>(() => (signal = opts.signal))
    )
    const { result, unmount } = renderHook(() => useFlowRecorder({ now }))
    act(() => void result.current.replay(flow()))
    unmount()
    expect(signal!.aborted).toBe(true)
  })

  it("forwards secrets to the replayer", async () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    await act(async () => {
      await result.current.replay(flow(), { PASSWORD: "hunter2" })
    })
    expect(replay).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ secrets: { PASSWORD: "hunter2" } })
    )
  })

  it("clears the in-flight flag even when the replayer throws", async () => {
    let fail: (e: Error) => void = () => {}
    replay.mockImplementation(
      () => new Promise<ReplayResult>((_resolve, reject) => (fail = reject))
    )
    const { result } = renderHook(() => useFlowRecorder({ now }))
    let done: Promise<ReplayResult> | undefined
    act(() => {
      done = result.current.replay(flow())
    })
    expect(result.current.replaying).toBe(true)

    await act(async () => {
      fail(new Error("pane closed"))
      await expect(done).rejects.toThrow("pane closed")
    })
    expect(result.current.replaying).toBe(false)
  })

  // `replay`'s finally nulls out abortRef, so a replay that has already settled
  // can no longer be aborted — the abort has to land while it is parked.
  it("aborts an in-flight replay", async () => {
    let signal: AbortSignal | undefined
    let settle: (r: ReplayResult) => void = () => {}
    replay.mockImplementation(
      (_f: RecordedFlow, _e: unknown, opts: { signal: AbortSignal }) =>
        new Promise<ReplayResult>((resolve) => {
          signal = opts.signal
          settle = resolve
        })
    )
    const { result } = renderHook(() => useFlowRecorder({ now }))
    let done: Promise<ReplayResult> | undefined
    act(() => {
      done = result.current.replay(flow())
    })
    expect(signal).toBeDefined()
    expect(signal!.aborted).toBe(false)

    act(() => result.current.stopReplay())
    expect(signal!.aborted).toBe(true)

    await act(async () => {
      settle({ ok: false, steps: [] })
      await done
    })
  })

  it("lists the secrets a flow needs", () => {
    const { result } = renderHook(() => useFlowRecorder({ now }))
    const withSecret = flow({
      steps: [
        {
          act: "fill",
          at: 1,
          target: { selector: "#pw", role: "textbox", name: "Password", domPath: null },
          value: "",
          secret: true,
        },
      ],
    })
    expect(result.current.secretsFor(withSecret)).toEqual(["PASSWORD"])
  })
})
