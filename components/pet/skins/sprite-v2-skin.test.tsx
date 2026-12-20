import { act, cleanup, render, screen } from "@testing-library/react"
import type { PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"

const loadSpriteSkinAsset = jest.fn()
jest.mock("@/lib/pet/skin-assets", () => ({
  loadSpriteSkinAsset: (...args: unknown[]) => loadSpriteSkinAsset(...args),
}))
jest.mock("./svg-skin", () => ({
  svgSkin: { id: "svg", render: () => <div data-testid="sprite-fallback" /> },
}))

import { resolveSpriteAnimation, spriteV2Skin } from "./sprite-v2-skin"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"

const props: PetSkinRenderProps = {
  bones: {} as never,
  stage: "adult",
  state: "idle",
  oneShot: null,
  reducedMotion: false,
  size: 104,
  selection: { skinId: "sprite-v2", packId: "momo" },
}

describe("spriteV2Skin", () => {
  beforeEach(() => {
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
    cleanup()
    jest.clearAllTimers()
    jest.useRealTimers()
    resetPetSkinRuntimeForTests()
  })

  it("lets Nia rest between blinks and sleep hugging her star, without changing imported pets", () => {
    const nia = { ...props, selection: { skinId: "sprite-v2", packId: "cognia-nia" } } as const
    expect(resolveSpriteAnimation({ ...nia, state: "sleeping" }).fixedFrame).toBeUndefined()
    expect(resolveSpriteAnimation(nia, 11, true).durations[0]).toBeGreaterThan(1500)
    expect(resolveSpriteAnimation({ ...nia, state: "sleeping" }, 11, true)).toMatchObject({
      row: 0,
      fixedFrame: 6,
    })
    expect(
      resolveSpriteAnimation({ ...nia, state: "sleeping", oneShot: "wave" }, 11, true).row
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
      ["evolving", 7],
      ["error", 5],
      ["sad", 5],
      ["unwell", 5],
      ["greeting", 3],
      ["happy", 4],
    ] as const) {
      expect(resolveSpriteAnimation({ ...props, state }).row).toBe(row)
    }
    for (const [oneShot, row] of [
      ["wave", 3],
      ["sad", 5],
      ["happy", 4],
      ["levelUp", 4],
      ["evolving", 4],
      ["surprised", 4],
      ["land", 4],
      ["hatch", 4],
    ] as const) {
      expect(resolveSpriteAnimation({ ...props, oneShot }).row).toBe(row)
    }
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "walking", facing: "left" } }).row
    ).toBe(2)
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "walking", facing: "right" } }).row
    ).toBe(1)
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "climbing", facing: "right" } }).row
    ).toBe(1)
    expect(
      resolveSpriteAnimation({ ...props, locomotion: { mode: "falling", facing: "left" } }).row
    ).toBe(4)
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

  it("prioritizes the wave and walk over a live pointer target", async () => {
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
          locomotion: { mode: "walking", facing: "left" },
        })}
      </>
    )
    expect(position()).toBe("0px -208px")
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

  it("uses shared visible fallbacks for held, speaking, mood, and flavor", async () => {
    render(
      <>
        {spriteV2Skin.render({
          ...props,
          held: true,
          speaking: true,
          mood: "lonely",
          flavor: "radiant",
        })}
      </>
    )
    await act(async () => Promise.resolve())
    const sprite = screen.getByTestId("pet-sprite-v2")
    expect(sprite).toHaveStyle({ transform: "rotate(7deg) translateY(3%)" })
    expect(sprite.style.filter).toContain("brightness(1.08)")
    expect(sprite.parentElement).toHaveAttribute("data-pet-speaking", "true")
    expect(sprite.parentElement).toHaveAttribute("data-pet-mood", "lonely")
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
