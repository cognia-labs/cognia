// Wire types and validators for the remote pet page (ADR-0219 as amended by
// ADR-0273 §12).
//
// A paired phone or browser shows the DESKTOP's pet: the figure, do not
// disturb, and a way into the pet conversation. These are the shapes that
// cross that wire, published in `protocol/companion-response-schemas.json`
// (`PetRemote*` defs) and `protocol/companion-request-schemas.json` (`pet_*`).
//
// The request parser runs on the host even though the companion server
// validates against the published schema first: the desktop-writes bridge is
// also reachable from a headless Node backend and from tests.

import type { PetUnavailableReason } from "@/lib/pet/access/availability"
import { isValidPetDndDuration, MAX_PET_DND_MS } from "@/lib/pet/dnd"
import { isPetBones } from "@/lib/pet/figure/look"
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"

/** Why the host pet cannot be reached from this device right now. */
export type PetRemoteUnavailableReason =
  | PetUnavailableReason
  /** The host is a headless Node backend. It has no pet; only a desktop does. */
  | "headless-host"

export type PetRemoteAvailability =
  { available: true } | { available: false; reason: PetRemoteUnavailableReason }

/** The figure as a phone draws it: the desktop's SVG look. */
export interface PetRemoteFigure {
  /** The pet figure window is open on the desktop. */
  visible: boolean
  /** The look the desktop's SVG skin draws. Skin files stay on the desktop. */
  bones: PetBones
}

export interface PetRemoteSnapshot {
  availability: PetRemoteAvailability
  /** Null on a headless host, or before the desktop has an account to seed the look from. */
  figure: PetRemoteFigure | null
  /** When do not disturb ends on the host clock (epoch ms), or null when it is off. */
  dndUntil: number | null
  /** The host clock when the snapshot was taken, so `dndUntil` can be aged. */
  hostTime: number
  /**
   * The pet's conversation, which the page opens in the paired chats. Null
   * without a pet, or while the pet is switched off: the conversation is an
   * ordinary one then (ADR-0273 §2).
   */
  conversationId: string | null
}

export type PetDndSetRequest = { action: "start"; durationMs: number } | { action: "end" }

export type PetDndSetResult =
  | { ok: true; dndUntil: number | null }
  | { ok: false; refusal: { code: PetRemoteUnavailableReason } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** `pet_dnd_set`: start for a valid length, or end. Throws on anything else. */
export function parsePetDndSetRequest(payload: Record<string, unknown>): PetDndSetRequest {
  if (payload.action === "end") return { action: "end" }
  if (payload.action !== "start") throw new Error('action must be "start" or "end"')
  const durationMs = payload.durationMs
  if (typeof durationMs !== "number" || !isValidPetDndDuration(durationMs)) {
    throw new Error(`durationMs must be a positive number of at most ${MAX_PET_DND_MS}`)
  }
  return { action: "start", durationMs }
}

/** Structural check of what a host answered to `pet_get`. */
export function isPetRemoteSnapshot(value: unknown): value is PetRemoteSnapshot {
  if (!isRecord(value)) return false
  const availability = value.availability
  if (!isRecord(availability) || typeof availability.available !== "boolean") return false
  if (!availability.available && typeof availability.reason !== "string") return false
  if (!isNonNegativeNumber(value.hostTime)) return false
  if (value.dndUntil !== null && !isNonNegativeNumber(value.dndUntil)) return false
  if (value.conversationId !== null && !isNonEmptyString(value.conversationId)) return false
  const figure = value.figure
  if (figure === null) return true
  return isRecord(figure) && typeof figure.visible === "boolean" && isPetBones(figure.bones)
}
