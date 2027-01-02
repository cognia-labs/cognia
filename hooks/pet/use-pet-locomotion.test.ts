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
  const runFrames = async (cap = 2000) => {
    for (let i = 0; i < cap && frames.length > 0; i++) {
      clock += 16
      frames.shift()!()
      await Promise.resolve()
    }
  }
  return { io, runFrames, pending: () => frames.length }
}

describe("usePetLocomotion", () => {
  it("does not adopt a newer reset generation when the throw follows a pending release", async () => {
    const { io, runFrames } = fakeIo()
    io.getWorkArea = jest.fn(async () => ({ ...AREA, positionGeneration: 4 }))
    io.setPosition = jest.fn().mockResolvedValue(false)
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 128, io, onSettle })
    )
    await act(async () => result.current.beginThrow(100, 100, 900, -700, 3))
    await act(() => runFrames())
    expect(io.setPosition).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), 3)
    expect(io.setPosition).toHaveBeenCalledTimes(1)
    expect(onSettle).not.toHaveBeenCalled()
  })

  it("ties every frame and landing to the generation that began the throw", async () => {
    const { io, runFrames } = fakeIo()
    io.getWorkArea = jest.fn(async () => ({ ...AREA, positionGeneration: 3 }))
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 128, io, onSettle })
    )
    await act(async () => result.current.beginThrow(100, 100, 900, -700, 3))
    await act(() => runFrames())
    const calls = jest.mocked(io.setPosition).mock.calls
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every(([, , generation]) => generation === 3)).toBe(true)
    expect(onSettle).toHaveBeenCalledWith(...io.positions.at(-1)!, 3)
  })

  it.each([
    { enabled: false, petSize: 128 },
    { enabled: true, petSize: 512 },
  ])("invalidates the old flight on changing to %o", async (next) => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const { result, rerender } = renderHook(
      (options) => usePetLocomotion({ ...options, io, onSettle }),
      { initialProps: { enabled: true, petSize: 128 } }
    )
    await act(async () => result.current.beginThrow(100, 100, -900, -700, 3))
    await act(() => runFrames(5))
    expect(io.positions).toHaveLength(5)
    rerender(next)
    await act(() => runFrames())
    expect(io.positions).toHaveLength(5)
    expect(onSettle).not.toHaveBeenCalled()
    expect(result.current.locomotion).toMatchObject({ mode: "resting", facing: "left" })
  })

  it("never persists a placement refused by the native window", async () => {
    const { io } = fakeIo()
    io.setPosition = jest.fn().mockResolvedValue(false)
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: false, petSize: 160, onSettle, io })
    )
    await act(async () => result.current.beginThrow(100, 100, 0, 0, 3))
    expect(onSettle).not.toHaveBeenCalled()
  })

  it("does not commit a landing acknowledged after a new grab", async () => {
    let acknowledge!: (moved: boolean) => void
    const { io, runFrames } = fakeIo()
    io.setPosition = jest.fn(() => new Promise<boolean>((resolve) => (acknowledge = resolve)))
    const onSettle = jest.fn()
    const onLand = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, onLand, io })
    )
    await act(async () => result.current.beginThrow(100, 480, 0, 0, 3))
    await act(() => runFrames(1))
    expect(io.setPosition).toHaveBeenCalledWith(100, 480, 3)
    act(() => result.current.cancelThrow())
    await act(async () => acknowledge(true))
    expect(onSettle).not.toHaveBeenCalled()
    expect(onLand).not.toHaveBeenCalled()
  })

  it("keeps the same CSS trajectory across DPI and stops at the visible ceiling", async () => {
    async function path(scaleFactor: number) {
      const { io, runFrames } = fakeIo({
        ...AREA,
        width: 1000 * scaleFactor,
        height: 800 * scaleFactor,
        scaleFactor,
      })
      const { result, unmount } = renderHook(() =>
        usePetLocomotion({ enabled: true, petSize: 160, io })
      )
      await act(async () =>
        result.current.beginThrow(300 * scaleFactor, 200 * scaleFactor, 0, -2400, 3)
      )
      await act(() => runFrames())
      unmount()
      return io.positions.map(([, y]) => y / scaleFactor)
    }
    const regular = await path(1)
    const scaled = await path(2)
    expect(Math.min(...regular)).toBe(-160)
    expect(Math.min(...scaled)).toBe(-160)
    for (let i = 0; i < 30; i++) expect(Math.abs(regular[i] - scaled[i])).toBeLessThanOrEqual(0.5)
    expect(scaled.at(-1)).toBe(480)
  })

  it("throws the window, lands it on the floor and reports the landing", async () => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const onLand = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, onLand, io })
    )
    await act(async () => {
      result.current.beginThrow(300, 100, -900, -400, 3)
      await Promise.resolve()
    })
    expect(result.current.locomotion).toEqual({ mode: "falling", facing: "left" })
    await act(() => runFrames())
    // Window height 160 + 160 chrome = 320, so the floor top is 800 - 320.
    expect(onSettle).toHaveBeenCalledWith(expect.any(Number), 480, 3)
    expect(onLand).toHaveBeenCalledTimes(1)
    expect(result.current.locomotion).toEqual({ mode: "resting", facing: "left" })
    const [lastX, lastY] = io.positions.at(-1)!
    expect(lastY).toBe(480)
    expect(lastX).toBeGreaterThanOrEqual(0)
    expect(lastX).toBeLessThanOrEqual(1000 - 256)
  })

  it("only places the window under reduced motion", async () => {
    const { io } = fakeIo()
    const onSettle = jest.fn()
    const onLand = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: false, petSize: 160, onSettle, onLand, io })
    )
    await act(async () => result.current.beginThrow(10.4, 20.6, 2000, 0, 3))
    expect(io.setPosition).toHaveBeenCalledWith(10, 21, 3)
    expect(onSettle).toHaveBeenCalledWith(10, 21, 3)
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
      result.current.beginThrow(50, 60, 900, 0, 3)
      await Promise.resolve()
    })
    expect(onSettle).toHaveBeenCalledWith(50, 60, 3)
  })

  it("stops a throw in flight when it is cancelled", async () => {
    const { io, runFrames } = fakeIo()
    const onSettle = jest.fn()
    const { result } = renderHook(() =>
      usePetLocomotion({ enabled: true, petSize: 160, onSettle, io })
    )
    await act(async () => {
      result.current.beginThrow(300, 100, 0, 0, 3)
      await Promise.resolve()
    })
    act(() => result.current.cancelThrow())
    const moves = io.positions.length
    await act(() => runFrames())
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
      result.current.beginThrow(100, 100, 0, 0, 3)
      result.current.beginThrow(600, 100, 0, 0, 3)
      await Promise.resolve()
    })
    await act(() => runFrames())
    expect(onSettle).toHaveBeenCalledTimes(1)
    expect(onSettle).toHaveBeenCalledWith(600, 480, 3)
  })
})
