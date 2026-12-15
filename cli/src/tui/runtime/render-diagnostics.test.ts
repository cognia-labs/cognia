/** @jest-environment node */
import {
  recordBlockCacheStats,
  recordRenderer,
  recordRenderDuration,
  recordResizeDuration,
  recordUnknownPart,
  resetRenderDiagnostics,
  snapshotRenderDiagnostics,
} from "./render-diagnostics"

describe("render diagnostics", () => {
  beforeEach(() => resetRenderDiagnostics())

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
})
