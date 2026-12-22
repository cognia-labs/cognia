/**
 * The pet's activity tray (ADR-0273 §8): what needs the person, what is unread
 * and what is working, in that order, across conversations, Squads, workflows,
 * external agents and scheduled runs.
 *
 * It adds no signal of its own. Conversations come from the conversation list's
 * "Needs you" / "Working" answer and their unread counts; everything else is
 * the island projection's rows. A conversation the island also lists is drawn
 * from the list's answer, so a snoozed one stays out here too. The pet's own
 * conversation is the card itself and is never listed.
 *
 * Pure, and safe to load in the card window.
 */

import type { ConversationAttention, NeedsYouReason } from "@/lib/chat/conversation-attention"
import type { IslandRowProjection, IslandSource, IslandState } from "@/lib/island/types"

export type PetActivitySection = "needs-you" | "unread" | "working"

/** The tray's order, highest first. */
export const PET_ACTIVITY_SECTIONS: readonly PetActivitySection[] = [
  "needs-you",
  "unread",
  "working",
]

export type PetActivityKind = "conversation" | Exclude<IslandSource, "chat">

export const PET_ACTIVITY_KINDS: readonly PetActivityKind[] = [
  "conversation",
  "team",
  "run",
  "scheduled",
  "external",
  "gate",
]

/** What the row says about its work (`pet.card.activity.state.*`). */
export type PetActivityState =
  "approval" | "question" | "waiting" | "failed" | "finished" | "unread" | "working"

export const PET_ACTIVITY_STATES: readonly PetActivityState[] = [
  "approval",
  "question",
  "waiting",
  "failed",
  "finished",
  "unread",
  "working",
]

export interface PetActivityRow {
  id: string
  section: PetActivitySection
  kind: PetActivityKind
  /** Empty when the work has no name of its own. */
  title: string
  state: PetActivityState
  /** When it began waiting, finished, or started working (epoch ms). */
  at: number
}

export interface PetActivity {
  /** At most {@link PET_ACTIVITY_SECTION_MAX} per section, in tray order. */
  rows: PetActivityRow[]
  /** How many there are, listed or not. */
  counts: Record<PetActivitySection, number>
}

export const PET_ACTIVITY_SECTION_MAX = 30

export const NO_PET_ACTIVITY: PetActivity = Object.freeze({
  rows: [],
  counts: Object.freeze({ "needs-you": 0, unread: 0, working: 0 }),
})

/** A conversation an input names, as its row and unread pointer hold it. */
export interface PetActivityConversation {
  id: string
  title: string
  /** Whether the conversation list shows it, so opening it lands somewhere. */
  listed: boolean
  unreadCount: number
  lastMessageAt: number
}

export interface PetActivityInputs {
  island: IslandState | null
  attention: Pick<ConversationAttention, "needsYou" | "working" | "snoozed">
  conversations: readonly PetActivityConversation[]
  /** The pet's own conversation. */
  petConversationId: string | null
}

const conversationRowId = (id: string) => `chat:${id}`

/** The conversation a row stands for, or null for other work. */
export function activityConversationId(rowId: string): string | null {
  return rowId.startsWith("chat:") ? rowId.slice("chat:".length) : null
}

const REASON_STATE: Record<NeedsYouReason, PetActivityState> = {
  approval: "approval",
  question: "question",
  elicitation: "question",
  error: "failed",
}

function islandSection(
  row: IslandRowProjection
): Pick<PetActivityRow, "section" | "state" | "at"> | null {
  if (row.stale) return null
  if (row.unread) {
    return {
      section: "unread",
      state: row.status === "failed" ? "failed" : "finished",
      at: row.unread.at,
    }
  }
  switch (row.status) {
    case "blocked":
      return {
        section: "needs-you",
        state: row.permission ? "approval" : row.question ? "question" : "waiting",
        at: row.waitingSince ?? row.updatedAt,
      }
    case "failed":
      return { section: "needs-you", state: "failed", at: row.updatedAt }
    case "working":
      return { section: "working", state: "working", at: row.startedAt }
    case "done":
    case "idle":
    case "stale":
      return null
  }
}

