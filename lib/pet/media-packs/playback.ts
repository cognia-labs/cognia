import type {
  PetSkinCapabilities,
  PetSkinRenderProps,
} from "@cognia/plugin-contract/types/pet/index"
import { ONE_SHOT_KEYS } from "@/lib/pet/live2d/state-keys"
import { PET_SKIN_CAPABILITIES } from "@/lib/pet/skin-governance"
import type { MediaClip, MediaPackManifest } from "./manifest"

export interface MediaMotionPlan {
  key: string
  state: string
  pool: string
  ids: string[]
  repeat: boolean
}

const SUBSTITUTES: Record<string, string[]> = {
  editing: ["working", "interacting", "thinking"],
  testing: ["commanding", "working", "interacting", "thinking"],
  "using-tool": ["working", "interacting", "thinking"],
  searching: ["working", "interacting", "thinking"],
  commanding: ["working", "interacting", "thinking"],
  working: ["interacting", "thinking"],
  listening: ["review", "waiting"],
  speaking: ["interacting"],
  "needs-you": ["waiting"],
  review: ["waiting"],
  falling: ["held"],
  wave: ["greeting", "pet"],
  love: ["pet", "petted"],
  tickle: ["petted", "pet"],
  petted: ["pet"],
  surprised: ["pet", "petted"],
  interacting: ["pet", "petted"],
  greeting: ["wave"],
}

const STATES = [
  "idle",
  "thinking",
  "working",
  "editing",
  "testing",
  "using-tool",
  "needs-you",
  "commanding",
  "searching",
  "review",
  "listening",
  "speaking",
  "waiting",
  "happy",
  "error",
  "sleeping",
  "held",
  "walking",
  "falling",
  "land",
  "wave",
  "love",
  "tickle",
  "petted",
  "surprised",
] as const

function matchingPool(manifest: MediaPackManifest, state: string) {
  if (manifest.states[state]) return state
  return SUBSTITUTES[state]?.find((key) => manifest.states[key])
}

export function mediaCoverage(manifest: MediaPackManifest) {
  const supported: string[] = [],
    substituted: string[] = [],
    unused: string[] = [],
    missing: string[] = []
  const automatic = new Set(manifest.ambient.filter((_, i) => manifest.ambientWeights?.[i] !== 0))
  for (const state of [...STATES, "sleepStart", "sleepEnd", "turn", "greeting", "interacting"]) {
    const match = matchingPool(manifest, state)
    if (!match) {
      missing.push(state)
      continue
    }
    if (state === match) supported.push(state)
    else substituted.push(state)
    for (const id of manifest.states[match]) automatic.add(id)
  }
  for (const id of Object.keys(manifest.clips)) if (!automatic.has(id)) unused.push(id)
  return { supported, substituted, unused, missing }
}

export function mediaCapabilities(manifest: MediaPackManifest): PetSkinCapabilities {
  const has = (key: string) => !!matchingPool(manifest, key)
  const actions = ONE_SHOT_KEYS.filter(has)
  return {
    ...PET_SKIN_CAPABILITIES.media,
    semanticStates: ["review", "waiting", "thinking", "working", "error", "sleeping"].some(has),
    oneShots: actions.length > 0,
    actions,
    walking: has("walking"),
    heldPose: has("held"),
    speaking: has("speaking"),
    locomotion: has("falling") || has("walking"),
    facing: Object.values(manifest.clips).some((clip) => !clip.noMirror),
  }
}

export function planMediaMotion(
  manifest: MediaPackManifest,
  props: PetSkinRenderProps
): MediaMotionPlan {
  const preview = props.previewClip
  if (preview && Object.hasOwn(manifest.clips, preview)) {
    return {
      key: "preview:" + preview,
      state: "preview",
      pool: "preview",
      ids: [preview],
      repeat: false,
    }
  }
  const state = props.held
    ? "held"
    : (props.oneShot ??
      (props.locomotion && props.locomotion.mode !== "resting"
        ? props.locomotion.mode
        : (props.activity ?? (props.speaking ? "speaking" : props.state))))
  const match = matchingPool(manifest, state)
  const pool = match ?? "idle"
  const ids = manifest.states[pool]
  return {
    state,
    pool,
    key:
      state === "walking"
        ? `walking:${props.locomotion?.facing}`
        : `${state}:${props.oneShot ?? ""}`,
    ids,
    repeat: !props.oneShot && state !== "walking" && ids.some((id) => manifest.clips[id].loop),
  }
}

type RasterClip = Exclude<MediaClip, { kind: "video" }>
const frameEnds = new WeakMap<RasterClip, Float64Array>()
function timeline(clip: RasterClip) {
  const cached = frameEnds.get(clip)
  if (cached) return cached
  const count = clip.kind === "frames" ? clip.frames.length : clip.frameCount
  const ends = new Float64Array(count)
  let elapsed = 0
  for (let index = 0; index < count; index++) {
    elapsed = clip.frameDurationsMs
      ? elapsed + clip.frameDurationsMs[index]
      : (index + 1) * clip.frameMs
    // Round absolute boundaries to microseconds so fractional WebM cells end on their source timestamp.
    ends[index] = Math.round(elapsed * 1000) / 1000
  }
  frameEnds.set(clip, ends)
  return ends
}

export function mediaDurationMs(clip: RasterClip) {
  const ends = timeline(clip)
  return ends[ends.length - 1]
}

export function mediaFrameAt(
  clip: RasterClip,
  elapsedMs: number
): { index: number; ended: boolean } {
  const ends = timeline(clip)
  let lo = 0,
    hi = ends.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (elapsedMs < ends[mid]) hi = mid
    else lo = mid + 1
  }
  return { index: Math.min(lo, ends.length - 1), ended: lo === ends.length }
}

export function nextFrameTime(clip: RasterClip, index: number) {
  return timeline(clip)[index]
}

/** Smooth weighted round robin. Each action pool owns its own credits across state changes. */
export type MediaRotation = Record<string, number[]>
export function nextMediaChoice(
  rotation: MediaRotation,
  pool: string,
  ids: string[],
  weights?: number[]
) {
  const credit = ids.map((_, i) => (rotation[pool]?.[i] ?? 0) + (weights?.[i] ?? 1))
  const total = weights ? weights.reduce((sum, weight) => sum + weight, 0) : ids.length
  if (!total) return null
  let index = 0
  for (let i = 1; i < credit.length; i++) if (credit[i] > credit[index]) index = i
  credit[index] -= total
  return { id: ids[index], rotation: { ...rotation, [pool]: credit } }
}
