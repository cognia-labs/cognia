/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

const resizeMock = jest.fn()
const revealMock = jest.fn()
const finishMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  SELECTION_SHADOW_PAD: 20,
  resizeSelectionToolbar: (...args: unknown[]) => resizeMock(...args),
  revealSelectionToolbar: (...args: unknown[]) => revealMock(...args),
  finishSelectionToolbar: (...args: unknown[]) => finishMock(...args),
}))

let reduceMotion = false
jest.mock("@/hooks/ui/use-media-query", () => ({
  ...jest.requireActual("@/hooks/ui/use-media-query"),
  usePrefersReducedMotion: () => reduceMotion,
}))

import { useSelectionToolbarGeometry } from "./use-selection-toolbar-geometry"

type Box = { width: number; height: number; left: number; top: number }

function element(box: Box) {
  const node = document.createElement("div")
  node.getBoundingClientRect = () => ({ ...box }) as DOMRect
  return node
}

const ROW: Box = { width: 200, height: 40, left: 80, top: 20 }

/**
 * A toolbar whose layout the test controls: a 200px row that hovering can widen
 * to 320px, centred in its window.
 */
async function toolbar(candidateId: string | null = "candidate-1") {
  const onReveal = jest.fn()
  const hook = renderHook(
    ({ id }: { id: string | null }) => useSelectionToolbarGeometry(id, onReveal),
    { initialProps: { id: null as string | null } }
  )
  const handles = () => hook.result.current
  const layout = {
    shell: (box: Partial<Box>) => {
      handles().shellRef.current = element({ ...ROW, ...box })
    },
    capsule: (box: Partial<Box>) => {
      handles().capsuleRef.current = element({ ...ROW, ...box })
    },
    panel: (box: Box | null) => {
      handles().panelRef.current = box && element(box)
    },
    /** The state the row is in, or is animating to. */
    resting: (width: number | null) => {
      const ghost = element({ width: 320, height: 80, left: 0, top: -9999 })
      if (width !== null) {
        const row = element({ width, height: 40, left: 0, top: -9999 })
        row.setAttribute("data-ghost-current", "")
        ghost.append(row)
      }
      handles().ghostRef.current = ghost
    },
  }
  layout.shell({})
  layout.capsule({})
  layout.resting(200)
  let id = candidateId
  const update = (next: string | null = id) => {
    id = next
    return act(async () => hook.rerender({ id: next }))
  }
  await update()
  return { ...hook, layout, update, onReveal }
}

const after = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms)
  })
const boxes = () => resizeMock.mock.calls.map(([, width, height]) => [width, height])
const hits = (call = -1) => resizeMock.mock.calls.at(call)![3]

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers()
  reduceMotion = false
  resizeMock.mockResolvedValue({ placement: "above" })
  revealMock.mockResolvedValue(undefined)
  finishMock.mockResolvedValue(undefined)
  jest.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe("what the window is given", () => {
  it("is the widest state hovering can reach, with room for the shadow", async () => {
    await toolbar()
    expect(resizeMock).toHaveBeenCalledWith("candidate-1", 320 + 40, 40 + 40, [
      { x: 80, y: 20, width: 200, height: 40 },
    ])
  })

  it("is the content itself once that is wider", async () => {
    const { layout, update } = await toolbar()
    layout.shell({ width: 500, height: 240 })
    await update()
    expect(boxes().at(-1)).toEqual([540, 280])
  })

  it("is nothing until there is something to measure", async () => {
    const { layout, update } = await toolbar(null)
    layout.capsule({ width: 0, height: 0 })
    await update("candidate-1")
    expect(resizeMock).not.toHaveBeenCalled()
    layout.capsule({})
    await update()
    expect(resizeMock).toHaveBeenCalledTimes(1)
  })

  it("counts an open menu as inside, on its own rect, only while it is open", async () => {
    const { layout, update } = await toolbar()
    const menu = { width: 160, height: 120, left: 40, top: 148 }
    layout.panel(menu)
    await update()
    expect(hits()).toEqual([
      { x: 80, y: 20, width: 200, height: 40 },
      { x: 40, y: 148, width: 160, height: 120 },
    ])
    layout.panel(null)
    await update()
    expect(hits()).toHaveLength(1)
  })
})

