import { personChatCapability } from "@/lib/headless/person-chat"
import type { UIMessage } from "ai"
import type {
  ClaudeEvent,
  SDKMessage,
  SDKResultMessage,
  SendOptions,
  SidecarExitedEvent,
} from "@cognia/agent-config-types"
import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"

import { applySdkEvent } from "@/lib/chat/sdk-message-adapter"
import {
  answeredDeployment,
  answeredRunMetadata,
  type AnsweredDeployment,
} from "@/lib/chat/answered-deployment"
import {
  attachRunMetadataToLastAssistant,
  buildCompletedRunMetadata,
} from "@/lib/chat/message-run-metadata"
import { turnReplyOf, unansweredTurnUsageId, writesTurnReply } from "@/lib/chat/turn-reply"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { onClaudeMessage } from "@/lib/ai/agent/execution/sidecar-client"
import { endedWithSidecar } from "@/lib/ai/agent/execution/sidecar-exit"
import { listMessages, persistMessages } from "@/lib/db/messages"
import { resultUsageRow, type recordResultUsage } from "@/lib/db/session-usage"
import { getSession } from "@/lib/db/sessions"
import { listWorkSubmissions } from "@/lib/db/work-submissions"
import { attemptFailureOf, sessionEndError } from "@/lib/ai/routing/attempt-failure"
import { credentialOfSend } from "@/lib/ai/routing/provider-credential"
import { recordProviderOutcome } from "@/lib/claude/provider-telemetry"
import { isTurnOutcomeClaimed, isTurnUsageClaimed } from "@/lib/usage/claimed-turn-usage"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import { extractUsage } from "@/lib/usage/usage-info"
import { bookUsageRow, startUsageWriteOutbox } from "@/lib/usage/usage-write-outbox"
import { priceMemberUsageRow } from "@/lib/headless/person-agent/model-pricing"
import { bindPersonalMessageChanges } from "@/lib/execution/personal-marks"
import { toolCallExecutionRunId } from "@/lib/execution/acting-authority"
import { applyArmedBranchReply, disarmBranchReply } from "@/lib/chat/branch-arming"

import type { LastSendCacheEntry } from "@/stores/chat/chat-store"

import { settleChatTurnForSession } from "./chat-adapter"
import { unfinishedSessionEnd } from "./session-end"
import { settleWorkSubmission } from "./service"
import type { Unsubscribe } from "./outbox-runner"

interface WorkSubmissionTerminalEventDeps {
  subscribe?: (handler: (event: ClaudeEvent) => void) => Promise<Unsubscribe>
  settleSession?: typeof settleChatTurnForSession
  listDispatched?: () => ReturnType<typeof listWorkSubmissions>
  settleSubmission?: typeof settleWorkSubmission
  hasOpenSubmission?: (sessionId: string) => Promise<boolean>
  loadMessages?: typeof listMessages
  persistMessages?: typeof persistMessages
  applyEvent?: (
    messages: UIMessage[],
    event: SDKMessage
  ) => { messages: UIMessage[]; turnComplete?: boolean; result?: SDKResultMessage }
  /**
   * Book a turn's usage row; the chat view's own `recordResultUsage` call.
   * Defaults to booking through the usage outbox (ADR-0253 §10), which keeps
   * a row whose write failed until it is written.
   */
  recordUsage?: typeof recordResultUsage
  loadSession?: typeof getSession
  /** The send behind a turn. Defaults to the one the Host's dispatcher cached. */
  loadLastSend?: (sessionId: string, turnId: string) => Promise<LastSendCacheEntry | undefined>
  onReady?: () => void
  onError?: (error: unknown) => void
  retryMs?: number
}

let interactiveConsumers = 0

/**
 * Tell the global listener that the full chat event pipeline is mounted.
 *
 * That pipeline owns routing fallback decisions; the global listener must not
 * settle a failed provider attempt while the UI is about to retry it. Outside
 * chat routes (and in the headless host), the global listener owns settlement.
 */
