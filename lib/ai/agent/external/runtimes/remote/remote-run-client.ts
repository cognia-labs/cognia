/**
 * The client half of a host-driven external agent run.
 *
 * The turn does not come back through the RPC that started it. It arrives as
 * frames on `external-agent://session-event`, which rides the companion event
 * bus — so reconnects, replay and ordering are the bus's problem, already
 * solved, and this module only has to do the part the bus cannot: decide which
 * frames belong to THIS run and which of them it has already applied.
 *
 * Dedup is by the frame's per-run `seq` rather than by the bus cursor. The bus
 * cursor is global across every topic a client subscribes to, so after a replay
 * a client cannot tell from it whether a given external-agent frame is new.
 * The per-run sequence can answer that, and it also makes a *gap* visible —
 * which matters, because silently rendering a turn with a hole in it looks
 * exactly like a turn that went quiet.
 *
 * Frames are applied strictly in `seq` order. One that arrives early (a replay
 * after a reconnect can land behind newer frames) waits until the frames before
 * it arrive; only when they have not come within
 * {@link REMOTE_RUN_GAP_GRACE_MS} is the hole declared. Applying the later
 * frame first and dropping the late one as a replay was how a turn rendered
 * `1, 3, 4` and settled as a success (audit F1).
 */

import type { UIMessage } from "ai"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  captureTaskWorkspaceOrigin,
  sameTaskWorkspaceOrigin,
  openTaskWorkspaceOrigin,
  taskWorkspaceHostTransport,
} from "@/lib/task-workspace/origin"
import {
  attachRunMetadataToLastAssistant,
  attachUsageToLastAssistant,
  buildCompletedRunMetadata,
  runMetadataOf,
} from "@/lib/chat/message-run-metadata"
import { supportsHostFeatureOperation } from "@/lib/platform/host-feature-manifest"
import type { Transport } from "@/lib/tauri/transport-types"
import type { TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import type { ExternalAgentManager } from "../../manager"
import type { RemoteSessionTarget, RemoteSessionOperation } from "./remote-run-service"
import type {
  AcpElicitationResponse,
  ExternalAgentCogniaModelBinding,
  ExternalAgentEvent,
  ExternalAgentImageContent,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { ApprovalDecision } from "@cognia/agent-config-types"
import type { ExternalAgentConfigStamp } from "@/types/agent/external-agent-config-store"
import type { ExecutionOrigin } from "@/types/execution/origin"

import type { RunAdmissionRefusal } from "../../policy/run-admission"
import {
  EXTERNAL_RUN_EVENT_TOPIC,
  REMOTE_RUN_MAX_ATTACHMENTS,
  remoteRunAttachmentScope,
  type RemoteAttachmentsWithheldFrame,
  type RemoteExternalPendingDecisionSnapshot,
  type RemoteExternalRunInspection,
  type RemoteRunAttachment,
  type RemoteRunCancelOutcome,
  type RemoteRunFrame,
} from "./remote-run-service"
import {
  HOST_CONFIGS_FEATURE,
  HOST_CONFIG_COMMANDS,
  HostConfigsUnsupportedError,
  type HostConfigTarget,
  type HostConfigCommand,
  HOST_CONFIG_CAPABILITIES,
  HostDecisionAnswersUpdateRequiredError,
  HostNativeSubagentUpdateRequiredError,
  HostConfigTargetError,
  HostSessionResetUpdateRequiredError,
  hostConfigsAvailability,
  hostSupportsDecisionAnswers,
  hostSupportsOriginTurns,
  hostSupportsRunHeartbeat,
  hostSupportsSessionResetTurns,
  callApprovedHostConfigCommand,
  callHostConfigCommand,
  callHostConfigCommandAtOrigin,
} from "./remote-host-configs"
import { registerPairedExternalRunStop } from "./paired-run-stops"
import {
  hostKeepsRunRecords,
  toRunRecordMessage,
  type RunRecord,
  type RunRecordMessage,
} from "./run-record"

export { EXTERNAL_RUN_EVENT_TOPIC }
export type {
  RemoteAttachmentsWithheldFrame,
  RemoteExternalPendingDecisionSnapshot,
  RemoteExternalRunInspection,
  RemoteRunAttachment,
  RemoteRunCancelOutcome,
  RemoteRunFrame,
}

// Subscription ownership bounds the lifetime of these pins. In particular,
// capture callers that only retain a run/decision id still use the dispatch
// origin; a missing pin is an error, never permission to consult active routing.
type RunAuthority = Awaited<ReturnType<typeof openTaskWorkspaceOrigin>>
interface RunOriginPin {
  origin: TaskWorkspaceOrigin
  refs: number
  decisions: Set<string>
  target: Promise<RunAuthority & HostConfigTarget>
  ready: Promise<void>
  sessionResetSupported: boolean
  /** The Host heartbeats its runs (`external_agent_run_heartbeat`). */
  heartbeatSupported: boolean
  /** The Host accepts structured `answers` on `external_agent_resolve_decision`. */
  decisionAnswersSupported: boolean
  /** Told when the Host accepts the turn, which starts liveness checking. */
  started: Set<() => void>
  stops: Set<() => void>
}
const runOrigins = new Map<string, RunOriginPin>()
/**
 * Where each open question is answered. A question of a watched run is answered
 * over that run's connection; one restored from a snapshot has no `target` and
 * holds no connection, because nothing would say when to let go of it.
 */
const decisionOrigins = new Map<
  string,
  Pick<RunOriginPin, "origin" | "decisionAnswersSupported"> & Partial<Pick<RunOriginPin, "target">>
>()

export function remoteExternalRunOrigin(runId: string): TaskWorkspaceOrigin {
  const origin = runOrigins.get(runId)?.origin
  if (!origin) throw new HostConfigTargetError("host-changed")
  return { ...origin }
}

export function remoteExternalDecisionOrigin(decisionId: string): TaskWorkspaceOrigin {
  const origin = decisionOrigins.get(decisionId)?.origin
  if (!origin) throw new HostConfigTargetError("host-changed")
  return { ...origin }
}

/** Whether the pinned Host for `runId` accepts structured `answers` decisions. */
export function remoteRunSupportsDecisionAnswers(runId: string): boolean {
  const pin = runOrigins.get(runId)
  return pin ? pin.decisionAnswersSupported : hostSupportsDecisionAnswers()
}

/**
 * How long frames that arrived early wait for the ones before them before the
 * hole is declared. Covers a lane that is reconnecting and replays behind a
 * lane that kept delivering; while the channel itself is down the wait does
 * not run out.
 */
export const REMOTE_RUN_GAP_GRACE_MS = 10_000

/**
 * Silence after which a Host that heartbeats is treated as out of reach:
 * three missed heartbeats. From there the usual control-loss deadline
 * applies, and the turn ends as "control lost", never as a success.
 */
export const REMOTE_RUN_SILENCE_MS = 30_000

/** Early frames held for one hole at most; past this the hole is declared at once. */
const MAX_HELD_FRAMES = 512

export function __resetRemoteRunOriginsForTests(): void {
  for (const pin of runOrigins.values()) for (const stop of pin.stops) stop()
  runOrigins.clear()
  decisionOrigins.clear()
  __resetPendingRemoteRunsForTests()
}

// ---------------------------------------------------------------------------
// Durable pending-run tracking & cold-start / reopen recovery
// ---------------------------------------------------------------------------

const PENDING_REMOTE_RUNS_KEY = "cognia.remoteExternalRuns.v1"

export interface PersistedRemoteExternalRun {
  runId: string
  chatSessionId: string
  agentId: string
  stamp: ExternalAgentConfigStamp
  origin: TaskWorkspaceOrigin
  externalSessionId?: string
  startedAt: number
  userMessageId?: string
  assistantMessageId?: string
  outcomeUnknown?: boolean
}

const memoryPendingRuns = new Map<string, PersistedRemoteExternalRun>()

function readPendingRunStorage(): Record<string, PersistedRemoteExternalRun> {
  if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    try {
      const raw = window.localStorage.getItem(PENDING_REMOTE_RUNS_KEY)
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, PersistedRemoteExternalRun>
      }
    } catch {
      // Fall through to in-memory copy when storage is unavailable or corrupted.
    }
  }
  return Object.fromEntries(memoryPendingRuns.entries())
}

function writePendingRunStorage(records: Record<string, PersistedRemoteExternalRun>): void {
  memoryPendingRuns.clear()
  for (const [key, value] of Object.entries(records)) memoryPendingRuns.set(key, value)
  if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    try {
      if (Object.keys(records).length === 0) {
        window.localStorage.removeItem(PENDING_REMOTE_RUNS_KEY)
      } else {
        window.localStorage.setItem(PENDING_REMOTE_RUNS_KEY, JSON.stringify(records))
      }
    } catch {
      // Best effort: quota/private-mode errors must never break execution.
    }
  }
}

export function recordPendingRemoteRun(entry: PersistedRemoteExternalRun): void {
  const records = readPendingRunStorage()
  records[entry.chatSessionId] = {
    ...entry,
    stamp: { ...entry.stamp },
    origin: { ...entry.origin },
  }
  writePendingRunStorage(records)
}

export function markPendingRemoteRunUnknown(chatSessionId: string, runId: string): void {
  const records = readPendingRunStorage()
  const current = records[chatSessionId]
  if (!current || current.runId !== runId) return
  records[chatSessionId] = { ...current, outcomeUnknown: true }
  writePendingRunStorage(records)
}

export function clearPendingRemoteRun(chatSessionId: string, runId?: string): void {
  const records = readPendingRunStorage()
  const current = records[chatSessionId]
  if (!current) return
  if (runId && current.runId !== runId) return
  delete records[chatSessionId]
  writePendingRunStorage(records)
}

export function getPendingRemoteRun(chatSessionId: string): PersistedRemoteExternalRun | null {
  return readPendingRunStorage()[chatSessionId] ?? null
}

export function listPendingRemoteRuns(): PersistedRemoteExternalRun[] {
  return Object.values(readPendingRunStorage())
}

export function __resetPendingRemoteRunsForTests(): void {
  writePendingRunStorage({})
  stashedDecisionLinks.clear()
}

