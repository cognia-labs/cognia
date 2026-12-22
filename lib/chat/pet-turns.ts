/**
 * How a row of the pet conversation says it is not the person's: the pet
 * started the turn (ADR-0273 §9), or something delivered a message (§10). The
 * pet module writes the marker; the transcript reads it here, so drawing the
 * row needs nothing of the pet's.
 */

import type { PetPushKind, PetPushMarker } from "@/types/pet/push"
import type { PetDelivery } from "@cognia/plugin-contract/types/pet/index"

export const PET_PUSH_METADATA_KEY = "petPush"

const KINDS: ReadonlySet<string> = new Set<PetPushKind>([
  "greeting-morning",
  "greeting-evening",
  "brief",
  "offer",
  "reminder",
])

export function petPushMetadata(marker: PetPushMarker): Record<string, unknown> {
  return { [PET_PUSH_METADATA_KEY]: marker }
}

/** The marker on a message's metadata, or null for any other row. */
export function readPetPush(metadata: unknown): PetPushMarker | null {
  if (!metadata || typeof metadata !== "object") return null
  const value = (metadata as Record<string, unknown>)[PET_PUSH_METADATA_KEY]
  if (!value || typeof value !== "object") return null
  const { kind, topic } = value as { kind?: unknown; topic?: unknown }
  if (typeof kind !== "string" || !KINDS.has(kind)) return null
  return {
    kind: kind as PetPushKind,
    ...(typeof topic === "string" && topic ? { topic } : {}),
  }
}

export const PET_DELIVERY_METADATA_KEY = "petDelivery"
/** The row's one part. It holds no text, so no reader takes it for something said. */
export const PET_DELIVERY_PART = { type: "pet-delivery" } as const

const SOURCE_KINDS: ReadonlySet<string> = new Set(["plugin", "workflow", "agent"])

/** The delivery a row holds, or null for any other row. */
export function readPetDelivery(metadata: unknown): PetDelivery | null {
  if (!metadata || typeof metadata !== "object") return null
  const value = (metadata as Record<string, unknown>)[PET_DELIVERY_METADATA_KEY]
  if (!value || typeof value !== "object") return null
  const { source, text, title, link, truncated } = value as Record<string, unknown>
  if (typeof text !== "string" || !source || typeof source !== "object") return null
  const { kind, id, name } = source as Record<string, unknown>
  if (typeof kind !== "string" || !SOURCE_KINDS.has(kind)) return null
  if (typeof id !== "string" || typeof name !== "string") return null
  return {
    source: { kind: kind as PetDelivery["source"]["kind"], id, name },
    text,
    ...(typeof title === "string" && title ? { title } : {}),
    ...(typeof link === "string" && /^https?:\/\//i.test(link) ? { link } : {}),
    ...(truncated === true ? { truncated } : {}),
  }
}

/** The markers of a row, for a summary that leaves the rest of its metadata out. */
export function petRowOf(
  metadata: unknown
): { petPush?: PetPushMarker; petDelivery?: PetDelivery } | undefined {
  const petPush = readPetPush(metadata)
  const petDelivery = readPetDelivery(metadata)
  if (!petPush && !petDelivery) return undefined
  return { ...(petPush ? { petPush } : {}), ...(petDelivery ? { petDelivery } : {}) }
}
