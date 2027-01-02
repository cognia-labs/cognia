import { act, cleanup, render, screen } from "@testing-library/react"
import type { PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { getWindowRole } from "@/lib/platform/window-role"

jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: jest.fn(() => "web") }))

const loadSpriteSkinAsset = jest.fn()
jest.mock("@/lib/pet/skin-assets", () => ({
  loadSpriteSkinAsset: (...args: unknown[]) => loadSpriteSkinAsset(...args),
}))
jest.mock("./svg-skin", () => ({
  svgSkin: { id: "svg", render: () => <div data-testid="sprite-fallback" /> },
}))

jest.mock("@/lib/pet/sprite-v2/import", () => ({
  ...jest.requireActual("@/lib/pet/sprite-v2/import"),
  resolveSpriteProfile: jest.fn(),
}))
import { BUILTIN_SPRITES, resolveSpriteProfile } from "@/lib/pet/sprite-v2/import"
import { resolveSpriteAnimation, spriteV2Skin } from "./sprite-v2-skin"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"

const props: PetSkinRenderProps = {
  bones: {} as never,
  state: "idle",
  oneShot: null,
  reducedMotion: false,
  size: 104,
  selection: { skinId: "sprite-v2", packId: "momo" },
}

describe("spriteV2Skin", () => {
  const decode = jest.fn()
  const ImageConstructor = globalThis.Image
  beforeEach(() => {
    decode.mockResolvedValue(undefined)
    globalThis.Image = class {
      decode = decode
    } as unknown as typeof Image
    jest.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    resetPetSkinRuntimeForTests()
    jest.useFakeTimers()
    loadSpriteSkinAsset.mockResolvedValue({
      id: "momo",
      spritesheet: new Blob(["atlas"], { type: "image/webp" }),
    })
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: jest.fn(() => "blob:sprite"),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: jest.fn(),
    })
  })

  afterEach(() => {
    globalThis.Image = ImageConstructor
    jest.restoreAllMocks()
    cleanup()
    jest.clearAllTimers()
    jest.useRealTimers()
    resetPetSkinRuntimeForTests()
  })

  it("keeps the decoded sprite live if the optional thumbnail fails", async () => {
    jest
      .mocked(HTMLCanvasElement.prototype.getContext)
      .mockReturnValue({ drawImage: jest.fn() } as never)
    jest.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => {
      throw new Error("snapshot unavailable")
    })
    render(<>{spriteV2Skin.render(props)}</>)
    await act(async () => {})
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("pet-sprite-v2")).toBeInTheDocument()
    expect(getPetSkinRuntime().assetDiagnostic("sprite-v2:momo")).toBeUndefined()
  })

  it("holds one overlay channel through fallback until the last sprite unmounts", async () => {
    const original = globalThis.BroadcastChannel
    const channel = { onmessage: null, postMessage: jest.fn(), close: jest.fn() }
    globalThis.BroadcastChannel = jest.fn(() => channel) as unknown as typeof BroadcastChannel
    jest.mocked(getWindowRole).mockReturnValue("overlay")
    loadSpriteSkinAsset.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    const first = render(<>{spriteV2Skin.render(props)}</>)
    const second = render(<>{spriteV2Skin.render(props)}</>)
    try {
      await act(async () => {
        await Promise.resolve()
      })
      expect(globalThis.BroadcastChannel).toHaveBeenCalledTimes(1)
      expect(channel.postMessage).toHaveBeenCalledWith({ v: 1, t: "hello" })
      expect(getPetSkinRuntime().assetDiagnostic("sprite-v2:momo")?.code).toBe("assetMissing")
      first.unmount()
      jest.runAllTicks()
      expect(channel.close).not.toHaveBeenCalled()
      second.unmount()
      jest.runAllTicks()
      expect(channel.close).toHaveBeenCalledTimes(1)
    } finally {
      first.unmount()
      second.unmount()
      jest.runAllTicks()
      jest.mocked(getWindowRole).mockReturnValue("web")
      globalThis.BroadcastChannel = original
    }
  })

  it("lets Nia rest between blinks and sleep hugging her star, without changing imported pets", () => {
    const profile = BUILTIN_SPRITES.find((sprite) => sprite.id === "cognia-nia")
    const nia = { ...props, selection: { skinId: "sprite-v2", packId: "cognia-nia" } } as const
    expect(resolveSpriteAnimation({ ...nia, state: "sleeping" }).fixedFrame).toBeUndefined()
    expect(resolveSpriteAnimation(nia, 11, profile).durations[0]).toBeGreaterThan(1500)
    expect(resolveSpriteAnimation({ ...nia, state: "sleeping" }, 11, profile)).toMatchObject({
      row: 0,
      fixedFrame: 6,
    })
    expect(
      resolveSpriteAnimation({ ...nia, state: "sleeping", oneShot: "wave" }, 11, profile).row
    ).toBe(3)
    expect(resolveSpriteAnimation({ ...props, state: "sleeping" }).fixedFrame).toBeUndefined()
    expect(resolveSpriteAnimation({ ...nia, state: "sleeping" }, 9).fixedFrame).toBeUndefined()
  })

  it("maps Cognia states and locomotion to the standard v2 rows", () => {
    for (const [state, row] of [
      ["idle", 0],
      ["sleeping", 0],
      ["waiting", 6],
      ["review", 8],
      ["thinking", 7],
      ["interacting", 7],
      ["error", 5],
      ["greeting", 3],
      ["happy", 4],
    ] as const) {
      expect(resolveSpriteAnimation({ ...props, state }).row).toBe(row)
    }
    for (const [oneShot, row] of [
      ["wave", 3],
      ["happy", 4],
      ["petted", 0],
      ["love", 3],
      ["tickle", 4],
      ["surprised", 6],
      ["land", 4],
    ] as const) {
      expect(resolveSpriteAnimation({ ...props, oneShot }).row).toBe(row)
    }
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "resting", facing: "left" } }).row
    ).toBe(0)
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "falling", facing: "left" } }).row
    ).toBe(4)
  })

  it("chooses a second official character from data and preserves work subtypes", () => {
    const luma = BUILTIN_SPRITES.find((entry) => entry.id === "cognia-luma")
    expect(
      resolveSpriteAnimation({ ...props, state: "thinking", activity: "searching" }, 11, luma)
        .frames
    ).toEqual([4, 5, 6, 7, 6])
    expect(
      resolveSpriteAnimation({ ...props, state: "thinking", activity: "commanding" }, 11, luma).row
    ).toBe(7)
    expect(resolveSpriteAnimation({ ...props, oneShot: "love" }, 11, luma).frames).toContain(6)
    expect(resolveSpriteAnimation({ ...props, oneShot: "surprised" }, 11, luma).row).toBe(5)
  })

  it("runs one directional cycle on the desktop and compensates for a mirrored gaze", async () => {
    const onActionEnd = jest.fn()
    const { container, rerender } = render(
      <>
        {spriteV2Skin.render({
          ...props,
          onActionEnd,
          locomotion: { mode: "walking", facing: "left" },
        })}
      </>
    )
    await act(async () => Promise.resolve())
    const cell = () => container.querySelector("[data-pet-cell]")?.getAttribute("data-pet-cell")
    expect(cell()).toBe("2:0")
    for (const ms of [120, 120, 120, 120, 120, 120, 120, 220])
      act(() => jest.advanceTimersByTime(ms))
    expect(onActionEnd).toHaveBeenCalledTimes(1)
    const lookTarget = { x: 1, y: 0, updatedAt: Date.now(), source: "screen" as const }
    rerender(
      <>
        {spriteV2Skin.render({
          ...props,
          lookTarget,
          locomotion: { mode: "resting", facing: "left" },
        })}
      </>
    )
    expect(cell()).toBe("10:4")
    rerender(
      <>
        {spriteV2Skin.render({
          ...props,
          lookTarget,
          locomotion: { mode: "resting", facing: "right" },
        })}
      </>
    )
    expect(cell()).toBe("9:4")
    expect(resolveSpriteAnimation({ ...props, held: true, previewClip: "runLeft" }).row).toBe(2)
  })

  it("waits for the first decoded atlas before timing actions", async () => {
    let ready!: () => void
    decode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          ready = resolve
        })
    )
    const onActionEnd = jest.fn()
    render(<>{spriteV2Skin.render({ ...props, oneShot: "wave", onActionEnd })}</>)
    await act(async () => Promise.resolve())
    for (const ms of [140, 140, 140, 280]) act(() => jest.advanceTimersByTime(ms))
    expect(onActionEnd).not.toHaveBeenCalled()
    expect(getPetSkinRuntime().hasRenderedAsset("sprite-v2:momo")).toBe(false)
    await act(async () => ready())
    for (const ms of [140, 140, 140, 280]) act(() => jest.advanceTimersByTime(ms))
    expect(onActionEnd).toHaveBeenCalledTimes(1)
    expect(getPetSkinRuntime().hasRenderedAsset("sprite-v2:momo")).toBe(true)
  })
  it.each(BUILTIN_SPRITES)(
    "reports the same low-power timing it schedules for $displayName",
    async (profile) => {
      jest.mocked(resolveSpriteProfile).mockResolvedValueOnce(profile)
      const onPlaybackChange = jest.fn()
      const view = render(<>{spriteV2Skin.render({ ...props, onPlaybackChange })}</>)
      await act(async () => Promise.resolve())
      const { durations } = resolveSpriteAnimation(props, 11, profile)
      expect(onPlaybackChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ durationMs: durations.reduce((sum, ms) => sum + ms, 0) })
      )
      view.rerender(<>{spriteV2Skin.render({ ...props, onPlaybackChange, lowPower: true })}</>)
      expect(onPlaybackChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          durationMs: durations.reduce((sum, ms) => sum + Math.max(ms, 84), 0),
        })
      )
      act(() => jest.advanceTimersByTime(durations[0]))
      const blink = screen.getByTestId("pet-sprite-v2").style.backgroundPosition
      act(() => jest.advanceTimersByTime(83))
      expect(screen.getByTestId("pet-sprite-v2").style.backgroundPosition).toBe(blink)
      act(() => jest.advanceTimersByTime(1))
      expect(screen.getByTestId("pet-sprite-v2").style.backgroundPosition).not.toBe(blink)
    }
  )
  it("keeps a live stationary eye target when the facing changes after two seconds", async () => {
    const lookTarget = { x: 1, y: 0, updatedAt: Date.now(), source: "screen" as const }
    const view = render(<>{spriteV2Skin.render({ ...props, lookTarget })}</>)
    await act(async () => Promise.resolve())
    act(() => jest.advanceTimersByTime(3000))
    view.rerender(
      <>
        {spriteV2Skin.render({
          ...props,
          lookTarget,
          locomotion: { mode: "resting", facing: "left" },
        })}
      </>
    )
    expect(view.container.querySelector("[data-pet-cell]")).toHaveAttribute("data-pet-cell", "10:4")
  })
  it("plays one wave exactly once and preserves the resting facing", async () => {
    const onActionEnd = jest.fn()
    const { rerender } = render(
      <>{spriteV2Skin.render({ ...props, oneShot: "wave", onActionEnd })}</>
    )
    await act(async () => Promise.resolve())
    for (const ms of [140, 140, 140, 279]) act(() => jest.advanceTimersByTime(ms))
    expect(onActionEnd).not.toHaveBeenCalled()
    act(() => jest.advanceTimersByTime(1))
    act(() => jest.advanceTimersByTime(5000))
    expect(onActionEnd).toHaveBeenCalledTimes(1)
    rerender(
      <>{spriteV2Skin.render({ ...props, locomotion: { mode: "resting", facing: "left" } })}</>
    )
    expect(screen.getByTestId("pet-sprite-v2").style.transform).toContain("scaleX(-1)")
  })

  it("renders the installed atlas and advances frames", async () => {
    render(<>{spriteV2Skin.render(props)}</>)
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")
    expect(sprite).toHaveStyle({ backgroundImage: "url(blob:sprite)" })
    expect(sprite.style.backgroundPosition).toBe("0px 0px")

    act(() => jest.advanceTimersByTime(280))
    expect(sprite.style.backgroundPosition).toContain("-96px")
  })

  it("returns from a blink to an open frame when motion is switched off", async () => {
    const { rerender } = render(<>{spriteV2Skin.render(props)}</>)
    await act(async () => Promise.resolve())
    act(() => jest.advanceTimersByTime(280))
    rerender(<>{spriteV2Skin.render({ ...props, reducedMotion: true })}</>)
    expect(screen.getByTestId("pet-sprite-v2").style.backgroundPosition).toBe("0px 0px")
  })

  it("prioritizes the wave and a fall over a live pointer target", async () => {
    const lookTarget = { x: 1, y: 0, updatedAt: Date.now(), source: "window" as const }
    const { rerender } = render(
      <>{spriteV2Skin.render({ ...props, lookTarget, oneShot: "wave" })}</>
    )
    await act(async () => Promise.resolve())
    const position = () => screen.getByTestId("pet-sprite-v2").style.backgroundPosition
    expect(position()).toBe("0px -312px")
    rerender(
      <>
        {spriteV2Skin.render({
          ...props,
          lookTarget,
          locomotion: { mode: "falling", facing: "left" },
        })}
      </>
    )
    expect(position()).toBe("0px -416px")
    rerender(<>{spriteV2Skin.render({ ...props, lookTarget })}</>)
    expect(position()).toBe("-384px -936px")
  })

  it("honors reduced motion and keeps the runtime-cached object URL on unmount", async () => {
    const { unmount } = render(<>{spriteV2Skin.render({ ...props, reducedMotion: true })}</>)
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")

    act(() => jest.advanceTimersByTime(1_000))
    expect(sprite.style.backgroundPosition).toBe("0px 0px")

    unmount()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it("keeps the current frame while paused", async () => {
    render(<>{spriteV2Skin.render({ ...props, paused: true })}</>)
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")
    act(() => jest.advanceTimersByTime(1_000))
    expect(sprite.style.backgroundPosition).toBe("0px 0px")
  })

  it("uses shared visible fallbacks for held and speaking", async () => {
    render(<>{spriteV2Skin.render({ ...props, held: true, speaking: true })}</>)
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")
    expect(sprite).toHaveStyle({ transform: "rotate(7deg) translateY(3%)" })
    expect(sprite.style.filter).toContain("brightness(1.08)")
    expect(sprite.parentElement).toHaveAttribute("data-pet-speaking", "true")
  })

  it("uses the SVG fallback when the configured pack is missing", async () => {
    loadSpriteSkinAsset.mockResolvedValue(undefined)
    render(
      <>
        {spriteV2Skin.render({ ...props, selection: { skinId: "sprite-v2", packId: "missing" } })}
      </>
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId("sprite-fallback")).toBeInTheDocument()
  })

  it("reloads a missing pack after the runtime retry action", async () => {
    loadSpriteSkinAsset.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      id: "momo",
      spritesheet: new Blob(["atlas"], { type: "image/webp" }),
    })
    render(<>{spriteV2Skin.render(props)}</>)
    await act(async () => Promise.resolve())
    expect(screen.getByTestId("sprite-fallback")).toBeInTheDocument()

    act(() => getPetSkinRuntime().retryAsset("sprite-v2:momo"))
    await act(async () => Promise.resolve())

    expect(loadSpriteSkinAsset).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("pet-sprite-v2")).toBeInTheDocument()
  })

  it("scales v1 atlases to 9 rows and skips the v2 gaze rows 9-10 (F36)", async () => {
    const lookTarget = { x: 0.8, y: 0.2, updatedAt: Date.now(), source: "window" as const }
    expect(resolveSpriteAnimation({ ...props, lookTarget }, 11).row).toBeGreaterThanOrEqual(9)
    expect(resolveSpriteAnimation({ ...props, lookTarget }, 9).row).toBe(0)

    loadSpriteSkinAsset.mockResolvedValueOnce({
      id: "momo",
      spriteVersionNumber: 1,
      spritesheet: new Blob(["atlas-9"], { type: "image/webp" }),
    })
    render(<>{spriteV2Skin.render({ ...props, lookTarget })}</>)
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")
    expect(sprite.style.backgroundSize).toBe(`${(104 * 192 * 8) / 208}px ${104 * 9}px`)
    // Stays on row 0 instead of indexing past row 8 into missing gaze rows.
    expect(sprite.style.backgroundPosition).toBe("0px 0px")
  })
})
