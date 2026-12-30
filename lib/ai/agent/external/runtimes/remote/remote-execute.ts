/**
 * Run a host-owned external agent from the Composer, with the same contract as
 * running a local one.
 *
 * The chat controller's external branch is written against one call —
 * `executeOnExternalAgent(prompt, { onEvent })` returning an
 * `ExternalAgentResult` — and everything downstream of it (the ADR-0127
 * coalescer, `applyExternalAgentEventToParts`, the approval and elicitation
 * routing, the failure and fallback paths) hangs off that shape. So this
 * module presents exactly that shape over the remote plane instead of adding a
 * second branch. A remote turn is not a different product, and the branch that
 * renders it should not know which side of the wire the agent is on.
 *
 * The two things it must do that the local path gets for free:
 *
 *   - **Subscribe before starting.** The host begins streaming the moment it
 *     accepts, so a subscription opened after the RPC returns would miss the
 *     opening frames.
 *   - **Assemble the result.** The local manager settles it while it drives the
 *     adapter; here the terminal frame carries what the Host settled, and the
 *     same reading of the event stream fills in for a Host that sends none.
 */

import { createTurnAccumulator } from "@cognia/agent-runtime-kit/turn-accumulator"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { assertExternalAgentContentSafety } from "../../policy/outbound-prompt-pii"
import {
  assertCodeAdoptionDatabaseScope,
  captureCodeAdoptionDatabaseScope,
  isCodeAdoptionDatabaseScopeCurrent,
  type CodeAdoptionDatabaseScope,
} from "@/lib/code-adoption/persist"
import { captureTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import type { TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import type {
  AcpMcpServerConfig,
  ExternalAgentCogniaModelBinding,
  ExternalAgentEvent,
  ExternalAgentImageContent,
  ExternalAgentResult,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { ExternalAgentConfigStamp } from "@/types/agent/external-agent-config-store"
import type { ExecutionOrigin } from "@/types/execution/origin"

import {
  RemoteRunStopUnconfirmedError,
  cancelRemoteExternalTurn,
  clearPendingRemoteRun,
  markPendingRemoteRunUnknown,
  queryRemoteExternalRunStatus,
  recordPendingRemoteRun,
  stageRemoteRunAttachments,
  startRemoteExternalTurn,
  subscribeRemoteExternalRun,
  whenRemoteRunChannelSubscribed,
  type RemoteRunAttachment,
} from "./remote-run-client"
import {
  remoteDecisionId,
  type RefusedRunPlace,
  type RemoteRunWorkspace,
  type RemoteRunFrame,
} from "./remote-run-service"
import {
  HostCogniaModelUpdateRequiredError,
  HostConfigTargetError,
  HostConfigsUnsupportedError,
  HostSessionResetUpdateRequiredError,
  hostSupportsAttachmentTurns,
  hostSupportsCogniaModelTurns,
  hostSupportsSessionResetTurns,
} from "./remote-host-configs"
import { recordReportedAgentModelSurface } from "../../capability/model-surface-cache"
import { hostConfigCatalogMountIsLocal } from "../../config/host-config-mount"
import type { RunRecord } from "./run-record"
import {
  resolveExternalAgentModels,
  resolveExternalAgentThinking,
  seededModelSurface,
} from "../../session/session-models"

export interface RemoteExecuteOptions {
  /** Abandon this client's ownership; this is not proof of a remote stop. */
  signal?: AbortSignal
  onControlLost?: (error?: unknown) => void
  onReconnected?: () => void
  /** Caller-side content admission before the paired-host handover. */
  contentSafety?: { injectionProtection: boolean }
  systemPrompt?: string
  allowedTools?: string[]
  /** Caller-local MCP servers require a reverse tool transport the paired host does not expose. */
  mcpServers?: AcpMcpServerConfig[]
  /**
   * Run on a Cognia provider/model through the Host's gateway, using the
   * Host's credentials. Omitted inherits the Host configuration; `null`
   * explicitly selects the agent's native models; a binding selects Cognia.
   */
  cogniaModel?: ExternalAgentCogniaModelBinding | null
  /**
   * Who caused the turn (ADR-0248). `person` for a person's own send: the Host
   * holds the agent as theirs while it runs, so a sandbox it starts queues
   * ahead of automation (ADR-0269 §4). Absent is derived.
   */
  executionOrigin?: ExecutionOrigin
  /** Which host configuration, at which revision and readiness generation. */
  stamp: ExternalAgentConfigStamp
  /** The chat session the frames are addressed to. */
  chatSessionId: string
  /** Resume a session this chat already established on the host. */
  externalSessionId?: string
  /**
   * Run on a fresh agent session. Refused with
   * {@link HostSessionResetUpdateRequiredError} on a Host that cannot start
   * one, never sent without it.
   */
  resetExternalSession?: boolean
  /** Called immediately before `startRemoteExternalTurn` hits the wire. */
  onDispatching?: (origin: TaskWorkspaceOrigin) => void
  /** Admission acknowledged by the Host; a refusal never consumes a reset. */
  onStarted?: () => void
  /**
   * Registers the run's pinned cancel function once subscribed so Stop /
   * closeSession can await cancellation on the live pinned target without
   * double-sending or firing before dispatch (R-09, P2-5). It resolves when
   * the run was never dispatched, was told to stop or is over, and rejects
   * when the Host could not be reached or cannot say.
   */
  onCancelHandle?: (cancel: () => Promise<void>) => void
  /** The model this conversation picked, replayed onto the host's session. */
  model?: string
  /** The composer's thinking level, in the app's vocabulary. */
  reasoningEffort?: string
  onEvent?: (event: ExternalAgentEvent) => void
  /**
   * A frame arrived out of order. Surfaced so the caller can say the transcript
   * is incomplete rather than render a hole as if nothing were missing.
   */
  onGap?: (expected: number, received: number) => void
  /**
   * The turn's images (`ExternalAgentManager.resolvePromptAttachments` runs on
   * the Host, against its own agent). Staged on the Host before the turn
   * starts.
   */
  attachments?: ExternalAgentImageContent[]
  /**
   * Some or all of `attachments` did not reach the agent: the Host's verdict
   * (`agent`, `model`), a ref that no longer resolved there or could not be
   * staged (`upload`), or a Host too old to take images (`host`). The turn
   * still runs, on its text.
   */
  onAttachmentsWithheld?: (withheld: RemoteAttachmentsWithheld) => void
  /** The Host could not offer Cognia's own tools, so the turn runs without them. */
  onToolsUnavailable?: () => void
  /**
   * Lets the Host keep this turn (`prepareRunRecord`). Read right before the
   * turn is sent, so it holds what the page has stored by then.
   */
  record?: () => Promise<RunRecord | undefined>
  /** Injected in tests. */
  newRunId?: () => string
  /** Immutable turn identity allocated by the caller before the remote stream starts. */
  workspaceCapture?: {
    runId: number
    assistantMessageId: string
    userMessageId?: string | null
    origin?: TaskWorkspaceOrigin
  }
}

export interface RemoteAttachmentsWithheld {
  reason: "agent" | "model" | "upload" | "host"
  /** The model with no vision, for `model`. */
  model?: string
}

export type RemoteExternalAgentResult = ExternalAgentResult & {
  runId: string
  /**
   * `incomplete`: the Host completed the turn, but frames of it never reached
   * this client, so the reply shown is missing parts of what the agent did.
   */
  failureReason?: "control_lost" | "owner_aborted" | "incomplete"
  /** Frames of the turn that never arrived, when any did not. */
  missingFrames?: number
  /** The source Host's ledger identities. The client must bind their originating Host. */
  workspace?: RemoteRunWorkspace
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
  /** The Host started no agent for the turn. `error` says why, in the Host's words. */
  refused?: { place?: RefusedRunPlace }
}

/** The chat-side id for a question this run is blocked on. */
export function remoteApprovalDecisionId(runId: string, responseRequestId: string): string {
  return remoteDecisionId(runId, responseRequestId)
}

/** Gateway task sessions (`gatewaySessionId` in `config/gateway-task`). */
const GATEWAY_SESSION_PREFIX = "cognia-gateway:"

/** Client ownership expires after 60 s of lost control, never as stop proof. */
export const REMOTE_RUN_CONTROL_LOST_TIMEOUT_MS = 60_000

/** A client ownership deadline, shared by Composer and bound-Host capture. */
export function createRemoteRunControlLossGuard(handlers: {
  onGiveUp(): void
  onControlLost?: (error?: unknown) => void
  onReconnected?: () => void
}) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  return {
    onControlLost(error?: unknown) {
      if (disposed || timer) return
      timer = setTimeout(() => {
        timer = undefined
        if (!disposed) handlers.onGiveUp()
      }, REMOTE_RUN_CONTROL_LOST_TIMEOUT_MS)
      handlers.onControlLost?.(error)
    },
    onReconnected() {
      if (disposed || !timer) return
      clearTimeout(timer)
      timer = undefined
      handlers.onReconnected?.()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      timer = undefined
    },
  }
}

/**
 * Keep the Host's report of the session's models for the composer's picker.
 *
 * The Host sends the session's options at the end of every turn (see
 * `reportSessionModels` in the run service). This client cannot write to that
 * session, so the surface is recorded as SEEDED: a pick is persisted on the
 * conversation and the Host applies it at the start of the next turn, which is
 * exactly the `model` this module already forwards.
 *
 * Skipped where the configuration is mounted in this same process (a desktop
 * that owns its host-config store): there the picker reads the live session
 * directly and can write to it, and a seeded copy would demote that.
 */
function recordHostModelReport(
  options: RemoteExecuteOptions,
  event: ExternalAgentEvent,
  externalSessionId: string
): void {
  if (event.type !== "config_options_update") return
  const sessionId = event.sessionId || externalSessionId
  if (!sessionId || hostConfigCatalogMountIsLocal()) return
  const configOptions = event.configOptions
  recordReportedAgentModelSurface(options.stamp.configId, options.chatSessionId, sessionId, {
    models: seededModelSurface(resolveExternalAgentModels({ configOptions })),
    thinking: resolveExternalAgentThinking({ configOptions }),
  })
}

async function recordWorkspaceTurn(
  options: RemoteExecuteOptions,
  workspace: RemoteRunWorkspace,
  origin: TaskWorkspaceOrigin,
  databaseScope: CodeAdoptionDatabaseScope
): Promise<void> {
  const capture = options.workspaceCapture
  if (!capture) return
  const [{ exportTaskResourceManifest }, { persistTaskWorkspaceTurn }] = await Promise.all([
    import("@/lib/task-workspace/client"),
    import("@/lib/code-adoption/turn-tracker"),
  ])
  const manifests = await Promise.all(
    workspace.runs.map((run) => exportTaskResourceManifest(run.taskId, run.runId, origin))
  )
  assertCodeAdoptionDatabaseScope(databaseScope)
  await persistTaskWorkspaceTurn(
    {
      sessionId: options.chatSessionId,
      runId: capture.runId,
      assistantMessageId: capture.assistantMessageId,
      resources: manifests.flatMap((manifest, index) =>
        manifest.resources.filter((resource) => resource.runId === workspace.runs[index].runId)
      ),
      runs: workspace.runs.map((run) => ({ ...run, origin })),
      bundleTurnId: workspace.bundleTurnId,
      agentKind: "external",
      model: options.model ?? options.cogniaModel?.modelId ?? null,
    },
    databaseScope
  )
}

async function recordUnavailableWorkspaceTurn(
  options: RemoteExecuteOptions,
  reason: NonNullable<RemoteRunFrame["workspaceUnavailable"]>,
  origin: TaskWorkspaceOrigin,
  databaseScope: CodeAdoptionDatabaseScope,
  workspace?: RemoteRunWorkspace
): Promise<void> {
  const capture = options.workspaceCapture
  if (!capture) return
  const { persistUnavailableTaskWorkspaceTurn } = await import("@/lib/code-adoption/turn-tracker")
  assertCodeAdoptionDatabaseScope(databaseScope)
  await persistUnavailableTaskWorkspaceTurn(
    {
      sessionId: options.chatSessionId,
      runId: capture.runId,
      assistantMessageId: capture.assistantMessageId,
      reason,
      agentKind: "external",
      model: options.model ?? options.cogniaModel?.modelId ?? null,
      ...(workspace
        ? {
            runs: workspace.runs.map((run) => ({ ...run, origin })),
            bundleTurnId: workspace.bundleTurnId,
            workspaceRoot: workspace.runs[0]?.workspaceRoot,
          }
        : {}),
    },
    databaseScope
  )
}

/** The answer the Host settled a run with, or `undefined` when it cannot be read. */
export async function readSettledAnswer(
  run: Pick<RemoteExecuteOptions, "chatSessionId" | "stamp"> & {
    runId: string
    origin?: TaskWorkspaceOrigin
  }
): Promise<string | undefined> {
  const inspection = await queryRemoteExternalRunStatus(run).catch(() => undefined)
  return inspection?.run?.finalResponse
}

/**
 * Run one turn on the host and resolve when it ends.
 *
 * A turn the Host refused, or started and saw fail, resolves with
 * `success: false` and the Host's message; `refused` tells the first apart.
 */
export async function executeOnRemoteHostAgent(
  prompt: string,
  options: RemoteExecuteOptions
): Promise<RemoteExternalAgentResult> {
  assertExternalAgentContentSafety(prompt, {
    contentSafety: options.contentSafety,
    attachments: options.attachments,
  })
  // This run plane targets the selected Host. Freeze its identity before any
  // attachment/approval wait. Its channel and controls retain this authority.
  const workspaceOrigin = options.workspaceCapture?.origin ?? captureTaskWorkspaceOrigin()
  const databaseScope = options.workspaceCapture ? captureCodeAdoptionDatabaseScope() : undefined
  // A Host built before per-turn Cognia selection closes its request schema
  // against the field, and cannot resume a gateway task it was never asked to
  // run. Asking it to would be a 422 at best; say what fixes it instead.
  const needsCogniaTurns =
    !!options.cogniaModel || !!options.externalSessionId?.startsWith(GATEWAY_SESSION_PREFIX)
  const hostTakesCogniaModel = hostSupportsCogniaModelTurns()
  if (needsCogniaTurns && !hostTakesCogniaModel) throw new HostCogniaModelUpdateRequiredError()
  // An older Host resumes the conversation's latest session by chat id when
  // no session is named, which is the context a reset exists to drop.
  if (options.resetExternalSession === true && !hostSupportsSessionResetTurns())
    throw new HostSessionResetUpdateRequiredError()
  if (options.mcpServers?.length)
    throw new Error(
      "Paired-host agents cannot attach this device's MCP servers; configure tools on the target host"
    )
  if (
    !hasNoLeakingPiiDeep({
      prompt,
      systemPrompt: options.systemPrompt,
      allowedTools: options.allowedTools,
    })
  )
    throw new Error("Remote external agent input blocked by the outbound PII gate")
  const runId = options.newRunId?.() ?? `rer_${crypto.randomUUID()}`
  const hostTakesAttachments = hostSupportsAttachmentTurns()
  let attachments: RemoteRunAttachment[] = []
  let externalSessionId = options.externalSessionId ?? ""
  let workspace: RemoteRunWorkspace | undefined
  let workspaceUnavailable: RemoteRunFrame["workspaceUnavailable"]
  // What the events said. The terminal frame carries what the Host settled the
  // turn with, which wins: some agents report their answer, or its usage, only
  // as the result of the turn.
  const reply = createTurnAccumulator()
  let ending: RemoteRunFrame | undefined
  let missingFrames = 0

  const startedAt = Date.now()
  let settle: (value: RemoteExternalAgentResult) => void = () => {}
  const finished = new Promise<RemoteExternalAgentResult>((resolve) => {
    settle = resolve
  })
  let giveUp!: () => void
  const abandoned = new Promise<void>((resolve) => {
    giveUp = resolve
  })
  let ended = false
  let stop = () => {}
  let dispatchedOnWire = false
  let abortedByOwner = false
  let endedOnHost = false
  let startRpcPromise: Promise<Awaited<ReturnType<typeof startRemoteExternalTurn>>> | undefined
  let pendingCancelDelivery: Promise<void> | undefined

  const releaseSubscriptionOnce = () => {
    const fn = stop
    stop = () => {}
    fn()
  }

  /**
   * Cancel on the pinned `(runId, workspaceOrigin)` while the origin pin is
   * still alive (`pin.refs > 0`), sharing one in-flight promise between
   * `onCancelHandle` and `options.signal` abort (R-09, P2-5).
   */
  const sendPinnedCancel = (): Promise<void> => {
    if (!dispatchedOnWire) return Promise.resolve()
    if (pendingCancelDelivery) return pendingCancelDelivery
    pendingCancelDelivery = (async () => {
      let outcome = await cancelRemoteExternalTurn(runId, workspaceOrigin)
      if (outcome === "unconfirmed" && startRpcPromise) {
        // The stop overtook the start, so ask again once the Host has the run.
        const started = await startRpcPromise.catch(() => undefined)
        if (started && !started.started) return
        if (started) outcome = await cancelRemoteExternalTurn(runId, workspaceOrigin)
      }
      if (outcome === "unconfirmed" && !endedOnHost) throw new RemoteRunStopUnconfirmedError(runId)
    })()
    return pendingCancelDelivery
  }

  const abandon = (reason: "control_lost" | "owner_aborted") => {
    if (ended) return
    ended = true
    controlLoss.dispose()
    if (reason === "owner_aborted" && pendingCancelDelivery) {
      // Keep `runOrigins` pinned until the cancel RPC finishes reading its
      // pinned target (`assertCurrent()`), then tear down the subscription.
      void pendingCancelDelivery.catch(() => undefined).finally(releaseSubscriptionOnce)
    } else {
      releaseSubscriptionOnce()
    }
    // Neither a disconnect nor a cancellation request proves the Host stopped.
    if (dispatchedOnWire) markPendingRemoteRunUnknown(options.chatSessionId, runId)
    // Losing the terminal frame must still persist an explicit
    // diff-unavailable record so the turn never silently looks empty.
    const unavailableReason = workspaceUnavailable ?? "capture-failed"
    const finish = () => {
      settle({
        runId,
        success: false,
        sessionId: externalSessionId,
        finalResponse: reply.text,
        messages: [],
        steps: [],
        toolCalls: [],
        duration: Date.now() - startedAt,
        ...(workspace ? { workspace } : {}),
        workspaceUnavailable: unavailableReason,
        failureReason: reason,
        error: `${reason}: control is unavailable; the remote run may still be running`,
      })
      giveUp()
    }
    if (workspaceOrigin && databaseScope && isCodeAdoptionDatabaseScopeCurrent(databaseScope)) {
      void recordUnavailableWorkspaceTurn(
        options,
        unavailableReason,
        workspaceOrigin,
        databaseScope,
        workspace
      )
        .catch(() => undefined)
        .finally(finish)
      return
    }
    finish()
  }
  const controlLoss = createRemoteRunControlLossGuard({
    onGiveUp: () => abandon("control_lost"),
    onControlLost: options.onControlLost,
    onReconnected: options.onReconnected,
  })
  const abort = () => {
    abortedByOwner = true
    if (dispatchedOnWire) {
      void sendPinnedCancel().catch(() => undefined)
    }
    abandon("owner_aborted")
  }

  stop = subscribeRemoteExternalRun(
    runId,
    {
      onEvent: (event, frame) => {
        if (ended) return
        if (frame?.terminal) {
          ending = frame
          workspace = frame.workspace
          workspaceUnavailable = frame.workspaceUnavailable
        }
        reply.observe(event)
        if ((event.type === "session_start" || frame?.terminal) && event.sessionId) {
          externalSessionId = event.sessionId
        }
        recordHostModelReport(options, event, externalSessionId)
        options.onEvent?.(event)
      },
      onGap: (expected, received) => {
        if (ended) return
        missingFrames += received - expected
        options.onGap?.(expected, received)
      },
      awaitsHeartbeat: true,
      onControlLost: controlLoss.onControlLost,
      onReconnected: controlLoss.onReconnected,
      onAttachmentsWithheld: (withheld) =>
        options.onAttachmentsWithheld?.({
          reason: withheld.reason,
          ...(withheld.model ? { model: withheld.model } : {}),
        }),
      onToolsUnavailable: options.onToolsUnavailable,
      onTerminal: (terminal, error) => {
        endedOnHost = true
        if (ended) return
        ended = true
        controlLoss.dispose()
        clearPendingRemoteRun(options.chatSessionId, runId)
        const tokenUsage = ending?.tokenUsage ?? reply.usage()
        const settleWith = (answer: string | undefined) => {
          // A completed turn with frames missing is not a success: the reply on
          // screen is not the one the agent gave (audit F1). Neither is one
          // whose answer only the Host has.
          const incomplete = terminal === "completed" && (missingFrames > 0 || answer === undefined)
          settle({
            runId,
            success: terminal === "completed" && !incomplete,
            sessionId: externalSessionId,
            finalResponse: answer ?? "",
            // Empty rather than reconstructed: the host already rendered the turn
            // into parts through the event stream, and these three fields exist for
            // callers that consume a completed transcript. Rebuilding them from the
            // frames would be a second, divergent renderer.
            messages: [],
            steps: [],
            toolCalls: [],
            duration: Date.now() - startedAt,
            ...(tokenUsage ? { tokenUsage } : {}),
            ...(workspace ? { workspace } : {}),
            ...(workspaceUnavailable ? { workspaceUnavailable } : {}),
            ...(missingFrames > 0 ? { missingFrames } : {}),
            ...(incomplete
              ? {
                  failureReason: "incomplete" as const,
                  error:
                    missingFrames > 0
                      ? `incomplete: ${missingFrames} update(s) of this turn never arrived from the Host`
                      : "incomplete: the answer is on the Host and could not be read",
                }
              : terminal === "completed"
                ? {}
                : { error: error ?? terminal }),
            ...(ending?.errorCode ? { errorCode: ending.errorCode } : {}),
            ...(ending?.refusedPlace ? { refused: { place: ending.refusedPlace } } : {}),
          })
        }
        const finish = () => {
          // Too long for the frame. What streamed is the same answer, unless
          // the agent never streamed it or part of it was lost.
          if (!ending?.finalResponseOmitted || (reply.text && missingFrames === 0)) {
            settleWith(ending?.finalResponse ?? reply.text)
            return
          }
          void readSettledAnswer({
            chatSessionId: options.chatSessionId,
            stamp: options.stamp,
            runId,
            origin: workspaceOrigin,
          }).then((answer) => settleWith(answer ?? (reply.text || undefined)))
        }
        if (workspaceOrigin && databaseScope) {
          const record = async () => {
            if (!isCodeAdoptionDatabaseScopeCurrent(databaseScope)) return
            if (workspace && !workspaceUnavailable) {
              try {
                await recordWorkspaceTurn(options, workspace, workspaceOrigin, databaseScope)
                return
              } catch {
                if (!isCodeAdoptionDatabaseScopeCurrent(databaseScope)) return
                workspaceUnavailable = "capture-failed"
              }
            }
            if (!isCodeAdoptionDatabaseScopeCurrent(databaseScope)) return
            workspaceUnavailable ??= "no-workspace"
            await recordUnavailableWorkspaceTurn(
              options,
              workspaceUnavailable,
              workspaceOrigin,
              databaseScope,
              workspace
            )
          }
          void record()
            .catch(() => {
              if (isCodeAdoptionDatabaseScopeCurrent(databaseScope))
                workspaceUnavailable = "capture-failed"
            })
            .finally(() => {
              if (!isCodeAdoptionDatabaseScopeCurrent(databaseScope))
                workspaceUnavailable = undefined
              finish()
            })
        } else {
          finish()
        }
      },
    },
    workspaceOrigin
  )

  options.onCancelHandle?.(sendPinnedCancel)
  options.signal?.addEventListener("abort", abort, { once: true })
  try {
    if (options.signal?.aborted) abort()
    if (ended) return await finished
    // Acquire the run's authority before any upload wait. Every chunk uses
    // that same connection even if the active Host changes during staging.
    if (options.attachments?.length) {
      if (!hostTakesAttachments) {
        options.onAttachmentsWithheld?.({ reason: "host" })
      } else {
        try {
          const staged = await Promise.race([
            stageRemoteRunAttachments(runId, options.attachments),
            finished.then(() => undefined),
          ])
          if (!staged) return await finished
          attachments = staged
        } catch {
          options.onAttachmentsWithheld?.({ reason: "upload" })
        }
      }
    }
    if (ended) return await finished
    // Subscribed is not the same as delivered: wait for the host to
    // acknowledge the topic before it has anything to stream on it.
    const ready = await Promise.race([
      whenRemoteRunChannelSubscribed(runId).then(() => true),
      finished.then(() => false),
    ])
    if (!ready || ended) return await finished
    const record = await options.record?.()
    if (ended) return await finished
    // Only a chat turn has a transcript to recover into later.
    if (options.workspaceCapture) {
      recordPendingRemoteRun({
        runId,
        chatSessionId: options.chatSessionId,
        agentId: options.stamp.configId,
        stamp: options.stamp,
        origin: workspaceOrigin,
        ...(options.workspaceCapture.userMessageId
          ? {
              userMessageId: options.workspaceCapture.userMessageId,
              assistantMessageId: options.workspaceCapture.assistantMessageId,
            }
          : {}),
        ...(options.externalSessionId ? { externalSessionId: options.externalSessionId } : {}),
        startedAt,
      })
    }
    options.onDispatching?.(workspaceOrigin)
    dispatchedOnWire = true
    let started: Awaited<ReturnType<typeof startRemoteExternalTurn>> | undefined
    try {
      startRpcPromise = startRemoteExternalTurn({
        runId,
        origin: workspaceOrigin,
        chatSessionId: options.chatSessionId,
        stamp: options.stamp,
        prompt,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        systemPrompt: options.systemPrompt,
        allowedTools: options.allowedTools,
        externalSessionId: options.externalSessionId,
        ...(options.resetExternalSession === true ? { resetExternalSession: true } : {}),
        // An explicit `null` ("native") is only sent to a Host that knows the
        // field. An older Host never took a per-turn selection at all: its own
        // configuration decides, exactly as it did before this axis existed.
        ...(options.cogniaModel !== undefined && hostTakesCogniaModel
          ? { cogniaModel: options.cogniaModel }
          : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(options.executionOrigin ? { executionOrigin: options.executionOrigin } : {}),
        ...(record ? { record } : {}),
      })
      started = await Promise.race([startRpcPromise, abandoned.then(() => undefined)])
    } catch (error) {
      // Pre-dispatch capability or target-switch refusals never crossed the
      // wire, so clear the pending record instead of marking outcome unknown.
      if (
        error instanceof HostConfigsUnsupportedError ||
        (error instanceof HostConfigTargetError && error.reason === "host-changed")
      ) {
        clearPendingRemoteRun(options.chatSessionId, runId)
      } else {
        markPendingRemoteRunUnknown(options.chatSessionId, runId)
      }
      throw error
    }
    if (!started) return await finished
    if (abortedByOwner) {
      if (started.started) {
        void sendPinnedCancel().catch(() => undefined)
      }
      return await finished
    }
    if (!started.started) {
      clearPendingRemoteRun(options.chatSessionId, runId)
      const { refusal } = started
      return {
        runId,
        success: false,
        sessionId: externalSessionId,
        finalResponse: "",
        messages: [],
        steps: [],
        toolCalls: [],
        duration: Date.now() - startedAt,
        error:
          refusal.kind === "config"
            ? refusal.reason
            : (refusal.reason ?? refusal.reasonCode ?? refusal.status),
        refused: {},
      }
    }
    options.onStarted?.()
    return await finished
  } finally {
    ended = true
    controlLoss.dispose()
    options.signal?.removeEventListener("abort", abort)
    if (pendingCancelDelivery) {
      void pendingCancelDelivery.catch(() => undefined).finally(releaseSubscriptionOnce)
    } else {
      releaseSubscriptionOnce()
    }
  }
}
