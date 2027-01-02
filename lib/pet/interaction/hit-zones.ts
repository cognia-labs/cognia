import type { PetFacing, PetHitZone, PetOneShot } from "@cognia/plugin-contract/types/pet/index"

export type { PetHitZone } from "@cognia/plugin-contract/types/pet/index"

export type PetHitRegions = Partial<Record<PetHitZone, readonly number[]>>

const DEFAULT_REGIONS: PetHitRegions = {
  head: [0, 0, 1, 0.4],
  belly: [0.3, 0.62, 0.7, 1],
}

export function resolveHitZone(
  localX: number,
  localY: number,
  boxSize: number,
  facing: PetFacing = "right",
  regions: PetHitRegions = DEFAULT_REGIONS
): PetHitZone | null {
  if (boxSize <= 0 || localX < 0 || localY < 0 || localX >= boxSize || localY >= boxSize)
    return null
  const x = facing === "left" ? 1 - localX / boxSize : localX / boxSize
  const y = localY / boxSize
  for (const zone of ["tail", "belly", "head"] as const) {
    const rect = regions[zone]
    if (rect && x >= rect[0] && x <= rect[2] && y >= rect[1] && y < rect[3]) return zone
  }
  return "body"
}

/** SVG pointer dispatch already accounts for animated joints, occlusion, body dimensions and direction. */
export function resolveSvgHit(target: Element): PetHitZone | null {
  if (!target.closest('[data-pet-part="body"]')) return null
  if (target.closest('[data-joint="tail"],[data-pet-part="tail"]')) return "tail"
  if (target.closest('[data-pet-part="belly"]')) return "belly"
  if (target.closest('[data-joint="head"],[data-pet-part="face"],[data-pet-part="hat"]'))
    return "head"
  return "body"
}

const REACTIONS: Record<PetHitZone, PetOneShot> = {
  head: "love",
  belly: "tickle",
  tail: "surprised",
  body: "petted",
}

export function reactionForZone(
  zone: PetHitZone,
  available?: readonly PetOneShot[]
): PetOneShot | null {
  const reaction = REACTIONS[zone]
  if (!available || available.includes(reaction)) return reaction
  return available.includes("petted") ? "petted" : null
}
