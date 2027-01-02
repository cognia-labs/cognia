import {
  planMediaMotion,
  mediaFrameAt,
  mediaDurationMs,
  nextMediaChoice,
  mediaCoverage,
  mediaCapabilities,
  nextFrameTime,
} from "./playback"
import type { MediaPackManifest } from "./manifest"
import type { PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
const clip = {
  kind: "frames" as const,
  frames: ["0.webp", "1.webp", "2.webp"],
  frameMs: 42,
  loop: true,
}
const manifest: MediaPackManifest = {
  version: 1,
  displayName: "Whale",
  source: "dsh-frames",
  width: 412,
  height: 344,
  clips: {
    idle: clip,
    drag: clip,
    think: clip,
    success: { ...clip, loop: false },
    walk: clip,
    pat: { ...clip, loop: false },
  },
  states: {
    idle: ["idle"],
    held: ["drag"],
    thinking: ["think"],
    happy: ["success"],
    walking: ["walk"],
    pet: ["pat"],
  },
  ambient: [],
}
const props = {
  bones: {},
  state: "thinking",
  oneShot: null,
  reducedMotion: false,
  size: 256,
} as PetSkinRenderProps
it("prioritizes held, interaction, a fall then semantic task state", () => {
  expect(planMediaMotion(manifest, props).ids).toEqual(["think"])
  expect(
    planMediaMotion(manifest, { ...props, locomotion: { mode: "falling", facing: "left" } }).ids
  ).toEqual(["drag"])
  expect(
    planMediaMotion(manifest, { ...props, locomotion: { mode: "resting", facing: "left" } }).ids
  ).toEqual(["think"])
  expect(
    planMediaMotion(manifest, {
      ...props,
      oneShot: "wave",
      locomotion: { mode: "falling", facing: "left" },
    }).ids
  ).toEqual(["pat"])
  expect(planMediaMotion(manifest, { ...props, held: true, oneShot: "wave" }).ids).toEqual(["drag"])
})
it("falls back to idle and lets a completion play only once", () => {
  expect(planMediaMotion(manifest, { ...props, state: "review" }).ids).toEqual(["idle"])
  expect(planMediaMotion(manifest, { ...props, state: "happy" }).repeat).toBe(false)
})
it("uses wall time and clamps at the final frame instead of wrapping a one-shot", () => {
  expect(mediaFrameAt(clip, 83)).toEqual({ index: 1, ended: false })
  expect(mediaFrameAt(clip, 126)).toEqual({ index: 2, ended: true })
})
it("ends a 25 fps WebM converted to 13 cells at its declared 560 ms duration", () => {
  const converted = { ...clip, frames: Array(13).fill("frame.webp"), frameMs: 560 / 13 }
  expect(mediaFrameAt(converted, 559)).toEqual({ index: 12, ended: false })
  expect(mediaFrameAt(converted, 560)).toEqual({ index: 12, ended: true })
})

it.each([
  [959, 23],
  [1800, 43],
  [15040, 360],
])("keeps the exact native duration of %i ms through fractional frame boundaries", (ms, count) => {
  const timed = { ...clip, frames: Array(count).fill("frame.webp"), frameMs: ms / count }
  expect(mediaDurationMs(timed)).toBe(ms)
  expect(mediaFrameAt(timed, ms)).toEqual({ index: count - 1, ended: true })
})
it("keeps task details and directs touch to the matching clip", () => {
  const pack = {
    ...manifest,
    states: {
      ...manifest.states,
      working: ["work"],
      searching: ["search"],
      commanding: ["term"],
      speaking: ["talk"],
      listening: ["hear"],
      surprised: ["tail"],
      petted: ["poke"],
    },
    clips: {
      ...manifest.clips,
      work: clip,
      search: clip,
      term: clip,
      hear: clip,
      talk: clip,
      tail: clip,
      poke: clip,
    },
  }
  expect(planMediaMotion(pack, { ...props, activity: "working" }).ids).toEqual(["work"])
  expect(planMediaMotion(pack, { ...props, activity: "searching" }).ids).toEqual(["search"])
  expect(planMediaMotion(pack, { ...props, activity: "commanding" }).ids).toEqual(["term"])
  expect(planMediaMotion(pack, { ...props, activity: "listening" }).ids).toEqual(["hear"])
  expect(planMediaMotion(pack, { ...props, speaking: true, state: "idle" }).ids).toEqual(["talk"])
  expect(planMediaMotion(pack, { ...props, oneShot: "surprised" }).ids).toEqual(["tail"])
  expect(planMediaMotion(pack, { ...props, oneShot: "petted" }).ids).toEqual(["poke"])
})

it.each([3, 4, 5, 80])("visits %i ambient actions independently of idle loops or taps", (count) => {
  const ids = Array.from({ length: count }, (_, i) => String(i))
  let rotation = {}
  const played = new Set(),
    clicks = new Set()
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < 4; j++) rotation = nextMediaChoice(rotation, "idle", ["idle"])!.rotation
    const choice = nextMediaChoice(rotation, "ambient", ids)!
    played.add(choice.id)
    const click = nextMediaChoice(choice.rotation, "pet", ids)!
    clicks.add(click.id)
    rotation = click.rotation
  }
  expect(played.size).toBe(count)
  expect(clicks.size).toBe(count)
})

