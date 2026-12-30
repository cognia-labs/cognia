/**
 * Host Brain automated turn runner for external-harness sessions
 * (ADR-0249 §6, ADR-0224 A7, ADR-0268 §7).
 *
 * Unlike builtin turns (which dispatch to the sidecar and settle via
 * `terminal-events.ts`), external-harness turns run through
 * `ExternalAgentManager.execute` (local `external` or admitted & mounted `host`
 * config). This runner gives Host Brain the complete autonomous turn lifecycle:
 *
 *   1. Admit & mount a `host` external config (releasing its lease in `finally`),
 *      or reuse the local `external` agent.
 *   2. Bind `FrozenExecutionContext.externalDispatch` (never `sendOptions`, so
 *      the builtin sidecar outbox never replays it via `sendPrompt`) and mark
 *      the work submission started.
 *   3. Enforce the 4-layer persistent unattended permission stack:
 *        - Layer 1: session's resolved permissionMode clamped by RunAuthorityV1
 *          (never carrying `LOCAL_PERSON_RUN`).
 *        - Layer 2: sandbox autonomy + remembered rules + Auto-Review classifier
 *          (`runAutoModeForTool`).
 *        - Layer 3: durable 30-minute approval park (`createUnattendedPark`)
 *          pushing `run://approval-pending` to wake a paired phone / Cockpit,
 *          resuming the external process in place on approval.
 *        - Layer 4: graceful `needs_approval` / denial via
 *          `createUnattendedPermissionResponder` on expiry or human refusal.
 *   4. Persist the assistant reply into `messages`, update `engineSession` /
 *      `remoteExternalOwners`, book token usage, settle the work submission,
 *      and emit `emitHostExternalTurnEnded(sessionId)` so `runtime-brain.ts`
 *      drains any further queued background results.
 */

