// Messages other things put into the pet conversation (ADR-0273 §10): a plugin,
// a workflow, another conversation's Agent. A delivery is shown word for word
// under its source's name and never starts a turn. Each source may leave three
// a day; do not disturb and the quiet hours of the pet's own messages hold for
// it too; the person can stop a source.
//
// It is written only while the conversation rests. A turn that runs saves the
// transcript it started from, so a row that slipped in meanwhile would be
// deleted again; one that arrives then waits here for the turn to end, and is
// weighed once more when it does: the person may have stopped its source, asked
// for quiet or changed the pet since. What is not left in the end does not
// count toward the source's day.

import { createLogger } from "@cognia/logging"
import { isInQuietHours } from "@/lib/notifications/policy/quiet-hours"
import { PET_DELIVERY_METADATA_KEY, PET_DELIVERY_PART } from "@/lib/chat/pet-turns"
import { isPetDndActive } from "@/lib/pet/dnd"
import { localDayKey } from "@/lib/pet/push/ledger"
import type {
  PetDelivery,
  PetDeliverySource,
  PetPushSettings,
  PetState,
} from "@cognia/plugin-contract/types/pet/index"
import type { UIMessage } from "ai"

const log = createLogger("pet")

export const DELIVERIES_PER_DAY = 3
export const DELIVERY_TEXT_MAX = 4_000
const TITLE_MAX = 200
const NAME_MAX = 120
const LINK_MAX = 2_000

export type PetDeliveryRefusal =
  /** No pet, it is switched off, or it does not run here. */
  | "pet-unavailable"
  /** There is no text. */
  | "empty"
  /** The pet conversation delivering to itself. */
  | "self"
  | "stopped"
  | "dnd"
  | "quiet"
  | "cap"
  /** It could not be saved. */
  | "failed"

export type PetDeliveryResult =
  /** `queued`: accepted, and written once the turn that runs has ended. */
  { delivered: true; queued?: true } | { delivered: false; reason: PetDeliveryRefusal }

export interface PetDeliveryRequest {
  source: PetDeliverySource
  text: string
  title?: string
  link?: string
}

export interface PetDeliveryDeps {
  now(): number
  timezone(): string
  /** The pet conversation, or null when there is no pet here to receive. */
  conversationId(): string | null
  quietHours(): PetPushSettings["quietHours"]
  updateState(change: (state: PetState) => PetState): Promise<PetState>
  /** A turn runs in the conversation, or waits on the person. */
  isBusy(conversationId: string): boolean
  /** Settles once the conversation rests. */
  whenIdle(conversationId: string): Promise<void>
  /** Save the row, show it where the conversation is open, and count it unread. */
  write(conversationId: string, message: UIMessage, preview: string): Promise<void>
}

export function deliverySourceKey(source: Pick<PetDeliverySource, "kind" | "id">): string {
  return `${source.kind}:${source.id}`
}

const oneLine = (value: string | undefined, max: number) =>
  value?.replace(/\s+/g, " ").trim().slice(0, max) || undefined