export function registerInteractiveWorkSubmissionEvents(): Unsubscribe {
  interactiveConsumers += 1
  let active = true
  return () => {
    if (!active) return
    active = false
    interactiveConsumers = Math.max(0, interactiveConsumers - 1)
  }
}

/** The send the Host's dispatcher cached for this very turn (`host-state-service.ts`). */
async function lastSendOf(
  sessionId: string,
  turnId: string
): Promise<LastSendCacheEntry | undefined> {
  const { useChatStore } = await import("@/stores/chat")
  const last = useChatStore.getState().lastSendBySession[sessionId]
  return last?.options.turnId === turnId ? last : undefined
}

async function settleSidecarExit(
  event: SidecarExitedEvent,
  deps: WorkSubmissionTerminalEventDeps,
  mirrors: Map<string, UIMessage[]>,
  load: typeof listMessages,
  persist: (sessionId: string, messages: UIMessage[]) => Promise<void>
): Promise<void> {
  const rows = await (deps.listDispatched?.() ??
    listWorkSubmissions({ dispatchStates: ["dispatched"], limit: 1000 }))
  const settle = deps.settleSubmission ?? settleWorkSubmission
  await Promise.all(
    rows.map(async (row) => {
      if (row.sessionId && !endedWithSidecar(event, row.sessionId)) return
      const messages = row.sessionId
        ? (mirrors.get(row.sessionId) ?? (await load(row.sessionId)))
        : undefined
      return settle({
        submissionId: row.id,
        outcome: "failed",
        errorCode: "sidecar_exit",
        ...(row.sessionId && messages
          ? { writeTranscript: () => persist(row.sessionId!, messages) }
          : {}),
      })
    })
  )
}

/**
 * Settle dispatched work even when no chat page is mounted.
 *
 * The listener is process-global through the renderer/headless bootstrap. The
 * richer interactive event consumer temporarily takes precedence because it
 * alone can decide whether a provider error will be retried through fallback.
 */
