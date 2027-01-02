import { resolveFallMotion, resolvePetMotion } from "./motion-spec"
import type { PetOneShot, PetVisualState } from "@cognia/plugin-contract/types/pet/index"

const STATES: PetVisualState[] = [
  "idle",
  "thinking",
  "waiting",
  "review",
  "happy",
  "error",
  "sleeping",
  "greeting",
  "interacting",
]
const SHOTS: PetOneShot[] = ["wave", "happy", "petted", "tickle", "surprised", "love", "land"]

describe("resolvePetMotion", () => {
  it("returns a well-formed spec for every visual state", () => {
    for (const state of STATES) {
      const spec = resolvePetMotion(state, null, false, "dot")
      expect(spec.body.scale.length).toBeGreaterThan(0)
      expect(spec.durationSec).toBeGreaterThan(0)
      expect(["neutral", "smile", "grin", "open", "frown", "flat", "o"]).toContain(spec.mouth)
    }
  })

  it("keeps the bones eyes for neutral states but overrides for strong emotions", () => {
    expect(resolvePetMotion("idle", null, false, "dot").eyes).toBe("dot")
    expect(resolvePetMotion("idle", null, false, "star").eyes).toBe("star")
    expect(resolvePetMotion("sleeping", null, false, "dot").eyes).toBe("sleepy")
    expect(resolvePetMotion("error", null, false, "dot").eyes).toBe("spiral")
  })

  it("applies one-shot overrides (non-looping) over the base state", () => {
    for (const shot of SHOTS) {
      const spec = resolvePetMotion("idle", shot, false, "dot")
      expect(spec.loop).toBe(false)
      expect(spec.durationSec).toBeGreaterThan(0)
    }
    expect(resolvePetMotion("idle", "wave", false, "dot").body.rotate).toContain(-12)
  })

  it("gives each emotion one-shot a distinct silhouette", () => {
    const surprised = resolvePetMotion("idle", "surprised", false, "dot")
    expect(surprised.eyes).toBe("wide")
    expect(Math.max(...surprised.body.scale)).toBeGreaterThan(1) // pops

    const love = resolvePetMotion("idle", "love", false, "dot")
    expect(love.eyes).toBe("star")
    expect(love.body.rotate.some((r) => r !== 0)).toBe(true) // sways

    const land = resolvePetMotion("idle", "land", false, "dot")
    expect(Math.min(...land.body.scale)).toBeLessThan(1) // squashes on impact
  })

  it("collapses all motion to resting values when reducedMotion is set", () => {
    const spec = resolvePetMotion("happy", null, true, "dot")
    expect(spec.loop).toBe(false)
    expect(spec.body.scale).toHaveLength(1)
    expect(spec.body.y).toEqual([0])
    expect(spec.body.x).toEqual([0])
    expect(spec.body.rotate).toEqual([0])
    // expression is still emotional even when still
    expect(spec.mouth).toBe("grin")
  })

  it("reduced motion still disables a one-shot's looping and movement", () => {
    const spec = resolvePetMotion("idle", "happy", true, "wide")
    expect(spec.loop).toBe(false)
    expect(spec.body.y).toEqual([0])
  })

  it("low power halves the cadence of LOOPING specs only", () => {
    const normal = resolvePetMotion("idle", null, false, "dot")
    const slowed = resolvePetMotion("idle", null, false, "dot", { lowPower: true })
    expect(slowed.durationSec).toBe(normal.durationSec * 2)
    expect(slowed.loop).toBe(true)

    // One-shots play at full speed (loop=false) — feedback must stay snappy.
    const shot = resolvePetMotion("idle", "happy", false, "dot", { lowPower: true })
    expect(shot.durationSec).toBe(resolvePetMotion("idle", "happy", false, "dot").durationSec)

    // Reduced motion already stills everything; low power adds nothing there.
    const still = resolvePetMotion("idle", null, true, "dot", { lowPower: true })
    expect(still.loop).toBe(false)
  })
})

describe("resolveFallMotion", () => {
  it("replaces the resting spec with a fast mid-air wobble", () => {
    const base = resolvePetMotion("happy", null, false, "dot")
    const fall = resolveFallMotion(base, false)
    expect(fall).toMatchObject({ eyes: "wide", mouth: "o", durationSec: 0.25, loop: true })
    expect(fall.body.rotate).toEqual([-10, 10, -10])
  })

  it("keeps the collapsed spec under reduced motion", () => {
    const base = resolvePetMotion("happy", null, true, "dot")
    expect(resolveFallMotion(base, true)).toBe(base)
  })
})