export interface StashedExternalDecisionLink {
  decisionId?: string
  runId?: string
}

const stashedDecisionLinks = new Map<string, StashedExternalDecisionLink>()
const decisionLinkListeners = new Set<(sessionId: string) => void>()

/**
 * Hand off `?decision=` / `?run=` params consumed by `SessionLinkConsumer` to
 * the target session's `ChatSessionGates` without racing `history.replaceState`
 * against Next's router or mis-consuming another session's params.
 */
export function stashPendingExternalDecisionLink(
  sessionId: string,
  link: StashedExternalDecisionLink
): void {
  if (!link.decisionId && !link.runId) return
  stashedDecisionLinks.set(sessionId, { ...link })
  for (const listener of decisionLinkListeners) listener(sessionId)
}

export function takePendingExternalDecisionLink(
  sessionId: string
): StashedExternalDecisionLink | null {
  const link = stashedDecisionLinks.get(sessionId) ?? null
  if (link) stashedDecisionLinks.delete(sessionId)
  return link
}

export function onPendingExternalDecisionLink(listener: (sessionId: string) => void): () => void {
  decisionLinkListeners.add(listener)
  return () => {
    decisionLinkListeners.delete(listener)
  }
}

/** The run plane's own Host, reached without a management channel. */
function localRunAuthority(origin: TaskWorkspaceOrigin): RunAuthority {
  return { origin, transport: taskWorkspaceHostTransport(), assertCurrent() {}, close() {} }
}

/** One connection to the Host that asked a question restored from a snapshot. */
async function openDecisionTarget(origin: TaskWorkspaceOrigin): Promise<HostConfigTarget> {
  if (origin.kind === "local") return localRunAuthority(origin)
  const authority = await openTaskWorkspaceOrigin(origin, { retainedRun: true })
  return {
    ...authority,
    assertSupports(operation) {
      const manifest = authority.host?.featureManifest
      if (manifest && !supportsHostFeatureOperation(manifest, HOST_CONFIGS_FEATURE, operation)) {
        throw new HostConfigsUnsupportedError("unsupported", operation)
      }
    },
  }
}

/**
 * Query the owning Host for authoritative status of active/recent runs and
 * still-open pending decisions.
 */
export async function queryRemoteExternalRunStatus(input: {
  chatSessionId: string
  stamp: ExternalAgentConfigStamp
  runId?: string
  externalSessionId?: string
  origin?: TaskWorkspaceOrigin
}): Promise<RemoteExternalRunInspection> {
  const tracked = getPendingRemoteRun(input.chatSessionId)
  const origin =
    input.origin ??
    (tracked && tracked.runId === input.runId ? tracked.origin : captureTaskWorkspaceOrigin())
  const currentOrigin = captureTaskWorkspaceOrigin()
  if (
    origin.kind !== "local" &&
    (currentOrigin.kind === "local" || sameTaskWorkspaceOrigin(origin, currentOrigin))
  ) {
    const statusAvailability = hostConfigsAvailability(HOST_CONFIG_CAPABILITIES.runStatusQuery)
    if (!statusAvailability.ok && statusAvailability.reason === "unsupported") {
      throw new HostConfigsUnsupportedError("unsupported", HOST_CONFIG_CAPABILITIES.runStatusQuery)
    }
  }
  const requestId = `run_status_${crypto.randomUUID()}`
  const result = await callHostConfigCommandAtOrigin<{ value: RemoteExternalRunInspection }>(
    origin,
    HOST_CONFIG_COMMANDS.sessionQuery,
    {
      requestId,
      chatSessionId: input.chatSessionId,
      externalSessionId:
        input.externalSessionId ||
        (tracked?.runId === input.runId ? tracked?.externalSessionId : undefined) ||
        input.runId ||
        input.chatSessionId,
      stamp: { ...input.stamp },
      action: {
        operation: "runStatus",
        ...(input.runId ? { runId: input.runId } : {}),
      },
    }
  )
  const inspection = result?.value ?? { activeRuns: [], pendingDecisions: [] }
  for (const { decisionId } of inspection.pendingDecisions ?? []) {
    if (decisionOrigins.has(decisionId)) continue
    decisionOrigins.set(decisionId, {
      origin: { ...origin },
      decisionAnswersSupported: origin.kind === "local" || hostSupportsDecisionAnswers(),
    })
  }
  return inspection
}

/**
 * Wait until the chat store slice finishes initial Dexie hydration
 * (`messagesLoading === false`) so recovery writes never supersede
 * `useSessions`'s `liveMessagesChanged()` check and drop historical messages.
 */
async function waitForSessionHydrated(
  chatSessionId: string,
  isCancelled: () => boolean
): Promise<boolean> {
  const { useChatStore } = await import("@/stores/chat")
  if (isCancelled()) return false
  const current = useChatStore.getState().sessions[chatSessionId]
  if (!current?.messagesLoading) return true
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub()
      resolve(ok)
    }
    const unsub = useChatStore.subscribe((state) => {
      if (isCancelled()) {
        finish(false)
        return
      }
      if (!state.sessions[chatSessionId]?.messagesLoading) finish(true)
    })
    // Safety cap so a slice that never completes loading cannot wedge recovery.
    const timer = setTimeout(() => finish(false), 10_000)
    ;(timer as { unref?: () => void }).unref?.()
    if (isCancelled()) finish(false)
    else if (!useChatStore.getState().sessions[chatSessionId]?.messagesLoading) finish(true)
  })
}

/**
 * Ensure an `async_questions` card carrying `data.requestId` exists in the
 * session's messages after cold start so the user can actually answer it.
 */
async function ensureRecoveredAsyncQuestionsCard(
  chatSessionId: string,
  event: Extract<ExternalAgentEvent, { type: "async_questions" }>,
  questionRequestId: string,
  isCurrent?: () => boolean
): Promise<void> {
  const hydrated = await waitForSessionHydrated(chatSessionId, () => isCurrent?.() === false)
  if (!hydrated) return
  const [{ useChatStore }, { applyExternalAgentEventToParts }] = await Promise.all([
    import("@/stores/chat"),
    import("../../session/event-to-parts"),
  ])
  if (isCurrent?.() === false) return
  const slice = useChatStore.getState().sessions[chatSessionId]
  const messages = slice?.messages ?? []
  const itemKey = event.messageId ?? event.requestId
  let patchedExisting = false
  const updated = messages.map((msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.parts)) return msg
    let touched = false
    const parts = msg.parts.map((part) => {
      if ((part as { type?: string }).type !== "data-async-questions") return part
      const data = (
        part as { data?: { itemId?: string; responseRequestId?: string; requestId?: string } }
      ).data
      if (
        data &&
        ((itemKey && data.itemId === itemKey) ||
          (event.requestId && data.responseRequestId === event.requestId))
      ) {
        touched = true
        patchedExisting = true
        return {
          ...part,
          data: { ...data, requestId: questionRequestId, sessionId: chatSessionId },
        } as (typeof msg.parts)[number]
      }
      return part
    })
    return touched ? { ...msg, parts } : msg
  })
  if (patchedExisting) {
    useChatStore.getState().replaceSessionMessages(chatSessionId, updated)
    return
  }
  const parts = applyExternalAgentEventToParts([], event, {
    inlineQuestions: true,
    sessionId: chatSessionId,
    questionRequestId,
  })
  if (parts.length === 0) return
  const recoveredMsg = {
    id: `assistant-recovered-${event.requestId ?? Date.now()}`,
    role: "assistant" as const,
    parts,
    metadata: { run: { providerId: "external" } },
  }
  useChatStore
    .getState()
    .replaceSessionMessages(chatSessionId, [...messages, recoveredMsg as (typeof messages)[number]])
}

/**
 * Re-register pending decisions returned by `queryRemoteExternalRunStatus` into
 * the chat decision stores so a reopened or cold-started mobile shell displays
 * live approvals, Codex/MCP forms, elicitations, and async questions.
 */
