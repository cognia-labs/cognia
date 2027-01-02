import { render } from "@testing-library/react"
import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import { blinkSeed, svgSkin } from "./svg-skin"
import type { PetBones, PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"

function makeBones(overrides: Partial<PetBones> = {}): PetBones {
  return {
    species: "fox",
    rarity: "rare",
    stars: 3,
    eyes: "wide",
    hat: "crown",
    shiny: true,
    bodyType: "tall",
    palette: { primary: "#aabbcc", secondary: "#ddeeff", accent: "#112233" },
    ...overrides,
  }
}

function props(overrides: Partial<PetSkinRenderProps> = {}): PetSkinRenderProps {
  return {
    bones: makeBones(),
    state: "idle",
    oneShot: null,
    reducedMotion: false,
    size: 96,
    ...overrides,
  }
}

describe("svgSkin", () => {
  it.each(ALL_PET_SPECIES)(
    "moves the face with the head of %s and articulates at least two other parts",
    (species) => {
      const { container } = render(
        <>{svgSkin.render(props({ bones: makeBones({ species, hat: "none" }) }))}</>
      )
      const head = container.querySelector('[data-joint="head"]')
      expect(head?.querySelector('[data-pet-part="gaze"]')).toBeInTheDocument()
      expect(
        container.querySelectorAll('[data-joint]:not([data-joint="balance"])').length
      ).toBeGreaterThanOrEqual(3)
    }
  )

  it("interrupts a fall for a gesture, then stops all tracks while paused or reduced", () => {
    const fall = { mode: "falling", facing: "right" } as const
    const show = (settings: Partial<PetSkinRenderProps>) => (
      <>{svgSkin.render(props({ locomotion: fall, ...settings }))}</>
    )
    const { container, rerender } = render(show({}))
    const pose = () =>
      container.querySelector('[data-pet-part="body"]')?.getAttribute("data-pet-pose")
    expect(pose()).toBe("falling")
    rerender(show({ oneShot: "wave" }))
    expect(pose()).toBe("wave")
    rerender(show({ held: true }))
    expect(pose()).toBe("held")
    rerender(show({ paused: true }))
    expect(pose()).toBeNull()
    rerender(show({ reducedMotion: true }))
    expect(pose()).toBeNull()
    rerender(show({}))
    expect(pose()).toBe("falling")
  })

  it("halves the looping cadence under explicit low power", () => {
    const baseline = render(<>{svgSkin.render(props())}</>)
    const normalSec = Number(
      baseline.container.querySelector('[data-pet-skin="svg"]')?.getAttribute("data-pet-loop-sec")
    )
    baseline.unmount()
    const { container } = render(<>{svgSkin.render(props({ lowPower: true }))}</>)
    const slowSec = Number(
      container.querySelector('[data-pet-skin="svg"]')?.getAttribute("data-pet-loop-sec")
    )
    expect(slowSec).toBe(normalSec * 2)
  })

  it("renders an svg root carrying the visual state", () => {
    const { container } = render(<>{svgSkin.render(props({ state: "thinking" }))}</>)
    const root = container.querySelector('[data-pet-skin-root="svg"]')
    expect(root).not.toBeNull()
    expect(container.querySelector('[data-pet-state="thinking"]')).not.toBeNull()
  })

  it("gives the animated ground shadow a valid initial opacity", () => {
    const { container } = render(<>{svgSkin.render(props())}</>)
    const shadow = container.querySelector('[data-pet-part="shadow"]')
    expect(shadow).toHaveAttribute("opacity", "1")
  })

  it("always renders the body, never a nurture egg", () => {
    const { container } = render(<>{svgSkin.render(props())}</>)
    expect(container.querySelector('[data-pet-part="body"]')).not.toBeNull()
    expect(container.querySelector('[data-pet-part="egg"]')).toBeNull()
  })

  it("derives a stable blink seed from the look, so two looks blink apart", () => {
    const fox = makeBones()
    expect(blinkSeed(fox)).toBe(blinkSeed(makeBones()))
    expect(blinkSeed(fox)).not.toBe(blinkSeed(makeBones({ species: "cat" })))
  })

  it("still renders statically under reduced motion (identity kept, motion dropped)", () => {
    const { container } = render(
      <>{svgSkin.render(props({ reducedMotion: true, state: "happy" }))}</>
    )
    expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    // The VFX layer keeps rarity identity as a fully static aura, but every
    // animated effect (shiny shimmer, one-shot particles) is suppressed.
    expect(container.querySelector('[data-vfx-static="true"]')).not.toBeNull()
    expect(container.querySelector('[data-pet-vfx="shiny"]')).toBeNull()
    // Blink is suppressed on still frames.
    expect(container.querySelector('[data-pet-blink="off"]')).not.toBeNull()
  })

  it("reflects the active one-shot", () => {
    const { container } = render(<>{svgSkin.render(props({ oneShot: "wave" }))}</>)
    expect(container.querySelector('[data-pet-oneshot="wave"]')).not.toBeNull()
  })

  it("defaults to facing right with resting locomotion", () => {
    const { container } = render(<>{svgSkin.render(props())}</>)
    const root = container.querySelector('[data-pet-skin-root="svg"]') as SVGElement
    expect(root.getAttribute("data-pet-facing")).toBe("right")
    expect(root.getAttribute("data-pet-locomotion")).toBe("resting")
  })

  it("tags the fall and animates the facing group while facing left", () => {
    const { container } = render(
      <>{svgSkin.render(props({ locomotion: { mode: "falling", facing: "left" } }))}</>
    )
    const root = container.querySelector('[data-pet-skin-root="svg"]') as SVGElement
    expect(root.getAttribute("data-pet-facing")).toBe("left")
    expect(root.getAttribute("data-pet-locomotion")).toBe("falling")
    // The mirror is a ~150ms motion tween on a dedicated group (a cartoon
    // turn), not an instant style flip on the root.
    expect(container.querySelector("[data-pet-facing-group]")).not.toBeNull()
    expect(root.style.transform).toBe("")
  })

  it("renders the falling locomotion overlay with the mid-air wobble cadence", () => {
    const { container } = render(
      <>{svgSkin.render(props({ locomotion: { mode: "falling", facing: "right" } }))}</>
    )
    const root = container.querySelector('[data-pet-skin-root="svg"]')
    expect(root).toHaveAttribute("data-pet-locomotion", "falling")
    expect(container.querySelector('[data-pet-skin="svg"]')).toHaveAttribute(
      "data-pet-loop-sec",
      "0.25"
    )
  })

  it("starts a new step track only when the walking direction changes", () => {
    const step = (facing: "left" | "right") => (
      <>{svgSkin.render(props({ locomotion: { mode: "walking", facing } }))}</>
    )
    const view = render(step("left"))
    const body = () => view.container.querySelector('[data-pet-part="body"]')
    const left = body()
    expect(left).toHaveAttribute("data-pet-pose", "walking")
    view.rerender(step("left"))
    expect(body()).toBe(left)
    view.rerender(step("right"))
    expect(body()).toHaveAttribute("data-pet-pose", "walking")
    expect(body()).not.toBe(left)
  })

  it("animates the mouth while speaking outside a one-shot", () => {
    const { container } = render(<>{svgSkin.render(props({ speaking: true }))}</>)
    expect(container.querySelector('[data-pet-part="lip-flap"]')).not.toBeNull()
  })

  it("renders a still frame when paused (motion suppressed like reduced motion)", () => {
    const { container } = render(<>{svgSkin.render(props({ paused: true, state: "happy" }))}</>)
    expect(container.querySelector('[data-pet-skin-root="svg"]')).not.toBeNull()
    // Identity-only static VFX; no animated shimmer.
    expect(container.querySelector('[data-vfx-static="true"]')).not.toBeNull()
    expect(container.querySelector('[data-pet-vfx="shiny"]')).toBeNull()
  })

  it("one-shots take precedence over the falling overlay", () => {
    const { container } = render(
      <>
        {svgSkin.render(
          props({ oneShot: "wave", locomotion: { mode: "falling", facing: "right" } })
        )}
      </>
    )
    expect(container.querySelector('[data-pet-oneshot="wave"]')).not.toBeNull()
  })
})

it("reports the actual SVG pose and timing without claiming the loading fallback", () => {
  const onPlaybackChange = jest.fn()
  const view = render(
    <>{svgSkin.render(props({ state: "sleeping", reducedMotion: true, onPlaybackChange }))}</>
  )
  expect(onPlaybackChange).toHaveBeenCalledWith(
    expect.objectContaining({ clip: "sleeping", stillFrame: 0 })
  )
  view.rerender(<>{svgSkin.render(props({ oneShot: "tickle", onPlaybackChange }))}</>)
  expect(onPlaybackChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ clip: "tickle", durationMs: 720 })
  )
  onPlaybackChange.mockClear()
  view.rerender(
    <>
      {svgSkin.render(
        props({ selection: { skinId: "media", packId: "pending" }, onPlaybackChange })
      )}
    </>
  )
  expect(onPlaybackChange).not.toHaveBeenCalled()
})

it("uses a single short step instead of the idle loop when nudged", () => {
  const onPlaybackChange = jest.fn()
  render(
    <>
      {svgSkin.render(props({ locomotion: { mode: "walking", facing: "left" }, onPlaybackChange }))}
    </>
  )
  expect(onPlaybackChange).toHaveBeenCalledWith(
    expect.objectContaining({ clip: "walking", durationMs: 760 })
  )
})
