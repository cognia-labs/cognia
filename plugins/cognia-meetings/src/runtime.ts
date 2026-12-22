import type { AuthConnectionChangeEvent, PluginContext } from "@cognia/plugin-sdk"
import {
  DEFAULT_CONFIG,
  INTEGRATION_ID,
  FEISHU_VC_REACTIONS,
  SCHEDULE_LATE_EXPIRY_MS,
  SCHEDULE_REMINDER_WINDOW_MS,
  SECRET_KEY_PREFIX,
  type FeishuVcReactionKey,
  type MeetingPluginConfig,
} from "./env"
import { askAboutMeeting, extractStructuredActionItems } from "./ask"
import { formatMeetingMarkdown, saveMeetingToWorkspaceArtifact } from "./export"
import { parseImportedTranscript, type TranscriptFormat } from "./transcript-import"
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  FeishuMeetingClient,
  type FeishuActiveMeeting,
} from "./feishu-api"
import {
  connectAndGrantFeishuBot,
  listFeishuBotConnections,
  probeBotDisplayName,
  verifyBoundBotConnection,
  type BotConnectionSummary,
} from "./feishu-connection"
import { openValidatedExternalUrl } from "./host-compat"
import { parseMeetingInputOrInvitation } from "./invite-parser"
import { buildFeishuMeetingUrl } from "./providers"
import { isActiveOrUnresolvedAttendance, isTerminalAttendance } from "./state-machine"
import { MeetingStore } from "./store"
import { generatePrivateMeetingArtifact } from "./summary"
import {
  MeetingError,
  type ArtifactKind,
  type AskMeetingAnswer,
  type MeetingActionItem,
  type MeetingArtifact,
  type MeetingErrorInfo,
  type MeetingOperation,
  type MeetingProviderId,
  type MeetingSession,
  type ScheduledMeeting,
  type TranscriptSearchHit,
  type TranscriptSegment,
} from "./types"

const BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const
const DEGRADED_ERROR_WINDOW_MS = 5 * 60 * 1000
const EVENT_DELIVERY_TIMEOUT_MS = 10_000
const EVENT_RECOVERY_BUDGET_MS = 30_000