export async function rehydrateRemotePendingDecisions(input: {
  chatSessionId: string
  agentId: string
  inspection: RemoteExternalRunInspection
  isCurrent?: () => boolean
  hostAnswersUnsupported?: boolean
}): Promise<number> {
  const pendingList = input.inspection.pendingDecisions ?? []
  const checkedRun = input.inspection.run?.runId
  if (!checkedRun && pendingList.length === 0) return 0
  const [
    {
      hasStructuredUserInput,
      registerExternalApproval,
      registerExternalElicitation,
      registerExternalQuestionTarget,
      registerExternalUserInputPermission,
      releaseExternalApprovals,
    },
    { useChatStore },
    { useExternalElicitationStore },
  ] = await Promise.all([
    import("../../session/chat-decision-bridge"),
    import("@/stores/chat"),
    import("@/stores/agent/external-elicitation-store"),
  ])

  if (input.isCurrent?.() === false) return 0
  // Only a snapshot for this run can retire its cards. A session can also
  // contain local decisions or prompts from a different run.
  if (
    checkedRun &&
    (input.inspection.run?.state !== "unknown" ||
      input.inspection.run.error === "external_agent_run_interrupted")
  ) {
    const live = new Set(pendingList.map((item) => item.decisionId))
    const stale = (id: string) => id.startsWith(checkedRun + ":") && !live.has(id)
    const chat = useChatStore.getState()
    const removed = new Set(releaseExternalApprovals(input.chatSessionId, stale))
    for (const id of removed) chat.clearApproval(id, input.chatSessionId)
    const forms = useExternalElicitationStore.getState()
    for (const form of forms.bySession[input.chatSessionId] ?? []) {
      if (form.remoteDecisionId && stale(form.remoteDecisionId))
        forms.remove(input.chatSessionId, form.request.id)
    }
    for (const id of decisionOrigins.keys()) if (stale(id)) decisionOrigins.delete(id)
    const rows = chat.sessions[input.chatSessionId]?.messages
    const owner = getPendingRemoteRun(input.chatSessionId)
    const assistantId = owner?.runId === checkedRun ? owner.assistantMessageId : undefined
    if (rows && (removed.size || assistantId)) {
      const next = rows.map((row) => {
        if (row.role !== "assistant") return row
        const parts = row.parts.map((part) => {
          if (part.type !== "data-async-questions") return part
          const data = part.data as {
            requestId?: string
            responseRequestId?: string
            closed?: boolean
          }
          if (data.closed) return part
          const retired = data.requestId && removed.has(data.requestId)
          const missing =
            row.id === assistantId &&
            data.responseRequestId &&
            !pendingList.some((item) => item.responseRequestId === data.responseRequestId)
          return retired || missing ? { ...part, data: { ...data, closed: true } } : part
        })
        return parts.some((part, i) => part !== row.parts[i]) ? { ...row, parts } : row
      })
      if (next.some((row, i) => rows[i] !== row))
        chat.replaceSessionMessages(input.chatSessionId, next)
    }
  }

  let restored = 0
  for (const item of pendingList) {
    const event = item.event
    if (input.isCurrent?.() === false) break
    if (!event) continue
    if (event.type === "permission_request") {
      if (hasStructuredUserInput(event.request)) {
        const pending = registerExternalUserInputPermission({
          agentId: item.agentId || input.agentId,
          chatSessionId: input.chatSessionId,
          event,
          remoteDecisionId: item.decisionId,
          ...(input.hostAnswersUnsupported ? { hostAnswersUnsupported: true } : {}),
        })
        if (pending) {
          useExternalElicitationStore.getState().push(pending)
          restored += 1
        }
      } else {
        const approval = registerExternalApproval({
          agentId: item.agentId || input.agentId,
          chatSessionId: input.chatSessionId,
          event,
          remoteDecisionId: item.decisionId,
        })
        if (approval) {
          useChatStore.getState().pushApproval(approval)
          restored += 1
        }
      }
    } else if (event.type === "elicitation_request") {
      const pending = registerExternalElicitation({
        agentId: item.agentId || input.agentId,
        chatSessionId: input.chatSessionId,
        event,
        remoteDecisionId: item.decisionId,
      })
      if (pending) {
        useExternalElicitationStore.getState().push(pending)
        restored += 1
      }
    } else if (event.type === "async_questions" && event.requestId) {
      if (input.hostAnswersUnsupported) continue
      const registered = registerExternalQuestionTarget({
        agentId: item.agentId || input.agentId,
        chatSessionId: input.chatSessionId,
        event,
        remoteDecisionId: item.decisionId,
      })
      if (registered) {
        await ensureRecoveredAsyncQuestionsCard(
          input.chatSessionId,
          event,
          registered,
          input.isCurrent
        ).catch(() => undefined)
        restored += 1
      }
    }
  }
  return restored
}

export interface RecoverRemoteExternalRunResult {
  status: "none" | "running" | "completed" | "failed" | "cancelled" | "interrupted"
  restoredDecisions: number
  inspection?: RemoteExternalRunInspection
  pendingRun?: PersistedRemoteExternalRun
  /** Unsubscribe handle when a still-running Host turn was re-attached. */
  stop?: () => void
}

/**
 * Re-subscribe to a still-running Host run after mobile cold start so live
 * assistant deltas, subsequent approvals/forms, and terminal settlement reach
 * the active chat surface.
 *
 * All mutations serialize through one promise chain, check explicit `disposed`
 * and `terminated` fences, advance `initialSeq` to avoid the 10s mid-run gap
 * stall, and persist only changed rows via `commitMessageDelta` (never
 * `replaceSessionTranscript`, which would wipe unloaded history).
 */
function attachRecoveredRunningStream(input: {
  runId: string
  chatSessionId: string
  agentId: string
  origin: TaskWorkspaceOrigin
  initialSeq?: number
  initialText?: string
  stamp: ExternalAgentConfigStamp
  assistantMessageId?: string
  userMessageId?: string
  isActive: () => boolean
}): (() => void) | undefined {
  const { runId, chatSessionId, agentId, origin, initialSeq } = input
  // If an in-process turn (or an earlier recovery subscription) already holds
  // a live subscription for this run, return `undefined` so the caller keeps
  // its existing handle untouched instead of leaking or tearing it down.
  if (runOrigins.has(runId)) return undefined

  let disposed = false
  let terminated = false
  let stopRequested = false
  const recoveredAssistantId = input.assistantMessageId ?? `assistant-recovered-${runId}`
  const isStale = () => disposed || terminated || !input.isActive()
  let chain: Promise<void> = Promise.resolve()

  const enqueue = (task: () => Promise<void>) => {
    chain = chain.then(task).catch(() => {
      if (!disposed) markPendingRemoteRunUnknown(chatSessionId, runId)
    })
  }

  const publish = async (update: (parts: UIMessage["parts"]) => UIMessage["parts"]) => {
    if (!(await waitForSessionHydrated(chatSessionId, isStale))) return
    const [{ useChatStore }, { turnAdmissionMetaOf }] = await Promise.all([
      import("@/stores/chat"),
      import("@/lib/chat/turn-admission"),
    ])
    if (isStale()) return
    const store = useChatStore.getState()
    const current = store.sessions[chatSessionId]?.messages ?? []
    const prior = current.find((m) => m.id === recoveredAssistantId && m.role === "assistant")
    const lastUser = current.findLast((m) => m.role === "user")
    const meta = turnAdmissionMetaOf(lastUser?.metadata)
    const ownsQuestion = input.userMessageId
      ? lastUser?.id === input.userMessageId
      : meta?.state === "outcome_unknown" && meta.runId === runId
    if (!prior && !ownsQuestion) return
    const previous = prior?.parts ?? []
    const parts = update(previous)
    if (parts === previous) return
    const assistant = {
      ...prior,
      id: recoveredAssistantId,
      role: "assistant" as const,
      parts,
      // Whoever saves this list later must not take the reply for the built-in
      // engine's: a background wake reads the engine off the last reply.
      metadata: {
        ...(prior?.metadata as Record<string, unknown> | undefined),
        run: { ...(prior && runMetadataOf(prior)), providerId: "external" },
      },
    }
    const next = prior ? current.map((m) => (m === prior ? assistant : m)) : [...current, assistant]
    store.replaceSessionMessages(chatSessionId, next)
    if (!stopRequested) store.setSessionStatus(chatSessionId, "streaming")
  }
  const prefix = input.initialText
  if (prefix) enqueue(() => publish((parts) => withRecoveredText(parts, prefix)))

  const unsubscribe = subscribeRemoteExternalRun(
    runId,
    {
      awaitsHeartbeat: true,
      alreadyStarted: true,
      ...(typeof initialSeq === "number" && initialSeq > 0 ? { initialSeq } : {}),
      onControlLost: () => {
        markPendingRemoteRunUnknown(chatSessionId, runId)
        enqueue(async () => {
          if (isStale()) return
          const { useChatStore } = await import("@/stores/chat")
          if (isStale()) return
          useChatStore.getState().setSessionStatus(chatSessionId, "idle")
        })
      },
      onEvent: (event) => {
        enqueue(async () => {
          if (isStale()) return
          const [
            {
              forgetSettledExternalApprovals,
              hasStructuredUserInput,
              registerExternalApproval,
              registerExternalElicitation,
              registerExternalQuestionTarget,
              registerExternalUserInputPermission,
            },
            { applyExternalAgentEventToParts },
            { useChatStore },
            { useExternalElicitationStore },
          ] = await Promise.all([
            import("../../session/chat-decision-bridge"),
            import("../../session/event-to-parts"),
            import("@/stores/chat"),
            import("@/stores/agent/external-elicitation-store"),
          ])
          if (isStale()) return

          if (event.type === "permission_request") {
            const responseRequestId = event.request?.requestId || event.request?.id
            if (!responseRequestId) return
            const remoteDecisionId = `${runId}:${responseRequestId}`
            if (hasStructuredUserInput(event.request)) {
              const pending = registerExternalUserInputPermission({
                agentId,
                chatSessionId,
                event,
                remoteDecisionId,
                ...(!remoteRunSupportsDecisionAnswers(runId)
                  ? { hostAnswersUnsupported: true }
                  : {}),
              })
              if (pending) useExternalElicitationStore.getState().push(pending)
            } else {
              const approval = registerExternalApproval({
                agentId,
                chatSessionId,
                event,
                remoteDecisionId,
              })
              if (approval) useChatStore.getState().pushApproval(approval)
            }
            return
          }
          if (event.type === "elicitation_request") {
            const pending = registerExternalElicitation({
              agentId,
              chatSessionId,
              event,
              ...(event.request?.id ? { remoteDecisionId: `${runId}:${event.request.id}` } : {}),
            })
            if (pending) useExternalElicitationStore.getState().push(pending)
            return
          }
          if (event.type === "elicitation_complete") {
            useExternalElicitationStore.getState().remove(chatSessionId, event.elicitationId)
            return
          }
          if (event.type === "permission_response" && event.response?.requestId) {
            useExternalElicitationStore.getState().remove(chatSessionId, event.response.requestId)
            for (const requestId of forgetSettledExternalApprovals(chatSessionId, agentId, event))
              useChatStore.getState().clearApproval(requestId, chatSessionId)
          }

          let questionRequestId: string | undefined
          if (
            event.type === "async_questions" &&
            event.requestId &&
            remoteRunSupportsDecisionAnswers(runId)
          ) {
            questionRequestId =
              registerExternalQuestionTarget({
                agentId,
                chatSessionId,
                event,
                remoteDecisionId: `${runId}:${event.requestId}`,
              }) ?? undefined
          }

          await publish((parts) =>
            applyExternalAgentEventToParts(parts, event, {
              inlineQuestions: true,
              sessionId: chatSessionId,
              ...(questionRequestId ? { questionRequestId } : {}),
            })
          )
        })
      },
      onTerminal: () => {
        unregisterStop()
        unsubscribe()
        enqueue(async () => {
          const { useChatStore } = await import("@/stores/chat")
          if (isStale()) return
          terminated = true
          useChatStore.getState().setSessionStatus(chatSessionId, "idle")
          // A subscription can have started mid-reply or missed frames. Only the
          // Host's settled result can close the turn without committing a suffix.
          await recoverRemoteExternalRun(chatSessionId, {
            runId,
            stamp: input.stamp,
            agentId,
            origin,
            attachLive: false,
            isCurrent: () => !disposed && input.isActive(),
          })
        })
      },
    },
    origin
  )

  // Without it Stop would look for a turn of this app's own sidecar.
  const unregisterStop = registerPairedExternalRunStop(chatSessionId, async () => {
    stopRequested = true
    try {
      await stopRemoteExternalTurn(runId, origin)
    } catch (error) {
      stopRequested = false
      throw error
    }
  })

  return () => {
    disposed = true
    unregisterStop()
    unsubscribe()
  }
}

