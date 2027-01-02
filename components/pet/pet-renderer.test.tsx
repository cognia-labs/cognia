import { render, waitFor } from "@testing-library/react"
import { PetRenderer } from "./pet-renderer"
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"
import { getSkin, registerSkin } from "./skins/registry"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"

function makeBones(overrides: Partial<PetBones> = {}): PetBones {
  return {
    species: "duck",
    rarity: "epic",
    stars: 4,
    eyes: "star",
    hat: "beanie",
    shiny: false,
    bodyType: "wide",
    palette: { primary: "#aabbcc", secondary: "#ddeeff", accent: "#112233" },
    ...overrides,
  }
}

describe("PetRenderer", () => {
  beforeEach(() => resetPetSkinRuntimeForTests())

  it("resolves non-owning media previews against the selected pack's snapshot", () => {
    const runtime = getPetSkinRuntime()
    const owner = runtime.acquireLease("owner", "configuration", "media:mp_whale")
    runtime.publishSnapshot("media:mp_whale", "data:image/png;base64,whale")
    const { container, unmount } = render(
      <PetRenderer
        bones={makeBones()}

        state="idle"
        skinId="media"
        selection={{ skinId: "media", packId: "mp_whale" }}
        renderPriority="thumbnail"
      />
    )
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,whale")
    unmount()
    owner.release()
  })

  it("renders the svg skin by default", () => {
    const { container } = render(<PetRenderer bones={makeBones()} state="idle" />)
    expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
  })

  it("passes an explicit reducedMotion flag through (animation off, identity kept)", () => {
    const { container } = render(
      <PetRenderer bones={makeBones({ shiny: true })} state="idle" reducedMotion />
    )
    // Epic rarity keeps a fully static aura (identity); animated effects
    // (shiny shimmer) are suppressed.
    expect(container.querySelector('[data-vfx-static="true"]')).not.toBeNull()
    expect(container.querySelector('[data-pet-vfx="shiny"]')).toBeNull()
    // Common rarity renders no VFX at all under reduced motion.
    const common = render(
      <PetRenderer
        bones={makeBones({ rarity: "common" })}

        state="idle"
        reducedMotion
      />
    )
    expect(common.container.querySelector('[data-pet-part="vfx"]')).toBeNull()
  })

  it("falls back to the svg skin for an unknown skin id", () => {
    const { container } = render(<PetRenderer bones={makeBones()} state="idle" skinId="nope" />)
    expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
  })

  it("does not rerender an unchanged skin during parent animation frames", () => {
    const renderSkin = jest.fn(() => <div data-testid="memo-skin" />)
    registerSkin({
      id: "memo-test",
      capabilities: getSkin("svg").capabilities,
      render: renderSkin,
    })
    const bones = makeBones()
    const { rerender } = render(
      <PetRenderer bones={bones} state="idle" skinId="memo-test" reducedMotion />
    )
    const initialRenderCount = renderSkin.mock.calls.length

    rerender(<PetRenderer bones={bones} state="idle" skinId="memo-test" reducedMotion />)
    expect(renderSkin).toHaveBeenCalledTimes(initialRenderCount)

    rerender(<PetRenderer bones={bones} state="thinking" skinId="memo-test" reducedMotion />)
    expect(renderSkin).toHaveBeenCalledTimes(initialRenderCount + 1)
  })

  it("keeps non-owning SVG previews static under the one-renderer budget", async () => {
    const { container } = render(
      <>
        <PetRenderer bones={makeBones()} state="idle" renderPriority="thumbnail" />
        <PetRenderer bones={makeBones()} state="idle" renderPriority="interactive" />
      </>
    )

    await waitFor(() => {
      const skins = container.querySelectorAll('[data-pet-skin-root="svg"]')
      expect(skins[0]).toHaveAttribute("data-pet-paused", "true")
      expect(skins[0]).toHaveAttribute("data-pet-render-mode", "placeholder")
      expect(skins[1]).not.toHaveAttribute("data-pet-paused")
      expect(skins[1]).toHaveAttribute("data-pet-render-mode", "live")
    })
  })
})

it.each(["error", "waiting", "sleeping"] as const)(
  "keeps the %s pose while the clock is stopped",
  (state) => {
    const { container, rerender } = render(
      <PetRenderer bones={makeBones()} state={state} reducedMotion />
    )
    expect(container.querySelector("[data-pet-state]")).toHaveAttribute("data-pet-state", state)
    rerender(<PetRenderer bones={makeBones()} state={state} paused />)
    expect(container.querySelector("[data-pet-state]")).toHaveAttribute("data-pet-state", state)
  }
)
it("keeps the direction of a landing when a figure comes to rest", () => {
  const { container } = render(
    <PetRenderer
      bones={makeBones({ species: "cat" })}
      state="idle"
      locomotion={{ mode: "resting", facing: "left" }}
    />
  )
  expect(container.querySelector("svg")).toHaveAttribute("data-pet-facing", "left")
})

it("retains a static semantic cue even when an asset can only show a substitute", async () => {
  const { container, rerender } = render(
    <PetRenderer state="waiting" activity="needs-you" bones={makeBones()} reducedMotion />
  )
  expect(container.querySelector("[data-pet-cue]")).toHaveAttribute("data-pet-cue", "needs-you")
  rerender(<PetRenderer state="review" activity="listening" bones={makeBones()} />)
  await waitFor(() =>
    expect(container.querySelector("[data-pet-cue]")).toHaveAttribute("data-pet-cue", "listening")
  )
  rerender(<PetRenderer state="idle" activity="idle" bones={makeBones()} />)
  expect(container.querySelector("[data-pet-cue]")).toBeNull()
})

it.each(["sprite-v2", "media"] as const)(
  "keeps touch animations available on the SVG fallback after a %s failure",
  async (skinId) => {
    resetPetSkinRuntimeForTests()
    const key = skinId + ":missing"
    getPetSkinRuntime().recordAssetFailure(key, "modelMissing")
    const end = jest.fn(),
      playback = jest.fn()
    const view = render(
      <PetRenderer
        bones={makeBones()}
        state="idle"
        selection={{ skinId, packId: "missing" }}
        onPlaybackChange={playback}
        onActionEnd={end}
      />
    )
    await waitFor(() =>
      expect(view.container.querySelector('[data-pet-skin-root="svg"]')).toBeInTheDocument()
    )
    playback.mockClear()
    view.rerender(
      <PetRenderer
        bones={makeBones()}
        state="idle"
        selection={{ skinId, packId: "missing" }}
        oneShot="tickle"
        onPlaybackChange={playback}
        onActionEnd={end}
      />
    )
    await waitFor(() =>
      expect(playback).toHaveBeenCalledWith(
        expect.objectContaining({ clip: "tickle", durationMs: 720 })
      )
    )
    expect(end).not.toHaveBeenCalled()
  }
)
it("releases manual playback when loading the selected asset fails", async () => {
  resetPetSkinRuntimeForTests()
  getPetSkinRuntime().recordAssetFailure("sprite-v2:missing", "modelMissing")
  const onActionEnd = jest.fn()
  render(
    <PetRenderer
      bones={makeBones()}
      state="idle"
      selection={{ skinId: "sprite-v2", packId: "missing" }}
      previewClip="runLeft"
      onActionEnd={onActionEnd}
    />
  )
  await waitFor(() => expect(onActionEnd).toHaveBeenCalledTimes(1))
})