it("honors unequal category weights and skips disabled actions", () => {
  let rotation = {}
  const counts = [0, 0, 0]
  for (let i = 0; i < 12; i++) {
    const next = nextMediaChoice(rotation, "ambient", ["0", "1", "2"], [3, 1, 0])!
    counts[Number(next.id)]++
    rotation = next.rotation
  }
  expect(counts).toEqual([9, 3, 0])
  expect(nextMediaChoice({}, "ambient", ["one"], [0])).toBeNull()
})
it("lists a zero-weight ambient clip as manual only unless another state uses it", () => {
  const pack = {
    ...manifest,
    clips: { ...manifest.clips, wind: clip, manual: clip },
    ambient: ["manual", "think", "wind"],
    ambientWeights: [0, 0, 2],
  }
  expect(mediaCoverage(pack).unused).toEqual(["manual"])
  expect(planMediaMotion(pack, { ...props, previewClip: "manual" }).ids).toEqual(["manual"])
  expect(mediaCoverage({ ...pack, ambientWeights: undefined }).unused).toEqual([])
})
it("distinguishes authored, substituted, unsupported and manual clips", () => {
  const result = mediaCoverage(manifest)
  expect(result.supported).toContain("thinking")
  expect(result.substituted).toContain("love")
  expect(result.missing).toContain("sleeping")
  expect(result.supported).toContain("walking")
  expect(result.unused).toEqual([])
  expect(mediaCapabilities(manifest)).toMatchObject({
    gaze: false,
    heldPose: true,
    speaking: false,
  })
  expect(planMediaMotion(manifest, { ...props, oneShot: "tickle" }).ids).toEqual(["pat"])
  expect(planMediaMotion(manifest, { ...props, previewClip: "walk" }).ids).toEqual(["walk"])
})
it("uses authored frame durations for both scheduling and preview", () => {
  const timed = { ...clip, frameDurationsMs: [500, 80, 50] }
  expect(mediaDurationMs(timed)).toBe(630)
  expect(nextFrameTime(timed, 1)).toBe(580)
  expect(mediaFrameAt(timed, 499)).toEqual({ index: 0, ended: false })
  expect(mediaFrameAt(timed, 580)).toEqual({ index: 2, ended: false })
  expect(mediaFrameAt(timed, 630)).toEqual({ index: 2, ended: true })
})

it("preserves movement and tool aliases and advertises only activatable one shots", () => {
  expect(
    planMediaMotion(manifest, { ...props, locomotion: { mode: "walking", facing: "left" } })
  ).toMatchObject({ pool: "walking", ids: ["walk"], repeat: false })
  const pack = {
    ...manifest,
    clips: { ...manifest.clips, try: clip, run: clip, edit: clip, tool: clip },
    states: {
      ...manifest.states,
      working: ["think"],
      testing: ["try"],
      commanding: ["run"],
      editing: ["edit"],
      "using-tool": ["tool"],
    },
  }
  expect(planMediaMotion(pack, { ...props, activity: "testing" }).ids).toEqual(["try"])
  expect(planMediaMotion(pack, { ...props, activity: "editing" }).ids).toEqual(["edit"])
  expect(mediaCapabilities(manifest)).toMatchObject({
    walking: true,
    actions: expect.arrayContaining(["wave", "happy"]),
  })
  expect(mediaCapabilities(manifest).actions).not.toContain("land")
})