/** Replace only the visible answer, retaining tool calls, decisions, reasoning and attribution. */
function withRecoveredText(parts: UIMessage["parts"], text: string): UIMessage["parts"] {
  const first = parts.findIndex((part) => part.type === "text")
  const retained: UIMessage["parts"] = parts.filter((part) => part.type !== "text")
  retained.splice(first < 0 ? retained.length : first, 0, { type: "text", text, state: "done" })
  return retained
}

/**
 * Reconcile exactly one remote turn. New runs pin both message ids before dispatch.
 * An older run is identifiable only by an explicit outcome marker, never by recency.
 */
export async function applyRecoveredRemoteRunOutcome(
  chatSessionId: string,
  run:
    | {
        runId: string
        state: string
        finalResponse?: string
        finalResponseTruncated?: boolean
        tokenUsage?: import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentTokenUsage
        error?: string
        settledAt?: number
        agentId?: string
        externalSessionId?: string
      }
    | undefined
): Promise<boolean> {
  if (!run) return false
  const interrupted = run.state === "unknown" && run.error === "external_agent_run_interrupted"
  if (!interrupted && !["completed", "failed", "cancelled"].includes(run.state)) return false
  const incomplete = interrupted || run.finalResponseTruncated
  const tracked = getPendingRemoteRun(chatSessionId)
  const owner = tracked?.runId === run.runId ? tracked : undefined
  const { captureDatabaseScope, getDb } = await import("@/lib/db/schema")
  const scope = captureDatabaseScope()
  const [
    { useChatStore },
    { commitMessageDelta, listMessages, rowToUIMessage },
    { turnAdmissionMetaOf, withTurnAdmission },
    { externalTokenUsageToUsageInfo },
    { recordExternalAgentUsage },
    { externalAgentRouteKey, isGatewaySessionLink },
    { externalAgentProviderId },
  ] = await Promise.all([
    import("@/stores/chat"),
    import("@/lib/db/messages"),
    import("@/lib/chat/turn-admission"),
    import("@/lib/usage/usage-info"),
    import("@/lib/db/session-usage"),
    import("../../session/session-models"),
    import("../../session/agent-provider-id"),
  ])
  scope.assertActive()
  const current = useChatStore.getState().sessions[chatSessionId]?.messages ?? []
  const matches = (m: UIMessage) => {
    const meta = turnAdmissionMetaOf(m.metadata)
    return m.role === "user" && meta?.state === "outcome_unknown" && meta.runId === run.runId
  }
  // New clients read the pinned ids directly, without hydrating an entire long conversation.
  const marked = current.find(matches)
  const userId = owner?.userMessageId ?? marked?.id
  if (!userId && owner && !owner.outcomeUnknown && run.state === "completed" && !run.finalResponse)
    return true
  let user: UIMessage | undefined
  let prior: UIMessage | undefined
  const answerId = owner?.assistantMessageId ?? `assistant-recovered-${run.runId}`
  if (userId && owner?.assistantMessageId) {
    const [question, answer] = await getDb().messages.bulkGet([userId, answerId])
    if (question?.sessionId !== chatSessionId || question.role !== "user") return false
    user = rowToUIMessage(question)
    if (answer?.sessionId === chatSessionId && answer.role === "assistant")
      prior = rowToUIMessage(answer)
  } else {
    const saved = await listMessages(chatSessionId)
    const index = saved.findIndex((m) =>
      userId ? m.role === "user" && m.id === userId : matches(m)
    )
    if (index < 0) return false
    user = saved[index]
    const next = saved[index + 1]
    if (next?.role === "assistant") prior = next
    if (!prior && saved.slice(index + 1).some((m) => m.role === "user")) return false
  }
  scope.assertActive()
  const existingMeta = turnAdmissionMetaOf(user.metadata)
  if (existingMeta?.state === "outcome_unknown" && existingMeta.runId !== run.runId) return false
  const completed = run.state === "completed"
  const resolvedUser = withTurnAdmission(
    user,
    incomplete
      ? {
          ...(existingMeta?.state === "outcome_unknown" ? existingMeta : undefined),
          ...(owner ? { ...owner.stamp, origin: owner.origin } : undefined),
          state: "outcome_unknown",
          runId: run.runId,
          detail: interrupted
            ? "external_agent_run_interrupted"
            : "external_agent_response_too_large",
          at: run.settledAt ?? Date.now(),
        }
      : completed
        ? null
        : {
            state: "failed",
            code: "externalAgentRunFailed",
            detail: run.error ?? run.state,
            at: run.settledAt ?? Date.now(),
          }
  )
  const answer =
    current.find((m) => m.id === (prior?.id ?? answerId) && m.role === "assistant") ?? prior
  // A cold start loses the in-memory decision registry. Close the owned
  // assistant's RPC cards in the transcript too, preserving submitted answers.
  let reply = answer && {
    ...answer,
    parts: answer.parts.map((part) => {
      if (part.type !== "data-async-questions") return part
      const data = part.data as { responseRequestId?: string }
      return data.responseRequestId ? { ...part, data: { ...data, closed: true } } : part
    }),
  }
  const hostText = run.finalResponse?.trim() ? run.finalResponse : ""
  const localText = (reply?.parts ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
  // A settled answer replaces what this device saw of it. What a turn had said
  // when it failed or was stopped counts too, unless the device saw more. A
  // clipped or interrupted record is only better than nothing.
  const takesHostText = incomplete
    ? hostText !== "" && !localText.trim()
    : completed
      ? hostText !== ""
      : hostText.length > localText.length
  if (takesHostText) {
    const base = reply ?? { id: answerId, role: "assistant" as const, parts: [] }
    reply = { ...base, parts: withRecoveredText(base.parts, hostText) }
  }
  const externalSessionId = run.externalSessionId ?? owner?.externalSessionId
  const agentId =
    run.agentId ||
    owner?.agentId ||
    (existingMeta?.state === "outcome_unknown" ? existingMeta.configId : undefined)
  if (reply) {
    const startedAt = owner?.startedAt
    const externalAgent = agentId
      ? { agentId, route: externalAgentRouteKey({ sessionId: externalSessionId }) }
      : undefined
    ;[reply] = attachRunMetadataToLastAssistant(
      [reply],
      run.settledAt === undefined
        ? { providerId: "external", startedAt, externalAgent }
        : buildCompletedRunMetadata({
            providerId: "external",
            startedAt,
            completedAt: run.settledAt,
            externalAgent,
          })
    )
    if (run.tokenUsage) {
      ;[reply] = attachUsageToLastAssistant([reply], {
        ...externalTokenUsageToUsageInfo(run.tokenUsage),
      })
    }
  }
  if (run.tokenUsage && agentId) {
    // The turn spent this however it ended, also when it said nothing. Keyed by
    // the reply, so recovering twice books it once; a failure here leaves the
    // run pending, like a failed transcript write.
    const projectId = (await getDb().sessions.get(chatSessionId))?.projectId
    await recordExternalAgentUsage({
      sessionId: chatSessionId,
      messageId: reply?.id ?? answerId,
      usage: run.tokenUsage,
      payer: isGatewaySessionLink(externalSessionId) ? "cognia" : "agent",
      providerId: externalAgentProviderId(agentId),
      ...(projectId ? { projectId } : {}),
      ...(run.settledAt === undefined ? {} : { at: run.settledAt }),
    })
    scope.assertActive()
  }
  const upserts = [...(resolvedUser !== user ? [resolvedUser] : []), ...(reply ? [reply] : [])]
  if (upserts.length) {
    await commitMessageDelta(chatSessionId, {
      scope,
      replyToUserId: user.id,
      requireSession: true,
      upserts,
      updateOnlyIds: [user.id, ...(prior ? [prior.id] : [])],
    })
  }
  scope.assertActive()
  // Re-read after the transaction. Never replace a newer window or an in-flight hydration.
  const store = useChatStore.getState()
  const slice = store.sessions[chatSessionId]
  if (slice && !slice.messagesLoading) {
    const list = slice.messages
    const present = reply && list.some((m) => m.id === reply.id)
    const next = list.flatMap((m) => {
      if (m.id === reply?.id) return [reply]
      if (m.id !== user.id) return [m]
      const updated =
        matches(m) || !completed || incomplete
          ? withTurnAdmission(m, turnAdmissionMetaOf(resolvedUser.metadata))
          : m
      return !present && reply ? [updated, reply] : [updated]
    })
    if (next.length !== list.length || next.some((m, i) => list[i] !== m))
      store.replaceSessionMessages(chatSessionId, next)
  }
  return true
}

export async function recoverRemoteExternalRun(
  chatSessionId: string,
  options?: {
    stamp?: ExternalAgentConfigStamp
    runId?: string
    agentId?: string
    origin?: TaskWorkspaceOrigin
    /** Re-attach live event stream when the run is still executing (default true). */
    attachLive?: boolean
    isCurrent?: () => boolean
  }
): Promise<RecoverRemoteExternalRunResult> {
  const tracked = getPendingRemoteRun(chatSessionId)
  // A delayed push is not a transfer of ownership of the live subscription.
  if (options?.runId && tracked && options.runId !== tracked.runId) {
    return { status: "none", restoredDecisions: 0 }
  }
  const pendingRun = tracked
  const stamp = options?.stamp ?? pendingRun?.stamp
  const runId = options?.runId ?? pendingRun?.runId
  const agentId = options?.agentId ?? pendingRun?.agentId ?? stamp?.configId ?? ""
  const origin = options?.origin ?? pendingRun?.origin
  if (!stamp) return { status: "none", restoredDecisions: 0 }

  const { captureDatabaseScope } = await import("@/lib/db/schema")
  const scope = captureDatabaseScope()
  const resolvedOrigin = origin ?? captureTaskWorkspaceOrigin()
  const ownsRun = () =>
    scope.isActive() && getPendingRemoteRun(chatSessionId)?.runId === tracked?.runId
  const isCurrent = () => ownsRun() && options?.isCurrent?.() !== false
  let inspection = await queryRemoteExternalRunStatus({
    chatSessionId,
    stamp,
    ...(runId ? { runId } : {}),
    ...(pendingRun?.externalSessionId ? { externalSessionId: pendingRun.externalSessionId } : {}),
    origin: resolvedOrigin,
  })
  if (!isCurrent()) return { status: "none", restoredDecisions: 0 }
  const discovered = !runId && !inspection.run ? inspection.activeRuns[0]?.runId : undefined
  if (discovered) {
    inspection = await queryRemoteExternalRunStatus({
      chatSessionId,
      stamp,
      runId: discovered,
      origin: resolvedOrigin,
    })
    if (!isCurrent() || inspection.run?.runId !== discovered)
      return { status: "none", restoredDecisions: 0 }
  }
  if (runId && inspection.run && inspection.run.runId !== runId)
    return { status: "none", restoredDecisions: 0 }
  const answersAvailability = hostConfigsAvailability(
    HOST_CONFIG_CAPABILITIES.resolveDecisionAnswers
  )
  const hostAnswersUnsupported =
    resolvedOrigin.kind !== "local" &&
    !answersAvailability.ok &&
    answersAvailability.reason === "unsupported"
  const restoredDecisions = await rehydrateRemotePendingDecisions({
    chatSessionId,
    agentId,
    inspection,
    isCurrent,
    ...(hostAnswersUnsupported ? { hostAnswersUnsupported: true } : {}),
  })
  if (!isCurrent()) return { status: "none", restoredDecisions: 0 }
  const state = inspection.run?.state
  const activeRunId = state === "running" ? inspection.run?.runId : undefined
  const activeSeq = inspection.run?.seq
  if (activeRunId) {
    const stop =
      options?.attachLive !== false
        ? attachRecoveredRunningStream({
            runId: activeRunId,
            chatSessionId,
            agentId: inspection.run?.agentId || inspection.activeRuns[0]?.agentId || agentId,
            origin: resolvedOrigin,
            stamp,
            assistantMessageId: pendingRun?.assistantMessageId,
            userMessageId: pendingRun?.userMessageId,
            isActive: ownsRun,
            initialText: inspection.run?.finalResponse,
            ...(typeof activeSeq === "number" ? { initialSeq: activeSeq } : {}),
          })
        : undefined
    return {
      status: "running",
      restoredDecisions,
      inspection,
      ...(pendingRun ? { pendingRun } : {}),
      ...(stop ? { stop } : {}),
    }
  }
  if (state === "completed" || state === "failed" || state === "cancelled") {
    if (options?.isCurrent?.() === false) return { status: "none", restoredDecisions: 0 }
    const settled = inspection.run
    if (settled && (!runId || runId === settled.runId)) {
      const applied = await applyRecoveredRemoteRunOutcome(chatSessionId, settled)
      if (isCurrent() && (applied || (!pendingRun?.userMessageId && !settled.finalResponse))) {
        clearPendingRemoteRun(chatSessionId, settled.runId)
      }
    }
    return {
      status: state,
      restoredDecisions,
      inspection,
      ...(pendingRun ? { pendingRun } : {}),
    }
  }
  if (pendingRun) {
    if (
      inspection.run?.runId === pendingRun.runId &&
      inspection.run.error === "external_agent_run_interrupted"
    ) {
      await applyRecoveredRemoteRunOutcome(chatSessionId, inspection.run)
    }
    markPendingRemoteRunUnknown(chatSessionId, pendingRun.runId)
    return { status: "interrupted", restoredDecisions, inspection, pendingRun }
  }
  return { status: "none", restoredDecisions, inspection }
}

/**
 * Named from the shared table rather than re-spelled, so the run plane and the
 * configuration plane cannot drift on a command name — and so every call below
 * goes through the host-config client, which checks the target's handshake for
 * this operation before it reaches the transport. Calling `transport.call`
 * directly would answer a host too old to run turns with an "unknown command"
 * instead of the structured "this host does not support it" every sibling
 * operation gives.
 */
export const REMOTE_RUN_COMMANDS = Object.freeze({
  run: HOST_CONFIG_COMMANDS.run,
  cancel: HOST_CONFIG_COMMANDS.cancel,
  resolve: HOST_CONFIG_COMMANDS.resolve,
} as const)

export type RemoteTurnStart =
  | { started: true; runId: string; agentId: string }
  | { started: false; refusal: RunAdmissionRefusal }

export interface RemoteRunSubscription {
  onEvent: (event: ExternalAgentEvent, frame: RemoteRunFrame) => void
  onOperationResult?: (result: NonNullable<RemoteRunFrame["operationResult"]>) => void
  /** Which of the run's images the Host's agent was not handed, and why. */
  onAttachmentsWithheld?: (withheld: RemoteAttachmentsWithheldFrame) => void
  /** The turn runs without Cognia's own tools: the Host could not offer them. */
  onToolsUnavailable?: () => void
  /** Called once, with how the run ended. */
  onTerminal: (terminal: NonNullable<RemoteRunFrame["terminal"]>, error: string | undefined) => void
  /**
   * Frames `expected` up to (not including) `received` never arrived, within
   * {@link REMOTE_RUN_GAP_GRACE_MS} of the Host showing they exist. Frames from
   * `received` on are applied after this call.
   *
   * Reported rather than papered over: the client that owns the transcript is
   * the only thing that can decide whether to re-read or to mark the turn
   * incomplete, and rendering the later frame as if nothing were missing is the
   * one option that is always wrong.
   */
  onGap?: (expected: number, received: number) => void
  /**
   * This subscription watches a turn the Host started (not a session watch),
   * so on a Host that heartbeats, {@link REMOTE_RUN_SILENCE_MS} of silence
   * after the turn was accepted is reported through `onControlLost`.
   */
  awaitsHeartbeat?: boolean
  /** Loss of control is not evidence that the remote process stopped. */
  onControlLost?: (error?: unknown) => void
  onReconnected?: () => void
  /**
   * Starting sequence already observed (e.g. from `runStatus` on mid-run cold
   * start recovery), avoiding a 10s `REMOTE_RUN_GAP_GRACE_MS` stall for prior frames.
   */
  initialSeq?: number
  /**
   * The Host run is already executing (re-attached after cold start without
   * calling `startRemoteExternalTurn`): arm heartbeat silence liveness as soon
   * as the topic subscription is acknowledged.
   */
  alreadyStarted?: boolean
}

/**
 * Watch one run. Returns an unsubscribe function.
 *
 * Subscribe BEFORE starting the turn: the host begins streaming the moment it
 * accepts, and a subscription opened afterwards would miss the opening frames.
 */
export function subscribeRemoteExternalRun(
  runId: string,
  handlers: RemoteRunSubscription,
  origin: TaskWorkspaceOrigin = captureTaskWorkspaceOrigin()
): () => void {
  const existing = runOrigins.get(runId)
  if (existing && !sameTaskWorkspaceOrigin(existing.origin, origin))
    throw new HostConfigTargetError("host-changed", origin)
  const support = new Map(
    Object.values(HOST_CONFIG_COMMANDS).map((op) => [op, hostConfigsAvailability(op)])
  )
  const local: RunAuthority | undefined =
    !existing && origin.kind === "local" ? localRunAuthority(origin) : undefined
  const pin: RunOriginPin = existing ?? {
    origin: { ...origin },
    refs: 0,
    decisions: new Set(),
    stops: new Set(),
    target: Promise.resolve(local ?? openTaskWorkspaceOrigin(origin, { retainedRun: true })).then(
      (authority) => {
        const manifest = authority.host?.featureManifest
        if (origin.kind !== "local" && manifest) {
          pin.decisionAnswersSupported = supportsHostFeatureOperation(
            manifest,
            HOST_CONFIGS_FEATURE,
            HOST_CONFIG_CAPABILITIES.resolveDecisionAnswers
          )
        }
        return {
          ...authority,
          assertCurrent() {
            if (pin.refs === 0) throw new HostConfigTargetError("host-changed", origin)
            authority.assertCurrent()
          },
          assertSupports(operation: HostConfigCommand) {
            if (origin.kind === "local") return
            const availability = manifest
              ? supportsHostFeatureOperation(manifest, HOST_CONFIGS_FEATURE, operation)
                ? { ok: true as const }
                : { ok: false as const, reason: "unsupported" as const }
              : support.get(operation)!
            if (!availability.ok)
              throw new HostConfigsUnsupportedError(availability.reason, operation)
          },
        }
      }
    ),
    ready: Promise.resolve(),
    sessionResetSupported: hostSupportsSessionResetTurns(),
    heartbeatSupported: hostSupportsRunHeartbeat(),
    decisionAnswersSupported: origin.kind === "local" ? true : hostSupportsDecisionAnswers(),
    started: new Set(),
  }
  pin.refs += 1
  runOrigins.set(runId, pin)
  let lastSeq = handlers.initialSeq ?? 0
  let settled = false
  /** Frames that arrived ahead of `lastSeq + 1`, by seq. */
  const held = new Map<number, RemoteRunFrame>()
  /** The highest seq the Host has shown exists: a frame seen, or a heartbeat's mark. */
  let highWater = 0
  let gapTimer: ReturnType<typeof setTimeout> | undefined

  let stopped = false
  let channelLost = false
  let silent = false
  let reportedLost = false
  /**
   * Control is lost while the channel is down OR a heartbeating Host has gone
   * silent; it is back only when neither holds. Reported on each edge.
   */
  const syncControl = (error?: unknown) => {
    if (stopped || settled) return
    const lost = channelLost || silent
    if (lost && !reportedLost) {
      reportedLost = true
      handlers.onControlLost?.(error)
    } else if (!lost && reportedLost) {
      reportedLost = false
      handlers.onReconnected?.()
    }
  }
  const controlLost = (error?: unknown) => {
    if (stopped || settled) return
    channelLost = true
    syncControl(error)
  }

  let silenceTimer: ReturnType<typeof setTimeout> | undefined
  let liveness = false
  const armSilence = () => {
    if (!liveness || stopped || settled) return
    if (silenceTimer) clearTimeout(silenceTimer)
    silenceTimer = setTimeout(() => {
      silenceTimer = undefined
      if (stopped || settled) return
      silent = true
      syncControl(new HostConfigTargetError("host-unreachable", pin.origin))
    }, REMOTE_RUN_SILENCE_MS)
    ;(silenceTimer as { unref?: () => void }).unref?.()
  }
  /** Anything for this run proves the Host's publish path is alive. */
  const heard = () => {
    if (silent) {
      silent = false
      syncControl()
    }
    armSilence()
  }
  const startLiveness = () => {
    if (liveness || !handlers.awaitsHeartbeat || !pin.heartbeatSupported) return
    liveness = true
    armSilence()
  }
  pin.started.add(startLiveness)

  const apply = (frame: RemoteRunFrame) => {
    const event = frame.event
    const requestId =
      event.type === "permission_request"
        ? (event.request.requestId ?? event.request.id)
        : event.type === "elicitation_request"
          ? event.request.id
          : event.type === "async_questions"
            ? event.requestId
            : undefined
    if (requestId) {
      const decisionId = `${runId}:${requestId}`
      pin.decisions.add(decisionId)
      decisionOrigins.set(decisionId, pin)
    }

    if (frame.operationResult) handlers.onOperationResult?.(frame.operationResult)
    else if (frame.attachmentsWithheld) handlers.onAttachmentsWithheld?.(frame.attachmentsWithheld)
    else if (frame.toolsUnavailable) handlers.onToolsUnavailable?.()
    else handlers.onEvent(frame.event, frame)
    if (frame.terminal) {
      // A terminal frame is authoritative and singular. Anything after it is
      // a replay of a run this client has already finished rendering.
      settled = true
      held.clear()
      if (gapTimer) clearTimeout(gapTimer)
      if (silenceTimer) clearTimeout(silenceTimer)
      handlers.onTerminal(frame.terminal, frame.error)
    }
  }
  /** Apply every held frame that is now next in line. */
  const drain = () => {
    for (let next = held.get(lastSeq + 1); next && !settled; next = held.get(lastSeq + 1)) {
      held.delete(next.seq)
      lastSeq = next.seq
      apply(next)
    }
  }
  /** The frames before the earliest held one (or the heartbeat's mark) are lost. */
  const declareGap = () => {
    gapTimer = undefined
    if (stopped || settled) return
    // A replay can only arrive once the channel is back; never give up on it
    // while it is down.
    if (channelLost) {
      armGap()
      return
    }
    const received = held.size > 0 ? Math.min(...held.keys()) : highWater + 1
    if (received <= lastSeq + 1) return
    handlers.onGap?.(lastSeq + 1, received)
    lastSeq = received - 1
    drain()
    armGap()
  }
  const armGap = () => {
    if (stopped || settled) return
    const missing = held.size > 0 || highWater > lastSeq
    if (!missing) {
      if (gapTimer) clearTimeout(gapTimer)
      gapTimer = undefined
      return
    }
    if (gapTimer) return
    gapTimer = setTimeout(declareGap, REMOTE_RUN_GAP_GRACE_MS)
    ;(gapTimer as { unref?: () => void }).unref?.()
  }

  const receive = (frame: RemoteRunFrame) => {
    if (stopped) return
    if (!frame || frame.runId !== runId) return
    if (settled) return
    heard()
    startLiveness()
    if (frame.heartbeat) {
      highWater = Math.max(highWater, frame.heartbeat.seq)
      armGap()
      return
    }
    if (frame.seq <= lastSeq || held.has(frame.seq)) return
    highWater = Math.max(highWater, frame.seq)
    if (frame.seq === lastSeq + 1) {
      lastSeq = frame.seq
      apply(frame)
      drain()
    } else {
      held.set(frame.seq, frame)
      if (held.size > MAX_HELD_FRAMES) {
        if (gapTimer) clearTimeout(gapTimer)
        declareGap()
        return
      }
    }
    armGap()
  }
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let checking = false
  const attach = (target: RunAuthority) => {
    if (stopped) return
    target.assertCurrent()
    const receiveCurrent = (frame: RemoteRunFrame) => {
      try {
        target.assertCurrent()
      } catch (error) {
        controlLost(error)
        return
      }
      receive(frame)
    }
    if (target.transport.subscribeAttached) {
      return target.transport
        .subscribeAttached(EXTERNAL_RUN_EVENT_TOPIC, receiveCurrent)
        .then((detach) => {
          if (stopped) detach()
          else unsubscribe = detach
        })
    }
    unsubscribe = target.transport.subscribe(EXTERNAL_RUN_EVENT_TOPIC, receiveCurrent)
  }
  const attached = local ? attach(local) : undefined
  const ready = pin.target.then(async (target) => {
    if (stopped) return
    if (local) await attached
    else await attach(target)
    await accepted(target)
    if (stopped || settled) return
    if (handlers.alreadyStarted) startLiveness()
    if (!target.transport.hasSubscribedChannels) return
    timer = setInterval(() => {
      if (checking || stopped || settled) return
      checking = true
      void (async () => {
        target.assertCurrent()
        if (!target.transport.hasSubscribedChannels!([EXTERNAL_RUN_EVENT_TOPIC])) {
          const wasLost = channelLost
          controlLost()
          // Companion already retries its lanes. Wake a fixed-config connection
          // once on loss; never acquire or follow a replacement active route.
          if (!wasLost) {
            const connection = target.transport as Transport & {
              reconnectWs?: () => void
              reconnectRtc?: () => unknown
            }
            connection.reconnectWs?.()
            connection.reconnectRtc?.()
          }
          await accepted(target)
        }
        if (channelLost && !stopped && !settled) {
          channelLost = false
          syncControl()
        }
      })()
        .catch(controlLost)
        .finally(() => {
          checking = false
        })
    }, 1_000)
    ;(timer as { unref?: () => void }).unref?.()
  })
  // A synchronous subscribe API still exposes acquisition/readiness failures
  // to its owner, without an unhandled rejection for capture-only callers.
  void ready.catch(controlLost)
  pin.ready = Promise.all([pin.ready, ready]).then(() => undefined)
  void pin.ready.catch(() => undefined)
  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer) clearInterval(timer)
    if (gapTimer) clearTimeout(gapTimer)
    if (silenceTimer) clearTimeout(silenceTimer)
    held.clear()
    unsubscribe?.()
    pin.stops.delete(stop)
    pin.started.delete(startLiveness)
    pin.refs -= 1
    if (pin.refs === 0 && runOrigins.get(runId) === pin) {
      runOrigins.delete(runId)
      void pin.target.then((target) => target.close()).catch(() => undefined)
      for (const decisionId of pin.decisions) {
        if (decisionOrigins.get(decisionId) === pin) decisionOrigins.delete(decisionId)
      }
    }
  }
  pin.stops.add(stop)
  return stop
}