function randomId(prefix: string): string {
  const uuid =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}_${uuid}`
}

function toErrorInfo(error: unknown, now: number): MeetingErrorInfo {
  if (error instanceof MeetingError) {
    return {
      code: error.code,
      message: error.message,
      providerCode: error.providerCode,
      requestId: error.requestId,
      at: now,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: "unknown",
    message,
    at: now,
  }
}

export interface CreateBotSessionInput {
  /** 9–12 digit Feishu meeting number OR an official Feishu meeting URL. */
  target: string
  connectionRef: string
  topic?: string
  /** Optional short-lived meeting PIN (sealed in ctx.secrets, never persisted in Dexie). */
  password?: string
  /** Optional user open_id (`ou_...`) for `/bots/user_active` readback verification. */
  readbackUserOpenId?: string
  deadlineMinutes?: number
  requestId?: string
}

export interface OpenPersonalEntryInput {
  /** Official meeting URL (Feishu / Zoom / Tencent / Teams / Google Meet) or 9-digit Feishu number. */
  target: string
  topic?: string
  preferDeepLink?: boolean
  requestId?: string
}

export interface ReconcileSessionInput {
  sessionId: string
  readbackUserOpenId?: string
  manualInstanceId?: string
  confirmExternalAbsence?: boolean
  stopIfFound?: boolean
  requestId?: string
}

export interface ReconcileSessionResult {
  session: MeetingSession
  outcome:
    | "reconciled-left"
    | "reconciled-instance"
    | "ambiguous-candidates"
    | "not-found-active"
    | "still-unknown"
  candidates?: FeishuActiveMeeting[]
}

export interface ImportTranscriptInput {
  title: string
  provider: MeetingProviderId
  rawText: string
  sourceLabel?: string
  notes?: string
  requestId?: string
}

export interface CreateScheduleInput {
  title: string
  target: string
  mode: "participant-bot" | "personal-entry"
  startAt: number
  durationMinutes?: number
  connectionRef?: string
  readbackUserOpenId?: string
  notes?: string
}

export interface MeetingRuntimeDeps {
  now?: () => number
  random?: () => number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
  clientFactory?: (
    ctx: PluginContext,
    integrationAccountId: string,
    issuer: string,
    signal?: AbortSignal
  ) => FeishuMeetingClient
}

interface StopResult {
  session: MeetingSession
  operation: MeetingOperation
  localStopped: boolean
  remoteOutcome: "confirmed" | "unknown" | "unconfirmed"
}

interface PollerHandle {
  generation: number
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  consecutiveErrors: number
  firstErrorAt?: number
  running: boolean
}

export class MeetingRuntime {
  readonly store: MeetingStore
  private readonly now: () => number
  private readonly random: () => number
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void
  private readonly clientFactory: NonNullable<MeetingRuntimeDeps["clientFactory"]>
  private readonly pendingStops = new Map<string, Promise<StopResult>>()
  private readonly pollers = new Map<string, PollerHandle>()
  private readonly summaryControllers = new Map<string, AbortController>()
  private disposed = false

  constructor(
    private readonly ctx: PluginContext,
    deps: MeetingRuntimeDeps = {}
  ) {
    if (!ctx.dexie) {
      throw new MeetingError(
        "storage-unavailable",
        "Plugin Dexie storage (ctx.dexie) is unavailable for cognia-meetings."
      )
    }
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? Math.random
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle))
    this.store = new MeetingStore(ctx.dexie, this.now, (sessionId) => {
      void this.deliverMeetingEvents(sessionId)
    })
    this.clientFactory =
      deps.clientFactory ??
      ((pluginCtx, integrationAccountId, issuer, signal) =>
        new FeishuMeetingClient(
          (url, init) =>
            pluginCtx.integrations.authenticatedRequest(integrationAccountId, url, init),
          issuer,
          signal,
          this.now
        ))
  }

  /** Deliver committed metadata separately from non-idempotent remote operations. */
  private async deliverMeetingEvents(
    sessionId: string,
    deadline = this.now() + EVENT_RECOVERY_BUDGET_MS
  ): Promise<void> {
    try {
      while (!this.disposed && this.now() < deadline) {
        const leaseId = randomId("delivery")
        const claim = await this.store.claimEvent(sessionId, leaseId)
        if (!claim) return
        let expired = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const attempt = async () => {
          // Startup recovery can run before the first retention sweep.
          if (
            claim.event.eventType === "meeting.artifact.ready" &&
            Date.parse(claim.event.occurredAt) <
              this.now() - this.getConfig().summaryRetentionDays * 86_400_000
          ) {
            const session = await this.store.getSession(sessionId)
            if (!session || isTerminalAttendance(session.attendance)) return true
          }
          await verifyBoundBotConnection(this.ctx, {
            connectionRef: claim.connectionRef,
            expectedAccountId: claim.event.accountId,
            expectedRevision: claim.expectedRevision,
            expectedIssuer: claim.expectedIssuer,
          })
          if (!(await this.store.ownsEvent(sessionId, leaseId)) || this.disposed || expired)
            return false
          // An already inserted delivery ID also acknowledges a lost response.
          await this.ctx.integrations.publishEvent(claim.event)
          return true
        }
        // The SDK has no cancellation parameter. Ignore late results and fence a
        // late account lookup so it cannot send after this attempt timed out.
        const timeout = new Promise<boolean>((resolve) => {
          timer = this.setTimer(
            () => {
              expired = true
              resolve(false)
            },
            Math.max(0, Math.min(EVENT_DELIVERY_TIMEOUT_MS, deadline - this.now()))
          )
        })
        const delivered = await Promise.race([attempt(), timeout])
          .catch(() => false)
          .finally(() => {
            if (timer !== undefined) this.clearTimer(timer)
          })
        if (!delivered) {
          this.ctx.logger?.warn(`Failed to publish ${claim.event.eventType}. Will retry.`)
        }
        if (!(await this.store.finishEvent(sessionId, leaseId, delivered))) return
      }
    } catch {
      this.ctx.logger?.warn("Meeting event delivery interrupted. Pending events will be retried.")
    }
  }

  private async retryMeetingEvents(): Promise<void> {
    const deadline = this.now() + EVENT_RECOVERY_BUDGET_MS
    const sessions = await this.store.dueEventSessions()
    // Keep recovery bounded when a large backlog becomes due at once.
    for (let i = 0; i < sessions.length && !this.disposed && this.now() < deadline; i += 4) {
      await Promise.all(
        sessions.slice(i, i + 4).map((id) => this.deliverMeetingEvents(id, deadline))
      )
    }
  }

  getConfig(): MeetingPluginConfig {
    const readNum = (
      key: keyof MeetingPluginConfig,
      fallback: number,
      min: number,
      max: number
    ) => {
      const raw = this.ctx.config?.[key]
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return Math.min(Math.max(raw, min), max)
      }
      return fallback
    }
    const allowSendText = this.ctx.config?.allowSendText === true
    return {
      pollIntervalSeconds: readNum(
        "pollIntervalSeconds",
        DEFAULT_CONFIG.pollIntervalSeconds,
        2,
        60
      ),
      defaultDeadlineMinutes: readNum(
        "defaultDeadlineMinutes",
        DEFAULT_CONFIG.defaultDeadlineMinutes,
        5,
        480
      ),
      lobbyTimeoutMinutes: readNum(
        "lobbyTimeoutMinutes",
        DEFAULT_CONFIG.lobbyTimeoutMinutes,
        1,
        30
      ),
      maxPagesPerPoll: readNum("maxPagesPerPoll", DEFAULT_CONFIG.maxPagesPerPoll, 1, 50),
      maxPollBudgetMs: readNum("maxPollBudgetMs", DEFAULT_CONFIG.maxPollBudgetMs, 1000, 30_000),
      maxRawBytesPerSession: readNum(
        "maxRawBytesPerSession",
        DEFAULT_CONFIG.maxRawBytesPerSession,
        1024 * 1024,
        200 * 1024 * 1024
      ),
      rawRetentionHours: readNum("rawRetentionHours", DEFAULT_CONFIG.rawRetentionHours, 1, 168),
      transcriptRetentionDays: readNum(
        "transcriptRetentionDays",
        DEFAULT_CONFIG.transcriptRetentionDays,
        1,
        90
      ),
      summaryRetentionDays: readNum(
        "summaryRetentionDays",
        DEFAULT_CONFIG.summaryRetentionDays,
        1,
        365
      ),
      allowSendText,
    }
  }

  async listBotConnections(): Promise<BotConnectionSummary[]> {
    return listFeishuBotConnections(this.ctx)
  }

  async connectFeishuBot(
    options: { includeSendText?: boolean } = {}
  ): Promise<BotConnectionSummary | null> {
    return connectAndGrantFeishuBot(this.ctx, {
      includeSendText: options.includeSendText ?? this.getConfig().allowSendText,
    })
  }

  /**
   * Boot recovery: inspect previously active sessions after reload/restart.
   * - `joining` with `joinDispatched` becomes `join_unknown` (never auto-retried!)
   * - `joined` resumes bounded polling if still before deadline, else initiates stop
   * - `stopping` remains visible for explicit retry / reconciliation
   */
  async recoverOnStart(): Promise<void> {
    if (this.disposed) return
    const sessions = await this.store.listSessions()
    const at = this.now()
    for (const session of sessions) {
      if (session.mode !== "participant-bot") continue
      if (session.attendance === "joining") {
        const nextStatus = session.joinDispatched ? "join_unknown" : "cancelled"
        await this.store
          .transitionSession({
            sessionId: session.id,
            toAttendance: nextStatus,
            patch: {
              remoteOutcome: session.joinDispatched ? "unknown" : "confirmed",
              lastError: session.joinDispatched
                ? {
                    code: "join-unknown",
                    message:
                      "Runtime restarted while remote join was in flight; reconcile before retrying.",
                    at,
                  }
                : undefined,
            },
          })
          .catch(() => undefined)
      } else if (session.attendance === "joined") {
        if (at >= session.deadlineAt) {
          await this.stopSession(session.id, "deadline-reached-on-recovery").catch(() => undefined)
        } else {
          this.startPoller(session.id, session.generation)
        }
      } else if (session.attendance === "waiting") {
        if (session.lobbyDeadlineAt && at >= session.lobbyDeadlineAt) {
          await this.stopSession(session.id, "lobby-timeout-on-recovery").catch(() => undefined)
        } else {
          this.startPoller(session.id, session.generation)
        }
      }
    }
    // Activation should not wait for subscribers or their downstream projections.
    void this.retryMeetingEvents().catch(() => {
      this.ctx.logger?.warn("Unable to read pending meeting events during startup.")
    })
  }

  /**
   * Create a prepared Feishu participant-bot session without making a network join call.
   * Seals any meeting PIN in `ctx.secrets` so plaintext PINs never enter Dexie or logs.
   */
  async createBotSession(input: CreateBotSessionInput): Promise<MeetingSession> {
    this.assertNotDisposed()
    const requestId = input.requestId ?? randomId("req")
    const existingByRequest = await this.store.findSessionByRequestId(requestId)
    if (existingByRequest) {
      return existingByRequest
    }

    const parsedInvite = parseMeetingInputOrInvitation(input.target)
    if (parsedInvite.link.provider !== "feishu" || !parsedInvite.link.meetingNumber) {
      throw new MeetingError(
        "invalid-target",
        "AI participant join currently requires a Feishu/Lark meeting link containing a 9-digit meeting number."
      )
    }
    const meetingNumber = parsedInvite.link.meetingNumber

    const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
      connectionRef: input.connectionRef,
    })
    const botInfo = await probeBotDisplayName(this.ctx, integrationAccountId, connection.issuer)
    const canonicalUrls = buildFeishuMeetingUrl(meetingNumber, connection.issuer)
    const officialUrl = canonicalUrls.officialUrl

    const config = this.getConfig()
    const at = this.now()
    const sessionId = randomId("mtg")
    const deadlineMinutes = input.deadlineMinutes ?? config.defaultDeadlineMinutes

    let pinSecretKey: string | undefined
    const trimmedPassword = input.password?.trim() || parsedInvite.transientPassword
    if (trimmedPassword) {
      if (trimmedPassword.length > 12 || !/^[A-Za-z0-9]{1,12}$/.test(trimmedPassword)) {
        throw new MeetingError(
          "invalid-target",
          "Meeting password/PIN must be 1 to 12 alphanumeric characters."
        )
      }
      pinSecretKey = `${SECRET_KEY_PREFIX}${sessionId}`
      await this.ctx.secrets.store(pinSecretKey, trimmedPassword)
    }

    const session: MeetingSession = {
      id: sessionId,
      schemaVersion: 1,
      requestId,
      mode: "participant-bot",
      provider: "feishu",
      ref: {
        provider: "feishu",
        integrationId: INTEGRATION_ID,
        accountId: integrationAccountId,
        connectionRef: connection.ref,
        connectionRevision: connection.revision,
        principalKind: "bot",
        issuer: connection.issuer,
        botDisplayName: botInfo.appName ?? connection.accountLabel,
        tenantLabel: connection.tenantLabel ?? connection.accountLabel,
        number: meetingNumber,
        officialUrl,
        topic: input.topic?.trim() || parsedInvite.topic || undefined,
      },
      connectionRef: connection.ref,
      attendance: "prepared",
      capture: "idle",
      artifact: "none",
      personalEvidence: "none",
      controlRevision: 1,
      contentRevision: 0,
      generation: 1,
      pinSecretKey,
      deadlineAt: at + deadlineMinutes * 60 * 1000,
      readbackUserOpenId: input.readbackUserOpenId?.trim() || undefined,
      coverage: {
        segmentCount: 0,
        unknownSpeakerCount: 0,
        rawBytes: 0,
        gaps: [],
        sharedDocuments: [],
      },
      createdAt: at,
      updatedAt: at,
    }

    const initialOp: MeetingOperation = {
      operationId: randomId("op"),
      sessionId,
      requestId,
      kind: "create",
      generation: 1,
      status: "succeeded",
      remoteOutcome: "no-effect",
      detail: `Prepared Feishu bot session for meeting ${meetingNumber}`,
      createdAt: at,
      updatedAt: at,
    }

    try {
      const saved = await this.store.createSession(session, initialOp)
      if (pinSecretKey && saved.id !== sessionId) {
        await this.clearPinSecret(pinSecretKey)
      }
      return saved
    } catch (error) {
      if (pinSecretKey) await this.clearPinSecret(pinSecretKey)
      throw error
    }
  }

  /**
   * Dispatch a single non-idempotent bot join after durably committing intent.
   * Never auto-retries on timeout/5xx/network failure; late instanceId after a
   * concurrent stop is persisted for cleanup and immediately directed to leave.
   */
  async joinSession(
    sessionId: string,
    options: { expectedControlRevision?: number; requestId?: string } = {}
  ): Promise<{ session: MeetingSession; operation: MeetingOperation }> {
    this.assertNotDisposed()
    const requestId = options.requestId ?? randomId("req")
    const operationId = randomId("op")
    const config = this.getConfig()
    const lobbyDeadlineAt = this.now() + config.lobbyTimeoutMinutes * 60 * 1000

    const intent = await this.store.commitJoinIntent({
      sessionId,
      expectedControlRevision: options.expectedControlRevision,
      requestId,
      operationId,
      lobbyDeadlineAt,
    })
    if (intent.duplicate) {
      return { session: intent.session, operation: intent.operation }
    }

    const initialSession = intent.session
    const expectedGeneration = initialSession.generation
    let password: string | undefined
    let remoteJoined = false
    let providerRequestId: string | undefined
    try {
      if (!initialSession.ref.connectionRef || !initialSession.ref.number) {
        throw new MeetingError(
          "invalid-target",
          "Session is missing bound bot connection or meeting number."
        )
      }
      const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
        connectionRef: initialSession.ref.connectionRef,
        expectedRevision: initialSession.ref.connectionRevision,
        expectedAccountId: initialSession.ref.accountId,
        expectedIssuer: initialSession.ref.issuer,
      })

      if (initialSession.pinSecretKey) {
        password = (await this.ctx.secrets.get(initialSession.pinSecretKey)) ?? undefined
      }

      // Cross the point of no return durably BEFORE sending POST /bots/join.
      const dispatch = await this.store.markJoinDispatched(
        sessionId,
        operationId,
        expectedGeneration
      )
      if (!dispatch.dispatched) {
        return { session: dispatch.session, operation: dispatch.operation }
      }

      const client = this.clientFactory(this.ctx, integrationAccountId, connection.issuer)
      const joined = await client.joinBot({
        meetingNumber: initialSession.ref.number,
        password,
      })
      remoteJoined = true
      providerRequestId = joined.providerRequestId

      // Immediately persist remote meeting instance identity BEFORE any post-network checks
      // so revision drift / stop race / exceptions can NEVER orphan the remote bot.
      if (joined.meetingId) {
        await this.store.recordLateInstanceIdentity(sessionId, joined.meetingId, joined.topic)
      }

      // Re-verify post-network: did the user hit stop or revoke while join was in flight?
      const latest = await this.store.getSession(sessionId)
      if (!latest) {
        throw new MeetingError("storage-unavailable", "Meeting session disappeared during join.")
      }
      if (latest.generation !== expectedGeneration || latest.attendance !== "joining") {
        const operation = await this.store.putOperation({
          ...intent.operation,
          status: "succeeded",
          remoteOutcome: "confirmed",
          providerRequestId: joined.providerRequestId,
          updatedAt: this.now(),
        })
        // A stop before identity persistence has no leave target. Wait for its
        // local cleanup to finish, then leave only if no leave has been attempted.
        const stopping = this.pendingStops.get(sessionId)
        if (stopping) await stopping
        const current = stopping ? ((await this.store.getSession(sessionId)) ?? latest) : latest
        if (
          joined.meetingId &&
          (current.attendance === "join_unknown" || current.attendance === "needs_operator")
        ) {
          const stopped = await this.stopSession(sessionId, "late-join-instance-cleanup")
          return { session: stopped.session, operation }
        }
        return { session: current, operation }
      }

      // Re-verify connection revision before accepting admitted content reads.
      await verifyBoundBotConnection(this.ctx, {
        connectionRef: initialSession.ref.connectionRef,
        expectedRevision: initialSession.ref.connectionRevision,
        expectedAccountId: initialSession.ref.accountId,
        expectedIssuer: initialSession.ref.issuer,
      })

      const targetAttendance = joined.status === "waiting" ? "waiting" : "joined"
      const updated = await this.store.transitionWithOperation({
        sessionId,
        toAttendance: targetAttendance,
        expectedGeneration,
        refPatch: {
          ...(joined.meetingId ? { instanceId: joined.meetingId } : {}),
          ...(joined.topic && !latest.ref.topic ? { topic: joined.topic } : {}),
        },
        patch: {
          remoteOutcome: "confirmed",
          pinSecretKey: undefined,
          lastError: undefined,
        },
        operationUpdate: {
          operationId,
          status: "succeeded",
          remoteOutcome: "confirmed",
          providerRequestId: joined.providerRequestId,
          detail:
            targetAttendance === "waiting"
              ? "Bot is waiting in lobby for host admission."
              : `Bot joined instance ${joined.meetingId ?? "unknown"}.`,
        },
      })

      if (targetAttendance === "joined" || targetAttendance === "waiting") {
        this.startPoller(sessionId, updated.session.generation)
      }
      return updated
    } catch (error) {
      const errInfo = toErrorInfo(error, this.now())
      const current = await this.store.getSession(sessionId)
      const dispatched = current?.joinDispatched === true

      // Stop can also win during the final account check, after the exact
      // instance was saved. Never restart capture or repeat its leave.
      if (
        remoteJoined &&
        current &&
        current.generation !== expectedGeneration &&
        error instanceof MeetingError &&
        error.code === "revision-conflict"
      ) {
        const operation = await this.store.putOperation({
          ...intent.operation,
          status: "succeeded",
          remoteOutcome: "confirmed",
          providerRequestId,
          updatedAt: this.now(),
        })
        return { session: (await this.pendingStops.get(sessionId))?.session ?? current, operation }
      }

      // Only errors that prove NO remote side effect occurred may settle to `failed`.
      // Once remote joinBot() resolved (remoteJoined=true), NEVER classify post-join
      // revision/grant failures as no-remote-effect; quarantine in join_unknown with
      // meeting.id preserved so cleanup/reconciliation can still leave!
      const provedNoRemoteEffect =
        !remoteJoined &&
        (!dispatched ||
          (error instanceof MeetingError &&
            (error.code === "tenant-not-enabled" ||
              error.code === "needs-grant" ||
              error.code === "principal-mismatch" ||
              error.code === "invalid-target" ||
              error.code === "revision-conflict")))

      if (current && current.attendance === "joining") {
        const nextStatus = provedNoRemoteEffect ? "failed" : "join_unknown"
        const updated = await this.store.transitionWithOperation({
          sessionId,
          toAttendance: nextStatus,
          patch: {
            remoteOutcome: provedNoRemoteEffect ? "confirmed" : "unknown",
            lastError: errInfo,
            pinSecretKey: undefined,
          },
          operationUpdate: {
            operationId,
            status: provedNoRemoteEffect ? "failed" : "unknown",
            remoteOutcome: provedNoRemoteEffect ? "no-effect" : "unknown",
            error: errInfo,
          },
        })
        return updated
      }
      throw error
    } finally {
      password = undefined
      if (initialSession.pinSecretKey) {
        await this.clearPinSecret(initialSession.pinSecretKey)
      }
    }
  }

  /**
   * High-priority stop: fences local polling/models immediately, clears any PIN,
   * and executes exact remote `leaveBot(instanceId)` when an instance is known.
   * Never reports `left` without remote leave confirmation.
   */
  stopSession(
    sessionId: string,
    reason = "user-requested",
    requestId = randomId("req")
  ): Promise<StopResult> {
    const existing = this.pendingStops.get(sessionId)
    if (existing) return existing
    const stop = this.performStop(sessionId, reason, requestId).finally(() => {
      this.pendingStops.delete(sessionId)
    })
    this.pendingStops.set(sessionId, stop)
    return stop
  }

  private async performStop(
    sessionId: string,
    reason: string,
    requestId: string
  ): Promise<StopResult> {
    this.stopPoller(sessionId)
    this.abortSummary(sessionId)

    const opId = randomId("op")
    const fenced = await this.store.fenceSessionForStop({
      sessionId,
      requestId,
      operationId: opId,
      reason,
      retryBefore:
        reason === "user-stop" || reason === "user-requested" || reason.startsWith("reconcile-")
          ? this.now() - DEFAULT_REQUEST_TIMEOUT_MS
          : undefined,
    })

    if (fenced.session.pinSecretKey) {
      await this.clearPinSecret(fenced.session.pinSecretKey)
    }

    if (!fenced.needsRemoteLeave) {
      return {
        session: fenced.session,
        operation: fenced.operation,
        localStopped: true,
        remoteOutcome: fenced.session.remoteOutcome ?? "confirmed",
      }
    }

    const instanceId = fenced.session.ref.instanceId!
    try {
      if (!fenced.session.ref.connectionRef) {
        throw new MeetingError("needs-grant", "Connection reference is missing for remote leave.")
      }
      const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
        connectionRef: fenced.session.ref.connectionRef,
        expectedAccountId: fenced.session.ref.accountId,
        expectedIssuer: fenced.session.ref.issuer,
      })
      const client = this.clientFactory(this.ctx, integrationAccountId, connection.issuer)
      await this.store.markLeaveDispatched(sessionId, fenced.operation.operationId)
      const leaveRes = await client.leaveBot(instanceId)

      const updated = await this.store.transitionWithOperation({
        sessionId,
        toAttendance: "left",
        expectedGeneration: fenced.session.generation,
        patch: {
          remoteOutcome: "confirmed",
          lastError: undefined,
        },
        operationUpdate: {
          operationId: fenced.operation.operationId,
          status: "succeeded",
          remoteOutcome: "confirmed",
          providerRequestId: leaveRes.providerRequestId,
          detail: `Bot left remote instance ${instanceId} (${reason}).`,
        },
      })
      return {
        ...updated,
        localStopped: true,
        remoteOutcome: "confirmed",
      }
    } catch (error) {
      const errInfo = toErrorInfo(error, this.now())
      const updated = await this.store.transitionWithOperation({
        sessionId,
        toAttendance: "leave_unconfirmed",
        expectedGeneration: fenced.session.generation,
        patch: {
          remoteOutcome: "unconfirmed",
          lastError: errInfo,
        },
        operationUpdate: {
          operationId: fenced.operation.operationId,
          status: "unknown",
          remoteOutcome: "unconfirmed",
          error: errInfo,
          detail: "Local polling stopped, but remote leave could not be confirmed.",
        },
      })
      return {
        ...updated,
        localStopped: true,
        remoteOutcome: "unconfirmed",
      }
    }
  }

  /**
   * Reconcile an unresolved (`join_unknown` / `leave_unconfirmed` / `needs_operator`) session.
   * Read-only first; never guesses among multiple active meeting candidates.
   */
  async reconcileSession(input: ReconcileSessionInput): Promise<ReconcileSessionResult> {
    this.assertNotDisposed()
    const session = await this.store.getSession(input.sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${input.sessionId}" not found.`)
    }
    if (isTerminalAttendance(session.attendance)) {
      return { session, outcome: "reconciled-left" }
    }

    const opId = randomId("op")
    const reqId = input.requestId ?? randomId("req")
    const at = this.now()
    await this.store.putOperation({
      operationId: opId,
      sessionId: session.id,
      requestId: reqId,
      kind: "reconcile",
      generation: session.generation,
      status: "pending",
      createdAt: at,
      updatedAt: at,
    })

    // 1. Explicit operator confirmation that host removed the bot externally.
    if (input.confirmExternalAbsence) {
      this.stopPoller(session.id)
      const settled = await this.store.transitionSession({
        sessionId: session.id,
        toAttendance: "left",
        bumpGeneration: true,
        patch: {
          remoteOutcome: "confirmed",
          lastError: undefined,
        },
        operationUpdate: {
          operationId: opId,
          status: "succeeded",
          remoteOutcome: "confirmed",
          detail: "Operator confirmed remote bot absence externally.",
        },
      })
      return { session: settled, outcome: "reconciled-left" }
    }

    // 2. Manual verified instanceId entry (strict Snowflake digits check, never arbitrary text).
    if (input.manualInstanceId) {
      const cleaned = input.manualInstanceId.trim()
      if (!/^\d{10,24}$/.test(cleaned)) {
        throw new MeetingError(
          "invalid-target",
          "Manual Feishu meeting_id must be a numeric instance identifier (10–24 digits)."
        )
      }
      await this.store.recordLateInstanceIdentity(session.id, cleaned)
      if (input.stopIfFound !== false) {
        const stopped = await this.stopSession(session.id, "reconcile-manual-instance-leave")
        return {
          session: stopped.session,
          outcome:
            stopped.session.attendance === "left" ? "reconciled-left" : "reconciled-instance",
        }
      }
      const updated = (await this.store.getSession(session.id))!
      return { session: updated, outcome: "reconciled-instance" }
    }

    // 3. If instanceId is already known and session is `leave_unconfirmed` / `needs_operator`, retry leave.
    if (
      session.ref.instanceId &&
      (session.attendance === "leave_unconfirmed" || session.attendance === "needs_operator")
    ) {
      const stopped = await this.stopSession(session.id, "reconcile-retry-leave")
      return {
        session: stopped.session,
        outcome: stopped.session.attendance === "left" ? "reconciled-left" : "still-unknown",
      }
    }

    // 4. Read-only active lookup via `/bots/user_active` when a target user open_id is known.
    const userOpenId = input.readbackUserOpenId?.trim() || session.readbackUserOpenId
    if (userOpenId && session.ref.connectionRef) {
      const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
        connectionRef: session.ref.connectionRef,
        expectedAccountId: session.ref.accountId,
        expectedIssuer: session.ref.issuer,
      })
      const client = this.clientFactory(this.ctx, integrationAccountId, connection.issuer)
      const active = await client.listUserActive(userOpenId)
      const matches = active.filter((item) => {
        if (session.ref.instanceId && item.meetingId === session.ref.instanceId) return true
        if (session.ref.number && item.meetingNumber === session.ref.number) return true
        return !session.ref.instanceId && !session.ref.number
      })

      if (matches.length === 1) {
        const match = matches[0]!
        await this.store.recordLateInstanceIdentity(session.id, match.meetingId, match.topic)
        if (input.stopIfFound !== false) {
          const stopped = await this.stopSession(session.id, "reconcile-active-match-leave")
          return {
            session: stopped.session,
            outcome:
              stopped.session.attendance === "left" ? "reconciled-left" : "reconciled-instance",
            candidates: matches,
          }
        }
        const refreshed = (await this.store.getSession(session.id))!
        return { session: refreshed, outcome: "reconciled-instance", candidates: matches }
      }

      if (matches.length > 1) {
        const updated = await this.store.transitionSession({
          sessionId: session.id,
          toAttendance: "needs_operator",
          operationUpdate: {
            operationId: opId,
            status: "unknown",
            remoteOutcome: "unknown",
            detail: `Multiple active meeting candidates (${matches.length}); refusing to guess.`,
          },
        })
        return { session: updated, outcome: "ambiguous-candidates", candidates: matches }
      }

      // Zero active matches: remember /bots/user_active only sees meetings where BOTH user & bot are active.
      const updated = await this.store.transitionSession({
        sessionId: session.id,
        toAttendance: session.attendance === "join_unknown" ? "needs_operator" : session.attendance,
        operationUpdate: {
          operationId: opId,
          status: "unknown",
          remoteOutcome: "unknown",
          detail:
            "No active co-present meeting found for this user_id; confirm host removal if user is not in the meeting.",
        },
      })
      return { session: updated, outcome: "not-found-active", candidates: [] }
    }

    const updated = await this.store.transitionSession({
      sessionId: session.id,
      toAttendance: "needs_operator",
      operationUpdate: {
        operationId: opId,
        status: "unknown",
        remoteOutcome: "unknown",
        detail:
          "Provide a co-present user open_id, verified meeting_id, or confirm external removal.",
      },
    })
    return { session: updated, outcome: "still-unknown" }
  }

  /**
   * Poll one bounded round (up to `maxPagesPerPoll` pages and `maxPollBudgetMs` ms).
   * Exposed so `ctx.sync` / scheduled maintenance / UI manual refresh share the exact same path.
   */
  async pollSessionOnce(
    sessionId: string
  ): Promise<{ pagesFetched: number; segmentsInserted: number }> {
    const session = await this.store.getSession(sessionId)
    if (
      !session ||
      session.mode !== "participant-bot" ||
      (session.attendance !== "joined" && session.attendance !== "waiting")
    ) {
      return { pagesFetched: 0, segmentsInserted: 0 }
    }
    if (!session.ref.connectionRef) {
      return { pagesFetched: 0, segmentsInserted: 0 }
    }

    const at = this.now()
    if (session.attendance === "waiting") {
      const lobbyExpired = Boolean(session.lobbyDeadlineAt && at >= session.lobbyDeadlineAt)
      if (lobbyExpired || at >= session.deadlineAt) {
        await this.stopSession(sessionId, lobbyExpired ? "lobby-timeout" : "deadline-reached")
        return { pagesFetched: 0, segmentsInserted: 0 }
      }

      const config = this.getConfig()
      const generation = session.generation
      const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
        connectionRef: session.ref.connectionRef,
        expectedRevision: session.ref.connectionRevision,
        expectedAccountId: session.ref.accountId,
        expectedIssuer: session.ref.issuer,
      })
      const poller = this.pollers.get(sessionId)
      const client = this.clientFactory(
        this.ctx,
        integrationAccountId,
        connection.issuer,
        poller?.controller.signal
      )

      if (session.ref.instanceId) {
        try {
          const page = await client.fetchEvents({
            meetingId: session.ref.instanceId,
            pageToken: session.cursor,
            pageSize: 100,
          })
          await verifyBoundBotConnection(this.ctx, {
            connectionRef: session.ref.connectionRef,
            expectedRevision: session.ref.connectionRevision,
            expectedAccountId: session.ref.accountId,
            expectedIssuer: session.ref.issuer,
          })
          await this.store.transitionSession({
            sessionId,
            toAttendance: "joined",
            expectedGeneration: generation,
            patch: {
              remoteOutcome: "confirmed",
              lastError: undefined,
            },
          })
          const committed = await this.store.commitPage({
            sessionId,
            expectedGeneration: generation,
            page,
            maxRawBytes: config.maxRawBytesPerSession,
          })
          if (!committed.committed) {
            this.stopPoller(sessionId)
            return { pagesFetched: 0, segmentsInserted: 0 }
          }
          if (committed.meetingEndedDetected) {
            await this.stopSession(sessionId, "meeting-ended-evidence")
          }
          return { pagesFetched: 1, segmentsInserted: committed.insertedSegments }
        } catch (err) {
          if (err instanceof MeetingError && err.code === "waiting-admission") {
            return { pagesFetched: 0, segmentsInserted: 0 }
          }
          if (err instanceof MeetingError && err.code === "content-unavailable") {
            await this.store.transitionSession({
              sessionId,
              toAttendance: "failed",
              expectedGeneration: generation,
              patch: {
                remoteOutcome: "confirmed",
                lastError: toErrorInfo(err, this.now()),
              },
            })
            this.stopPoller(sessionId)
            return { pagesFetched: 0, segmentsInserted: 0 }
          }
          throw err
        }
      }

      if (session.readbackUserOpenId) {
        const active = await client.listUserActive(session.readbackUserOpenId)
        const matching = session.ref.number
          ? active.filter((m) => m.meetingNumber === session.ref.number)
          : active
        const admitted = matching.length === 1 ? matching[0] : undefined
        if (admitted) {
          await verifyBoundBotConnection(this.ctx, {
            connectionRef: session.ref.connectionRef,
            expectedRevision: session.ref.connectionRevision,
            expectedAccountId: session.ref.accountId,
            expectedIssuer: session.ref.issuer,
          })
          await this.store.transitionSession({
            sessionId,
            toAttendance: "joined",
            expectedGeneration: generation,
            refPatch: {
              instanceId: admitted.meetingId,
              ...(admitted.topic && !session.ref.topic ? { topic: admitted.topic } : {}),
            },
            patch: {
              remoteOutcome: "confirmed",
              lastError: undefined,
            },
          })
        }
      }
      return { pagesFetched: 0, segmentsInserted: 0 }
    }

    if (!session.ref.instanceId) {
      return { pagesFetched: 0, segmentsInserted: 0 }
    }
    if (at >= session.deadlineAt) {
      await this.stopSession(sessionId, "deadline-reached")
      return { pagesFetched: 0, segmentsInserted: 0 }
    }

    const config = this.getConfig()
    const generation = session.generation
    const { connection, integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
      connectionRef: session.ref.connectionRef,
      expectedRevision: session.ref.connectionRevision,
      expectedAccountId: session.ref.accountId,
      expectedIssuer: session.ref.issuer,
    })

    const poller = this.pollers.get(sessionId)
    const client = this.clientFactory(
      this.ctx,
      integrationAccountId,
      connection.issuer,
      poller?.controller.signal
    )

    let cursor = session.cursor
    let pagesFetched = 0
    let segmentsInserted = 0
    const startedAt = this.now()

    for (let pageIdx = 0; pageIdx < config.maxPagesPerPoll; pageIdx++) {
      if (this.disposed || poller?.controller.signal.aborted) break
      if (pageIdx > 0 && this.now() - startedAt >= config.maxPollBudgetMs) break

      const page = await client.fetchEvents({
        meetingId: session.ref.instanceId,
        pageToken: cursor,
        pageSize: 100,
      })

      // Re-verify connection revision after network I/O before committing content.
      await verifyBoundBotConnection(this.ctx, {
        connectionRef: session.ref.connectionRef,
        expectedRevision: session.ref.connectionRevision,
        expectedAccountId: session.ref.accountId,
        expectedIssuer: session.ref.issuer,
      })

      const committed = await this.store.commitPage({
        sessionId,
        expectedGeneration: generation,
        page,
        maxRawBytes: config.maxRawBytesPerSession,
      })

      if (!committed.committed) {
        this.stopPoller(sessionId)
        break
      }

      pagesFetched += 1
      segmentsInserted += committed.insertedSegments
      if (page.nextCursor) cursor = page.nextCursor

      if (committed.meetingEndedDetected) {
        await this.stopSession(sessionId, "meeting-ended-evidence")
        break
      }
      if (!page.hasMore || page.incompleteProtocol) {
        break
      }
    }

    return { pagesFetched, segmentsInserted }
  }

  /**
   * Send a short text message in an active meeting (P1 default OFF behind `allowSendText`).
   */
  async sendInMeetingText(
    sessionId: string,
    text: string,
    requestId?: string
  ): Promise<{ messageId?: string }> {
    this.assertNotDisposed()
    const config = this.getConfig()
    if (!config.allowSendText) {
      throw new MeetingError(
        "unsupported-capability",
        "In-meeting text sending is disabled by default; enable allowSendText in plugin settings and grant vc:meeting.message:write first."
      )
    }
    const trimmed = text.trim()
    if (!trimmed) {
      throw new MeetingError("invalid-target", "Message text cannot be empty.")
    }
    return this.sendMeetingMessage(sessionId, { text: trimmed }, requestId)
  }

  private async sendMeetingMessage(
    sessionId: string,
    message: { text: string } | { emojiType: FeishuVcReactionKey },
    requestId = randomId("req")
  ): Promise<{ messageId?: string }> {
    const session = await this.store.getSession(sessionId)
    if (
      !session ||
      session.attendance !== "joined" ||
      !session.ref.instanceId ||
      !session.ref.connectionRef
    ) {
      throw new MeetingError(
        "revision-conflict",
        "Messaging requires an active joined Feishu bot session."
      )
    }

    const at = this.now()
    const operation = await this.store.putOperation({
      operationId: randomId("op"),
      sessionId,
      requestId,
      kind: "text" in message ? "send-text" : "send-reaction",
      ...("emojiType" in message ? { detail: `Reaction ${message.emojiType}` } : {}),
      generation: session.generation,
      status: "dispatched",
      createdAt: at,
      updatedAt: at,
    })

    let unknownOutcome = false
    let submitted = false
    try {
      // Storage and account lookups can yield to a stop, a new session generation
      // or revocation. Read the final session after those awaits, then dispatch
      // without yielding between these checks and the Host action.
      this.assertNotDisposed()
      const { integrationAccountId } = await verifyBoundBotConnection(this.ctx, {
        connectionRef: session.ref.connectionRef,
        expectedRevision: session.ref.connectionRevision,
        expectedAccountId: session.ref.accountId,
        expectedIssuer: session.ref.issuer,
      })

      const current = await this.store.getSession(sessionId)
      this.assertNotDisposed()
      if (!this.getConfig().allowSendText) {
        throw new MeetingError("unsupported-capability", "In-meeting messaging is disabled.")
      }
      if (
        this.pendingStops.has(sessionId) ||
        current?.attendance !== "joined" ||
        current.generation !== session.generation ||
        current.ref.instanceId !== session.ref.instanceId ||
        current.ref.accountId !== integrationAccountId ||
        current.ref.connectionRef !== session.ref.connectionRef ||
        current.ref.connectionRevision !== session.ref.connectionRevision ||
        current.ref.issuer !== session.ref.issuer
      ) {
        throw new MeetingError("revision-conflict", "Meeting changed before message dispatch.")
      }
      // A raw POST would use the broader join/leave grant. The Host checks the
      // named action grant both when creating the job and at authenticated send.
      submitted = true
      let job = await this.ctx.integrations.executeAction({
        integrationId: INTEGRATION_ID,
        accountId: integrationAccountId,
        actionId: "text" in message ? "sendText" : "sendReaction",
        input: { meetingId: session.ref.instanceId, ...message, uuid: requestId },
      })
      if (["queued", "awaiting_approval", "running", "retry_wait"].includes(job.status)) {
        // Do not leave a live in-meeting message queued beyond the current session.
        unknownOutcome = true
        job = await this.ctx.integrations.cancelAction(job.id)
      }
      if (job.status !== "succeeded") {
        unknownOutcome = job.remoteOutcome === "unknown"
        throw new MeetingError(
          "host-unavailable",
          `Meeting message was not confirmed (${job.status}).`
        )
      }
      const output = job.output as { messageId?: string; providerRequestId?: string } | undefined
      await this.store.putOperation({
        ...operation,
        status: "succeeded",
        remoteOutcome: "confirmed",
        providerRequestId: output?.providerRequestId,
        updatedAt: this.now(),
      })
      return { messageId: output?.messageId }
    } catch (cause) {
      const error =
        cause instanceof Error && cause.name === "ConsumerGrantRequired"
          ? new MeetingError("needs-grant", "A separate Feishu meeting message grant is required.")
          : cause
      await this.store.putOperation({
        ...operation,
        status: unknownOutcome ? "unknown" : "failed",
        remoteOutcome: !submitted ? "no-effect" : unknownOutcome ? "unknown" : undefined,
        error: toErrorInfo(error, this.now()),
        updatedAt: this.now(),
      })
      throw error
    }
  }

  /**
   * P3 Personal Entry: validate official URL across Feishu/Zoom/Tencent/Teams/Google Meet,
   * launch it via `ctx.ui.openExternalUrl`, and record honest `opened` or `guided` evidence
   * (NEVER claiming `joined` without explicit user confirmation).
   */
  async openPersonalEntry(input: OpenPersonalEntryInput): Promise<{
    session: MeetingSession
    dispatched: boolean
    launchedUrl: string
    hasEmbeddedPasswordHint: boolean
  }> {
    this.assertNotDisposed()
    const invite = parseMeetingInputOrInvitation(input.target)
    const parsed = invite.link

    const targetUrl =
      input.preferDeepLink && parsed.deepLinkUrl ? parsed.deepLinkUrl : parsed.officialUrl

    let dispatched = false
    let launchedUrl = targetUrl
    try {
      dispatched = await openValidatedExternalUrl(this.ctx, targetUrl)
      if (!dispatched && targetUrl !== parsed.officialUrl) {
        dispatched = await openValidatedExternalUrl(this.ctx, parsed.officialUrl)
        launchedUrl = parsed.officialUrl
      }
    } catch {
      dispatched = false
    }

    const at = this.now()
    const requestId = input.requestId ?? randomId("req")
    const sessionId = randomId("mtg")
    const evidence = dispatched ? "opened" : "guided"

    const session: MeetingSession = {
      id: sessionId,
      schemaVersion: 1,
      requestId,
      mode: "personal-entry",
      provider: parsed.provider,
      ref: {
        provider: parsed.provider,
        number: parsed.meetingNumber,
        officialUrl: parsed.officialUrl,
        topic: input.topic?.trim() || invite.topic || undefined,
      },
      connectionRef: "",
      attendance: "prepared",
      capture: "idle",
      artifact: "none",
      personalEvidence: evidence,
      controlRevision: 1,
      contentRevision: 0,
      generation: 1,
      deadlineAt: at + this.getConfig().defaultDeadlineMinutes * 60 * 1000,
      coverage: {
        segmentCount: 0,
        unknownSpeakerCount: 0,
        rawBytes: 0,
        gaps: [],
        sharedDocuments: [],
      },
      createdAt: at,
      updatedAt: at,
    }

    const op: MeetingOperation = {
      operationId: randomId("op"),
      sessionId,
      requestId,
      kind: "open-personal",
      generation: 1,
      status: dispatched ? "succeeded" : "failed",
      detail: dispatched
        ? `Opened official ${parsed.provider} meeting entry (${launchedUrl}).`
        : `Guided manual fallback for ${parsed.provider} meeting entry.`,
      createdAt: at,
      updatedAt: at,
    }

    const saved = await this.store.createSession(session, op)
    return {
      session: saved,
      dispatched,
      launchedUrl,
      hasEmbeddedPasswordHint: parsed.hasEmbeddedPasswordHint,
    }
  }

  /**
   * Explicitly record user self-confirmation (`user-confirmed`), kept distinct
   * from `provider-confirmed` so UI never misrepresents personal entry as verified.
   */
  async confirmPersonalJoined(sessionId: string): Promise<MeetingSession> {
    this.assertNotDisposed()
    const session = await this.store.getSession(sessionId)
    if (!session || session.mode !== "personal-entry") {
      throw new MeetingError(
        "invalid-target",
        "Only personal-entry sessions support self-confirmation."
      )
    }
    const at = this.now()
    return this.store.setPersonalEvidence(sessionId, "user-confirmed", {
      operationId: randomId("op"),
      sessionId,
      requestId: randomId("req"),
      kind: "confirm-personal",
      generation: session.generation,
      status: "succeeded",
      detail: "User manually confirmed personal attendance (not provider-verified).",
      createdAt: at,
      updatedAt: at,
    })
  }

  /**
   * Generate a private summary / action-items artifact grounded in persisted transcript segments.
   * Deduplicates by `(sessionId, kind, coverageRevision)` unless `force: true`.
   */
  async generateSummary(
    sessionId: string,
    options: { kind?: ArtifactKind; locale?: "en" | "zh-CN"; force?: boolean } = {}
  ): Promise<MeetingArtifact> {
    this.assertNotDisposed()
    const kind = options.kind ?? "summary"
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    if (!options.force) {
      const existing = await this.store.findArtifact(sessionId, kind, session.contentRevision)
      if (existing) return existing
    }
    const segments = await this.store.listSegments(sessionId)
    if (segments.length === 0) {
      throw new MeetingError(
        "content-unavailable",
        "No transcript segments available yet for summary generation."
      )
    }

    this.abortSummary(sessionId)
    const controller = new AbortController()
    this.summaryControllers.set(sessionId, controller)
    const generationAtStart = session.generation

    try {
      const artifact = await generatePrivateMeetingArtifact({
        ctx: this.ctx,
        session,
        segments,
        kind,
        locale: options.locale ?? "zh-CN",
        signal: controller.signal,
        now: this.now,
      })

      // Discard late model results if the session was deleted while generating.
      const latest = await this.store.getSession(sessionId)
      if (!latest) {
        throw new MeetingError("revision-conflict", "Session was deleted before summary completed.")
      }
      if (controller.signal.aborted && latest.generation !== generationAtStart) {
        throw new MeetingError("revision-conflict", "Summary cancelled because session stopped.")
      }
      return await this.store.saveArtifact(artifact)
    } finally {
      if (this.summaryControllers.get(sessionId) === controller) {
        this.summaryControllers.delete(sessionId)
      }
    }
  }

  async deleteSession(sessionId: string, options: { force?: boolean } = {}) {
    this.stopPoller(sessionId)
    this.abortSummary(sessionId)
    const session = await this.store.getSession(sessionId)
    if (session?.pinSecretKey) {
      await this.clearPinSecret(session.pinSecretKey)
    }
    return this.store.deleteSessionCascade(sessionId, options)
  }

  /**
   * Periodic maintenance tick (invoked by `maintainMeetings` scheduled task):
   * enforces deadlines, lobby timeouts, and retention sweeps.
   */
  async runMaintenance(): Promise<{
    stoppedDeadlines: number
    notifiedSchedules: number
    expiredSchedules: number
    pruned: { prunedSourceEvents: number; prunedSegments: number; prunedArtifacts: number }
  }> {
    const at = this.now()
    const sessions = await this.store.listSessions()
    let stoppedDeadlines = 0

    for (const session of sessions) {
      if (session.mode !== "participant-bot") continue
      if (session.attendance === "joined" && at >= session.deadlineAt) {
        await this.stopSession(session.id, "deadline-reached").catch(() => undefined)
        stoppedDeadlines += 1
      } else if (
        session.attendance === "waiting" &&
        session.lobbyDeadlineAt &&
        at >= session.lobbyDeadlineAt
      ) {
        await this.stopSession(session.id, "lobby-timeout").catch(() => undefined)
        stoppedDeadlines += 1
      }
    }

    const schedules = await this.store.listSchedules()
    let notifiedSchedules = 0
    let expiredSchedules = 0
    for (const item of schedules) {
      if (item.status !== "upcoming" && item.status !== "notified") continue
      if (at - item.startAt > SCHEDULE_LATE_EXPIRY_MS) {
        await this.store.putSchedule({ ...item, status: "expired", updatedAt: at })
        expiredSchedules += 1
        continue
      }
      if (
        item.status === "upcoming" &&
        item.startAt - at <= SCHEDULE_REMINDER_WINDOW_MS &&
        at - item.startAt <= SCHEDULE_LATE_EXPIRY_MS
      ) {
        await this.store.putSchedule({ ...item, status: "notified", updatedAt: at })
        notifiedSchedules += 1
        try {
          this.ctx.ui?.showNotification?.({
            title: item.title,
            body:
              item.mode === "participant-bot"
                ? `Scheduled AI bot meeting starting soon (${item.meetingNumber ?? item.target}). Open Meetings to review & join.`
                : `Scheduled meeting starting soon (${item.provider}). Open Meetings to join.`,
            type: "info",
          })
        } catch {
          // Best-effort notification.
        }
      }
    }

    const config = this.getConfig()
    const pruned = await this.store.pruneExpiredData({
      rawRetentionHours: config.rawRetentionHours,
      transcriptRetentionDays: config.transcriptRetentionDays,
      summaryRetentionDays: config.summaryRetentionDays,
    })

    await this.retryMeetingEvents()
    return { stoppedDeadlines, notifiedSchedules, expiredSchedules, pruned }
  }

  /**
   * Explicitly extend the local deadline on an active session (e.g. +30 min).
   */
  async extendDeadline(sessionId: string, extraMinutes = 30): Promise<MeetingSession> {
    this.assertNotDisposed()
    const clamped = Math.min(Math.max(Math.round(extraMinutes), 5), 240)
    const session = await this.store.getSession(sessionId)
    if (!session || isTerminalAttendance(session.attendance)) {
      throw new MeetingError("revision-conflict", "Only active sessions can extend their deadline.")
    }
    const at = this.now()
    return this.store.extendSessionDeadline(sessionId, clamped * 60 * 1000, {
      operationId: randomId("op"),
      sessionId,
      requestId: randomId("req"),
      kind: "extend-deadline",
      generation: session.generation,
      status: "succeeded",
      detail: `Extended local deadline by ${clamped} minutes.`,
      createdAt: at,
      updatedAt: at,
    })
  }

  /**
   * Send an authorized Feishu VC reaction (e.g. VC_SoundsClear, THUMBSUP) — gated by allowSendText.
   */
  async sendInMeetingReaction(
    sessionId: string,
    emojiType: FeishuVcReactionKey,
    requestId?: string
  ): Promise<{ messageId?: string }> {
    this.assertNotDisposed()
    if (!this.getConfig().allowSendText) {
      throw new MeetingError(
        "unsupported-capability",
        "In-meeting reactions are disabled by default; enable allowSendText in plugin settings first."
      )
    }
    if (!FEISHU_VC_REACTIONS.some((item) => item.key === emojiType)) {
      throw new MeetingError("invalid-target", `Unsupported Feishu VC reaction: ${emojiType}`)
    }
    return this.sendMeetingMessage(sessionId, { emojiType }, requestId)
  }

  /** Save user-authored private agenda / meeting notes into encrypted storage. */
  async updateNotes(sessionId: string, notes: string): Promise<MeetingSession> {
    this.assertNotDisposed()
    return this.store.updateSessionNotes(sessionId, notes)
  }

  /** Star or unstar a transcript segment as a key moment. */
  async toggleSegmentBookmark(segmentId: string): Promise<TranscriptSegment> {
    this.assertNotDisposed()
    return this.store.toggleSegmentBookmark(segmentId)
  }

  /**
   * Artifact-Import mode: import an external WebVTT / SRT / timestamped / plain transcript
   * for any meeting platform without claiming an AI bot attended live.
   */
  async importTranscriptSession(input: ImportTranscriptInput): Promise<{
    session: MeetingSession
    format: TranscriptFormat
    insertedSegments: number
    speakerCount: number
  }> {
    this.assertNotDisposed()
    const title = input.title.trim()
    if (!title) {
      throw new MeetingError("invalid-target", "Imported meeting title cannot be empty.")
    }
    const at = this.now()
    const parsed = parseImportedTranscript(input.rawText, { baseEpochMs: at })
    const maxBytes = this.getConfig().maxRawBytesPerSession
    if (parsed.rawBytes > maxBytes) {
      throw new MeetingError(
        "invalid-target",
        `Imported transcript exceeds per-session raw cap (${maxBytes} bytes).`
      )
    }

    const sessionId = randomId("mtg")
    const requestId = input.requestId ?? randomId("req")
    const session: MeetingSession = {
      id: sessionId,
      schemaVersion: 1,
      requestId,
      mode: "artifact-import",
      provider: input.provider,
      ref: {
        provider: input.provider,
        topic: title,
        importSource: input.sourceLabel?.trim() || `${parsed.format}-import`,
      },
      connectionRef: "",
      attendance: "left",
      capture: "stopped",
      artifact: "none",
      personalEvidence: "none",
      controlRevision: 1,
      contentRevision: 0,
      generation: 1,
      deadlineAt: at,
      notes: input.notes?.trim() || undefined,
      coverage: {
        segmentCount: 0,
        unknownSpeakerCount: 0,
        rawBytes: 0,
        gaps: [],
        sharedDocuments: [],
      },
      createdAt: at,
      updatedAt: at,
    }
    const op: MeetingOperation = {
      operationId: randomId("op"),
      sessionId,
      requestId,
      kind: "import-transcript",
      generation: 1,
      status: "succeeded",
      remoteOutcome: "no-effect",
      detail: `Imported ${parsed.items.length} segments (${parsed.format}) from ${session.ref.importSource}.`,
      createdAt: at,
      updatedAt: at,
    }
    const committed = await this.store.commitImportedTranscript({
      session,
      operation: op,
      items: parsed.items,
      rawBytes: parsed.rawBytes,
    })
    return {
      session: committed.session,
      format: parsed.format,
      insertedSegments: committed.insertedSegments,
      speakerCount: parsed.speakerCount,
    }
  }

  /** Format a complete private Markdown meeting dossier. */
  async formatSessionMarkdown(
    sessionId: string,
    locale: "en" | "zh-CN" = "zh-CN"
  ): Promise<string> {
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    const [segments, artifacts] = await Promise.all([
      this.store.listSegments(sessionId),
      this.store.listArtifacts(sessionId),
    ])
    return formatMeetingMarkdown({ session, segments, artifacts, locale })
  }

  /** Save a complete meeting dossier to Cognia Workspace Artifacts via ctx.artifact. */
  async exportToWorkspaceArtifact(
    sessionId: string,
    locale: "en" | "zh-CN" = "zh-CN"
  ): Promise<{ artifactId: string; session: MeetingSession }> {
    this.assertNotDisposed()
    if (!this.ctx.artifact?.createArtifact) {
      throw new MeetingError(
        "unsupported-capability",
        "Workspace Artifacts API is unavailable in this host."
      )
    }
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    const [segments, artifacts] = await Promise.all([
      this.store.listSegments(sessionId),
      this.store.listArtifacts(sessionId),
    ])
    const artifactId = await saveMeetingToWorkspaceArtifact(this.ctx, {
      session,
      segments,
      artifacts,
      locale,
    })
    const at = this.now()
    const updated = await this.store.setWorkspaceArtifactId(sessionId, artifactId, {
      operationId: randomId("op"),
      sessionId,
      requestId: randomId("req"),
      kind: "export-artifact",
      generation: session.generation,
      status: "succeeded",
      detail: `Saved dossier to Workspace Artifact ${artifactId}.`,
      createdAt: at,
      updatedAt: at,
    })
    return { artifactId, session: updated }
  }

  /** Schedule an upcoming meeting with strict link validation and 10m late-expiry protection. */
  async createSchedule(input: CreateScheduleInput): Promise<ScheduledMeeting> {
    this.assertNotDisposed()
    const title = input.title.trim()
    if (!title) throw new MeetingError("invalid-target", "Schedule title cannot be empty.")
    if (!Number.isFinite(input.startAt)) {
      throw new MeetingError("invalid-target", "Schedule start time is invalid.")
    }
    const invite = parseMeetingInputOrInvitation(input.target)
    const parsed = invite.link

    if (input.mode === "participant-bot" && parsed.provider !== "feishu") {
      throw new MeetingError(
        "unsupported-capability",
        "Scheduled AI bot attendance is currently only supported for Feishu/Lark meetings."
      )
    }

    const at = this.now()
    const schedule: ScheduledMeeting = {
      id: randomId("sched"),
      title,
      provider: parsed.provider,
      mode: input.mode,
      target: parsed.officialUrl,
      officialUrl: parsed.officialUrl,
      meetingNumber: parsed.meetingNumber,
      connectionRef: input.connectionRef || undefined,
      readbackUserOpenId: input.readbackUserOpenId?.trim() || undefined,
      startAt: input.startAt,
      durationMinutes: Math.min(Math.max(Math.round(input.durationMinutes ?? 60), 15), 480),
      status: "upcoming",
      notes: input.notes?.trim() || undefined,
      createdAt: at,
      updatedAt: at,
    }
    return this.store.putSchedule(schedule)
  }

  async cancelSchedule(scheduleId: string): Promise<ScheduledMeeting> {
    const existing = await this.store.getSchedule(scheduleId)
    if (!existing) throw new MeetingError("invalid-target", `Schedule "${scheduleId}" not found.`)
    return this.store.putSchedule({ ...existing, status: "cancelled", updatedAt: this.now() })
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.store.deleteSchedule(scheduleId)
  }

  /** Launch a scheduled meeting immediately into either personal-entry or prepared Feishu bot session. */
  async startFromSchedule(
    scheduleId: string,
    options: { joinImmediately?: boolean } = {}
  ): Promise<{ schedule: ScheduledMeeting; session: MeetingSession }> {
    this.assertNotDisposed()
    const schedule = await this.store.getSchedule(scheduleId)
    if (!schedule) throw new MeetingError("invalid-target", `Schedule "${scheduleId}" not found.`)
    const at = this.now()
    let session: MeetingSession
    if (schedule.mode === "participant-bot") {
      if (!schedule.connectionRef) {
        throw new MeetingError(
          "needs-grant",
          "Select a bound Feishu bot connection before starting an AI bot meeting."
        )
      }
      const created = await this.createBotSession({
        target: schedule.meetingNumber ?? schedule.target,
        connectionRef: schedule.connectionRef,
        topic: schedule.title,
        readbackUserOpenId: schedule.readbackUserOpenId,
        deadlineMinutes: schedule.durationMinutes,
      })
      if (schedule.notes) await this.store.updateSessionNotes(created.id, schedule.notes)
      session = options.joinImmediately
        ? (await this.joinSession(created.id, { expectedControlRevision: created.controlRevision }))
            .session
        : (await this.store.getSession(created.id))!
    } else {
      const opened = await this.openPersonalEntry({
        target: schedule.officialUrl ?? schedule.target,
        topic: schedule.title,
        preferDeepLink: true,
      })
      session = schedule.notes
        ? await this.store.updateSessionNotes(opened.session.id, schedule.notes)
        : opened.session
    }
    const updatedSchedule = await this.store.putSchedule({
      ...schedule,
      status: "started",
      sessionId: session.id,
      updatedAt: at,
    })
    return { schedule: updatedSchedule, session }
  }

  async listSchedules(): Promise<ScheduledMeeting[]> {
    return this.store.listSchedules()
  }

  async listSegments(sessionId: string): Promise<TranscriptSegment[]> {
    return this.store.listSegments(sessionId)
  }

  async listArtifacts(sessionId: string): Promise<MeetingArtifact[]> {
    return this.store.listArtifacts(sessionId)
  }

  async listOperations(sessionId: string): Promise<MeetingOperation[]> {
    return this.store.listOperations(sessionId)
  }

  hasActivePoller(sessionId: string): boolean {
    return this.pollers.has(sessionId)
  }

  /**
   * Ask a private, tool-free, PII-gated question grounded strictly in a session's
   * transcript and notes (supports Catch-Me-Up recent windows and streaming deltas).
   */
  async askMeeting(
    sessionId: string,
    question: string,
    options: {
      locale?: "en" | "zh-CN"
      recentWindowMs?: number
      onDelta?: (textSoFar: string) => void
      signal?: AbortSignal
    } = {}
  ): Promise<AskMeetingAnswer> {
    this.assertNotDisposed()
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    const segments = await this.store.listSegments(sessionId)
    return askAboutMeeting({
      ctx: this.ctx,
      session,
      segments,
      question,
      locale: options.locale,
      recentWindowMs: options.recentWindowMs,
      onDelta: options.onDelta,
      signal: options.signal,
      now: this.now,
    })
  }

  /** Extract structured checkable action items via AI and merge into the session. */
  async extractActionItems(
    sessionId: string,
    options: { locale?: "en" | "zh-CN"; mode?: "merge" | "replace" } = {}
  ): Promise<{ session: MeetingSession; added: MeetingActionItem[] }> {
    this.assertNotDisposed()
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    const segments = await this.store.listSegments(sessionId)
    const extracted = await extractStructuredActionItems({
      ctx: this.ctx,
      session,
      segments,
      locale: options.locale,
      now: this.now,
    })
    const updated = await this.store.setActionItems(sessionId, extracted, options.mode ?? "merge")
    return { session: updated, added: extracted }
  }

  async addActionItem(
    sessionId: string,
    input: { text: string; owner?: string; dueDate?: string; sourceSegmentId?: string }
  ): Promise<{ session: MeetingSession; item: MeetingActionItem }> {
    this.assertNotDisposed()
    return this.store.addActionItem(sessionId, input)
  }

  async toggleActionItem(sessionId: string, itemId: string): Promise<MeetingSession> {
    this.assertNotDisposed()
    return this.store.toggleActionItem(sessionId, itemId)
  }

  async deleteActionItem(sessionId: string, itemId: string): Promise<MeetingSession> {
    this.assertNotDisposed()
    return this.store.deleteActionItem(sessionId, itemId)
  }

  async renameSpeaker(
    sessionId: string,
    match: { speakerId?: string; currentDisplayName: string },
    newDisplayName: string
  ): Promise<{ session: MeetingSession; updatedCount: number }> {
    this.assertNotDisposed()
    const session = await this.store.getSession(sessionId)
    if (!session) {
      throw new MeetingError("invalid-target", `Meeting session "${sessionId}" not found.`)
    }
    const at = this.now()
    const op: MeetingOperation = {
      operationId: randomId("op"),
      sessionId,
      requestId: randomId("req"),
      kind: "rename-speaker",
      generation: session.generation,
      status: "succeeded",
      detail: `Renamed speaker "${match.currentDisplayName}" to "${newDisplayName.trim()}"`,
      createdAt: at,
      updatedAt: at,
    }
    return this.store.renameSpeaker(sessionId, match, newDisplayName, op)
  }

  async searchTranscripts(query: string, limit = 30): Promise<TranscriptSearchHit[]> {
    return this.store.searchTranscripts(query, limit)
  }

  /**
   * Immediately fence active pollers & in-flight summaries when a bound Feishu bot
   * connection is removed, disconnected, rotated to a new revision, or switches issuer.
   */
  async handleConnectionChanges(event: AuthConnectionChangeEvent): Promise<void> {
    if (this.disposed) return
    const removedRefs = new Set((event.removed ?? []).map((c) => c.ref))
    const changedByRef = new Map((event.changed ?? []).map((c) => [c.ref, c] as const))
    if (removedRefs.size === 0 && changedByRef.size === 0) return

    const sessions = await this.store.listSessions()
    const at = this.now()
    for (const session of sessions) {
      if (session.mode !== "participant-bot" || !session.ref.connectionRef) continue
      if (!isActiveOrUnresolvedAttendance(session.attendance)) continue

      const removed = removedRefs.has(session.ref.connectionRef as never)
      const changed = changedByRef.get(session.ref.connectionRef as never)
      const invalidated =
        removed ||
        (changed !== undefined &&
          (changed.status !== "connected" ||
            (session.ref.connectionRevision !== undefined &&
              changed.revision !== session.ref.connectionRevision) ||
            (session.ref.issuer !== undefined && changed.issuer !== session.ref.issuer)))

      if (!invalidated) continue

      this.stopPoller(session.id)
      this.abortSummary(session.id)

      if (session.attendance === "joined" || session.attendance === "waiting") {
        const isRevoked = removed || changed?.status !== "connected"
        await this.store
          .updateCaptureStatus(session.id, "degraded", {
            error: {
              code: isRevoked ? "needs-grant" : "revision-conflict",
              message: isRevoked
                ? "Bound Feishu bot connection was disconnected or removed; live capture stopped."
                : "Bound Feishu bot connection changed revision/issuer; live capture paused until re-authorized.",
              at,
            },
          })
          .catch(() => undefined)
      }
    }
  }

  /**
   * Idempotent teardown: stops all pollers, aborts summaries, and performs a bounded
   * best-effort remote leave for active joined/waiting bot sessions so unload does not
   * silently leave a ghost bot in an ongoing meeting.
   */
  async dispose(options: { leaveActive?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const sessionId of [...this.pollers.keys()]) {
      this.stopPoller(sessionId)
    }
    for (const sessionId of [...this.summaryControllers.keys()]) {
      this.abortSummary(sessionId)
    }

    if (options.leaveActive === false) return

    const timeoutMs = options.timeoutMs ?? 3_000
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const sessions = await this.store.listSessions()
      const active = sessions.filter(
        (s) =>
          s.mode === "participant-bot" &&
          (s.attendance === "joined" || s.attendance === "waiting") &&
          Boolean(s.ref.instanceId)
      )
      if (active.length === 0) return

      const stopAll = Promise.allSettled(
        active.map((s) => this.stopSession(s.id, "plugin-dispose"))
      )
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      })
      await Promise.race([stopAll, bounded])
    } catch {
      // Best-effort cleanup during plugin teardown.
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new MeetingError("host-unavailable", "Meeting runtime is shut down.")
    }
  }

  private async clearPinSecret(key: string): Promise<void> {
    try {
      await this.ctx.secrets.delete(key)
    } catch {
      // Best-effort cleanup of already-deleted or unavailable secret.
    }
  }

  private abortSummary(sessionId: string): void {
    const controller = this.summaryControllers.get(sessionId)
    if (controller) {
      controller.abort()
      this.summaryControllers.delete(sessionId)
    }
  }

  private startPoller(sessionId: string, generation: number): void {
    if (this.disposed) return
    this.stopPoller(sessionId)
    const handle: PollerHandle = {
      generation,
      controller: new AbortController(),
      consecutiveErrors: 0,
      running: false,
    }
    this.pollers.set(sessionId, handle)
    this.scheduleNextPoll(sessionId, handle, 0)
  }

  private stopPoller(sessionId: string): void {
    const existing = this.pollers.get(sessionId)
    if (!existing) return
    if (existing.timer !== undefined) this.clearTimer(existing.timer)
    existing.controller.abort()
    this.pollers.delete(sessionId)
  }

  private scheduleNextPoll(sessionId: string, handle: PollerHandle, delayMs: number): void {
    if (this.disposed || handle.controller.signal.aborted) return
    if (this.pollers.get(sessionId) !== handle) return

    handle.timer = this.setTimer(() => {
      void this.executePollerTick(sessionId, handle)
    }, delayMs)
  }

  private async executePollerTick(sessionId: string, handle: PollerHandle): Promise<void> {
    if (this.disposed || handle.controller.signal.aborted) return
    if (this.pollers.get(sessionId) !== handle || handle.running) return

    handle.running = true
    try {
      await this.pollSessionOnce(sessionId)
      handle.consecutiveErrors = 0
      handle.firstErrorAt = undefined

      const latest = await this.store.getSession(sessionId)
      if (
        !latest ||
        latest.generation !== handle.generation ||
        (latest.attendance !== "joined" && latest.attendance !== "waiting") ||
        (latest.attendance === "joined" && latest.capture === "stopped")
      ) {
        this.stopPoller(sessionId)
        return
      }
      const intervalMs = this.getConfig().pollIntervalSeconds * 1000
      this.scheduleNextPoll(sessionId, handle, intervalMs)
    } catch (error) {
      if (this.disposed || handle.controller.signal.aborted) return
      const at = this.now()
      const errInfo = toErrorInfo(error, at)

      // Fatal auth/grant/cursor errors stop catch-up immediately without retrying.
      if (
        error instanceof MeetingError &&
        (error.code === "needs-grant" ||
          error.code === "principal-mismatch" ||
          error.code === "revision-conflict" ||
          error.code === "cursor-expired" ||
          error.code === "tenant-not-enabled")
      ) {
        await this.store.updateCaptureStatus(sessionId, "degraded", {
          error: errInfo,
          appendGap:
            error.code === "cursor-expired"
              ? {
                  id: `gap-cursor-${at}`,
                  reason: "cursor-expired",
                  fromAt: at,
                  toAt: at,
                  detail: errInfo.message,
                }
              : undefined,
        })
        this.stopPoller(sessionId)
        return
      }

      handle.consecutiveErrors += 1
      handle.firstErrorAt ??= at

      if (at - handle.firstErrorAt >= DEGRADED_ERROR_WINDOW_MS) {
        await this.store.updateCaptureStatus(sessionId, "degraded", {
          error: errInfo,
          appendGap: {
            id: `gap-degraded-${at}`,
            reason: "poll-degraded",
            fromAt: handle.firstErrorAt,
            toAt: at,
            detail: `Continuous poll failures exceeded 5 minutes (${handle.consecutiveErrors} attempts).`,
          },
        })
        this.stopPoller(sessionId)
        return
      }

      const baseDelay =
        error instanceof MeetingError && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : BACKOFF_STEPS_MS[Math.min(handle.consecutiveErrors - 1, BACKOFF_STEPS_MS.length - 1)]!
      const jitter = Math.round(baseDelay * 0.2 * this.random())
      await this.store.updateCaptureStatus(sessionId, "catching-up", { error: errInfo })
      this.scheduleNextPoll(sessionId, handle, baseDelay + jitter)
    } finally {
      handle.running = false
    }
  }
}

export function hasBlockingMeetings(sessions: readonly MeetingSession[]): boolean {
  return sessions.some(
    (s) => s.mode === "participant-bot" && isActiveOrUnresolvedAttendance(s.attendance)
  )
}
