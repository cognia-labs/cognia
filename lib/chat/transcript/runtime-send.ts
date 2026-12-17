import {
  runtimeFeaturePolicyKey,
  runtimeSurfaceDigest,
} from "@cognia/agent-contracts/session-operations"
import type { ChatSession, RuntimeSessionStatus, SendOptions } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import { timeDispatchSegment } from "@/lib/perf/app-timing"
import { getSession, updateEngineSession } from "@/lib/db/sessions"
import {
  rewindableConversations,
  sidecarEngineOfOptions,
  sidecarNativeId,
  sidecarVisibilityDigest,
  withSidecarVisibilityDigest,
  withoutSidecarConversation,
} from "@/lib/chat/engine-session"
import { listMessages } from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { selectVisibleMessages } from "@/stores/chat"
import { materializeMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { gateWorkbenchProviderPayload } from "@/lib/ai/provider-payload"
import { withReplyContextLines } from "@/lib/chat/reply-to"
import { invalidateTranscriptRuntime } from "./revision-events"
import {
  sessionControl,
  mcpRuntimeConfigurationMatches,
} from "@/lib/ai/agent/execution/sidecar-client"
import { renderBranchSeed } from "@/lib/chat/branch-session"
import {
  armRewindableStart,
  disarmRewindableStart,
  planNativeRewind,
} from "@/lib/chat/native-rewind"
import {
  isExternalAgentProviderId,
  isGatewaySessionLink,
} from "@/lib/ai/agent/external/session/session-models"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"

/** Prompt-derived context must still belong to the live Host audience. */
export async function assertPersonalContextReaders(
  sessionId: string,
  options: SendOptions,
  executionRunId?: string
): Promise<void> {
  if (options.personalContextReadersDigest === undefined) return
  const contextReaders = await preparePersonalHistory(sessionId, [], { executionRunId })
  if (options.personalContextReadersDigest === contextReaders.visibilityDigest) return
  await invalidateTranscriptRuntime(sessionId)
  throw new Error("personal_history_context_changed")
}

/** Rehydrate a replaced AI-SDK session from surviving canonical message parts. */
export async function buildAiSdkInitialConversation(
  messages: UIMessage[],
  currentMessageId: string | null,
  contentSafety?: SendOptions["contentSafety"],
  personalContext: { sessionId?: string; executionRunId?: string } = {}
): Promise<NonNullable<SendOptions["initialConversation"]>> {
  messages = (await preparePersonalHistory(personalContext.sessionId, messages, personalContext))
    .messages
  const currentIndex = messages.findIndex((message) => message.id === currentMessageId)
  const history = currentIndex < 0 ? messages : messages.slice(0, currentIndex)
  const materialized = await Promise.all(history.map(materializeMessageMedia))
  // Reuse the existing recursive provider gate for historical tool inputs and
  // outputs as well as prose. The IPC gate checks the converted result again.
  const gated = gateWorkbenchProviderPayload({
    content: "",
    messages: materialized,
    sendOptions: { contentSafety },
  })
  const { convertToModelMessages } = await import("ai")
  return await convertToModelMessages(gated.messages, { ignoreIncompleteToolCalls: true })
}

/**
 * Claude Code can resume `nativeId` from this send's directory and store. A
 * conversation it cannot find (another checkout, a cleared store) is rebuilt
 * from the transcript instead of failing the turn.
 */
async function claudeConversationExists(nativeId: string, options: SendOptions): Promise<boolean> {
  try {
    const { sessionApi } = await import("@/lib/ai/agent/execution/claude-session-api")
    const workspace = options.claudeAgentSdk?.sessionStore?.workspace
    const dir = workspace === undefined ? options.cwd : workspace
    const info = await sessionApi(
      "getSessionInfo",
      { sessionId: nativeId, ...(dir ? { dir } : {}) },
      {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.execution ? { execution: options.execution } : {}),
        ...(options.claudeAgentSdk ? { claudeAgentSdk: options.claudeAgentSdk } : {}),
      }
    )
    return info !== undefined && info !== null
  } catch {
    return false
  }
}