async function accepted(target: RunAuthority): Promise<void> {
  target.assertCurrent()
  await target.transport.whenSubscribed?.([EXTERNAL_RUN_EVENT_TOPIC])
  target.assertCurrent()
  if (
    target.transport.hasSubscribedChannels &&
    !target.transport.hasSubscribedChannels([EXTERNAL_RUN_EVENT_TOPIC])
  )
    throw new HostConfigTargetError("host-unreachable", target.origin)
}

/**
 * Resolve once the host has acknowledged our subscription to the run topic.
 *
 * `external-agent://session-event` is `default_on: false` on the companion
 * plane: the host delivers nothing on it until it has acknowledged a
 * `subscribe` control frame, and that frame is dropped while the socket is
 * still opening. `subscribeRemoteExternalRun` is synchronous, so a caller that
 * subscribed and immediately started the turn could lose the opening frames
 * (reported as a gap) or, on a cold socket, the terminal frame too, in which
 * case the turn never settled. Transports without the control frame (Tauri,
 * the CLI stdio bridge) resolve immediately.
 */
export async function whenRemoteRunChannelSubscribed(runId?: string): Promise<void> {
  if (runId) {
    const pin = runOrigins.get(runId)
    if (!pin) throw new HostConfigTargetError("host-changed")
    await pin.ready
    await accepted(await pin.target)
  } else {
    await Promise.all([...runOrigins.keys()].map((id) => whenRemoteRunChannelSubscribed(id)))
  }
}

