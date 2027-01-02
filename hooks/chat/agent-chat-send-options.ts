"use client"

import { collectUnreadableAttachmentLabels } from "@/hooks/chat/router-fusion-chat-turn"
import { getGoalRuntime } from "@/lib/goal/runtime"
import { getLoopRuntime } from "@/lib/loop/runtime"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"
import { startDispatchSegment } from "@/lib/perf/app-timing"
import type { ResolvedAgentExecutionSpec } from "@cognia/agent-config-types/agent-execution"
import { useGitStore } from "@/stores/git/git-store"
import { primaryRootOf } from "@/lib/workspace/roots"
import { pendingRecoveryPhase } from "@/lib/usage/compaction-metrics"
import {
  buildSendTimeMentionCandidates,
  resolveTargetAgentId,
} from "@/lib/chat/mentions/agent-targets"
import {
  discoverMarkdownAgentTargets,
  mergeChatMentionTargets,
} from "@/lib/chat/mentions/markdown-agent-targets"
import { useProjectStore } from "@/stores/project/project-store"
import { resolveSessionWorkspace } from "@/lib/workspace/session-workspace"
import { allRootPaths } from "@/lib/workspace/roots"
import { resolveWorkspaceTrustForSend } from "@/lib/workspace/trust-gate"
import { decideSessionTierPin } from "@/lib/sandbox/pin-session-tier"
import { resolveSandboxEnabled } from "@/lib/sandbox/binding"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession, updateEngineSession, updateSession } from "@/lib/db/sessions"
import {
  externalLinks,
  sidecarVisibilityDigest,
  withLinkVisibilityDigest,
  withSidecarVisibilityDigest,
} from "@/lib/chat/engine-session"
import { listMessages } from "@/lib/db/messages"
import { tryBuildRetrievalVectorDeps } from "@/lib/retrieval/runtime"
import { tryBuildMemoryDeps } from "@/lib/memory/runtime/build-deps"
import { generateSafeEmbedding } from "@/lib/retrieval/safe-embedding"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { Character, ChatSession, SendOptions } from "@cognia/agent-config-types"
import type { ResolveLocalRunAdmission } from "@/lib/claude/build-options"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { selectComposerEphemeralSkillIds, useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { getSettings } from "@/lib/db/settings"
import { isHeadlessHost } from "@/lib/platform/detect"
import { resolveEffectiveRuntimeRef, sessionRuntimeRef } from "@/lib/agent/session-runtime-choice"
import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { isTauri } from "@/lib/tauri"
import { renderWorkingSetForCompaction } from "@/lib/chat/working-set"
import { loadCapturedCompactionCheckpoint } from "@/lib/rag/compaction-runtime"
import { renderCompactionCheckpointForRecovery } from "@/lib/rag/compaction-checkpoint"
import { inferBuiltInSkillIntents } from "@/lib/skills/intent-resolver"
import { readOnboardingRequest } from "@/lib/onboarding/request"
import { invalidateTranscriptRuntime } from "@/lib/chat/transcript/revision-events"
import {
  isExternalAgentProviderId,
  isGatewaySessionLink,
} from "@/lib/ai/agent/external/session/session-models"
import { buildCoherentSessionModelPatch } from "@/lib/ai/model-options"
import { estimateCJKTokenCount } from "@cognia/rag/cjk-tokenizer"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import {
  LOCAL_PERSON_RUN,
  recordAbsorbedRequester,
  resolveRunActingIdentity,
  type LocalPersonRun,
} from "@/lib/execution/acting-authority"
import { loggers } from "@cognia/logging"

const chatLog = loggers.chat

export {
  assertPersonalContextReaders,
  buildAiSdkInitialConversation,
  prepareTranscriptRuntimeSend,
} from "@/lib/chat/transcript/runtime-send"

/** A new reader cannot steer an engine that still remembers the old audience. */
export async function preparePersonalSteer(
  sessionId: string,
  localAuthorization?: LocalPersonRun,
  engine: { kind: "builtin" } | { kind: "external"; sessionId?: string } = { kind: "builtin" },
  executionRunId?: string
): Promise<boolean> {
  const identity = executionRunId
    ? await resolveRunActingIdentity(sessionId, executionRunId)
    : undefined
  if (localAuthorization === LOCAL_PERSON_RUN && identity?.rootRunId) {
    await recordAbsorbedRequester(identity.rootRunId, { kind: "local-person" })
  }
  const session = await getSession(sessionId)
  const filtered = await preparePersonalHistory(sessionId, await listMessages(sessionId), {
    session,
    executionRunId,
  })
  const retainedVisibilityDigest =
    engine.kind === "builtin"
      ? sidecarVisibilityDigest(session?.engineSession)
      : externalLinks(session?.engineSession).find(
          (link) => engine.sessionId !== undefined && link.nativeId === engine.sessionId
        )?.personalVisibilityDigest
  if (retainedVisibilityDigest === filtered.visibilityDigest) return true
  if (filtered.withheldMessageIds.length === 0) {
    if (session) {
      await updateEngineSession(sessionId, (current) =>
        engine.kind === "builtin"
          ? withSidecarVisibilityDigest(current, filtered.visibilityDigest, isGatewaySessionLink)
          : engine.sessionId !== undefined
            ? withLinkVisibilityDigest(current, engine.sessionId, filtered.visibilityDigest)
            : current
      )
    }
    return true
  }
  await invalidateTranscriptRuntime(sessionId)
  return false
}

export interface ChatTurnSkillIdentity {
  backgroundDeliveryId?: string
  runId: string
  turnId: string
  attemptId: string
}

/**
 * What an addressed turn (`lib/chat/turn-route/`) changes about THIS turn only.
 * Nothing here is written back to the session.
 */
export interface TurnSendOverrides {
  /** The lane the turn runs on, instead of the one the session names. */
  runtimeRef?: AgentRuntimeRef
  /**
   * Answer as this character — a Squad member's persona, synthesized by
   * `teammateToCharacter`. It replaces the session's own character, and its
   * system prompt replaces the session's for the turn: a persona that the
   * conversation's standing prompt could override would not be the member.
   */
  character?: Character
  /**
   * The character's own model wins this turn: the session's model and provider
   * pick step aside, and the model is handed down as the member override so no
   * agent-mode model can shadow it either.
   */
  clearSessionModel?: boolean
  /** One-off provider/model override for this turn only (never persisted). */
  modelOverride?: { providerId?: string; modelId: string }
  /** The `model:` of a slash command in this turn. An explicit override outranks it. */
  commandModel?: string
}

export function buildWorkingSetPostCompaction(
  phaseNumber: number | null,
  workingSet: ChatSession["workingSet"],
  checkpointInstructions = ""
): { phaseNumber: number; durableInstructions?: string } | undefined {
  if (phaseNumber === null) return undefined
  const workingSetInstructions = workingSet ? renderWorkingSetForCompaction(workingSet) : ""
  const durableInstructions = [checkpointInstructions.trim(), workingSetInstructions]
    .filter(Boolean)
    .join("\n\n")
  return {
    phaseNumber,
    ...(durableInstructions ? { durableInstructions } : {}),
  }
}

/**
 * The branch THIS TURN's checkout is on.
 *
 * The session's `executionContext` is authoritative: for a managed worktree
 * the branch was pinned when the binding was materialized. Failing that, the
 * session's own checkout root is queried directly — deliberately NOT the git
 * store's `status.branch`, which tracks the UI-active project and answers for
 * the wrong workspace when a background pane keeps streaming after a project
 * switch or a connector/scheduler leg runs with no UI focus at all. The store
 * is only consulted when it verifiably describes this turn's root.
 */
async function resolveMemoryBranch(
  session: ChatSession | null | undefined,
  turnProject: {
    roots?: import("@cognia/plugin-contract/types/workspace/index").WorkspaceRoot[]
  } | null
): Promise<string | undefined> {
  const context = session?.executionContext
  if (context?.branch) return context.branch
  const root =
    context?.worktreePath ||
    context?.projectRoot ||
    (turnProject ? primaryRootOf(turnProject)?.path : undefined)
  if (!root) return undefined
  const gitState = useGitStore.getState()
  if (gitState.rootDir === root) return gitState.status?.branch ?? undefined
  try {
    const { gitStatus } = await import("@/lib/git/commands")
    const status = await gitStatus(root)
    return status.branch || undefined
  } catch {
    // A root the git bridge cannot see (remote target off-Tauri, vanished
    // checkout) yields NO branch context — branch-restricted memories stay
    // out rather than leaking in under a guessed branch.
    return undefined
  }
}

export async function buildSendOptions(
  session: ChatSession | null | undefined,
  userMessage?: string,
  onResolvedExecutionSpec?: (spec: ResolvedAgentExecutionSpec) => void,
  turnIdentity?: ChatTurnSkillIdentity,
  /**
   * Non-text signals the caller already knows about the outgoing turn — the
   * routing classifier reads them as task hints. Currently attachment kinds
   * only; message count is derived here from the session's transcript.
   */
  routingHints?: {
    attachmentKinds?: Array<"image" | "audio" | "video" | "document">
    unreadableAttachmentLabels?: string[]
  },
  /**
   * The caller creates the Router + Fusion run before dispatch (ADR-0188). Only
   * the live chat controller does; a caller that hands the options straight to
   * `sendPrompt` must leave this unset, or its turn would ask the ledger about a
   * run nobody created.
   */
  dispatch?: {
    signal?: AbortSignal
    activeGoal?: import("@cognia/plugin-contract/types/goal").Goal | null
    /** Accepted Host run; never inferred from the session or client labels. */
    executionRunId?: string
    /** Route first; the controller admits a row only for a local turn. */
    deferExecutionRun?: boolean
    onLocalRunAdmission?: (finalize: ResolveLocalRunAdmission) => void
    projectThreadPhase?: "preflight" | "direct"
    localAuthorization?: import("@/lib/execution/acting-authority").LocalPersonRun
    routerFusionSurface?: "chat"
    /**
     * The turn will be handed to the HostState host rather than dispatched
     * here. Host-state sends are never sealed or stamped (ADR-0188); an
     * explicit cascade or panel is still resolved, and runs in this window.
     */
    hostState?: boolean
    /**
     * A person typed this turn into THIS app's chat pane, where a built-in
     * skill's approval dialog is shown. Only the live chat controller sets it.
     * Turns relayed from a paired phone (`host-state-service`,
     * `use-remote-session-stream`) leave it unset: their user cannot see the
     * desktop dialog, so a schedule write would wait out its timeout.
     */
    interactive?: boolean
    /** Isolated immediate send: do not attach draft referenced paths or ephemeral skills (#03). */
    isolated?: boolean
    /** What an unattended turn may use (`AgentChatSendCallOptions.unattended`). */
    capabilityGrants?: readonly import("@cognia/agent-config-types/agent-capability-grant").AgentCapabilityGrantV1[]
    compositionOverride?: ChatSession["composition"]
  },
  /** An addressed turn's lane and persona. See {@link TurnSendOverrides}. */
  overrides?: TurnSendOverrides
): Promise<SendOptions> {
  // The Headless brain has no renderer to hydrate the settings store.
  const appSettings = isHeadlessHost() ? await getSettings() : useSettingsStore.getState().settings
  const rawRuntimeRef = overrides?.runtimeRef ?? sessionRuntimeRef(session)
  const runtimeRef = resolveEffectiveRuntimeRef(rawRuntimeRef, {
    explicitThreadChoice: Boolean(overrides?.runtimeRef || session?.runtimeRef),
  })
  const externalRuntimeId =
    runtimeRef.kind === "external"
      ? runtimeRef.agentId
      : runtimeRef.kind === "host"
        ? runtimeRef.configId
        : undefined
  // The composer keeps @-referenced files/folders in the chat store. Hand
  // them to resolveSendOptions so each turn announces the directories the
  // SDK's Read tool may need.
  const referencedPaths = dispatch?.isolated
    ? []
    : useChatStore.getState().referencedPaths.map((r) => ({ absolute: r.absolute, isDir: r.isDir }))

  // The workspace THIS TURN runs in. Resolved from the session's own
  // `projectId` first and only then from the UI-active workspace — the two
  // diverge whenever the conversation list spans workspaces, a background pane
  // keeps streaming after the user switches, or the turn has no UI focus at all
  // (connector / scheduler legs). Resolving against the active workspace in
  // those cases sends the turn against another project's roots. Everything
  // downstream — cwd, allRootPaths, workspace trust, additionalDirectories,
  // project RAG — reads this one value.
  const projectState = useProjectStore.getState()
  const turnProject = resolveSessionWorkspace(
    session,
    projectState.projects,
    projectState.activeProjectId
  )

  // `@agent` single-turn routing: resolve the first @-mentioned subagent in the
  // message to its dispatcher id. `resolveSendOptions` only honours it when the
  // id is actually registered in this turn's agent map (membership guard), so a
  // stale / unknown mention is harmless here. The target list unions the
  // reactive subagents with on-disk markdown agents (`.cognia/agents/*.md`) —
  // the SAME projection the composer `@` picker shows — so a picked markdown
  // handle (handle === id === the `opts.agents` key) actually routes. Discovery
  // is cached (3s) and returns `[]` off-Tauri, so this stays cheap.
  let targetAgentId: string | undefined
  if (userMessage) {
    const markdownTargets = await discoverMarkdownAgentTargets({
      cwd: session?.workingDir ?? undefined,
      roots: turnProject ? allRootPaths(turnProject) : [],
      includeNonPicker: true,
    })
    const mentionTargets = mergeChatMentionTargets(
      buildSendTimeMentionCandidates(),
      markdownTargets
    )
    targetAgentId = resolveTargetAgentId(userMessage, mentionTargets) ?? undefined
  }

  // Workspace Trust: the Host's verdict on the turn's roots (ADR-0040,
  // 2026-11-24 amendment). An untrusted workspace runs in Restricted Mode
  // (disk/host tools denied by `resolveSendOptions`), and the sidecar asks the
  // Host again at every mutating tool call, whatever this send declared.
  const workspaceTrust = await resolveWorkspaceTrustForSend(turnProject)

  // The turn's character, resolved ONCE. Both the tier pin below and
  // `resolveSendOptions` need it, and each used to load it for itself — two
  // Dexie reads per send for one row. Handed down as `ctx.character`, which
  // `resolveSendOptions` already accepts precisely so a caller that has it can
  // skip the lookup.
  // `resolveCharacterById`, not `getCharacter`: it falls through to the
  // plugin-overlay pack registry for a synthetic `cognia-pack:` id, which is
  // the same reader `resolveSendOptions` uses. The plain Dexie read answered
  // nothing for a pack-bound session, so the pin saw no character tier at all.
  const turnCharacter =
    overrides?.character ??
    (session?.characterId
      ? ((await resolveCharacterById(session.characterId).catch(() => undefined)) ?? null)
      : null)
  // The session as THIS turn sees it. A persona turn drops the session's own
  // system prompt (it outranks the character's in `resolveSendOptions`), a
  // member with its own model drops the session's model and provider pick, and
  // a one-off retry modelOverride swaps only this turn's model/provider.
  // A copy: the row itself is never touched.
  const turnModelOverridePatch: Partial<ChatSession> = (() => {
    const mo = overrides?.modelOverride
    const nextModel = mo?.modelId ?? overrides?.commandModel
    if (!session || !nextModel) return {}
    if (mo?.providerId === "external" || isExternalAgentProviderId(mo?.providerId)) return {}
    return buildCoherentSessionModelPatch({
      nextModel,
      nextProvider: mo?.providerId,
      session,
      settings: appSettings,
      inheritedProvider: turnCharacter?.providerId,
      keepsProviderOfUnlisted: !mo,
    })
  })()
  const turnSession: ChatSession | null | undefined =
    session && (overrides?.character || turnModelOverridePatch.model)
      ? {
          ...session,
          ...(overrides?.character ? { systemPrompt: undefined } : {}),
          ...(overrides?.clearSessionModel
            ? { model: undefined, providerOverride: undefined }
            : {}),
          ...turnModelOverridePatch,
        }
      : session

  // Freeze the sandbox tier onto the session the first time it runs sandboxed.
  // The ladder is re-read every send and nothing else writes the session's own
  // tier, so without this a conversation follows `AppSettings.sandboxTier`
  // forever and can lose isolation because of a setting changed elsewhere.
  // BOTH halves go through `lib/sandbox/binding.ts` — `resolveSandboxEnabled`
  // for the switch and `resolveSandboxSessionBinding` for the tier — so this
  // cannot drift from what `resolveSendOptions` binds with. Best-effort: a
  // failed pin must never block a send.
  //
  // Not for a persona turn: the pin is a durable write to the conversation, and
  // one turn answered as a Squad member must not freeze the conversation to
  // that member's sandbox settings.
  if (session?.id && !overrides?.character) {
    try {
      const pin = decideSessionTierPin({
        sandboxEnabled: resolveSandboxEnabled({
          session: { sandboxEnabled: session.sandboxEnabled },
          character: { sandboxEnabled: turnCharacter?.sandboxEnabled },
          appSettings: { sandboxDefaultEnabled: appSettings?.sandboxDefaultEnabled },
        }),
        followsDefault: session.sandboxTierFollowsDefault,
        inputs: {
          session: { sandboxTier: session.sandboxTier },
          character: { sandboxTier: turnCharacter?.sandboxTier },
          appSettings: { sandboxTier: appSettings?.sandboxTier },
        },
      })
      if (pin.pin) await updateSession(session.id, { sandboxTier: pin.tier })
    } catch (err) {
      chatLog.warn("buildSendOptions: sandbox tier pin failed", { error: err })
    }
  }

  // Twin runtime injection: when the user has populated the runtime config
  // (vector store + embedding API key) and the message is a plain string,
  // hand resolveSendOptions the deps so it can call applyTwinContext for
  // any twin-bound character. resolveSendOptions itself decides whether to
  // run the injection based on `character.twinId`.
  const twinHandshake = userMessage?.trim() ? await tryBuildRetrievalVectorDeps() : undefined

  // Embed the user message ONCE per turn (when twin deps exist) so the twin RAG
  // leg and the memory recall leg share one query vector instead of embedding
  // the same text twice. Memory's vector backend shares the twin embedding model
  // (resolveMemoryBackend), so the vector is valid for both. Best-effort — on
  // failure the resolver falls back to per-leg embedding.
  let turnEmbedding: number[] | undefined
  if (twinHandshake && userMessage?.trim()) {
    try {
      turnEmbedding = (
        await generateSafeEmbedding(userMessage, {
          profileId: "chat-shared",
          purpose: "query",
          embedding: twinHandshake.embedding,
          vectorBackend: twinHandshake.vectorBackend ?? "native",
        })
      ).embedding
    } catch {
      turnEmbedding = undefined
    }
  }

  // Long-term memory: build the read-runtime deps when memory is enabled and
  // the turn carries a user message. `resolveSendOptions` decides (per its own
  // enabled/temporary gate) whether to actually recall + inject.
  const memoryHandshake = userMessage?.trim()
    ? await tryBuildMemoryDeps(resolveMemoryConfig(appSettings?.memory), twinHandshake)
    : undefined

  // Per-message ephemeral skills attached via the composer's SkillPicker.
  // These are unioned with character.skillIds in resolveSendOptions and
  // cleared after the send dispatches.
  //
  // Keyed by THIS session, matching where the picker writes them: the bare
  // top-level field is the FOCUSED conversation, so a send from an unfocused
  // split pane attached the other pane's skills and never its own.
  const ephemeralSkillIds = dispatch?.isolated
    ? []
    : (selectComposerEphemeralSkillIds(useChatStore.getState(), session?.id ?? null) ?? [])
  const onboardingRequest = session?.id ? readOnboardingRequest(session.id) : null
  const onboardingIntent =
    onboardingRequest && onboardingRequest.state !== "succeeded"
      ? `onboarding.${onboardingRequest.cardId}`
      : undefined
  const skillIntents = [
    ...inferBuiltInSkillIntents(userMessage),
    ...(onboardingIntent ? [onboardingIntent] : []),
  ]

  // ADR-0019 — when this session has an active goal, hand it to the resolver
  // so the goal's `<objective>` system section is appended to this turn. The
  // resolver only injects when `status === "active"`, so a paused goal (e.g.
  // after the user typed a fresh message) is correctly skipped.
  const activeGoal =
    dispatch?.activeGoal !== undefined
      ? dispatch.activeGoal
      : session?.id
        ? ((await getGoalRuntime().getActiveGoalForSession(session.id)) ?? null)
        : null

  // ADR-0045 — same contract for an EXECUTING plan: hand it to the resolver so
  // `appendPlanContext` appends the plan's checklist + current-step callout to
  // this turn. `getExecutingPlanForSession` already filters by status, and the
  // resolver re-checks, so a paused / awaiting-approval plan never injects.
  // Lazy import (like the other plan touchpoints in this file) keeps the plan
  // runtime + its Dexie tables off the eager module graph; best-effort, since a
  // read hiccup must not block the send.
  let activePlan: AgentPlan | null = null
  try {
    if (session?.id) {
      const { getPlanRuntime } = await import("@/lib/agent/plan/runtime")
      activePlan = (await getPlanRuntime().getExecutingPlanForSession(session.id)) ?? null
    }
  } catch {
    activePlan = null
  }

  // When a `/loop` run is driving this session, flag it so the surface-aware
  // goal/loop guidance skill activates (parallel to `activeGoal` above; the
  // loop has no per-turn Dexie context block of its own). Best-effort.
  let activeLoop = false
  try {
    activeLoop = session?.id
      ? Boolean(await getLoopRuntime().getActiveLoopForSession(session.id))
      : false
  } catch {
    activeLoop = false
  }

  // One-shot post-compaction recovery: if a compaction boundary just landed and
  // no assistant turn has followed it yet, this upcoming turn is the first of a
  // new context phase — re-inject the recovery preamble. Stateless (derived from
  // the transcript), so it fires exactly once per boundary.
  const chatState = useChatStore.getState()
  const sessionMessages = session?.id
    ? chatState.activeSessionId === session.id
      ? chatState.messages
      : (chatState.sessions[session.id]?.messages ?? [])
    : chatState.messages
  const recoveryPhase = pendingRecoveryPhase(sessionMessages)
  const recoveryBoundaryId =
    recoveryPhase === null
      ? undefined
      : [...sessionMessages]
          .reverse()
          .find(
            (message) =>
              message.role === "system" &&
              (message.parts[0] as { type?: string } | undefined)?.type === "compact-boundary"
          )?.id
  let checkpointInstructions = ""
  if (recoveryBoundaryId && session?.id) {
    try {
      const checkpoint = await loadCapturedCompactionCheckpoint(recoveryBoundaryId, session.id)
      if (checkpoint) checkpointInstructions = renderCompactionCheckpointForRecovery(checkpoint)
    } catch {
      // Locked Vault and corrupt/missing checkpoints never downgrade to plaintext.
    }
  }
  const postCompaction = buildWorkingSetPostCompaction(
    recoveryPhase,
    session?.workingSet,
    checkpointInstructions
  )
  const memoryBranch = await resolveMemoryBranch(session, turnProject)
  const primaryRoot = turnProject ? primaryRootOf(turnProject)?.path : undefined
  const referencedMemoryPath =
    primaryRoot && referencedPaths
      ? referencedPaths
          .map((item) => item.absolute)
          .find((absolute) => absolute === primaryRoot || absolute.startsWith(`${primaryRoot}/`))
      : undefined
  const memoryPath =
    referencedMemoryPath && primaryRoot
      ? referencedMemoryPath.slice(primaryRoot.length).replace(/^\/+/, "") || undefined
      : undefined

  const turnRunId = turnIdentity?.runId || dispatch?.executionRunId || undefined
  let credentialContext: PersonalCredentialContext = turnRunId
    ? { ...(session ? { sessionId: session.id } : {}), executionRunId: turnRunId }
    : dispatch?.localAuthorization
      ? { localAuthorization: dispatch.localAuthorization }
      : session
        ? { sessionId: session.id, executionRunId: "" }
        : {}
  if (turnRunId && dispatch?.localAuthorization === LOCAL_PERSON_RUN) {
    if (session?.projectThread?.parentExecutionRunId) {
      // Typed threads retain direct-person credentials while their authority
      // and reader identity remain those of the admitted child row.
      credentialContext = { localAuthorization: dispatch.localAuthorization }
    } else {
      try {
        const { getExecutionRun } = await import("@/lib/db/execution-runs")
        if (!(await getExecutionRun(turnRunId))) {
          credentialContext = { localAuthorization: dispatch.localAuthorization }
        }
      } catch {
        // A failed read cannot prove that the row has not been admitted already.
      }
    }
  }
  // External runtimes that cannot mount `RendererToolHost` (Host-routed lanes
  // or external agents without native/equivalent MCP support) cannot call
  // `load_skill` / `load_skill_resource`; degrade to bounded `"full"` rendering
  // so no dangling progressive-loader catalog is injected.
  let skillRenderMode: "hybrid" | "full" = "hybrid"
  let officialExternal =
    runtimeRef.kind === "external" &&
    isCodexAppServerProtocol(useExternalAgentStore.getState().agents[runtimeRef.agentId]?.protocol)
  if (runtimeRef.kind === "host") {
    skillRenderMode = "full"
  } else if (runtimeRef.kind === "external") {
    try {
      const [{ getExternalAgentManager }, { buildDeclaredCapabilityProfile }] = await Promise.all([
        import("@/lib/ai/agent/external/manager"),
        import("@/lib/ai/agent/external/capability/capability-profile"),
      ])
      const manager = getExternalAgentManager()
      const agentConfig = manager.getAgent(runtimeRef.agentId)?.config
      if (agentConfig) officialExternal = isCodexAppServerProtocol(agentConfig.protocol)
      const profile =
        manager.getAgentCapabilityProfile(runtimeRef.agentId, session?.id) ??
        (agentConfig
          ? buildDeclaredCapabilityProfile({ protocol: agentConfig.protocol })
          : undefined)
      const mcpLevel = profile?.effective.mcp.level
      if (mcpLevel !== "native" && mcpLevel !== "equivalent") {
        skillRenderMode = "full"
      }
    } catch {
      // Best-effort: if the external manager isn't loaded yet, keep hybrid.
    }
  }

  const endResolveTiming = startDispatchSegment("resolve-send-options")
  const { resolveSendOptions } = await import("@/lib/claude/build-options")
  return resolveSendOptions({
    signal: dispatch?.signal,
    // Only a turn typed in this chat pane can answer a built-in skill's
    // approval dialog; see `dispatch.interactive`.
    interactiveChat: dispatch?.interactive === true,
    ...(turnRunId &&
    dispatch?.interactive &&
    dispatch.deferExecutionRun &&
    !dispatch.hostState &&
    !session?.projectThread?.parentExecutionRunId &&
    credentialContext.localAuthorization === LOCAL_PERSON_RUN
      ? { onLocalRunAdmission: dispatch.onLocalRunAdmission }
      : {}),
    ...(dispatch?.compositionOverride
      ? { compositionSelection: dispatch.compositionOverride }
      : officialExternal
        ? { agentMode: null }
        : {}),
    personalCredentialContext: {
      ...credentialContext,
      externalEngine: Boolean(externalRuntimeId),
    },
    postCompaction,
    session: turnSession,
    ...(turnModelOverridePatch.model
      ? {
          turnModel: {
            model: turnModelOverridePatch.model,
            provider: turnModelOverridePatch.providerOverride,
          },
        }
      : {}),
    character: turnCharacter,
    ...(overrides?.clearSessionModel && turnCharacter?.model
      ? {
          memberOverride: {
            characterId: turnCharacter.id,
            modelOverride: turnCharacter.model,
            providerOverride: turnCharacter.providerId,
          },
        }
      : {}),
    appSettings,
    activeProject: turnProject,
    workspaceRestricted: workspaceTrust.restricted,
    trustedWorkspaceRoots: workspaceTrust.trustedRoots,
    referencedPaths,
    targetAgentId,
    memoryBranch,
    memoryPath,
    // The twin and the turn's retrieval search by keyword without a vector
    // leg; with one, they share its store client and the turn's embedding.
    ...(twinHandshake ? { twinDeps: twinHandshake } : {}),
    twinUserMessage: userMessage?.trim() ? userMessage : undefined,
    memoryDeps: memoryHandshake,
    memoryUserMessage: memoryHandshake ? userMessage : undefined,
    // Workspace knowledge and the agent's knowledge bases, under the retrieval
    // settings' one budget; the retrieval module decides what this turn reads.
    retrievalUserMessage: userMessage?.trim() ? userMessage : undefined,
    precomputedQueryEmbedding: turnEmbedding,
    // Routing context-window pre-check input (B4): always pass the raw user
    // message (unlike twin/memory it needs no handshake gate). Attachment
    // kinds and transcript depth ride along as task hints for the local
    // classifier — `messageCount` counts what is already on the transcript,
    // not the outgoing turn. A turn with only attachments (an image and no
    // typed text) still carries its kinds: an image implies vision, and
    // Router + Fusion must see it to refuse or skip a text-only cascade/panel.
    routingContextHint:
      userMessage ||
      routingHints?.attachmentKinds?.length ||
      routingHints?.unreadableAttachmentLabels?.length
        ? (() => {
            const historyText = sessionMessages
              .flatMap((message) =>
                (message.parts ?? []).flatMap((part) =>
                  part.type === "text" && typeof part.text === "string" ? [part.text] : []
                )
              )
              .join("\n")
            const estimatedHistoryTokens =
              historyText.length > 0 ? estimateCJKTokenCount(historyText) : 0
            const unreadableLabels = [
              ...(routingHints?.unreadableAttachmentLabels ?? []),
              ...collectUnreadableAttachmentLabels(sessionMessages),
            ]
            return {
              ...(userMessage ? { promptText: userMessage } : {}),
              ...(routingHints?.attachmentKinds?.length
                ? { attachmentKinds: routingHints.attachmentKinds }
                : {}),
              ...(unreadableLabels.length > 0
                ? { unreadableAttachmentLabels: unreadableLabels }
                : {}),
              messageCount: sessionMessages.length,
              ...(estimatedHistoryTokens > 0 ? { estimatedHistoryTokens } : {}),
            }
          })()
        : undefined,
    routingSurface: "chat",
    ...(dispatch?.capabilityGrants ? { capabilityGrants: dispatch.capabilityGrants } : {}),
    // The local chat run is answered over IPC on desktop and in-process by
    // standalone AI SDK chat. A paired browser does not own the Host's run.
    ...(dispatch?.routerFusionSurface === "chat" &&
    (isTauri() ||
      (runtimeRef.kind === "builtin" && runtimeRef.engine === "ai-sdk" && isStandaloneChatMode()))
      ? {
          routerFusionSurface: "chat" as const,
          ...(dispatch.hostState ? { routerFusionHostState: true } : {}),
        }
      : {}),
    ephemeralSkillIds,
    skillIntents,
    requestScopedSkillIds:
      onboardingRequest && onboardingRequest.state !== "succeeded"
        ? [onboardingRequest.skillId]
        : undefined,
    skillRenderMode,
    activeGoal,
    activePlan,
    activeLoop,
    // Open this turn's agent-trace ROOT span here (one mint per turn). The hook
    // owns `endSpan` (result / error branches of `handleEvent`, keyed off the
    // cached `sendOptions.spanId`). The inline `startSpan` fallback below stays
    // only for the `opts`-bypass path (retry / loop) where buildSendOptions —
    // and thus this resolver — is skipped.
    emitTrace: true,
    traceSurface: "chat",
    turnId: turnIdentity?.turnId,
    backgroundDeliveryId: turnIdentity?.backgroundDeliveryId,
    ...(dispatch?.projectThreadPhase ? { projectThreadPhase: dispatch.projectThreadPhase } : {}),
    ...(dispatch?.deferExecutionRun
      ? {
          deferredExecutionRun: {
            ...(session?.projectThread?.parentExecutionRunId
              ? { parentRunId: session.projectThread.parentExecutionRunId }
              : {}),
          },
        }
      : {}),
    executionIdentity:
      turnRunId !== undefined
        ? {
            sessionId: session?.id ?? "",
            runId: turnRunId,
            ...(turnIdentity
              ? { turnId: turnIdentity.turnId, attemptId: turnIdentity.attemptId }
              : {}),
          }
        : undefined,
    onResolvedExecutionSpec,
    // The lane this turn will actually take, so the frozen execution spec and
    // the agent trace stop naming a sidecar runtime for a turn dispatched to an
    // external agent. An addressed turn hands its lane in (`overrides`) — the
    // same value the send path dispatches on; every other turn reads the
    // session's lane from its row, which is what the send path takes too. A
    // built-in lane names its engine: the model's provider never picks it.
    ...(externalRuntimeId ? { externalRuntimeId } : {}),
    ...(runtimeRef.kind === "builtin" ? { engine: runtimeRef.engine } : {}),
  }).finally(endResolveTiming)
}