import type { UIMessage } from "ai"
import type { AppSettings, ChatSession, SendOptions } from "@cognia/agent-config-types"
import type { WorkReceiptV1 } from "@cognia/agent-config-types/work-submission"
import type {
  AcpPermissionRequest,
  AcpPermissionResponse,
  ExternalAgentResult,
  ExternalAgentTokenUsage,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { FrozenExternalDispatchContext } from "@/lib/work-submission/service"
import type { HostExternalSession, HostSessionRuntimeResolution } from "./host-session-runtime"
import { hydrateAgentConfig } from "@/stores/agent/external-agent-store/selectors"
import type { StoredExternalAgentConfig } from "@/stores/agent/external-agent-store/types"
import { emitHostExternalTurnEnded } from "@/lib/ai/agent/external/session/external-turn-events"
import { pickPermissionOptionId } from "@/lib/ai/agent/external/session/chat-decision-bridge"
import {
  createUnattendedPark,
  UNATTENDED_PARK_TTL_MS,
  type UnattendedPark,
} from "@/lib/ai/agent/execution/permissions/unattended-park"
import {
  createUnattendedPermissionResponder,
  NEEDS_APPROVAL_STATUS,
} from "@/lib/ai/agent/execution/permissions/unattended-responder"
import { runAutoModeForTool } from "@/lib/ai/agent/execution/permissions/auto-mode-runner"
import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"

export type HostExternalTarget = Extract<
  HostSessionRuntimeResolution,
  { kind: "external" | "host" }
>

export interface HostExternalTurnInput {
  session: ChatSession
  target: HostExternalTarget
  text: string
  messageId: string
  receipt: WorkReceiptV1
  options: SendOptions
}

export interface HostExternalTurnDeps {
  bindContext: (input: {
    runId: string
    context: { cwd?: string; projectId?: string; externalDispatch: FrozenExternalDispatchContext }
  }) => Promise<unknown>
  markStarted: (runId: string) => Promise<unknown>
  /** Seal this turn's own submission; `false` when it was sealed already or could not be. */
  settleTurn: (input: {
    runId: string
    outcome: "completed" | "failed" | "cancelled"
    errorCode?: string
    /** Runs in the same transaction as the seal. */
    writeTranscript?: () => Promise<void>
  }) => Promise<boolean>
  admitHostConfig: (input: {
    runId: string
    stamp: { configId: string; revision: string; lifecycleGeneration: number }
  }) => Promise<
    | {
        ok: true
        run: {
          runId: string
          record: { configId: string; revision: string }
          config: StoredExternalAgentConfig
        }
      }
    | { ok: false; refusal: unknown }
  >
  releaseHostConfig: (runId: string) => Promise<void>
  mountHostConfig: (
    configId: string,
    revision: string,
    config: import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentConfig
  ) => Promise<string>
  placeAgent: (
    agentId: string,
    workingDirectory: string | undefined,
    context?: import("@/lib/sandbox/host-agent-placement").DispatchedAgentContext
  ) => Promise<unknown>
  executeExternal: (
    agentId: string,
    prompt: string,
    options: Record<string, unknown>
  ) => Promise<ExternalAgentResult>
  readSettings: () => Promise<AppSettings | null | undefined>
  runAutoMode: typeof runAutoModeForTool
  createPark: (options: Parameters<typeof createUnattendedPark>[0]) => UnattendedPark
  writeAssistantRow: (sessionId: string, row: UIMessage) => Promise<void>
  updateExternalLink: (
    sessionId: string,
    agentId: string,
    externalSessionId: string,
    hostRevision?: string,
    previousSessionId?: string
  ) => Promise<void>
  recordUsage: (input: {
    sessionId: string
    messageId: string
    usage: ExternalAgentTokenUsage
    /** The session the turn ran in: a gateway task link says who paid. */
    externalSessionId?: string
    model?: string
    agentId: string
    projectId?: string
    durationMs?: number
    at: number
  }) => Promise<void>
  emitTurnEnded: (sessionId: string) => void
  now: () => number
  newMessageId: () => string
}

async function defaultDeps(): Promise<HostExternalTurnDeps> {
  const [
    chatAdapter,
    { getExternalAgentManager },
    { admitExternalAgentRun, releaseExternalAgentRun },
    { mountHostConfigAgent },
    { placeDispatchedAgent },
    { commitMessageDelta },
    { updateEngineSession },
    { externalLinks, withExternalConversation },
    { recordExternalAgentUsage },
    { externalAgentProviderId, isGatewaySessionLink, rememberGatewaySession },
    { getSettings },
    { getDb },
  ] = await Promise.all([
    import("@/lib/work-submission/chat-adapter"),
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/ai/agent/external/policy/run-admission"),
    import("@/lib/ai/agent/external/config/host-config-mount"),
    import("@/lib/sandbox/host-agent-placement"),
    import("@/lib/db/messages"),
    import("@/lib/db/sessions"),
    import("@/lib/chat/engine-session"),
    import("@/lib/db/session-usage"),
    import("@/lib/ai/agent/external/session/session-models"),
    import("@/lib/db/settings"),
    import("@/lib/db/schema"),
  ])
  const manager = getExternalAgentManager()
  return {
    bindContext: (input) => chatAdapter.bindChatTurnContext(input),
    markStarted: (runId) => chatAdapter.markChatTurnStarted(runId),
    settleTurn: (input) => chatAdapter.settleChatTurn(input),
    admitHostConfig: ({ runId, stamp }) => admitExternalAgentRun(runId, stamp),
    releaseHostConfig: (runId) => releaseExternalAgentRun(runId),
    mountHostConfig: (configId, revision, config) =>
      mountHostConfigAgent(manager, configId, revision, config),
    placeAgent: (agentId, cwd, ctx) => placeDispatchedAgent(agentId, cwd, manager, ctx),
    executeExternal: (agentId, prompt, options) => manager.execute(agentId, prompt, options),
    readSettings: () => getSettings().catch(() => undefined),
    runAutoMode: runAutoModeForTool,
    createPark: createUnattendedPark,
    writeAssistantRow: (sessionId, row) => commitMessageDelta(sessionId, { upserts: [row] }),
    updateExternalLink: async (sessionId, agentId, nativeId, hostRevision, previousSessionId) => {
      const db = getDb()
      await db.transaction("rw", db.sessions, async () => {
        await updateEngineSession(sessionId, (current) => {
          const link = externalLinks(current).find(
            (entry) => entry.agentId === agentId && entry.nativeId === nativeId
          ) ?? { agentId, nativeId }
          const { sessions } = rememberGatewaySession(current, link)
          return withExternalConversation(current, link, sessions)
        })
        if (hostRevision === undefined) return
        await db.sessions
          .where("id")
          .equals(sessionId)
          .modify((row: HostExternalSession) => {
            const owners = (row.remoteExternalOwners ??= {})
            const key = `${agentId}:${nativeId}`
            // A wake has no caller identity. Keep the paired owner even if the
            // harness rotates its session id, without replacing an existing owner.
            const previous = previousSessionId
              ? owners[`${agentId}:${previousSessionId}`]
              : undefined
            owners[key] = {
              ...(owners[key] ?? previous),
              revision: hostRevision,
              updatedAt: Date.now(),
            }
          })
      })
    },
    recordUsage: async (input) => {
      await recordExternalAgentUsage({
        sessionId: input.sessionId,
        messageId: input.messageId,
        usage: input.usage,
        ...(input.model ? { model: input.model } : {}),
        payer: isGatewaySessionLink(input.externalSessionId) ? "cognia" : "agent",
        providerId: externalAgentProviderId(input.agentId),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        at: input.at,
      })
    },
    emitTurnEnded: emitHostExternalTurnEnded,
    now: Date.now,
    newMessageId: () => `assistant:${crypto.randomUUID()}`,
  }
}

/**
 * Run one automated background-delivery turn on an external harness owned by
 * this Host Brain, persisting its reply and settling its work submission.
 */
export async function runHostExternalAutomatedTurn(
  input: HostExternalTurnInput,
  overrides: Partial<HostExternalTurnDeps> = {}
): Promise<void> {
  const deps = { ...(await defaultDeps()), ...overrides }

  const { session, target, text, receipt, options } = input
  const startedAt = deps.now()
  const workingDirectory = options.cwd ?? session.workingDir
  const targetId = target.kind === "host" ? target.configId : target.agentId

  await deps.bindContext({
    runId: receipt.runId,
    context: {
      ...(workingDirectory ? { cwd: workingDirectory } : {}),
      ...(session.projectId ? { projectId: session.projectId } : {}),
      externalDispatch: {
        kind: target.kind,
        targetId,
        ...(target.externalSessionId ? { externalSessionId: target.externalSessionId } : {}),
        ...(target.kind === "host" ? { configRevision: target.revision } : {}),
        ...(workingDirectory ? { workingDirectory } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { reasoningEffort: options.effort } : {}),
        automatedTurnProducer: "background-result",
      },
    },
  })
  await deps.markStarted(receipt.runId)

  let leasedHostRun = false
  let settled = false
  let park: UnattendedPark | undefined
  let ending: Pick<Parameters<HostExternalTurnDeps["settleTurn"]>[0], "outcome" | "errorCode"> = {
    outcome: "failed",
    errorCode: "external_turn_failed",
  }
  let parkSummary: string | undefined

  try {
    let agentId = targetId
    let hostRevision: string | undefined
    if (target.kind === "host") {
      const admitted = await deps.admitHostConfig({
        runId: receipt.runId,
        stamp: {
          configId: target.configId,
          revision: target.revision,
          lifecycleGeneration: target.lifecycleGeneration,
        },
      })
      if (!admitted.ok) {
        ending = { outcome: "failed", errorCode: "host_config_admission_refused" }
        throw new Error(`host external config ${target.configId} refused admission`)
      }
      leasedHostRun = true
      hostRevision = admitted.run.record.revision
      agentId = await deps.mountHostConfig(
        target.configId,
        admitted.run.record.revision,
        hydrateAgentConfig(admitted.run.config)
      )
    }

    await deps.placeAgent(agentId, workingDirectory, {
      ...(session.projectId ? { projectId: session.projectId } : {}),
      ...(session.executionContext?.environment
        ? { environment: session.executionContext.environment }
        : {}),
      ...(session.executionContext?.projectRoot
        ? { projectPath: session.executionContext.projectRoot }
        : {}),
    })

    const settings = await deps.readSettings()
    park = deps.createPark({
      origin: "background-wake",
      sessionId: session.id,
      label: session.title ? `Background wake: ${session.title}` : `Background wake: ${session.id}`,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      existingRunId: receipt.runId,
      ttlMs: UNATTENDED_PARK_TTL_MS,
    })
    const responder = createUnattendedPermissionResponder("background wake", { park })

    const onPermissionRequest = async (
      request: AcpPermissionRequest
    ): Promise<AcpPermissionResponse> => {
      const id = request.requestId ?? request.id
      const toolName = request.toolInfo?.name ?? request.title ?? "unknown"
      const rawInput = request.rawInput ?? {}

      // Layer 2: remembered command rules + Auto-Review classifier.
      const autoDecision = await deps
        .runAutoMode({
          toolName,
          input: rawInput,
          settings,
          client: null,
          cwd: workingDirectory,
          contextKey: session.id,
        })
        .catch(() => null)
      if (autoDecision?.decision === "allow") {
        const optionId = pickPermissionOptionId("allow", request.options)
        return {
          requestId: id,
          granted: true,
          ...(optionId ? { optionId } : {}),
          scope: "once",
        }
      }
      if (autoDecision?.decision === "deny") {
        const optionId = pickPermissionOptionId("deny", request.options)
        return {
          requestId: id,
          granted: false,
          ...(optionId ? { optionId } : {}),
          reason: autoDecision.reason,
        }
      }

      // Layer 3 & 4: durable 30m approval park + push notification to paired
      // phone/Cockpit, falling back to `needs_approval` on timeout or denial.
      const decision = await responder.onPermissionRequest({
        type: "permission_request",
        sessionId: session.id,
        requestId: id,
        toolUseID: request.toolCallId ?? id,
        toolName,
        input: rawInput,
      })
      if (decision.decision === "allow") {
        const optionId = pickPermissionOptionId("allow", request.options)
        return {
          requestId: id,
          granted: true,
          ...(optionId ? { optionId } : {}),
          scope: "once",
        }
      }
      const optionId = pickPermissionOptionId("deny", request.options)
      return {
        requestId: id,
        granted: false,
        ...(optionId ? { optionId } : {}),
        reason: decision.message,
      }
    }

    // AGT13: preserve the session's resolved permission & sandbox ceiling on
    // background external wakes so unattended turns cannot escape session caps.
    const { getResolvedPermissionCeiling } =
      await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
    const sessionCeiling = getResolvedPermissionCeiling(session.id)
    const result = await deps.executeExternal(
      agentId,
      text,
      bindPersonalEgressOptions(
        {
          ...(target.externalSessionId ? { sessionId: target.externalSessionId } : {}),
          ...(workingDirectory ? { workingDirectory } : {}),
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { reasoningEffort: options.effort } : {}),
          ...(sessionCeiling ? { permissionCeiling: sessionCeiling } : {}),
          onPermissionRequest,
        },
        { sessionId: session.id, executionRunId: receipt.runId }
      )
    )

    const completedAt = deps.now()
    const assistantId = deps.newMessageId()
    const assistantRow: UIMessage | undefined = result.finalResponse?.trim()
      ? {
          id: assistantId,
          role: "assistant",
          parts: [
            { type: "text", text: result.finalResponse, state: "done" },
          ] as UIMessage["parts"],
          metadata: {
            run: {
              providerId: "external",
              startedAt,
              completedAt,
              ...(options.model ? { modelId: options.model } : {}),
              ...(responder.needsApproval() ? { finishReason: NEEDS_APPROVAL_STATUS } : {}),
            },
            externalAgent: { agentId },
          },
        }
      : undefined
    const nextSessionId = result.sessionId ?? target.externalSessionId
    const writeTranscript = async () => {
      if (assistantRow) await deps.writeAssistantRow(session.id, assistantRow)
      if (nextSessionId) {
        await deps.updateExternalLink(
          session.id,
          target.kind === "host" ? target.configId : agentId,
          nextSessionId,
          hostRevision,
          target.externalSessionId
        )
      }
    }
    if (result.tokenUsage) {
      await deps
        .recordUsage({
          sessionId: session.id,
          messageId: assistantId,
          usage: result.tokenUsage,
          ...(nextSessionId ? { externalSessionId: nextSessionId } : {}),
          ...(options.model ? { model: options.model } : {}),
          agentId,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          durationMs: result.duration,
          at: completedAt,
        })
        .catch(() => undefined)
    }

    if (!result.success) {
      parkSummary = result.error ?? "External background wake failed"
    } else if (responder.needsApproval()) {
      parkSummary = `${NEEDS_APPROVAL_STATUS}: ${responder.deniedToolNames().join(", ")}`
    }
    const ended: typeof ending = result.success
      ? { outcome: "completed" }
      : {
          outcome: "failed",
          errorCode: responder.needsApproval()
            ? NEEDS_APPROVAL_STATUS
            : (result.errorCode ?? "external_turn_failed"),
        }
    if (!(await deps.settleTurn({ runId: receipt.runId, ...ended, writeTranscript }))) {
      // Someone else ended this submission meanwhile (a Stop, a restart's
      // recovery), and that outcome stands. What the agent did is still kept.
      await writeTranscript()
      await deps.settleTurn({ runId: receipt.runId, ...ended })
    }
    ending = ended
    settled = true
  } finally {
    if (!settled) {
      await deps.settleTurn({ runId: receipt.runId, ...ending }).catch(() => undefined)
    }
    await park?.finish(ending.outcome, parkSummary).catch(() => undefined)
    if (leasedHostRun) {
      await deps.releaseHostConfig(receipt.runId).catch(() => undefined)
    }
    deps.emitTurnEnded(session.id)
  }
}
