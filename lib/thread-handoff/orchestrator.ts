/**
 * End-to-end thread handoff orchestrator for mobile companion and remote hosts.
 *
 * Snapshots a local chat session into a canonical envelope, freezes the source
 * session, stages attachments, and drives preflight, acceptance, and commit.
 */

import Dexie from "dexie"
import { supportedEngineModes } from "@cognia/agent-contracts/engine-mode"
import {
  HOST_STATE_AI_SDK_MINIMAL_OPERATION,
  supportsHostFeatureOperation,
} from "@/lib/platform/host-feature-manifest"
import { externalLink, sidecarNativeId } from "@/lib/chat/engine-session"
import { credentialRefId } from "./host-dispatch"
import { isContextClearedMessage } from "@/lib/chat/handoff-context"
import { presetFamilyOf } from "@/lib/ai/agent/external/config/agent-binding"
import {
  catalogedPresetIds,
  findRuntimeById,
  findRuntimeByPresetId,
} from "@/lib/ai/agent/external/config/install-catalog"
import { resolvePortableExternalRuntimeFamily } from "@/lib/chat/import-handoff-session"
import { personalMessageForCopy } from "@/lib/execution/personal-marks"
import { carriedEnvironment, type HandoffWorkspace } from "@/lib/thread-handoff/environment"
import type { ExternalAgentConfig } from "@cognia/plugin-contract/types/agent/external-agent"
import type { UIMessage } from "ai"
import type {
  CanonicalSession,
  CanonicalSessionGoal,
  CanonicalSessionPlan,
} from "@cognia/agent-config-types/canonical-session"
import { computeSequenceDigest } from "@cognia/agent-config-types/canonical-session"
import type {
  ThreadHandoffHostRef,
  ThreadHandoffPreflight,
  ThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"
import type { ChatSession } from "@cognia/agent-config-types"
import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { enqueueHostDispatch, requeueHostDispatch } from "@/lib/db/host-dispatch-queue"
import { listMessages } from "@/lib/db/messages"
import { getPairedDevice } from "@/lib/db/paired-devices"
import { listDeploymentProfiles } from "@/lib/db/provider-profiles"
import { listGoalsBySession } from "@/lib/db/goals"
import { listPlansBySession } from "@/lib/db/plans"
import { conversationToCanonical } from "@/lib/session-import/codec-types"
import { normalizeMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { buildThreadHandoffAttachments, stageRemoteThreadHandoffAttachments } from "./attachments"
import { detectPlatform } from "@/lib/platform/detect"

import {
  abortThreadHandoff,
  offerThreadHandoff,
  commitThreadHandoff,
  computeStoredMessagesFingerprint,
  sourceProof,
  type AcceptedThreadHandoffProof,
  type OfferThreadHandoffGuard,
  type SourceCommitProof,
  type ThreadHandoffPeerDisposition,
} from "./service"
import { ThreadHandoffClient } from "./client"
import { getDb } from "@/lib/db/schema"
import { getThreadHandoffTicket } from "@/lib/db/thread-handoff-tickets"
import { openRemoteHostTarget } from "@/lib/remote-host/target-transport"
import { issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"

/** Companion event channel used to deliver mobile thread handoff offer frames. */
export const THREAD_HANDOFF_OFFER_CHANNEL = "thread-handoff://offer"
/** Time-to-live for an uncommitted handoff offer before expiry cleanup (30 minutes). */
export const THREAD_HANDOFF_TTL_MS = 30 * 60_000
const MAX_TRANSCRIPT_FREEZE_RETRIES = 2

/** Subset of canonical session history fields safe to carry across hosts without transferring permissions. */
export type PortableHistoricalState = Pick<
  CanonicalSession,
  "checkpoints" | "tasks" | "plans" | "goals" | "history" | "interAgentMessages"
>

/**
 * Extract only portable historical state for cross-host handoff.
 * Excludes `permissions` and `recordedEvents` so historical approval grants
 * never transfer as new execution authority on the target host.
 */
export function pickPortableHistoricalState(
  source: Partial<CanonicalSession> | undefined
): PortableHistoricalState {
  if (!source) return {}
  return {
    ...(source.checkpoints?.length ? { checkpoints: source.checkpoints } : {}),
    ...(source.tasks?.length ? { tasks: source.tasks } : {}),
    ...(source.plans?.length ? { plans: source.plans } : {}),
    ...(source.goals?.length ? { goals: source.goals } : {}),
    ...(source.history?.length ? { history: source.history } : {}),
    ...(source.interAgentMessages?.length ? { interAgentMessages: source.interAgentMessages } : {}),
  }
}

function mapGoalStatusToCanonical(status: Goal["status"]): CanonicalSessionGoal["status"] {
  switch (status) {
    case "active":
      return "active"
    case "completed":
      return "completed"
    case "paused":
      return "blocked"
    default:
      return "cancelled"
  }
}

function mapPlanStatusToCanonical(status: AgentPlan["status"]): CanonicalSessionPlan["status"] {
  switch (status) {
    case "draft":
    case "awaiting_approval":
      return "draft"
    case "approved":
    case "executing":
    case "paused":
      return "active"
    case "completed":
      return "completed"
    default:
      return "cancelled"
  }
}

/**
 * Select the deployment whose provider and credentials match the session.
 * When `providerOverride` is set, never fall back to a model-only match from an
 * unrelated provider.
 */
export function selectHandoffDeployment(
  deployments: readonly DeploymentProfile[],
  providerOverride: string | undefined,
  model: string | undefined
): DeploymentProfile | undefined {
  const override = providerOverride?.trim() || undefined
  const modelName = model?.trim() || undefined
  const matchesProvider = (deployment: DeploymentProfile) =>
    override !== undefined &&
    (deployment.id === override ||
      deployment.legacyProviderId === override ||
      deployment.providerRef === override)
  const matchesModel = (deployment: DeploymentProfile) =>
    modelName !== undefined &&
    deployment.models.some((entry) =>
      [entry.id, entry.upstreamId, entry.canonicalModelRef].includes(modelName)
    )

  if (override !== undefined) {
    if (modelName !== undefined) {
      const exact = deployments.find((d) => matchesProvider(d) && matchesModel(d))
      if (exact) return exact
    }
    return deployments.find(matchesProvider)
  }
  if (modelName !== undefined) {
    return (
      deployments.find((d) => d.enabled !== false && matchesModel(d)) ??
      deployments.find(matchesModel)
    )
  }
  return undefined
}

/** Wire frame carrying a handoff ticket, canonical session envelope, and optional snapshot guard. */
export interface ThreadHandoffOfferFrame {
  ticket: ThreadHandoffTicket
  envelope: CanonicalSession
  /** Snapshot consistency guard verified atomically inside `offerThreadHandoff`. */
  snapshotGuard?: OfferThreadHandoffGuard
}

/** Destination host reference for a thread handoff. */
export type ThreadHandoffTarget = ThreadHandoffHostRef

/** The target refused what it was asked to take over. Nothing was frozen for it. */
export class ThreadHandoffPreflightBlockedError extends Error {
  constructor(readonly preflight: ThreadHandoffPreflight) {
    super("thread_handoff_preflight_blocked")
    this.name = "ThreadHandoffPreflightBlockedError"
  }
}

function targetTicketOf(
  source: ThreadHandoffTicket,
  actor: string,
  at: number
): ThreadHandoffTicket {
  // Never transmit machine-local sourceWorkingDir across a host boundary; it is
  // anchored solely on the source ticket for local result return (L1).
  const { sourceWorkingDir: _localOnly, ...portableProject } = source.project
  return {
    ...source,
    role: "target",
    state: "preparing",
    project: portableProject,
    history: [{ state: "preparing", at, actor }],
  }
}

async function enqueueThreadHandoffOffer(
  frozen: ThreadHandoffTicket,
  envelope: CanonicalSession,
  now: number
): Promise<void> {
  await enqueueHostDispatch({
    id: frozen.ticketId,
    accountId: getActiveAccountId(),
    domain: "thread-handoff",
    targetRef: frozen.target.hostRef,
    kind: "offer",
    payload: {
      ticket: targetTicketOf(frozen, frozen.target.hostRef, now),
      envelope,
    },
    idempotencyKey: `thread-handoff:${frozen.ticketId}:offer`,
    expiresAt: frozen.expiresAt,
    now,
  })
}

function sourceHostKind(): ThreadHandoffHostRef["kind"] {
  switch (detectPlatform()) {
    case "headless":
      return "cloud"
    case "mobile":
      return "mobile"
    case "tauri":
    case "web":
      return "desktop"
  }
}

interface ResolvedSourceHandoffEngine {
  sourceRuntime: string
  runtimeKind?: "builtin" | "external"
  runtimeFamily?: string
  nativeSessionId?: string
  presetId?: string
}

function inferPortableExternalPreset(agentId: string | undefined): string | undefined {
  if (!agentId) return undefined
  const directRuntime = findRuntimeById(agentId) ?? findRuntimeByPresetId(agentId)
  if (directRuntime) {
    const preset = directRuntime.presetIds?.[0] ?? directRuntime.runtimeId
    return presetFamilyOf(preset)[0]
  }
  const normalized = agentId.trim().toLowerCase()
  const presets = [...catalogedPresetIds()].sort((a, b) => b.length - a.length)
  for (const preset of presets) {
    const lower = preset.toLowerCase()
    if (
      normalized === lower ||
      normalized.startsWith(`${lower}-`) ||
      normalized.startsWith(`${lower}_`)
    ) {
      return presetFamilyOf(preset)[0]
    }
  }
  return undefined
}

type HandoffExternalAgentLike = Pick<
  ExternalAgentConfig,
  "id" | "metadata" | "protocol" | "transport" | "process"
>

async function resolveSourceHandoffEngine(
  session: ChatSession,
  externalAgents?: Readonly<Record<string, HandoffExternalAgentLike>>
): Promise<ResolvedSourceHandoffEngine> {
  const claudeCodeId = sidecarNativeId(session.engineSession, "claude-agent-sdk")
  const aiSdkId = sidecarNativeId(session.engineSession, "ai-sdk")
  const extLink = externalLink(session.engineSession)

  if (session.runtimeRef?.kind === "builtin") {
    const engine = session.runtimeRef.engine
    return {
      sourceRuntime: engine === "claude-agent-sdk" ? "claude-code" : "ai-sdk",
      runtimeKind: "builtin",
      runtimeFamily: engine,
      ...(engine === "claude-agent-sdk" && claudeCodeId ? { nativeSessionId: claudeCodeId } : {}),
    }
  }

  const externalAgentId =
    session.runtimeRef?.kind === "external"
      ? session.runtimeRef.agentId
      : session.engineSession?.engine === "external"
        ? (session.engineSession.agentId ?? extLink?.agentId)
        : undefined
  if (externalAgentId) {
    let config: HandoffExternalAgentLike | undefined = externalAgents?.[externalAgentId]
    if (!config && !externalAgents) {
      try {
        const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
        config = useExternalAgentStore.getState().agents?.[externalAgentId]
      } catch {
        config = undefined
      }
    }
    const presetFromConfig = resolvePortableExternalRuntimeFamily(config)
    const presetFromImport = session.importRuntimeBinding?.presetId
      ? presetFamilyOf(session.importRuntimeBinding.presetId)[0]
      : undefined
    const family =
      presetFromConfig ?? presetFromImport ?? inferPortableExternalPreset(externalAgentId)
    return {
      sourceRuntime: family ?? "external",
      runtimeKind: "external",
      ...(family ? { runtimeFamily: family, presetId: family } : {}),
    }
  }

  if (session.runtimeRef?.kind === "host") {
    const presetFromImport = session.importRuntimeBinding?.presetId
      ? presetFamilyOf(session.importRuntimeBinding.presetId)[0]
      : undefined
    const family =
      presetFromImport ??
      (session.agentRuntimeId ? presetFamilyOf(session.agentRuntimeId)[0] : undefined)
    return family
      ? {
          sourceRuntime: family,
          runtimeKind: "external",
          runtimeFamily: family,
          presetId: family,
        }
      : { sourceRuntime: "cognia" }
  }

  if (session.agentRuntimeId) {
    const family = presetFamilyOf(session.agentRuntimeId)[0]
    return {
      sourceRuntime: session.agentRuntimeId,
      runtimeKind: "external",
      runtimeFamily: family,
      presetId: family,
    }
  }

  if (claudeCodeId || session.engineSession?.engine === "claude-agent-sdk") {
    return {
      sourceRuntime: "claude-code",
      runtimeKind: "builtin",
      runtimeFamily: "claude-agent-sdk",
      ...(claudeCodeId ? { nativeSessionId: claudeCodeId } : {}),
    }
  }

  if (aiSdkId || session.engineSession?.engine === "ai-sdk") {
    return {
      sourceRuntime: "ai-sdk",
      runtimeKind: "builtin",
      runtimeFamily: "ai-sdk",
    }
  }

  return { sourceRuntime: "cognia" }
}

/** Snapshot a local chat session, attachments, goals, and plans into a handoff offer frame. */
export async function buildThreadHandoffOffer(
  session: ChatSession,
  target: ThreadHandoffTarget,
  now = Date.now(),
  dependencies: {
    messages?: readonly UIMessage[]
    deployments?: Awaited<ReturnType<typeof listDeploymentProfiles>>
    goals?: readonly Goal[]
    plans?: readonly AgentPlan[]
    externalAgents?: Readonly<Record<string, ExternalAgentConfig>>
    ticketId?: string
    /** The checkout the working copy became on the target (ADR-0224). */
    codeCheckout?: { checkoutId: string }
    /** Local source directory anchored on the source ticket only for Git return (L1). */
    sourceWorkingDir?: string
    /** Absent for a device that mirrors this one's workspaces: the same ids mean the same there. */
    workspace?: HandoffWorkspace
  } = {}
): Promise<ThreadHandoffOfferFrame> {
  if (session.collaboration) {
    throw new Error("thread_handoff_shared_session_requires_executor_transfer")
  }
  const sourceEngine = await resolveSourceHandoffEngine(session, dependencies.externalAgents)
  let snapshotGuard: OfferThreadHandoffGuard | undefined
  let messages: readonly UIMessage[]
  if (dependencies.messages) {
    messages = dependencies.messages
  } else {
    // Capture the session's transcriptRevision and stored message rows in ONE
    // read transaction so `offerThreadHandoff` can verify nothing changed before
    // freezing the source.
    const db = getDb()
    const captured = await db.transaction("r", db.sessions, db.messages, async () => {
      const liveSession = await db.sessions.get(session.id)
      const rows = await db.messages
        .where("[sessionId+createdAt]")
        .between([session.id, Dexie.minKey], [session.id, Dexie.maxKey])
        .toArray()
      return { liveSession, rows }
    })
    snapshotGuard = {
      ...(captured.liveSession
        ? { expectedTranscriptRevision: captured.liveSession.transcriptRevision ?? 0 }
        : {}),
      expectedMessageFingerprint: computeStoredMessagesFingerprint(captured.rows),
    }
    messages = await listMessages(session.id)
  }
  const [deployments, nativeGoals, nativePlans] = await Promise.all([
    dependencies.deployments ? Promise.resolve(dependencies.deployments) : listDeploymentProfiles(),
    dependencies.goals
      ? Promise.resolve(dependencies.goals)
      : listGoalsBySession(session.id).catch(() => [] as Goal[]),
    dependencies.plans
      ? Promise.resolve(dependencies.plans)
      : listPlansBySession(session.id).catch(() => [] as AgentPlan[]),
  ])
  const activeMessages = messages.filter((message) => !isContextClearedMessage(message))
  const normalized = await Promise.all(
    activeMessages.map(async (message) => {
      const normalized = await normalizeMessageMedia(message)
      const portable = await personalMessageForCopy(
        getDb(),
        {
          ...normalized,
          metadata: normalized.metadata as Record<string, unknown> | undefined,
          sessionId: session.id,
          createdAt:
            typeof (normalized.metadata as { createdAt?: unknown } | undefined)?.createdAt ===
            "number"
              ? (normalized.metadata as { createdAt: number }).createdAt
              : now,
        },
        session
      )
      return portable
    })
  )
  const conversion = conversationToCanonical(
    {
      session,
      messages: normalized.map((message) => ({
        ...message,
        sessionId: session.id,
        createdAt: now,
        metadata: message.metadata as Record<string, unknown> | undefined,
      })),
    },
    { sourceRuntime: sourceEngine.sourceRuntime, importFidelity: "structured" }
  )
  if (conversion.loss.losses.length > 0) {
    throw new Error(
      `thread_handoff_unsupported_content:${conversion.loss.losses.map((loss) => loss.path).join(",")}`
    )
  }
  const turns = conversion.session.turns
  const attachments = await buildThreadHandoffAttachments(turns, session.id)
  const digest = computeSequenceDigest(turns)
  const selectedDeployment = selectHandoffDeployment(
    deployments,
    session.providerOverride,
    session.model
  )
  const providerRefs = selectedDeployment
    ? [selectedDeployment.providerRef, selectedDeployment.id]
    : session.providerOverride
      ? [session.providerOverride]
      : []
  const credentialProfileRefs = selectedDeployment?.credentialProfileRef
    ? [credentialRefId(selectedDeployment.credentialProfileRef)]
    : []
  const ticketId = dependencies.ticketId ?? crypto.randomUUID()
  const createdAt = new Date(session.createdAt ?? now).toISOString()
  const updatedAt = new Date(session.updatedAt ?? now).toISOString()

  // Carry portable historical state (tasks/plans/goals/checkpoints/history/interAgentMessages)
  // while excluding permissions and recordedEvents so historical allow grants never cross hosts.
  const importedHistory = pickPortableHistoricalState(session.importCanonicalState)
  const mergedGoalsById = new Map<string, CanonicalSessionGoal>()
  for (const goal of importedHistory.goals ?? []) mergedGoalsById.set(goal.goalId, goal)
  for (const goal of nativeGoals) {
    mergedGoalsById.set(goal.id, {
      goalId: goal.id,
      description: goal.safeObjective,
      status: mapGoalStatusToCanonical(goal.status),
      updatedAt: new Date(goal.updatedAt ?? goal.createdAt).toISOString(),
    })
  }
  const mergedPlansById = new Map<string, CanonicalSessionPlan>()
  for (const plan of importedHistory.plans ?? []) mergedPlansById.set(plan.planId, plan)
  for (const plan of nativePlans) {
    mergedPlansById.set(plan.id, {
      planId: plan.id,
      title: plan.title,
      status: mapPlanStatusToCanonical(plan.status),
      steps: plan.steps.map((step) => step.title),
      updatedAt: new Date(plan.updatedAt ?? plan.createdAt).toISOString(),
    })
  }
  const mergedGoals = [...mergedGoalsById.values()]
  const mergedPlans = [...mergedPlansById.values()]

  const runtimeBinding =
    sourceEngine.nativeSessionId || sourceEngine.presetId
      ? {
          ...(sourceEngine.nativeSessionId
            ? { nativeSessionId: sourceEngine.nativeSessionId }
            : {}),
          ...(sourceEngine.presetId ? { presetId: sourceEngine.presetId } : {}),
        }
      : undefined
  const envelope: CanonicalSession = {
    header: {
      canonicalVersion: 1,
      canonicalSessionId: `thread-handoff:${ticketId}`,
      sourceRuntime: sourceEngine.sourceRuntime,
      ...(runtimeBinding ? { runtimeBinding } : {}),
      title: session.title,
      createdAt,
      updatedAt,
      turnCount: turns.length,
      importFidelity: "structured",
      sequenceDigest: digest,
    },
    turns,
    ...(importedHistory.checkpoints ? { checkpoints: importedHistory.checkpoints } : {}),
    ...(importedHistory.tasks ? { tasks: importedHistory.tasks } : {}),
    ...(mergedPlans.length ? { plans: mergedPlans } : {}),
    ...(mergedGoals.length ? { goals: mergedGoals } : {}),
    ...(importedHistory.history ? { history: importedHistory.history } : {}),
    ...(importedHistory.interAgentMessages
      ? { interAgentMessages: importedHistory.interAgentMessages }
      : {}),
  }
  const seedTranscript = turns
    .filter((turn) => turn.metadata?.contextCleared !== true)
    .map(
      (turn) =>
        `${turn.role === "assistant" ? "Assistant" : turn.role === "user" ? "User" : "System"}: ${turn.text}`
    )
    .join("\n\n")
  // A prior lane's stored mode is not a requirement of this handoff.
  const lane = sourceEngine.runtimeFamily === "ai-sdk" ? "ai-sdk" : "claude-agent-sdk"
  const engineMode = supportedEngineModes(lane).find((mode) => mode === session.engineMode)
  const workspace = dependencies.workspace ?? { environment: carriedEnvironment(session) }
  const ticket: ThreadHandoffTicket = {
    ticketVersion: 1,
    ticketId,
    state: "preparing",
    role: "source",
    source: {
      hostRef: "local",
      kind: sourceHostKind(),
      sessionId: session.id,
      title: session.title,
      messageCount: turns.length,
    },
    target,
    transport: target.kind === "mobile" ? "companion" : "remote-host",
    project: {
      ...(session.projectId
        ? {
            sourceProjectId: session.projectId,
            workspaceRef: workspace.projectId ?? session.projectId,
            ...(workspace.environment ? { environment: workspace.environment } : {}),
          }
        : {}),
      ...(dependencies.sourceWorkingDir?.trim()
        ? { sourceWorkingDir: dependencies.sourceWorkingDir.trim() }
        : {}),
      ...(dependencies.codeCheckout ? { codeCheckout: dependencies.codeCheckout } : {}),
    },
    requirements: {
      capabilities: [
        "thread-handoff-v1",
        "thread-handoff-structured-v1",
        ...(engineMode === "minimal" ? ["ai-sdk-minimal-v1"] : []),
      ],
      hostOperations: [],
      providerRefs,
      models: session.model ? [session.model] : [],
      credentialProfileRefs,
      minProtocolVersion: 1,
    },
    continuation: {
      sourceRuntime: envelope.header.sourceRuntime,
      ...(sourceEngine.runtimeKind ? { runtimeKind: sourceEngine.runtimeKind } : {}),
      ...(sourceEngine.runtimeFamily ? { runtimeFamily: sourceEngine.runtimeFamily } : {}),
      ...(engineMode ? { engineMode } : {}),
      // A native id is provenance, not proof that the target owns its runtime state.
      fidelity: "contextual",
      sequenceDigest: digest,
      ...(seedTranscript ? { seedTranscript } : {}),
      ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
      ...(session.systemPrompt ? { systemPrompt: session.systemPrompt } : {}),
      ...(session.characterId ? { characterId: session.characterId } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(session.providerOverride ? { providerOverride: session.providerOverride } : {}),
    },
    attachments,
    pendingApprovals: [],
    history: [{ state: "preparing", at: now, actor: "local" }],
    createdAt: now,
    updatedAt: now,
    expiresAt: now + THREAD_HANDOFF_TTL_MS,
  }
  return { ticket, envelope, ...(snapshotGuard ? { snapshotGuard } : {}) }
}

/** Start a thread handoff to a mobile companion or remote host, freezing the source session on success. */
export async function startThreadHandoff(
  session: ChatSession,
  target: ThreadHandoffTarget,
  now = Date.now()
): Promise<ThreadHandoffTicket> {
  if (target.kind !== "mobile") return startRemoteThreadHandoff(session, target, now)
  for (let attempt = 0; ; attempt += 1) {
    const frame = await buildThreadHandoffOffer(session, target, now)
    // A mobile handoff transfers execution to the device itself, unlike a
    // Companion turn executed on its Host. Check before freezing the source.
    if (frame.ticket.continuation.engineMode === "minimal") {
      const device = await getPairedDevice(target.hostRef)
      if (!device?.capabilities?.includes("ai-sdk-minimal-v1")) {
        throw new Error("thread_handoff_ai_sdk_minimal_unsupported")
      }
    }
    try {
      const frozen = await offerThreadHandoff(frame.ticket, now, frame.snapshotGuard)
      await enqueueThreadHandoffOffer(frozen, frame.envelope, now)
      return frozen
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "thread_handoff_source_transcript_changed" &&
        attempt < MAX_TRANSCRIPT_FREEZE_RETRIES
      ) {
        continue
      }
      throw error
    }
  }
}

/**
 * Rebuild the path-free offer after the source was frozen but the durable
 * dispatch row could not be created. The digest check prevents retrying with
 * history that changed outside the write guard.
 */
export async function recoverThreadHandoffOffer(
  session: ChatSession,
  frozen: ThreadHandoffTicket,
  now = Date.now()
): Promise<void> {
  if (frozen.target.kind !== "mobile") {
    await startRemoteThreadHandoff(session, frozen.target, now)
    return
  }
  if (
    frozen.role !== "source" ||
    frozen.state !== "frozen" ||
    session.handoffLock?.ticketId !== frozen.ticketId
  ) {
    throw new Error("thread_handoff_offer_not_recoverable")
  }
  const frame = await buildThreadHandoffOffer(session, frozen.target, now, {
    ticketId: frozen.ticketId,
  })
  if (frame.envelope.header.sequenceDigest !== frozen.continuation.sequenceDigest) {
    throw new Error("thread_handoff_source_digest_changed")
  }
  await enqueueThreadHandoffOffer(frozen, frame.envelope, now)
}

/**
 * Continue a handoff that stopped halfway, from an explicit action.
 *
 * An offer past its deadline can no longer be accepted, so sending it again is
 * useless: it is called off and a new one is made. Before that deadline the
 * same offer goes out again, and the target recognises it by its ticket.
 */
export async function retryThreadHandoff(
  session: ChatSession,
  ticket: ThreadHandoffTicket,
  now = Date.now(),
  dependencies: Pick<RemoteThreadHandoffDependencies, "openTarget"> = {}
): Promise<void> {
  if (ticket.target.kind !== "mobile") {
    await startRemoteThreadHandoff(session, ticket.target, now, dependencies)
    return
  }
  if (ticket.expiresAt <= now) {
    await abortThreadHandoff({
      ticketId: ticket.ticketId,
      role: "source",
      at: now,
      peerDisposition: "unconfirmed",
    })
    await startThreadHandoff(await releasedSession(session.id), ticket.target, now)
    return
  }
  if (await requeueHostDispatch(ticket.ticketId, now)) return
  await recoverThreadHandoffOffer(session, ticket, now)
}

async function releasedSession(sessionId: string): Promise<ChatSession> {
  const session = await getDb().sessions.get(sessionId)
  if (!session) throw new Error("thread_handoff_source_session_not_found")
  return session
}

/** Thrown when only the person can decide: the target could not be asked. */
export const THREAD_HANDOFF_TARGET_UNCONFIRMED = "thread_handoff_target_unconfirmed"

/**
 * Make the conversation writable here again.
 *
 * The target is asked first: a copy it accepted is deleted there, and an offer
 * it has not accepted is recorded as called off, so a late acceptance finds a
 * closed ticket. A device that cannot be asked (a phone calls this computer,
 * never the reverse; a Host may be off) needs the person's `unconfirmed`, and
 * drops its read-only copy when it next compares notes.
 */
export async function withdrawThreadHandoff(
  ticketId: string,
  options: {
    unconfirmed?: boolean
    now?: number
    openTarget?: typeof openRemoteHostTarget
  } = {}
): Promise<ThreadHandoffTicket> {
  const source = await getThreadHandoffTicket(ticketId, "source")
  if (!source) throw new Error("thread_handoff_ticket_not_found")
  if (source.state === "committed") throw new Error("thread_handoff_already_moved")
  let disposition: ThreadHandoffPeerDisposition | undefined
  if (source.target.kind !== "mobile") {
    try {
      disposition = await releaseRemoteTarget(source, options.openTarget)
    } catch (error) {
      if (error instanceof Error && error.message === "thread_handoff_already_moved") throw error
    }
  }
  if (!disposition && !options.unconfirmed) throw new Error(THREAD_HANDOFF_TARGET_UNCONFIRMED)
  return abortThreadHandoff({
    ticketId,
    role: "source",
    at: options.now ?? Date.now(),
    peerDisposition: disposition ?? "unconfirmed",
  })
}

/** Ask a remote Host to give up its side of the ticket, and say what it had. */
async function releaseRemoteTarget(
  source: ThreadHandoffTicket,
  openTarget: typeof openRemoteHostTarget = openRemoteHostTarget
): Promise<Exclude<ThreadHandoffPeerDisposition, "unconfirmed">> {
  const remote = await openTarget(source.target.hostRef)
  try {
    return await releaseTarget(
      new ThreadHandoffClient({ call: (name, args) => remote.transport.call(name, args) }),
      source.ticketId
    )
  } finally {
    remote.close()
  }
}

async function releaseTarget(
  client: ThreadHandoffClient,
  ticketId: string
): Promise<Exclude<ThreadHandoffPeerDisposition, "unconfirmed">> {
  const target = await client.status(ticketId, "target")
  if (!target || target.state === "aborted") return "not-accepted"
  // Only a source commit makes a target committed, so the source moved on.
  if (target.state === "committed") throw new Error("thread_handoff_already_moved")
  const disposition = target.state === "accepted" ? "deleted" : "not-accepted"
  await client.abort(ticketId, "target", disposition)
  return disposition
}

/** How long a Host that was off when an offer was taken back is still asked to clean up. */
const WITHDRAWAL_SETTLE_WINDOW_MS = 7 * 24 * 60 * 60_000

/**
 * Finish withdrawals a remote Host could not be asked about at the time. The
 * source has been writable since; what may be left is a read-only copy there.
 */
export async function settleUnconfirmedWithdrawals(
  now = Date.now(),
  openTarget?: typeof openRemoteHostTarget
): Promise<number> {
  const open = await getDb()
    .threadHandoffTickets.filter(
      (ticket) =>
        ticket.role === "source" &&
        ticket.state === "aborted" &&
        ticket.target.kind !== "mobile" &&
        ticket.updatedAt > now - WITHDRAWAL_SETTLE_WINDOW_MS &&
        ticket.history.at(-1)?.note === "unconfirmed"
    )
    .toArray()
  let settled = 0
  for (const ticket of open) {
    try {
      const note = await releaseRemoteTarget(ticket, openTarget)
      await getDb().threadHandoffTickets.put({
        ...ticket,
        updatedAt: now,
        history: [...ticket.history, { state: "aborted", at: now, actor: "sweeper", note }],
      })
      settled += 1
    } catch {
      // Still away. Asked again on the next sweep, within the window above.
    }
  }
  return settled
}

export interface RemoteThreadHandoffDependencies {
  openTarget?: typeof openRemoteHostTarget
  /** Continue in the checkout the working copy became there (ADR-0224). */
  codeCheckout?: { checkoutId: string }
  /** Local source directory anchored on the source ticket only for Git return (L1). */
  sourceWorkingDir?: string
  /** What `planHandoffEnvironment` settled. */
  workspace?: HandoffWorkspace
  /**
   * An admin lease the caller already holds that covers
   * `thread_handoff_accept` and `thread_handoff_commit`, so continuing with
   * the code asks the host's owner once rather than twice.
   */
  adminLease?: string
}

/**
 * Run only from an explicit handoff/retry action: the target obtains its own
 * human consent.
 *
 * Everything that can refuse runs while the source is still writable: the
 * attachments are staged, the target checks what it was offered, and its owner
 * consents. Only then is the source frozen, on the condition that the
 * transcript is still the one that was checked.
 */
export async function startRemoteThreadHandoff(
  session: ChatSession,
  target: ThreadHandoffTarget,
  now = Date.now(),
  dependencies: RemoteThreadHandoffDependencies = {}
): Promise<ThreadHandoffTicket> {
  if (session.collaboration)
    throw new Error("thread_handoff_shared_session_requires_executor_transfer")
  const remote = await (dependencies.openTarget ?? openRemoteHostTarget)(target.hostRef)
  try {
    const client = new ThreadHandoffClient({
      call: (name, args) => remote.transport.call(name, args),
    })
    let heldLease = dependencies.adminLease
    const lease = async (operations: string[]): Promise<string> =>
      (heldLease ??= (await issueHostAdminLease(operations, 600, remote.transport)).token)

    let thread = session
    let source = session.handoffLock
      ? await getThreadHandoffTicket(session.handoffLock.ticketId, "source")
      : undefined
    if (
      session.handoffLock &&
      (!source ||
        source.target.hostRef !== target.hostRef ||
        !["frozen", "committed"].includes(source.state))
    ) {
      throw new Error("thread_handoff_offer_not_recoverable")
    }
    // A committed source never exports another transcript: retry only completes the target unlock.
    if (source?.state === "committed") {
      await client.commitTarget(
        source.ticketId,
        sourceProof(source),
        await lease(["thread_handoff_commit"])
      )
      return source
    }

    // Starting over with a new ticket keeps what was settled for the first one.
    const offered = source?.project
    const codeCheckout = dependencies.codeCheckout ?? offered?.codeCheckout
    const sourceWorkingDir = dependencies.sourceWorkingDir ?? offered?.sourceWorkingDir
    const workspace =
      dependencies.workspace ??
      (offered && { projectId: offered.workspaceRef, environment: offered.environment })
    const prepare = async (ticketId?: string) => {
      const frame = await buildThreadHandoffOffer(thread, target, now, {
        ...(ticketId ? { ticketId } : {}),
        ...(codeCheckout ? { codeCheckout } : {}),
        ...(sourceWorkingDir ? { sourceWorkingDir } : {}),
        ...(workspace ? { workspace } : {}),
      })
      // A legacy Host rejects the ticket itself before it can return a
      // preflight result.
      if (
        frame.ticket.continuation.engineMode === "minimal" &&
        !supportsHostFeatureOperation(
          remote.host.featureManifest,
          "session.state-sync",
          HOST_STATE_AI_SDK_MINIMAL_OPERATION
        )
      ) {
        throw new Error("thread_handoff_ai_sdk_minimal_unsupported")
      }
      return frame
    }
    // Uploads are content-addressed, so staging again after a lost response sends nothing twice.
    const stage = async (ticket: ThreadHandoffTicket): Promise<ThreadHandoffTicket> => {
      const addressed = {
        ...ticket,
        target: {
          ...ticket.target,
          sessionId: ticket.target.sessionId ?? `handoff-${ticket.ticketId}`,
        },
      }
      return {
        ...addressed,
        attachments: await stageRemoteThreadHandoffAttachments(addressed, remote.transport),
      }
    }

    let acceptedProof: AcceptedThreadHandoffProof | undefined
    let offer: { ticket: ThreadHandoffTicket; envelope: CanonicalSession } | undefined
    if (source) {
      const existing = await client.status(source.ticketId, "target")
      if (existing?.state === "committed") {
        throw new Error("thread_handoff_target_not_recoverable")
      }
      if (existing?.state === "accepted") {
        // It took over and the answer was lost. Finish; never import again.
        acceptedProof = {
          ticketId: existing.ticketId,
          state: "accepted",
          targetHostRef: existing.target.hostRef,
          targetSessionId: existing.target.sessionId!,
          sequenceDigest: existing.continuation.sequenceDigest,
        }
      } else if (existing?.state === "aborted" || source.expiresAt <= now) {
        // This ticket can no longer be accepted there. Close it on both sides
        // and start over with a new one.
        const peerDisposition = await releaseTarget(client, source.ticketId)
        await abortThreadHandoff({
          ticketId: source.ticketId,
          role: "source",
          at: now,
          peerDisposition,
        })
        thread = await releasedSession(session.id)
        source = undefined
      } else {
        const frame = await prepare(source.ticketId)
        if (source.continuation.sequenceDigest !== frame.envelope.header.sequenceDigest) {
          throw new Error("thread_handoff_source_digest_changed")
        }
        const staged = await stage(source)
        const preflight = await client.preflight(targetTicketOf(staged, target.hostRef, now))
        source = await updateFrozenSource(source.ticketId, {
          target: staged.target,
          attachments: staged.attachments,
          preflight,
        })
        if (!preflight.ok) throw new ThreadHandoffPreflightBlockedError(preflight)
        offer = { ticket: source, envelope: frame.envelope }
      }
    }
    if (!source) {
      for (let attempt = 0; ; attempt += 1) {
        const frame = await prepare()
        const staged = await stage(frame.ticket)
        const preflight = await client.preflight(targetTicketOf(staged, target.hostRef, now))
        if (!preflight.ok) throw new ThreadHandoffPreflightBlockedError(preflight)
        await lease(["thread_handoff_accept", "thread_handoff_commit"])
        try {
          source = await offerThreadHandoff({ ...staged, preflight }, now, frame.snapshotGuard)
          offer = { ticket: source, envelope: frame.envelope }
          break
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "thread_handoff_source_transcript_changed" &&
            attempt < MAX_TRANSCRIPT_FREEZE_RETRIES
          ) {
            continue
          }
          throw error
        }
      }
    }
    const token = await lease(["thread_handoff_accept", "thread_handoff_commit"])
    acceptedProof ??= (
      await client.accept(
        targetTicketOf(offer!.ticket, target.hostRef, now),
        offer!.envelope,
        token
      )
    ).proof
    let committed: Awaited<ReturnType<typeof commitThreadHandoff>>
    try {
      committed = await commitThreadHandoff({
        ticketId: source.ticketId,
        role: "source",
        acceptedProof,
      })
    } catch (error) {
      // Taken back while the target was accepting: its copy is not wanted.
      const current = await getThreadHandoffTicket(source.ticketId, "source")
      if (current?.state === "aborted") {
        await releaseTarget(client, source.ticketId).catch(() => undefined)
      }
      throw error
    }
    await client.commitTarget(source.ticketId, committed.proof as SourceCommitProof, token)
    return committed.ticket
  } finally {
    remote.close()
  }
}

async function updateFrozenSource(
  ticketId: string,
  patch: Pick<ThreadHandoffTicket, "target" | "attachments" | "preflight">
): Promise<ThreadHandoffTicket> {
  const db = getDb()
  return db.transaction("rw", db.threadHandoffTickets, async () => {
    const current = await getThreadHandoffTicket(ticketId, "source")
    if (!current || current.state !== "frozen")
      throw new Error("thread_handoff_offer_not_recoverable")
    const updated = { ...current, ...patch }
    await db.threadHandoffTickets.put(updated)
    return updated
  })
}
