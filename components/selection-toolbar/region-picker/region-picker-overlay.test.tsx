/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import type { RegionPickerEndedNotice, RegionPickerSessionView } from "@/lib/tauri/region-picker"

const hitTestMock = jest.fn()
const confirmMock = jest.fn()
const cancelMock = jest.fn()

jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  regionPickerHitTest: (...args: unknown[]) => hitTestMock(...args),
  confirmRegionPicker: (...args: unknown[]) => confirmMock(...args),
  cancelRegionPickerFromOverlay: (...args: unknown[]) => cancelMock(...args),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

// The strip's size decides only where it goes; measure it as 300×40.
jest.mock("@/hooks/use-element-axis-size", () => ({
  useElementAxisSize: (el: HTMLElement | null, axis: "width" | "height") =>
    el ? (axis === "width" ? 300 : 40) : 0,
}))

const sessionHookMock = jest.fn()
jest.mock("./use-region-picker-session", () => ({
  useRegionPickerSession: () => sessionHookMock(),
}))

import { RegionPickerOverlay, RegionPickerStage } from "./region-picker-overlay"

function sessionView(overrides: Partial<RegionPickerSessionView> = {}): RegionPickerSessionView {
  return {
    sessionId: "s1",
    displayGeneration: 1,
    source: "composer",
    display: {
      id: "d1",
      cssWidth: 1000,
      cssHeight: 800,
      pixelWidth: 2000,
      pixelHeight: 1600,
      desktopBounds: { x: 0, y: 0, width: 1000, height: 800 },
      cssPerDesktopUnit: 1,
    },
    windows: [
      {
        id: "w1",
        rect: { x: 100, y: 100, width: 400, height: 300 },
        selectable: true,
        appName: "Safari",
      },
      {
        id: "own",
        rect: { x: 600, y: 100, width: 200, height: 200 },
        selectable: false,
        appName: null,
      },
    ],
    elementSnap: true,
    frameMime: "image/png",
    ...overrides,
  }
}

function renderStage(
  options: {
    view?: RegionPickerSessionView
    ended?: RegionPickerEndedNotice | null
    onRelease?: jest.Mock
    onFollowCursor?: jest.Mock
  } = {}
) {
  const onRelease = options.onRelease ?? jest.fn()
  const onFollowCursor = options.onFollowCursor ?? jest.fn()
  const frame = { view: options.view ?? sessionView(), url: "blob:frame" }
  const utils = render(
    <RegionPickerStage
      frame={frame}
      ended={options.ended ?? null}
      onRelease={onRelease}
      onFollowCursor={onFollowCursor}
    />
  )
  const stage = screen.getByTestId("region-picker-stage")
  const rerenderEnded = (ended: RegionPickerEndedNotice | null) =>
    utils.rerender(
      <RegionPickerStage
        frame={frame}
        ended={ended}
        onRelease={onRelease}
        onFollowCursor={onFollowCursor}
      />
    )
  return { ...utils, stage, onRelease, onFollowCursor, rerenderEnded }
}

const ended: RegionPickerEndedNotice = {
  sessionId: "s1",
  source: "composer",
  reason: "completed",
  error: null,
}

function cutout() {
  const el = screen.queryByTestId("region-picker-cutout") as HTMLElement | null
  if (!el) return null
  return {
    x: parseFloat(el.style.left),
    y: parseFloat(el.style.top),
    width: parseFloat(el.style.width),
    height: parseFloat(el.style.height),
  }
}

function click(stage: HTMLElement, x: number, y: number) {
  fireEvent.pointerDown(stage, { clientX: x, clientY: y, button: 0, pointerId: 1 })
  fireEvent.pointerUp(stage, { clientX: x, clientY: y, button: 0, pointerId: 1 })
}

beforeEach(() => {
  hitTestMock.mockReset()
  confirmMock.mockReset()
  cancelMock.mockReset()
  hitTestMock.mockReturnValue(new Promise(() => {}))
  confirmMock.mockResolvedValue(undefined)
  cancelMock.mockResolvedValue(undefined)
})

describe("framing an area of a background window", () => {
  const view = sessionView({ source: "windowArea" })

  it("says only the position is kept and offers no picture or reference", () => {
    const { stage } = renderStage({ view })
    expect(screen.getByRole("status")).toHaveTextContent("hint.windowArea")
    fireEvent.pointerMove(stage, { clientX: 200, clientY: 200 })
    click(stage, 200, 200)
    expect(screen.queryByText("toolbar.addImage")).toBeNull()
    expect(screen.queryByText("toolbar.addWindowReference")).toBeNull()
    fireEvent.click(screen.getByText("toolbar.useArea"))
    expect(confirmMock).toHaveBeenCalledWith({
      sessionId: "s1",
      displayGeneration: 1,
      action: "area",
      rect: { x: 100, y: 100, width: 400, height: 300 },
    })
  })

  it("confirms the area with Enter too", () => {
    const { stage } = renderStage({ view })
    fireEvent.pointerMove(stage, { clientX: 200, clientY: 200 })
    click(stage, 200, 200)
    fireEvent.keyDown(window, { key: "Enter" })
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ action: "area" }))
  })
})

