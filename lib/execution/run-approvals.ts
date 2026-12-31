/**
 * The approvals an unattended run is waiting on, for a paired phone (ADR-0224).
 *
 * `execution_run_approval_list` and `execution_run_approval_respond` are the phone's side of a
 * parked run: the pending `tool_approval` interrupts unattended turns raised
 * and the pending `bot_approval` interrupts Bot handlers raised, and an answer
 * to one of them.
 *
 * The answer is the human approval itself, the way `agent_resolve_permission` answers a
 * permission request on a paired chat, so it carries no admin lease: on a
 * headless host the phone could not get its own lease approved, and an
 * approval that needs a second device to approve the approval is not one a
 * person can give from the lock screen. What keeps it narrow:
 *
 *   - only these two interrupt kinds, only while pending;
 *   - it goes through `executeRunControlCommand`, the cockpit's own gate, so
 *     revision checks, idempotency, expiry and the run kind's handler (the
 *     agent-turn handler resolves the parked request) apply unchanged;
 *   - the actor is the authenticated device the host stamped
 *     (`callerDeviceId`), never one the payload names.
 */

import type { PendingOutboundTarget, PermissionClass } from "@cognia/agent-config-types"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { localConsoleOperatorIds } from "@/lib/execution/local-operator"
import type { Page } from "@/lib/tauri/companion-paging"
import type {
  ExecutionRunInterrupt,
  ExecutionRunKind,
} from "@cognia/plugin-contract/types/execution/run"

import { outboundGrantableForRequest } from "@/lib/policy/action-review/policy"

import { runApprovalOutbound } from "./run-approval-outbound"
import { executeRunControlCommand, type RunControlResult } from "./run-control"
import { isInterruptExpired } from "./run-status"
import {
  RUN_APPROVAL_TYPES,
  announceRunApprovalResolved,
  isRunApprovalType,
  type RunApprovalType,
} from "./run-approval-push"

/** Largest Bot approval detail a phone gets inline; a bigger one is opened on the host. */
export const RUN_APPROVAL_DETAIL_MAX_CHARS = 4_000

/** Page sizes for `execution_run_approval_list` (ADR-0175 page-token). */
export const RUN_APPROVAL_PAGE_SIZE_DEFAULT = 50
export const RUN_APPROVAL_PAGE_SIZE_MAX = 200

const PAGE_TOKEN_PREFIX = "ra:"

/** A list request this host cannot answer: a bad size or a token it never issued. */
export class RunApprovalListRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RunApprovalListRequestError"
  }
}

type ListPosition = Pick<ExecutionRunInterrupt, "createdAt" | "id">

/** Oldest first. The id tells apart what was asked in the same millisecond. */
const inListOrder = (a: ListPosition, b: ListPosition) =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * Opaque to the client: the last row of the page before. A position, not a
 * count: what is answered while the pages are read does not move the next one.
 */
function encodePageToken({ createdAt, id }: ListPosition): string {
  return `${PAGE_TOKEN_PREFIX}${createdAt}:${id}`
}

function parsePageToken(token: unknown): ListPosition | null {
  if (typeof token !== "string" || !token.startsWith(PAGE_TOKEN_PREFIX)) return null
  const [, createdAt, id] = /^(\d+):(.+)$/s.exec(token.slice(PAGE_TOKEN_PREFIX.length)) ?? []
  return id ? { createdAt: Number(createdAt), id } : null
}