/** The three binding fields by name, so nothing else on the object rides along. */
function copyBinding(
  binding: ExternalAgentCogniaModelBinding | null
): ExternalAgentCogniaModelBinding | null {
  if (binding === null) return null
  return {
    providerId: binding.providerId,
    modelId: binding.modelId,
    ...(binding.accountId !== undefined ? { accountId: binding.accountId } : {}),
  }
}

/**
 * Stage a turn's images on the Host before the turn starts, in order.
 *
 * Each goes through the chunked upload plane (the run-turn request itself is
 * capped well under one image) under its own run-scoped upload scope, which
 * is how the Host knows a ref was staged for this run and position. Throws on
 * the first failure: a partly staged turn is not one the user sent.
 */
export async function stageRemoteRunAttachments(
  runId: string,
  images: readonly ExternalAgentImageContent[]
): Promise<RemoteRunAttachment[]> {
  const targetPromise = runOrigins.get(runId)?.target
  const [{ uploadSessionAttachment }, { decodeDataUrl }] = await Promise.all([
    import("@/lib/companion/attachment-upload-client"),
    import("@/lib/utils/image-bytes"),
  ])
  if (images.length > REMOTE_RUN_MAX_ATTACHMENTS) {
    throw new Error(`A remote turn takes at most ${REMOTE_RUN_MAX_ATTACHMENTS} images`)
  }
  const target = await targetPromise
  const staged: RemoteRunAttachment[] = []
  for (const [index, image] of images.entries()) {
    const { data, mediaType } = image.source
    const decoded = data ? decodeDataUrl(`data:${mediaType};base64,${data}`) : null
    if (!decoded) throw new Error("A remote turn can only stage inline image bytes")
    const extension = mediaType.split("/")[1]?.replace("jpeg", "jpg") ?? "img"
    const uploaded = await uploadSessionAttachment(
      remoteRunAttachmentScope(runId, index),
      { name: `image-${index + 1}.${extension}`, mediaType, bytes: decoded.bytes },
      target
        ? {
            call: async (command, args) => {
              target.assertCurrent()
              const result = await target.transport.call(command, args)
              target.assertCurrent()
              return result
            },
          }
        : undefined
    )
    staged.push({ ref: uploaded.ref, name: uploaded.name, mediaType: uploaded.mediaType })
  }
  return staged
}

