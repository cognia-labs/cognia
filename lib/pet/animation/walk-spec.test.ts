import { resolvePetMotion } from "./motion-spec"
import { resolveWalkMotion } from "./walk-spec"

describe("resolveWalkMotion", () => {
  it("overlays a brisk looping walk bob while keeping the face", () => {
    const base = resolvePetMotion("happy", null, false, "dot")
    const walk = resolveWalkMotion(base, false)
    expect(walk.eyes).toBe(base.eyes)
    expect(walk.mouth).toBe(base.mouth)
    expect(walk.loop).toBe(true)
    expect(walk.durationSec).toBeLessThan(base.durationSec)
    expect(walk.body.y.some((v) => v !== 0)).toBe(true)
    expect(walk.body.rotate.some((v) => v !== 0)).toBe(true)
  })

  it("matches the gait to the anatomy without changing travel cadence", () => {
    const base = resolvePetMotion("idle", null, false, "dot")
    const walk = (
      species: "fox" | "penguin" | "rabbit" | "snail" | "ghost" | "octopus" | "robot"
    ) => resolveWalkMotion(base, false, 48, species)
    const fox = walk("fox")
    expect(Math.min(...walk("rabbit").body.y)).toBeLessThan(Math.min(...fox.body.y))
    expect(Math.max(...walk("penguin").body.rotate)).toBeGreaterThan(Math.max(...fox.body.rotate))
    expect(Math.min(...walk("snail").body.y)).toBeGreaterThan(-1)
    expect(walk("ghost").body).toEqual(walk("octopus").body)
    expect(Math.min(...walk("ghost").body.y)).toBeLessThan(Math.min(...fox.body.y))
    expect(walk("robot").body.scale).toEqual([1])
    expect(walk("snail").durationSec).toBe(fox.durationSec)
  })

  it("returns the base spec untouched under reduced motion", () => {
    const base = resolvePetMotion("idle", null, true, "dot")
    expect(resolveWalkMotion(base, true)).toBe(base)
  })
})