describe("RegionPickerOverlay", () => {
  it("draws nothing until a frozen frame is decoded", () => {
    sessionHookMock.mockReturnValue({
      frame: null,
      ended: null,
      followCursor: jest.fn(),
      release: jest.fn(),
    })
    const { container } = render(<RegionPickerOverlay />)
    expect(container).toBeEmptyDOMElement()
  })

  it("draws the stage over the decoded frame", () => {
    sessionHookMock.mockReturnValue({
      frame: { view: sessionView(), url: "blob:frame" },
      ended: null,
      followCursor: jest.fn(),
      release: jest.fn(),
    })
    render(<RegionPickerOverlay />)
    const stage = screen.getByTestId("region-picker-stage")
    expect(stage.style.backgroundImage).toContain("blob:frame")
    expect(stage.style.width).toBe("1000px")
    expect(stage.style.height).toBe("800px")
  })
})

describe("RegionPickerStage", () => {
  it("highlights the window under the pointer at once and asks the host for the control", async () => {
    let answer: (reply: unknown) => void = () => {}
    hitTestMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { stage } = renderStage()

    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    expect(cutout()).toEqual({ x: 100, y: 100, width: 400, height: 300 })
    expect(hitTestMock).toHaveBeenCalledWith("s1", 1, 1, { x: 150, y: 150 })

    await act(async () =>
      answer({
        kind: "element",
        seq: 1,
        displayGeneration: 1,
        rect: { x: 140, y: 140, width: 60, height: 24 },
        role: "AXButton",
        name: "Submit",
        appName: "Safari",
      })
    )
    expect(cutout()).toEqual({ x: 140, y: 140, width: 60, height: 24 })
    expect(screen.getByText("Safari · Submit")).toBeInTheDocument()
  })

  it("keeps the control highlight while the pointer stays on it", async () => {
    hitTestMock
      .mockResolvedValueOnce({
        kind: "element",
        seq: 1,
        displayGeneration: 1,
        rect: { x: 140, y: 140, width: 60, height: 24 },
        role: null,
        name: "Submit",
        appName: "Safari",
      })
      .mockReturnValue(new Promise(() => {}))
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    await waitFor(() => expect(cutout()).toEqual({ x: 140, y: 140, width: 60, height: 24 }))
    fireEvent.pointerMove(stage, { clientX: 160, clientY: 150 })
    expect(cutout()).toEqual({ x: 140, y: 140, width: 60, height: 24 })
  })

  it("does not snap through Cognia's own window, and dims everything over the desktop", () => {
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 650, clientY: 150 })
    expect(cutout()).toBeNull()
    fireEvent.pointerMove(stage, { clientX: 900, clientY: 700 })
    expect(cutout()).toBeNull()
    expect(hitTestMock).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("hint.wholeDisplay")
  })

  it("adds the snapped window's image", async () => {
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    click(stage, 150, 150)
    expect(stage).toHaveAttribute("data-phase", "adjusting")

    fireEvent.click(screen.getByText("toolbar.addImage"))
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith({
        sessionId: "s1",
        displayGeneration: 1,
        action: "image",
        rect: { x: 100, y: 100, width: 400, height: 300 },
      })
    )
  })

  it("adds the snapped target as a reference with where and what was highlighted", async () => {
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    click(stage, 150, 150)
    fireEvent.click(screen.getByText("toolbar.addWindowReference"))
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith({
        sessionId: "s1",
        displayGeneration: 1,
        action: "elementRef",
        rect: { x: 100, y: 100, width: 400, height: 300 },
        anchor: { x: 150, y: 150 },
        target: "window",
        expected: { x: 100, y: 100, width: 400, height: 300 },
      })
    )
  })

  it("offers no reference for a free drag", () => {
    const { stage } = renderStage()
    fireEvent.pointerDown(stage, { clientX: 10, clientY: 10, button: 0, pointerId: 1 })
    fireEvent.pointerMove(stage, { clientX: 210, clientY: 110 })
    fireEvent.pointerUp(stage, { clientX: 210, clientY: 110, button: 0, pointerId: 1 })
    expect(stage).toHaveAttribute("data-phase", "adjusting")
    expect(cutout()).toEqual({ x: 10, y: 10, width: 200, height: 100 })
    expect(screen.queryByText("toolbar.addWindowReference")).toBeNull()
    expect(screen.queryByText("toolbar.addElementReference")).toBeNull()
    // 200×100 CSS pixels on a 2× display.
    expect(screen.getByText('size:{"width":400,"height":200}')).toBeInTheDocument()
  })

  it("offers no reference and asks no control questions without control snapping", () => {
    const { stage } = renderStage({ view: sessionView({ elementSnap: false }) })
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    expect(hitTestMock).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("hint.elementSnapOff")
    click(stage, 150, 150)
    expect(screen.queryByText("toolbar.addWindowReference")).toBeNull()
  })

  it("stays up with an explanation when the host refuses in a way the user can fix", async () => {
    confirmMock.mockRejectedValueOnce({ code: "targetChanged" })
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    click(stage, 150, 150)
    fireEvent.click(screen.getByText("toolbar.addWindowReference"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("errors.targetChanged"))
    expect(stage).toHaveAttribute("data-phase", "adjusting")
    expect(screen.getByText("toolbar.addImage").closest("button")).toBeEnabled()
  })

  it("confirms the image on Enter, once: the host's end notice follows", async () => {
    const { stage } = renderStage()
    click(stage, 900, 700)
    fireEvent.keyDown(window, { key: "Enter" })
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect(confirmMock.mock.calls[0]![0]).toMatchObject({
      action: "image",
      rect: { x: 0, y: 0, width: 1000, height: 800 },
    })
    // Locked until the session ends; a second confirmation never goes out.
    fireEvent.keyDown(window, { key: "Enter" })
    fireEvent.click(screen.getByText("toolbar.addImage"))
    await act(async () => {})
    expect(confirmMock).toHaveBeenCalledTimes(1)
  })

  it("confirms the image on a double click inside the selection", async () => {
    const { stage } = renderStage()
    click(stage, 900, 700)
    fireEvent.doubleClick(screen.getByTestId("region-picker-selection"))
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect(confirmMock.mock.calls[0]![0]).toMatchObject({ action: "image" })
  })

  it("nudges the selection with the arrow keys", () => {
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    click(stage, 150, 150)
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true })
    fireEvent.keyDown(window, { key: "ArrowDown" })
    expect(cutout()).toEqual({ x: 110, y: 101, width: 400, height: 300 })
  })

  it("resizes by a handle", () => {
    const { stage } = renderStage()
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 150 })
    click(stage, 150, 150)
    fireEvent.pointerDown(screen.getByTestId("region-picker-handle-se"), {
      clientX: 500,
      clientY: 400,
      button: 0,
      pointerId: 1,
    })
    fireEvent.pointerMove(stage, { clientX: 550, clientY: 450 })
    fireEvent.pointerUp(stage, { clientX: 550, clientY: 450, button: 0, pointerId: 1 })
    expect(cutout()).toEqual({ x: 100, y: 100, width: 450, height: 350 })
    // No longer the window it snapped to.
    expect(screen.queryByText("toolbar.addWindowReference")).toBeNull()
  })

  it("cancels on Escape, and on a right click before anything is selected", () => {
    const { stage } = renderStage()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(cancelMock).toHaveBeenCalledWith("s1")
    fireEvent.contextMenu(stage)
    expect(cancelMock).toHaveBeenCalledTimes(2)
  })

  it("goes back to hovering on a right click or Reselect", () => {
    const { stage } = renderStage()
    click(stage, 900, 700)
    fireEvent.contextMenu(stage)
    expect(stage).toHaveAttribute("data-phase", "hover")
    expect(cancelMock).not.toHaveBeenCalled()

    click(stage, 900, 700)
    fireEvent.click(screen.getByRole("button", { name: "toolbar.reselect" }))
    expect(stage).toHaveAttribute("data-phase", "hover")
  })

  it("follows the pointer to another display only before a press", () => {
    const { stage, onFollowCursor } = renderStage()
    fireEvent.pointerLeave(stage)
    expect(onFollowCursor).toHaveBeenCalledTimes(1)

    fireEvent.pointerDown(stage, { clientX: 10, clientY: 10, button: 0, pointerId: 1 })
    fireEvent.pointerLeave(stage)
    expect(onFollowCursor).toHaveBeenCalledTimes(1)
  })

  it("releases the window at once when the session ends with nothing held", () => {
    const { onRelease, rerenderEnded } = renderStage()
    rerenderEnded(ended)
    expect(onRelease).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("swallows a press the session ended under, and releases only when it lets go", () => {
    const { stage, onRelease, rerenderEnded } = renderStage()
    fireEvent.pointerDown(stage, { clientX: 10, clientY: 10, button: 0, pointerId: 1 })
    rerenderEnded({ ...ended, reason: "killSwitch" })
    expect(onRelease).not.toHaveBeenCalled()
    // The frame stays painted while the press is held.
    expect(stage.style.backgroundImage).toContain("blob:frame")

    fireEvent.pointerUp(stage, { clientX: 10, clientY: 10, button: 0, pointerId: 1 })
    expect(onRelease).toHaveBeenCalledTimes(1)
    expect(stage).toHaveAttribute("data-phase", "pressing")
  })
})
