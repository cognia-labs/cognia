// The pet's task list (pet audit F35), pure. One compact, ordered list of what
// is going on across the app, built in the main window from state it already
// holds and shown in the pet's quick menu:
//
//   waiting  a run is blocked on the person (an approval, an input, a gate)
//   failed   a conversation's last turn failed and has not been retried
//   done     a conversation finished with replies the person has not read
//   running  a conversation's turn is in flight
//
// A conversation appears once, in its most pressing state. A finished or
// failed one stays until it is handled: read (opening it clears its unread),
// or retried. Every row carries the place it opens, which the main window
// routes to exactly (never to some other pending item).

import type { AttentionItem } from "@/lib/attention/types"

export type PetTaskState = "waiting" | "failed" | "done" | "running"

/** Where a row leads. The main window owns the router and resolves it. */
export type PetTaskTarget =
  | { source: "chat"; sessionId: string }
  | { source: "run"; runId: string }
  | { source: "team"; teamId?: string }
  | { source: "fleet"; sessionId?: string }

export interface PetTaskRow {
  /** Stable across rebuilds: `chat:<sessionId>` or `attention:<attention id>`. */
  id: string
  state: PetTaskState
  /** Raw data (a conversation title, a gate title, an agent name), shown as is. */
  title: string
  /** What a waiting row waits on (a tool or gate label), raw data. */
  detail?: string
  /** When the row entered its state (epoch ms); orders rows within a state. */
  at: number
  target: PetTaskTarget
}

export interface PetTaskList {
  /** The most pressing rows, at most `PET_TASK_LIST_LIMIT`. */
  rows: PetTaskRow[]
  /** Rows before the cap, so the list can say how many more there are. */
  total: number
}

/** Rows the quick menu shows; the rest are counted. */
export const PET_TASK_LIST_LIMIT = 6
/** Longest title or detail carried across windows. */
export const PET_TASK_TEXT_MAX = 120

const STATE_ORDER: Record<PetTaskState, number> = { waiting: 0, failed: 1, done: 2, running: 3 }

/** A conversation's live status, as the chat store's per-session slice holds it. */
export interface PetTaskSessionStatus {
  status: "idle" | "streaming" | "awaiting_approval" | "error"
  /** When the current turn started streaming, if it is in flight. */
  startedAt: number | null
}

export interface PetTaskSessionInfo {
  title: string
  lastMessageAt?: number
}

export interface PetTaskListInput {
  /** The live attention projection; stale (gone) waiters are skipped. */
  attention: readonly AttentionItem[]
  /** Per-session live status from the chat store. */
  sessions: Readonly<Record<string, PetTaskSessionStatus>>
  /** Conversations with unread replies that the main list would badge. */
  unreadSessionIds: readonly string[]
  /** Titles (and last message time) of the conversations named above. */
  sessionInfo: ReadonlyMap<string, PetTaskSessionInfo>
  /** First time the publisher saw each row id in its current state (fallback `at`). */
  firstSeen: ReadonlyMap<string, number>
  now: number
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > PET_TASK_TEXT_MAX ? `${flat.slice(0, PET_TASK_TEXT_MAX - 1)}…` : flat
}

function attentionTarget(item: AttentionItem): PetTaskTarget | null {
  switch (item.source) {
    case "chat":
      return item.sessionId ? { source: "chat", sessionId: item.sessionId } : null
    case "run":
      return item.runId ? { source: "run", runId: item.runId } : null
    case "team":
      return item.teamId ? { source: "team", teamId: item.teamId } : { source: "team" }
    case "fleet": {
      const sessionId = item.fleetSession?.sessionId ?? item.sessionId
      return sessionId ? { source: "fleet", sessionId } : { source: "fleet" }
    }
  }
}

/** The key a row's first-seen time is tracked under: a row that changes state starts over. */
export function petTaskSeenKey(row: Pick<PetTaskRow, "id" | "state">): string {
  return `${row.state}:${row.id}`
}

/** Every row, ordered: waiting, failed, done, running; newest first within a state. */
export function collectPetTaskRows(input: PetTaskListInput): PetTaskRow[] {
  const rows: PetTaskRow[] = []
  const claimedSessions = new Set<string>()
  const seenAt = (id: string, state: PetTaskState) =>
    input.firstSeen.get(petTaskSeenKey({ id, state })) ?? input.now
  const titleOf = (sessionId: string) => input.sessionInfo.get(sessionId)?.title?.trim() || ""

  // Waiting: one row per chat conversation (its oldest open request), one per
  // other waiter.
  const waiting = [...input.attention]
    .filter((item) => !item.stale)
    .sort((a, b) => a.openedAt - b.openedAt)
  for (const item of waiting) {
    const target = attentionTarget(item)
    if (!target) continue
    if (target.source === "chat") {
      if (claimedSessions.has(target.sessionId)) continue
      claimedSessions.add(target.sessionId)
      const title = titleOf(target.sessionId)
      rows.push({
        id: `chat:${target.sessionId}`,
        state: "waiting",
        title: clip(title || item.title),
        ...(title && item.title ? { detail: clip(item.title) } : {}),
        at: item.openedAt,
        target,
      })
      continue
    }
    rows.push({
      id: `attention:${item.id}`,
      state: "waiting",
      title: clip(item.title),
      ...(item.detail ? { detail: clip(item.detail) } : {}),
      at: item.openedAt,
      target,
    })
  }

  // Live conversation states the attention projection did not already cover.
  for (const [sessionId, slice] of Object.entries(input.sessions)) {
    if (claimedSessions.has(sessionId) || slice.status === "idle") continue
    const title = titleOf(sessionId)
    if (!title) continue // not a conversation the person can open (yet)
    const id = `chat:${sessionId}`
    const state: PetTaskState =
      slice.status === "error"
        ? "failed"
        : slice.status === "awaiting_approval"
          ? "waiting"
          : "running"
    claimedSessions.add(sessionId)
    rows.push({
      id,
      state,
      title: clip(title),
      at: state === "running" && slice.startedAt !== null ? slice.startedAt : seenAt(id, state),
      target: { source: "chat", sessionId },
    })
  }

  // Finished with unread replies.
  for (const sessionId of input.unreadSessionIds) {
    if (claimedSessions.has(sessionId)) continue
    const info = input.sessionInfo.get(sessionId)
    const title = info?.title?.trim()
    if (!title) continue
    claimedSessions.add(sessionId)
    const id = `chat:${sessionId}`
    rows.push({
      id,
      state: "done",
      title: clip(title),
      at: info?.lastMessageAt ?? seenAt(id, "done"),
      target: { source: "chat", sessionId },
    })
  }

  rows.sort(
    (a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.at - a.at || a.id.localeCompare(b.id)
  )
  return rows
}

/** Cap ordered rows into the list the quick menu draws. */
export function capPetTaskRows(rows: readonly PetTaskRow[]): PetTaskList {
  return { rows: rows.slice(0, PET_TASK_LIST_LIMIT), total: rows.length }
}

/** Build the capped list. Pure: same input, same list. */
export function buildPetTaskList(input: PetTaskListInput): PetTaskList {
  return capPetTaskRows(collectPetTaskRows(input))
}

/** True when two lists would draw the same thing (the publisher writes only on change). */
export function samePetTaskList(a: PetTaskList | null, b: PetTaskList | null): boolean {
  if (a === b) return true
  if (!a || !b || a.total !== b.total || a.rows.length !== b.rows.length) return false
  return a.rows.every((row, i) => JSON.stringify(row) === JSON.stringify(b.rows[i]))
}
