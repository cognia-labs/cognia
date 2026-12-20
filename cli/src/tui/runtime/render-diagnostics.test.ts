/** @jest-environment node */
import { EventEmitter } from "node:events"

import {
  ECHO_TIMEOUT_MS,
  LONG_TASK_MS,
  RING_SIZE,
  STALL_TICK_MS,
  attributeStall,
  measurePhase,
  recordBlockCacheStats,
  recordCommit,
  recordInputArrival,
  recordRenderer,
  recordRenderDuration,
  recordResizeDuration,
  recordUnknownPart,
  resetRenderDiagnostics,
  snapshotRenderDiagnostics,
  startTerminalDiagnostics,
  watchCommits,
  type TerminalDiagnostics,
} from "./render-diagnostics"

/** Hold the event loop, the way a slow synchronous phase does. */
function busy(ms: number): void {
  const until = performance.now() + ms
  while (performance.now() < until) {
    // Spin.
  }
}

/** Long enough for the sampler to tick at least once more. */
const nextTick = () => new Promise((resolve) => setTimeout(resolve, STALL_TICK_MS * 3))

class FakeTerminal extends EventEmitter {
  columns = 100
  rows = 30
  isTTY = true
  readonly writes: unknown[][] = []
  write(...args: unknown[]): boolean {
    this.writes.push(args)
    return true
  }
}

const started: TerminalDiagnostics<FakeTerminal>[] = []
function instrument(terminal = new FakeTerminal()) {
  const diagnostics = startTerminalDiagnostics(terminal)
  started.push(diagnostics)
  return { terminal, out: diagnostics.stdout, stop: diagnostics.stop }
}