/** Caller must hold withTranscriptRuntimeLock through preparation and dispatch. */
export async function prepareTranscriptRuntimeSend(
  sessionId: string,
  options: SendOptions,
  preparation: {
    executionRunId?: string
    currentMessageId?: string | null
    replacesHistory?: boolean
    /**
     * The turn takes the thread back to before `currentMessageId` (an edit or
     * a regenerate). Claude Code then continues its own conversation cut after
     * the last kept reply when it can (`lib/chat/native-rewind.ts`), instead
     * of replaying the kept turns as text. Implies `replacesHistory`.
     */
    rewind?: boolean
    skipHydration?: boolean
    activeBranchByGroup?: ChatSession["activeBranchByGroup"]
  } = {}
): Promise<SendOptions> {
  const databaseName = getDb().name
  const assertDatabaseCurrent = () => {
    if (getDb().name !== databaseName) throw new Error("transcript_database_changed")
  }
  let session = await getSession(sessionId)
  assertDatabaseCurrent()
  const canonical = await timeDispatchSegment("history-read", () => listMessages(sessionId))
  assertDatabaseCurrent()
  const personalHistory = await preparePersonalHistory(
    sessionId,
    selectVisibleMessages(
      canonical,
      preparation.activeBranchByGroup ?? session?.activeBranchByGroup ?? {}
    ),
    { session, executionRunId: preparation.executionRunId }
  )
  assertDatabaseCurrent()
  const rail = sidecarEngineOfOptions(options)
  const usesAiSdk = !isExternalAgentProviderId(options.provider) && rail === "ai-sdk"
  /** The sidecar conversation this turn's rail would resume, re-read after every invalidation. */
  const nativeIdOf = (row: ChatSession | undefined) => sidecarNativeId(row?.engineSession, rail)
  const visibilityChanged =
    sidecarVisibilityDigest(session?.engineSession) !== personalHistory.visibilityDigest
  const visibilityRequiresRebuild =
    personalHistory.withheldMessageIds.length > 0 && visibilityChanged
  await assertPersonalContextReaders(sessionId, options, preparation.executionRunId)
  assertDatabaseCurrent()
  if (
    visibilityRequiresRebuild &&
    (nativeIdOf(session) || options.resumeSessionId || options.forkFromSessionId)
  ) {
    // A retained engine remembers more than its current transcript. Retire it
    // before publishing the new visibility identity, including after restart.
    await invalidateTranscriptRuntime(sessionId)
    assertDatabaseCurrent()
    session = await getSession(sessionId)
    assertDatabaseCurrent()
  }
  options = {
    ...options,
    personalVisibilityDigest: personalHistory.visibilityDigest,
    personalVisibilityHasWithheld: personalHistory.withheldMessageIds.length > 0,
    ...(visibilityRequiresRebuild
      ? {
          resumeSessionId: undefined,
          forkFromSessionId: undefined,
          expectedRuntimeSessionId: undefined,
        }
      : {}),
  }
  if (session && visibilityChanged) {
    await updateEngineSession(sessionId, (current) =>
      withSidecarVisibilityDigest(current, personalHistory.visibilityDigest, isGatewaySessionLink)
    )
    assertDatabaseCurrent()
  }
  let prepared = options
  let lostRetainedContext = false
  if (
    usesAiSdk &&
    !preparation.skipHydration &&
    session &&
    !mcpRuntimeConfigurationMatches(sessionId, options, session.engineSession?.generation)
  ) {
    // Reuse the existing durable engine-generation fence. Another window must
    // not mistake its stale credential map for proof about this replacement.
    await invalidateTranscriptRuntime(sessionId)
    assertDatabaseCurrent()
    session = await getSession(sessionId)
    assertDatabaseCurrent()
    lostRetainedContext = true
  }
  const protectedNativeResume =
    !isExternalAgentProviderId(options.provider) &&
    options.contentSafety?.injectionProtection === true &&
    Boolean(nativeIdOf(session) || options.resumeSessionId || options.forkFromSessionId)
  const replacesNativeHistory =
    !isExternalAgentProviderId(options.provider) && preparation.replacesHistory === true
  const turnMessageId =
    preparation.currentMessageId === undefined ? options.turnId : preparation.currentMessageId
  /**
   * Retire the runtime whose history this turn replaces. A rewind changes no
   * stored message, so the rewindable conversations stay true through it.
   */
  const fenceReplacedRuntime = () =>
    preparation.rewind === true
      ? invalidateTranscriptRuntime(sessionId, { rewind: true })
      : invalidateTranscriptRuntime(sessionId)
  /** An inbound message recalled while this turn was prepared must not reach the engine. */
  const assertTurnNotRecalled = () => {
    const recalled = (
      canonical.find((message) => message.id === turnMessageId)?.metadata as
        { deletedAt?: unknown } | undefined
    )?.deletedAt
    if (recalled !== undefined) throw new Error("inbound_message_recalled")
  }
  const nativeHasUnseededHistory =
    !nativeIdOf(session) &&
    !options.resumeSessionId &&
    !options.forkFromSessionId &&
    personalHistory.messages.some((message) => message.id !== turnMessageId)
  const turnIndex = personalHistory.messages.findIndex((message) => message.id === turnMessageId)
  /** What the engine is given of the thread before this turn, when the turn is in it. */
  const keptHistory = turnIndex < 0 ? undefined : personalHistory.messages.slice(0, turnIndex)
  /** The whole transcript reaches the engine: nothing kept from it, nothing withheld. */
  const holdsWholeTranscript =
    rail === "claude-agent-sdk" &&
    !isExternalAgentProviderId(options.provider) &&
    !preparation.skipHydration &&
    personalHistory.withheldMessageIds.length === 0
  // ADR-0268 P2.5: a rewind continues the Claude Code conversation that wrote
  // the last kept reply, cut right after it, when every kept reply came from
  // a conversation that held exactly this transcript.
  const rewindPoint =
    holdsWholeTranscript &&
    preparation.rewind === true &&
    replacesNativeHistory &&
    keptHistory !== undefined &&
    !session?.engineSession?.invalidated &&
    !visibilityRequiresRebuild &&
    options.contentSafety?.injectionProtection !== true
      ? planNativeRewind(keptHistory, rewindableConversations(session?.engineSession))
      : null
  const rewindReachable =
    rewindPoint !== null && (await claudeConversationExists(rewindPoint.sessionId, options))
  assertDatabaseCurrent()
  if (rewindPoint && rewindReachable) {
    assertTurnNotRecalled()
    // Fence the old runtime under a new generation, as any rewind does, but
    // keep the rewindable conversations: cutting one is how this continues.
    await invalidateTranscriptRuntime(sessionId, { rewind: true })
    assertDatabaseCurrent()
    session = await getSession(sessionId)
    assertDatabaseCurrent()
    prepared = {
      ...options,
      resumeSessionId: undefined,
      forkFromSessionId: rewindPoint.sessionId,
      initialConversation: undefined,
      claudeAgentSdk: {
        ...(options.claudeAgentSdk ?? { version: 1 }),
        resumeSessionAt: rewindPoint.entryId,
      },
    }
  } else if (
    !usesAiSdk &&
    !preparation.skipHydration &&
    (session?.engineSession?.invalidated ||
      protectedNativeResume ||
      visibilityRequiresRebuild ||
      replacesNativeHistory ||
      nativeHasUnseededHistory)
  ) {
    // Native SDK resume identities retain opaque pre-edit history. Start a
    // fresh query with the surviving, gated text transcript instead.
    if (replacesNativeHistory && !session?.engineSession?.invalidated) {
      await fenceReplacedRuntime()
      assertDatabaseCurrent()
      session = await getSession(sessionId)
      assertDatabaseCurrent()
    }
    assertTurnNotRecalled()
    const history = keptHistory ?? personalHistory.messages
    const gated = gateWorkbenchProviderPayload({
      content: "",
      messages: history,
      sendOptions: options,
    })
    const seed = renderBranchSeed(gated.messages).content
    await updateEngineSession(sessionId, withoutSidecarConversation)
    assertDatabaseCurrent()
    prepared = {
      ...options,
      resumeSessionId: undefined,
      forkFromSessionId: undefined,
      initialConversation:
        options.engineMode === "pure" && seed ? [{ role: "user", content: seed }] : undefined,
      appendSystemPrompt:
        options.engineMode === "pure"
          ? undefined
          : [options.appendSystemPrompt, seed ? `[Conversation history]\n\n${seed}` : ""]
              .filter(Boolean)
              .join("\n\n"),
    }
  }
  // The conversation this turn opens holds exactly the transcript when it is
  // a rewind's cut, or a start with nothing before it.
  if (
    holdsWholeTranscript &&
    ((rewindPoint && rewindReachable) ||
      (!prepared.resumeSessionId &&
        !prepared.forkFromSessionId &&
        keptHistory !== undefined &&
        !keptHistory.some((message) => message.role === "user" || message.role === "assistant")))
  ) {
    armRewindableStart(sessionId, options.turnId)
  } else {
    disarmRewindableStart(sessionId)
  }
  if (
    usesAiSdk &&
    !preparation.skipHydration &&
    nativeIdOf(session) &&
    !session?.engineSession?.invalidated &&
    !visibilityRequiresRebuild &&
    !preparation.replacesHistory
  ) {
    // A persisted SDK id is not evidence that its in-memory loop survived a
    // restart. Probe the existing control channel without reading full history.
    const runtime = await sessionControl<RuntimeSessionStatus>(sessionId, "runtimeStatus")
    assertDatabaseCurrent()
    if (
      runtime?.retained === true &&
      mcpRuntimeConfigurationMatches(sessionId, options, runtime.transcriptInvalidationId) &&
      runtime.runtimeAdapter === "ai-sdk" &&
      runtime.sdkSessionId === nativeIdOf(session) &&
      runtime.provider === options.provider &&
      runtime.cwd === options.cwd &&
      runtime.transcriptInvalidationId === session?.engineSession?.generation &&
      (personalHistory.withheldMessageIds.length === 0 ||
        runtime.personalVisibilityDigest === personalHistory.visibilityDigest) &&
      runtime.active === false &&
      runtime.featurePolicyKey === runtimeFeaturePolicyKey(options) &&
      runtime.surfaceDigest === runtimeSurfaceDigest(options)
    ) {
      return {
        ...options,
        initialConversation: undefined,
        expectedRuntimeSessionId: runtime.sdkSessionId,
        transcriptInvalidationId: session?.engineSession?.generation,
      }
    }
    lostRetainedContext = true
  }
  if (
    usesAiSdk &&
    !preparation.skipHydration &&
    (!nativeIdOf(session) ||
      session?.engineSession?.invalidated ||
      visibilityRequiresRebuild ||
      preparation.replacesHistory ||
      lostRetainedContext)
  ) {
    if (preparation.replacesHistory) {
      await fenceReplacedRuntime()
      assertDatabaseCurrent()
      session = await getSession(sessionId)
      assertDatabaseCurrent()
    }
    if (
      options.initialConversation === undefined ||
      session?.engineSession?.invalidated ||
      visibilityRequiresRebuild ||
      preparation.replacesHistory ||
      lostRetainedContext
    ) {
      assertTurnNotRecalled()
      const visible = withReplyContextLines(personalHistory.messages)
      prepared = {
        ...options,
        initialConversation: await buildAiSdkInitialConversation(
          visible,
          turnMessageId ?? null,
          options.contentSafety,
          { sessionId, executionRunId: preparation.executionRunId }
        ),
      }
    }
  }
  assertDatabaseCurrent()
  return {
    ...prepared,
    expectedRuntimeSessionId: undefined,
    transcriptInvalidationId: session?.engineSession?.generation,
  }
}
