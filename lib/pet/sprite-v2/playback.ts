import type { PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { quantizeSpriteLookDirection } from "@/lib/pet/skin-governance"
import type { SpriteAnimation, SpriteAtlasRows, SpriteProfile } from "./import"

type Pose = Omit<PetSkinRenderProps, "bones" | "size">

const ROWS: readonly SpriteAnimation[] = [
  { row: 0, durations: [280, 110, 110, 140, 140, 320] },
  { row: 1, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
  { row: 2, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
  { row: 3, durations: [140, 140, 140, 280] },
  { row: 4, durations: [140, 140, 140, 140, 280] },
  { row: 5, durations: [140, 140, 140, 140, 140, 140, 140, 240] },
  { row: 6, durations: [150, 150, 150, 150, 150, 260] },
  { row: 7, durations: [120, 120, 120, 120, 120, 220] },
  { row: 8, durations: [150, 150, 150, 150, 150, 280] },
]

const TOUCHES: Record<string, SpriteAnimation> = {
  wave: ROWS[3],
  happy: ROWS[4],
  petted: { row: 0, frames: [0, 1, 2, 1, 0], durations: [130, 110, 190, 130, 130] },
  love: { row: 3, frames: [1, 2, 1, 2, 0], durations: [200, 200, 200, 200, 180] },
  tickle: { row: 4, frames: [0, 1, 2, 1, 2, 0], durations: [110, 120, 115, 120, 130, 150] },
  surprised: { row: 6, frames: [0, 1, 2, 1], durations: [160, 100, 230, 150] },
  land: { row: 4, frames: [3, 4, 0], durations: [140, 190, 210] },
}

export function spriteAction(props: Pose) {
  if (props.previewClip) return props.previewClip
  if (props.held) return "held"
  if (props.oneShot) return props.oneShot
  if (props.locomotion?.mode === "walking")
    return props.locomotion.facing === "left" ? "runLeft" : "runRight"
  if (props.locomotion?.mode === "falling") return "falling"
  return props.activity ?? (props.speaking ? "speaking" : props.state)
}

export function localLook(props: Pose, previousIndex?: number) {
  const target = props.lookTarget
  if (!target) return null
  return quantizeSpriteLookDirection(
    { x: props.locomotion?.facing === "left" ? -target.x : target.x, y: target.y },
    { previousIndex }
  )
}

export function resolveSpriteAnimation(
  props: Pose,
  atlasRows: SpriteAtlasRows = 11,
  profile?: SpriteProfile
): SpriteAnimation {
  const action = spriteAction(props)
  const authored = profile?.animations[action]
  if (
    atlasRows === 11 &&
    props.state === "idle" &&
    !props.oneShot &&
    !props.held &&
    !props.previewClip &&
    (!props.locomotion || props.locomotion.mode === "resting") &&
    props.lookTarget &&
    !props.reducedMotion &&
    !props.paused &&
    !(authored && action !== "idle")
  ) {
    const look = localLook(props)
    if (look) return { row: look.row, durations: [1], fixedFrame: look.frame }
  }
  if (authored)
    return authored.frames?.length === 1
      ? { ...authored, fixedFrame: authored.frames[0] }
      : authored
  if (action === "runRight") return ROWS[1]
  if (action === "runLeft") return ROWS[2]
  if (props.held) return ROWS[0]
  if (props.oneShot) return TOUCHES[props.oneShot]
  if (props.locomotion?.mode === "falling") return ROWS[4]
  if (action === "searching" || action === "listening") return ROWS[8]
  if (action === "testing" && profile?.animations.commanding) return profile.animations.commanding
  if (["working", "editing", "testing", "using-tool", "commanding"].includes(action))
    return profile?.animations.working ?? ROWS[7]
  if (action === "speaking") return ROWS[3]
  const stateAnimation = profile?.animations[props.state]
  if (stateAnimation) return stateAnimation
  switch (props.state) {
    case "waiting":
      return ROWS[6]
    case "review":
      return ROWS[8]
    case "thinking":
    case "interacting":
      return ROWS[7]
    case "error":
      return ROWS[5]
    case "greeting":
      return ROWS[3]
    case "happy":
      return ROWS[4]
    case "idle":
    case "sleeping":
      return ROWS[0]
  }
}

export function spriteFrameDurations(durations: readonly number[], lowPower = false) {
  return lowPower ? durations.map((ms) => Math.max(ms, Math.ceil(1000 / 12))) : durations
}