describe("render diagnostics", () => {
  beforeEach(() => resetRenderDiagnostics())
  afterEach(() => {
    for (const diagnostics of started.splice(0)) diagnostics.stop()
  })

  it("records the mounted renderer and distinguishes an unmeasured frame from a zero", () => {
    recordRenderer("scrollback")
    expect(snapshotRenderDiagnostics()).toMatchObject({
      engine: "scrollback",
      renderDurationMs: null,
      resizeDurationMs: null,
    })
    recordRenderDuration(0)
    expect(snapshotRenderDiagnostics().renderDurationMs?.latest).toBe(0)
  })
  it("reports aggregate counters without prompt/path/payload data", () => {
    recordRenderDuration(12)
    recordRenderDuration(20)
    recordResizeDuration(80)
    recordUnknownPart()
    recordBlockCacheStats({ hits: 9, misses: 1, size: 10, hitRate: 0.9 }, 5, 100)
    const report = snapshotRenderDiagnostics({ TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" })
    expect(report).toMatchObject({
      engine: "virtualized",
      renderDurationMs: { latest: 20, p95: 20 },
      resizeDurationMs: { latest: 80, p95: 80 },
      blockCacheHitRate: 0.9,
      visibleBlocks: 5,
      totalBlocks: 100,
      unknownParts: 1,
      capabilities: { graphics: "iterm2", hyperlinks: true },
    })
    expect(JSON.stringify(report)).not.toContain("prompt")
  })

  it("reports the virtualized renderer until the region records another (scrollback)", () => {
    // The former whole-transcript renderer and its env switch are gone.
    expect(snapshotRenderDiagnostics({ COGNIA_TUI_RENDERER: "legacy" }).engine).not.toBe("legacy")
  })

  it("respects NO_COLOR (non-empty disables color, empty keeps it) and TERM=dumb", () => {
    expect(snapshotRenderDiagnostics({ NO_COLOR: "1" }).capabilities.color).toBe(false)
    expect(snapshotRenderDiagnostics({ NO_COLOR: "" }).capabilities.color).toBe(true)
    expect(snapshotRenderDiagnostics({ TERM: "dumb" }).capabilities.color).toBe(false)
  })

  it("keeps percentiles over a bounded ring and count, max and total over every sample", () => {
    for (let i = 1; i <= 300; i++) recordRenderDuration(i)
    const oldest = 300 - RING_SIZE + 1
    expect(snapshotRenderDiagnostics().renderDurationMs).toEqual({
      count: 300,
      latest: 300,
      p50: oldest + Math.ceil(RING_SIZE * 0.5) - 1,
      p95: oldest + Math.ceil(RING_SIZE * 0.95) - 1,
      max: 300,
      total: (300 * 301) / 2,
    })
    // A broken clock reading never turns into a negative or NaN sample.
    recordResizeDuration(Number.NaN)
    recordResizeDuration(-5)
    expect(snapshotRenderDiagnostics().resizeDurationMs).toMatchObject({ count: 2, max: 0 })
  })

  it("times a measured phase, returns its result, rethrows, and folds same-phase nesting", () => {
    expect(measurePhase("markdown", () => measurePhase("markdown", () => 42))).toBe(42)
    expect(snapshotRenderDiagnostics().phases.markdownMs?.count).toBe(1)
    expect(() =>
      measurePhase("diskRead", () => {
        throw new Error("EACCES")
      })
    ).toThrow("EACCES")
    expect(snapshotRenderDiagnostics().phases.diskReadMs?.count).toBe(1)
    // A different phase nested inside is its own sample.
    measurePhase("input", () => measurePhase("diskRead", () => busy(5)))
    const report = snapshotRenderDiagnostics()
    expect(report.input.handlerMs?.count).toBe(1)
    expect(report.phases.diskReadMs?.count).toBe(2)
    expect(report.input.handlerMs!.latest).toBeGreaterThanOrEqual(report.phases.diskReadMs!.latest)
  })

  it("does not record key arrivals while no terminal output is instrumented", () => {
    recordInputArrival()
    expect(snapshotRenderDiagnostics().input).toMatchObject({ queueDepth: null, echoMs: null })
    const { stop } = instrument()
    stop()
    stop()
    recordInputArrival()
    expect(snapshotRenderDiagnostics().input.queueDepth).toBeNull()
  })

  it("times keys from arrival to the frame write that shows them, past pure control writes", () => {
    const { terminal, out } = instrument()
    const now = performance.now()
    recordInputArrival(now - 30)
    recordInputArrival(now - 10)
    expect(out.write("\u001b[?2026h")).toBe(true)
    expect(snapshotRenderDiagnostics().input.echoMs).toBeNull()
    expect(out.write("frame text", "utf8")).toBe(true)
    expect(terminal.writes).toEqual([["\u001b[?2026h"], ["frame text", "utf8"]])
    let report = snapshotRenderDiagnostics()
    expect(report.input.echoMs?.count).toBe(2)
    expect(report.input.echoMs!.max).toBeGreaterThanOrEqual(30)
    expect(report.input.queueDepth).toMatchObject({ count: 2, latest: 2, max: 2 })
    expect(report.phases.terminalWriteMs?.count).toBe(1)
    expect(report.phases.terminalWriteBytes?.latest).toBe(10)
    // UTF-8 bytes, not UTF-16 units; a Buffer frame counts its bytes.
    out.write("中文 ok")
    out.write(Buffer.from("abc"))
    report = snapshotRenderDiagnostics()
    expect(report.phases.terminalWriteBytes).toMatchObject({ count: 3, latest: 3, max: 10 })
    expect(report.phases.terminalWriteBytes?.total).toBe(10 + 9 + 3)
    // No key waited for those two frames.
    expect(report.input.echoMs?.count).toBe(2)
  })

  it("echoes a key only in a frame written after the UI committed it (B06)", () => {
    const { out } = instrument()
    const stopWatching = watchCommits()
    try {
      recordInputArrival(performance.now() - 5)
      // An animation or stream frame rendered before the key's update.
      out.write("unrelated frame")
      expect(snapshotRenderDiagnostics().input).toMatchObject({ echoMs: null, unechoed: 0 })
      recordCommit()
      out.write("frame with the key")
      expect(snapshotRenderDiagnostics().input.echoMs?.count).toBe(1)
    } finally {
      stopWatching()
    }
    // Without a commit watcher the next frame is taken to carry the key.
    recordInputArrival()
    out.write("frame")
    expect(snapshotRenderDiagnostics().input.echoMs?.count).toBe(2)
  })

  it("times a full terminal buffer until it drains, once per full buffer (B06)", () => {
    const terminal = new FakeTerminal()
    terminal.write = (...args: unknown[]) => {
      terminal.writes.push(args)
      return false
    }
    const { out } = instrument(terminal)
    expect(out.write("frame one")).toBe(false)
    out.write("frame two")
    expect(snapshotRenderDiagnostics().phases.terminalDrainMs).toBeNull()
    expect(terminal.listenerCount("drain")).toBe(1)
    terminal.emit("drain")
    expect(snapshotRenderDiagnostics().phases.terminalDrainMs?.count).toBe(1)
  })

  it("counts keys no frame followed within the timeout as unechoed, not as latency", () => {
    const { out } = instrument()
    const now = performance.now()
    recordInputArrival(now - ECHO_TIMEOUT_MS - 500)
    out.write("late frame")
    expect(snapshotRenderDiagnostics().input).toMatchObject({ echoMs: null, unechoed: 1 })
    // An expired key is also dropped when the next one arrives.
    recordInputArrival(now - ECHO_TIMEOUT_MS - 500)
    recordInputArrival(now)
    expect(snapshotRenderDiagnostics().input).toMatchObject({
      unechoed: 2,
      queueDepth: { latest: 1 },
    })
  })

  it("bounds the keys waiting for a frame", () => {
    instrument()
    const now = performance.now()
    for (let i = 0; i < 300; i++) recordInputArrival(now)
    expect(snapshotRenderDiagnostics().input).toMatchObject({
      unechoed: 300 - 256,
      queueDepth: { max: 256 },
    })
  })

  it("hands Ink a drop-in proxy of the real stream", () => {
    const { terminal, out } = instrument()
    expect(out).toBeInstanceOf(EventEmitter)
    expect(out.columns).toBe(100)
    expect(out.isTTY).toBe(true)
    // Ink registers then removes a resize listener: method identity is stable
    // and the listener lands on the real stream.
    expect(out.on).toBe(out.on)
    const onResize = jest.fn()
    out.on("resize", onResize)
    terminal.columns = 60
    terminal.emit("resize")
    expect(onResize).toHaveBeenCalledTimes(1)
    expect(out.columns).toBe(60)
    out.off("resize", onResize)
    expect(terminal.listenerCount("resize")).toBe(0)
  })

  it("attributes a stall to the phase with most of its own time in the window", () => {
    const spent = { input: 0, render: 0, markdown: 0, diskRead: 0, terminalWrite: 0 }
    expect(attributeStall({ ...spent, markdown: 80, input: 10 }, 100)).toBe("markdown")
    expect(attributeStall({ ...spent, diskRead: 50 }, 100)).toBe("diskRead")
    expect(attributeStall({ ...spent, diskRead: 30, render: 20 }, 100)).toBe("other")
    expect(attributeStall(spent, 100)).toBe("other")
  })

  it("samples event-loop stalls only while a terminal is instrumented", async () => {
    expect(snapshotRenderDiagnostics().longTasks).toMatchObject({
      monitored: false,
      thresholdMs: LONG_TASK_MS,
      durationMs: null,
    })
    const { stop } = instrument()
    expect(snapshotRenderDiagnostics().longTasks.monitored).toBe(true)
    await nextTick()
    busy(LONG_TASK_MS + STALL_TICK_MS * 3)
    await nextTick()
    const longTasks = snapshotRenderDiagnostics().longTasks
    expect(longTasks.byPhase.other).toBeGreaterThanOrEqual(1)
    expect(longTasks.durationMs!.max).toBeGreaterThanOrEqual(LONG_TASK_MS + STALL_TICK_MS)
    stop()
    expect(snapshotRenderDiagnostics().longTasks.monitored).toBe(false)
    const seen = snapshotRenderDiagnostics().longTasks.durationMs!.count
    busy(LONG_TASK_MS + STALL_TICK_MS * 3)
    await nextTick()
    expect(snapshotRenderDiagnostics().longTasks.durationMs!.count).toBe(seen)
  })

  it("charges a stall to the innermost phase that ran it, and to Ink's render", async () => {
    instrument()
    await nextTick()
    // A synchronous read inside a key handler is the read's stall, not the handler's.
    measurePhase("input", () => measurePhase("diskRead", () => busy(LONG_TASK_MS * 3)))
    await nextTick()
    let byPhase = snapshotRenderDiagnostics().longTasks.byPhase
    expect(byPhase.diskRead).toBeGreaterThanOrEqual(1)
    expect(byPhase.input).toBe(0)
    // Ink reports its render time after the fact; the stall it caused is its.
    busy(LONG_TASK_MS * 3)
    recordRenderDuration(LONG_TASK_MS * 3)
    await nextTick()
    byPhase = snapshotRenderDiagnostics().longTasks.byPhase
    expect(byPhase.render).toBeGreaterThanOrEqual(1)
  })

  it("never carries the content it timed", () => {
    const { out } = instrument()
    recordInputArrival()
    measurePhase("markdown", () => "# secret heading")
    measurePhase("diskRead", () => "/home/someone/.cognia/sessions/secret.jsonl")
    out.write("secret reply text")
    const json = JSON.stringify(snapshotRenderDiagnostics({}))
    expect(json).not.toContain("secret")
    expect(json).not.toContain("someone")
  })

  it("forgets every sample on reset and keeps a running sampler", () => {
    const { out } = instrument()
    recordInputArrival()
    recordInputArrival(performance.now() - ECHO_TIMEOUT_MS - 1)
    measurePhase("markdown", () => 1)
    out.write("frame")
    recordInputArrival()
    resetRenderDiagnostics()
    out.write("frame")
    const report = snapshotRenderDiagnostics({})
    expect(report.input).toMatchObject({ echoMs: null, queueDepth: null, unechoed: 0 })
    expect(report.phases.markdownMs).toBeNull()
    expect(report.phases.terminalWriteMs?.count).toBe(1)
    expect(report.longTasks).toMatchObject({ monitored: true, durationMs: null })
  })
})