export async function startRemoteExternalTurn(input: {
  runId: string
  /** Client-only authority captured before any dispatch wait; never sent on the wire. */
  origin?: TaskWorkspaceOrigin
  chatSessionId: string
  stamp: ExternalAgentConfigStamp
  prompt: string
  /**
   * The model the composer picked for this conversation.
   *
   * Sent per turn rather than stored on the configuration: the configuration
   * is shared by every conversation bound to it, and a model is a property of
   * the conversation. This is the same value the local lane hands to
   * `executeOnExternalAgent`, so the two lanes cannot disagree about what the
   * chip is promising.
   */
  model?: string
  /** The composer's thinking level, in the app's vocabulary. */
  reasoningEffort?: string
  systemPrompt?: string
  allowedTools?: string[]
  externalSessionId?: string
  resetExternalSession?: boolean
  /**
   * Run this turn on a Cognia provider/model through the Host's gateway, with
   * the Host's credentials (ADR-0090, 2026-10-02). Omitted inherits the Host
   * configuration's own setting; `null` explicitly selects the agent's native
   * models. Identifiers only — the Host resolves the credential.
   */
  cogniaModel?: ExternalAgentCogniaModelBinding | null
  /**
   * The turn's images, already staged on the Host
   * (`stageRemoteRunAttachments`). Only sent to a Host that advertises
   * `runTurnAttachments`; the request schema is closed against the field.
   */
  attachments?: readonly RemoteRunAttachment[]
  /**
   * Who caused the turn (ADR-0248): `person` when a person waits on it. The
   * Host holds the agent as theirs while it runs, so its sandbox starts queue
   * ahead of automation (ADR-0269 §4). Sent only to a Host that advertises
   * `runTurnOrigin`; elsewhere the turn is derived, which can only make a
   * person wait.
   */
  executionOrigin?: ExecutionOrigin
  /** Lets the Host keep the turn. Built only for a Host that takes it (`prepareRunRecord`). */
  record?: RunRecord
}): Promise<RemoteTurnStart> {
  const origin = input.origin ?? runOrigins.get(input.runId)?.origin ?? captureTaskWorkspaceOrigin()
  const pin = runOrigins.get(input.runId)
  if (pin && !sameTaskWorkspaceOrigin(origin, pin.origin))
    throw new HostConfigTargetError("host-changed", origin)
  if (pin) await whenRemoteRunChannelSubscribed(input.runId)
  // A turn that needs a fresh session is refused on a Host that cannot start
  // one, never sent without the reset: that Host would resume the
  // conversation's latest session by chat id (audit F2).
  const resetExternalSession = input.resetExternalSession === true
  if (resetExternalSession && !(pin?.sessionResetSupported ?? hostSupportsSessionResetTurns()))
    throw new HostSessionResetUpdateRequiredError()
  // Starting a turn is an interactive approval, like the configuration writes
  // beside it. `callHostConfigCommand` checks the handshake but attaches no
  // lease, and the host refuses an interactive command that arrives without
  // one, so this is the only call shape that can actually start a run.
  const result = await callApprovedHostConfigCommand<{
    started: boolean
    runId?: string
    agentId?: string
    refusal?: RunAdmissionRefusal
  }>(
    REMOTE_RUN_COMMANDS.run,
    {
      runId: input.runId,
      chatSessionId: input.chatSessionId,
      prompt: input.prompt,
      stamp: { ...input.stamp },
      // Every optional axis is omitted rather than sent as null. The request
      // schema is `additionalProperties: false` and the host reads a missing key
      // as "inherit", so an explicit null would be both a 422 and a lie.
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      ...(resetExternalSession ? { resetExternalSession: true } : {}),
      // The one axis where `null` is sent: it is the explicit "native models"
      // instruction, which the Host must not confuse with "inherit".
      ...(input.cogniaModel !== undefined ? { cogniaModel: copyBinding(input.cogniaModel) } : {}),
      ...(input.attachments?.length
        ? {
            attachments: input.attachments.map(({ ref, name, mediaType }) => ({
              ref,
              name,
              mediaType,
            })),
          }
        : {}),
      ...(input.executionOrigin && hostSupportsOriginTurns()
        ? { origin: input.executionOrigin }
        : {}),
      ...(input.record ? { record: input.record } : {}),
    },
    origin,
    pin ? await pin.target : undefined
  )

  if (result.started && result.runId) {
    // The Host is running it now, and a Host that heartbeats does so from here.
    for (const notify of pin?.started ?? []) notify()
    return { started: true, runId: result.runId, agentId: result.agentId ?? "" }
  }
  return {
    started: false,
    refusal: result.refusal ?? { kind: "config", reason: "unknown-config" },
  }
}

/**
 * Ask the Host to stop a run, and say what the Host could do about it.
 *
 * A Host older than {@link RemoteRunCancelOutcome} answers only whether it had
 * something to stop. Its "no" covers a run that had finished and one it does
 * not know, so it is read as unconfirmed.
 */
export async function cancelRemoteExternalTurn(
  runId: string,
  origin: TaskWorkspaceOrigin = remoteExternalRunOrigin(runId)
): Promise<RemoteRunCancelOutcome> {
  const result = await callHostConfigCommandAtOrigin<{
    cancelled: boolean
    outcome?: RemoteRunCancelOutcome
  }>(
    origin,
    REMOTE_RUN_COMMANDS.cancel,
    { runId },
    await pinnedTarget(runOrigins.get(runId), origin)
  )
  return result.outcome ?? (result.cancelled ? "requested" : "unconfirmed")
}

/** The Host was reached and could not say that the run is stopping or over. */
export class RemoteRunStopUnconfirmedError extends Error {
  constructor(readonly runId: string) {
    super("The Host could not confirm that the run stopped")
    this.name = "RemoteRunStopUnconfirmedError"
  }
}

/** {@link cancelRemoteExternalTurn} for a caller that reports a failed stop. */
export async function stopRemoteExternalTurn(
  runId: string,
  origin?: TaskWorkspaceOrigin
): Promise<void> {
  if ((await cancelRemoteExternalTurn(runId, origin)) === "unconfirmed")
    throw new RemoteRunStopUnconfirmedError(runId)
}

export type RemoteDecisionOutcome =
  { resolved: true } | { resolved: false; reason: "unknown" | "wrong-device" }

/** Answer a permission the running agent is blocked on. */
export async function resolveRemotePermission(
  decisionId: string,
  decision: ApprovalDecision,
  origin: TaskWorkspaceOrigin = remoteExternalDecisionOrigin(decisionId)
): Promise<RemoteDecisionOutcome> {
  return resolve(origin, { decisionId, decision })
}

/** Answer an elicitation. The host stamps the request id, so it is not sent. */
export async function resolveRemoteElicitation(
  decisionId: string,
  response: AcpElicitationResponse,
  origin: TaskWorkspaceOrigin = remoteExternalDecisionOrigin(decisionId)
): Promise<RemoteDecisionOutcome> {
  return resolve(origin, { decisionId, elicitation: response })
}

/**
 * Submit structured per-question answers (`Record<string, string[]>`) for a
 * blocking Codex/OpenCode `permission_request` (including MCP forms) or a
 * non-blocking `async_questions` server request.
 */
export async function resolveRemoteAnswers(
  decisionId: string,
  answers: Record<string, string[]>,
  decision: ApprovalDecision = "allow",
  origin: TaskWorkspaceOrigin = remoteExternalDecisionOrigin(decisionId)
): Promise<RemoteDecisionOutcome> {
  const pin = decisionOrigins.get(decisionId)
  const supported =
    origin.kind === "local"
      ? true
      : pin
        ? pin.decisionAnswersSupported
        : hostSupportsDecisionAnswers()
  if (!supported) throw new HostDecisionAnswersUpdateRequiredError()
  return resolve(origin, { decisionId, decision, answers })
}

async function pinnedTarget(
  pin: { origin: TaskWorkspaceOrigin; target?: RunOriginPin["target"] } | undefined,
  origin: TaskWorkspaceOrigin
) {
  if (!pin) return undefined
  if (!sameTaskWorkspaceOrigin(pin.origin, origin))
    throw new HostConfigTargetError("host-changed", origin)
  return pin.target
}

async function resolve(
  origin: TaskWorkspaceOrigin,
  payload: Record<string, unknown>
): Promise<RemoteDecisionOutcome> {
  const decisionId = String(payload.decisionId)
  const held = decisionOrigins.get(decisionId)
  const recovered = held !== undefined && !held.target
  const target = (await pinnedTarget(held, origin)) ?? (held && (await openDecisionTarget(origin)))
  try {
    const result = await callHostConfigCommandAtOrigin<{ resolved: boolean; reason?: string }>(
      origin,
      REMOTE_RUN_COMMANDS.resolve,
      payload,
      target
    )
    const wrongDevice = !result.resolved && result.reason === "wrong-device"
    // Answered, or no longer asked. Another device may still answer the first.
    if (recovered && !wrongDevice && decisionOrigins.get(decisionId) === held)
      decisionOrigins.delete(decisionId)
    if (result.resolved) return { resolved: true }
    return { resolved: false, reason: wrongDevice ? "wrong-device" : "unknown" }
  } finally {
    if (recovered) target?.close()
  }
}

