/**
 * The collaboration part of a run's trajectory: what the plan was, how each
 * task changed hands, and what teammates said to each other.
 *
 * The board and the mailbox describe a team, not a run. They are overwritten
 * in place and shared by every run of the team, so a finished run cannot be
 * read back from them. These events are written to the run's own trajectory
 * while it works, and a reader folds them up to any point in time.
 *
 * Payloads carry ids, codes and short redacted text. Text the redaction gate
 * refuses is recorded as withheld, never dropped without a trace.
 */

import type { AgentTeamTrajectoryEvent } from "./records"

/** One task as the run saw it. `status` is the host's own board status. */
export interface CollaborationTask {
  id: string
  title: string
  /** The work stage the plan put it in, when the plan named one. */
  stage?: string
  dependencies: string[]
  assignedTo?: string
  /** The teammate that reserved or holds it. Scheduler claims are not people. */
  claimedBy?: string
  /** The teammate its holder asked to take it, until that one answers. */
  offeredTo?: string
  status: string
  order: number
}

export interface CollaborationMember {
  id: string
  name: string
  role: string
}

/** The whole plan, written when the run starts and each time it resumes. */
export interface PlanRecordedPayload {
  reason: "started" | "resumed"
  tasks: CollaborationTask[]
  members: CollaborationMember[]
}

export interface TaskChangedPayload {
  change: "added" | "updated" | "removed"
  task: CollaborationTask
  /** Which fields differ from the previous record. Empty for added and removed. */
  fields: string[]
}

export interface PeerMessagePayload {
  messageId: string
  fromId: string
  /** Absent for a message to the whole team. */
  toId?: string
  messageType: string
  taskId?: string
  /** Redacted and shortened. Absent when the redaction gate refused it. */
  text?: string
  withheld?: true
}

export interface PeerDeliveryReceipt {
  id: string
  toId: string
  status: "delivered" | "queued"
}

export interface PeerMessageDeliveredPayload {
  messageId: string
  outcome: "delivered" | "queued" | "partial" | "no_active_target" | "pii_blocked"
  receipts: PeerDeliveryReceipt[]
}

/** The trajectory kinds this module owns, with their payloads. */
export interface CollaborationPayloads {
  plan_recorded: PlanRecordedPayload
  task_changed: TaskChangedPayload
  peer_message: PeerMessagePayload
  peer_message_delivered: PeerMessageDeliveredPayload
}

export type CollaborationKind = keyof CollaborationPayloads

export type CollaborationRecord = {
  [K in CollaborationKind]: {
    kind: K
    sequence: number
    at: number
    payload: CollaborationPayloads[K]
  }
}[CollaborationKind]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === "string"
const optionalText = (value: unknown): boolean => value === undefined || isText(value)

function isTask(value: unknown): value is CollaborationTask {
  return (
    isObject(value) &&
    isText(value.id) &&
    isText(value.title) &&
    isText(value.status) &&
    typeof value.order === "number" &&
    Array.isArray(value.dependencies) &&
    value.dependencies.every(isText) &&
    optionalText(value.stage) &&
    optionalText(value.assignedTo) &&
    optionalText(value.claimedBy) &&
    optionalText(value.offeredTo)
  )
}

const VALID: { [K in CollaborationKind]: (payload: Record<string, unknown>) => boolean } = {
  plan_recorded: (payload) =>
    Array.isArray(payload.tasks) &&
    payload.tasks.every(isTask) &&
    Array.isArray(payload.members) &&
    payload.members.every(
      (member) =>
        isObject(member) && isText(member.id) && isText(member.name) && isText(member.role)
    ),
  task_changed: (payload) => isTask(payload.task) && Array.isArray(payload.fields),
  peer_message: (payload) =>
    isText(payload.messageId) &&
    isText(payload.fromId) &&
    optionalText(payload.toId) &&
    optionalText(payload.text),
  peer_message_delivered: (payload) =>
    isText(payload.messageId) &&
    isText(payload.outcome) &&
    Array.isArray(payload.receipts) &&
    payload.receipts.every(
      (receipt) => isObject(receipt) && isText(receipt.id) && isText(receipt.toId)
    ),
}

/**
 * Whether an event is part of the record people read afterwards. Such events
 * tell nothing about a member's own work, so they stay out of its prompt.
 */
export function isCollaborationKind(kind: string): kind is CollaborationKind {
  return Object.hasOwn(VALID, kind)
}

/**
 * The collaboration record an event holds, or `undefined` for every other kind
 * and for a payload this build cannot read (written by a newer one).
 */
export function readCollaborationRecord(
  event: AgentTeamTrajectoryEvent
): CollaborationRecord | undefined {
  const valid = VALID[event.kind as CollaborationKind]
  if (!valid || !event.payload || !valid(event.payload)) return undefined
  return {
    kind: event.kind,
    sequence: event.sequence,
    at: event.createdAt,
    payload: event.payload,
  } as unknown as CollaborationRecord
}
