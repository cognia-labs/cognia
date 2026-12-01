"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"
import {
  AudioLinesIcon,
  AudioWaveformIcon,
  CornerDownLeftIcon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"
import {
  MicSelector,
  MicSelectorContent,
  MicSelectorEmpty,
  MicSelectorItem,
  MicSelectorLabel,
  MicSelectorList,
  MicSelectorTrigger,
  MicSelectorValue,
} from "@/components/ai-elements/mic-selector"
import { Persona, type PersonaState } from "@/components/ai-elements/persona"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useLiveVoiceInputLevel, useLiveVoiceState } from "@/hooks/voice/use-live-voice"
import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { createLiveVoiceController, type LiveVoiceController } from "@/lib/voice/live/controller"
import { preflightMicrophone, type MediaStreamLike } from "@/lib/voice/live/capture"
import {
  LiveVoiceUnavailableError,
  explainLiveVoiceUnavailability,
  resolveLiveVoiceSession,
  selectLiveVoiceCandidates,
  type LiveVoiceUnavailableReason,
} from "@/lib/voice/live/session"
import { buildLiveVoiceRuntimeBindings } from "@/lib/voice/live/runtime-bindings"
import {
  archiveBlankChatLiveVoiceCall,
  createLiveVoiceTurnPersister,
  type LiveVoiceTurnPersister,
  type LiveVoiceTurnProvenance,
} from "@/lib/voice/live/persist-turns"
import {
  classifyLiveVoiceError,
  screenLiveVoiceText,
  type LiveVoiceErrorCode,
  type LiveVoiceErrorInfo,
  type LiveVoiceTurn,
} from "@/lib/voice/live/reducer"
import { DEFAULT_LIVE_VOICE_SETTINGS } from "@cognia/agent-config-types"
import { useChatStore } from "@/stores/chat/chat-store"
import { ensureSpeechProviderKeys, useSpeechProviderKeys } from "@/lib/speech/provider-keys"
import { speechSettingsView, useSpeechSettingsView } from "@/lib/speech/settings"
import { ttsOrchestrator } from "@/lib/tts/tts-orchestrator"
import { cn } from "@/lib/utils"
import type { LiveVoiceState } from "@/lib/voice/live/reducer"
import type { RealtimeToolRecord } from "@/lib/voice/live/tool-runtime"

interface LiveVoiceDialogProps {
  disabled?: boolean
  /** Enclosing pane session id (`null` for a blank composer, `undefined` to fall back to focused chat) (LV1). */
  sessionId?: string | null
  onUserTranscript?: (text: string) => void
}

/**
 * Which message explains a failed start.
 *
 * Kept as a translation-key suffix rather than a sentence so the four
 * "nothing to dial" situations stay distinguishable — "no provider configured"
 * and "your key was rejected" need very different next actions from the user.
 */
type StartFailure = LiveVoiceUnavailableReason

const UNAVAILABLE_MESSAGE_KEYS: Record<StartFailure, string> = {
  disabled: "errors.disabled",
  "no-deployments": "errors.noDeployments",
  "missing-credential": "errors.missingCredential",
  "none-eligible": "errors.noneEligible",
}

const PERSONA_STATE_BY_PHASE: Record<LiveVoiceState["phase"], PersonaState> = {
  idle: "asleep",
  connecting: "thinking",
  reconnecting: "thinking",
  listening: "listening",
  speaking: "listening",
  thinking: "thinking",
  responding: "speaking",
  error: "asleep",
}

const ERROR_MESSAGE_KEYS: Record<LiveVoiceErrorCode, string> = {
  "device-permission": "errors.codes.devicePermission",
  "device-unavailable": "errors.codes.deviceUnavailable",
  authentication: "errors.codes.authentication",
  "rate-limit": "errors.codes.rateLimit",
  "connection-timeout": "errors.codes.connectionTimeout",
  network: "errors.codes.network",
  "session-expired": "errors.codes.sessionExpired",
  "provider-error": "errors.codes.provider",
}

const LIVE_VOICE_START_CANCELLED = Symbol("live-voice-start-cancelled")

/** What the connected call is missing, so the dialog can say so. */
interface LiveVoiceDegradation {
  history: boolean
  tools: boolean
  droppedTools: number
  contextTruncated?: boolean
}

interface BlankChatCallMeta {
  callId: string
  provenance: LiveVoiceTurnProvenance
  startedAt: number
  scope: DatabaseScopeSnapshot
}

