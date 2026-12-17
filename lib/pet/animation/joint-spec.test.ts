import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import { jointTracks } from "./joint-spec"

it("gives each species its own resting gesture and closes every loop", () => {
  const gestures = new Set<string>()
  for (const species of ALL_PET_SPECIES) {
    gestures.add(JSON.stringify(jointTracks(species, "idle")))
    for (const action of [
      "idle",
      "walking",
      "climbing",
      "falling",
      "sleeping",
      "held",
      "greeting",
      "happy",
      "thinking",
      "waiting",
      "review",
      "sad",
      "error",
      "evolving",
      "interacting",
      "unwell",
      "wave",
      "fed",
      "petted",
      "levelUp",
      "surprised",
      "love",
      "sleepy",
      "land",
      "hatch",
    ] as const) {
      const tracks = jointTracks(species, action)
      for (const points of Object.values(tracks)) {
        expect(points[0]).toEqual(points.at(-1))
        expect(new Set(points.map((point) => JSON.stringify(point))).size).toBeGreaterThan(1)
      }
    }
  }
  expect(gestures.size).toBe(ALL_PET_SPECIES.length)
})
it("alternates foot contact and counter-swings the forelegs", () => {
  const { footL, footR, armL, armR } = jointTracks("fox", "walking")
  expect(footL![1].y).toBeLessThan(footR![1].y)
  expect(footL![3].y).toBeGreaterThan(footR![3].y)
  expect(armL![1].angle).toBe(-armR![1].angle)
})
it("raises a paw for a wave, and uses antennae, fronds or a cap on limbless species", () => {
  expect(jointTracks("cat", "wave").armR!.some((f) => f.angle < -60)).toBe(true)
  expect(jointTracks("snail", "wave").earR!.length).toBeGreaterThan(3)
  expect(jointTracks("blob", "wave").crest!.length).toBeGreaterThan(3)
  expect(jointTracks("mushroom", "wave").head!.length).toBeGreaterThan(3)
})
it("stretches on takeoff and widens on landing", () => {
  const impact = jointTracks("rabbit", "land").head!
  expect(impact[1].sy).toBeLessThan(1)
  expect(impact[1].sx).toBeGreaterThan(1)
  expect(impact[2].sy).toBeGreaterThan(1)
})
