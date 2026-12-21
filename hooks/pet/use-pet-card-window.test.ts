/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

type Handler<T> = (value: T) => void
const handlers: {
  pinned: Handler<boolean> | null
  appearance: Handler<unknown> | null
  visibility: Handler<boolean> | null
} = { pinned: null, appearance: null, visibility: null }
const stops = { pinned: jest.fn(), appearance: jest.fn(), visibility: jest.fn() }
let resolveState: ((value: unknown) => void) | null = null
const hidePetCard = jest.fn(async () => true)
const setPetCardPinned = jest.fn(async (_pinned: boolean) => true)

jest.mock("@/lib/tauri/pet-card-window", () => ({
  OPAQUE_PET_CARD_APPEARANCE: { material: "opaque", reduceTransparency: false },
  getPetCardWindowState: () =>
    new Promise((resolve) => {
      resolveState = resolve
    }),
  hidePetCard: () => hidePetCard(),
  setPetCardPinned: (pinned: boolean) => setPetCardPinned(pinned),
  onPetCardPinned: (handler: Handler<boolean>) => {
    handlers.pinned = handler
    return stops.pinned
  },
  onPetCardAppearance: (handler: Handler<unknown>) => {
    handlers.appearance = handler
    return stops.appearance
  },
  onPetCardVisibility: (handler: Handler<boolean>) => {
    handlers.visibility = handler
    return stops.visibility
  },
}))

import { usePetCardWindow } from "./use-pet-card-window"

const GLASS = { material: "liquidGlass", reduceTransparency: false }

beforeEach(() => {
  jest.clearAllMocks()
  resolveState = null
  handlers.pinned = handlers.appearance = handlers.visibility = null
})

function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, ...init })
  window.dispatchEvent(event)
  return event
}

describe("usePetCardWindow", () => {
  it("starts unpinned and opaque, then reads the window's state", async () => {
    const { result } = renderHook(() => usePetCardWindow())
    expect(result.current.pinned).toBe(false)
    expect(result.current.appearance.material).toBe("opaque")
    await act(async () => {
      resolveState?.({ pinned: true, appearance: GLASS })
    })
    expect(result.current.pinned).toBe(true)
    expect(result.current.appearance).toEqual(GLASS)
  })

  it("keeps an event that landed before the first read", async () => {
    const { result } = renderHook(() => usePetCardWindow())
    act(() => {
      handlers.pinned?.(true)
      handlers.appearance?.({ material: "mica", reduceTransparency: false })
    })
    await act(async () => {
      resolveState?.({ pinned: false, appearance: GLASS })
    })
    expect(result.current.pinned).toBe(true)
    expect(result.current.appearance.material).toBe("mica")
  })

  it("counts each time the card comes on screen", () => {
    const { result } = renderHook(() => usePetCardWindow())
    act(() => {
      handlers.visibility?.(true)
      handlers.visibility?.(false)
      handlers.visibility?.(true)
    })
    expect(result.current.shownCount).toBe(2)
  })

  it("pins at once and undoes a pin the window refused", async () => {
    const { result } = renderHook(() => usePetCardWindow())
    await act(async () => {
      result.current.setPinned(true)
    })
    expect(setPetCardPinned).toHaveBeenCalledWith(true)
    expect(result.current.pinned).toBe(true)
    setPetCardPinned.mockResolvedValueOnce(false)
    await act(async () => {
      result.current.setPinned(false)
    })
    expect(result.current.pinned).toBe(true)
  })

  it("collapses on Esc and on request", () => {
    const { result } = renderHook(() => usePetCardWindow())
    const event = press("Escape")
    expect(event.defaultPrevented).toBe(true)
    expect(hidePetCard).toHaveBeenCalledTimes(1)
    act(() => result.current.collapse())
    expect(hidePetCard).toHaveBeenCalledTimes(2)
  })

  it("leaves Esc to a menu that handled it, to an IME composition and to other keys", () => {
    renderHook(() => usePetCardWindow())
    const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    handled.preventDefault()
    window.dispatchEvent(handled)
    press("Escape", { isComposing: true })
    press("Enter")
    expect(hidePetCard).not.toHaveBeenCalled()
  })

  it("stops listening on unmount", () => {
    const { unmount } = renderHook(() => usePetCardWindow())
    unmount()
    expect(stops.pinned).toHaveBeenCalled()
    expect(stops.appearance).toHaveBeenCalled()
    expect(stops.visibility).toHaveBeenCalled()
    press("Escape")
    expect(hidePetCard).not.toHaveBeenCalled()
  })
})