export function LiveVoiceDialog({
  disabled,
  sessionId: paneSessionId,
  onUserTranscript,
}: LiveVoiceDialogProps) {
  const t = useTranslations("chat.composer.voice.live")
  const settings = useSpeechSettingsView((s) => s)
  const providerKeys = useSpeechProviderKeys((keys) => keys)
  const saveSettings = speechSettingsView.update
  // Bind to the enclosing composer pane's session (LV1): `undefined` means the
  // caller did not pass a pane session id (fall back to focused activeSessionId);
  // `null` means a blank/hero composer with no session yet.
  const activeSessionId = useChatStore((store) => store.activeSessionId)
  const sessionId = paneSessionId === undefined ? activeSessionId : paneSessionId
  const chatStatus = useChatStore((store) =>
    sessionId
      ? (store.sessions?.[sessionId]?.status ??
        (sessionId === store.activeSessionId ? store.status : "idle"))
      : "idle"
  )
  const sessionPermissionMode = useChatStore((store) =>
    sessionId
      ? (store.sessions?.[sessionId]?.permissionMode ??
        (sessionId === store.activeSessionId ? store.permissionMode : null))
      : null
  )
  const [open, setOpen] = useState(false)
  const [controller, setController] = useState<LiveVoiceController | null>(null)
  const [startFailure, setStartFailure] = useState<StartFailure | null>(null)
  const [startError, setStartError] = useState<LiveVoiceErrorInfo | null>(null)
  const [microphoneReady, setMicrophoneReady] = useState(false)
  const [switchingMic, setSwitchingMic] = useState(false)
  const [activeMicId, setActiveMicId] = useState<string | undefined>(settings?.selectedMicId)
  const [prevSelectedMicId, setPrevSelectedMicId] = useState<string | undefined>(
    settings?.selectedMicId
  )
  const [personaFailed, setPersonaFailed] = useState(false)
  const [degradation, setDegradation] = useState<LiveVoiceDegradation | null>(null)
  /** A transcript write failed; cleared once all pending turns are persisted. */
  const [saveFailed, setSaveFailed] = useState(false)
  const [callSessionId, setCallSessionId] = useState<string | null>(null)
  const controllerRef = useRef<LiveVoiceController | null>(null)
  const persisterRef = useRef<LiveVoiceTurnPersister | null>(null)
  const preflightStreamRef = useRef<MediaStreamLike | null>(null)
  const releaseFocusRef = useRef<(() => void) | null>(null)
  const callSessionIdRef = useRef<string | null>(null)
  const callMetaRef = useRef<BlankChatCallMeta | null>(null)
  const latestToolRecordsRef = useRef<RealtimeToolRecord[]>([])
  const switchingMicRef = useRef(false)
  const appliedMicIdRef = useRef<string | undefined>(settings?.selectedMicId)
  const lastMicSelectionRef = useRef<string | undefined | null>(null)
  const failedMicIdRef = useRef<string | undefined | null>(null)
  const startGenerationRef = useRef(0)
  const startingRef = useRef(false)
  const endSessionRef = useRef<() => void>(() => {})

  const state = useLiveVoiceState(controller)
  const inputLevel = useLiveVoiceInputLevel(controller)

  // Read out before the callback closes over them: depending on
  // `settings?.liveVoice` inside the callback makes the React Compiler infer
  // the whole `settings` object as the dependency, which it then refuses to
  // memoize because that is broader than the declared list.
  const liveVoiceSettings = settings?.liveVoice
  const microphoneId = settings?.selectedMicId
  const agentPermissions = settings?.agentPermissions
  const alwaysAllowTools = settings?.alwaysAllowTools
  const defaultPermissionMode = settings?.permissionMode

  // Only mirror external preference edits into display state while idle.
  // During an active call, the effect below applies the hardware switch first
  // so `activeMicId` always reflects the real capture device (AV23).
  if (prevSelectedMicId !== microphoneId) {
    setPrevSelectedMicId(microphoneId)
    if (!open) {
      setActiveMicId(microphoneId)
    }
  }

  useEffect(() => {
    if (!open && !controllerRef.current && !startingRef.current) {
      appliedMicIdRef.current = microphoneId
      return
    }
    const active = controllerRef.current
    if (
      !microphoneReady ||
      !active ||
      switchingMicRef.current ||
      microphoneId === appliedMicIdRef.current
    ) {
      return
    }
    let cancelled = false
    switchingMicRef.current = true
    setSwitchingMic(true)
    const targetMicId = microphoneId
    void Promise.resolve(active.setDevice(targetMicId))
      .then(() => {
        if (cancelled || controllerRef.current !== active) return
        appliedMicIdRef.current = targetMicId
        setActiveMicId(targetMicId)
      })
      .catch(() => {
        // Keep `activeMicId` honest about the hardware track that is still live.
      })
      .finally(() => {
        switchingMicRef.current = false
        setSwitchingMic(false)
      })
    return () => {
      cancelled = true
    }
  }, [microphoneId, microphoneReady, open])

  // Browser providers consume their BYOK values while native providers only
  // use the in-memory keyring-presence marker for configuration gating.
  const apiKeys = useMemo(
    () => ({
      openai: providerKeys?.openai,
      google: providerKeys?.google,
      xai: providerKeys?.xai,
    }),
    [providerKeys?.openai, providerKeys?.google, providerKeys?.xai]
  )

  useEffect(() => {
    void ensureSpeechProviderKeys()
  }, [])

  const hasCredential = useCallback(
    (provider: keyof NonNullable<typeof providerKeys>) => Boolean(providerKeys?.[provider]?.trim()),
    [providerKeys]
  )
  const configuredCandidates = useMemo(
    () => selectLiveVoiceCandidates(liveVoiceSettings, { hasCredential }),
    [liveVoiceSettings, hasCredential]
  )
  const unavailableReason =
    liveVoiceSettings?.enabled && configuredCandidates.length === 0
      ? explainLiveVoiceUnavailability(liveVoiceSettings, { hasCredential })
      : null
  const chatBusy = chatStatus === "streaming" || chatStatus === "awaiting_approval"
  const triggerDisabled = Boolean(disabled || chatBusy || unavailableReason)

  const upsertPersistedMessages = useCallback(
    (targetSessionId: string, messages: readonly UIMessage[]) => {
      if (targetSessionId && messages.length > 0) {
        useChatStore.getState().upsertSessionMessages(targetSessionId, messages)
      }
    },
    []
  )

  const stopPreflightStream = useCallback((expected?: MediaStreamLike | null) => {
    const stream = expected !== undefined ? expected : preflightStreamRef.current
    if (!stream) return
    if (preflightStreamRef.current === stream) preflightStreamRef.current = null
    for (const track of stream.getTracks()) track.stop()
  }, [])

  /**
   * Reflect one transcript write in the unsaved notice. A failed write is
   * surfaced (and retried by the next write or the explicit "save again"
   * action) rather than swallowed: the call goes on, but the user knows the
   * history has a gap. Only clears once the persister reports zero unsaved rows
   * (AV15).
   */
  const trackSave = useCallback((persister: LiveVoiceTurnPersister, write: Promise<void>) => {
    write.then(
      () => {
        if (persisterRef.current === persister) {
          setSaveFailed(Boolean(persister.hasUnsavedChanges))
        }
      },
      () => {
        if (persisterRef.current === persister) setSaveFailed(true)
      }
    )
  }, [])

  // Archive finalized turns incrementally.
  useEffect(() => {
    const persister = persisterRef.current
    if (!persister) return
    const tools = controller?.getToolRecords() ?? latestToolRecordsRef.current
    trackSave(persister, persister.append(state.turns, tools))
  }, [state.turns, controller, trackSave])

  const retrySave = useCallback(() => {
    const persister = persisterRef.current
    const active = controllerRef.current
    if (!persister || !active) return
    trackSave(persister, persister.flush(active.getSnapshot().turns, active.getToolRecords()))
  }, [trackSave])

  /**
   * Final archive after the call ended. The dialog is already closed, so a
   * failure is a toast whose action retries the same flush, as often as the
   * user asks; the persister re-sends exactly what has not been written yet.
   */
  const flushAfterCall = useCallback(
    (persister: LiveVoiceTurnPersister, turns: LiveVoiceTurn[], tools: RealtimeToolRecord[]) => {
      const attempt = () => {
        persister
          .flush(turns, tools)
          .then(() => {
            persister.dispose?.()
          })
          .catch(() => {
            if (persister.isInvalidated) {
              persister.dispose?.()
              return
            }
            toast.error(t("errors.saveFailed"), {
              action: { label: t("retrySave"), onClick: attempt },
            })
          })
      }
      attempt()
    },
    [t]
  )

  /**
   * Archive a call started from a blank chat by lazily creating a conversation
   * and persisting both user and assistant turns (LV4).
   */
  const archiveBlankChatAfterCall = useCallback(
    (meta: BlankChatCallMeta, turns: LiveVoiceTurn[], tools: RealtimeToolRecord[]) => {
      const attempt = () => {
        void archiveBlankChatLiveVoiceCall({
          callId: meta.callId,
          provenance: meta.provenance,
          startedAt: meta.startedAt,
          scope: meta.scope,
          turns,
          toolRecords: tools,
          onPersisted: upsertPersistedMessages,
        })
          .then((createdSessionId) => {
            if (!createdSessionId) return
            const store = useChatStore.getState()
            if (store.activeSessionId == null && typeof store.setActiveSession === "function") {
              store.setActiveSession(createdSessionId)
            }
          })
          .catch(() => {
            toast.error(t("errors.saveFailed"), {
              action: { label: t("retrySave"), onClick: attempt },
            })
          })
      }
      attempt()
    },
    [t, upsertPersistedMessages]
  )

  const endSession = useCallback(() => {
    startGenerationRef.current++
    startingRef.current = false

    const releaseFocus = releaseFocusRef.current
    releaseFocusRef.current = null
    releaseFocus?.()

    // Release any microphone stream retained during preflight / bindings / token
    // mint synchronously before async teardown (LV2).
    stopPreflightStream()

    const active = controllerRef.current
    const persister = persisterRef.current
    const boundCallSessionId = callSessionIdRef.current
    const blankCallMeta = callMetaRef.current
    controllerRef.current = null
    persisterRef.current = null
    callSessionIdRef.current = null
    callMetaRef.current = null

    // Read the transcript before stopping — `stop()` resets the state, so the
    // turns are gone by the time the promise settles.
    const turns = [...(active?.getSnapshot().turns ?? [])]
    const preStopTools = [...(active?.getToolRecords() ?? [])]
    latestToolRecordsRef.current = preStopTools
    // `stop()` synchronously cancels in-flight tools and fires `onToolRecord`
    // with the final `cancelled` records before detaching `toolRuntime`.
    void active?.stop()
    const toolRecords =
      latestToolRecordsRef.current.length > 0 ? [...latestToolRecordsRef.current] : preStopTools
    latestToolRecordsRef.current = []

    if (persister) {
      flushAfterCall(persister, turns, toolRecords)
    } else if (
      boundCallSessionId == null &&
      blankCallMeta &&
      (turns.length > 0 || toolRecords.length > 0)
    ) {
      archiveBlankChatAfterCall(blankCallMeta, turns, toolRecords)
    }

    setController(null)
    setCallSessionId(null)
    setMicrophoneReady(false)
    setStartFailure(null)
    setStartError(null)
    setDegradation(null)
    setSaveFailed(false)
    setOpen(false)
  }, [archiveBlankChatAfterCall, flushAfterCall, stopPreflightStream])

  useEffect(() => {
    endSessionRef.current = endSession
  }, [endSession])

  // Disabling Live Voice in settings while a call is open or starting must stop
  // the active call rather than only hiding the dialog UI (AV12).
  useEffect(() => {
    if (
      !liveVoiceSettings?.enabled &&
      (open || startingRef.current || controllerRef.current || preflightStreamRef.current)
    ) {
      endSession()
    }
  }, [liveVoiceSettings?.enabled, open, endSession])

  useEffect(
    () => () => {
      endSessionRef.current()
    },
    []
  )

  const startSession = useCallback(async () => {
    if (triggerDisabled || controllerRef.current || startingRef.current) return
    const generation = ++startGenerationRef.current
    const assertStartActive = () => {
      if (generation !== startGenerationRef.current) throw LIVE_VOICE_START_CANCELLED
    }
    startingRef.current = true
    const boundCallSessionId = sessionId ?? null
    const callScope = captureDatabaseScope()
    callSessionIdRef.current = boundCallSessionId
    callMetaRef.current = null
    latestToolRecordsRef.current = []
    setCallSessionId(boundCallSessionId)
    setOpen(true)
    setMicrophoneReady(false)
    setStartFailure(null)
    setStartError(null)
    setPersonaFailed(false)
    setDegradation(null)
    setSaveFailed(false)

    // Claim audio/microphone focus for the entire call lifecycle (BV05, BV06).
    const releaseFocus = acquireLiveVoiceFocus(`live-voice:${generation}`)
    releaseFocusRef.current = releaseFocus

    let next: LiveVoiceController | null = null
    let preflightStream: MediaStreamLike | null = null
    let failureStage: "capture" | "provider" = "provider"
    try {
      const candidates = configuredCandidates
      if (candidates.length === 0) {
        throw new LiveVoiceUnavailableError(
          explainLiveVoiceUnavailability(liveVoiceSettings, { hasCredential })
        )
      }

      // Live conversation owns audio focus from this point forward. Existing
      // speech is intentionally not resumed when the session ends.
      ttsOrchestrator.stop()

      // Permission is settled before minting an ephemeral token. The retained
      // stream is handed to the capture graph after provider readiness.
      failureStage = "capture"
      const acquiredStream = await preflightMicrophone(microphoneId)
      preflightStream = acquiredStream
      preflightStreamRef.current = acquiredStream
      assertStartActive()
      failureStage = "provider"

      // Tools, permissions and the conversation seed, resolved once for every
      // candidate: tools are fetched if ANY of them can use them, and each
      // candidate below receives them only if it can itself. A failure in here
      // degrades the session (and says so) rather than blocking it.
      const bindings = await buildLiveVoiceRuntimeBindings({
        sessionId: boundCallSessionId ?? undefined,
        supportsTools: candidates.some((candidate) => candidate.capabilities.supportsTools),
        policy: {
          toolRules: agentPermissions?.toolRules,
          alwaysAllowTools,
          ...(sessionPermissionMode ? { permissionMode: sessionPermissionMode } : {}),
        },
        ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
        limits: {
          turnLimit:
            liveVoiceSettings?.historyTurnLimit ?? DEFAULT_LIVE_VOICE_SETTINGS.historyTurnLimit,
          characterLimit:
            liveVoiceSettings?.historyCharacterLimit ??
            DEFAULT_LIVE_VOICE_SETTINGS.historyCharacterLimit,
        },
      })
      assertStartActive()

      let resolved: Awaited<ReturnType<typeof resolveLiveVoiceSession>> | null = null
      let connectedCandidate: (typeof candidates)[number] | null = null
      let lastError: unknown
      let lastErrorStage: "capture" | "provider" = "provider"
      // One id per call: turn ids restart on every call (and every reconnect),
      // so the archived rows are keyed by call as well.
      const callId = crypto.randomUUID()
      for (const [candidateIndex, candidate] of candidates.entries()) {
        let microphoneOpened = false
        let candidatePersister: LiveVoiceTurnPersister | null = null
        let candidateStage: "capture" | "provider" = "provider"
        const candidateTools = candidate.capabilities.supportsTools ? bindings.tools : undefined
        const candidateToolExecution = candidate.capabilities.supportsTools
          ? bindings.toolExecution
          : undefined
        const lockedSettings = liveVoiceSettings
          ? {
              ...liveVoiceSettings,
              fallbackEnabled: false,
              preferredDeploymentId: candidate.deployment.id,
              deployments: [candidate.deployment],
            }
          : liveVoiceSettings
        try {
          resolved = await resolveLiveVoiceSession({
            settings: lockedSettings,
            instructions: liveVoiceSettings?.instructions,
            tools: candidateTools,
            apiKeys,
          })
          assertStartActive()
          const initial = resolved
          const startedAt = Date.now()
          const provenance: LiveVoiceTurnProvenance = {
            provider: initial.session.provider,
            modelOrResource: initial.session.modelOrResource,
            region: initial.session.region,
          }
          callMetaRef.current = { callId, provenance, startedAt, scope: callScope }
          candidatePersister = boundCallSessionId
            ? createLiveVoiceTurnPersister({
                sessionId: boundCallSessionId,
                callId,
                provenance,
                startedAt,
                scope: callScope,
                inheritedPersonalMarks: bindings.inheritedPersonalMarks,
                onPersisted: (messages) => upsertPersistedMessages(boundCallSessionId, messages),
                onInvalidated: () => {
                  if (persisterRef.current === candidatePersister) {
                    endSessionRef.current()
                  }
                },
              })
            : null
          const persisterForCall = candidatePersister
          const controllerInstance = createLiveVoiceController({
            session: initial.session,
            adapter: initial.adapter,
            sessionConfig: initial.sessionConfig,
            deviceId: microphoneId,
            initialStream: preflightStream,
            connectTimeoutMs:
              liveVoiceSettings?.connectTimeoutMs ?? DEFAULT_LIVE_VOICE_SETTINGS.connectTimeoutMs,
            contextLimits: {
              turnLimit:
                liveVoiceSettings?.historyTurnLimit ?? DEFAULT_LIVE_VOICE_SETTINGS.historyTurnLimit,
              characterLimit:
                liveVoiceSettings?.historyCharacterLimit ??
                DEFAULT_LIVE_VOICE_SETTINGS.historyCharacterLimit,
            },
            tools: candidateTools,
            toolExecution: candidateToolExecution,
            contextTranscript: bindings.contextTranscript,
            onToolRecord: () => {
              const tools = [...controllerInstance.getToolRecords()]
              latestToolRecordsRef.current = tools
              if (!persisterForCall) return
              trackSave(
                persisterForCall,
                persisterForCall.append(controllerInstance.getSnapshot().turns, tools)
              )
            },
            reconnectSession: async ({ resumptionHandle }) => {
              const refreshed = await resolveLiveVoiceSession({
                settings: lockedSettings,
                instructions: liveVoiceSettings?.instructions,
                tools: candidateTools,
                apiKeys,
                resumptionHandle,
              })
              return {
                session: refreshed.session,
                adapter: refreshed.adapter,
                sessionConfig: refreshed.sessionConfig,
              }
            },
          })
          next = controllerInstance
          assertStartActive()
          controllerRef.current = controllerInstance
          persisterRef.current = candidatePersister
          setController(controllerInstance)
          await controllerInstance.start()
          assertStartActive()
          await controllerInstance.waitUntilReady()
          assertStartActive()
          // Capture graph now owns `preflightStream`.
          if (preflightStreamRef.current === preflightStream) {
            preflightStreamRef.current = null
          }
          microphoneOpened = true
          appliedMicIdRef.current = microphoneId
          setActiveMicId(microphoneId)
          setMicrophoneReady(true)
          await controllerInstance.waitUntilFirstAudioFrame()
          assertStartActive()
          connectedCandidate = candidate
          break
        } catch (error) {
          if (generation !== startGenerationRef.current) throw LIVE_VOICE_START_CANCELLED
          lastError = error
          const err = error instanceof Error ? error : new Error(String(error))
          const errorInfo = classifyLiveVoiceError(err, { stage: candidateStage })
          lastErrorStage = candidateStage
          if (controllerRef.current === next) controllerRef.current = null
          await next?.stop()
          // Re-verify generation after async teardown so a late failure from a
          // previous attempt cannot clobber a newly started call (AV21).
          if (generation !== startGenerationRef.current) {
            candidatePersister?.dispose?.()
            throw LIVE_VOICE_START_CANCELLED
          }
          candidatePersister?.dispose?.()
          if (persisterRef.current === candidatePersister) persisterRef.current = null
          next = null
          resolved = null
          setController(null)
          setMicrophoneReady(false)
          if (microphoneOpened && candidateIndex < candidates.length - 1) {
            // The previous capture graph owned (and stopped) the retained
            // stream. Re-preflight before minting the next candidate.
            candidateStage = "capture"
            const nextStream = await preflightMicrophone(microphoneId)
            preflightStream = nextStream
            preflightStreamRef.current = nextStream
            assertStartActive()
          }
          if (errorInfo.code === "device-permission" || errorInfo.code === "device-unavailable") {
            failureStage = "capture"
            throw error
          }
        }
      }
      if (!next || !resolved || !connectedCandidate) {
        failureStage = lastErrorStage
        throw lastError ?? new Error("No live voice provider connected")
      }

      // Tool degradation only matters for a provider that could have used them.
      const toolsMatter = connectedCandidate.capabilities.supportsTools
      const historyUnsupported =
        connectedCandidate.capabilities.supportsContextSeed === false &&
        Boolean(bindings.contextTranscript)
      const missing: LiveVoiceDegradation = {
        history: bindings.historyUnavailable || historyUnsupported,
        tools: toolsMatter && bindings.toolsUnavailable,
        droppedTools: toolsMatter ? bindings.droppedTools.length : 0,
        contextTruncated: bindings.contextTruncated,
      }
      setDegradation(
        missing.history || missing.tools || missing.droppedTools > 0 || missing.contextTruncated
          ? missing
          : null
      )
    } catch (error) {
      const stale =
        error === LIVE_VOICE_START_CANCELLED || generation !== startGenerationRef.current
      // Drop a half-built controller: leaving it in the ref would make the next
      // click a no-op with the dialog stuck on an error.
      if (next && controllerRef.current === next) {
        controllerRef.current = null
        void next.stop()
        if (!stale) setController(null)
      }
      stopPreflightStream(preflightStream)
      if (releaseFocusRef.current === releaseFocus) {
        releaseFocusRef.current = null
        releaseFocus()
      }
      if (stale) return
      callMetaRef.current = null
      if (error instanceof LiveVoiceUnavailableError) {
        setStartFailure(error.reason)
        toast.error(t(UNAVAILABLE_MESSAGE_KEYS[error.reason]))
      } else {
        const errorInfo = classifyLiveVoiceError(
          error instanceof Error ? error : new Error(String(error)),
          { stage: failureStage }
        )
        setStartError(errorInfo)
        toast.error(t(ERROR_MESSAGE_KEYS[errorInfo.code]))
      }
    } finally {
      if (generation === startGenerationRef.current) startingRef.current = false
    }
  }, [
    triggerDisabled,
    liveVoiceSettings,
    microphoneId,
    apiKeys,
    configuredCandidates,
    sessionId,
    agentPermissions,
    alwaysAllowTools,
    sessionPermissionMode,
    defaultPermissionMode,
    hasCredential,
    stopPreflightStream,
    t,
    trackSave,
    upsertPersistedMessages,
  ])

  const toggleMute = useCallback(() => {
    controllerRef.current?.setMuted(!state.muted)
  }, [state.muted])

  const retrySession = useCallback(() => {
    const active = controllerRef.current
    const retryingStart = !active || Boolean(startError)
    setStartError(null)
    if (!retryingStart && active) void active.retry()
    else void startSession()
  }, [startError, startSession])

  const changeMicrophone = useCallback(
    async (next: string | undefined) => {
      const active = controllerRef.current
      if (
        !microphoneReady ||
        !active ||
        switchingMicRef.current ||
        next === appliedMicIdRef.current
      )
        return
      switchingMicRef.current = true
      setSwitchingMic(true)
      const previous = appliedMicIdRef.current
      let deviceChanged = false
      try {
        await active.setDevice(next)
        deviceChanged = true
        appliedMicIdRef.current = next
        setActiveMicId(next)
        await saveSettings({ selectedMicId: next })
      } catch {
        failedMicIdRef.current = next
        let rolledBack = !deviceChanged
        if (deviceChanged) {
          try {
            await active.setDevice(previous)
            rolledBack = true
          } catch {
            // The previous device is no longer available. Keep the selector
            // honest about the capture that is still live.
          }
        }
        const liveMic = rolledBack ? previous : next
        appliedMicIdRef.current = liveMic
        setActiveMicId(liveMic)
        toast.error(t("errors.deviceSwitchFailed"))
      } finally {
        switchingMicRef.current = false
        setSwitchingMic(false)
      }
    },
    [microphoneReady, saveSettings, t]
  )

  const selectMicrophone = useCallback(
    (next: string | undefined) => {
      if (failedMicIdRef.current === next) return
      if (lastMicSelectionRef.current === next) return
      lastMicSelectionRef.current = next
      setTimeout(() => {
        if (lastMicSelectionRef.current === next) lastMicSelectionRef.current = null
      }, 0)
      void changeMicrophone(next)
    },
    [changeMicrophone]
  )

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (!next) endSession()
      else setOpen(true)
    },
    [endSession]
  )

  const phase = startFailure || startError ? "error" : state.phase
  const canInsertToDraft = Boolean(onUserTranscript) && (sessionId ?? null) === callSessionId
  const showContextTruncated = Boolean(degradation?.contextTruncated || state.contextTruncated)

  if (!liveVoiceSettings?.enabled) return null

  const triggerHint = unavailableReason
    ? t(UNAVAILABLE_MESSAGE_KEYS[unavailableReason])
    : chatBusy
      ? t("busyHint")
      : t("startLive")

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={t("startLive")}
            className="touch-hit size-8 shrink-0 text-muted-foreground hover:bg-muted/60 hover:text-foreground dark:hover:bg-muted/60"
            disabled={triggerDisabled}
            onClick={() => void startSession()}
            size="icon"
            type="button"
            variant="ghost"
          >
            <AudioWaveformIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{triggerHint}</TooltipContent>
      </Tooltip>

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="overflow-hidden p-0 sm:max-w-md">
          <DialogHeader className="border-b px-5 py-4">
            <DialogTitle className="flex items-center gap-2">
              <AudioWaveformIcon className="size-5 text-primary" />
              {t("title")}
            </DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>

          <div className="flex min-h-72 flex-col">
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-8">
              {personaFailed ? (
                <div
                  className={cn(
                    "relative flex size-24 items-center justify-center rounded-full bg-primary/10 text-primary",
                    phase === "speaking" && "animate-pulse bg-destructive/10 text-destructive",
                    phase === "responding" && "bg-success/10 text-success-ink"
                  )}
                  data-testid="live-voice-persona-fallback"
                >
                  <AudioWaveformIcon className="size-11" />
                  {(phase === "speaking" || phase === "responding") && (
                    <span className="absolute inset-0 animate-ping rounded-full border border-current opacity-30" />
                  )}
                </div>
              ) : (
                <Persona
                  className="size-24"
                  onLoadError={() => setPersonaFailed(true)}
                  state={PERSONA_STATE_BY_PHASE[phase]}
                  variant="obsidian"
                />
              )}
              <p aria-live="polite" className="text-sm font-medium">
                {t(`phases.${phase}`)}
              </p>
              {(startFailure || startError || state.errorInfo) && (
                <p role="alert" className="text-center text-xs text-destructive">
                  {startFailure
                    ? t(UNAVAILABLE_MESSAGE_KEYS[startFailure])
                    : t(ERROR_MESSAGE_KEYS[(startError ?? state.errorInfo)!.code])}
                </p>
              )}
              {state.phase === "reconnecting" && state.reconnect && (
                <p className="text-xs text-muted-foreground">
                  {t("reconnectProgress", state.reconnect)}
                </p>
              )}
              {(degradation || showContextTruncated) && (
                <div className="space-y-0.5 text-center text-xs text-muted-foreground">
                  {degradation?.history && <p>{t("degraded.history")}</p>}
                  {showContextTruncated && <p>{t("degraded.contextTruncated")}</p>}
                  {degradation?.tools && <p>{t("degraded.tools")}</p>}
                  {(degradation?.droppedTools ?? 0) > 0 && (
                    <p>{t("degraded.droppedTools", { count: degradation!.droppedTools })}</p>
                  )}
                </div>
              )}
              {saveFailed && (
                <div
                  className="flex flex-col items-center gap-2 text-center text-xs text-destructive"
                  role="status"
                >
                  <p>{t("errors.saveFailed")}</p>
                  <Button onClick={retrySave} size="sm" type="button" variant="outline">
                    {t("retrySave")}
                  </Button>
                </div>
              )}
              {controller && phase !== "connecting" && (
                <div className="flex w-full max-w-48 items-center gap-2">
                  <MicIcon className="size-3.5 text-muted-foreground" />
                  <div
                    aria-label={t("inputLevel")}
                    aria-valuemax={100}
                    aria-valuemin={0}
                    aria-valuenow={Math.round(inputLevel * 100)}
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                    role="meter"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-100"
                      style={{ width: `${Math.round(inputLevel * 100)}%` }}
                    />
                  </div>
                </div>
              )}
              {phase === "error" && (startError ?? state.errorInfo)?.retryable && (
                <Button onClick={retrySession} size="sm" type="button" variant="outline">
                  <RefreshCwIcon className="size-3.5" />
                  {t("retry")}
                </Button>
              )}
            </div>

            {(state.turns.length > 0 || state.userDraft || state.assistantDraft) && (
              <ScrollArea className="max-h-44 border-t">
                <div className="space-y-3 p-4">
                  {state.turns.map((turn) => (
                    <div
                      key={turn.id}
                      className={cn(
                        "flex items-start justify-between gap-2 rounded-lg px-3 py-2 text-sm",
                        turn.role === "user"
                          ? "ml-8 bg-primary text-primary-foreground"
                          : "mr-8 bg-muted"
                      )}
                    >
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                        {turn.text}
                      </span>
                      {canInsertToDraft && (
                        <Button
                          aria-label={t("insertToDraft")}
                          className={cn(
                            "size-6 shrink-0 opacity-75 hover:opacity-100",
                            turn.role === "user"
                              ? "text-primary-foreground hover:bg-primary-foreground/15"
                              : "text-muted-foreground hover:bg-background/60"
                          )}
                          onClick={() => {
                            const safeText = screenLiveVoiceText(turn.text)
                            if (safeText) onUserTranscript?.(safeText)
                          }}
                          size="icon"
                          type="button"
                          variant="ghost"
                        >
                          <CornerDownLeftIcon className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  ))}
                  {state.userDraft && (
                    <div className="ml-8 rounded-lg bg-primary/80 px-3 py-2 text-sm text-primary-foreground/90">
                      {state.userDraft}
                    </div>
                  )}
                  {state.assistantDraft && (
                    <div className="mr-8 rounded-lg bg-muted px-3 py-2 text-sm">
                      {state.assistantDraft}
                    </div>
                  )}
                </div>
              </ScrollArea>
            )}

            <div className="flex items-center justify-center gap-3 border-t p-4">
              <MicSelector
                onOpenChange={(isOpen) => {
                  if (isOpen) failedMicIdRef.current = null
                }}
                onValueChange={selectMicrophone}
                value={activeMicId}
              >
                <MicSelectorTrigger
                  aria-label={t("selectMicrophone")}
                  className="h-9 max-w-36 justify-between gap-2 px-3"
                  disabled={!microphoneReady || switchingMic}
                  size="sm"
                  variant="outline"
                >
                  <AudioLinesIcon className="size-3.5 shrink-0" />
                  <MicSelectorValue className="truncate" />
                </MicSelectorTrigger>
                <MicSelectorContent>
                  <MicSelectorList>
                    {(devices) =>
                      devices.length ? (
                        devices.map((device) => (
                          <MicSelectorItem key={device.deviceId} value={device.deviceId}>
                            <MicSelectorLabel device={device} />
                          </MicSelectorItem>
                        ))
                      ) : (
                        <MicSelectorEmpty>{t("noMicrophone")}</MicSelectorEmpty>
                      )
                    }
                  </MicSelectorList>
                </MicSelectorContent>
              </MicSelector>
              <Button
                aria-label={state.muted ? t("unmute") : t("mute")}
                disabled={!controller}
                onClick={toggleMute}
                size="icon"
                type="button"
                variant="secondary"
              >
                {state.muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
              </Button>
              <Button
                aria-label={t("end")}
                className="rounded-full"
                onClick={endSession}
                size="icon"
                type="button"
                variant="destructive"
              >
                <PhoneOffIcon className="size-4" />
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
