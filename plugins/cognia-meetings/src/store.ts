import type { PluginContext, PluginDexieAPI } from "@cognia/plugin-sdk"
import { DEXIE_TABLES, INTEGRATION_ID, PLUGIN_ID } from "./env"
import {
  assertAttendanceTransition,
  canCommitPageForGeneration,
  isActiveOrUnresolvedAttendance,
  isQuarantinedAttendance,
  isTerminalAttendance,
  nextCaptureForAttendance,
} from "./state-machine"
import {
  MeetingError,
  type ArtifactKind,
  type AttendanceStatus,
  type CaptureStatus,
  type ContentGap,
  type DedupConfidence,
  type MeetingActionItem,
  type MeetingArtifact,
  type MeetingErrorInfo,
  type MeetingOperation,
  type MeetingPage,
  type MeetingSession,
  type MeetingSourceEvent,
  type NormalizedMeetingEventItem,
  type PersonalEntryEvidence,
  type ScheduledMeeting,
  type TranscriptSearchHit,
  type TranscriptSegment,
} from "./types"

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Deterministic FNV-1a 64-bit hex digest (sync, safe inside Dexie transactions without async WebCrypto). */
export function deterministicHashHex(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0xcbf29ce4
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch ^ (i & 0xff)
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
}

export interface PageCommitResult {
  committed: boolean
  reason?: "not-found" | "fenced" | "cap-reached"
  insertedEvents: number
  insertedSegments: number
  updatedSegments: number
  meetingEndedDetected: boolean
  session?: MeetingSession
}

export interface RetentionPruneResult {
  prunedSourceEvents: number
  prunedSegments: number
  prunedArtifacts: number
}

interface SessionTransition {
  sessionId: string
  toAttendance: AttendanceStatus
  expectedGeneration?: number
  patch?: Partial<
    Pick<
      MeetingSession,
      | "capture"
      | "artifact"
      | "personalEvidence"
      | "remoteOutcome"
      | "lastError"
      | "cursor"
      | "pinSecretKey"
      | "deadlineAt"
      | "lobbyDeadlineAt"
    >
  >
  refPatch?: Partial<MeetingSession["ref"]>
  coveragePatch?: Partial<MeetingSession["coverage"]>
  appendGap?: ContentGap
  bumpGeneration?: boolean
  operationUpdate?: {
    operationId: string
    status: MeetingOperation["status"]
    remoteOutcome?: MeetingOperation["remoteOutcome"]
    providerRequestId?: string
    detail?: string
    error?: MeetingErrorInfo
  }
}

type MeetingEvent = Parameters<PluginContext["integrations"]["publishEvent"]>[0]

// A single ordered queue per meeting. Only its first event can be in flight.
interface MeetingOutbox {
  sessionId: string
  connectionRef: string
  expectedRevision?: number
  expectedIssuer?: string
  events: MeetingEvent[]
  nextAttemptAt: number
  failures: number
  leaseId?: string
}

const RETRY_INTERVAL_MS = 60_000
const MAX_RETRY_DELAY_MS = 30 * RETRY_INTERVAL_MS
/** Transcript segments a search decodes at a time. */
const SEARCH_PAGE_SIZE = 500

export class MeetingStore {
  constructor(
    private readonly dexie: PluginDexieAPI,
    private readonly now: () => number = Date.now,
    private readonly onEventQueued?: (sessionId: string) => void
  ) {}

  private sessionsTable() {
    return this.dexie.table<MeetingSession, string>(DEXIE_TABLES.sessions)
  }

  private operationsTable() {
    return this.dexie.table<MeetingOperation, string>(DEXIE_TABLES.operations)
  }

  private sourceEventsTable() {
    return this.dexie.table<MeetingSourceEvent, string>(DEXIE_TABLES.sourceEvents)
  }

  private segmentsTable() {
    return this.dexie.table<TranscriptSegment, string>(DEXIE_TABLES.transcriptSegments)
  }

  private artifactsTable() {
    return this.dexie.table<MeetingArtifact, string>(DEXIE_TABLES.artifacts)
  }

  private outboxTable() {
    return this.dexie.table<MeetingOutbox, string>(DEXIE_TABLES.eventOutbox)
  }

  /** Called inside the state change transaction. Never persist meeting content in the queue. */
  private async enqueueEvent(session: MeetingSession, artifact?: MeetingArtifact): Promise<void> {
    const { accountId, connectionRef, connectionRevision, issuer } = session.ref
    if (session.mode !== "participant-bot" || !accountId || !connectionRef) return
    const eventType = artifact ? "meeting.artifact.ready" : "meeting.session.status"
    // Regenerating an artifact keeps its id, and the Host drops a delivery id it
    // has already accepted, so each generation needs its own.
    const id = artifact
      ? `${eventType}:${artifact.id}:${artifact.updatedAt}`
      : `${eventType}:${session.id}:${session.controlRevision}`
    const queue: MeetingOutbox = (await this.outboxTable().get(session.id)) ?? {
      sessionId: session.id,
      connectionRef,
      expectedRevision: connectionRevision,
      expectedIssuer: issuer,
      events: [],
      nextAttemptAt: 0,
      failures: 0,
    }
    if (queue.events.some((event) => event.id === id)) return
    queue.events.push({
      schemaVersion: 1,
      id,
      deliveryId: id,
      pluginId: PLUGIN_ID,
      integrationId: INTEGRATION_ID,
      accountId,
      eventType,
      resource: { kind: "meeting", id: session.id },
      occurredAt: new Date(artifact?.updatedAt ?? session.updatedAt).toISOString(),
      receivedAt: new Date(this.now()).toISOString(),
      payload: artifact
        ? { artifactId: artifact.id, kind: artifact.kind }
        : { attendance: session.attendance, controlRevision: session.controlRevision },
    })
    await this.outboxTable().put(queue)
  }

  async dueEventSessions(): Promise<string[]> {
    const now = this.now()
    return (await this.outboxTable().toArray())
      .filter((row) => row.nextAttemptAt <= now)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
      .map((row) => row.sessionId)
  }

  async claimEvent(sessionId: string, leaseId: string) {
    const table = this.outboxTable()
    return this.dexie.rawDb().transaction("rw", [table], async () => {
      const row = await table.get(sessionId)
      const now = this.now()
      if (!row || row.nextAttemptAt > now) return
      // A crashed publisher can be replaced on the next maintenance tick.
      await table.put({ ...row, leaseId, nextAttemptAt: now + RETRY_INTERVAL_MS })
      return {
        event: row.events[0]!,
        connectionRef: row.connectionRef,
        expectedRevision: row.expectedRevision,
        expectedIssuer: row.expectedIssuer,
      }
    })
  }

