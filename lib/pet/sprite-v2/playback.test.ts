import { BUILTIN_SPRITES } from "./import"
import { resolveSpriteAnimation, spriteFrameDurations } from "./playback"

it("uses the authored work and reading sequences even when the atlas row also contains other actions", () => {
  const luma = BUILTIN_SPRITES.find((s) => s.id === "cognia-luma")
  const props = { state: "review" as const, oneShot: null, reducedMotion: false }
  expect(resolveSpriteAnimation(props, 11, luma)).toMatchObject({ row: 8, frames: [0, 1, 2, 3, 0] })
  expect(resolveSpriteAnimation({ ...props, activity: "working" }, 11, luma)).toMatchObject({
    row: 7,
    frames: [0, 1, 2, 3, 2],
  })
  expect(resolveSpriteAnimation({ ...props, oneShot: "wave" }, 11, luma)).toMatchObject({
    row: 3,
    frames: [0, 1, 2, 1, 2, 3, 0],
  })
  expect(resolveSpriteAnimation(props, 9).row).toBe(8)
})

it("keeps authored pauses and enforces a 12 Hz ceiling on fast cells", () => {
  const input = [2250, 65, 95, 65, 580]
  expect(spriteFrameDurations(input, true)).toEqual([2250, 84, 95, 84, 580])
  expect(spriteFrameDurations(input)).toBe(input)
})