export type RemoteSessionOperationsClient = Pick<
  ExternalAgentManager,
  | "getNativeSubagents"
  | "listGooseChildren"
  | "inspectGooseChild"
  | "prepareGooseRecovery"
  | "changeNativeSubagentModel"
  | "getSessionOperationCapabilities"
  | "getSessionRuntimeState"
  | "refreshSessionCommands"
  | "executeSessionCommand"
  | "enqueueSessionInput"
  | "clearSessionInputQueue"
  | "setSessionQueuePolicy"
  | "setSessionRuntimeControls"
  | "abortSessionRetry"
  | "getSessionEntries"
  | "getSessionTree"
  | "forkSession"
  | "cloneSession"
  | "renameSession"
  | "archiveSession"
  | "unarchiveSession"
  | "exportSessionHtml"
  | "executeSessionShell"
  | "abortSessionShell"
  | "cancel"
> & {
  /** `message` is the row the page shows for `text`: the Host keeps it with the turn. */
  steerSession(
    agentId: string,
    sessionId: string | undefined,
    text: string,
    message?: RunRecordMessage
  ): Promise<void>
}

export async function callRemoteSessionOperation<T>(
  target: RemoteSessionTarget,
  action: RemoteSessionOperation,
  requestId = crypto.randomUUID(),
  origin: TaskWorkspaceOrigin = captureTaskWorkspaceOrigin()
): Promise<T> {
  if (!sameTaskWorkspaceOrigin(origin, captureTaskWorkspaceOrigin()))
    throw new HostConfigTargetError("host-changed", origin)
  if (
    (action.operation === "nativeSubagents" || action.operation === "nativeSubagentModel") &&
    !hostConfigsAvailability(HOST_CONFIG_CAPABILITIES.nativeSubagentControl).ok
  ) {
    if (action.operation === "nativeSubagents") return undefined as T
    throw new HostNativeSubagentUpdateRequiredError()
  }
  const reads = [
    "gooseChildren",
    "gooseInspect",
    "nativeSubagents",
    "capabilities",
    "snapshot",
    "commands",
    "runtimeState",
    "entries",
    "tree",
    "watch",
    "unwatch",
  ]
  const read = reads.includes(action.operation)
  const payload = { ...target, stamp: { ...target.stamp }, requestId, action }
  const result = read
    ? await callHostConfigCommand<{ value: T }>(HOST_CONFIG_COMMANDS.sessionQuery, payload)
    : await callApprovedHostConfigCommand<{ value: T }>(
        HOST_CONFIG_COMMANDS.sessionMutate,
        payload,
        origin
      )
  return result.value
}

/** Subscribe before mutation; renew its admission while this surface owns it. */
export async function watchRemoteSession(
  target: RemoteSessionTarget,
  handlers: RemoteRunSubscription,
  purpose: "transcript" | "presentation" | "shell" = "transcript"
) {
  const identity = getActiveRemoteTransport()
  const origin = captureTaskWorkspaceOrigin()
  const watchId = crypto.randomUUID()
  let closed = false
  const assertTarget = () => {
    if (
      getActiveRemoteTransport() !== identity ||
      !sameTaskWorkspaceOrigin(origin, captureTaskWorkspaceOrigin())
    )
      throw new HostConfigTargetError("host-changed", origin)
  }
  const unsubscribe = subscribeRemoteExternalRun(watchId, handlers, origin)
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    await whenRemoteRunChannelSubscribed(watchId)
    assertTarget()
    const initial = await callRemoteSessionOperation<{
      session: import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentSession
    }>(target, { operation: "watch", watchId, purpose }, watchId, origin)
    timer = setInterval(() => {
      if (closed) return
      try {
        assertTarget()
      } catch {
        handlers.onTerminal("failed", "External session belongs to a different Host")
        void close()
        return
      }
      void callRemoteSessionOperation(
        target,
        { operation: "watch", watchId, purpose },
        undefined,
        origin
      ).catch((error) => {
        handlers.onTerminal("failed", String(error))
        void close()
      })
    }, 60_000)
    ;(timer as { unref?: () => void }).unref?.()
    return { watchId, session: initial.session, close }
  } catch (error) {
    unsubscribe()
    throw error
  }
  async function close() {
    if (closed) return
    closed = true
    if (timer) clearInterval(timer)
    unsubscribe()
    if (getActiveRemoteTransport() === identity)
      await callRemoteSessionOperation(
        target,
        { operation: "unwatch", watchId },
        undefined,
        origin
      ).catch(() => undefined)
  }
}

/** The same session API consumed by the local operations component. */
export function createRemoteSessionOperationsClient(
  target: RemoteSessionTarget
): RemoteSessionOperationsClient {
  const identity = getActiveRemoteTransport()
  const origin = captureTaskWorkspaceOrigin()
  const call = <T>(agentId: string, sessionId: string, action: RemoteSessionOperation) => {
    if (
      getActiveRemoteTransport() !== identity ||
      !sameTaskWorkspaceOrigin(origin, captureTaskWorkspaceOrigin())
    )
      return Promise.reject(new HostConfigTargetError("host-changed", origin))
    if (agentId !== target.stamp.configId || sessionId !== target.externalSessionId)
      return Promise.reject(new Error("External session target changed"))
    return callRemoteSessionOperation<T>(target, action, undefined, origin)
  }
  return {
    getNativeSubagents: (a, s) => call(a, s, { operation: "nativeSubagents" }),
    listGooseChildren: (a, s) => call(a, s, { operation: "gooseChildren" }),
    inspectGooseChild: (a, s, childId) => call(a, s, { operation: "gooseInspect", childId }),
    prepareGooseRecovery: (a, s, childId) => call(a, s, { operation: "gooseRecovery", childId }),
    changeNativeSubagentModel: (a, s, change) =>
      call(a, s, { operation: "nativeSubagentModel", change }),
    getSessionOperationCapabilities: (a, s) => call(a, s, { operation: "capabilities" }),
    getSessionRuntimeState: (a, s) => call(a, s, { operation: "runtimeState" }),
    refreshSessionCommands: (a, s) => call(a, s, { operation: "commands" }),
    executeSessionCommand: (a, s, command) =>
      call(a, s, { operation: "commandExecution", command }),
    enqueueSessionInput: async (a, s, input, mode) => {
      const images = input.images?.map((image) => {
        const mimeType = image.mimeType
        if (
          mimeType !== "image/png" &&
          mimeType !== "image/jpeg" &&
          mimeType !== "image/webp" &&
          mimeType !== "image/gif"
        )
          throw new Error("Unsupported image MIME type")
        return { data: image.data, mimeType } as const
      })
      return call(a, s, { operation: "inputQueue", input: { text: input.text, images }, mode })
    },
    clearSessionInputQueue: (a, s) => call(a, s, { operation: "clearQueue" }),
    setSessionQueuePolicy: (a, s, policy) => call(a, s, { operation: "queuePolicy", policy }),
    setSessionRuntimeControls: (a, s, controls) =>
      call(a, s, { operation: "runtimeControls", controls }),
    abortSessionRetry: (a, s) => call(a, s, { operation: "abortRetry" }),
    getSessionEntries: (a, s) => call(a, s, { operation: "entries" }),
    getSessionTree: (a, s) => call(a, s, { operation: "tree" }),
    forkSession: (a, s, options) =>
      call(a, s, {
        operation: "fork",
        forkAt: options?.forkAt,
        forkAtEntryId: options?.forkAtEntryId,
      }),
    cloneSession: (a, s) => call(a, s, { operation: "clone" }),
    renameSession: (a, s, name) => call(a, s, { operation: "rename", name }),
    archiveSession: (a, s) => call(a, s, { operation: "archive" }),
    unarchiveSession: (a, s) => call(a, s, { operation: "unarchive" }),
    exportSessionHtml: (a, s) => call(a, s, { operation: "exportHtml" }),
    abortSessionShell: (a, s) => call(a, s, { operation: "abortShell" }),
    cancel: (a, s) => call(a, s, { operation: "cancel" }),
    steerSession: (a, s, text, message) =>
      s
        ? call(a, s, {
            operation: "steer",
            text,
            ...(message && hostKeepsRunRecords() ? { message: toRunRecordMessage(message) } : {}),
          })
        : Promise.reject(new Error("A native session id is required for steering")),
    executeSessionShell: async (a, s, command, options) => {
      if (!sameTaskWorkspaceOrigin(origin, captureTaskWorkspaceOrigin()))
        throw new HostConfigTargetError("host-changed", origin)
      if (
        getActiveRemoteTransport() !== identity ||
        a !== target.stamp.configId ||
        s !== target.externalSessionId
      )
        throw new Error("External session target changed")
      const requestId = crypto.randomUUID()
      let resolveResult!: (
        value: import("@cognia/agent-contracts/session-operations").ExternalAgentSessionShellResult
      ) => void
      let rejectResult!: (error: Error) => void
      const result = new Promise<
        import("@cognia/agent-contracts/session-operations").ExternalAgentSessionShellResult
      >((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      void result.catch(() => undefined)
      const watcher = await watchRemoteSession(
        target,
        {
          onEvent: (event, frame) => {
            if (event.type !== "permission_request") return
            void options
              .onPermissionRequest(event.request)
              .catch(() => ({ granted: false }))
              .then(async (response) => {
                const outcome = await resolveRemotePermission(
                  `${frame.runId}:${event.request.requestId ?? event.request.id}`,
                  response.granted
                    ? "rememberChoice" in response && response.rememberChoice
                      ? "allow_always"
                      : "allow"
                    : "deny",
                  origin
                )
                if (!outcome.resolved) throw new Error("External session target changed")
              })
              .catch(rejectResult)
          },
          onOperationResult: (reply) => {
            if (reply.requestId !== requestId) return
            if (reply.error) rejectResult(new Error(reply.error))
            else
              resolveResult(
                reply.value as import("@cognia/agent-contracts/session-operations").ExternalAgentSessionShellResult
              )
          },
          onTerminal: (_terminal, error) =>
            rejectResult(new Error(error ?? "Remote session closed")),
          onGap: () => rejectResult(new Error("Remote shell result stream has a gap")),
        },
        "shell"
      )
      try {
        await callRemoteSessionOperation(
          target,
          {
            operation: "shell",
            command,
            excludeFromContext: options.excludeFromContext,
            watchId: watcher.watchId,
          },
          requestId,
          origin
        )
        return await result
      } finally {
        await watcher.close()
      }
    },
  }
}
