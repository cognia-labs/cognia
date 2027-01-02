/**
 * Live-voice session orchestrator.
 *
 * Wires the four primitives into one conversation and owns the ordering rules
 * that only make sense when you can see all of them at once:
 *
 *   transport ⇄ provider
 *       ↑ append frames          ↓ server events
 *   capture                   reducer (state) + playback (audio)
 *
 * Ordering rules encoded here:
 *
 * - **The microphone starts only after the session is configured.** Frames sent
 *   before `session-update` lands are interpreted against the provider's
 *   default VAD and voice, which is not what the user configured.
 *
 * - **Barge-in reads the played clock before cutting.** `playedMs()` rewinds as
 *   part of `interrupt()`, so the truncate message has to be computed first, or
 *   the provider's transcript keeps text the user never heard.
 *
 * - **Uplink resampling is conditional.** The capture graph is opened at the
 *   provider's wire rate and usually honours it; when an engine clamps to the
 *   hardware rate instead, frames are resampled rather than shipped at the
 *   wrong pitch.
 *
 * - **Every await re-checks ownership.** `stop()` bumps a session epoch. Token
 *   minting, socket dialling, readiness and microphone start all resume after
 *   an await, and each one bails out once the epoch moved: a hang-up during a
 *   reconnect token request must not dial a fresh socket or open a microphone.
 *
 * - **The microphone is muted when the user muted it OR a tool hold is up.**
 *   Both inputs feed one computation, so unmuting while an approval is asked for
 *   cannot reopen a held microphone, and a capture that outlives its connection
 *   is recomputed when the next one is ready.
 *
 * - **One response at a time.** A provider refuses a second `response-create`
 *   while it answers. A released hold, a typed message and tool results can all
 *   want one at the same moment; {@link LiveVoiceController.askForReply} is the
 *   one place that asks, and where they wait.
 *
 * State is exposed as `subscribe`/`getSnapshot` so React can bind with
 * `useSyncExternalStore`. The reducer's referential stability is what keeps
 * that from re-rendering on every audio delta.
 */

import type {
  Experimental_RealtimeModelV4 as RealtimeModel,
  Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent,
  Experimental_RealtimeModelV4SessionConfig as RealtimeSessionConfig,
  Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition,
  Experimental_RealtimeModelV4Usage as RealtimeUsage,
} from "@ai-sdk/provider"

import type { RealtimeToolPolicy } from "./approval"
import { LiveVoiceAudioGate, createLiveVoiceAudioGate } from "./audio-gate"
import {
  createLiveVoiceAudioLifecycleMonitor,
  type LiveVoiceAudioLifecycleMonitor,
  type LiveVoiceAudioLifecycleMonitorOptions,
  type LiveVoiceAudioRouteChangeEvent,
} from "./audio-lifecycle"
import {
  MicCapture,
  createMicCapture,
  type CaptureFrame,
  type MediaStreamLike,
  type MicCaptureOptions,
} from "./capture"
import {
  buildLiveVoiceContextEvent,
  fitLiveVoiceContext,
  type LiveVoiceContextLimits,
} from "./context"
import { ContinuousTurns } from "./continuous-turns"
import {
  HandOvers,
  splitLiveText,
  type HandOverCall,
  type HandOverDecision,
  type HandOverRequest,
} from "./hand-over"
import { liveContextEvent, liveStartEvent } from "./openai-live-adapter"
import { createStreamingResampler, encodeUplinkAudio, type StreamingResampler } from "./pcm-codec"
import {
  LiveVoicePlayback,
  createLiveVoicePlayback,
  type LiveVoicePlaybackOptions,
} from "./playback"
import {
  assertLiveVoicePayloadPiiSafe,
  classifyLiveVoiceError,
  createInitialLiveVoiceState,
  liveVoiceTurnId,
  reduceLiveVoiceServerEvent,
  screenLiveVoiceText,
  type LiveVoiceState,
} from "./reducer"
import {
  RealtimeToolRuntime,
  createRealtimeToolRuntime,
  serializeToolOutput,
  type RealtimeToolExecutionRequest,
  type RealtimeToolApprovals,
  type RealtimeToolExecutionResult,
  type RealtimeToolRecord,
} from "./tool-runtime"
import { spokenCommand, type SpokenCommand } from "./spoken-commands"
import {
  LiveVoiceTransport,
  createLiveVoiceTransport,
  type LiveVoiceTransportOptions,
} from "./transport"
import {
  buildInterruptedReplyRecoveryPrompt,
  buildLiveVoiceTurnDetection,
  buildLiveVoiceTurnProviderOptions,
  DEFAULT_INTERRUPTION_CONFIRM_MS,
  isBackchannelUtterance,
  resolveEffectiveTurnMode,
  type LiveVoiceInterruptionMode,
  type LiveVoiceTurnMode,
} from "./turn-control"
import { usesCallTools, type PreparedRealtimeSession } from "./types"
import { applyLiveVoiceUsage, createEmptyLiveVoiceMetrics } from "./usage"
import { loggers } from "@cognia/logging"
import type { TelemetryEventName } from "@/lib/telemetry/events/catalog"
import { trackEvent } from "@/lib/telemetry/events/track-event"

const RECONNECT_DELAYS_MS = [0, 1_000, 2_000] as const
/** Providers refuse to commit less audio than this, and the refusal ends the call. */
const MIN_UTTERANCE_MS = 100
const DEFAULT_CONTEXT_LIMITS: LiveVoiceContextLimits = {
  turnLimit: 12,
  characterLimit: 16_000,
}

/** What a reply is asked for: something the person sent, or the results of tools. */
type ReplyReason = "turn" | "results"

/** How long it has to be quiet before the app says something by itself. */
const QUIET_BEFORE_ANNOUNCEMENT_MS = 1_000
const QUIET_CHECK_MS = 250
/** The end of what the speaker plays may still reach the microphone this long. */
const VOICE_TAIL_MS = 300
/** The same for a provider that tells of speech only by its words, which come later. */
const VOICE_TAIL_BEFORE_WORDS_MS = 1_200
/** Gemini writes an utterance down bit by bit, and does not say which bit is the last. */
const WORDS_SETTLED_MS = 800
/** A turn or a reply of which nothing was seen for so long does not come any more. */
const GIVEN_UP_AFTER_MS = 10_000
/** After a "stop" the app says nothing by itself for a while. */
const SILENCE_AFTER_STOP_MS = 10_000
/** A continuous model stands still without sound, so a gap as long as this is filled. */
const UPLINK_GAP_MS = 200
const UPLINK_CHECK_MS = 100
/** A computer that slept does not send all it missed. */
const UPLINK_FILL_MAX_MS = 1_000
/** How long a hung-up session is waited for, which tells last what it cost. */
const FAREWELL_MS = 5_000

const NOTHING_TO_HAND_TO =
  "Nothing can be started, stopped or looked up in this call. It can only talk."

/**
 * How an announcement ended: `told` to its end, `interrupted` before that,
 * `unsaid` when none of it was to be heard, or `unavailable` where the provider
 * takes no text or its text may not go out.
 */
export type AnnouncementEnd = "told" | "interrupted" | "unsaid" | "unavailable"

export interface AnnouncementOutcome {
  end: AnnouncementEnd
  /** The words the voice found for it, as the provider wrote them down. */
  said: string
}

/** One whole utterance of the person. */
export interface HeardUtterance {
  text: string
  /** Set when it is only a word the app acts on. The voice has already ended for a stop. */
  command?: SpokenCommand
  /** The announcement it answers: told to its end, with nothing said after it. */
  answers?: string
  /** The voice was still to be heard when it began, so it may be the app's own words. */
  overVoice: boolean
}

type ErrorEvent = Extract<RealtimeServerEvent, { type: "error" }>

/** A reply was asked for while the provider was still giving one. */
function isAlreadyAnsweringError({ code, message }: ErrorEvent): boolean {
  return (
    code === "conversation_already_has_active_response" ||
    /already has an active response/i.test(message ?? "")
  )
}

function isBenignCancelNotActiveError(event: ErrorEvent): boolean {
  const code = (event.code ?? "").toLowerCase()
  const message = (event.message ?? "").toLowerCase()
  return (
    code === "response_cancel_not_active" ||
    code === "no_active_response" ||
    /response_cancel_not_active|no active response|cancellation failed: no active response/i.test(
      message
    )
  )
}

export interface RefreshedLiveVoiceSession {
  session: PreparedRealtimeSession
  adapter: RealtimeModel
  sessionConfig: RealtimeSessionConfig
}

/** 20 ms of audio at the provider's uplink rate. */
function frameSamplesFor(sampleRate: number): number {
  return Math.round(sampleRate / 50)
}

/** A `voice.*` usage event and its attributes. */
export type LiveVoiceTrack = <Name extends Extract<TelemetryEventName, `voice.${string}`>>(
  name: Name,
  attributes: Parameters<typeof trackEvent<Name>>[1]
) => void

