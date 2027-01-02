/**
 * The calling window's half of a call (`./call`): it opens the microphone,
 * dials the deployments the main window prepared, best first, and hands back a
 * running controller whose tool calls, usage and reconnects go through the
 * main window.
 */

import { createLiveAdapter } from "./adapter-registry"
import { createLiveVoiceAudioLifecycleMonitor } from "./audio-lifecycle"
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"

import type {
  LiveVoiceCallCandidate,
  LiveVoiceCallHandOver,
  LiveVoiceCallHandOverDecision,
  LiveVoiceCallMissing,
  LiveVoiceCallOrder,
  LiveVoiceCallPlan,
  LiveVoiceCallReport,
  LiveVoiceCallSession,
  LiveVoiceCallSessionRequest,
  LiveVoiceCallToolRequest,
} from "./call"
import { preflightMicrophone, type MediaStreamLike } from "./capture"
import {
  createLiveVoiceController,
  type LiveVoiceController,
  type LiveVoiceControllerOptions,
} from "./controller"
import { classifyLiveVoiceError } from "./reducer"
import type { RealtimeToolExecutionResult } from "./tool-runtime"
import { usesCallTools } from "./types"

/** The way to the main window. A rejection carries a {@link LiveVoiceCallError}. */
export interface LiveVoiceCallLink {
  prepare(): Promise<LiveVoiceCallPlan>
  openSession(request: LiveVoiceCallSessionRequest): Promise<LiveVoiceCallSession>
  decideTool(request: LiveVoiceCallToolRequest): Promise<{ approved: boolean }>
  runTool(toolCallId: string): Promise<RealtimeToolExecutionResult>
  cancelTool(toolCallId: string): void
  decideHandOver(request: LiveVoiceCallHandOver): Promise<LiveVoiceCallHandOverDecision>
  report(report: LiveVoiceCallReport): void
  /** Hear which tool calls the person is being asked about. */
  onPrompt(listener: (toolCallId: string) => void): () => void
  /** Hear what the voice is to do. */
  onOrder(listener: (order: LiveVoiceCallOrder) => void): () => void
}

export interface ConnectLiveVoiceCallOptions {
  link: LiveVoiceCallLink
  sessionId: string
  /** Hang up while connecting. */
  signal: AbortSignal
  /** The controller now being tried, or null between two. */
  onController(controller: LiveVoiceController | null): void
  onToolRecord(): void
  // ── Seams ─────────────────────────────────────────────────────────
  openMicrophone?: typeof preflightMicrophone
  createAdapter?: typeof createLiveAdapter
  createController?: (options: LiveVoiceControllerOptions) => LiveVoiceController
}

export interface ConnectedLiveVoiceCall {
  controller: LiveVoiceController
  candidate: LiveVoiceCallCandidate
  missing: LiveVoiceCallMissing
}

/** The person hung up: nothing failed. */
export function isLiveVoiceCallAborted(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError"
}

function callError(error: unknown, stage: "capture" | "provider"): LiveVoiceCallError {
  if (error instanceof LiveVoiceCallError) return error
  const cause = error instanceof Error ? error : new Error(String(error))
  return new LiveVoiceCallError(classifyLiveVoiceError(cause, { stage }).code)
}

function stopStream(stream: MediaStreamLike | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop()
}

/** The desk of the main window has only this voice. */
function followOrder(
  controller: LiveVoiceController,
  order: LiveVoiceCallOrder,
  link: LiveVoiceCallLink
): void {
  switch (order.kind) {
    case "say":
      void controller
        .announce(order.id, order.text)
        .then((outcome) => link.report({ kind: "said", line: order.line, outcome }))
      return
    case "withdraw":
      return controller.withdrawAnnouncement(order.id)
    case "skip-reply":
      return controller.skipReply()
    case "silence":
      return controller.silence()
  }
}

