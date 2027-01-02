/**
 * One runner per process (ADR-0177, batch 1).
 *
 * # Host
 *
 * The desktop renderer's `useTeamChat` and the `room_send` RPC arm must share
 * one `RoomRunner`: a phone's turn and a local turn on the same room have to
 * hit the same steer queue, the same interrupt set and the same stream
 * registry, or the second would orchestrate over the first. The headless
 * brain constructs the same singleton from its runtime.
 *
 * # Companion
 *
 * A paired phone or web companion does not orchestrate. It sends through
 * `room_send` and only *projects* the member sub-session events it already
 * receives on the mirrored event channel into its store, so streaming text
 * still renders. That projector is the same `RoomRunner` with persistence
 * stubbed to no-ops: the host writes every durable row, and the sync mirror
 * brings them over. Session status on the companion is derived from the
 * member events themselves (first event opens, last `session_ended` closes
 * after a short grace for the next member to start).
 */

import type { ClaudeEvent } from "@cognia/agent-config-types"
import { createDiagnostic } from "@cognia/diagnostics"
import { decodeSubSession, isImRoomMemberSessionId } from "@/lib/ai/agent/team/session-id"
import type { RoomTurnSettlement } from "@/lib/companion/room-send-client"
import { LruCache } from "@/lib/utils/lru"
import { RoomRunner } from "./runner"
import { createProductionRoomDeps } from "./production-deps"
import { createStoreRoomSinks } from "./store-sinks"
import type { RoomRunnerDeps, RoomRunnerSinks } from "./runner-deps"

let hostRunner: RoomRunner | null = null
let companionProjector: CompanionRoomProjector | null = null

/** The host's runner: desktop renderer, headless Node backend, and the RPC arm share it. */
export function getHostRoomRunner(): RoomRunner {
  if (!hostRunner) hostRunner = new RoomRunner(createProductionRoomDeps(), createStoreRoomSinks())
  return hostRunner
}

/** Members finished, wait this long for the next one before calling the room idle. */
export const COMPANION_IDLE_GRACE_MS = 1_500

/**
 * A `RoomRunner` whose persistence is inert. `send` is never called on it
 * (the hook routes sends to the host), so `execution` and most of `ai` are
 * unreachable, but `respondToApproval` and the event handler are live.
 */
export function createCompanionProjectionDeps(base: RoomRunnerDeps): RoomRunnerDeps {
  return {
    ...base,
    db: {
      ...base.db,
      persistMessages: async () => undefined,
      bumpUnread: async () => undefined,
      recordResultUsage: async () => undefined,
    },
    ai: {
      ...base.ai,
      applySdkSubagentBridge: () => undefined,
    },
  }
}

interface PendingSend {
  settlementId?: string
}

export class CompanionRoomProjector {
  private readonly active = new Map<string, Set<string>>()
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly awaitingFirstMember = new Map<string, Set<PendingSend>>()
  private readonly earlySettlements = new LruCache<string, boolean>({ maxEntries: 256 })
  private readonly closedMembers = new LruCache<string, "stopped" | "finished">({ maxEntries: 256 })

  constructor(
    readonly runner: RoomRunner,
    private readonly sinks: Pick<RoomRunnerSinks, "status" | "diagnostic">,
    private readonly graceMs: number = COMPANION_IDLE_GRACE_MS
  ) {}

  /** Whether member events for `roomId` are being projected right now. */
  isRoomActive(roomId: string): boolean {
    return (
      (this.active.get(roomId)?.size ?? 0) > 0 ||
      this.idleTimers.has(roomId) ||
      this.awaitingFirstMember.has(roomId)
    )
  }

  handleEvent(evt: ClaudeEvent): void {
    const sessionId = (evt as { sessionId?: unknown }).sessionId
    if (typeof sessionId === "string") {
      const decoded = isImRoomMemberSessionId(sessionId) ? null : decodeSubSession(sessionId)
      if (decoded) {
        const roomId = decoded.teamSessionId
        if (evt.type === "event" || evt.type === "permission_request") {
          if (this.closedMembers.get(sessionId) === "stopped") return
          this.open(roomId, sessionId)
        } else if (evt.type === "session_ended") this.close(roomId, sessionId)
      }
    }
    this.runner.handleEvent(evt)
  }