export interface LiveVoiceControllerOptions {
  session: PreparedRealtimeSession
  adapter: RealtimeModel
  /** Exact config used when minting the ephemeral token. */
  sessionConfig?: RealtimeSessionConfig
  /** Screened instructions; the caller is responsible for the PII gate. */
  instructions?: string
  voice?: string
  deviceId?: string
  /** Optional audio output device id (`AudioContext.setSinkId`, PG5). */
  outputDeviceId?: string
  /** Permission-preflight stream retained before token minting. */
  initialStream?: MediaStreamLike
  connectTimeoutMs?: number
  /** Maximum time after capture opens to wait for the first audio frame before failing (AV02). */
  firstAudioFrameTimeoutMs?: number
  /** Budget applied to cold-reconnect history re-seeding (BV10). */
  contextLimits?: LiveVoiceContextLimits
  /** Re-mint the locked provider for transparent recovery. */
  reconnectSession?(options: { resumptionHandle?: string }): Promise<RefreshedLiveVoiceSession>
  /** Tool definitions to advertise. Omitted for providers without tool support. */
  tools?: RealtimeToolDefinition[]
  /**
   * How to actually run the tools in {@link tools}. Omit to advertise nothing
   * executable — a call that arrives anyway is answered with an error rather
   * than left hanging.
   */
  toolExecution?: {
    /** Chat session the approval cards belong to. */
    sessionId: string
    policy: RealtimeToolPolicy
    /** Decides instead of `policy`, for a conversation held by another window. */
    approvals?: RealtimeToolApprovals
    /** Exact tool names advertised to the provider for this connection (AV11). */
    allowedToolNames?: ReadonlySet<string>
    execute(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  }
  /** Say what a hand-over is about, for a model that hands over instead of using tools. */
  decideHandOver?(request: HandOverRequest): Promise<HandOverDecision>
  /**
   * Rendered transcript of the conversation so far, injected once the socket
   * opens and before the microphone does. Already screened by the caller.
   */
  contextTranscript?: string
  /** Initial turn-taking mode (`vad` or `push-to-talk`, PG3). */
  turnMode?: LiveVoiceTurnMode
  /** Initial barge-in interruption handling (`immediate` | `confirm` | `off`, PG3). */
  interruptionMode?: LiveVoiceInterruptionMode
  /** Hold window in ms before soft-paused playback escalates to barge-in in `confirm` mode (PG3). */
  interruptionConfirmMs?: number
  onError?(error: Error): void
  onToolRecord?(record: RealtimeToolRecord): void
  /** The person said something, and it is complete. */
  onHeard?(utterance: HeardUtterance): void
  /** Fires whenever provider usage deltas or snapshots arrive for billing ledger sync (PG4). */
  onUsage?(event: {
    operationKey: string
    usage: RealtimeUsage | { seconds?: number }
    mode: "increment" | "snapshot"
  }): void

  /** Records usage events. A window without the account's data passes them on. */
  track?: LiveVoiceTrack

  // ── Seams ─────────────────────────────────────────────────────────
  createCapture?(options: MicCaptureOptions): MicCapture
  createPlayback?(options: LiveVoicePlaybackOptions): LiveVoicePlayback
  createTransport?(options: LiveVoiceTransportOptions): LiveVoiceTransport
  createLifecycleMonitor?(
    options: LiveVoiceAudioLifecycleMonitorOptions
  ): LiveVoiceAudioLifecycleMonitor
  now?(): number
  sleep?(ms: number): Promise<void>
}

export class LiveVoiceController {
  private state: LiveVoiceState = createInitialLiveVoiceState()
  private readonly listeners = new Set<() => void>()
  private readonly inputLevelListeners = new Set<() => void>()
  private inputLevel = 0
  private lastInputLevelAt = Number.NEGATIVE_INFINITY
  private capture: MicCapture | null = null
  private playback: LiveVoicePlayback | null = null
  private transport: LiveVoiceTransport | null = null
  private activeSession: PreparedRealtimeSession
  private activeAdapter: RealtimeModel
  private activeSessionConfig?: RealtimeSessionConfig
  private resumptionHandle: string | undefined
  private reconnectGeneration = 0
  private reconnecting: Promise<void> | null = null
  private connectAbort: AbortController | null = null
  private connectionCount = 0
  private connectionStartedAt = 0
  private lastEndOfUtteranceAt: number | null = null
  private pendingAudibleEouAt: number | null = null
  private lastTransportFirstAudioMs: number | null = null
  private turnMode: LiveVoiceTurnMode
  private pushToTalkActive = false
  /** Audio sent since push-to-talk was pressed. */
  private pushToTalkAudioMs = 0
  /**
   * What the provider heard hands-free: the person is speaking, or has finished
   * and gets a reply that nobody has to ask for.
   */
  private heardTurn: "speaking" | "finished" | null = null
  /** The reply that was asked for and has not begun. */
  private replyAsked: ReplyReason | null = null
  /** The reply that has to be asked for once nothing is in its way. */
  private replyOwed: ReplyReason | null = null
  private interruptionMode: LiveVoiceInterruptionMode
  private pendingSoftInterruptionTimer: ReturnType<typeof setTimeout> | null = null
  private textTurnCounter = 0
  private lifecyclePaused = false
  private lifecycleMonitor: LiveVoiceAudioLifecycleMonitor | null = null
  private readiness: {
    promise: Promise<void>
    resolve(): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout>
    settled: boolean
  } | null = null
  private firstAudioFrame: {
    promise: Promise<void>
    resolve(): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout> | null
    settled: boolean
  } | null = null
  private firstAudioFrameSent = false
  /** True only after the active socket has completed provider ACK + context seeding (AV03). */
  private transportReadyForUplink = false
  /** Monotonic playback generation so interrupted/disconnected playback callbacks are ignored (AV03). */
  private playbackGeneration = 0
  private activePlaybackGeneration = 0
  /** Responses cancelled on the active connection; late events for them stay permanently dropped (AV04). */
  private readonly cancelledResponseIds = new Set<string>()
  /** Stateful streaming resampler for mismatched hardware capture rates (BV18). */
  private uplinkResampler: StreamingResampler | null = null
  private uplinkResamplerRates: { from: number; to: number } | null = null
  /** Item the assistant is currently speaking, needed to truncate on barge-in. */
  private assistantItemId: string | null = null
  private assistantResponseId: string | null = null
  private assistantResponseActive = false
  private assistantPlaybackEnded = false
  private suppressAssistantOutput = false
  private suppressedResponseId: string | null = null
  /** Cancelled to ask about one of its tool calls, whose results it still wants. */
  private heldResponseId: string | null = null
  /** The next reply answers something the app dealt with, so nobody hears it. */
  private dropNextReply = false
  /** What the app wants said, in order, once nobody speaks. */
  private announcements: {
    id: string
    text: string
    settle(outcome: AnnouncementOutcome): void
  }[] = []
  /** The one that is being said. */
  private telling: {
    id: string
    responseId: string | null
    /** Some of it was played. */
    audible: boolean
    said: string
    settle(outcome: AnnouncementOutcome): void
  } | null = null
  /** The one that was told last, while nothing was said after it. */
  private lastTold: string | null = null
  private quietTimer: ReturnType<typeof setInterval> | null = null
  private quietSince: number | null = null
  private silentUntil = Number.NEGATIVE_INFINITY
  /** The person has said or sent something no reply has begun to. */
  private unanswered = false
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  /** The words of an utterance that may still go on, by the item they came in. */
  private words: { items: Map<string, string>; timer: ReturnType<typeof setTimeout> } | null = null
  private voiceEndedAt = Number.NEGATIVE_INFINITY
  /** How the utterance the person is making began. */
  private utterance: Pick<HeardUtterance, "answers" | "overVoice"> | null = null
  private pendingAssistantFinal: {
    event: Extract<RealtimeServerEvent, { type: "audio-transcript-done" | "text-done" }>
    /** Connection the final arrived on; a later commit must keep its turn id. */
    scope: string
  } | null = null
  private started = false
  /** Bumped by `stop()`; an async step that resumes under an older epoch is stale. */
  private sessionEpoch = 0
  /** A capture whose `start()` is still in flight, so `stop()` can release it. */
  private pendingCapture: MicCapture | null = null
  /** Whether the current connection resumed a Gemini checkpoint by handle. */
  private connectionResumed = false
  /** Text snapshot per turn id present at the latest resumable Gemini checkpoint (BV09). */
  private checkpointTurnTextById = new Map<string, string>()
  /**
   * Reference-counted hold on audio while tool approvals are up. Created once
   * per controller so a release issued during one session can be recognised as
   * stale by the next.
   */
  private readonly gate: LiveVoiceAudioGate = createLiveVoiceAudioGate({
    onSuspensionChange: () => this.applyMicrophoneMute(),
    cancelResponse: () => {
      if (!this.assistantResponseActive) return
      // Its reply holds no call that a result could go on with.
      if (this.turns) return this.bargeIn()
      this.heldResponseId = this.assistantResponseId
      this.transport?.send({ type: "response-cancel" })
    },
    interruptPlayback: () => this.interruptPlayback(),
  })
  private toolRuntime: RealtimeToolRuntime | null = null
  /** Finds the turns for a model that has none. */
  private turns: ContinuousTurns | null = null
  private handOvers: HandOvers | null = null
  /** What the tools of a hand-over answered, by call. */
  private readonly handedOver = new Map<string, { output: string; acted: boolean }>()
  private uplinkTimer: ReturnType<typeof setInterval> | null = null
  /** When audio was last sent. */
  private uplinkAt = 0
  /** Seconds the connections before this one were billed for. */
  private secondsBefore = 0
  /** Hung up, and waited for to tell what they cost. */
  private readonly farewells = new Map<LiveVoiceTransport, (usage?: { seconds: number }) => void>()
  private readonly track: LiveVoiceTrack

  constructor(private readonly options: LiveVoiceControllerOptions) {
    this.track = options.track ?? ((name, attributes) => void trackEvent(name, attributes))
    this.activeSession = options.session
    this.activeAdapter = options.adapter
    this.activeSessionConfig = options.sessionConfig
    this.turnMode = resolveEffectiveTurnMode(
      options.turnMode ?? "vad",
      options.session.capabilities
    )
    this.interruptionMode = options.interruptionMode ?? "immediate"
  }

  // ── External store ──────────────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): LiveVoiceState => this.state

  /** Independent 10 Hz meter store; audio frames never update session state. */
  subscribeInputLevel = (listener: () => void): (() => void) => {
    this.inputLevelListeners.add(listener)
    return () => this.inputLevelListeners.delete(listener)
  }

  getInputLevelSnapshot = (): number => this.inputLevel

  getToolRecords = (): readonly RealtimeToolRecord[] => this.toolRuntime?.records ?? []

  // ── Lifecycle ───────────────────────────────────────────────────────

  /** Dial the provider, configure the session, then open the microphone. */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.connectionCount = 0
    this.resumptionHandle = undefined
    this.connectionResumed = false
    this.checkpointTurnTextById.clear()
    this.lastEndOfUtteranceAt = null
    this.pendingAudibleEouAt = null
    this.lastTransportFirstAudioMs = null
    this.pushToTalkActive = false
    this.heardTurn = null
    this.replyAsked = null
    this.replyOwed = null
    this.heldResponseId = null
    this.clearPendingSoftInterruption()
    this.textTurnCounter = 0
    this.lifecyclePaused = false
    this.lastInputLevelAt = Number.NEGATIVE_INFINITY
    this.inputLevel = 0
    this.transportReadyForUplink = false
    this.playbackGeneration += 1
    this.activePlaybackGeneration = this.playbackGeneration
    this.cancelledResponseIds.clear()
    this.uplinkResampler = null
    this.uplinkResamplerRates = null
    this.assistantItemId = null
    this.assistantResponseId = null
    this.assistantResponseActive = false
    this.assistantPlaybackEnded = false
    this.suppressAssistantOutput = false
    this.suppressedResponseId = null
    this.pendingAssistantFinal = null
    this.dropNextReply = false
    this.silentUntil = Number.NEGATIVE_INFINITY
    this.lastTold = null
    this.utterance = null
    this.voiceEndedAt = Number.NEGATIVE_INFINITY
    this.beginFirstAudioFrame()
    this.setState({
      ...createInitialLiveVoiceState(),
      phase: "connecting",
      turnMode: this.turnMode,
      pushToTalkActive: false,
      interruptionMode: this.interruptionMode,
      metrics: createEmptyLiveVoiceMetrics(),
      audioLifecycle: { phase: "active", updatedAt: (this.options.now ?? Date.now)() },
    })

    const { toolExecution, createPlayback = createLiveVoicePlayback } = this.options
    const advertisedToolNames = this.resolveAdvertisedToolNames()

    this.toolRuntime = toolExecution
      ? createRealtimeToolRuntime({
          sessionId: toolExecution.sessionId,
          policy: toolExecution.policy,
          ...(toolExecution.approvals ? { approvals: toolExecution.approvals } : {}),
          allowedToolNames: advertisedToolNames,
          gate: this.gate,
          send: (event) => {
            if (!this.transportReadyForUplink) return
            if (
              this.handOvers &&
              event.type === "conversation-item-create" &&
              event.item.type === "function-call-output"
            ) {
              const { callId, output } = event.item
              // The runtime writes its record of a call right before it sends the output.
              const acted = this.getToolRecords().at(-1)?.effect !== undefined
              this.handedOver.set(callId, { output, acted })
              return
            }
            if (event.type === "response-create") this.askForReply("results")
            else this.transport?.send(event)
          },
          execute: toolExecution.execute,
          onError: (error) => this.options.onError?.(error),
          onRecord: (record) => {
            this.options.onToolRecord?.(record)
            this.track("voice.tool.completed", {
              provider: this.activeSession.provider,
              status: record.status,
              durationMs: record.durationMs,
            })
          },
        })
      : null

    const { continuous, handsOver, outputSampleRate } = this.activeSession.capabilities
    this.turns = continuous
      ? new ContinuousTurns({
          sampleRate: outputSampleRate,
          emit: (event) => this.handleServerEvent(event),
          onSpeech: (overVoice) => {
            // It waits until the person has spoken, and may be said to them then or not.
            if (this.telling?.responseId === null) this.endTelling("interrupted")
            this.noteSpeech(overVoice)
          },
          now: this.options.now,
        })
      : null
    this.uplinkTimer = continuous ? setInterval(() => this.fillUplinkGap(), UPLINK_CHECK_MS) : null
    const { decideHandOver, contextTranscript } = this.options
    this.handOvers =
      handsOver && this.toolRuntime && decideHandOver
        ? new HandOvers({
            turns: () => this.state.turns,
            earlier: contextTranscript,
            draft: () => this.state.assistantDraft,
            personSpeaks: () => this.turns?.personSpeaks ?? false,
            settleWords: () => this.turns?.settleWords(),
            screen: screenLiveVoiceText,
            decide: decideHandOver,
            run: (callId, call) => this.runHandedOver(callId, call),
            reply: (id, text, how) => this.answerHandOver(id, text, how),
            now: this.options.now,
          })
        : null

    this.playback = createPlayback({
      sampleRate: outputSampleRate,
      outputDeviceId: this.options.outputDeviceId,
      onError: (error) => this.fail(error),
      onEnded: () => this.handlePlaybackEnded(),
      onAudibleStart: () => this.handlePlaybackAudibleStart(),
    })
    // Attempt to unlock a suspended AudioContext during start (BV08).
    void this.playback.ensureRunning?.()

