/**
 * How a row of the pet conversation says the pet, not the person, started the
 * turn (ADR-0273 §9). The pet module writes the marker; the transcript reads
 * it here, so drawing the row needs nothing of the pet's.
 */

import type { PetPushKind, PetPushMarker } from "@/types/pet/push"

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