/** The person kept waiting longest first; otherwise the newest first. */
function compare(a: PetActivityRow, b: PetActivityRow): number {
  const order = a.section === "needs-you" ? a.at - b.at : b.at - a.at
  return order || a.id.localeCompare(b.id)
}

export function buildPetActivity(inputs: PetActivityInputs): PetActivity {
  const { attention, petConversationId } = inputs
  const rows = new Map<string, PetActivityRow>()
  // Conversations whose result a scheduled run's row already announces.
  const announced = new Set<string>()

  for (const row of inputs.island?.rows ?? []) {
    const { owner } = row
    if (owner.kind === "chat") {
      // The list's answer covers a conversation it follows; the island adds
      // only a turn that runs where the chat store holds no slice.
      const id = owner.sessionId
      if (id === petConversationId || attention.snoozed.has(id) || row.status !== "working") {
        continue
      }
    }
    if (
      (owner.kind === "gate" && owner.sessionId === petConversationId) ||
      (owner.kind === "external" && owner.chatSessionId === petConversationId)
    ) {
      if (petConversationId !== null) continue
    }
    const place = islandSection(row)
    if (!place) continue
    if (owner.kind === "scheduled" && owner.sessionId) announced.add(owner.sessionId)
    rows.set(row.id, {
      id: row.id,
      kind: row.source === "chat" ? "conversation" : row.source,
      title: row.title,
      ...place,
    })
  }

  for (const conversation of inputs.conversations) {
    if (conversation.id === petConversationId || !conversation.listed) continue
    const base = {
      id: conversationRowId(conversation.id),
      kind: "conversation" as const,
      title: conversation.title,
      at: conversation.lastMessageAt,
    }
    const reasons = attention.needsYou.get(conversation.id)
    if (reasons?.length) {
      rows.set(base.id, { ...base, section: "needs-you", state: REASON_STATE[reasons[0]] })
    } else if (attention.working.has(conversation.id) || rows.has(base.id)) {
      rows.set(base.id, { ...base, section: "working", state: "working" })
    } else if (conversation.unreadCount > 0 && !announced.has(conversation.id)) {
      rows.set(base.id, { ...base, section: "unread", state: "unread" })
    }
  }

  const bySection = PET_ACTIVITY_SECTIONS.map((section) =>
    [...rows.values()].filter((row) => row.section === section).sort(compare)
  )
  if (bySection.every((list) => list.length === 0)) return NO_PET_ACTIVITY
  return {
    rows: bySection.flatMap((list) => list.slice(0, PET_ACTIVITY_SECTION_MAX)),
    counts: {
      "needs-you": bySection[0].length,
      unread: bySection[1].length,
      working: bySection[2].length,
    },
  }
}

/** The tray's highest state, or null when it is empty. */
export function highestPetActivity(activity: PetActivity): PetActivitySection | null {
  return PET_ACTIVITY_SECTIONS.find((section) => activity.counts[section] > 0) ?? null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The activity a bridge message carries, or null when malformed. */
export function decodePetActivity(value: unknown): PetActivity | null {
  if (!isRecord(value) || !Array.isArray(value.rows) || !isRecord(value.counts)) return null
  const { counts } = value
  if (
    !PET_ACTIVITY_SECTIONS.every((section) => {
      const count = counts[section]
      return typeof count === "number" && Number.isInteger(count) && count >= 0
    })
  ) {
    return null
  }
  const valid = value.rows.every(
    (row) =>
      isRecord(row) &&
      typeof row.id === "string" &&
      row.id.length > 0 &&
      typeof row.title === "string" &&
      typeof row.at === "number" &&
      PET_ACTIVITY_SECTIONS.includes(row.section as PetActivitySection) &&
      PET_ACTIVITY_KINDS.includes(row.kind as PetActivityKind) &&
      PET_ACTIVITY_STATES.includes(row.state as PetActivityState)
  )
  return valid ? (value as unknown as PetActivity) : null
}