    const createLifecycleMonitor =
      this.options.createLifecycleMonitor ?? createLiveVoiceAudioLifecycleMonitor
    this.lifecycleMonitor = createLifecycleMonitor({
      getSelectedDeviceId: () => this.options.deviceId,
      getSelectedOutputDeviceId: () => this.options.outputDeviceId,
      onBackgrounded: () => this.pauseForLifecycle("background"),
      onForegrounded: () => this.handleForegroundReturn(),
      onRouteChanged: (event) => this.handleAudioRouteChange(event),
    })
    this.lifecycleMonitor.start()

    try {
      await this.connectActiveSession()
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)), "provider")
      await this.stop()
      throw error
    }
  }

  /** Mute or unmute the microphone. */
  setMuted(muted: boolean): void {
    this.setState({ ...this.state, muted })
    if (muted) this.cancelPushToTalk()
    this.applyMicrophoneMute()
    if (muted) this.discardUnsentSpeech()
    else this.maybeArmFirstAudioFrameTimer()
  }

  /** Switch between hands-free VAD and hold-to-talk (PG3). */
  setTurnMode(mode: LiveVoiceTurnMode): void {
    const effective = resolveEffectiveTurnMode(mode, this.activeSession.capabilities)
    if (this.turnMode === effective) return
    this.cancelPushToTalk()
    this.turnMode = effective
    this.setState({ ...this.state, turnMode: effective })
    this.applyMicrophoneMute()
    if (effective === "push-to-talk") this.discardUnsentSpeech()
    else this.maybeArmFirstAudioFrameTimer()
    this.sendMidCallSessionUpdateIfSupported()
  }

  /** Press and hold to speak in `push-to-talk` mode (PG3). */
  beginPushToTalk(): void {
    if (!this.started || this.turnMode !== "push-to-talk" || this.pushToTalkActive) return
    // Pressed while something else keeps the microphone shut, it would hear nothing.
    if (this.isMicrophoneHeldShut()) return
    this.pushToTalkActive = true
    this.pushToTalkAudioMs = 0
    this.dropNextReply = false
    // The voice ends with the press, before the microphone opens.
    this.utterance = this.newUtterance(false)
    if (this.isAssistantBusy()) {
      this.bargeIn()
    }
    this.applyMicrophoneMute()
    this.maybeArmFirstAudioFrameTimer()
    this.setState({
      ...this.state,
      pushToTalkActive: true,
      phase: this.transportReadyForUplink ? "speaking" : this.state.phase,
      error: undefined,
      errorInfo: undefined,
    })
  }

  /** Release push-to-talk, commit buffered audio, and request a reply (PG3). */
  endPushToTalk(): void {
    if (!this.pushToTalkActive) return
    if (
      !this.transport?.isOpen ||
      !this.transportReadyForUplink ||
      this.pushToTalkAudioMs < MIN_UTTERANCE_MS
    ) {
      this.cancelPushToTalk()
      return
    }
    this.pushToTalkActive = false
    this.applyMicrophoneMute()
    this.uplinkResampler?.reset()
    this.setInputLevel(0)
    const now = (this.options.now ?? Date.now)()
    this.lastEndOfUtteranceAt = now
    this.pendingAudibleEouAt = now
    this.transport.send({ type: "input-audio-commit" })
    this.askForReply("turn")
    this.setState({ ...this.state, pushToTalkActive: false, phase: "thinking" })
  }

  /**
   * Let go of push-to-talk without sending: the press was lost (the focus moved,
   * the window was hidden, the connection dropped), so nobody chose to end the
   * sentence there.
   */
  cancelPushToTalk(): void {
    if (!this.pushToTalkActive) return
    this.pushToTalkActive = false
    this.applyMicrophoneMute()
    this.discardUnsentSpeech()
    this.setState({
      ...this.state,
      pushToTalkActive: false,
      phase: this.state.phase === "speaking" ? "listening" : this.state.phase,
    })
  }

  /** Configure how VAD speech-started events interrupt assistant playback (PG3). */
  setInterruptionMode(mode: LiveVoiceInterruptionMode): void {
    if (this.interruptionMode === mode) return
    this.interruptionMode = mode
    this.setState({ ...this.state, interruptionMode: mode })
    if (this.pendingSoftInterruptionTimer !== null) {
      if (mode === "off") {
        this.clearPendingSoftInterruption()
        this.playback?.resume?.()
      } else if (mode === "immediate") {
        this.clearPendingSoftInterruption()
        this.bargeIn()
        this.setState({ ...this.state, phase: "speaking" })
      }
    }
    if (this.activeSession.capabilities.supportsNonInterruptingVad === true) {
      this.sendMidCallSessionUpdateIfSupported()
    }
  }

  /** Recover an accidentally interrupted assistant reply via a continuation prompt (PG3). */
  resumeInterruptedReply(): boolean {
    const draft = this.state.interruptedAssistantDraft
    if (!draft) return false
    const prompt = buildInterruptedReplyRecoveryPrompt(draft)
    this.setState({ ...this.state, interruptedAssistantDraft: undefined })
    return this.sendTextMessage(prompt)
  }

  /** Dismiss the interrupted-reply recovery banner without sending a prompt (PG3). */
  dismissInterruptedReply(): void {
    if (!this.state.interruptedAssistantDraft) return
    this.setState({ ...this.state, interruptedAssistantDraft: undefined })
  }

  /**
   * Send a typed/mixed-input user text message during an active call (PG1).
   *
   * Returns `false` when the active provider does not support mid-call text
   * items (e.g. Doubao), the socket is not ready, or the PII gate rejects text.
   */
  sendTextMessage(text: string): boolean {
    if (!this.started || !this.transport?.isOpen || !this.transportReadyForUplink) return false
    if (this.activeSession.capabilities.supportsTextInput === false) return false
    const screened = screenLiveVoiceText(text)
    if (!screened) return false

    this.clearPendingSoftInterruption()
    this.dropNextReply = false
    if (this.isAssistantBusy()) {
      this.bargeIn()
    }

    const turnId = liveVoiceTurnId(this.turnScope(), `text-${++this.textTurnCounter}`)
    const now = (this.options.now ?? Date.now)()
    this.lastEndOfUtteranceAt = now
    this.pendingAudibleEouAt = now

    this.setState({
      ...this.state,
      phase: "thinking",
      assistantDraft: "",
      userDraft: undefined,
      interruptedAssistantDraft: undefined,
      turns: [...this.state.turns, { id: turnId, role: "user", text: screened }],
    })

    this.sendText(screened, "person")
    this.askForReply("turn")
    return true
  }

  private sendText(text: string, from: "person" | "app"): void {
    if (!this.activeSession.capabilities.continuous) {
      this.transport?.send({
        type: "conversation-item-create",
        item: { type: "text-message", role: "user", text },
      })
      return
    }
    const pieces = splitLiveText(text)
    for (const [index, piece] of pieces.entries()) {
      const more = index < pieces.length - 1
      this.transport?.send(
        from === "app"
          ? liveContextEvent("instructions", piece)
          : liveContextEvent(
              "thinking",
              `The user typed ${JSON.stringify(piece)}${more ? " and goes on." : ". Reply aloud now."}`
            )
      )
    }
  }

  /**
   * Have the voice say something the person did not ask for just now: a result,
   * or a question of the app. It waits until nobody speaks and is said once.
   * `id` names it, for {@link HeardUtterance.answers} and for taking it back.
   */
  announce(id: string, text: string): Promise<AnnouncementOutcome> {
    const screened = screenLiveVoiceText(text)
    if (!this.started || !screened || this.activeSession.capabilities.supportsTextInput === false) {
      return Promise.resolve({ end: "unavailable", said: "" })
    }
    return new Promise((settle) => {
      this.announcements.push({ id, text: screened, settle })
      this.quietTimer ??= setInterval(() => this.announceWhenQuiet(), QUIET_CHECK_MS)
    })
  }

  /** Take back an announcement that has not begun. */
  withdrawAnnouncement(id: string): void {
    const waiting = this.announcements.filter((entry) => entry.id === id)
    this.announcements = this.announcements.filter((entry) => entry.id !== id)
    for (const entry of waiting) entry.settle({ end: "unsaid", said: "" })
  }

  /** End the voice at once. What the app wants said waits a while longer. */
  silence(): void {
    if (!this.started) return
    this.silentUntil = (this.options.now ?? Date.now)() + SILENCE_AFTER_STOP_MS
    this.dropReply()
  }

  /**
   * End what plays, what is being made, and the reply the provider begins by
   * itself to what was just said: the app takes care of that utterance.
   */
  skipReply(): void {
    if (!this.started) return
    this.handOvers?.dealtWithByApp()
    this.dropReply()
  }

  /** The call is about to end: take what was said last into its turns. */
  settleTurns(): void {
    if (!this.turns) return
    this.turns.settleWords()
    this.turns.settleReply()
    this.commitPendingAssistantFinal()
  }

  private dropReply(): void {
    this.clearPendingSoftInterruption()
    this.replyOwed = null
    this.dropNextReply =
      // It speaks when it wants to, so one can come at any time.
      this.activeSession.capabilities.continuous === true ||
      this.replyAsked !== null ||
      this.heardTurn !== null ||
      (this.activeSession.capabilities.repliesOnRequest === false &&
        this.unanswered &&
        !this.assistantResponseActive)
    // One that does not come must not cost the person the next one.
    if (this.dropNextReply) this.watchForStall()
    if (this.isAssistantBusy()) this.bargeIn()
    this.setState({
      ...this.state,
      phase: this.transportReadyForUplink ? "listening" : this.state.phase,
      assistantDraft: "",
    })
  }

  /** Pause capture & playback on mobile backgrounding or OS audio interruption (PG5). */
  pauseForLifecycle(reason: "background" | "os-interruption"): void {
    if (!this.started) return
    this.lifecyclePaused = true
    this.clearPendingSoftInterruption()
    this.cancelPushToTalk()
    this.applyMicrophoneMute()
    this.discardUnsentSpeech()
    this.playback?.pause?.()
    this.setState({
      ...this.state,
      audioLifecycle: {
        phase: reason === "background" ? "backgrounded" : "interrupted",
        reason,
        updatedAt: (this.options.now ?? Date.now)(),
      },
    })
  }

  /** Resume capture & playback after returning from background or OS interruption (PG5). */
  resumeFromLifecycle(): void {
    if (!this.started) return
    this.lifecyclePaused = false
    void this.playback?.ensureRunning?.()
    this.playback?.resume?.()
    this.applyMicrophoneMute()
    this.maybeArmFirstAudioFrameTimer()
    this.setState({
      ...this.state,
      audioLifecycle: {
        phase: "active",
        updatedAt: (this.options.now ?? Date.now)(),
      },
    })
  }

  /** Switch microphone without dropping the socket. */
  async setDevice(deviceId: string | undefined): Promise<void> {
    this.options.deviceId = deviceId
    await this.capture?.setDevice(deviceId)
    this.uplinkResampler?.reset()
    if (this.state.errorInfo?.code === "device-unavailable" && this.transportReadyForUplink) {
      this.setState({
        ...this.state,
        phase: "listening",
        error: undefined,
        errorInfo: undefined,
      })
    }
  }

  /** Switch audio output device without dropping the socket (PG5). */
  async setOutputDevice(deviceId: string | undefined): Promise<void> {
    this.options.outputDeviceId = deviceId
    await this.playback?.setOutputDevice?.(deviceId)
  }

  /** Reset the retry budget after the user explicitly asks to try again. */
  async retry(): Promise<void> {
    if (!this.started || this.reconnecting) return
    if (
      this.state.errorInfo?.code === "device-unavailable" &&
      this.capture &&
      this.transportReadyForUplink
    ) {
      try {
        await this.capture.setDevice(this.options.deviceId)
        this.uplinkResampler?.reset()
        this.setState({
          ...this.state,
          phase: "listening",
          error: undefined,
          errorInfo: undefined,
        })
        return
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)), "capture")
        return
      }
    }
    this.connectAbort?.abort()
    this.connectAbort = null
    this.rejectReadiness(new Error("live voice readiness was superseded"))
    this.resetConnectionState()
    const transport = this.transport
    this.transport = null
    transport?.close(4004, "manual reconnect")
    await this.reconnect()
  }

  /** Wait until the provider acknowledged config and the microphone is live. */
  waitUntilReady(): Promise<void> {
    return this.readiness?.promise ?? Promise.resolve()
  }

  /** Wait until uplink audio is queued; provider fallback remains legal before this point. */
  waitUntilFirstAudioFrame(): Promise<void> {
    return this.firstAudioFrame?.promise ?? Promise.resolve()
  }

  /** Tear the session down. Safe to call repeatedly. */
  async stop(): Promise<void> {
    this.started = false
    // Everything still awaiting (token mint, dial, readiness, microphone start)
    // compares against this and stands down instead of resurrecting the call.
    this.sessionEpoch++
    this.reconnectGeneration++
    this.connectAbort?.abort()
    this.connectAbort = null
    this.rejectReadiness(new Error("live voice connection was cancelled"))
    this.rejectFirstAudioFrame(new Error("live voice connection was cancelled"))
    this.clearPendingSoftInterruption()
    this.pushToTalkActive = false
    this.lifecyclePaused = false
    this.lifecycleMonitor?.dispose()
    this.lifecycleMonitor = null
    this.transportReadyForUplink = false
    this.playbackGeneration += 1
    this.cancelledResponseIds.clear()
    this.uplinkResampler = null
    this.uplinkResamplerRates = null
    this.assistantItemId = null
    this.assistantResponseId = null
    this.assistantResponseActive = false
    this.pendingAssistantFinal = null
    this.suppressAssistantOutput = false
    this.suppressedResponseId = null
    this.endTelling("interrupted")
    for (const entry of this.announcements.splice(0)) entry.settle({ end: "unsaid", said: "" })
    this.clearStallTimer()
    this.takeWords()
    this.endContinuous()
    // Invalidate before tearing anything down: a tool still running must not be
    // able to send its result into whatever session replaces this one, and its
    // gate release must not unmute that session's microphone.
    this.toolRuntime?.reset()
    this.toolRuntime = null
    this.gate.reset()
    // Detach every resource synchronously, before the first await, so nothing
    // created while the disposal is pending can slip past this teardown.
    const capture = this.capture
    const pendingCapture = this.pendingCapture
    this.capture = null
    this.pendingCapture = null
    // Stop an unconsumed preflight stream if stop() raced before openMicrophone().
    if (!capture && !pendingCapture && this.options.initialStream) {
      for (const track of this.options.initialStream.getTracks()) track.stop()
      this.options.initialStream = undefined
    }
    this.playback?.stop()
    this.playback = null
    const transport = this.transport
    this.transport = null
    if (transport) this.sayFarewell(transport)
    this.reconnecting = null
    this.setInputLevel(0)
    this.setState(createInitialLiveVoiceState())
    await Promise.all([capture?.dispose(), pendingCapture?.dispose()])
  }

  // ── Internals ───────────────────────────────────────────────────────

  /** A session that is billed by the second tells what it cost when it is closed. */
  private sayFarewell(transport: LiveVoiceTransport): void {
    const close = () => transport.close(1000, "client ended session")
    if (!this.activeSession.capabilities.continuous || !transport.isOpen) return close()
    const operationKey = `session:${this.connectionCount}`
    const end = (usage?: { seconds: number }) => {
      if (!this.farewells.delete(transport)) return
      clearTimeout(timer)
      if (usage) this.options.onUsage?.({ operationKey, usage, mode: "snapshot" })
      close()
    }
    const timer = setTimeout(end, FAREWELL_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.farewells.set(transport, end)
    transport.send({ type: "session-close" })
  }

  private endContinuous(): void {
    if (this.uplinkTimer !== null) clearInterval(this.uplinkTimer)
    this.uplinkTimer = null
    this.turns?.reset()
    this.turns = null
    this.handOvers?.reset()
    this.handOvers = null
    this.handedOver.clear()
  }

  /** Send silence for the time the microphone sent nothing: muted, held or gone. */
  private fillUplinkGap(): void {
    if (!this.transport?.isOpen || !this.transportReadyForUplink) return
    const now = (this.options.now ?? Date.now)()
    const gapMs = now - this.uplinkAt
    if (gapMs < UPLINK_GAP_MS) return
    this.uplinkAt = now
    const { inputSampleRate } = this.activeSession.capabilities
    const samples = Math.round((Math.min(gapMs, UPLINK_FILL_MAX_MS) / 1000) * inputSampleRate)
    this.transport.send({
      type: "input-audio-append",
      audio: encodeUplinkAudio(new Float32Array(samples)),
    })
  }

  /** Undefined when the call was cut off, and nobody waits for the answer. */
  private async runHandedOver(
    callId: string,
    { tool, arguments: args }: HandOverCall
  ): Promise<{ output: string; acted: boolean } | undefined> {
    await this.toolRuntime?.handleToolCall({
      callId,
      name: tool,
      arguments: JSON.stringify(args),
    })
    const answer = this.handedOver.get(callId)
    this.handedOver.delete(callId)
    return answer
  }

  private answerHandOver(id: string, text: string, how: "aloud" | "silent"): void {
    // After a "stop" it is only to be known, for when the person asks.
    const aloud = how === "aloud" && (this.options.now ?? Date.now)() >= this.silentUntil
    if (aloud) this.dropNextReply = false
    this.transport?.send(liveContextEvent(aloud ? "commentary" : "thinking", text, id))
  }

  /** Bind execution strictly to the active connection's advertised tool list (AV11). */
  private resolveAdvertisedToolNames(): ReadonlySet<string> | undefined {
    if (!usesCallTools(this.activeSession.capabilities)) return new Set<string>()
    if (this.activeSessionConfig?.tools !== undefined) {
      return new Set(this.activeSessionConfig.tools.map((tool) => tool.name))
    }
    if (this.options.tools !== undefined) {
      return new Set(this.options.tools.map((tool) => tool.name))
    }
    return this.options.toolExecution?.allowedToolNames
  }

  private sendMidCallSessionUpdateIfSupported(): void {
    if (
      !this.started ||
      !this.transport?.isOpen ||
      !this.activeSession.capabilities.supportsServerVad ||
      this.activeSession.capabilities.supportsMidCallSessionUpdate === false
    ) {
      return
    }
    const nextConfig = this.buildSessionUpdateConfig()
    this.activeSessionConfig = nextConfig
    assertLiveVoicePayloadPiiSafe(nextConfig)
    this.transport.send({ type: "session-update", config: nextConfig })
  }

  private buildSessionUpdateConfig(): RealtimeSessionConfig {
    const { instructions, voice, tools } = this.options
    const session = this.activeSession
    const capabilities = session.capabilities
    const turnDetection = buildLiveVoiceTurnDetection({
      provider: session.provider,
      capabilities,
      turnMode: this.turnMode,
    })
    const turnProviderOptions = buildLiveVoiceTurnProviderOptions({
      provider: session.provider,
      capabilities,
      turnMode: this.turnMode,
      interruptionMode: this.interruptionMode,
    })

    if (this.activeSessionConfig) {
      const existingOpts = { ...(this.activeSessionConfig.providerOptions ?? {}) }
      delete existingOpts.interruptResponse
      if (session.provider === "google") {
        delete existingOpts.realtimeInputConfig
      }
      const mergedOpts = { ...existingOpts, ...(turnProviderOptions ?? {}) }
      return {
        ...this.activeSessionConfig,
        turnDetection,
        ...(Object.keys(mergedOpts).length > 0
          ? { providerOptions: mergedOpts }
          : { providerOptions: undefined }),
      }
    }

    return {
      ...(instructions ? { instructions } : {}),
      ...(voice ? { voice } : {}),
      outputModalities: ["audio"],
      inputAudioFormat: { type: "audio/pcm", rate: capabilities.inputSampleRate },
      outputAudioFormat: { type: "audio/pcm", rate: capabilities.outputSampleRate },
      ...(capabilities.supportsInputTranscript ? { inputAudioTranscription: {} } : {}),
      ...(capabilities.supportsOutputTranscript ? { outputAudioTranscription: {} } : {}),
      turnDetection,
      // A provider with tools dormant must not be sent any, even if the caller
      // passed some — the capability table is the authority.
      ...(capabilities.supportsTools && tools?.length ? { tools } : {}),
      ...(turnProviderOptions ? { providerOptions: turnProviderOptions } : {}),
    }
  }

  private async handleOpen(): Promise<void> {
    const config = this.activeSessionConfig ?? this.buildSessionUpdateConfig()
    assertLiveVoicePayloadPiiSafe(config)
    this.transport?.send(
      this.activeSession.capabilities.continuous
        ? liveStartEvent(config, this.contextSeeds())
        : { type: "session-update", config }
    )
  }

  /**
   * What the provider is told of the conversation so far, before the microphone
   * opens, so the model is already oriented on the user's first word rather
   * than a sentence later.
   */
  private contextSeeds(): string[] {
    const { supportsContextSeed, contextSeedTokens } = this.activeSession.capabilities
    if (supportsContextSeed === false) return []
    let { seeds, truncated } = this.collectContextSeeds()
    if (contextSeedTokens !== undefined) {
      const fitted = fitLiveVoiceContext(seeds, contextSeedTokens)
      seeds = fitted.transcripts
      truncated ||= fitted.truncated
    }
    if (truncated && !this.state.contextTruncated) {
      this.setState({ ...this.state, contextTruncated: true })
    }
    return seeds
  }

  private collectContextSeeds(): { seeds: string[]; truncated: boolean } {
    const { contextTranscript } = this.options
    const seeds: string[] = []
    if (this.connectionCount === 1) {
      return { seeds: contextTranscript ? [contextTranscript] : [], truncated: false }
    }

    // A Gemini connection that resumed a checkpoint by handle already holds the
    // conversation up to that checkpoint — chat history and earlier live turns
    // included. The checkpoint can be older than the latest turns or miss a
    // revision to an earlier turn, so replay every turn whose final text differs
    // from the checkpoint snapshot (BV09).
    const resumed = this.activeSession.provider === "google" && this.connectionResumed
    const rawTurns = resumed
      ? this.state.turns.filter((turn) => this.checkpointTurnTextById.get(turn.id) !== turn.text)
      : this.state.turns

    const limits = this.options.contextLimits ?? DEFAULT_CONTEXT_LIMITS
    let truncated = false

    // Budget live turns (BV10): keep the newest turns within turnLimit & characterLimit.
    let budgetedTurns = rawTurns
    if (!resumed && limits.turnLimit > 0 && rawTurns.length > limits.turnLimit) {
      budgetedTurns = rawTurns.slice(rawTurns.length - limits.turnLimit)
      truncated = true
    }

    const lines = budgetedTurns.map(
      (turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`
    )
    let completedTranscript = lines.join("\n")
    if (!resumed && limits.characterLimit > 0) {
      while (lines.length > 1 && completedTranscript.length > limits.characterLimit) {
        lines.shift()
        truncated = true
        completedTranscript = lines.join("\n")
      }
    }

    // Each turn was screened alone. Side by side, a question can give away
    // what the number in the answer is.
    completedTranscript = screenLiveVoiceText(completedTranscript) ?? ""
    const fits =
      resumed || limits.characterLimit <= 0 || completedTranscript.length <= limits.characterLimit
    if (!fits) {
      completedTranscript = completedTranscript.slice(0, limits.characterLimit)
      truncated = true
    }

    if (!resumed && contextTranscript) {
      const remainingChars =
        limits.characterLimit > 0
          ? limits.characterLimit - completedTranscript.length
          : contextTranscript.length
      if (remainingChars <= 0) {
        truncated = true
      } else if (contextTranscript.length > remainingChars) {
        seeds.push(contextTranscript.slice(0, remainingChars))
        truncated = true
      } else {
        seeds.push(contextTranscript)
      }
    }

    if (completedTranscript) {
      // RealtimeModelV4 only accepts user-authored client text. Send one
      // explicitly labelled transcript rather than forging assistant items;
      // drafts and pending tool state never enter `state.turns`.
      seeds.push(completedTranscript)
    }
    return { seeds, truncated }
  }

  private async finishProviderReadiness(expectedTransport: LiveVoiceTransport): Promise<void> {
    const readiness = this.readiness
    if (!readiness || readiness.settled) return
    readiness.settled = true
    clearTimeout(readiness.timer)
    const epoch = this.sessionEpoch
    const cancelled = () => new Error("live voice connection was cancelled")
    const isCurrentConnection = () =>
      epoch === this.sessionEpoch && this.started && this.transport === expectedTransport
    try {
      if (!isCurrentConnection()) {
        readiness.reject(cancelled())
        return
      }
      if (!this.activeSession.capabilities.continuous) {
        for (const seed of this.contextSeeds()) {
          this.transport?.send(buildLiveVoiceContextEvent(seed))
        }
      }
      if (!this.capture) {
        await this.openMicrophone(expectedTransport)
        // Hung up or disconnected while the microphone was starting (AV02):
        // never transition back to listening or resolve readiness for a dead socket.
        if (!isCurrentConnection()) {
          const stale = this.capture as MicCapture | null
          if (stale && epoch !== this.sessionEpoch) {
            this.capture = null
            await stale.dispose()
          }
          readiness.reject(
            epoch !== this.sessionEpoch
              ? cancelled()
              : new Error("Realtime connection was lost during startup")
          )
          return
        }
      } else {
        // The hold of a dropped connection went with it, and left no trace on
        // the capture that outlived it.
        this.applyMicrophoneMute()
        this.setState({
          ...this.state,
          phase: "listening",
          error: undefined,
          errorInfo: undefined,
          reconnect: undefined,
        })
      }
      this.transportReadyForUplink = true
      if (!this.firstAudioFrameSent && !this.isCaptureMuted()) {
        this.armFirstAudioFrameTimer()
      }
      const connectDurationMs = Math.max(
        0,
        (this.options.now ?? Date.now)() - this.connectionStartedAt
      )
      this.updateMetrics({ connectDurationMs })
      this.track("voice.connection.ready", {
        provider: this.activeSession.provider,
        durationMs: connectDurationMs,
      })
      readiness.resolve()
    } catch (cause) {
      if (epoch !== this.sessionEpoch) {
        readiness.reject(cancelled())
        return
      }
      const error = cause instanceof Error ? cause : new Error(String(cause))
      readiness.reject(error)
      this.fail(error, "capture")
    }
  }

  private async openMicrophone(expectedTransport: LiveVoiceTransport): Promise<void> {
    const { deviceId, initialStream, createCapture = createMicCapture } = this.options
    const session = this.activeSession
    const wireRate = session.capabilities.inputSampleRate
    const epoch = this.sessionEpoch

    const capture = createCapture({
      sampleRate: wireRate,
      frameSamples: frameSamplesFor(wireRate),
      deviceId,
      initialStream,
      onFrame: (frame) => this.sendFrame(frame),
      onError: (error) => this.fail(error, "capture"),
      onTrackEnded: () => this.handleTrackEnded(),
      onTrackMuteChange: (muted) => this.handleTrackMuteChange(muted),
    })

    // Visible to stop() while starting: a hang-up during getUserMedia or the
    // worklet load disposes it, and start() releases what it acquired.
    this.pendingCapture = capture
    try {
      // A failed start releases whatever it acquired itself.
      await capture.start()
    } finally {
      if (this.pendingCapture === capture) this.pendingCapture = null
    }
    if (epoch !== this.sessionEpoch || !this.started || this.transport !== expectedTransport) {
      await capture.dispose()
      return
    }
    this.capture = capture
    this.transportReadyForUplink = true
    this.uplinkResampler = null
    this.uplinkResamplerRates = null
    this.applyMicrophoneMute()
    if (!this.firstAudioFrameSent && !this.isCaptureMuted()) {
      this.armFirstAudioFrameTimer()
    }
    this.setState({
      ...this.state,
      phase: "listening",
      error: undefined,
      errorInfo: undefined,
      reconnect: undefined,
    })
  }

  /** Handle an unexpected microphone track `ended` event (unplugged / OS revoked, BV22). */
  private handleTrackEnded(): void {
    if (!this.started) return
    this.uplinkResampler?.reset()
    this.setInputLevel(0)
    const error = new Error("Microphone input track ended")
    error.name = "NotFoundError"
    this.fail(error, "capture")
  }

  /** The user's mute, a tool hold or a lifecycle pause keeps the microphone shut. */
  private isMicrophoneHeldShut(): boolean {
    return this.state.muted || this.gate.suspended || this.lifecyclePaused
  }

  /** True whenever uplink microphone audio must be suppressed. */
  private isCaptureMuted(): boolean {
    return (
      this.isMicrophoneHeldShut() || (this.turnMode === "push-to-talk" && !this.pushToTalkActive)
    )
  }

  /** The capture is muted while the user muted it, PTT is released, lifecycle paused, or a tool hold is up. */
  private applyMicrophoneMute(): void {
    this.capture?.setMuted(this.isCaptureMuted())
    const microphoneHeld = this.gate.suspended
    if (microphoneHeld !== (this.state.microphoneHeld ?? false)) {
      this.setState({ ...this.state, microphoneHeld })
    }
  }

  /** Forget speech nobody sent, here and in the provider's buffer, so that a later turn cannot start with it. */
  private discardUnsentSpeech(): void {
    this.uplinkResampler?.reset()
    this.setInputLevel(0)
    if (!this.transport?.isOpen || !this.transportReadyForUplink) return
    this.transport.send({ type: "input-audio-clear" })
    // The provider will not hear that sentence end, so no reply comes from it.
    if (this.heardTurn === "speaking") this.heardTurn = null
    this.settleReply()
  }

  /**
   * Ask the provider for a reply, to what the person sent or to the tool
   * results it was just given.
   *
   * While it answers, was already asked, or the person holds to talk, the
   * request waits. Results also wait while the provider hears the person: the
   * reply to them comes after the results and takes them in.
   */
  private askForReply(reason: ReplyReason): void {
    if (this.activeSession.capabilities.repliesOnRequest === false) {
      if (reason !== "turn") return
      this.unanswered = true
      this.transport?.send({ type: "response-create" })
      this.watchForStall()
      return
    }
    if (
      this.assistantResponseActive ||
      this.replyAsked ||
      this.pushToTalkActive ||
      (reason === "results" && this.heardTurn)
    ) {
      if (this.replyOwed !== "turn") this.replyOwed = reason
      return
    }
    this.replyOwed = null
    this.replyAsked = reason
    this.transport?.send({ type: "response-create" })
    this.watchForStall()
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer)
    this.stallTimer = null
  }

  /**
   * Give up a turn or a reply of which nothing more comes. Gemini tells when a
   * noise begins and never that it was one, and a provider may drop a request.
   * The app would wait for either for the rest of the call.
   */
  private watchForStall(): void {
    this.clearStallTimer()
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null
      // Only Gemini leaves out the end of speech. Elsewhere the person still speaks.
      if (this.heardTurn === "finished" || this.activeSession.provider === "google") {
        this.heardTurn = null
      }
      this.unanswered = false
      this.dropNextReply = false
      this.replyAsked = null
      if (this.telling?.responseId === null) this.endTelling("interrupted")
      if (
        !this.heardTurn &&
        !this.isAssistantBusy() &&
        (this.state.phase === "speaking" || this.state.phase === "thinking")
      ) {
        this.setState({ ...this.state, phase: "listening", userDraft: undefined })
      }
      this.settleReply()
    }, GIVEN_UP_AFTER_MS)
    ;(this.stallTimer as unknown as { unref?: () => void }).unref?.()
  }

  /** Whether something the app says now would cut nobody off. */
  private isQuiet(): boolean {
    return (
      this.started &&
      this.transport?.isOpen === true &&
      this.transportReadyForUplink &&
      this.state.phase === "listening" &&
      !this.state.userDraft &&
      !this.lifecyclePaused &&
      !this.pushToTalkActive &&
      !this.gate.suspended &&
      !this.heardTurn &&
      !this.words &&
      !this.replyAsked &&
      !this.replyOwed &&
      !this.telling &&
      !this.isAssistantBusy()
    )
  }

  private announceWhenQuiet(): void {
    if (this.announcements.length === 0) {
      if (this.quietTimer !== null) clearInterval(this.quietTimer)
      this.quietTimer = null
      this.quietSince = null
      return
    }
    const now = (this.options.now ?? Date.now)()
    if (now < this.silentUntil || !this.isQuiet()) {
      this.quietSince = null
      return
    }
    this.quietSince ??= now
    if (now - this.quietSince < QUIET_BEFORE_ANNOUNCEMENT_MS) return
    this.quietSince = null
    const { id, text, settle } = this.announcements.shift()!
    this.telling = { id, settle, responseId: null, audible: false, said: "" }
    this.dropNextReply = false
    this.sendText(text, "app")
    this.askForReply("turn")
    this.setState({ ...this.state, phase: "thinking" })
  }

  private endTelling(ended: "told" | "interrupted"): void {
    const { telling } = this
    if (!telling) return
    this.telling = null
    const end = telling.audible ? ended : "unsaid"
    if (end === "told") {
      this.lastTold = telling.id
      this.utterance = null
    }
    telling.settle({ end, said: telling.said })
  }

  /** The reply that says the announcement was played to its end. */
  private finishTelling(): void {
    if (this.telling?.responseId && this.telling.responseId === this.assistantResponseId) {
      this.endTelling("told")
    }
  }

  private newUtterance(overVoice: boolean): Pick<HeardUtterance, "answers" | "overVoice"> {
    return { overVoice, ...(this.lastTold ? { answers: this.lastTold } : {}) }
  }

  private isVoiceAudible(): boolean {
    return this.playback?.state === "playing" || this.playback?.state === "paused"
  }

  /** The voice is to be heard, or was within this time. */
  private wasVoiceAudible(withinMs: number): boolean {
    return this.isVoiceAudible() || (this.options.now ?? Date.now)() - this.voiceEndedAt < withinMs
  }

  /** The person begins to speak, or the first words of it arrive. */
  private noteSpeech(overVoice: boolean): void {
    this.dropNextReply = false
    this.unanswered = true
    // Speech whose words never came may have been the app's own, so it stays in doubt.
    this.utterance = this.newUtterance(overVoice || this.utterance?.overVoice === true)
  }

  /** Keep words of an utterance until it is known, or likely, that they are all. */
  private gatherWords(itemId: string, transcript: string): void {
    const items = this.words?.items ?? new Map<string, string>()
    items.set(itemId, transcript)
    if (this.words) clearTimeout(this.words.timer)
    const timer = setTimeout(() => this.hear(this.takeWords()), WORDS_SETTLED_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.words = { items, timer }
  }

  private takeWords(): string {
    const { words } = this
    if (!words) return ""
    clearTimeout(words.timer)
    this.words = null
    return [...words.items.values()].join("")
  }

  private hear(transcript: string): void {
    if (!this.utterance) this.noteSpeech(this.wasVoiceAudible(VOICE_TAIL_BEFORE_WORDS_MS))
    const began = this.utterance!
    this.utterance = null
    const text = screenLiveVoiceText(transcript)
    if (!text) return
    const command = spokenCommand(text)
    if (command === "stop" || command === "quiet") {
      this.silence()
      this.handOvers?.dealtWithByApp()
    }
    this.options.onHeard?.({ text, ...began, ...(command ? { command } : {}) })
  }

  private settleReply(): void {
    if (this.replyOwed && this.transportReadyForUplink) this.askForReply(this.replyOwed)
  }

  private sendFrame(frame: CaptureFrame): void {
    const capture = this.capture
    const transport = this.transport
    if (!capture || !transport || !this.transportReadyForUplink) return
    // Enforce mute, push-to-talk gate, lifecycle pause, tool hold, and terminal error (AV01, AV03, BV21, PG3, PG5).
    if (this.isCaptureMuted() || this.state.phase === "error") return

    const wireRate = this.activeSession.capabilities.inputSampleRate
    this.publishInputLevel(frame.rms)
    let payload: Float32Array
    if (capture.sampleRateMatches) {
      payload = frame.samples
    } else {
      if (
        !this.uplinkResampler ||
        this.uplinkResamplerRates?.from !== capture.sampleRate ||
        this.uplinkResamplerRates?.to !== wireRate
      ) {
        this.uplinkResampler = createStreamingResampler(capture.sampleRate, wireRate)
        this.uplinkResamplerRates = { from: capture.sampleRate, to: wireRate }
      }
      payload = this.uplinkResampler.process(frame.samples)
      if (payload.length === 0) return
    }

    if (this.pushToTalkActive) this.pushToTalkAudioMs += (payload.length / wireRate) * 1000
    // A held sentence is sent as one turn, so a slow socket may delay it but not cut it.
    transport.send(
      { type: "input-audio-append", audio: encodeUplinkAudio(payload) },
      { keep: this.pushToTalkActive }
    )
    this.uplinkAt = (this.options.now ?? Date.now)()
    this.resolveFirstAudioFrame()
  }

  /** `expectedTransport` is absent for what {@link ContinuousTurns} makes of the events. */
  private handleServerEvent(
    event: RealtimeServerEvent,
    expectedTransport?: LiveVoiceTransport
  ): void {
    // Permanently ignore late/out-of-order events for responses cancelled on
    // this connection even after a newer response has started (AV04).
    if (this.isAssistantOutputEvent(event)) {
      const responseId = this.assistantEventResponseId(event)
      if (responseId && this.cancelledResponseIds.has(responseId)) {
        // It may have been in the way of the next one until now.
        if (event.type === "response-done") this.settleReply()
        return
      }
    }

    if (event.type === "response-created") {
      this.beginAssistantResponse(event.responseId)
      this.toolRuntime?.beginResponse(event.responseId)
      if (this.dropNextReply || this.pushToTalkActive || this.replyOwed === "turn") {
        // Dealt with already, or the answer to the turn before while the person
        // says or has sent more.
        this.dropNextReply = false
        this.bargeIn()
        this.settleReply()
        if (this.turns) {
          // It may start over. Only the person, the app or time ends the silence.
          this.dropNextReply = true
          this.watchForStall()
        }
        return
      }
    } else if (this.suppressAssistantOutput && this.isAssistantOutputEvent(event)) {
      const responseId = this.assistantEventResponseId(event)
      if (!responseId || responseId === this.suppressedResponseId) return
      // Gemini does not emit response-created. Its mapper advances the
      // synthetic responseId on the first event of the next model turn.
      this.beginAssistantResponse(responseId)
      if (this.dropBegunReply()) return
    } else if (this.isAssistantOutputEvent(event)) {
      const responseId = this.assistantEventResponseId(event)
      if (responseId && responseId !== this.assistantResponseId) {
        this.beginAssistantResponse(responseId)
        if (this.dropBegunReply()) return
      }
    }

    const readyEvent = this.activeSession.capabilities.continuous
      ? "session-started"
      : this.activeSession.provider === "google"
        ? "session-created"
        : "session-updated"
    const providerReady = event.type === readyEvent
    if (providerReady && expectedTransport) {
      this.uplinkAt = (this.options.now ?? Date.now)()
      void this.finishProviderReadiness(expectedTransport)
    }

    // Never jump to "listening" before provider config ACK and microphone
    // capture have actually completed (AV02).
    if (event.type === "session-created" || event.type === "session-updated") {
      if (!providerReady || !this.capture || !this.transportReadyForUplink) {
        return
      }
    }

    switch (event.type) {
      case "audio-delta":
        if (this.lastEndOfUtteranceAt !== null) {
          const eouToAudioMs = Math.max(
            0,
            (this.options.now ?? Date.now)() - this.lastEndOfUtteranceAt
          )
          this.pendingAudibleEouAt = this.lastEndOfUtteranceAt
          this.lastTransportFirstAudioMs = eouToAudioMs
          this.lastEndOfUtteranceAt = null
          this.updateMetrics({ lastFirstAudioMs: eouToAudioMs })
          this.track("voice.first-audio", {
            provider: this.activeSession.provider,
            eouToAudioMs,
          })
        }
        this.assistantResponseActive = true
        this.assistantPlaybackEnded = false
        this.activePlaybackGeneration = this.playbackGeneration
        this.assistantItemId = event.itemId
        this.playback?.enqueueBase64(event.delta)
        if (this.telling?.responseId === event.responseId) this.telling.audible = true
        break
      case "audio-done":
        this.playback?.endTurn()
        break
      case "speech-started": {
        this.noteSpeech(this.wasVoiceAudible(VOICE_TAIL_MS))
        // What was asked for before would begin over the person, who gets a reply to this.
        if (
          this.replyAsked !== null &&
          (this.telling?.responseId === null || this.interruptionMode === "immediate")
        ) {
          this.dropNextReply = true
        }
        if (this.telling?.responseId === null) this.endTelling("interrupted")
        this.heardTurn = "speaking"
        if (this.activeSession.provider === "google") this.watchForStall()
        if (this.isAssistantBusy()) {
          if (this.interruptionMode === "off") {
            return
          }
          if (this.interruptionMode === "confirm") {
            this.beginSoftInterruption()
            return
          }
        }
        this.bargeIn()
        break
      }
      case "speech-stopped":
        if (this.heardTurn) {
          // While it answers, the provider does not start a second reply by itself.
          this.heardTurn = this.assistantResponseActive ? null : "finished"
          if (this.heardTurn) this.watchForStall()
          // The one it starts now takes in the results it already has.
          if (this.heardTurn && this.replyOwed === "results") this.replyOwed = null
        }
        if (this.pendingSoftInterruptionTimer !== null) {
          // Brief sound ended before confirmation threshold — resume assistant playback (PG3).
          this.recoverFalseInterruption()
          return
        }
        this.lastEndOfUtteranceAt = (this.options.now ?? Date.now)()
        this.pendingAudibleEouAt = this.lastEndOfUtteranceAt
        break
      case "input-transcription-completed": {
        if (event.usage) {
          this.recordUsage(`in:${event.itemId}`, event.usage, "increment")
        }
        const raw = event.raw as
          | {
              inputTranscription?: { finished?: unknown }
              serverContent?: { inputTranscription?: { finished?: unknown } }
            }
          | undefined
        const finished = (raw?.serverContent?.inputTranscription ?? raw?.inputTranscription)
          ?.finished
        const unfinished = finished === false
        if (this.pendingSoftInterruptionTimer !== null) {
          const transcript = event.transcript ?? ""
          if (isBackchannelUtterance(transcript)) {
            this.utterance = null
            this.recoverFalseInterruption()
            return
          }
          if (transcript.trim()) {
            this.clearPendingSoftInterruption()
            this.bargeIn()
          }
        }
        if (
          !unfinished &&
          this.activeSession.provider === "google" &&
          this.lastEndOfUtteranceAt === null
        ) {
          this.lastEndOfUtteranceAt = (this.options.now ?? Date.now)()
          this.pendingAudibleEouAt = this.lastEndOfUtteranceAt
        }
        if (!unfinished) {
          // A reply that ended before these words did stands before them, played to its end or not.
          if (this.turns) this.commitPendingAssistantFinal()
          this.setState(
            reduceLiveVoiceServerEvent(this.state, event, { turnScope: this.turnScope() })
          )
          this.gatherWords(event.itemId, event.transcript ?? "")
          if (this.activeSession.provider !== "google" || finished === true) {
            this.hear(this.takeWords())
            return
          }
        }
        if (!this.utterance) this.noteSpeech(this.wasVoiceAudible(VOICE_TAIL_BEFORE_WORDS_MS))
        if (!this.assistantResponseActive) {
          this.watchForStall()
          if (this.turns) {
            // The last word that came is the nearest to an end of speech there is.
            this.lastEndOfUtteranceAt = (this.options.now ?? Date.now)()
            this.pendingAudibleEouAt = this.lastEndOfUtteranceAt
          }
        }
        if (!unfinished) return
        break
      }
      case "response-done": {
        this.assistantResponseActive = false
        if (event.usage) {
          this.recordUsage(`resp:${event.responseId}`, event.usage, "increment")
        }
        const status = event.status
        if (status === "failed" || status === "cancelled" || status === "incomplete") {
          this.pendingAssistantFinal = null
          this.interruptPlayback()
          this.endTelling("interrupted")
          if (event.responseId === this.heldResponseId) {
            this.toolRuntime?.endResponse(event.responseId)
          } else {
            this.toolRuntime?.abandonResponse(event.responseId)
          }
          this.settleReply()
        } else {
          this.playback?.endTurn()
          this.toolRuntime?.endResponse(event.responseId)
          this.settleReply()
          const stillPlaying =
            this.playback?.state === "playing" || this.playback?.state === "paused"
          if (stillPlaying) {
            // Keep UI in `responding` until local audio actually drains (BV07).
            return
          }
          this.commitPendingAssistantFinal()
          this.finishTelling()
        }
        break
      }
      case "audio-transcript-delta":
      case "text-delta":
        this.assistantResponseActive = true
        this.assistantItemId = event.itemId
        if (this.telling?.responseId === event.responseId) this.telling.said += event.delta ?? ""
        break
      case "audio-transcript-done":
      case "text-done":
        this.assistantItemId = event.itemId
        if (this.telling?.responseId === event.responseId) {
          const whole = event.type === "audio-transcript-done" ? event.transcript : event.text
          if (whole) this.telling.said = whole
        }
        this.pendingAssistantFinal = { event, scope: this.turnScope() }
        if (this.assistantPlaybackEnded) this.commitPendingAssistantFinal()
        // A final transcript is not verified until queued audio drains (or a
        // text-only response completes). Do not let the generic reducer persist it yet.
        return
      case "function-call-arguments-done":
        this.runToolCall(event)
        break
      case "error": {
        // Ignore benign race where a cancel arrived right after inference finished (BV24).
        if (isBenignCancelNotActiveError(event) && this.transport?.isOpen) {
          return
        }
        if (this.turns && this.transportReadyForUplink) {
          // It refuses a command and goes on. When it cannot go on, it closes.
          const { code } = classifyLiveVoiceError(new Error(event.message), { stage: "provider" })
          loggers.chat.warn("live-voice.command-refused", {
            code: event.code,
            message: event.message,
          })
          this.track("voice.error", { provider: this.activeSession.provider, code })
          return
        }
        const asked = this.replyAsked
        this.replyAsked = null
        // The reply that was to be dropped is not made at all.
        if (asked) this.dropNextReply = false
        if (this.telling?.responseId === null) this.endTelling("interrupted")
        if (isAlreadyAnsweringError(event) && this.transport?.isOpen) {
          // Nothing is lost: the request goes again when that answer ends.
          this.replyOwed ??= asked ?? "results"
          return
        }
        const nextState = reduceLiveVoiceServerEvent(this.state, event, {
          turnScope: this.turnScope(),
        })
        this.setState(nextState)
        if (nextState.errorInfo && !nextState.errorInfo.retryable) {
          // Terminal provider error: stop capturing and transmitting immediately (AV01).
          this.tearDownForFatalError()
        }
        return
      }
      case "audio-chunk":
        this.turns?.hearVoice(event)
        return
      case "transcript-fragment":
        this.turns?.readWords(event)
        return
      case "delegation-created":
        if (this.handOvers) this.handOvers.begin(event.delegationId)
        else this.answerHandOver(event.delegationId, NOTHING_TO_HAND_TO, "aloud")
        return
      case "session-usage":
        this.recordSessionUsage(event.usage)
        return
      case "session-closed": {
        this.recordSessionUsage(event.usage)
        if (event.reason === "content") {
          this.fail(
            new Error("The provider ended the call because of its content rules"),
            "provider"
          )
          return
        }
        this.transport?.close(1000, "provider ended session")
        this.handleClose()
        return
      }
      case "custom":
        this.handleCustomEvent(event)
        break
      default:
        break
    }

    this.setState(reduceLiveVoiceServerEvent(this.state, event, { turnScope: this.turnScope() }))
  }

  /** Turn-id scope of the current connection (see `liveVoiceTurnId`). */
  private turnScope(): string {
    return String(this.connectionCount)
  }

  /**
   * Run a tool the model asked for.
   *
   * When no executor was configured the call is still answered: a function call
   * left without an output stalls the model mid-conversation with the
   * microphone open, which reads to the user as the assistant having frozen.
   */
  private runToolCall(
    event: Extract<RealtimeServerEvent, { type: "function-call-arguments-done" }>
  ): void {
    const call = {
      callId: event.callId,
      name: event.name,
      arguments: event.arguments,
      responseId: event.responseId,
    }

    if (!this.toolRuntime) {
      this.transport?.send({
        type: "conversation-item-create",
        item: {
          type: "function-call-output",
          callId: call.callId,
          name: call.name,
          output: serializeToolOutput({ error: "tool calling is not available in this session" }),
        },
      })
      this.askForReply("results")
      return
    }

    // Fire and forget: the runtime never rejects and owns its own error paths,
    // and blocking the event loop here would stall inbound audio.
    void this.toolRuntime.handleToolCall(call)
  }

  /**
   * The user started talking over the assistant. Stop the audio and tell the
   * provider how much of its reply was actually heard, so its transcript
   * matches the conversation the user experienced.
   */
  private bargeIn(): void {
    this.clearPendingSoftInterruption()
    // One that only its end was missing from was heard, and stays in the history.
    this.turns?.settleReply()
    const playback = this.playback
    if (!playback) return

    const playbackActive = this.isVoiceAudible()
    const wasResponseActive = this.assistantResponseActive
    const interrupted = playbackActive || wasResponseActive
    if (!interrupted) {
      this.assistantItemId = null
      return
    }
    const interruptedDraft = this.state.assistantDraft.trim()
    this.endTelling("interrupted")
    this.suppressAssistantOutput = true
    this.suppressedResponseId = this.assistantResponseId
    if (this.assistantResponseId) {
      this.cancelledResponseIds.add(this.assistantResponseId)
      this.toolRuntime?.abandonResponse(this.assistantResponseId)
    }
    this.assistantResponseActive = false

    // Only cancel remote inference while the provider is actually generating;
    // when response-done already landed and only local PCM is draining, sending
    // response.cancel causes providers like Qwen to return an error (BV24).
    if (wasResponseActive) {
      this.transport?.send({ type: "response-cancel" })
      this.turns?.cut()
    }

    // Read before interrupting — `interrupt()` rewinds the played clock.
    const audioEndMs = playback.playedMs()
    this.interruptPlayback()
    this.updateMetrics({
      interruptionCount: (this.state.metrics?.interruptionCount ?? 0) + 1,
    })
    this.track("voice.interrupted", {
      provider: this.activeSession.provider,
      playedMs: audioEndMs,
    })

    const itemId = this.assistantItemId
    if (playbackActive && itemId && audioEndMs > 0) {
      this.transport?.send({
        type: "conversation-item-truncate",
        itemId,
        contentIndex: 0,
        audioEndMs,
      })
    }
    if (playbackActive || !this.assistantPlaybackEnded) {
      this.pendingAssistantFinal = null
      this.setState({
        ...this.state,
        assistantDraft: "",
        ...(interruptedDraft ? { interruptedAssistantDraft: interruptedDraft } : {}),
        turns: itemId
          ? this.state.turns.filter((turn) => turn.id !== liveVoiceTurnId(this.turnScope(), itemId))
          : this.state.turns,
      })
    }
    this.assistantItemId = null
  }

  private interruptPlayback(): void {
    this.playbackGeneration += 1
    if (this.isVoiceAudible()) {
      this.voiceEndedAt = (this.options.now ?? Date.now)()
    }
    this.playback?.interrupt()
  }

  /**
   * Freeze connection-scoped playback, uplink, tool executions, and audio holds
   * whenever a socket closes or is replaced (AV03, AV06).
   */
  private resetConnectionState(): void {
    // The next connection is told what was said, up to the last word.
    this.settleTurns()
    this.turns?.reset()
    this.handOvers?.reset()
    this.transportReadyForUplink = false
    this.clearPendingSoftInterruption()
    this.cancelPushToTalk()
    this.heardTurn = null
    this.replyAsked = null
    this.replyOwed = null
    this.heldResponseId = null
    this.dropNextReply = false
    this.unanswered = false
    this.clearStallTimer()
    this.takeWords()
    this.utterance = null
    this.endTelling("interrupted")
    this.interruptPlayback()
    this.pendingAssistantFinal = null
    this.assistantResponseActive = false
    this.assistantItemId = null
    this.assistantResponseId = null
    this.suppressAssistantOutput = false
    this.suppressedResponseId = null
    this.cancelledResponseIds.clear()
    this.toolRuntime?.reset()
    this.gate.reset()
    if (this.state.assistantDraft || this.state.userDraft) {
      this.setState({
        ...this.state,
        assistantDraft: "",
        userDraft: undefined,
      })
    }
  }

  /**
   * Stop capture, playback, socket, and tools after a non-retryable terminal
   * error while preserving `state.phase === "error"` for the UI (AV01).
   */
  private tearDownForFatalError(): void {
    this.transportReadyForUplink = false
    this.connectAbort?.abort()
    this.connectAbort = null
    this.rejectReadiness(new Error("live voice session failed"))
    this.rejectFirstAudioFrame(new Error("live voice session failed"))
    this.resetConnectionState()
    const capture = this.capture
    const pendingCapture = this.pendingCapture
    this.capture = null
    this.pendingCapture = null
    this.playback?.stop()
    this.playback = null
    const transport = this.transport
    this.transport = null
    transport?.close(4000, "fatal live voice error")
    this.setInputLevel(0)
    void Promise.all([capture?.dispose(), pendingCapture?.dispose()])
  }

  private handleClose(): void {
    if (!this.started) return
    const error = new Error("Realtime connection was lost")
    this.rejectReadiness(error)
    this.transport = null
    // Always cancel in-flight tools, audio holds, and stale playback on EVERY
    // disconnect — including while a reconnect attempt is in progress (AV03, AV06).
    this.resetConnectionState()
    if (this.reconnecting) return
    if (!this.firstAudioFrameSent) {
      this.rejectFirstAudioFrame(error)
      this.fail(error, "provider")
      return
    }
    if (!this.capture || !this.options.reconnectSession) {
      this.fail(new Error("Realtime connection was lost"), "provider")
      return
    }
    void this.reconnect()
  }

  private fail(error: Error, stage?: "capture" | "provider"): void {
    if (!this.firstAudioFrameSent) this.rejectFirstAudioFrame(error)
    this.options.onError?.(error)
    const errorInfo = classifyLiveVoiceError(error, stage ? { stage } : undefined)
    this.track("voice.error", {
      provider: this.activeSession.provider,
      code: errorInfo.code,
    })
    this.setState({
      ...this.state,
      phase: "error",
      error: errorInfo.message,
      errorInfo,
      reconnect: undefined,
    })
    if (!errorInfo.retryable) {
      this.tearDownForFatalError()
    }
  }

  private setState(next: LiveVoiceState): void {
    if (next === this.state) return
    this.state = next
    for (const listener of this.listeners) listener()
  }

  private publishInputLevel(rms: number): void {
    const now = (this.options.now ?? Date.now)()
    if (now - this.lastInputLevelAt < 100) return
    this.lastInputLevelAt = now
    const next = this.state.muted ? 0 : Math.max(0, Math.min(1, rms))
    this.setInputLevel(next)
  }

  private setInputLevel(next: number): void {
    if (next === this.inputLevel) return
    this.inputLevel = next
    for (const listener of this.inputLevelListeners) listener()
  }

  private async connectActiveSession(): Promise<void> {
    const { createTransport = createLiveVoiceTransport } = this.options
    this.transportReadyForUplink = false
    this.toolRuntime?.reset()
    this.gate.reset()
    this.cancelledResponseIds.clear()
    this.beginReadiness()
    const transport = createTransport({
      adapter: this.activeAdapter,
      onServerEvent: (event) => {
        if (this.transport === transport) this.handleServerEvent(event, transport)
        else if (event.type === "session-closed") this.farewells.get(transport)?.(event.usage)
      },
      onOpen: () => {
        if (this.transport !== transport) return
        this.connectionCount++
        this.secondsBefore = this.state.usage?.seconds ?? 0
        void this.handleOpen().catch((cause) => {
          const error = cause instanceof Error ? cause : new Error(String(cause))
          this.started = false
          this.rejectReadiness(error)
          this.fail(error, "provider")
          this.transport?.close(4003, "session config rejected")
          this.transport = null
        })
      },
      onClose: () => {
        if (this.transport === transport) this.handleClose()
        else this.farewells.get(transport)?.()
      },
      onError: (error) => {
        if (this.transport === transport) this.fail(error, "provider")
      },
    })
    this.transport = transport
    this.connectionStartedAt = (this.options.now ?? Date.now)()
    const abort = new AbortController()
    this.connectAbort = abort
    try {
      await transport.connect(this.activeSession, {
        timeoutMs: this.options.connectTimeoutMs ?? 10_000,
        signal: abort.signal,
      })
    } finally {
      if (this.connectAbort === abort) this.connectAbort = null
    }
  }

  private reconnect(): Promise<void> {
    if (this.reconnecting) return this.reconnecting
    const generation = ++this.reconnectGeneration
    const run = this.runReconnectAttempts(generation).finally(() => {
      if (this.reconnectGeneration === generation) this.reconnecting = null
    })
    this.reconnecting = run
    return run
  }

  private async runReconnectAttempts(generation: number): Promise<void> {
    const sleep =
      this.options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
    let lastError = new Error("Realtime connection was lost")
    const epoch = this.sessionEpoch
    // Checked after every await: a hang-up or a newer reconnect owns the
    // session from then on, and this attempt must not dial or report anything.
    const current = () =>
      this.started && generation === this.reconnectGeneration && epoch === this.sessionEpoch

    for (let index = 0; index < RECONNECT_DELAYS_MS.length; index++) {
      if (!current()) return
      const attempt = index + 1
      this.setState({
        ...this.state,
        phase: "reconnecting",
        error: undefined,
        errorInfo: undefined,
        reconnect: { attempt, maxAttempts: RECONNECT_DELAYS_MS.length },
      })
      this.track("voice.reconnect", {
        provider: this.activeSession.provider,
        attempt,
        outcome: "started",
      })
      if (RECONNECT_DELAYS_MS[index] > 0) await sleep(RECONNECT_DELAYS_MS[index])
      if (!current()) return

      // Only the first attempt resumes by handle. If it failed, the handle may
      // be what the provider refused; later attempts start cold and re-seed
      // the conversation instead of retrying the same refusal.
      const resumptionHandle =
        index === 0 && this.activeSession.provider === "google" ? this.resumptionHandle : undefined
      try {
        const refreshed = await this.options.reconnectSession?.({ resumptionHandle })
        if (!current()) return
        if (!refreshed) throw new Error("Realtime reconnect is unavailable")
        if (refreshed.session.provider !== this.activeSession.provider) {
          throw new Error("Realtime reconnect attempted to switch providers")
        }
        this.activeSession = refreshed.session
        this.activeAdapter = refreshed.adapter
        this.activeSessionConfig = refreshed.sessionConfig
        this.turnMode = resolveEffectiveTurnMode(this.turnMode, refreshed.session.capabilities)
        if (this.activeSessionConfig) {
          this.activeSessionConfig = this.buildSessionUpdateConfig()
        }
        this.toolRuntime?.setAllowedToolNames(this.resolveAdvertisedToolNames())
        this.connectionResumed = resumptionHandle !== undefined
        await this.connectActiveSession()
        if (!current()) return
        await this.waitUntilReady()
        if (!current()) return
        this.updateMetrics({
          reconnectCount: (this.state.metrics?.reconnectCount ?? 0) + 1,
        })
        this.track("voice.reconnect", {
          provider: this.activeSession.provider,
          attempt,
          outcome: "succeeded",
        })
        return
      } catch (cause) {
        // stop() already closed whatever this attempt opened.
        if (!current()) return
        lastError = cause instanceof Error ? cause : new Error(String(cause))
        this.resetConnectionState()
        this.transport?.close(4001, "reconnect attempt failed")
        this.transport = null
        this.track("voice.reconnect", {
          provider: this.activeSession.provider,
          attempt,
          outcome: "failed",
        })
      }
    }

    if (current()) this.fail(lastError, "provider")
  }

  private handleCustomEvent(event: Extract<RealtimeServerEvent, { type: "custom" }>): void {
    if (event.usage) {
      this.recordUsage(`custom:${this.connectionCount}:${event.rawType}`, event.usage, "snapshot")
    }
    const raw = event.raw as
      | {
          sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean }
          goAway?: { timeLeft?: string }
          toolCallCancellation?: { ids?: string[] }
          voiceActivity?: { voiceActivityType?: string; activityType?: string }
          usageMetadata?: {
            promptTokenCount?: number
            responseTokenCount?: number
            cachedContentTokenCount?: number
          }
        }
      | undefined
    if (raw?.usageMetadata && !event.usage) {
      this.recordUsage(
        `gemini-usage:${this.connectionCount}:${event.rawType}`,
        {
          inputTokens: raw.usageMetadata.promptTokenCount,
          outputTokens: raw.usageMetadata.responseTokenCount,
          cachedInputTokens: raw.usageMetadata.cachedContentTokenCount,
        },
        "snapshot"
      )
    }
    if (this.activeSession.provider !== "google") return
    if (event.rawType === "toolCallCancellation") {
      for (const callId of raw?.toolCallCancellation?.ids ?? []) this.toolRuntime?.cancel(callId)
      return
    }
    if (event.rawType === "voiceActivity") {
      const activityType = raw?.voiceActivity?.voiceActivityType ?? raw?.voiceActivity?.activityType
      if (activityType === "ACTIVITY_END") {
        // Gemini reports end-of-user-speech through voiceActivity custom events (BV17).
        this.lastEndOfUtteranceAt = (this.options.now ?? Date.now)()
        this.pendingAudibleEouAt = this.lastEndOfUtteranceAt
      }
      return
    }
    if (event.rawType === "sessionResumptionUpdate") {
      const update = raw?.sessionResumptionUpdate
      // `resumable: false` does not invalidate the previous handle; it only means
      // the newest state is not checkpointed yet, so the old handle is kept.
      if (update?.resumable && update.newHandle) {
        this.resumptionHandle = update.newHandle
        this.checkpointTurnTextById = new Map(this.state.turns.map((turn) => [turn.id, turn.text]))
      }
      return
    }
    if (event.rawType === "goAway" && this.capture && !this.reconnecting) {
      this.resetConnectionState()
      const transport = this.transport
      this.transport = null
      transport?.close(4002, "provider requested reconnect")
      if (!this.firstAudioFrameSent) {
        const error = new Error("Realtime connection was lost before the first audio frame")
        this.rejectFirstAudioFrame(error)
        this.fail(error, "provider")
        return
      }
      void this.reconnect()
    }
  }

  private isAssistantOutputEvent(event: RealtimeServerEvent): boolean {
    return (
      event.type === "audio-delta" ||
      event.type === "audio-done" ||
      event.type === "audio-transcript-delta" ||
      event.type === "audio-transcript-done" ||
      event.type === "text-delta" ||
      event.type === "text-done" ||
      event.type === "response-done" ||
      event.type === "function-call-arguments-delta" ||
      event.type === "function-call-arguments-done"
    )
  }

  private assistantEventResponseId(event: RealtimeServerEvent): string | null {
    return "responseId" in event && typeof event.responseId === "string" ? event.responseId : null
  }

  /** End a reply that has just begun and that nobody is to hear. */
  private dropBegunReply(): boolean {
    if (!this.dropNextReply) return false
    this.dropNextReply = false
    this.bargeIn()
    return true
  }

  private beginAssistantResponse(responseId: string): void {
    if (this.telling?.responseId === null) this.telling.responseId = responseId
    else this.endTelling("interrupted")
    this.lastTold = null
    // One that was asked for says nothing about whether the person has finished.
    if (this.replyAsked === null || this.heardTurn === "finished") this.heardTurn = null
    // What is still owed came too late for this one, and is asked for after it.
    this.replyAsked = null
    this.unanswered = false
    this.clearStallTimer()
    this.suppressAssistantOutput = false
    this.suppressedResponseId = null
    this.assistantResponseId = responseId
    this.assistantResponseActive = true
    this.assistantItemId = null
    this.assistantPlaybackEnded = false
    this.pendingAssistantFinal = null
  }

  private handlePlaybackEnded(): void {
    // Ignore stale playback-ended callbacks from a previous/interrupted turn (AV03).
    if (this.activePlaybackGeneration !== this.playbackGeneration) return
    this.assistantPlaybackEnded = true
    this.voiceEndedAt = (this.options.now ?? Date.now)()
    this.commitPendingAssistantFinal()
    if (this.assistantResponseActive) return
    if (this.state.phase === "responding") this.setState({ ...this.state, phase: "listening" })
    this.finishTelling()
  }

  private handlePlaybackAudibleStart(): void {
    if (this.activePlaybackGeneration !== this.playbackGeneration) return
    if (this.pendingAudibleEouAt === null) return
    const audibleMs = Math.max(0, (this.options.now ?? Date.now)() - this.pendingAudibleEouAt)
    this.pendingAudibleEouAt = null
    this.updateMetrics({ lastAudibleFirstAudioMs: audibleMs })
    this.track("voice.first-audible-audio", {
      provider: this.activeSession.provider,
      eouToAudioMs: this.lastTransportFirstAudioMs ?? audibleMs,
      eouToAudibleAudioMs: audibleMs,
    })
  }

  private isAssistantBusy(): boolean {
    return (
      this.assistantResponseActive || this.isVoiceAudible() || this.state.phase === "responding"
    )
  }

  private beginSoftInterruption(): void {
    if (this.pendingSoftInterruptionTimer !== null) return
    this.playback?.pause?.()
    const confirmMs = this.options.interruptionConfirmMs ?? DEFAULT_INTERRUPTION_CONFIRM_MS
    const timer = setTimeout(() => {
      if (this.pendingSoftInterruptionTimer !== timer) return
      this.pendingSoftInterruptionTimer = null
      this.bargeIn()
      this.setState({
        ...this.state,
        phase: "speaking",
        assistantDraft: "",
        userDraft: undefined,
      })
    }, confirmMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.pendingSoftInterruptionTimer = timer
  }

  private clearPendingSoftInterruption(): void {
    if (this.pendingSoftInterruptionTimer === null) return
    clearTimeout(this.pendingSoftInterruptionTimer)
    this.pendingSoftInterruptionTimer = null
  }

  private recoverFalseInterruption(): void {
    this.clearPendingSoftInterruption()
    this.playback?.resume?.()
    this.updateMetrics({
      falseInterruptionCount: (this.state.metrics?.falseInterruptionCount ?? 0) + 1,
    })
  }

  private recordUsage(
    operationKey: string,
    usage: RealtimeUsage | { seconds?: number },
    mode: "increment" | "snapshot"
  ): void {
    const nextUsage = applyLiveVoiceUsage(this.state.usage, usage, mode)
    if (!nextUsage || nextUsage === this.state.usage) return
    this.setState({ ...this.state, usage: nextUsage })
    this.options.onUsage?.({ operationKey, usage, mode })
  }

  /** Each connection counts its seconds from zero. */
  private recordSessionUsage(usage: { seconds: number }): void {
    const total = { seconds: this.secondsBefore + usage.seconds }
    const next = applyLiveVoiceUsage(this.state.usage, total, "snapshot")
    if (next) this.setState({ ...this.state, usage: next })
    this.options.onUsage?.({
      operationKey: `session:${this.connectionCount}`,
      usage,
      mode: "snapshot",
    })
  }

  private updateMetrics(patch: Partial<NonNullable<LiveVoiceState["metrics"]>>): void {
    const current = this.state.metrics ?? createEmptyLiveVoiceMetrics()
    this.setState({
      ...this.state,
      metrics: { ...current, ...patch },
    })
  }

  private handleTrackMuteChange(muted: boolean): void {
    if (!this.started) return
    if (muted) {
      // OS muted the input track (phone call, Siri, audio focus preemption, PG5).
      this.pauseForLifecycle("os-interruption")
      return
    }
    if (this.state.audioLifecycle?.phase === "interrupted") {
      this.resumeFromLifecycle()
    }
  }

  private handleForegroundReturn(): void {
    if (!this.started) return
    // Returning from background unlocks AudioContext if possible, while keeping
    // the explicit Resume button visible so the mic does not hot-open unexpectedly.
    void this.playback?.ensureRunning?.()
  }

  private handleAudioRouteChange(event: LiveVoiceAudioRouteChangeEvent): void {
    if (!this.started) return
    const anyDeviceLost = event.activeDeviceLost || Boolean(event.activeOutputDeviceLost)
    this.setState({
      ...this.state,
      audioLifecycle: {
        phase: "route-changed",
        reason: anyDeviceLost ? "device-lost" : "route-changed",
        routeLabel: event.routeLabel ?? event.outputRouteLabel,
        updatedAt: (this.options.now ?? Date.now)(),
      },
    })
    if (event.activeDeviceLost && this.capture) {
      // Selected Bluetooth/USB microphone disappeared — fall back to system default automatically.
      void this.setDevice(undefined).catch((cause) => {
        this.fail(cause instanceof Error ? cause : new Error(String(cause)), "capture")
      })
    }
    if (event.activeOutputDeviceLost && this.playback) {
      // Selected Bluetooth/USB output disappeared — fall back to system default output sink.
      void this.setOutputDevice(undefined).catch(() => undefined)
    }
  }

  private commitPendingAssistantFinal(): void {
    const pending = this.pendingAssistantFinal
    if (!pending || this.suppressAssistantOutput) return
    this.pendingAssistantFinal = null
    const nextState = reduceLiveVoiceServerEvent(this.state, pending.event, {
      turnScope: pending.scope,
    })
    this.setState(
      nextState.interruptedAssistantDraft
        ? { ...nextState, interruptedAssistantDraft: undefined }
        : nextState
    )
  }

  private beginFirstAudioFrame(): void {
    this.rejectFirstAudioFrame(new Error("live voice first audio wait was superseded"))
    let resolvePromise: () => void = () => undefined
    let rejectPromise: (error: Error) => void = () => undefined
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    void promise.catch(() => undefined)
    this.firstAudioFrameSent = false
    this.firstAudioFrame = {
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer: null,
      settled: false,
    }
  }

  private maybeArmFirstAudioFrameTimer(): void {
    if (
      this.capture &&
      this.transportReadyForUplink &&
      !this.firstAudioFrameSent &&
      !this.isCaptureMuted()
    ) {
      this.armFirstAudioFrameTimer()
    }
  }

  private armFirstAudioFrameTimer(): void {
    const first = this.firstAudioFrame
    if (!first || first.settled || first.timer) return
    const timeoutMs =
      this.options.firstAudioFrameTimeoutMs ?? this.options.connectTimeoutMs ?? 10_000
    if (timeoutMs <= 0) return
    first.timer = setTimeout(() => {
      if (first.settled) return
      const error = new Error(`live voice first audio frame timed out after ${timeoutMs}ms`)
      this.rejectFirstAudioFrame(error)
      this.fail(error, "capture")
    }, timeoutMs)
    ;(first.timer as unknown as { unref?: () => void }).unref?.()
  }

  private resolveFirstAudioFrame(): void {
    const first = this.firstAudioFrame
    if (!first || first.settled) return
    first.settled = true
    if (first.timer) clearTimeout(first.timer)
    first.timer = null
    this.firstAudioFrameSent = true
    first.resolve()
  }

  private rejectFirstAudioFrame(error: Error): void {
    const first = this.firstAudioFrame
    if (!first || first.settled) return
    first.settled = true
    if (first.timer) clearTimeout(first.timer)
    first.timer = null
    first.reject(error)
  }

  private beginReadiness(): void {
    this.rejectReadiness(new Error("live voice readiness was superseded"))
    let resolvePromise: () => void = () => undefined
    let rejectPromise: (error: Error) => void = () => undefined
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    void promise.catch(() => undefined)
    const timeoutMs = this.options.connectTimeoutMs ?? 10_000
    const readiness = {
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer: setTimeout(() => {
        const error = new Error(`live voice provider readiness timed out after ${timeoutMs}ms`)
        this.rejectReadiness(error)
        this.fail(error)
      }, timeoutMs),
      settled: false,
    }
    ;(readiness.timer as unknown as { unref?: () => void }).unref?.()
    this.readiness = readiness
  }

  private rejectReadiness(error: Error): void {
    const readiness = this.readiness
    if (!readiness || readiness.settled) return
    readiness.settled = true
    clearTimeout(readiness.timer)
    readiness.reject(error)
  }
}

export function createLiveVoiceController(
  options: LiveVoiceControllerOptions
): LiveVoiceController {
  return new LiveVoiceController(options)
}