export function parseRunApprovalListRequest(payload: Record<string, unknown>): {
  pageSize: number
  after?: ListPosition
  interruptId?: string
} {
  let pageSize = RUN_APPROVAL_PAGE_SIZE_DEFAULT
  const rawSize = payload.pageSize
  if (rawSize !== undefined) {
    if (
      typeof rawSize !== "number" ||
      !Number.isSafeInteger(rawSize) ||
      rawSize < 1 ||
      rawSize > RUN_APPROVAL_PAGE_SIZE_MAX
    ) {
      throw new RunApprovalListRequestError(
        `pageSize must be an integer from 1 to ${RUN_APPROVAL_PAGE_SIZE_MAX}`
      )
    }
    pageSize = rawSize
  }
  const { interruptId, pageToken } = payload
  if (interruptId !== undefined && (typeof interruptId !== "string" || !interruptId)) {
    throw new RunApprovalListRequestError("interruptId must be the id of an approval")
  }
  const after = pageToken === undefined ? undefined : parsePageToken(pageToken)
  if (after === null) {
    throw new RunApprovalListRequestError("pageToken is not a token this host issued")
  }
  return { pageSize, ...(after ? { after } : {}), ...(interruptId ? { interruptId } : {}) }
}

export interface RunApprovalSummary {
  interruptId: string
  runId: string
  type: RunApprovalType
  /** What the question is ("Approve im_send (outbound message)", a Bot's title). */
  title: string
  /** The run it belongs to ("Bot: Release notes", "Scheduled task: Digest"). */
  runTitle: string
  runKind: ExecutionRunKind
  toolName?: string
  permissionClass?: PermissionClass
  /** A Bot's own message to the approver. */
  message?: string
  risk?: "low" | "medium" | "high"
  /** A Bot's proposal, when small enough to show on a phone. */
  detail?: Record<string, unknown>
  /** The proposal exists but is too large to show inline. */
  detailTruncated?: boolean
  /**
   * A parked outbound tool request (ADR-0239): who it delivers to, and
   * whether the phone may offer "allow for this request" (every recipient is
   * named). Read from the host's memory (`run-approval-outbound.ts`).
   */
  outbound?: { recipients: PendingOutboundTarget[]; allowForRequest: boolean }
  createdAt: number
  expiresAt: number
}

/**
 * One page of the approvals still waiting on a person, oldest first, or with
 * `interruptId` that one alone while it still waits. A page costs what it
 * holds: only its own rows are looked up.
 */
export async function listRunApprovals(
  payload: Record<string, unknown> = {},
  now: number = Date.now()
): Promise<Page<RunApprovalSummary>> {
  const { pageSize, after, interruptId } = parseRunApprovalListRequest(payload)
  const db = getDb()
  const pending = interruptId
    ? [await db.executionRunInterrupts.get(interruptId)]
    : await db.executionRunInterrupts.where("status").equals("pending").toArray()
  const waiting = pending
    .filter(
      (row): row is ExecutionRunInterrupt =>
        row?.status === "pending" &&
        isRunApprovalType(row.type) &&
        !isInterruptExpired(row, now) &&
        (!after || inListOrder(row, after) > 0)
    )
    .sort(inListOrder)
  const items: RunApprovalSummary[] = []
  let read = 0
  // A row whose run is gone is not shown, so the page is filled from the next ones.
  while (items.length < pageSize && read < waiting.length) {
    const rows = waiting.slice(read, read + pageSize - items.length)
    read += rows.length
    const runs = await db.executionRuns.bulkGet(rows.map((row) => row.runId))
    rows.forEach((row, index) => {
      const run = runs[index]
      if (run) items.push(summarise(row, run.title, run.kind))
    })
  }
  return {
    items,
    ...(read < waiting.length ? { nextPageToken: encodePageToken(waiting[read - 1]) } : {}),
  }
}

function summarise(
  row: ExecutionRunInterrupt,
  runTitle: string,
  runKind: ExecutionRunKind
): RunApprovalSummary {
  const detail = row.approvalDetail
  const detailSize = detail ? JSON.stringify(detail).length : 0
  const outbound = row.type === "tool_approval" ? runApprovalOutbound(row.id) : undefined
  return {
    interruptId: row.id,
    runId: row.runId,
    type: row.type as RunApprovalType,
    title: row.title,
    runTitle,
    runKind,
    ...(row.toolName ? { toolName: row.toolName } : {}),
    ...(row.permissionClass ? { permissionClass: row.permissionClass } : {}),
    ...(row.approvalMessage ? { message: row.approvalMessage } : {}),
    ...(row.approvalRisk ? { risk: row.approvalRisk } : {}),
    ...(detail && detailSize <= RUN_APPROVAL_DETAIL_MAX_CHARS ? { detail } : {}),
    ...(detail && detailSize > RUN_APPROVAL_DETAIL_MAX_CHARS ? { detailTruncated: true } : {}),
    ...(outbound?.enforced
      ? {
          outbound: {
            recipients: outbound.targets,
            allowForRequest: outboundGrantableForRequest(outbound),
          },
        }
      : {}),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  }
}