describe("hovering (ST84)", () => {
  it("asks for the resting place once, whatever the animation is doing", async () => {
    const { layout, update, result } = await toolbar()
    resizeMock.mockClear()

    layout.resting(300)
    await update()
    // Frames of the label opening: the capsule grows, its centre stays put.
    for (const width of [220, 250, 280, 300]) {
      layout.capsule({ width, left: 180 - width / 2 })
      act(() => result.current.remeasure())
    }
    await update()

    expect(resizeMock).toHaveBeenCalledTimes(1)
    expect(resizeMock).toHaveBeenCalledWith("candidate-1", 360, 80, [
      { x: 30, y: 20, width: 300, height: 40 },
    ])
    expect(revealMock).toHaveBeenCalledTimes(1)
  })

  it("measures the capsule itself when no row is showing", async () => {
    const { layout, update } = await toolbar()
    layout.resting(null)
    layout.capsule({ width: 260, left: 50 })
    await update()
    expect(hits()).toEqual([{ x: 50, y: 20, width: 260, height: 40 }])
  })
})

describe("growing and shrinking", () => {
  it("grows at once and shrinks after the collapse has played", async () => {
    const { layout, update } = await toolbar()
    layout.shell({ height: 200 })
    await update()
    expect(boxes().at(-1)).toEqual([360, 240])

    layout.shell({ height: 40 })
    await update()
    await after(219)
    expect(resizeMock).toHaveBeenCalledTimes(2)
    await after(1)
    expect(boxes().at(-1)).toEqual([360, 80])
  })

  it("forgets a shrink when the content grows back first", async () => {
    const { layout, update } = await toolbar()
    layout.shell({ height: 20 })
    await update()
    layout.shell({ height: 300 })
    await update()
    await after(500)
    expect(boxes()).toEqual([
      [360, 80],
      [360, 340],
    ])
  })

  it("does not wait under reduced motion", async () => {
    reduceMotion = true
    const { layout, update } = await toolbar()
    layout.shell({ height: 20 })
    await update()
    expect(boxes().at(-1)).toEqual([360, 60])
  })

  it("does nothing more once it is gone", async () => {
    const { layout, update, unmount } = await toolbar()
    layout.shell({ height: 20 })
    await update()
    unmount()
    await after(500)
    expect(resizeMock).toHaveBeenCalledTimes(1)
  })
})

describe("showing the window", () => {
  it("waits for the layout the placement leads to, and happens once", async () => {
    resizeMock.mockResolvedValue({ placement: "below" })
    let layoutBelow = () => {}
    resizeMock.mockImplementationOnce(async () => {
      layoutBelow()
      return { placement: "below" }
    })
    const { layout, update, result, onReveal } = await toolbar(null)
    // Flipping under the selection moves the capsule inside its own window.
    layoutBelow = () => layout.capsule({ top: 24 })
    await update("candidate-1")

    expect(result.current.placement).toBe("below")
    expect(resizeMock).toHaveBeenCalledTimes(2)
    expect(hits()).toEqual([{ x: 80, y: 24, width: 200, height: 40 }])
    expect(revealMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      resizeMock.mock.invocationCallOrder[1]
    )
    expect(onReveal).toHaveBeenCalledTimes(1)
    expect(result.current.shown).toBe(true)

    layout.panel({ width: 160, height: 120, left: 40, top: 148 })
    await update()
    expect(revealMock).toHaveBeenCalledTimes(1)
  })

  it("is placed again for the next selection, even with the same content", async () => {
    const { update, result } = await toolbar()
    let place!: (value: { placement: string }) => void
    resizeMock.mockReturnValueOnce(new Promise((resolve) => (place = resolve)))
    await update("candidate-2")
    expect(resizeMock).toHaveBeenLastCalledWith("candidate-2", 360, 80, expect.anything())
    expect(result.current.shown).toBe(false)
    expect(revealMock).toHaveBeenCalledTimes(1)
    await act(async () => place({ placement: "above" }))
    expect(revealMock).toHaveBeenLastCalledWith("candidate-2")
    expect(result.current.shown).toBe(true)
  })

  it("never shows a selection that was dismissed while it was being placed", async () => {
    let place!: (value: { placement: string }) => void
    resizeMock.mockReturnValueOnce(new Promise((resolve) => (place = resolve)))
    const { update } = await toolbar()
    await update(null)
    await act(async () => place({ placement: "above" }))
    expect(revealMock).not.toHaveBeenCalled()
  })

  it("puts back what an overtaken call changed", async () => {
    const { layout, update } = await toolbar()
    let place!: (value: { placement: string }) => void
    resizeMock.mockReturnValueOnce(new Promise((resolve) => (place = resolve)))
    layout.shell({ height: 200 })
    await update()
    layout.shell({ height: 40 })
    await update()
    await act(async () => place({ placement: "above" }))
    await after(220)
    expect(boxes()).toEqual([
      [360, 80],
      [360, 240],
      [360, 80],
    ])
  })
})

