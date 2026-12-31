"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { UIMessage } from "ai"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  AudioWaveformIcon,
  CornerDownLeftIcon,
  ListChecksIcon,
  MicIcon,
  Minimize2Icon,
  PlayIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"
import dynamic from "next/dynamic"
import type { PersonaState } from "@/components/ai-elements/persona"

// Keep `@rive-app/webgl2` (~1.67 MB) out of the initial chat workspace chunk;
// the animated persona only renders when the user opens Live Voice.
const Persona = dynamic(
  () => import("@/components/ai-elements/persona").then((module) => module.Persona),
  { ssr: false }
)
// Opened from the task list only, and it brings the diff viewer with it.
const AgentTaskResultPanel = dynamic(
  () =>
    import("@/components/agent/agent-task-result-panel").then(
      (module) => module.AgentTaskResultPanel
    ),
  { ssr: false }
)
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useAgentTaskGesture } from "@/hooks/agents/use-agent-task-gesture"
import { useCallTasks } from "@/hooks/voice/use-call-tasks"
import { useLiveVoiceInputLevel, useLiveVoiceState } from "@/hooks/voice/use-live-voice"
import { useLiveVoiceCandidates } from "@/hooks/voice/use-live-voice-candidates"
import { desktopWindowLabel } from "@/lib/automation/desktop-window"
import { HOME_COMPOSER_DRAFT_KEY } from "@/lib/db/chat-drafts"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { acquireLiveVoiceFocus, isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import type { CallDesk } from "@/lib/voice/live/call-desk"
import { useLiveVoiceCallRequests } from "@/lib/voice/live/call-request"
import type { LiveVoiceController } from "@/lib/voice/live/controller"
import { useDesktopChoice } from "@/lib/voice/live/desktop-choice"
import { preflightMicrophone, type MediaStreamLike } from "@/lib/voice/live/capture"
import {
  composeLiveVoiceMixedPrompt,
  loadQuotableSessionMessages,
  prepareLiveVoiceImageAttachment,
  type LiveVoiceMixedImageAttachment,
  type LiveVoiceQuotableMessage,
} from "@/lib/voice/live/mixed-input"
import {
  LiveVoiceUnavailableError,
  resolveLiveVoiceSession,
  type LiveVoiceUnavailableReason,
} from "@/lib/voice/live/session"
import {
  assertPickedBranchIsOut,
  readNewCallChat,
  type NewCallChat,
} from "@/lib/voice/live/new-chat"
import { buildLiveVoiceRuntimeBindings } from "@/lib/voice/live/runtime-bindings"
import {
  archiveBlankChatLiveVoiceCall,
  createLiveVoiceTurnPersister,
  openChatForLiveVoiceCall,
  type LiveVoiceTurnPersister,
  type LiveVoiceTurnProvenance,
} from "@/lib/voice/live/persist-turns"
import {
  classifyLiveVoiceError,
  screenLiveVoiceText,
  type LiveVoiceErrorInfo,
  type LiveVoiceState,
  type LiveVoiceTurn,
} from "@/lib/voice/live/reducer"
import {
  resolveEffectiveTurnMode,
  type LiveVoiceInterruptionMode,
  type LiveVoiceTurnMode,
  type PushToTalkAction,
} from "@/lib/voice/live/turn-control"
import { VoiceTaskRefusedError } from "@/lib/voice/live/task-refusal"
import { startVoiceTask } from "@/lib/voice/live/task-start"
import type { LiveVoiceProviderId } from "@/lib/voice/live/types"
import { recordLiveVoiceUsageLedger, type LiveVoiceTransparencyInfo } from "@/lib/voice/live/usage"
import { DEFAULT_LIVE_VOICE_SETTINGS } from "@cognia/agent-config-types"
import { useChatStore } from "@/stores/chat/chat-store"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import { useSpeechProviderKeys } from "@/lib/speech/provider-keys"
import {
  getLiveVoiceTurnControlPrefs,
  setLiveVoiceTurnControlPrefs,
  speechSettingsView,
  useSpeechSettingsView,
} from "@/lib/speech/settings"
import { ttsOrchestrator } from "@/lib/tts/tts-orchestrator"
import { cn } from "@/lib/utils"
import type { RealtimeToolRecord } from "@/lib/voice/live/tool-runtime"
import {
  LiveVoiceControlsPanel,
  type AudioOutputDeviceOption,
} from "./live-voice/live-voice-controls-panel"
import { LiveVoiceDockedBar } from "./live-voice/live-voice-docked-bar"
import { LIVE_VOICE_CALL_MESSAGE_KEYS, LIVE_VOICE_ERROR_MESSAGE_KEYS } from "./live-voice/messages"
import { LiveVoiceDesktopRow } from "./live-voice/live-voice-desktop-row"
import { LiveVoiceMixedInput } from "./live-voice/live-voice-mixed-input"
import { LiveVoiceTaskList } from "./live-voice/live-voice-task-list"
import {
  LiveVoiceTransparencyBar,
  type LiveVoiceTranslate,
} from "./live-voice/live-voice-transparency-bar"

type StartFailure = LiveVoiceUnavailableReason | "busy"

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

const LIVE_VOICE_START_CANCELLED = Symbol("live-voice-start-cancelled")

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
  newChat: NewCallChat
}