export function startWorkSubmissionTerminalEvents(
  deps: WorkSubmissionTerminalEventDeps = {}
): Unsubscribe {
  let stopped = false
  let unlisten: Unsubscribe | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let ready = false
  const queues = new Map<string, Promise<void>>()
  const mirrors = new Map<string, UIMessage[]>()
  // The last `result` frame each session's turn reported, for a session end
  // that does not carry it itself.
  const results = new Map<string, SDKResultMessage>()
  // Sessions whose running turn wrote into its reply while this listener watched.
  const repliedTurns = new Set<string>()
  const activeSessions = new Set<string>()
  const subscribe = deps.subscribe ?? onClaudeMessage
  const settleSession = deps.settleSession ?? settleChatTurnForSession
  const load = deps.loadMessages ?? listMessages
  const persist = deps.persistMessages ?? persistMessages
  const project = deps.applyEvent ?? applySdkEvent
  const recordUsage = deps.recordUsage ?? bookResultUsage
  const loadSession = deps.loadSession ?? getSession
  const loadLastSend = deps.loadLastSend ?? lastSendOf
  const lastSendFor = async (sessionId: string, turnId: string | undefined) =>
    turnId ? loadLastSend(sessionId, turnId).catch(() => undefined) : undefined

  type TurnRoute = {
    session?: Awaited<ReturnType<typeof loadSession>>
    /** Absent for a turn this process did not dispatch. */
    last?: LastSendCacheEntry
    /** The pair the turn was sent to; the session's own when the send is not known. */
    sent: Pick<SendOptions, "provider" | "model" | "fallbackModel">
  }
  const routeOfTurn = async (sessionId: string, turnId: string | undefined): Promise<TurnRoute> => {
    const session = await loadSession(sessionId).catch(() => undefined)
    const last = await lastSendFor(sessionId, turnId)
    if (last) return { session, last, sent: last.options }
    // An external agent's name and model id are not a Cognia provider pair.
    return isExternalAgentProviderId(session?.providerOverride)
      ? { session, sent: {} }
      : { session, sent: { provider: session?.providerOverride, model: session?.model } }
  }
  /** How the turn's provider did, unless whoever ran the turn records it. */
  const recordOutcome = (
    sessionId: string,
    turnId: string | undefined,
    last: LastSendCacheEntry | undefined,
    outcome: Omit<
      Parameters<typeof recordProviderOutcome>[0],
      "providerId" | "sessionId" | "surface"
    > & { providerId?: string }
  ) => {
    const { providerId } = outcome
    if (!providerId || !last || isTurnOutcomeClaimed(sessionId, turnId)) return
    recordProviderOutcome({
      ...outcome,
      providerId,
      ...(last.options.provider === providerId
        ? { credential: credentialOfSend(last.options) }
        : {}),
      sessionId,
      traceId: last.options.traceId,
      parentSpanId: last.options.spanId,
      surface: "chat",
    })
  }
  const recordAnswer = (
    sessionId: string,
    turnId: string | undefined,
    route: TurnRoute,
    answered: AnsweredDeployment,
    result: SDKResultMessage
  ) => {
    // A failed frame is recorded by the session end that carries its error, a
    // Stop by nobody: the caller cut the request short.
    const outcome = classifyTurnResult(result)
    if (outcome.kind === "failed") return
    if (outcome.kind === "incomplete" && outcome.reason.startsWith("aborted")) return
    const usage = extractUsage(result, "accounting")
    recordOutcome(sessionId, turnId, route.last, {
      providerId: answered.providerId,
      modelId: answered.modelId,
      ok: true,
      latencyMs: usage?.durationMs ?? 0,
      ...(turnCostAuthority(route.last?.options) !== false
        ? { estimatedCostUsd: usage?.totalCostUsd }
        : {}),
      ...(usage
        ? {
            tokensUsed: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadInputTokens,
            cacheCreationTokens: usage.cacheCreationInputTokens,
          }
        : {}),
    })
  }
  /**
   * Book the turn's usage, as the chat view does for the turns it renders
   * (`hooks/chat/agent-chat-events.ts`). A turn this listener settles is one
   * no chat view is rendering: the Host runs it for a paired device or an org
   * member, so without this the turn's spend was recorded nowhere. Same row
   * key (the reply's message id) and fields, so a chat view that also books
   * the turn overwrites one row, and a turn a headless caller claimed is left
   * to that caller. A failed write never holds up the settlement.
   */
  const recordTurnUsage = async (
    sessionId: string,
    turnId: string | undefined,
    reply: UIMessage | undefined,
    { session, last }: TurnRoute,
    answered: AnsweredDeployment,
    result: SDKResultMessage
  ) => {
    if (isTurnUsageClaimed(sessionId, turnId)) return
    const messageId = reply?.id ?? unansweredTurnUsageId(result, turnId, last?.attemptIndex)
    if (!messageId) return
    const costAuthority = turnCostAuthority(last?.options)
    try {
      await recordUsage({
        sessionId,
        messageId,
        characterId: session?.characterId,
        model: answered.modelId,
        providerId: answered.providerId,
        ...(costAuthority !== undefined ? { costAuthority } : {}),
        ...(session?.projectId ? { projectId: session.projectId } : {}),
        ...(turnId ? { turnId } : {}),
        result,
      })
    } catch (error) {
      deps.onError?.(error)
    }
  }
  // The rows each mirror was loaded from. A row written after that is not the
  // mirror's to delete: the Host writes a message sent mid-turn when it
  // accepts it, while the running turn's mirror is already loaded, and the
  // turn's settlement replaces the transcript with that mirror.
  const bases = new Map<string, Set<string>>()
  const persistMirror = async (sessionId: string, messages: UIMessage[]) => {
    const base = bases.get(sessionId)
    if (!base) return persist(sessionId, messages)
    const held = new Set(messages.map((message) => message.id))
    const arrived = (await load(sessionId)).filter(
      (message) => !base.has(message.id) && !held.has(message.id)
    )
    return persist(sessionId, arrived.length > 0 ? [...messages, ...arrived] : messages)
  }
  const loadMirror = async (sessionId: string) => {
    const messages = await load(sessionId)
    bases.set(sessionId, new Set(messages.map((message) => message.id)))
    return messages
  }
  const hasOpenSubmission =
    deps.hasOpenSubmission ??
    (async (sessionId: string) => {
      const rows = await listWorkSubmissions({
        sessionId,
        dispatchStates: ["pending", "blocked", "claimed", "dispatched"],
        limit: 1,
      })
      return rows.length > 0
    })

  const enqueue = (sessionId: string, task: () => Promise<void>) => {
    const previous = queues.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    queues.set(sessionId, next)
    void next
      .catch((error) => deps.onError?.(error))
      .finally(() => {
        if (queues.get(sessionId) === next) queues.delete(sessionId)
      })
  }

  const handleEvent = (event: ClaudeEvent) => {
    if (stopped || interactiveConsumers > 0) return
    if (event.type === "event") {
      enqueue(event.sessionId, async () => {
        if (!activeSessions.has(event.sessionId)) {
          if (!(await hasOpenSubmission(event.sessionId))) return
          activeSessions.add(event.sessionId)
        }
        const current = mirrors.get(event.sessionId) ?? (await loadMirror(event.sessionId))
        const frame = event as ClaudeEvent & { turnId?: string; attemptId?: string }
        const projected = project(current, event.event)
        const { result } = projected
        if (writesTurnReply(event.event, current, projected.messages)) {
          repliedTurns.add(event.sessionId)
        }
        const reply = result
          ? turnReplyOf(projected.messages, {
              wrote: repliedTurns.delete(event.sessionId),
              finished: classifyTurnResult(result).kind === "completed",
            })
          : undefined
        // A turn that ended before it wrote anything leaves the transcript, and
        // so the previous turn's reply, as it was.
        let nextMessages = current
        if (!result || reply) {
          // A turn the HostState dispatcher sent as a branch (a paired device's
          // regenerate or edit) is stamped as the chat view stamps its own.
          nextMessages = applyArmedBranchReply(
            event.sessionId,
            frame.turnId,
            current,
            projected.messages,
            projected.turnComplete === true
          ).messages
          bindPersonalMessageChanges(
            current,
            nextMessages,
            toolCallExecutionRunId(event.sessionId, frame.turnId, frame.attemptId)
          )
        }
        if (!result) {
          mirrors.set(event.sessionId, nextMessages)
          return
        }
        results.set(event.sessionId, result)
        const route = await routeOfTurn(event.sessionId, frame.turnId)
        const answered = answeredDeployment(route.sent, result)
        if (reply) {
          nextMessages = attachRunMetadataToLastAssistant(
            nextMessages,
            buildCompletedRunMetadata({
              ...answeredRunMetadata(route.sent, answered, {
                requestedProviderId: route.last?.requestedProviderId,
                requestedModelId: route.last?.requestedModelId,
                attempts: route.last?.attemptIndex ?? 0,
                reason: route.last?.fallbackReason,
              }),
              completedAt: Date.now(),
              reportedDurationMs: (result as { duration_ms?: number }).duration_ms,
              finishReason: result.subtype,
            })
          )
        }
        mirrors.set(event.sessionId, nextMessages)
        recordAnswer(event.sessionId, frame.turnId, route, answered, result)
        await recordTurnUsage(event.sessionId, frame.turnId, reply, route, answered, result)
      })
    } else if (event.type === "session_ended") {
      enqueue(event.sessionId, async () => {
        const personChat =
          personChatCapability().chat === "tool-less"
            ? await import("@/lib/ai/agent/execution/person-chat-turn")
            : null
        // The turn is over; its branch stamp, spent or not, goes with it.
        disarmBranchReply(event.sessionId)
        repliedTurns.delete(event.sessionId)
        const terminal = personChat ? await personChat.personChatTerminalEvent(event) : event
        if (!terminal) return
        if (terminal.error) {
          const failure = attemptFailureOf(sessionEndError(terminal))
          if (failure.kind === "provider") {
            const { turnId } = terminal as { turnId?: string }
            const last = await lastSendFor(event.sessionId, turnId)
            recordOutcome(event.sessionId, turnId, last, {
              providerId: last?.options.provider,
              modelId: last?.options.model,
              ok: false,
              errorMessage: failure.message,
              errorClass: failure.errorClass,
              httpStatus: failure.httpStatus,
              retryAfterMs: failure.retryAfterMs,
            })
          }
        }
        try {
          const messages = mirrors.get(event.sessionId)
          // A clean end that did not finish — a step, money or schema-retry
          // ceiling, a cut or refused reply, a Stop — is not completed work,
          // whether its frame rode on the end or arrived as the turn's event.
          const unfinished = unfinishedSessionEnd({
            error: terminal.error,
            interrupted: (terminal as { interrupted?: unknown }).interrupted,
            result: terminal.result ?? results.get(event.sessionId),
          })
          await settleSession(event.sessionId, {
            outcome: terminal.error ? "failed" : (unfinished?.outcome ?? "completed"),
            ...(terminal.error
              ? { errorCode: terminal.code ?? "turn_error" }
              : unfinished
                ? { errorCode: unfinished.reason }
                : {}),
            ...(terminal.resetAt !== undefined ? { resetAt: terminal.resetAt } : {}),
            ...(messages
              ? { writeTranscript: () => persistMirror(event.sessionId, messages) }
              : {}),
          })
          mirrors.delete(event.sessionId)
          bases.delete(event.sessionId)
          results.delete(event.sessionId)
          activeSessions.delete(event.sessionId)
        } finally {
          // Only now is the reply in the history the next queued turn reads.
          personChat?.endPersonChatTurn(event.sessionId)
        }
      })
    } else if (event.type === "sidecar_exited") {
      void Promise.all([...queues.values()].map((queue) => queue.catch(() => undefined)))
        .then(() => {
          results.clear()
          repliedTurns.clear()
          return settleSidecarExit(event, deps, mirrors, load, persistMirror)
        })
        .catch((error) => deps.onError?.(error))
        .finally(() => {
          // No turn the runtime held will report its end now.
          if (personChatCapability().chat !== "tool-less") return
          void import("@/lib/ai/agent/execution/person-chat-turn")
            .then((personChat) => personChat.endAllPersonChatTurns(event.waitingSessionIds))
            .catch((error) => deps.onError?.(error))
        })
    }
  }

  const connect = () => {
    void subscribe(handleEvent)
      .then((stop) => {
        if (stopped) stop()
        else {
          unlisten = stop
          if (!ready) {
            ready = true
            deps.onReady?.()
          }
        }
      })
      .catch((error) => {
        deps.onError?.(error)
        if (!stopped) retryTimer = setTimeout(connect, deps.retryMs ?? 1_000)
      })
  }
  connect()
  // Rows a previous run of this host could not write are retried now.
  const stopUsageOutbox = deps.recordUsage ? () => {} : startUsageWriteOutbox()

  return () => {
    stopped = true
    if (retryTimer) clearTimeout(retryTimer)
    unlisten?.()
    stopUsageOutbox()
  }
}

/**
 * {@link recordResultUsage} through the usage outbox: a failed write is kept,
 * not lost. In a member's partition the turn ran on the organization's model,
 * so a cost the runtime did not report is priced at the deployment's rate,
 * else the catalog's, else left unpriced (ADR-0253 §10).
 */
async function bookResultUsage(
  args: Parameters<typeof recordResultUsage>[0]
): ReturnType<typeof recordResultUsage> {
  const built = resultUsageRow(args)
  if (!built) return null
  const capability = personChatCapability()
  const row =
    capability.chat !== "none" || capability.execution !== "none"
      ? priceMemberUsageRow(built)
      : built
  await bookUsageRow(row)
  return row
}