function normalize(request: PetDeliveryRequest): PetDelivery | null {
  const text = request.text.trim()
  if (!text) return null
  const title = oneLine(request.title, TITLE_MAX)
  const link = request.link?.trim()
  return {
    source: {
      kind: request.source.kind,
      id: request.source.id,
      name: oneLine(request.source.name, NAME_MAX) ?? request.source.id.slice(0, NAME_MAX),
    },
    text: text.slice(0, DELIVERY_TEXT_MAX),
    ...(title ? { title } : {}),
    ...(link && link.length <= LINK_MAX && /^https?:\/\//i.test(link) ? { link } : {}),
    ...(text.length > DELIVERY_TEXT_MAX ? { truncated: true } : {}),
  }
}

export async function deliverToPet(
  request: PetDeliveryRequest,
  deps: PetDeliveryDeps
): Promise<PetDeliveryResult> {
  const key = deliverySourceKey(request.source)
  const refuse = (reason: PetDeliveryRefusal): PetDeliveryResult => {
    log.info("pet delivery refused", { source: key, reason })
    return { delivered: false, reason }
  }
  const conversationId = deps.conversationId()
  if (conversationId === null) return refuse("pet-unavailable")
  if (request.source.kind === "agent" && request.source.id === conversationId) return refuse("self")
  const delivery = normalize(request)
  if (!delivery) return refuse("empty")

  const barred = (state: PetState, now: number): PetDeliveryRefusal | null =>
    state.stoppedSources.some((stopped) => stopped.key === key)
      ? "stopped"
      : isPetDndActive(state.dndUntil, now)
        ? "dnd"
        : isInQuietHours(now, deps.quietHours(), deps.timezone())
          ? "quiet"
          : null

  // Weighed and counted in one write, so two at once cannot both be the third.
  const now = deps.now()
  const day = localDayKey(now)
  let refusal: PetDeliveryRefusal | null = null
  await deps.updateState((state) => {
    const counts = state.deliveryLedger.day === day ? state.deliveryLedger.counts : {}
    const used = counts[key] ?? 0
    refusal = barred(state, now) ?? (used >= DELIVERIES_PER_DAY ? "cap" : null)
    return refusal
      ? state
      : { ...state, deliveryLedger: { day, counts: { ...counts, [key]: used + 1 } } }
  })
  if (refusal) return refuse(refusal)

  const uncounted = (state: PetState): PetState => {
    const used = state.deliveryLedger.counts[key]
    if (state.deliveryLedger.day !== day || !used) return state
    return {
      ...state,
      deliveryLedger: { day, counts: { ...state.deliveryLedger.counts, [key]: used - 1 } },
    }
  }

  /** Write it as soon as the conversation rests, if it still may be. */
  const leave = async (): Promise<PetDeliveryResult> => {
    do {
      await deps.whenIdle(conversationId)
      // The conversation it was accepted for may be gone: cleared, or another pet's.
      let late: PetDeliveryRefusal | null =
        deps.conversationId() === conversationId ? null : "pet-unavailable"
      await deps.updateState((state) => {
        late ??= barred(state, deps.now())
        return late ? uncounted(state) : state
      })
      if (late) return refuse(late)
      // A turn may have begun while the state was read.
    } while (deps.isBusy(conversationId))
    const id = crypto.randomUUID()
    const message = {
      id,
      role: "system",
      parts: [PET_DELIVERY_PART],
      metadata: {
        turnKey: `turn:${id}`,
        createdAt: deps.now(),
        [PET_DELIVERY_METADATA_KEY]: delivery,
      },
    } as unknown as UIMessage
    try {
      await deps.write(conversationId, message, delivery.title ?? delivery.text)
    } catch (error) {
      log.warn("pet delivery was not saved", { source: key, error: messageOf(error) })
      await deps.updateState(uncounted)
      return { delivered: false, reason: "failed" }
    }
    log.info("pet delivery left", { source: key })
    return { delivered: true }
  }

  if (!deps.isBusy(conversationId)) return leave()
  // The caller is not kept waiting for a turn that may wait on the person.
  void leave().catch((error: unknown) =>
    log.warn("pet delivery was lost", { source: key, error: messageOf(error) })
  )
  log.info("pet delivery queued", { source: key })
  return { delivered: true, queued: true }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The state with `source` stopped. */
export function withSourceStopped(state: PetState, source: PetDeliverySource): PetState {
  const key = deliverySourceKey(source)
  if (state.stoppedSources.some((stopped) => stopped.key === key)) return state
  return { ...state, stoppedSources: [...state.stoppedSources, { key, name: source.name }] }
}

export function withSourceRestored(state: PetState, key: string): PetState {
  const stoppedSources = state.stoppedSources.filter((stopped) => stopped.key !== key)
  return stoppedSources.length === state.stoppedSources.length
    ? state
    : { ...state, stoppedSources }
}
