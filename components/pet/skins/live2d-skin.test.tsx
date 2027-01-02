import { act, render, screen, waitFor } from "@testing-library/react"
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"
import { getWindowRole } from "@/lib/platform/window-role"

jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: jest.fn(() => "web") }))

// The lazy canvas is replaced with a probe that can optionally throw (sync error
// boundary path) or report a typed code through `onError` (async load-failure
// path). Either degrades to the SVG fallback.
let canvasShouldThrow = false
let canvasErrorCode: string | null = null
const canvasProps = jest.fn()
jest.mock("./live2d/live2d-canvas", () => {
  const ReactActual = jest.requireActual("react") as typeof import("react")
  function MockLive2dCanvas(props: { modelId: string; onError?: (code: string) => void }) {
    // Fire onError asynchronously like the real canvas (it reports only after
    // awaiting the DB row + engine init), so it never races the boundary's
    // mount-time reset effect.
    ReactActual.useEffect(() => {
      if (!canvasErrorCode) return
      const id = setTimeout(() => props.onError?.(canvasErrorCode!), 0)
      return () => clearTimeout(id)
    }, [props])
    if (canvasShouldThrow) throw new Error("boom")
    canvasProps(props)
    return <div data-testid="live2d-canvas">{props.modelId}</div>
  }
  return { __esModule: true, default: MockLive2dCanvas }
})

// The SVG skin needs a fully-populated bones object; here we only care that the
// fallback path renders, so stub it with the same root marker the real one uses.
jest.mock("./svg-skin", () => ({
  svgSkin: { id: "svg", render: () => <div data-pet-skin-root="svg" /> },
}))

import { live2dSkin } from "./live2d-skin"

const baseProps = {
  bones: {} as PetBones,
  state: "idle" as const,
  oneShot: null,
  reducedMotion: false,
  size: 96,
  selection: { skinId: "live2d", modelId: "m1" } as const,
}

beforeEach(() => {
  resetPetSkinRuntimeForTests()
  canvasShouldThrow = false
  canvasErrorCode = null
  canvasProps.mockClear()
})

describe("live2dSkin", () => {
  it("keeps accepting main-window retries while showing the fallback", async () => {
    const original = globalThis.BroadcastChannel
    const channel = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: jest.fn(),
      close: jest.fn(),
    }
    globalThis.BroadcastChannel = jest.fn(() => channel) as unknown as typeof BroadcastChannel
    jest.mocked(getWindowRole).mockReturnValue("overlay")
    const metadata = (session: string) =>
      channel.onmessage?.({
        data: {
          v: 1,
          t: "metadata",
          modelId: "m1",
          session,
          row: {
            id: "m1",
            name: "demo",
            source: "import",
            settingsPath: "demo.model3.json",
            motionGroups: [],
            expressionIds: [],
            createdAt: 0,
            totalBytes: 2,
          },
        },
      })
    canvasErrorCode = "engineFailed"
    const { unmount } = render(<>{live2dSkin.render(baseProps)}</>)
    try {
      expect(channel.postMessage).toHaveBeenCalledWith({ v: 1, t: "hello" })
      act(() => metadata("initial"))
      await waitFor(() =>
        expect(getPetSkinRuntime().assetDiagnostic("live2d:m1")?.code).toBe("runtimeUnavailable")
      )
      expect(channel.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ t: "outcome", session: "initial", outcome: "runtimeUnavailable" })
      )
      expect(channel.close).not.toHaveBeenCalled()
      canvasErrorCode = null
      act(() => metadata("initial"))
      expect(screen.queryByTestId("live2d-canvas")).toBeNull()
      act(() => metadata("replacement"))
      expect(await screen.findByTestId("live2d-canvas")).toHaveTextContent("m1")
    } finally {
      unmount()
      await Promise.resolve()
      globalThis.BroadcastChannel = original
      jest.mocked(getWindowRole).mockReturnValue("web")
    }
    expect(channel.close).toHaveBeenCalledTimes(1)
  })

  it("has the live2d id", () => {
    expect(live2dSkin.id).toBe("live2d")
  })

  it("renders the lazy canvas when an active model exists", async () => {
    render(<>{live2dSkin.render(baseProps)}</>)
    await waitFor(() => expect(screen.getByTestId("live2d-canvas")).toHaveTextContent("m1"))
  })

  it("renders the SVG fallback when there is no active model", () => {
    const { container } = render(
      <>{live2dSkin.render({ ...baseProps, selection: { skinId: "svg" } })}</>
    )
    expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    expect(screen.queryByTestId("live2d-canvas")).toBeNull()
  })

  it("forwards governed render props to the canvas", async () => {
    const lookTarget = { x: 0.4, y: -0.2, updatedAt: 1, source: "window" as const }
    render(
      <>
        {live2dSkin.render({
          ...baseProps,
          lowPower: true,
          speaking: true,
          held: true,
          paused: false,
          lookTarget,
        })}
      </>
    )
    await waitFor(() =>
      expect(canvasProps).toHaveBeenCalledWith(
        expect.objectContaining({
          modelId: "m1",
          lowPower: true,
          speaking: true,
          held: true,
          paused: false,
          lookTarget,
        })
      )
    )
    expect(screen.getByTestId("live2d-canvas").parentElement).toHaveAttribute(
      "data-pet-held",
      "true"
    )
    expect(screen.getByTestId("live2d-canvas").parentElement?.style.transform).toBe("")
  })

  it("degrades to the SVG fallback when the canvas throws", async () => {
    canvasShouldThrow = true
    // Silence the expected React error-boundary console noise.
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const { container } = render(<>{live2dSkin.render(baseProps)}</>)
    await waitFor(() =>
      expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    )
    spy.mockRestore()
  })

  it("degrades to the SVG fallback when the canvas reports an async load error", async () => {
    canvasErrorCode = "modelFailed"
    const { container } = render(<>{live2dSkin.render(baseProps)}</>)
    await waitFor(() => {
      expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
      expect(screen.queryByTestId("live2d-canvas")).toBeNull()
    })
  })

  it("retries the canvas after switching to a different model", async () => {
    canvasErrorCode = "modelFailed"
    const { rerender, container } = render(<>{live2dSkin.render(baseProps)}</>)
    await waitFor(() =>
      expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    )
    // A new model clears the failure flag and mounts the canvas again.
    canvasErrorCode = null
    rerender(
      <>{live2dSkin.render({ ...baseProps, selection: { skinId: "live2d", modelId: "m2" } })}</>
    )
    await waitFor(() => expect(screen.getByTestId("live2d-canvas")).toHaveTextContent("m2"))
  })

  it("remounts a degraded canvas after a user-triggered runtime retry", async () => {
    canvasErrorCode = "modelFailed"
    const { container } = render(<>{live2dSkin.render(baseProps)}</>)
    await waitFor(() =>
      expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    )

    canvasErrorCode = null
    act(() => getPetSkinRuntime().retryAsset("live2d:m1"))
    await waitFor(() => expect(screen.getByTestId("live2d-canvas")).toHaveTextContent("m1"))
  })

  it("remounts a healthy canvas when its model asset session is replaced", async () => {
    render(<>{live2dSkin.render(baseProps)}</>)
    const previous = await screen.findByTestId("live2d-canvas")
    act(() => getPetSkinRuntime().retryAsset("live2d:m1"))
    await waitFor(() => expect(screen.getByTestId("live2d-canvas")).not.toBe(previous))
  })
})