  async ownsEvent(sessionId: string, leaseId: string): Promise<boolean> {
    const row = await this.outboxTable().get(sessionId)
    return row?.leaseId === leaseId && row.nextAttemptAt > this.now()
  }

  async finishEvent(sessionId: string, leaseId: string, delivered: boolean): Promise<boolean> {
    const table = this.outboxTable()
    return this.dexie.rawDb().transaction("rw", [table], async () => {
      const row = await table.get(sessionId)
      if (!row || row.leaseId !== leaseId) return false
      if (delivered) row.events.shift()
      if (!row.events.length) {
        await table.delete(sessionId)
        return false
      }
      const delay = Math.min(MAX_RETRY_DELAY_MS, RETRY_INTERVAL_MS * 2 ** row.failures)
      await table.put({
        ...row,
        leaseId: undefined,
        failures: delivered ? 0 : row.failures + 1,
        nextAttemptAt: delivered ? 0 : this.now() + delay,
      })
      return delivered
    })
  }

  private schedulesTable() {
    return this.dexie.table<ScheduledMeeting, string>(DEXIE_TABLES.schedules)
  }

  async listSessions(): Promise<MeetingSession[]> {
    const rows = await this.sessionsTable().toArray()
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async getSession(id: string): Promise<MeetingSession | undefined> {
    return this.sessionsTable().get(id)
  }

  async findSessionByRequestId(requestId: string): Promise<MeetingSession | undefined> {
    return this.sessionsTable().where("requestId").equals(requestId).first()
  }

  async listOperations(sessionId: string): Promise<MeetingOperation[]> {
    const rows = await this.operationsTable().where("sessionId").equals(sessionId).toArray()
    return rows.sort((a, b) => b.createdAt - a.createdAt)
  }

  async findOperationByRequestId(
    sessionId: string,
    requestId: string
  ): Promise<MeetingOperation | undefined> {
    const rows = await this.operationsTable().where("sessionId").equals(sessionId).toArray()
    return rows.find((row) => row.requestId === requestId)
  }

  async listSegments(sessionId: string): Promise<TranscriptSegment[]> {
    const rows = await this.segmentsTable().where("sessionId").equals(sessionId).toArray()
    return rows.sort((a, b) => {
      const ta = a.startTimeMs ?? a.receivedAt
      const tb = b.startTimeMs ?? b.receivedAt
      return ta - tb || a.receivedAt - b.receivedAt
    })
  }

  async listArtifacts(sessionId: string): Promise<MeetingArtifact[]> {
    const rows = await this.artifactsTable().where("sessionId").equals(sessionId).toArray()
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async listSourceEvents(sessionId: string): Promise<MeetingSourceEvent[]> {
    const rows = await this.sourceEventsTable().where("sessionId").equals(sessionId).toArray()
    return rows.sort((a, b) => a.receivedAt - b.receivedAt)
  }

  /**
   * Returns any active or quarantined participant-bot session for `connectionRef`.
   * Used to enforce max 1 active session per bot connection and block new joins
   * while `join_unknown` / `leave_unconfirmed` / `needs_operator` exist.
   */
  async findBlockingSessionForConnection(
    connectionRef: string,
    excludeSessionId?: string
  ): Promise<MeetingSession | undefined> {
    if (!connectionRef) return undefined
    const rows = await this.sessionsTable().toArray()
    return rows.find(
      (row) =>
        row.id !== excludeSessionId &&
        row.mode === "participant-bot" &&
        row.connectionRef === connectionRef &&
        isActiveOrUnresolvedAttendance(row.attendance)
    )
  }

  async createSession(
    session: MeetingSession,
    initialOp: MeetingOperation
  ): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    const tables = [this.sessionsTable(), this.operationsTable(), this.outboxTable()]
    const result = await db.transaction("rw", tables, async () => {
      const existing = await this.sessionsTable()
        .where("requestId")
        .equals(session.requestId)
        .first()
      if (existing) return existing

      if (session.mode === "participant-bot" && session.connectionRef) {
        const rows = await this.sessionsTable().toArray()
        const quarantined = rows.find(
          (row) =>
            row.mode === "participant-bot" &&
            row.connectionRef === session.connectionRef &&
            isQuarantinedAttendance(row.attendance)
        )
        if (quarantined) {
          throw new MeetingError(
            "owner-conflict",
            `Bot connection has an unresolved session (${quarantined.id}: ${quarantined.attendance}); reconcile it before starting a new meeting.`
          )
        }
      }

      await this.sessionsTable().put(session)
      await this.operationsTable().put(initialOp)
      await this.enqueueEvent(session)
      return session
    })
    if (result === session) this.onEventQueued?.(session.id)
    return result
  }

  async putOperation(op: MeetingOperation): Promise<MeetingOperation> {
    await this.operationsTable().put(op)
    return op
  }

  /**
   * Atomically reserve a join intent (`prepared -> joining`) before dispatching
   * any outbound HTTP call, enforcing single active session per bot connection.
   */
  async commitJoinIntent(args: {
    sessionId: string
    expectedControlRevision?: number
    requestId: string
    operationId: string
    pinSecretKey?: string
    lobbyDeadlineAt?: number
  }): Promise<{ session: MeetingSession; operation: MeetingOperation; duplicate: boolean }> {
    const db = this.dexie.rawDb()
    const tables = [this.sessionsTable(), this.operationsTable(), this.outboxTable()]
    const result = await db.transaction("rw", tables, async () => {
      const session = await this.sessionsTable().get(args.sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${args.sessionId}" not found.`)
      }
      const ops = await this.operationsTable().where("sessionId").equals(args.sessionId).toArray()
      const existingOp = ops.find((op) => op.requestId === args.requestId && op.kind === "join")
      if (existingOp) {
        return { session, operation: existingOp, duplicate: true }
      }
      if (
        args.expectedControlRevision !== undefined &&
        session.controlRevision !== args.expectedControlRevision
      ) {
        throw new MeetingError(
          "revision-conflict",
          `Expected controlRevision ${args.expectedControlRevision}, found ${session.controlRevision}.`
        )
      }
      if (session.mode !== "participant-bot") {
        throw new MeetingError(
          "unsupported-capability",
          "Only participant-bot sessions can execute remote bot join."
        )
      }
      if (session.attendance !== "prepared") {
        throw new MeetingError("revision-conflict", "Only prepared sessions can start a new join.")
      }
      if (session.connectionRef) {
        const all = await this.sessionsTable().toArray()
        const conflict = all.find(
          (row) =>
            row.id !== session.id &&
            row.mode === "participant-bot" &&
            row.connectionRef === session.connectionRef &&
            isActiveOrUnresolvedAttendance(row.attendance)
        )
        if (conflict) {
          throw new MeetingError(
            "owner-conflict",
            `Bot connection already has active or unresolved session ${conflict.id} (${conflict.attendance}).`
          )
        }
      }

      const at = this.now()
      const nextSession: MeetingSession = {
        ...session,
        attendance: "joining",
        controlRevision: session.controlRevision + 1,
        joinDispatched: false,
        ...(args.pinSecretKey ? { pinSecretKey: args.pinSecretKey } : {}),
        ...(args.lobbyDeadlineAt ? { lobbyDeadlineAt: args.lobbyDeadlineAt } : {}),
        lastError: undefined,
        updatedAt: at,
      }
      const op: MeetingOperation = {
        operationId: args.operationId,
        sessionId: session.id,
        requestId: args.requestId,
        kind: "join",
        generation: nextSession.generation,
        status: "pending",
        createdAt: at,
        updatedAt: at,
      }
      await this.sessionsTable().put(nextSession)
      await this.operationsTable().put(op)
      await this.enqueueEvent(nextSession)
      return { session: nextSession, operation: op, duplicate: false }
    })
    if (!result.duplicate) this.onEventQueued?.(result.session.id)
    return result
  }

  /** Mark that outbound POST /bots/join is about to be sent (crosses point-of-no-return). */
  async markJoinDispatched(
    sessionId: string,
    operationId: string,
    expectedGeneration: number
  ): Promise<
    | { dispatched: true }
    | { dispatched: false; session: MeetingSession; operation: MeetingOperation }
  > {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable(), this.operationsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      const op = await this.operationsTable().get(operationId)
      if (
        !session ||
        !op ||
        op.sessionId !== sessionId ||
        op.kind !== "join" ||
        op.generation !== expectedGeneration
      ) {
        throw new MeetingError(
          "revision-conflict",
          "The reserved join operation no longer matches."
        )
      }
      if (
        session.attendance !== "joining" ||
        session.generation !== expectedGeneration ||
        session.joinDispatched ||
        op.status !== "pending"
      ) {
        return { dispatched: false, session, operation: op }
      }
      const at = this.now()
      await this.sessionsTable().put({ ...session, joinDispatched: true, updatedAt: at })
      await this.operationsTable().put({ ...op, status: "dispatched", updatedAt: at })
      return { dispatched: true }
    })
  }

  /**
   * Apply a controlled attendance transition (e.g. join outcome, reconcile, leave outcome).
   * Always validates state-machine legality and optional generation fence.
   */
  async transitionSession(args: SessionTransition): Promise<MeetingSession> {
    return (await this.applyTransition(args)).session
  }

  async transitionWithOperation(
    args: SessionTransition & { operationUpdate: NonNullable<SessionTransition["operationUpdate"]> }
  ): Promise<{ session: MeetingSession; operation: MeetingOperation }> {
    const { session, operation } = await this.applyTransition(args)
    return { session, operation: operation! }
  }

  private async applyTransition(args: SessionTransition) {
    const db = this.dexie.rawDb()
    const tables = [this.sessionsTable(), this.operationsTable(), this.outboxTable()]
    const result = await db.transaction("rw", tables, async () => {
      const session = await this.sessionsTable().get(args.sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${args.sessionId}" not found.`)
      }
      if (args.expectedGeneration !== undefined && session.generation !== args.expectedGeneration) {
        throw new MeetingError(
          "revision-conflict",
          `Session generation advanced (${args.expectedGeneration} -> ${session.generation}).`
        )
      }

      assertAttendanceTransition(session.attendance, args.toAttendance, {
        joinDispatched: session.joinDispatched,
        instanceId: session.ref.instanceId,
      })
      const at = this.now()
      const nextCapture =
        args.patch?.capture ?? nextCaptureForAttendance(session.capture, args.toAttendance)
      const nextCoverage = {
        ...session.coverage,
        ...(args.coveragePatch ?? {}),
        ...(args.appendGap ? { gaps: [...session.coverage.gaps, args.appendGap] } : {}),
        ...(args.toAttendance === "joined" && !session.coverage.captureStartedAt
          ? { captureStartedAt: at }
          : {}),
        ...(nextCapture === "stopped" &&
        session.coverage.captureStartedAt &&
        !session.coverage.captureStoppedAt
          ? { captureStoppedAt: at }
          : {}),
      }

      const nextSession: MeetingSession = {
        ...session,
        ...(args.patch ?? {}),
        ref: { ...session.ref, ...(args.refPatch ?? {}) },
        attendance: args.toAttendance,
        capture: nextCapture,
        coverage: nextCoverage,
        controlRevision: session.controlRevision + 1,
        generation: args.bumpGeneration ? session.generation + 1 : session.generation,
        updatedAt: at,
      }
      await this.sessionsTable().put(nextSession)

      let operation: MeetingOperation | undefined
      if (args.operationUpdate) {
        const existing = await this.operationsTable().get(args.operationUpdate.operationId)
        if (!existing || existing.sessionId !== args.sessionId) {
          throw new MeetingError("revision-conflict", "Meeting operation no longer matches.")
        }
        operation = { ...existing, ...args.operationUpdate, updatedAt: at }
        await this.operationsTable().put(operation)
      }
      const statusChanged = session.attendance !== nextSession.attendance
      if (statusChanged) await this.enqueueEvent(nextSession)
      return { session: nextSession, operation, statusChanged }
    })
    if (result.statusChanged) this.onEventQueued?.(result.session.id)
    return result
  }

  /**
   * High-priority stop fence: NEVER rejects on stale UI revisions.
   * Increments generation immediately so any in-flight `commitPage` transaction aborts.
   */
  async fenceSessionForStop(args: {
    sessionId: string
    requestId: string
    operationId: string
    reason: string
    retryBefore?: number
  }): Promise<{
    session: MeetingSession
    operation: MeetingOperation
    needsRemoteLeave: boolean
  }> {
    const db = this.dexie.rawDb()
    const tables = [this.sessionsTable(), this.operationsTable(), this.outboxTable()]
    const result = await db.transaction("rw", tables, async () => {
      const session = await this.sessionsTable().get(args.sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${args.sessionId}" not found.`)
      }
      const at = this.now()
      const ops = await this.operationsTable().where("sessionId").equals(args.sessionId).toArray()
      const existingOp = ops.find((op) => op.requestId === args.requestId && op.kind === "leave")
      if (existingOp) {
        return {
          session,
          operation: existingOp,
          needsRemoteLeave: false,
          statusChanged: false,
        }
      }

      // A second window cannot share the in-memory promise. Keep the original
      // generation and operation until an operator explicitly retries a stale leave.
      if (session.attendance === "stopping") {
        const active = ops.find(
          (op) =>
            op.kind === "leave" &&
            op.generation === session.generation &&
            (op.status === "pending" || op.status === "dispatched")
        )
        if (active) {
          if (args.retryBefore === undefined || active.updatedAt >= args.retryBefore) {
            return { session, operation: active, needsRemoteLeave: false, statusChanged: false }
          }
          await this.operationsTable().put({
            ...active,
            status: "unknown",
            remoteOutcome: "unconfirmed",
            updatedAt: at,
          })
        }
      }

      if (isTerminalAttendance(session.attendance)) {
        const op: MeetingOperation = {
          operationId: args.operationId,
          sessionId: session.id,
          requestId: args.requestId,
          kind: "leave",
          generation: session.generation,
          status: "succeeded",
          remoteOutcome: "confirmed",
          detail: `Already terminal (${session.attendance})`,
          createdAt: at,
          updatedAt: at,
        }
        await this.operationsTable().put(op)
        return { session, operation: op, needsRemoteLeave: false, statusChanged: false }
      }

      let nextAttendance: AttendanceStatus
      let needsRemoteLeave = false
      let remoteOutcome = session.remoteOutcome

      if (session.attendance === "prepared") {
        nextAttendance = "cancelled"
        remoteOutcome = "confirmed"
      } else if (session.attendance === "joining" && !session.joinDispatched) {
        nextAttendance = "cancelled"
        remoteOutcome = "confirmed"
        const pendingJoin = ops.find(
          (op) =>
            op.kind === "join" && op.generation === session.generation && op.status === "pending"
        )
        if (pendingJoin) {
          await this.operationsTable().put({
            ...pendingJoin,
            status: "failed",
            remoteOutcome: "no-effect",
            detail: "Cancelled before dispatch.",
            updatedAt: at,
          })
        }
      } else if (
        session.attendance === "joining" &&
        session.joinDispatched &&
        !session.ref.instanceId
      ) {
        // Stop arrived while remote POST is in flight with unknown instanceId.
        nextAttendance = "join_unknown"
        remoteOutcome = "unknown"
      } else if (!session.ref.instanceId) {
        // A lobby can be confirmed without a usable leave target. Keep reconciliation available.
        nextAttendance = "needs_operator"
        remoteOutcome = "unknown"
      } else {
        nextAttendance = "stopping"
        remoteOutcome = "unknown"
        needsRemoteLeave = true
      }

      assertAttendanceTransition(session.attendance, nextAttendance, {
        joinDispatched: session.joinDispatched,
        instanceId: session.ref.instanceId,
      })

      const nextGeneration = session.generation + 1
      const nextSession: MeetingSession = {
        ...session,
        attendance: nextAttendance,
        capture: nextCaptureForAttendance(session.capture, nextAttendance),
        controlRevision: session.controlRevision + 1,
        generation: nextGeneration,
        remoteOutcome,
        coverage: {
          ...session.coverage,
          ...(session.coverage.captureStartedAt && !session.coverage.captureStoppedAt
            ? { captureStoppedAt: at }
            : {}),
        },
        updatedAt: at,
      }
      const op: MeetingOperation = {
        operationId: args.operationId,
        sessionId: session.id,
        requestId: args.requestId,
        kind: "leave",
        generation: nextGeneration,
        status: needsRemoteLeave
          ? "pending"
          : nextAttendance === "cancelled"
            ? "succeeded"
            : "unknown",
        remoteOutcome:
          nextAttendance === "cancelled" ? "no-effect" : needsRemoteLeave ? undefined : "unknown",
        detail: args.reason,
        createdAt: at,
        updatedAt: at,
      }
      await this.sessionsTable().put(nextSession)
      await this.operationsTable().put(op)
      const statusChanged = session.attendance !== nextAttendance
      if (statusChanged) await this.enqueueEvent(nextSession)
      return {
        session: nextSession,
        operation: op,
        needsRemoteLeave,
        statusChanged,
      }
    })
    const { statusChanged, ...fenced } = result
    if (statusChanged) this.onEventQueued?.(result.session.id)
    return fenced
  }

  /** Recheck the fence after async account verification and start the leave timeout at dispatch. */
  async markLeaveDispatched(sessionId: string, operationId: string): Promise<void> {
    const db = this.dexie.rawDb()
    await db.transaction("rw", [this.sessionsTable(), this.operationsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      const op = await this.operationsTable().get(operationId)
      if (
        session?.attendance !== "stopping" ||
        op?.sessionId !== sessionId ||
        op.kind !== "leave" ||
        op.status !== "pending" ||
        op.generation !== session.generation
      ) {
        throw new MeetingError(
          "revision-conflict",
          "The reserved leave operation no longer matches."
        )
      }
      await this.operationsTable().put({ ...op, status: "dispatched", updatedAt: this.now() })
    })
  }

  /**
   * Persist a late-arriving remote instanceId into cleanup records even after
   * generation fenced / stop requested, without granting permission to resume reading.
   */
  async recordLateInstanceIdentity(
    sessionId: string,
    instanceId: string,
    topic?: string
  ): Promise<MeetingSession | undefined> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) return undefined
      const updated: MeetingSession = {
        ...session,
        ref: {
          ...session.ref,
          instanceId,
          ...(topic && !session.ref.topic ? { topic } : {}),
        },
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }

  /**
   * Single-transaction page commit with generation CAS, deduplication, raw-byte
   * budget enforcement, shared-document hint capture, and cursor checkpointing.
   * Never advances `cursor` if the write fails or if the session was fenced.
   */
  async commitPage(args: {
    sessionId: string
    expectedGeneration: number
    page: MeetingPage
    maxRawBytes: number
  }): Promise<PageCommitResult> {
    const db = this.dexie.rawDb()
    return db.transaction(
      "rw",
      [this.sessionsTable(), this.sourceEventsTable(), this.segmentsTable()],
      async () => {
        const session = await this.sessionsTable().get(args.sessionId)
        if (!session) {
          return {
            committed: false,
            reason: "not-found",
            insertedEvents: 0,
            insertedSegments: 0,
            updatedSegments: 0,
            meetingEndedDetected: false,
          }
        }
        if (!canCommitPageForGeneration(session, args.expectedGeneration)) {
          return {
            committed: false,
            reason: "fenced",
            insertedEvents: 0,
            insertedSegments: 0,
            updatedSegments: 0,
            meetingEndedDetected: false,
            session,
          }
        }

        const at = this.now()
        const projectedRawBytes = session.coverage.rawBytes + args.page.rawBytes
        if (projectedRawBytes > args.maxRawBytes) {
          const capGap: ContentGap = {
            id: `gap-cap-${at}`,
            reason: "raw-cap-reached",
            fromAt: at,
            toAt: at,
            detail: `Reached ${args.maxRawBytes} bytes raw payload cap; capture stopped and marked partial.`,
          }
          const capped: MeetingSession = {
            ...session,
            capture: "stopped",
            coverage: {
              ...session.coverage,
              truncatedByCap: true,
              captureStoppedAt: session.coverage.captureStoppedAt ?? at,
              gaps: [...session.coverage.gaps, capGap],
            },
            updatedAt: at,
          }
          await this.sessionsTable().put(capped)
          return {
            committed: false,
            reason: "cap-reached",
            insertedEvents: 0,
            insertedSegments: 0,
            updatedSegments: 0,
            meetingEndedDetected: false,
            session: capped,
          }
        }

        // O(pageSize) deterministic PK point lookups — never mass-load/decrypt entire session history.
        const seenEventIds = new Set<string>()
        const batchSegmentsById = new Map<string, TranscriptSegment>()

        const sharedDocsById = new Map(
          session.coverage.sharedDocuments.map((doc) => [doc.shareId, doc] as const)
        )

        let insertedEvents = 0
        let insertedSegments = 0
        let updatedSegments = 0
        let addedUnknownSpeakers = 0
        let meetingEndedDetected = false
        let firstSegmentAt = session.coverage.firstSegmentAt
        let lastSegmentAt = session.coverage.lastSegmentAt

        for (let idx = 0; idx < args.page.items.length; idx++) {
          const item = args.page.items[idx]!
          if (item.meetingEnded) meetingEndedDetected = true

          const dedupConfidence: DedupConfidence = item.providerEventId
            ? "provider-id"
            : "best-effort-hash"
          const dedupKey = item.providerEventId
            ? `provider:${item.providerEventId}`
            : `hash:${deterministicHashHex(
                stableStringify([
                  args.sessionId,
                  item.eventType,
                  item.providerTimeMs ?? null,
                  item.speakerId ?? null,
                  item.itemKey ?? null,
                  item.raw,
                ])
              )}`

          const eventId = `ev_${deterministicHashHex(`${args.sessionId}:${dedupKey}`)}`
          if (seenEventIds.has(eventId)) continue
          seenEventIds.add(eventId)
          if (await this.sourceEventsTable().get(eventId)) continue
          const rawBytes = new TextEncoder().encode(JSON.stringify(item.raw)).byteLength
          const sourceEvent: MeetingSourceEvent = {
            id: eventId,
            sessionId: args.sessionId,
            dedupKey,
            dedupConfidence,
            providerEventId: item.providerEventId,
            eventType: item.eventType,
            providerTimeMs: item.providerTimeMs,
            receivedAt: at,
            rawBytes,
            payload: item.raw,
          }
          await this.sourceEventsTable().put(sourceEvent)
          insertedEvents += 1

          if (item.sharedDoc) {
            if (!sharedDocsById.has(item.sharedDoc.shareId)) {
              sharedDocsById.set(item.sharedDoc.shareId, {
                shareId: item.sharedDoc.shareId,
                url: item.sharedDoc.url,
                title: item.sharedDoc.title,
                sharedBy: item.sharedDoc.sharedBy,
                observedAt: at,
                accessStatus: "unverified",
              })
            }
          }

          if (item.text && item.text.trim().length > 0) {
            const hasReliableKey = Boolean(item.itemKey && item.providerRevision)
            const sourceItemKey = hasReliableKey ? `item:${item.itemKey}` : `obs:${eventId}:${idx}`
            const segId = `seg_${deterministicHashHex(`${args.sessionId}:${sourceItemKey}`)}`
            const existingSeg = hasReliableKey
              ? (batchSegmentsById.get(segId) ?? (await this.segmentsTable().get(segId)))
              : undefined
            const displayName = item.displayName?.trim() || "Unknown speaker"
            const segmentTime = item.startTimeMs ?? item.providerTimeMs ?? at
            if (firstSegmentAt === undefined || segmentTime < firstSegmentAt) {
              firstSegmentAt = segmentTime
            }
            if (lastSegmentAt === undefined || segmentTime > lastSegmentAt) {
              lastSegmentAt = segmentTime
            }

            if (existingSeg) {
              // Only update when provider supplies explicit item key + revision.
              const updatedSeg: TranscriptSegment = {
                ...existingSeg,
                sourceEventId: eventId,
                speakerId: item.speakerId ?? existingSeg.speakerId,
                displayName: item.displayName?.trim() || existingSeg.displayName,
                startTimeMs: item.startTimeMs ?? existingSeg.startTimeMs,
                endTimeMs: item.endTimeMs ?? existingSeg.endTimeMs,
                text: item.text,
                providerRevision: item.providerRevision,
                finality: item.finality,
                receivedAt: at,
              }
              await this.segmentsTable().put(updatedSeg)
              batchSegmentsById.set(segId, updatedSeg)
              updatedSegments += 1
            } else {
              if (!item.speakerId) addedUnknownSpeakers += 1
              const seg: TranscriptSegment = {
                id: segId,
                sessionId: args.sessionId,
                sourceEventId: eventId,
                sourceItemKey,
                speakerId: item.speakerId,
                displayName,
                startTimeMs: item.startTimeMs,
                endTimeMs: item.endTimeMs,
                text: item.text,
                providerRevision: item.providerRevision,
                finality: item.finality,
                receivedAt: at,
              }
              await this.segmentsTable().put(seg)
              batchSegmentsById.set(segId, seg)
              insertedSegments += 1
            }
          }
        }

        const nextGaps = [...session.coverage.gaps]
        if (args.page.incompleteProtocol) {
          nextGaps.push({
            id: `gap-proto-${at}`,
            reason: "incomplete-protocol",
            fromAt: at,
            toAt: at,
            detail: "Provider returned has_more=true with an empty page_token.",
          })
        }

        const nextSession: MeetingSession = {
          ...session,
          capture: args.page.incompleteProtocol ? "degraded" : "live",
          cursor: args.page.nextCursor ?? session.cursor,
          contentRevision:
            insertedEvents > 0 || insertedSegments > 0 || updatedSegments > 0
              ? session.contentRevision + 1
              : session.contentRevision,
          coverage: {
            ...session.coverage,
            captureStartedAt: session.coverage.captureStartedAt ?? at,
            firstSegmentAt,
            lastSegmentAt,
            segmentCount: session.coverage.segmentCount + insertedSegments,
            unknownSpeakerCount: session.coverage.unknownSpeakerCount + addedUnknownSpeakers,
            rawBytes: projectedRawBytes,
            gaps: nextGaps,
            sharedDocuments: [...sharedDocsById.values()],
          },
          updatedAt: at,
        }
        await this.sessionsTable().put(nextSession)

        return {
          committed: true,
          insertedEvents,
          insertedSegments,
          updatedSegments,
          meetingEndedDetected,
          session: nextSession,
        }
      }
    )
  }

  async updateCaptureStatus(
    sessionId: string,
    capture: CaptureStatus,
    options: { error?: MeetingErrorInfo; appendGap?: ContentGap } = {}
  ): Promise<MeetingSession | undefined> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) return undefined
      const updated: MeetingSession = {
        ...session,
        capture,
        ...(options.error !== undefined ? { lastError: options.error } : {}),
        ...(options.appendGap
          ? {
              coverage: {
                ...session.coverage,
                gaps: [...session.coverage.gaps, options.appendGap],
              },
            }
          : {}),
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }

  async setPersonalEvidence(
    sessionId: string,
    evidence: PersonalEntryEvidence,
    op?: MeetingOperation
  ): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable(), this.operationsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const at = this.now()
      const updated: MeetingSession = {
        ...session,
        personalEvidence: evidence,
        controlRevision: session.controlRevision + 1,
        updatedAt: at,
      }
      await this.sessionsTable().put(updated)
      if (op) await this.operationsTable().put(op)
      return updated
    })
  }

  async saveArtifact(artifact: MeetingArtifact): Promise<MeetingArtifact> {
    const db = this.dexie.rawDb()
    const tables = [this.sessionsTable(), this.artifactsTable(), this.outboxTable()]
    await db.transaction("rw", tables, async () => {
      const session = await this.sessionsTable().get(artifact.sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", "Meeting was removed before saving its artifact.")
      }
      await this.artifactsTable().put(artifact)
      const isPartial = artifact.coverageSummary.partialReasons.length > 0
      await this.sessionsTable().put({
        ...session,
        artifact: isPartial ? "partial" : "ready",
        updatedAt: this.now(),
      })
      await this.enqueueEvent(session, artifact)
    })
    this.onEventQueued?.(artifact.sessionId)
    return artifact
  }

  async findArtifact(
    sessionId: string,
    kind: ArtifactKind,
    coverageRevision: number
  ): Promise<MeetingArtifact | undefined> {
    const rows = await this.artifactsTable().where("sessionId").equals(sessionId).toArray()
    return rows.find((row) => row.kind === kind && row.coverageRevision === coverageRevision)
  }

  async deleteSessionCascade(
    sessionId: string,
    options: { force?: boolean } = {}
  ): Promise<{ deleted: boolean; warning?: string }> {
    const db = this.dexie.rawDb()
    return db.transaction(
      "rw",
      [
        this.sessionsTable(),
        this.operationsTable(),
        this.sourceEventsTable(),
        this.segmentsTable(),
        this.artifactsTable(),
        this.outboxTable(),
      ],
      async () => {
        const session = await this.sessionsTable().get(sessionId)
        if (!session) return { deleted: false }
        if (!isTerminalAttendance(session.attendance) && !options.force) {
          throw new MeetingError(
            "owner-conflict",
            `Cannot delete non-terminal session (${session.attendance}) before stopping or confirming remote exit; pass force=true to wipe local records while acknowledging remote cleanup evidence is lost.`
          )
        }
        await this.sourceEventsTable().where("sessionId").equals(sessionId).delete()
        await this.segmentsTable().where("sessionId").equals(sessionId).delete()
        await this.artifactsTable().where("sessionId").equals(sessionId).delete()
        await this.operationsTable().where("sessionId").equals(sessionId).delete()
        await this.outboxTable().delete(sessionId)
        await this.sessionsTable().delete(sessionId)
        return {
          deleted: true,
          warning: !isTerminalAttendance(session.attendance)
            ? "Local records removed while remote attendance was not confirmed left."
            : undefined,
        }
      }
    )
  }

  async pruneExpiredData(policy: {
    rawRetentionHours: number
    transcriptRetentionDays: number
    summaryRetentionDays: number
  }): Promise<RetentionPruneResult> {
    const at = this.now()
    const rawCutoff = at - policy.rawRetentionHours * 60 * 60 * 1000
    const transcriptCutoff = at - policy.transcriptRetentionDays * 24 * 60 * 60 * 1000
    const summaryCutoff = at - policy.summaryRetentionDays * 24 * 60 * 60 * 1000

    const sessions = await this.sessionsTable().toArray()
    const terminalIds = new Set(
      sessions.filter((s) => isTerminalAttendance(s.attendance)).map((s) => s.id)
    )

    let prunedSourceEvents = 0
    let prunedSegments = 0
    let prunedArtifacts = 0

    const db = this.dexie.rawDb()
    await db.transaction(
      "rw",
      [this.sourceEventsTable(), this.segmentsTable(), this.artifactsTable(), this.outboxTable()],
      async () => {
        // This runs on every maintenance tick: only rows past their time are read.
        const ofEndedSession = (row: { sessionId: string }) => terminalIds.has(row.sessionId)
        prunedSourceEvents = await this.sourceEventsTable()
          .where("receivedAt")
          .below(rawCutoff)
          .filter(ofEndedSession)
          .delete()
        prunedSegments = await this.segmentsTable()
          .where("receivedAt")
          .below(transcriptCutoff)
          .filter(ofEndedSession)
          .delete()

        const artToDelete = await this.artifactsTable()
          .where("updatedAt")
          .below(summaryCutoff)
          .filter(ofEndedSession)
          .primaryKeys()
        if (artToDelete.length) {
          await this.artifactsTable().bulkDelete(artToDelete)
          const expired = new Set<unknown>(artToDelete)
          for (const row of await this.outboxTable().toArray()) {
            const events = row.events.filter((event) => !expired.has(event.payload.artifactId))
            if (events.length === row.events.length) continue
            if (!events.length) {
              await this.outboxTable().delete(row.sessionId)
            } else if (events[0] !== row.events[0]) {
              await this.outboxTable().put({
                ...row,
                events,
                leaseId: undefined,
                failures: 0,
                nextAttemptAt: 0,
              })
            } else {
              await this.outboxTable().put({ ...row, events })
            }
          }
          prunedArtifacts = artToDelete.length
        }
      }
    )

    return { prunedSourceEvents, prunedSegments, prunedArtifacts }
  }

  async updateSessionNotes(sessionId: string, notes: string): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const updated: MeetingSession = {
        ...session,
        notes,
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }

  async setWorkspaceArtifactId(
    sessionId: string,
    workspaceArtifactId: string,
    op?: MeetingOperation
  ): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable(), this.operationsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const updated: MeetingSession = {
        ...session,
        workspaceArtifactId,
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      if (op) await this.operationsTable().put(op)
      return updated
    })
  }

  async extendSessionDeadline(
    sessionId: string,
    extraMs: number,
    op: MeetingOperation
  ): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable(), this.operationsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const base = Math.max(session.deadlineAt, this.now())
      const updated: MeetingSession = {
        ...session,
        deadlineAt: base + extraMs,
        controlRevision: session.controlRevision + 1,
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      await this.operationsTable().put(op)
      return updated
    })
  }

  async toggleSegmentBookmark(segmentId: string): Promise<TranscriptSegment> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.segmentsTable()], async () => {
      const seg = await this.segmentsTable().get(segmentId)
      if (!seg) {
        throw new MeetingError("invalid-target", `Transcript segment "${segmentId}" not found.`)
      }
      const updated: TranscriptSegment = {
        ...seg,
        bookmarked: !seg.bookmarked,
      }
      await this.segmentsTable().put(updated)
      return updated
    })
  }

  async commitImportedTranscript(args: {
    session: MeetingSession
    operation: MeetingOperation
    items: readonly NormalizedMeetingEventItem[]
    rawBytes: number
  }): Promise<{ session: MeetingSession; insertedSegments: number }> {
    const db = this.dexie.rawDb()
    return db.transaction(
      "rw",
      [
        this.sessionsTable(),
        this.operationsTable(),
        this.sourceEventsTable(),
        this.segmentsTable(),
      ],
      async () => {
        const at = this.now()
        let insertedSegments = 0
        let unknownSpeakerCount = 0
        let firstAt: number | undefined
        let lastAt: number | undefined

        for (let idx = 0; idx < args.items.length; idx++) {
          const item = args.items[idx]!
          const dedupKey = `import:${item.providerEventId ?? idx}`
          const eventId = `ev_${deterministicHashHex(`${args.session.id}:${dedupKey}`)}`
          await this.sourceEventsTable().put({
            id: eventId,
            sessionId: args.session.id,
            dedupKey,
            dedupConfidence: "provider-id",
            providerEventId: item.providerEventId,
            eventType: item.eventType,
            providerTimeMs: item.providerTimeMs,
            receivedAt: at,
            rawBytes: new TextEncoder().encode(JSON.stringify(item.raw)).byteLength,
            payload: item.raw,
          })
          if (!item.text?.trim()) continue
          const displayName = item.displayName?.trim() || "Unknown speaker"
          if (!item.speakerId && displayName === "Unknown speaker") unknownSpeakerCount += 1
          const t = item.startTimeMs ?? item.providerTimeMs ?? at
          if (firstAt === undefined || t < firstAt) firstAt = t
          if (lastAt === undefined || t > lastAt) lastAt = t
          const sourceItemKey = `import:${idx}`
          await this.segmentsTable().put({
            id: `seg_${deterministicHashHex(`${args.session.id}:${sourceItemKey}`)}`,
            sessionId: args.session.id,
            sourceEventId: eventId,
            sourceItemKey,
            speakerId: item.speakerId,
            displayName,
            startTimeMs: item.startTimeMs,
            endTimeMs: item.endTimeMs,
            text: item.text.trim(),
            finality: item.finality,
            receivedAt: at,
          })
          insertedSegments += 1
        }

        const finalized: MeetingSession = {
          ...args.session,
          contentRevision: insertedSegments > 0 ? 1 : 0,
          coverage: {
            ...args.session.coverage,
            captureStartedAt: firstAt ?? at,
            captureStoppedAt: lastAt ?? at,
            firstSegmentAt: firstAt,
            lastSegmentAt: lastAt,
            segmentCount: insertedSegments,
            unknownSpeakerCount,
            rawBytes: args.rawBytes,
          },
          updatedAt: at,
        }
        await this.sessionsTable().put(finalized)
        await this.operationsTable().put(args.operation)
        return { session: finalized, insertedSegments }
      }
    )
  }

  async listSchedules(): Promise<ScheduledMeeting[]> {
    const rows = await this.schedulesTable().toArray()
    return rows.sort((a, b) => a.startAt - b.startAt)
  }

  async getSchedule(id: string): Promise<ScheduledMeeting | undefined> {
    return this.schedulesTable().get(id)
  }

  async putSchedule(schedule: ScheduledMeeting): Promise<ScheduledMeeting> {
    await this.schedulesTable().put(schedule)
    return schedule
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.schedulesTable().delete(id)
  }

  /** Rename a speaker across all transcript segments in a session and persist an audit op. */
  async renameSpeaker(
    sessionId: string,
    match: { speakerId?: string; currentDisplayName: string },
    newDisplayName: string,
    op: MeetingOperation
  ): Promise<{ session: MeetingSession; updatedCount: number }> {
    const trimmed = newDisplayName.trim()
    if (!trimmed) {
      throw new MeetingError("invalid-target", "New speaker name cannot be empty.")
    }
    const db = this.dexie.rawDb()
    return db.transaction(
      "rw",
      [this.sessionsTable(), this.segmentsTable(), this.operationsTable()],
      async () => {
        const session = await this.sessionsTable().get(sessionId)
        if (!session) {
          throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
        }
        const segments = await this.segmentsTable().where("sessionId").equals(sessionId).toArray()
        let updatedCount = 0
        const updatedSegments: TranscriptSegment[] = []
        for (const seg of segments) {
          const isMatch = match.speakerId
            ? seg.speakerId === match.speakerId
            : !seg.speakerId && seg.displayName === match.currentDisplayName
          if (isMatch && seg.displayName !== trimmed) {
            const nextSeg: TranscriptSegment = { ...seg, displayName: trimmed }
            await this.segmentsTable().put(nextSeg)
            updatedSegments.push(nextSeg)
            updatedCount += 1
          } else {
            updatedSegments.push(seg)
          }
        }
        const unknownSpeakerCount = updatedSegments.filter(
          (s) => !s.speakerId && s.displayName === "Unknown speaker"
        ).length
        const at = this.now()
        const nextSession: MeetingSession = {
          ...session,
          contentRevision: updatedCount > 0 ? session.contentRevision + 1 : session.contentRevision,
          coverage: {
            ...session.coverage,
            unknownSpeakerCount,
          },
          updatedAt: at,
        }
        await this.sessionsTable().put(nextSession)
        await this.operationsTable().put(op)
        return { session: nextSession, updatedCount }
      }
    )
  }

  /**
   * Cross-meeting substring search across persisted private transcript segments,
   * newest first. Text has no index, so every segment is looked at, but only a
   * page of them and the best `limit` hits are held at a time.
   */
  async searchTranscripts(query: string, limit = 30): Promise<TranscriptSearchHit[]> {
    const needle = query.trim().toLowerCase()
    if (!needle) return []
    const clampedLimit = Math.min(Math.max(Math.round(limit), 1), 100)
    const sessionById = new Map(
      (await this.sessionsTable().toArray()).map((session) => [session.id, session] as const)
    )
    const spokenAt = (seg: TranscriptSegment) => seg.startTimeMs ?? seg.receivedAt
    let best: TranscriptSegment[] = []
    let lastId = ""
    for (;;) {
      const page = await this.segmentsTable()
        .where("id")
        .above(lastId)
        .limit(SEARCH_PAGE_SIZE)
        .toArray()
      const matches = page.filter(
        (seg) =>
          sessionById.has(seg.sessionId) &&
          (seg.text.toLowerCase().includes(needle) ||
            seg.displayName.toLowerCase().includes(needle))
      )
      if (matches.length > 0) {
        best = [...best, ...matches]
          .sort((a, b) => spokenAt(b) - spokenAt(a))
          .slice(0, clampedLimit)
      }
      if (page.length < SEARCH_PAGE_SIZE) break
      lastId = page[page.length - 1].id
    }
    return best.map((seg) => {
      const session = sessionById.get(seg.sessionId)!
      return {
        sessionId: session.id,
        sessionTopic: session.ref.topic ?? session.ref.number ?? session.id,
        provider: session.provider,
        segmentId: seg.id,
        displayName: seg.displayName,
        text: seg.text,
        startTimeMs: seg.startTimeMs,
        receivedAt: seg.receivedAt,
      }
    })
  }

  /** Save or merge structured action items on a meeting session. */
  async setActionItems(
    sessionId: string,
    items: readonly MeetingActionItem[],
    mode: "merge" | "replace" = "merge"
  ): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      let nextItems: MeetingActionItem[]
      if (mode === "replace") {
        nextItems = [...items]
      } else {
        const existing = session.actionItems ?? []
        const seen = new Set(existing.map((i) => i.text.trim().toLowerCase()))
        nextItems = [...existing]
        for (const item of items) {
          const key = item.text.trim().toLowerCase()
          if (!key || seen.has(key)) continue
          seen.add(key)
          nextItems.push(item)
        }
      }
      const updated: MeetingSession = {
        ...session,
        actionItems: nextItems,
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }

  /** Manually add a single checkable action item to a meeting session. */
  async addActionItem(
    sessionId: string,
    input: { text: string; owner?: string; dueDate?: string; sourceSegmentId?: string }
  ): Promise<{ session: MeetingSession; item: MeetingActionItem }> {
    const text = input.text.trim()
    if (!text) {
      throw new MeetingError("invalid-target", "Action item text cannot be empty.")
    }
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const at = this.now()
      const item: MeetingActionItem = {
        id: `act_${deterministicHashHex(`${sessionId}:${at}:${text}:${(session.actionItems ?? []).length}`)}`,
        text,
        owner: input.owner?.trim() || undefined,
        dueDate: input.dueDate?.trim() || undefined,
        done: false,
        sourceSegmentId: input.sourceSegmentId,
        createdAt: at,
        updatedAt: at,
      }
      const updated: MeetingSession = {
        ...session,
        actionItems: [...(session.actionItems ?? []), item],
        updatedAt: at,
      }
      await this.sessionsTable().put(updated)
      return { session: updated, item }
    })
  }

  /** Toggle completion state of an action item. */
  async toggleActionItem(sessionId: string, itemId: string): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const at = this.now()
      const nextItems = (session.actionItems ?? []).map((item) =>
        item.id === itemId ? { ...item, done: !item.done, updatedAt: at } : item
      )
      const updated: MeetingSession = {
        ...session,
        actionItems: nextItems,
        updatedAt: at,
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }

  /** Delete an action item from a meeting session. */
  async deleteActionItem(sessionId: string, itemId: string): Promise<MeetingSession> {
    const db = this.dexie.rawDb()
    return db.transaction("rw", [this.sessionsTable()], async () => {
      const session = await this.sessionsTable().get(sessionId)
      if (!session) {
        throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
      }
      const updated: MeetingSession = {
        ...session,
        actionItems: (session.actionItems ?? []).filter((item) => item.id !== itemId),
        updatedAt: this.now(),
      }
      await this.sessionsTable().put(updated)
      return updated
    })
  }
}
