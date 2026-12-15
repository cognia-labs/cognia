/** @jest-environment jsdom */
import React from "react"
import { render } from "@testing-library/react"
import { Text } from "ink"

import {
  createGraphicsOverlayController,
  createGraphicsTokenRegistry,
  GraphicsSinkProvider,
  useGraphicsProtocol,
  type ScreenImagePlacement,
} from "./graphics-sink"

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 50]),
])
const PNG_B64 = PNG_BYTES.toString("base64")

function placement(overrides: Partial<ScreenImagePlacement> = {}): ScreenImagePlacement {
  return {
    id: 42,
    row: 5,
    col: 5,
    cols: 20,
    rows: 6,
    data: PNG_B64,
    mediaType: "image/png",
    name: "image-0",
    ...overrides,
  }
}

describe("createGraphicsTokenRegistry", () => {
  it("registers an Ink-safe OSC-8 sentinel and rewrites it to the real escape", () => {
    const reg = createGraphicsTokenRegistry()
    const sentinel = reg.register("\x1b_Ga=T,f=100,q=2,m=0;AAAA\x1b\\")
    expect(sentinel).toMatch(/^\x1b\]8;;cognia-gfx:\d+\x07 \x1b\]8;;\x07$/)
    expect(reg.rewrite(`before ${sentinel} after`)).toBe(
      "before \x1b_Ga=T,f=100,q=2,m=0;AAAA\x1b\\ after"
    )
    expect(reg.stripSentinels(`before ${sentinel} after`)).toBe("before   after")
  })

  it("also rewrites ST-terminated OSC-8 sentinels and leaves plain text untouched", () => {
    const reg = createGraphicsTokenRegistry()
    const sentinel = reg.register("\x1b]1337;File=inline=1:AAAA\x07")
    const stSentinel = sentinel.replaceAll("\x07", "\x1b\\")
    expect(reg.rewrite(stSentinel)).toBe("\x1b]1337;File=inline=1:AAAA\x07")
    expect(reg.rewrite("plain text")).toBe("plain text")
    reg.clear()
    expect(reg.rewrite(sentinel)).toBe(sentinel)
  })
})

describe("createGraphicsOverlayController", () => {
  it("emits Kitty placements once, skips unchanged redraws, moves cleanly, and deletes on clear", () => {
    const writes: string[] = []
    const ctrl = createGraphicsOverlayController({
      protocol: "kitty",
      write: (d) => writes.push(d),
      env: {},
    })

    const p = placement()
    ctrl.sync([p])
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain("\x1b7\x1b[5;5H")
    expect(writes[0]).toContain("\x1b_Ga=T,f=100,q=2,i=42,C=1,c=20,r=6,m=0;")
    expect(writes[0]).toContain("\x1b8")

    // Unchanged sync (e.g. spinner tick) emits nothing.
    ctrl.sync([p], { dirtyRows: new Set([23]) })
    expect(writes).toHaveLength(1)

    // Moving row deletes old id and re-emits at new coordinates.
    ctrl.sync([placement({ row: 8 })])
    expect(writes).toHaveLength(2)
    expect(writes[1]).toContain("\x1b_Ga=d,d=i,i=42,q=2\x1b\\")
    expect(writes[1]).toContain("\x1b7\x1b[8;5H")

    // Scrolling off-screen deletes the placement.
    ctrl.sync([])
    expect(writes).toHaveLength(3)
    expect(writes[2]).toBe("\x1b_Ga=d,d=i,i=42,q=2\x1b\\")

    // Clear when already empty is a no-op.
    ctrl.clear()
    expect(writes).toHaveLength(3)

    // Clear removes active placements.
    ctrl.sync([p])
    ctrl.clear()
    expect(writes[writes.length - 1]).toBe("\x1b_Ga=d,d=i,i=42,q=2\x1b\\")
  })

  it("wraps Kitty deletes and draws for tmux DCS passthrough", () => {
    const writes: string[] = []
    const ctrl = createGraphicsOverlayController({
      protocol: "kitty",
      write: (d) => writes.push(d),
      env: { TMUX: "/tmp/tmux-1000/default,1,0" },
    })
    ctrl.sync([placement()])
    expect(writes[0]).toContain("\x1bPtmux;\x1b\x1b_G")
    ctrl.clear()
    expect(writes[1]).toContain("\x1bPtmux;\x1b\x1b_Ga=d,d=i,i=42,q=2\x1b\x1b\\\x1b\\")
  })

  it("repaints iTerm2 placements only when dirty rows overlap the image box", () => {
    const writes: string[] = []
    const ctrl = createGraphicsOverlayController({
      protocol: "iterm2",
      write: (d) => writes.push(d),
      env: {},
    })

    // row 5..10 (1-based) => 0-based rows 4..9
    const p = placement({ row: 5, rows: 6 })
    ctrl.sync([p])
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain("\x1b7\x1b[5;5H\x1b]1337;File=")
    expect(writes[0]).toContain("width=20;height=6;preserveAspectRatio=1:")

    // Unrelated footer row 20 dirty -> no repaint.
    ctrl.sync([p], { dirtyRows: new Set([20]) })
    expect(writes).toHaveLength(1)

    // Overlapping row 7 dirty -> repaints.
    ctrl.sync([p], { dirtyRows: new Set([7]) })
    expect(writes).toHaveLength(2)

    // Full repaint -> repaints.
    ctrl.sync([p], { dirtyRows: "all" })
    expect(writes).toHaveLength(3)
  })

  it("is a complete no-op when protocol is none", () => {
    const writes: string[] = []
    const ctrl = createGraphicsOverlayController({
      protocol: "none",
      write: (d) => writes.push(d),
      env: {},
    })
    ctrl.sync([placement()])
    ctrl.clear()
    expect(writes).toEqual([])
  })
})

describe("GraphicsSinkProvider & useGraphicsProtocol", () => {
  function Probe({ screenReader }: { screenReader: boolean }) {
    const proto = useGraphicsProtocol(screenReader)
    return <Text>{proto}</Text>
  }

  it("respects explicit protocol override and disables graphics in screen-reader mode", () => {
    const { container: c1 } = render(
      <GraphicsSinkProvider protocol="kitty">
        <Probe screenReader={false} />
      </GraphicsSinkProvider>
    )
    expect(c1.textContent).toBe("kitty")

    const { container: c2 } = render(
      <GraphicsSinkProvider protocol="kitty">
        <Probe screenReader={true} />
      </GraphicsSinkProvider>
    )
    expect(c2.textContent).toBe("none")
  })
})
