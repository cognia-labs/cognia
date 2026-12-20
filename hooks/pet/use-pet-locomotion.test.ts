import { act, renderHook } from "@testing-library/react"
import { usePetLocomotion, type PetLocomotionIo } from "./use-pet-locomotion"

jest.mock("@/lib/tauri/pet-window", () => ({
  getPetWorkArea: jest.fn(),
  setPetWindowPosition: jest.fn(),
}))

const AREA = { x: 0, y: 0, width: 1000, height: 800, scaleFactor: 1 }

function fakeIo(area: typeof AREA | null = AREA) {
  let clock = 0
  const frames: Array<() => void> = []
  const io: PetLocomotionIo & { positions: Array<[number, number]> } = {
    positions: [],
    getWorkArea: jest.fn(async () => area),
    setPosition: jest.fn(async (x: number, y: number) => {
      io.positions.push([x, y])
      return true
    }),
    now: () => clock,
    raf: (cb) => {
      frames.push(cb)
      return frames.length
    },
    caf: jest.fn(),
  }
  /** Run frames 16 ms apart until none is scheduled (or a cap). */
  const runFrames = (cap = 2000) => {
    for (let i = 0; i < cap && frames.length > 0; i++) {
      clock += 16
      frames.shift()!()
    }
  }
  return { io, runFrames, pending: () => frames.length }
}

describe("usePetLocomotion", () => {
  it("throws the window, lands it on the floor and reports the landing", async () => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const onLand = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, onLand, io })
    )
    await act(async () => {
      result.current.beginThrow(300, 100, -900, -400)
      await Promise.resolve()
    })
    expect(result.current.locomotion).toEqual({ mode: "falling", facing: "left" })
    act(() => runFrames())
    // Window height 160 + 160 chrome = 320, so the floor top is 800 - 320.
    expect(onSettle).toHaveBeenCalledWith(expect.any(Number), 480)
    expect(onLand).toHaveBeenCalledTimes(1)
    expect(result.current.locomotion).toEqual({ mode: "resting", facing: "left" })
    const [lastX, lastY] = io.positions.at(-1)!
    expect(lastY).toBe(480)
    expect(lastX).toBeGreaterThanOrEqual(0)
    expect(lastX).toBeLessThanOrEqual(1000 - 256)
  })

  it("only places the window under reduced motion", () => {
    const { io } = fakeIo()
    const onSettle = jest.fn()
    const onLand = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: false, petSize: 160, onSettle, onLand, io })
    )
    act(() => result.current.beginThrow(10.4, 20.6, 2000, 0))
    expect(io.setPosition).toHaveBeenCalledWith(10, 21)
    expect(onSettle).toHaveBeenCalledWith(10, 21)
    expect(onLand).not.toHaveBeenCalled()
    expect(io.getWorkArea).not.toHaveBeenCalled()
  })

  it("places the window where it was let go when the work area is unknown", async () => {
    const { io } = fakeIo(null)
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, io })
    )
    await act(async () => {
      result.current.beginThrow(50, 60, 900, 0)
      await Promise.resolve()
    })
    expect(onSettle).toHaveBeenCalledWith(50, 60)
  })

  it("stops a throw in flight when it is cancelled", async () => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, io })
    )
    await act(async () => {
      result.current.beginThrow(300, 100, 0, 0)
      await Promise.resolve()
    })
    act(() => result.current.cancelThrow())
    const moves = io.positions.length
    act(() => runFrames())
    expect(io.positions).toHaveLength(moves)
    expect(onSettle).not.toHaveBeenCalled()
    expect(result.current.locomotion.mode).toBe("resting")
  })

  it("lets a new throw replace one whose work area has not answered", async () => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, io })
    )
    await act(async () => {
      result.current.beginThrow(100, 100, 0, 0)
      result.current.beginThrow(600, 100, 0, 0)
      await Promise.resolve()
    })
    act(() => runFrames())
    expect(onSettle).toHaveBeenCalledTimes(1)
    expect(onSettle).toHaveBeenCalledWith(600, 480)
  })
})