export type RunApprovalRespondOutcome =
  | { ok: true; status: "approved" | "denied" }
  | {
      ok: false
      reason: "invalid-payload" | "gone" | NonNullable<RunControlResult["reason"]>
      field?: string
    }

function readString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export interface RespondDeps {
  execute?: typeof executeRunControlCommand
  operatorIds?: () => readonly string[]
  announceResolved?: typeof announceRunApprovalResolved
}

/** Answer one pending approval as the calling device. */
export async function respondRunApproval(
  payload: Record<string, unknown>,
  deps: RespondDeps = {}
): Promise<RunApprovalRespondOutcome> {
  const interruptId = readString(payload, "interruptId")
  if (!interruptId) return { ok: false, reason: "invalid-payload", field: "interruptId" }
  const decision = payload.decision
  if (decision !== "approve" && decision !== "deny") {
    return { ok: false, reason: "invalid-payload", field: "decision" }
  }
  const forRequest = payload.forRequest
  if (forRequest !== undefined && typeof forRequest !== "boolean") {
    return { ok: false, reason: "invalid-payload", field: "forRequest" }
  }
  const deviceId = readString(payload, "callerDeviceId")
  if (!deviceId) return { ok: false, reason: "invalid-payload", field: "callerDeviceId" }
  const displayName = readString(payload, "deviceName")

  const interrupt = await getDb().executionRunInterrupts.get(interruptId)
  if (!interrupt || !isRunApprovalType(interrupt.type) || interrupt.status !== "pending") {
    return { ok: false, reason: "gone" }
  }
  const run = await getExecutionRun(interrupt.runId)
  if (!run) return { ok: false, reason: "gone" }

  const result = await (deps.execute ?? executeRunControlCommand)(
    {
      runId: run.id,
      action: decision,
      // One key per decision AT the revision it was made against. A redelivery
      // of the same press dedups on it, while a press made after a refusal
      // (every refusal is journalled, so it moves the revision) is a new
      // attempt: the control gate keeps a refusal as the key's final answer,
      // so a key without the revision would answer every retry with the first
      // `revision_conflict` and leave the approval pending for good. A decision
      // that did land resolves the interrupt, which the `pending` check above
      // turns into `gone` before any second attempt reaches the gate.
      idempotencyKey: `run-approval:${interruptId}:${decision}:r${run.currentRevision}`,
      expectedRevision: run.currentRevision,
      actor: { remoteUserId: deviceId, ...(displayName ? { displayName } : {}) },
      interruptId,
      // Only an allow can be for the request; the outbound policy grants it
      // only when every recipient is named (ADR-0239).
      ...(decision === "approve" && forRequest === true ? { forRequest: true } : {}),
    },
    { operatorIds: [...(deps.operatorIds ?? localConsoleOperatorIds)(), deviceId] }
  )
  if (!result.accepted) return { ok: false, reason: result.reason ?? "source_rejected" }
  const status = decision === "approve" ? "approved" : "denied"
  // A parked tool approval announces its own resolution when the turn wakes;
  // a Bot's approval or a request's is only observed at its next look, so say
  // it now.
  if (interrupt.type !== "tool_approval") {
    await (deps.announceResolved ?? announceRunApprovalResolved)({
      interruptId,
      runId: run.id,
      status,
    })
  }
  return { ok: true, status }
}

export { RUN_APPROVAL_TYPES }