export async function connectLiveVoiceCall(
  options: ConnectLiveVoiceCallOptions
): Promise<ConnectedLiveVoiceCall> {
  const {
    link,
    sessionId,
    signal,
    onController,
    openMicrophone = preflightMicrophone,
    createAdapter = createLiveAdapter,
    createController = createLiveVoiceController,
  } = options
  const plan = await link.prepare()
  signal.throwIfAborted()

  const microphone = async () => {
    try {
      const stream = await openMicrophone(plan.microphoneId)
      if (signal.aborted) stopStream(stream)
      signal.throwIfAborted()
      return stream
    } catch (error) {
      if (isLiveVoiceCallAborted(error) && signal.aborted) throw error
      throw callError(error, "capture")
    }
  }

  const connect = async (candidate: LiveVoiceCallCandidate, stream: MediaStreamLike) => {
    const adapter = () =>
      // Only the mint needs a key, and the main window did that.
      createAdapter({
        provider: candidate.provider,
        modelId: candidate.modelOrResource,
        apiKey: "minted-by-the-main-window",
      })
    const { deploymentId, capabilities, tools } = candidate
    const { session, sessionConfig } = await link.openSession({ deploymentId, reconnect: false })
    signal.throwIfAborted()
    const report = (name: string, attributes: object) =>
      link.report({ kind: "event", name, attributes: attributes as Record<string, string> })
    const controller = createController({
      session,
      sessionConfig,
      adapter: await adapter(),
      ...(plan.microphoneId ? { deviceId: plan.microphoneId } : {}),
      initialStream: stream,
      turnMode: candidate.turnMode,
      interruptionMode: plan.interruptionMode,
      connectTimeoutMs: plan.connectTimeoutMs,
      contextLimits: plan.contextLimits,
      ...(plan.contextTranscript ? { contextTranscript: plan.contextTranscript } : {}),
      ...(tools.length > 0
        ? {
            tools,
            toolExecution: {
              sessionId,
              // The main window holds the policy and decides by it.
              policy: {},
              allowedToolNames: new Set(tools.map((tool) => tool.name)),
              approvals: {
                async decide({ callId, toolName, args, signal: cancelled, onPrompt }) {
                  const stopListening = link.onPrompt((id) => {
                    if (id === callId) onPrompt()
                  })
                  try {
                    const { approved } = await link.decideTool({
                      toolCallId: callId,
                      toolName,
                      args,
                    })
                    return { approved: approved && !cancelled.aborted }
                  } finally {
                    stopListening()
                  }
                },
                cancel: (callId) => link.cancelTool(callId),
              },
              execute: ({ callId }) => link.runTool(callId),
            },
            decideHandOver: (request) => link.decideHandOver(request),
          }
        : {}),
      onUsage: ({ operationKey, usage }) => link.report({ kind: "usage", operationKey, usage }),
      onToolRecord: () => options.onToolRecord(),
      onHeard: (utterance) => link.report({ kind: "heard", utterance }),
      track: report,
      // This window may be put away while the person keeps talking, so hiding
      // it does not pause the call. A device that comes or goes still counts.
      createLifecycleMonitor: (monitor) =>
        createLiveVoiceAudioLifecycleMonitor({
          ...monitor,
          subscribeAppStateChange: async () => () => {},
        }),
      reconnectSession: async ({ resumptionHandle }) => ({
        ...(await link.openSession({
          deploymentId,
          reconnect: true,
          ...(resumptionHandle ? { resumptionHandle } : {}),
        })),
        adapter: await adapter(),
      }),
    })
    const hangUp = () => void controller.stop()
    signal.addEventListener("abort", hangUp, { once: true })
    const stopOrders = link.onOrder((order) => followOrder(controller, order, link))
    signal.addEventListener("abort", stopOrders, { once: true })
    onController(controller)
    try {
      await controller.start()
      signal.throwIfAborted()
      await controller.waitUntilReady()
      signal.throwIfAborted()
      // Nothing is heard until the person holds to talk.
      if (candidate.turnMode !== "push-to-talk") {
        await controller.waitUntilFirstAudioFrame()
        signal.throwIfAborted()
      }
    } catch (error) {
      signal.removeEventListener("abort", stopOrders)
      stopOrders()
      onController(null)
      await controller.stop()
      throw error
    } finally {
      signal.removeEventListener("abort", hangUp)
    }
    return {
      controller,
      candidate,
      missing: {
        ...plan.missing,
        history:
          plan.missing.history ||
          (capabilities.supportsContextSeed === false && plan.contextTranscript !== undefined),
        tools: usesCallTools(capabilities) && plan.missing.tools,
        droppedTools: usesCallTools(capabilities) ? plan.missing.droppedTools : 0,
      },
    }
  }

  let stream: MediaStreamLike | null = await microphone()
  let failure: LiveVoiceCallError | null = null
  for (const candidate of plan.candidates) {
    // A deployment that failed took the microphone with it.
    stream ??= await microphone()
    try {
      return await connect(candidate, stream)
    } catch (error) {
      stopStream(stream)
      stream = null
      if (signal.aborted) throw signal.reason
      failure = callError(error, "provider")
      // Another provider has the same microphone and the same conversation.
      if (
        failure.code === "device-permission" ||
        failure.code === "device-unavailable" ||
        failure.code === "conversation-changed"
      ) {
        throw failure
      }
    }
  }
  stopStream(stream)
  throw failure ?? new LiveVoiceCallError("none-eligible")
}
