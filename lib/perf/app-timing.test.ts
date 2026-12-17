import {
  APP_TIMING_MEASURES,
  __resetAppTimingForTesting,
  appTimingEntryName,
  epochToPerfTime,
  markComposerReady,
  markMobileShellSettled,
  measureEpochSpan,
  measureSpan,
  startDispatchSegment,
  timeAsync,
  timeDispatchSegment,
} from "./app-timing"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { measureRange } from "./perf-marker"

jest.mock("@/lib/telemetry/events/track-event", () => ({ trackEvent: jest.fn() }))

jest.mock("./perf-marker", () => ({
  PERF_NAMESPACE: "workflow-ai:",
  measureRange: jest.fn(),
}))

const measureRangeMock = jest.mocked(measureRange)

describe("app timing", () => {
  let now = 0
  beforeEach(() => {
    jest.mocked(trackEvent).mockClear()
    measureRangeMock.mockClear()
    __resetAppTimingForTesting()
    now = 0
    jest.spyOn(performance, "now").mockImplementation(() => now)
  })
  afterEach(() => jest.restoreAllMocks())

  it("names measures under their families", () => {
    expect(appTimingEntryName(APP_TIMING_MEASURES.catalogWait)).toBe(
      "workflow-ai:boot:catalog-wait"
    )
    expect(APP_TIMING_MEASURES.bootMilestone("accounts")).toBe("boot:accounts")
    expect(APP_TIMING_MEASURES.recoveryProbe("database")).toBe("boot:recovery:database")
    expect(APP_TIMING_MEASURES.recoveryCheckpoint("database")).toBe(
      "boot:recovery-checkpoint:database"
    )
    expect(APP_TIMING_MEASURES.dispatchSegment("history-read")).toBe("chat:dispatch:history-read")
    expect(appTimingEntryName(APP_TIMING_MEASURES.composerReady)).toBe(
      "workflow-ai:app:composer-ready"
    )
  })

  it("converts epoch instants onto the performance timeline", () => {
    const origin = performance.timeOrigin
    expect(epochToPerfTime(origin + 250)).toBe(250)
    expect(epochToPerfTime(origin - 1)).toBeNull()
  })

  it("writes epoch spans and skips one that starts before the page", () => {
    const origin = performance.timeOrigin
    measureEpochSpan("boot:accounts", origin + 10, origin + 70)
    expect(measureRangeMock).toHaveBeenCalledWith("boot:accounts", 10, 70)
    jest.mocked(trackEvent).mockClear()
    measureRangeMock.mockClear()
    measureEpochSpan("boot:accounts", origin - 10, origin + 70)
    expect(measureRangeMock).not.toHaveBeenCalled()
  })

  it("refuses a span that ends before it starts", () => {
    measureSpan("x", 10, 5)
    expect(measureRangeMock).not.toHaveBeenCalled()
  })

  it("times an async step whether it resolves or throws", async () => {
    now = 100
    const value = timeAsync("step", async () => {
      now = 160
      return 7
    })
    await expect(value).resolves.toBe(7)
    expect(measureRangeMock).toHaveBeenLastCalledWith("step", 100, 160)

    now = 200
    await expect(
      timeDispatchSegment("history-read", async () => {
        now = 230
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")
    expect(measureRangeMock).toHaveBeenLastCalledWith("chat:dispatch:history-read", 200, 230)
  })

  it("writes a started segment when its end is signalled", () => {
    now = 40
    const end = startDispatchSegment("resolve-send-options")
    now = 95
    end()
    expect(measureRangeMock).toHaveBeenCalledWith("chat:dispatch:resolve-send-options", 40, 95)
  })

  it("skips boot telemetry during development server rendering", async () => {
    jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "development" })
    markComposerReady()
    await new Promise((resolve) => setImmediate(resolve))
    expect(trackEvent).not.toHaveBeenCalled()
  })

  it("retains the mobile boot outcome when no composer is expected", async () => {
    __resetAppTimingForTesting({ initialRoute: "/settings" })
    now = 300
    markMobileShellSettled()
    markComposerReady()
    await new Promise((resolve) => setImmediate(resolve))
    expect(trackEvent).toHaveBeenCalledTimes(1)
    expect(trackEvent).toHaveBeenCalledWith(
      "app.boot.measured",
      expect.objectContaining({
        durationMs: 300,
        initialRoute: "/settings",
      })
    )
    expect(jest.mocked(trackEvent).mock.calls[0][1]).not.toHaveProperty("firstInteractiveMs")
  })

  it("keeps the first interactive timestamp when mobile pairing completes first", async () => {
    __resetAppTimingForTesting({ initialRoute: "/" })
    now = 300
    markMobileShellSettled()
    now = 700
    markComposerReady()
    await new Promise((resolve) => setImmediate(resolve))
    expect(trackEvent).toHaveBeenCalledTimes(1)
    expect(trackEvent).toHaveBeenCalledWith(
      "app.boot.measured",
      expect.objectContaining({
        firstInteractiveMs: 700,
        initialRoute: "/",
      })
    )
  })

  it("marks the composer ready once per document, from navigation start", () => {
    now = 1200
    markComposerReady()
    now = 5000
    markComposerReady()
    expect(measureRangeMock).toHaveBeenCalledTimes(1)
    expect(measureRangeMock).toHaveBeenCalledWith("app:composer-ready", 0, 1200)
  })

  it.each(["/conversations", "/me/conversation", "/chat-copilot"])(
    "does not attribute a later composer to a %s landing",
    (initialRoute) => {
      __resetAppTimingForTesting({ initialRoute })
      markComposerReady()
      expect(measureRangeMock).not.toHaveBeenCalled()
    }
  )

  it("skips app:composer-ready from navigationStart when landing on a non-chat route or after being hidden (audit N3)", () => {
    __resetAppTimingForTesting({ initialRoute: "/settings" })
    markComposerReady()
    expect(
      performance.getEntriesByName(appTimingEntryName(APP_TIMING_MEASURES.composerReady))
    ).toEqual([])

    __resetAppTimingForTesting({ initialRoute: "/", hiddenDuringBoot: true })
    markComposerReady()
    expect(
      performance.getEntriesByName(appTimingEntryName(APP_TIMING_MEASURES.composerReady))
    ).toEqual([])
  })

  it("handles a headless Node globalThis.window shim whose location is undefined (#18)", () => {
    const g = globalThis as unknown as { window?: unknown }
    const hadWindow = "window" in g
    const originalWindow = g.window
    try {
      g.window = {}
      expect(() => __resetAppTimingForTesting()).not.toThrow()
    } finally {
      if (hadWindow) g.window = originalWindow
      else delete g.window
    }
  })
})