  /** A reply can start before the RPC resolves. A refusal may only undo its own send. */
  markSending(roomId: string) {
    const attempt: PendingSend = {}
    if ((this.active.get(roomId)?.size ?? 0) === 0) {
      const pending = this.awaitingFirstMember.get(roomId) ?? new Set<PendingSend>()
      pending.add(attempt)
      this.awaitingFirstMember.set(roomId, pending)
    }
    this.markBusy(roomId)
    return {
      finish: () => this.finishPending(roomId, attempt, false),
      watch: (settlementId: string) => {
        attempt.settlementId = settlementId
        const failed = this.earlySettlements.get(settlementId)
        if (failed === undefined) return
        this.earlySettlements.delete(settlementId)
        this.finishPending(roomId, attempt, failed)
      },
    }
  }

  handleSettlement({ settlementId, failed }: RoomTurnSettlement): void {
    for (const [roomId, sends] of this.awaitingFirstMember) {
      for (const attempt of sends) {
        if (attempt.settlementId !== settlementId) continue
        this.finishPending(roomId, attempt, failed)
        return
      }
    }
    // The socket can deliver a terminal frame before the RPC returns its receipt.
    if (this.awaitingFirstMember.size > 0) this.earlySettlements.set(settlementId, failed)
  }

  private finishPending(roomId: string, attempt: PendingSend, failed: boolean): boolean {
    const pending = this.awaitingFirstMember.get(roomId)
    if (!pending?.delete(attempt) || pending.size > 0) return false
    this.awaitingFirstMember.delete(roomId)
    if (this.sinks.status.get(roomId) !== "streaming") return false
    if (failed) {
      this.sinks.diagnostic(
        roomId,
        createDiagnostic("interrupted", { source: "agent-team", meta: { sessionId: roomId } })
      )
    } else {
      this.sinks.status.set(roomId, "idle")
    }
    return true
  }

  /**
   * The user stopped the room here and `room_stop` is on its way to the host.
   * Forget what this device was projecting, so a room whose first member never
   * started does not stay "active", and release the turn the way a local stop
   * does.
   */
  markStopped(roomId: string): void {
    const timer = this.idleTimers.get(roomId)
    if (timer) clearTimeout(timer)
    this.idleTimers.delete(roomId)
    for (const sub of this.active.get(roomId) ?? []) this.closedMembers.set(sub, "stopped")
    this.active.delete(roomId)
    this.awaitingFirstMember.delete(roomId)
    this.runner.releaseStoppedTurn(roomId)
  }

  private markBusy(roomId: string): void {
    const timer = this.idleTimers.get(roomId)
    if (timer) clearTimeout(timer)
    this.idleTimers.delete(roomId)
    if (this.sinks.status.get(roomId) !== "streaming") this.sinks.status.set(roomId, "streaming")
  }

  private open(roomId: string, sub: string): void {
    this.closedMembers.delete(sub)
    const subs = this.active.get(roomId) ?? new Set<string>()
    subs.add(sub)
    this.active.set(roomId, subs)
    this.awaitingFirstMember.delete(roomId)
    this.markBusy(roomId)
  }

  private close(roomId: string, sub: string): void {
    if (this.closedMembers.has(sub)) return
    this.closedMembers.set(sub, "finished")
    this.awaitingFirstMember.delete(roomId)
    const subs = this.active.get(roomId)
    subs?.delete(sub)
    if (subs && subs.size > 0) return
    const timer = this.idleTimers.get(roomId)
    if (timer) clearTimeout(timer)
    this.idleTimers.set(
      roomId,
      setTimeout(() => {
        this.idleTimers.delete(roomId)
        if ((this.active.get(roomId)?.size ?? 0) > 0) return
        this.active.delete(roomId)
        if (this.sinks.status.get(roomId) === "streaming") this.sinks.status.set(roomId, "idle")
      }, this.graceMs)
    )
  }

  dispose(): void {
    for (const timer of this.idleTimers.values()) clearTimeout(timer)
    this.idleTimers.clear()
    this.active.clear()
    this.closedMembers.clear()
    this.earlySettlements.clear()
    this.awaitingFirstMember.clear()
    this.runner.dispose()
  }
}

export function getCompanionRoomProjector(): CompanionRoomProjector {
  if (!companionProjector) {
    const sinks = createStoreRoomSinks({ projectionOnly: true })
    companionProjector = new CompanionRoomProjector(
      new RoomRunner(createCompanionProjectionDeps(createProductionRoomDeps()), sinks),
      sinks
    )
  }
  return companionProjector
}

/**
 * Whether the companion projector is currently streaming a room's members.
 * Never constructs the projector: a realm that has none projects nothing.
 */
export function isCompanionRoomActive(roomId: string): boolean {
  return companionProjector?.isRoomActive(roomId) ?? false
}

export function __resetRoomRunnersForTests(): void {
  hostRunner?.dispose()
  hostRunner = null
  companionProjector?.dispose()
  companionProjector = null
}
