/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import type { RegionPickerSessionView } from "@/lib/tauri/region-picker"

const listeners = new Map<string, (payload: unknown) => void>()
const fetchFrameMock = jest.fn()
const readyMock = jest.fn()
const sessionMock = jest.fn()
const followMock = jest.fn()
const releaseMock = jest.fn()

jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  listenRegionPickerSession: async (handler: (payload: unknown) => void) => {
    listeners.set("session", handler)
    return () => listeners.delete("session")
  },
  listenRegionPickerEnded: async (handler: (payload: unknown) => void) => {
    listeners.set("ended", handler)
    return () => listeners.delete("ended")
  },
  fetchRegionPickerFrame: (...args: unknown[]) => fetchFrameMock(...args),
  regionPickerOverlayReady: (...args: unknown[]) => readyMock(...args),
  getRegionPickerSession: () => sessionMock(),
  regionPickerFollowCursor: (...args: unknown[]) => followMock(...args),
  releaseRegionPicker: (...args: unknown[]) => releaseMock(...args),
}))

import { useRegionPickerSession } from "./use-region-picker-session"

function view(sessionId: string, displayGeneration = 1): RegionPickerSessionView {
  return {
    sessionId,
    displayGeneration,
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
    windows: [],
    elementSnap: true,
    frameMime: "image/png",
  }
}

let urls = 0
const revoked: string[] = []
const decodeMock = jest.fn()

beforeAll(() => {
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => `blob:frame-${++urls}`,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: (url: string) => revoked.push(url),
  })
  Object.defineProperty(HTMLImageElement.prototype, "decode", {
    configurable: true,
    value: () => decodeMock(),
  })
})

beforeEach(() => {
  listeners.clear()
  revoked.length = 0
  for (const mock of [fetchFrameMock, readyMock, sessionMock, followMock, releaseMock, decodeMock]) {
    mock.mockReset()
  }
  fetchFrameMock.mockResolvedValue(new ArrayBuffer(8))
  readyMock.mockResolvedValue(undefined)
  sessionMock.mockResolvedValue(null)
  followMock.mockResolvedValue(null)
  releaseMock.mockResolvedValue(undefined)
  decodeMock.mockResolvedValue(undefined)
})

async function mounted() {
  const hook = renderHook(() => useRegionPickerSession())
  await waitFor(() => expect(listeners.has("session") && listeners.has("ended")).toBe(true))
  return hook
}

describe("useRegionPickerSession", () => {
  it("marks the document as the region picker while mounted", async () => {
    const { unmount } = await mounted()
    expect(document.documentElement).toHaveAttribute("data-region-picker", "true")
    unmount()
    expect(document.documentElement).not.toHaveAttribute("data-region-picker")
  })

  it("decodes the frame before asking the host to reveal the overlay", async () => {
    let decoded: () => void = () => {}
    decodeMock.mockReturnValue(new Promise<void>((resolve) => (decoded = resolve)))
    const { result } = await mounted()

    act(() => listeners.get("session")!(view("s1")))
    await waitFor(() => expect(fetchFrameMock).toHaveBeenCalledWith("s1", 1))
    expect(readyMock).not.toHaveBeenCalled()
    expect(result.current.frame).toBeNull()

    await act(async () => decoded())
    await waitFor(() => expect(readyMock).toHaveBeenCalledWith("s1", 1))
    expect(result.current.frame?.view.sessionId).toBe("s1")
    expect(result.current.frame?.url).toMatch(/^blob:frame-/)
  })

  it("catches up on a session that started before it listened, without fetching it twice", async () => {
    sessionMock.mockResolvedValue(view("s1"))
    await mounted()
    await waitFor(() => expect(readyMock).toHaveBeenCalledWith("s1", 1))
    act(() => listeners.get("session")!(view("s1")))
    await act(async () => {})
    expect(fetchFrameMock).toHaveBeenCalledTimes(1)
  })

  it("swaps to a re-frozen display and frees the old frame", async () => {
    const { result } = await mounted()
    act(() => listeners.get("session")!(view("s1", 1)))
    await waitFor(() => expect(result.current.frame?.view.displayGeneration).toBe(1))
    const first = result.current.frame!.url

    act(() => listeners.get("session")!(view("s1", 2)))
    await waitFor(() => expect(result.current.frame?.view.displayGeneration).toBe(2))
    expect(revoked).toContain(first)
    expect(readyMock).toHaveBeenLastCalledWith("s1", 2)
  })

  it("does not reveal for a frame the host says went stale", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    fetchFrameMock.mockRejectedValue({ code: "stale" })
    const { result } = await mounted()
    act(() => listeners.get("session")!(view("s1")))
    await waitFor(() => expect(fetchFrameMock).toHaveBeenCalled())
    await act(async () => {})
    expect(result.current.frame).toBeNull()
    expect(readyMock).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("reports the end of its own session only, and releases it once", async () => {
    const { result } = await mounted()
    act(() => listeners.get("session")!(view("s1")))
    await waitFor(() => expect(result.current.frame).not.toBeNull())

    act(() =>
      listeners.get("ended")!({ sessionId: "other", source: "composer", reason: "cancelled", error: null })
    )
    expect(result.current.ended).toBeNull()

    const notice = { sessionId: "s1", source: "composer", reason: "completed", error: null }
    act(() => listeners.get("ended")!(notice))
    expect(result.current.ended).toEqual(notice)
    // The frame stays painted until the release, so nothing shows through
    // while a press is still being swallowed.
    expect(result.current.frame).not.toBeNull()

    act(() => result.current.release())
    expect(releaseMock).toHaveBeenCalledWith("s1")
    expect(result.current.frame).toBeNull()
    expect(result.current.ended).toBeNull()
    act(() => result.current.release())
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it("follows the cursor to another display and loads its frame", async () => {
    const { result } = await mounted()
    act(() => listeners.get("session")!(view("s1", 1)))
    await waitFor(() => expect(result.current.frame).not.toBeNull())

    followMock.mockResolvedValue(view("s1", 2))
    act(() => result.current.followCursor())
    await waitFor(() => expect(result.current.frame?.view.displayGeneration).toBe(2))
    expect(followMock).toHaveBeenCalledWith("s1")
  })

  it("does not follow the cursor before any session", async () => {
    const { result } = await mounted()
    act(() => result.current.followCursor())
    expect(followMock).not.toHaveBeenCalled()
  })
})