function supportsOutputSinkSelection(): boolean {
  const Ctor = (
    globalThis as unknown as {
      AudioContext?: { prototype?: { setSinkId?: unknown } }
    }
  ).AudioContext
  return typeof Ctor?.prototype?.setSinkId === "function"
}

/**
 * The live voice call of this window (ADR-0290). The shell holds it, so it goes
 * on while the person opens another chat or page. A message box asks for it
 * (`lib/voice/live/call-request.ts`).
 */
export function LiveVoiceDialog() {
  const t = useTranslations("chat.composer.voice.live") as unknown as LiveVoiceTranslate
  const settings = useSpeechSettingsView((s) => s)
  const providerKeys = useSpeechProviderKeys((keys) => keys)
  const saveSettings = speechSettingsView.update
  const {
    candidates: configuredCandidates,
    unavailable,
    planned: plannedTransparency,
  } = useLiveVoiceCandidates()

  const [open, setOpen] = useState(false)
  const [docked, setDocked] = useState(false)
  const [controller, setController] = useState<LiveVoiceController | null>(null)
  const [startFailure, setStartFailure] = useState<StartFailure | null>(null)
  const [startError, setStartError] = useState<LiveVoiceErrorInfo | null>(null)
  const [microphoneReady, setMicrophoneReady] = useState(false)
  const [switchingMic, setSwitchingMic] = useState(false)
  const [activeMicId, setActiveMicId] = useState<string | undefined>(settings?.selectedMicId)
  const [prevSelectedMicId, setPrevSelectedMicId] = useState<string | undefined>(
    settings?.selectedMicId
  )
  const [outputDevices, setOutputDevices] = useState<AudioOutputDeviceOption[]>([])
  const [activeOutputId, setActiveOutputId] = useState<string | undefined>(undefined)
  const [personaFailed, setPersonaFailed] = useState(false)
  const [degradation, setDegradation] = useState<LiveVoiceDegradation | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const [callSessionId, setCallSessionId] = useState<string | null>(null)
  const [transparency, setTransparency] = useState<LiveVoiceTransparencyInfo | null>(null)
  const [mixedText, setMixedText] = useState("")
  const [attachedImage, setAttachedImage] = useState<LiveVoiceMixedImageAttachment | null>(null)
  const [quotedMessage, setQuotedMessage] = useState<LiveVoiceQuotableMessage | null>(null)
  const [quotePickerOpen, setQuotePickerOpen] = useState(false)
  const [quotableMessages, setQuotableMessages] = useState<LiveVoiceQuotableMessage[]>([])
  const [handingOver, setHandingOver] = useState(false)
  const [callStartedAt, setCallStartedAt] = useState(0)
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  // A link in the result leads to a page, which it would cover.
  const router = useRouter()
  const place = `${usePathname()}?${useSearchParams()}`
  const [openTaskPlace, setOpenTaskPlace] = useState(place)
  if (openTaskPlace !== place) {
    setOpenTaskPlace(place)
    setOpenTaskId(null)
  }
  const callTasks = useCallTasks(callSessionId, callStartedAt)
  const desktopWindow = useDesktopChoice((state) => state.window)
  const { send: sendTaskGesture, remote: tasksElsewhere, hostName } = useAgentTaskGesture()

  const activeCallIdRef = useRef<string | null>(null)
  const controllerRef = useRef<LiveVoiceController | null>(null)
  const persisterRef = useRef<LiveVoiceTurnPersister | null>(null)
  const preflightStreamRef = useRef<MediaStreamLike | null>(null)
  const releaseFocusRef = useRef<(() => void) | null>(null)
  const callSessionIdRef = useRef<string | null>(null)
  const callMetaRef = useRef<BlankChatCallMeta | null>(null)
  const chatMakingRef = useRef<ReturnType<typeof openChatForLiveVoiceCall> | null>(null)
  const deskRef = useRef<CallDesk | null>(null)
  /** The chat the last call was asked for, to try again in. */
  const askedChatIdRef = useRef<string | null>(null)
  /** Without a chat: what the one it gets starts with. */
  const askedNewChatRef = useRef<Promise<NewCallChat> | null>(null)
  /** What to put the focus on when the bar goes: the button that asked for the call. */
  const askedFromRef = useRef<HTMLElement | null>(null)
  const barFocusRef = useRef<HTMLButtonElement>(null)
  /** The dialog closes for the bar, which takes the focus, or for a task's result. */
  const leavingForRef = useRef<"bar" | "task" | null>(null)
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

  const liveVoiceSettings = settings?.liveVoice
  const microphoneId = settings?.selectedMicId
  const agentPermissions = settings?.agentPermissions
  const alwaysAllowTools = settings?.alwaysAllowTools
  const defaultPermissionMode = settings?.permissionMode

  // Module-owned turn control prefs via `lib/speech/settings.ts` (PG3, ADR-0250 §14).
  const persistedTurnPrefs = useMemo(() => getLiveVoiceTurnControlPrefs(settings), [settings])
  const [turnPrefs, setTurnPrefs] = useState(persistedTurnPrefs)
  const [prevPersistedTurnPrefs, setPrevPersistedTurnPrefs] = useState(persistedTurnPrefs)
  if (
    prevPersistedTurnPrefs.turnMode !== persistedTurnPrefs.turnMode ||
    prevPersistedTurnPrefs.interruptionMode !== persistedTurnPrefs.interruptionMode
  ) {
    setPrevPersistedTurnPrefs(persistedTurnPrefs)
    setTurnPrefs(persistedTurnPrefs)
  }
  const turnPrefsRef = useRef(turnPrefs)
  useEffect(() => {
    turnPrefsRef.current = turnPrefs
  }, [turnPrefs])

  if (prevSelectedMicId !== microphoneId) {
    setPrevSelectedMicId(microphoneId)
    if (!open && !docked) {
      setActiveMicId(microphoneId)
    }
  }

  useEffect(() => {
    if (!open && !docked && !controllerRef.current && !startingRef.current) {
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
  }, [microphoneId, microphoneReady, open, docked])

  // Enumerate audio output sinks when the host supports `AudioContext.setSinkId` (PG5).
  useEffect(() => {
    if ((!open && !docked) || !supportsOutputSinkSelection()) return
    const mediaDevices = globalThis.navigator?.mediaDevices
    if (!mediaDevices?.enumerateDevices) return
    let cancelled = false
    const refreshOutputs = () => {
      void mediaDevices
        .enumerateDevices()
        .then((devices) => {
          if (cancelled) return
          const outputs = devices
            .filter((device) => device.kind === "audiooutput" && device.deviceId !== "default")
            .map((device, index) => ({
              deviceId: device.deviceId,
              label: device.label?.trim() || `${t("selectOutput")} ${index + 1}`,
            }))
          setOutputDevices(outputs)
        })
        .catch(() => undefined)
    }
    refreshOutputs()
    mediaDevices.addEventListener?.("devicechange", refreshOutputs)
    return () => {
      cancelled = true
      mediaDevices.removeEventListener?.("devicechange", refreshOutputs)
    }
  }, [open, docked, t])

  const apiKeys = useMemo(
    () => ({
      openai: providerKeys?.openai,
      google: providerKeys?.google,
      xai: providerKeys?.xai,
    }),
    [providerKeys?.openai, providerKeys?.google, providerKeys?.xai]
  )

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
   * Say where a call that began without a chat went. The person stays where they
   * are: they may be writing on the welcome, or already in another chat.
   */
  const tellSavedAs = useCallback(
    (chatId: string) => {
      if (useChatStore.getState().activeSessionId === chatId) return
      toast.success(t("savedAsChat"), {
        action: {
          label: t("openChat"),
          onClick: () => router.push(`/${buildSessionHref(chatId)}`),
        },
      })
    },
    [router, t]
  )

  const archiveBlankChatAfterCall = useCallback(
    (meta: BlankChatCallMeta, turns: LiveVoiceTurn[], tools: RealtimeToolRecord[]) => {
      const attempt = () => {
        void archiveBlankChatLiveVoiceCall({
          callId: meta.callId,
          provenance: meta.provenance,
          startedAt: meta.startedAt,
          scope: meta.scope,
          newChat: meta.newChat,
          turns,
          toolRecords: tools,
          onPersisted: upsertPersistedMessages,
        })
          .then((createdSessionId) => {
            if (createdSessionId) tellSavedAs(createdSessionId)
          })
          .catch(() => {
            toast.error(t("errors.saveFailed"), {
              action: { label: t("retrySave"), onClick: attempt },
            })
          })
      }
      attempt()
    },
    [t, tellSavedAs, upsertPersistedMessages]
  )

  const endSession = useCallback(() => {
    startGenerationRef.current++
    startingRef.current = false

    const releaseFocus = releaseFocusRef.current
    releaseFocusRef.current = null
    releaseFocus?.()

    stopPreflightStream()

    const active = controllerRef.current
    const persister = persisterRef.current
    const boundCallSessionId = callSessionIdRef.current
    const blankCallMeta = callMetaRef.current
    const chatMaking = chatMakingRef.current
    deskRef.current?.close()
    deskRef.current = null
    chatMakingRef.current = null
    controllerRef.current = null
    persisterRef.current = null
    callSessionIdRef.current = null
    callMetaRef.current = null

    const turns = [...(active?.getSnapshot().turns ?? [])]
    const preStopTools = [...(active?.getToolRecords() ?? [])]
    latestToolRecordsRef.current = preStopTools
    void active?.stop()
    const toolRecords =
      latestToolRecordsRef.current.length > 0 ? [...latestToolRecordsRef.current] : preStopTools
    latestToolRecordsRef.current = []

    if (persister) {
      flushAfterCall(persister, turns, toolRecords)
      // Made during the call, for its first task.
      if (chatMaking && boundCallSessionId) tellSavedAs(boundCallSessionId)
    } else if (
      boundCallSessionId == null &&
      blankCallMeta &&
      (turns.length > 0 || toolRecords.length > 0)
    ) {
      const archive = () => archiveBlankChatAfterCall(blankCallMeta, turns, toolRecords)
      // Its chat is just being made for a task: one call has one chat.
      if (chatMaking) {
        chatMaking.then((made) => {
          if (!made) return
          tellSavedAs(made.sessionId)
          flushAfterCall(made.persister, turns, toolRecords)
        }, archive)
      } else archive()
    }

    setController(null)
    setCallSessionId(null)
    setMicrophoneReady(false)
    setStartFailure(null)
    setStartError(null)
    setDegradation(null)
    setTransparency(null)
    setMixedText("")
    setAttachedImage(null)
    setQuotedMessage(null)
    setQuotePickerOpen(false)
    setQuotableMessages([])
    setSaveFailed(false)
    setDocked(false)
    setOpenTaskId(null)
    activeCallIdRef.current = null
    setOpen(false)
  }, [archiveBlankChatAfterCall, flushAfterCall, stopPreflightStream, tellSavedAs])

  useEffect(() => {
    endSessionRef.current = endSession
  }, [endSession])

  useEffect(() => {
    if (
      !liveVoiceSettings?.enabled &&
      (open || docked || startingRef.current || controllerRef.current || preflightStreamRef.current)
    ) {
      endSession()
    }
  }, [liveVoiceSettings?.enabled, open, docked, endSession])

  useEffect(
    () => () => {
      endSessionRef.current()
    },
    []
  )

  /** The chat of the call. One from a blank chat gets it with its first task. */
  const ensureChat = useCallback(async (): Promise<string> => {
    if (callSessionIdRef.current) return callSessionIdRef.current
    const meta = callMetaRef.current
    if (!meta) throw new Error("no live voice call runs")
    const talking = controllerRef.current
    const making = (chatMakingRef.current ??= assertPickedBranchIsOut(meta.newChat).then(() =>
      openChatForLiveVoiceCall({
        ...meta,
        turns: talking?.getSnapshot().turns ?? [],
        onPersisted: upsertPersistedMessages,
        onInvalidated: () => {
          if (callMetaRef.current === meta) endSessionRef.current()
        },
      })
    ))
    let made: Awaited<typeof making>
    try {
      made = await making
    } catch (error) {
      if (chatMakingRef.current === making) chatMakingRef.current = null
      throw error
    }
    if (!made) throw new Error("the account changed during the call")
    const { sessionId, persister } = made
    // Hanging up meanwhile saves the call there.
    if (callMetaRef.current !== meta || callSessionIdRef.current) return sessionId
    callSessionIdRef.current = sessionId
    persisterRef.current = persister
    setCallSessionId(sessionId)
    deskRef.current?.at(sessionId)
    const active = controllerRef.current
    if (active) {
      trackSave(persister, persister.append(active.getSnapshot().turns, active.getToolRecords()))
    }
    return sessionId
  }, [trackSave, upsertPersistedMessages])

  const startSession = useCallback(async () => {
    if (controllerRef.current || startingRef.current) return
    // The pet card's call has the microphone. Two calls would hear each other.
    if (isLiveVoiceFocusActive()) {
      setStartError(null)
      setStartFailure("busy")
      setDocked(false)
      setOpen(true)
      return
    }
    const generation = ++startGenerationRef.current
    const assertStartActive = () => {
      if (generation !== startGenerationRef.current) throw LIVE_VOICE_START_CANCELLED
    }
    startingRef.current = true
    const boundCallSessionId = askedChatIdRef.current
    const askedNewChat = askedNewChatRef.current
    const callScope = captureDatabaseScope()
    const callId = crypto.randomUUID()
    activeCallIdRef.current = callId
    callSessionIdRef.current = boundCallSessionId
    callMetaRef.current = null
    latestToolRecordsRef.current = []
    setCallSessionId(boundCallSessionId)
    setCallStartedAt(Date.now())
    setDocked(false)
    setOpen(true)
    setMicrophoneReady(false)
    setStartFailure(null)
    setStartError(null)
    setPersonaFailed(false)
    setDegradation(null)
    setTransparency(plannedTransparency)
    setSaveFailed(false)

    const releaseFocus = acquireLiveVoiceFocus(`live-voice:${generation}`)
    releaseFocusRef.current = releaseFocus

    let next: LiveVoiceController | null = null
    let preflightStream: MediaStreamLike | null = null
    let failureStage: "capture" | "provider" = "provider"
    try {
      const candidates = configuredCandidates
      if (candidates.length === 0) {
        throw new LiveVoiceUnavailableError(unavailable ?? "disabled")
      }

      ttsOrchestrator.stop()

      failureStage = "capture"
      const acquiredStream = await preflightMicrophone(microphoneId)
      preflightStream = acquiredStream
      preflightStreamRef.current = acquiredStream
      assertStartActive()
      failureStage = "provider"

      const [{ createLiveVoiceController }, { openCallDesk }, newChat] = await Promise.all([
        import("@/lib/voice/live/controller"),
        import("@/lib/voice/live/call-desk"),
        askedNewChat,
      ])
      assertStartActive()
      const permissionMode = boundCallSessionId
        ? useChatStore.getState().sessions?.[boundCallSessionId]?.permissionMode
        : newChat?.draft.permissionMode
      const bindings = await buildLiveVoiceRuntimeBindings({
        sessionId: boundCallSessionId ?? undefined,
        supportsTools: candidates.some((candidate) => candidate.capabilities.supportsTools),
        policy: {
          toolRules: agentPermissions?.toolRules,
          alwaysAllowTools,
          ...(permissionMode ? { permissionMode } : {}),
        },
        ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
        limits: {
          turnLimit:
            liveVoiceSettings?.historyTurnLimit ?? DEFAULT_LIVE_VOICE_SETTINGS.historyTurnLimit,
          characterLimit:
            liveVoiceSettings?.historyCharacterLimit ??
            DEFAULT_LIVE_VOICE_SETTINGS.historyCharacterLimit,
        },
        taskCall: { callId, chatId: () => callSessionIdRef.current ?? undefined, ensureChat },
      })
      assertStartActive()

      let resolved: Awaited<ReturnType<typeof resolveLiveVoiceSession>> | null = null
      let connectedCandidate: (typeof candidates)[number] | null = null
      let connectedToolCount = 0
      const skippedProviders: LiveVoiceProviderId[] = []
      const skippedReasons: string[] = []
      let lastError: unknown
      let lastErrorStage: "capture" | "provider" = "provider"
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
        const activeTurnPrefs = turnPrefsRef.current
        const effectiveInitialTurnMode = resolveEffectiveTurnMode(
          activeTurnPrefs.turnMode,
          candidate.capabilities
        )
        try {
          resolved = await resolveLiveVoiceSession({
            settings: lockedSettings,
            instructions: liveVoiceSettings?.instructions,
            tools: candidateTools,
            apiKeys,
            turnMode: effectiveInitialTurnMode,
            interruptionMode: activeTurnPrefs.interruptionMode,
          })
          assertStartActive()
          const initial = resolved
          const startedAt = Date.now()
          const provenance: LiveVoiceTurnProvenance = {
            provider: initial.session.provider,
            modelOrResource: initial.session.modelOrResource,
            region: initial.session.region,
          }
          callMetaRef.current = newChat && {
            callId,
            provenance,
            startedAt,
            scope: callScope,
            newChat,
          }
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
          const controllerInstance = createLiveVoiceController({
            session: initial.session,
            adapter: initial.adapter,
            sessionConfig: initial.sessionConfig,
            deviceId: microphoneId,
            outputDeviceId: activeOutputId,
            initialStream: preflightStream,
            turnMode: effectiveInitialTurnMode,
            interruptionMode: activeTurnPrefs.interruptionMode,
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
            onUsage: ({ operationKey, usage }) => {
              void recordLiveVoiceUsageLedger({
                callId,
                operationKey,
                sessionId: callSessionIdRef.current ?? undefined,
                provider: initial.session.provider,
                model: initial.session.modelOrResource,
                usage,
              })
            },
            onToolRecord: () => {
              const tools = [...controllerInstance.getToolRecords()]
              latestToolRecordsRef.current = tools
              // A call from a blank chat gets its persister with its chat.
              const persister = persisterRef.current
              if (!persister) return
              trackSave(persister, persister.append(controllerInstance.getSnapshot().turns, tools))
            },
            onHeard: (utterance) => deskRef.current?.heard(utterance),
            reconnectSession: async ({ resumptionHandle }) => {
              // Always read the latest turn/interruption mode rather than the start closure (PG3).
              const latestPrefs = turnPrefsRef.current
              const refreshed = await resolveLiveVoiceSession({
                settings: lockedSettings,
                instructions: liveVoiceSettings?.instructions,
                tools: candidateTools,
                apiKeys,
                resumptionHandle,
                turnMode: resolveEffectiveTurnMode(latestPrefs.turnMode, candidate.capabilities),
                interruptionMode: latestPrefs.interruptionMode,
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
          if (preflightStreamRef.current === preflightStream) {
            preflightStreamRef.current = null
          }
          microphoneOpened = true
          appliedMicIdRef.current = microphoneId
          setActiveMicId(microphoneId)
          setMicrophoneReady(true)
          if (effectiveInitialTurnMode !== "push-to-talk") {
            await controllerInstance.waitUntilFirstAudioFrame()
            assertStartActive()
          }
          connectedCandidate = candidate
          connectedToolCount = candidateTools?.length ?? 0
          break
        } catch (error) {
          if (generation !== startGenerationRef.current) throw LIVE_VOICE_START_CANCELLED
          lastError = error
          const err = error instanceof Error ? error : new Error(String(error))
          const errorInfo = classifyLiveVoiceError(err, { stage: candidateStage })
          lastErrorStage = candidateStage
          skippedProviders.push(candidate.deployment.provider)
          skippedReasons.push(errorInfo.code)
          if (controllerRef.current === next) controllerRef.current = null
          await next?.stop()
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
      deskRef.current = openCallDesk({
        voice: next,
        answerAt: "in the task list of the call",
      })
      if (boundCallSessionId) deskRef.current.at(boundCallSessionId)

      setTransparency({
        provider: resolved.session.provider,
        modelOrResource: resolved.session.modelOrResource,
        region: resolved.session.region,
        transport: resolved.session.capabilities.transport,
        supportsTools: resolved.session.capabilities.supportsTools,
        supportsContextSeed: resolved.session.capabilities.supportsContextSeed !== false,
        supportsTextInput: resolved.session.capabilities.supportsTextInput !== false,
        supportsPushToTalk: resolved.session.capabilities.supportsPushToTalk !== false,
        supportsNonInterruptingVad:
          resolved.session.capabilities.supportsNonInterruptingVad === true,
        preCall: false,
        toolCount: connectedToolCount,
        ...(skippedProviders.length > 0
          ? { fallback: { fromProviders: skippedProviders, reasons: skippedReasons } }
          : {}),
      })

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
        toast.error(t(LIVE_VOICE_CALL_MESSAGE_KEYS[error.reason]))
      } else {
        const errorInfo = classifyLiveVoiceError(
          error instanceof Error ? error : new Error(String(error)),
          { stage: failureStage }
        )
        setStartError(errorInfo)
        toast.error(t(LIVE_VOICE_ERROR_MESSAGE_KEYS[errorInfo.code]))
      }
    } finally {
      if (generation === startGenerationRef.current) startingRef.current = false
    }
  }, [
    liveVoiceSettings,
    microphoneId,
    activeOutputId,
    apiKeys,
    configuredCandidates,
    plannedTransparency,
    unavailable,
    agentPermissions,
    alwaysAllowTools,
    defaultPermissionMode,
    ensureChat,
    stopPreflightStream,
    t,
    trackSave,
    upsertPersistedMessages,
  ])

  // A message box asked for the call.
  const request = useLiveVoiceCallRequests((state) => state.request)
  const answerRequestRef = useRef<() => void>(() => {})
  useEffect(() => {
    answerRequestRef.current = () => {
      const asked = useLiveVoiceCallRequests.getState().take()
      if (!asked) return
      if (controllerRef.current || startingRef.current) {
        setDocked(false)
        setOpen(true)
        return
      }
      askedChatIdRef.current = asked.chatId
      askedNewChatRef.current = asked.chatId ? null : readNewCallChat()
      // The start waits for it, unless it fails before that.
      askedNewChatRef.current?.catch(() => undefined)
      askedFromRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      void startSession()
    }
  }, [startSession])
  useEffect(() => {
    if (!request) return
    let stale = false
    queueMicrotask(() => {
      if (!stale) answerRequestRef.current()
    })
    return () => {
      stale = true
    }
  }, [request])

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
            // Keep selector honest about the capture that is still live.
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

  const selectOutputDevice = useCallback((next: string | undefined) => {
    setActiveOutputId(next)
    void controllerRef.current?.setOutputDevice?.(next).catch(() => undefined)
  }, [])

  const pushToTalk = useCallback(
    (action: PushToTalkAction) => controllerRef.current?.[`${action}PushToTalk`](),
    []
  )

  const updateTurnMode = useCallback((nextMode: LiveVoiceTurnMode) => {
    setTurnPrefs((prev) => {
      const updated = { ...prev, turnMode: nextMode }
      turnPrefsRef.current = updated
      return updated
    })
    void setLiveVoiceTurnControlPrefs({ turnMode: nextMode }).catch(() => undefined)
    controllerRef.current?.setTurnMode?.(nextMode)
  }, [])

  const updateInterruptionMode = useCallback((nextMode: LiveVoiceInterruptionMode) => {
    setTurnPrefs((prev) => {
      const updated = { ...prev, interruptionMode: nextMode }
      turnPrefsRef.current = updated
      return updated
    })
    void setLiveVoiceTurnControlPrefs({ interruptionMode: nextMode }).catch(() => undefined)
    controllerRef.current?.setInterruptionMode?.(nextMode)
  }, [])

  const openQuotePicker = useCallback((nextOpen: boolean) => {
    setQuotePickerOpen(nextOpen)
    if (!nextOpen) return
    const targetSessionId = callSessionIdRef.current
    if (!targetSessionId) {
      setQuotableMessages([])
      return
    }
    void loadQuotableSessionMessages(targetSessionId)
      .then((items) => setQuotableMessages(items))
      .catch(() => setQuotableMessages([]))
  }, [])

  const handleAttachImage = useCallback(async (file: File | undefined) => {
    if (!file) return
    const prepared = await prepareLiveVoiceImageAttachment(file)
    setAttachedImage(prepared)
  }, [])

  const sendMixedInput = useCallback(() => {
    const active = controllerRef.current
    if (!active) return
    const prompt = composeLiveVoiceMixedPrompt({
      text: mixedText,
      quote: quotedMessage,
      image: attachedImage,
    })
    if (prompt.kind === "refused") toast.error(t("mixedInput.refused"))
    if (prompt.kind !== "text") return
    const sent = active.sendTextMessage?.(prompt.text)
    if (sent) {
      setMixedText("")
      setAttachedImage(null)
      setQuotedMessage(null)
    }
  }, [attachedImage, mixedText, quotedMessage, t])

  /** End the voice and take the hands off the desktop, as a spoken "stop" does. */
  const stopNow = useCallback(() => {
    if (deskRef.current) deskRef.current.stop()
    else controllerRef.current?.silence()
  }, [])

  const handOver = useCallback(
    async ({ desktop = false } = {}) => {
      const callId = activeCallIdRef.current
      if (handingOver || !callId) return
      const prompt = composeLiveVoiceMixedPrompt({
        text: mixedText,
        quote: quotedMessage,
        image: attachedImage,
      })
      if (prompt.kind === "refused") {
        toast.error(t("mixedInput.refused"))
        return
      }
      // With nothing written, the task is what was said last.
      const instructions =
        prompt.kind === "text"
          ? prompt.text
          : state.turns.findLast((turn) => turn.role === "user")?.text.trim()
      if (!instructions) return

      setHandingOver(true)
      try {
        const { task, start } = await startVoiceTask({
          chatId: await ensureChat(),
          callId,
          requestId: crypto.randomUUID(),
          title: mixedText.trim() || instructions,
          instructions,
          ...(desktop ? { desktop } : {}),
        })
        setMixedText("")
        setAttachedImage(null)
        setQuotedMessage(null)
        const more = attachedImage
          ? {
              description: t(
                attachedImage.extractedText ? "tasks.imageTextOnly" : "tasks.imageLeftOut"
              ),
            }
          : undefined
        if (start && !start.ok) toast.error(t("tasks.notStarted", { title: task.title }), more)
        else toast.success(t("tasks.started", { title: task.title }), more)
      } catch (error) {
        toast.error(
          error instanceof VoiceTaskRefusedError
            ? t(`tasks.refused.${error.reason}`)
            : t("tasks.startFailed")
        )
      } finally {
        setHandingOver(false)
      }
    },
    [attachedImage, ensureChat, handingOver, mixedText, quotedMessage, state.turns, t]
  )

  const insertToDraft = useCallback(
    (text: string) => {
      const prompt = screenLiveVoiceText(text)
      if (!prompt) return
      // On the welcome that is the box in front, also when the call has its chat.
      const inFront = useChatStore.getState().activeSessionId
      const box = (inFront && callSessionIdRef.current) || HOME_COMPOSER_DRAFT_KEY
      useComposerIntentStore
        .getState()
        .stage(box, { candidateId: crypto.randomUUID(), prompt, mode: "append" })
      toast.success(t("insertedToDraft"))
    },
    [t]
  )

  const minimizeToChat = useCallback(() => {
    leavingForRef.current = "bar"
    setOpen(false)
    setDocked(true)
  }, [])

  /** Its result opens beside the page, so the call makes room for it. */
  const showTask = useCallback((taskId: string) => {
    leavingForRef.current = "task"
    setOpen(false)
    setDocked(true)
    setOpenTaskId(taskId)
  }, [])

  const expandFromDock = useCallback(() => {
    leavingForRef.current = null
    setDocked(false)
    setOpen(true)
  }, [])

  const endFromDock = useCallback(() => {
    endSession()
    askedFromRef.current?.focus()
  }, [endSession])

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (!next) endSession()
      else setOpen(true)
    },
    [endSession]
  )

  const phase = startFailure || startError ? "error" : state.phase
  const showContextTruncated = Boolean(degradation?.contextTruncated || state.contextTruncated)
  const displayTransparency = transparency ?? plannedTransparency
  const supportsPushToTalk = displayTransparency?.supportsPushToTalk !== false
  const effectiveTurnMode = resolveEffectiveTurnMode(state.turnMode ?? turnPrefs.turnMode, {
    supportsPushToTalk,
  })
  const effectiveInterruptionMode = state.interruptionMode ?? turnPrefs.interruptionMode
  const canSendMixedText = Boolean(
    controller &&
    phase !== "connecting" &&
    displayTransparency?.supportsTextInput !== false &&
    (mixedText.trim() || quotedMessage || attachedImage)
  )
  const canHandOver = Boolean(
    !handingOver &&
    (mixedText.trim() ||
      quotedMessage ||
      attachedImage ||
      state.turns.some((turn) => turn.role === "user"))
  )
  const openTask = callTasks.tasks.find(({ task }) => task.id === openTaskId)?.task

  if (!liveVoiceSettings?.enabled) return null

  return (
    <>
      {docked && (
        <LiveVoiceDockedBar
          focusRef={barFocusRef}
          microphoneHeld={state.microphoneHeld}
          muted={state.muted}
          onEndSession={endFromDock}
          onExpand={expandFromDock}
          onOpenTask={showTask}
          onPushToTalk={pushToTalk}
          onStop={stopNow}
          onToggleMute={toggleMute}
          phase={phase}
          pushToTalkActive={Boolean(state.pushToTalkActive)}
          t={t}
          tasks={callTasks}
          turnMode={effectiveTurnMode}
        />
      )}

      {openTask && (
        <AgentTaskResultPanel
          key={openTask.id}
          onOpenChange={(next) => {
            if (!next) setOpenTaskId(null)
          }}
          open
          returnFocus={() => barFocusRef.current}
          send={sendTaskGesture}
          task={openTask}
          {...(tasksElsewhere ? { remoteHostName: hostName } : {})}
        />
      )}

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="overflow-hidden p-0 sm:max-w-lg"
          onCloseAutoFocus={(event) => {
            const leavingFor = leavingForRef.current
            leavingForRef.current = null
            if (!leavingFor) return
            event.preventDefault()
            if (leavingFor === "bar") barFocusRef.current?.focus()
          }}
        >
          <DialogHeader className="border-b px-5 py-4">
            <div className="flex items-center justify-between gap-2 pr-6">
              <DialogTitle className="flex items-center gap-2">
                <AudioWaveformIcon className="size-5 text-primary" />
                {t("title")}
              </DialogTitle>
              {controller && (
                <Button
                  aria-label={t("minimize")}
                  className="size-7 shrink-0"
                  onClick={minimizeToChat}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <Minimize2Icon className="size-3.5" />
                </Button>
              )}
            </div>
            <DialogDescription>{t("description")}</DialogDescription>
            <LiveVoiceTransparencyBar
              metrics={state.metrics}
              t={t}
              transparency={displayTransparency}
              usage={state.usage}
            />
          </DialogHeader>

          <div className="flex min-h-72 flex-col">
            {state.audioLifecycle && state.audioLifecycle.phase !== "active" && (
              <div
                className="flex items-center justify-between gap-2 border-b bg-muted/50 px-4 py-2 text-xs"
                data-testid="live-voice-lifecycle-banner"
                role="status"
              >
                <span className="min-w-0 flex-1 text-muted-foreground">
                  {state.audioLifecycle.phase === "backgrounded"
                    ? t("lifecycle.backgrounded")
                    : state.audioLifecycle.phase === "interrupted"
                      ? t("lifecycle.interrupted")
                      : state.audioLifecycle.routeLabel
                        ? t("lifecycle.routeChanged", { route: state.audioLifecycle.routeLabel })
                        : t("lifecycle.routeChangedDefault")}
                </span>
                <Button
                  onClick={() => controllerRef.current?.resumeFromLifecycle?.()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlayIcon className="size-3" />
                  {t("lifecycle.resume")}
                </Button>
              </div>
            )}

            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-6">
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
                    ? t(LIVE_VOICE_CALL_MESSAGE_KEYS[startFailure])
                    : t(LIVE_VOICE_ERROR_MESSAGE_KEYS[(startError ?? state.errorInfo)!.code])}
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
              {state.interruptedAssistantDraft && (
                <Surface
                  className="flex items-center gap-2 border px-3 py-1.5 text-xs"
                  data-testid="live-voice-interrupted-recovery"
                  layer="raised"
                  radius="control"
                >
                  <span className="text-muted-foreground">
                    {t("turnControl.interruptedBanner")}
                  </span>
                  <Button
                    onClick={() => controllerRef.current?.resumeInterruptedReply?.()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {t("turnControl.resumeReply")}
                  </Button>
                  <Button
                    aria-label={t("turnControl.dismissInterrupted")}
                    className="size-6"
                    onClick={() => controllerRef.current?.dismissInterruptedReply?.()}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <XIcon className="size-3" />
                  </Button>
                </Surface>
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
              <ScrollArea className="max-h-40 border-t">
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
                      <Button
                        aria-label={t("insertToDraft")}
                        className={cn(
                          "size-6 shrink-0 opacity-75 hover:opacity-100",
                          turn.role === "user"
                            ? "text-primary-foreground hover:bg-primary-foreground/15"
                            : "text-muted-foreground hover:bg-background/60"
                        )}
                        onClick={() => insertToDraft(turn.text)}
                        size="icon"
                        type="button"
                        variant="ghost"
                      >
                        <CornerDownLeftIcon className="size-3.5" />
                      </Button>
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

            {(callTasks.unread || callTasks.tasks.length > 0) && (
              <div className="max-h-56 space-y-1.5 overflow-y-auto border-t bg-muted/20 px-4 py-2.5">
                <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                  <ListChecksIcon className="size-3.5" aria-hidden />
                  {t("tasks.title")}
                </p>
                <LiveVoiceTaskList
                  {...callTasks}
                  onLeave={minimizeToChat}
                  onOpen={showTask}
                  t={t}
                />
              </div>
            )}

            {/* Chosen for a call that runs, so one that never begins leaves no window behind. */}
            {!tasksElsewhere && controller && phase !== "connecting" && (
              <LiveVoiceDesktopRow t={t} />
            )}

            {controller && phase !== "connecting" && (
              <LiveVoiceMixedInput
                attachedImage={attachedImage}
                callSessionId={callSessionId}
                canHandOver={canHandOver}
                canSendMixedText={canSendMixedText}
                mixedText={mixedText}
                onAttachImage={(file) => void handleAttachImage(file)}
                desktopWindow={desktopWindow ? desktopWindowLabel(desktopWindow) : undefined}
                onHandOver={(options) => void handOver(options)}
                onMixedTextChange={setMixedText}
                onQuotePickerOpenChange={openQuotePicker}
                onRemoveImage={() => setAttachedImage(null)}
                onRemoveQuote={() => setQuotedMessage(null)}
                onSelectQuote={setQuotedMessage}
                onSendMixedInput={sendMixedInput}
                quotableMessages={quotableMessages}
                quotePickerOpen={quotePickerOpen}
                quotedMessage={quotedMessage}
                supportsTextInput={displayTransparency?.supportsTextInput !== false}
                t={t}
              />
            )}

            <LiveVoiceControlsPanel
              activeMicId={activeMicId}
              activeOutputId={activeOutputId}
              effectiveInterruptionMode={effectiveInterruptionMode}
              effectiveTurnMode={effectiveTurnMode}
              hasController={Boolean(controller)}
              microphoneReady={microphoneReady}
              microphoneHeld={state.microphoneHeld}
              muted={state.muted}
              onEndSession={endSession}
              onInterruptionModeChange={updateInterruptionMode}
              onMicOpenChange={(isOpen) => {
                if (isOpen) failedMicIdRef.current = null
              }}
              onPushToTalk={pushToTalk}
              onSelectMicrophone={selectMicrophone}
              onSelectOutputDevice={selectOutputDevice}
              onStop={stopNow}
              onToggleMute={toggleMute}
              onTurnModeChange={updateTurnMode}
              outputDevices={outputDevices}
              pushToTalkActive={Boolean(state.pushToTalkActive)}
              supportsPushToTalk={supportsPushToTalk}
              switchingMic={switchingMic}
              t={t}
            />
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