describe("a native call that fails (ST55)", () => {
  it("is tried again, and the toolbar still appears", async () => {
    resizeMock.mockRejectedValueOnce(new Error("no window"))
    revealMock.mockRejectedValueOnce(new Error("no panel"))
    const { result } = await toolbar()
    expect(result.current.shown).toBe(false)
    await after(150)
    await after(150)
    expect(resizeMock).toHaveBeenCalledTimes(2)
    expect(revealMock).toHaveBeenCalledTimes(2)
    expect(result.current.shown).toBe(true)
    expect(finishMock).not.toHaveBeenCalled()
  })

  it.each([
    ["sizing", resizeMock],
    ["showing", revealMock],
  ])("ends the selection when %s keeps failing, instead of leaving it unseen", async (_, mock) => {
    mock.mockRejectedValue(new Error("no window"))
    const { result, update } = await toolbar()
    await after(150)
    await after(300)
    expect(mock).toHaveBeenCalledTimes(3)
    expect(finishMock).toHaveBeenCalledTimes(1)
    expect(finishMock).toHaveBeenCalledWith("candidate-1")
    expect(result.current.shown).toBe(false)

    // The next one starts over.
    mock.mockResolvedValue({ placement: "above" })
    await update("candidate-2")
    expect(result.current.shown).toBe(true)
  })

  it("keeps a toolbar that is already up", async () => {
    const { layout, update, result } = await toolbar()
    resizeMock.mockRejectedValue(new Error("no window"))
    layout.shell({ height: 200 })
    await update()
    await after(1_000)
    expect(finishMock).not.toHaveBeenCalled()
    expect(result.current.shown).toBe(true)
  })
})

it("follows the window being resized by the system", async () => {
  const { layout } = await toolbar()
  layout.capsule({ left: 100 })
  await act(async () => void window.dispatchEvent(new Event("resize")))
  expect(hits()).toEqual([{ x: 100, y: 20, width: 200, height: 40 }])
})

it("watches the elements that are there now, and lets go of the others", async () => {
  const watched = new Set<Element>()
  let changed = () => {}
  class FakeResizeObserver {
    constructor(callback: () => void) {
      changed = callback
    }
    observe = (node: Element) => void watched.add(node)
    unobserve = (node: Element) => void watched.delete(node)
    disconnect = () => watched.clear()
  }
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = FakeResizeObserver as never
  try {
    const { layout, update, result, unmount } = await toolbar()
    const capsule = result.current.capsuleRef.current!
    expect(watched).toContain(capsule)
    layout.capsule({ width: 260 })
    layout.resting(null)
    await update()
    expect(watched).not.toContain(capsule)
    expect(watched.size).toBe(3)

    layout.shell({ height: 90 })
    await act(async () => changed())
    expect(boxes().at(-1)).toEqual([360, 130])
    unmount()
    expect(watched.size).toBe(0)
  } finally {
    globalThis.ResizeObserver = original
  }
})
