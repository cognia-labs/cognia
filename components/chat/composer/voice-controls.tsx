"use client"

// A single dictation trigger for Web Speech and the speech port's PCM sources.
// Native mobile: the Android WebView never prompts for the microphone on the
// Web Speech path, so the first tap asks for RECORD_AUDIO through the native
// plugin (`ensureMicrophonePermission`) before recognition starts, a denial is
// said out loud with a way to the app's settings, and a start that never
// produces a "listening" state within a few seconds is reported instead of
// leaving a mic button that silently does nothing.

import { NOOP_SUBSCRIBE as noopSubscribe } from "@/hooks/ui/use-is-client"
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react"
import { useTranslations } from "next-intl"
import {
  AudioLinesIcon,
  LanguagesIcon,
  MicOffIcon,
  Settings2Icon,
  Undo2Icon,
  XIcon,
  WandSparklesIcon,
} from "lucide-react"
import { toast } from "sonner"
import { MicrophoneSelector } from "@/components/settings/speech/microphone-selector"
import { detectSpeechInputMode, SpeechInput } from "@/components/ai-elements/speech-input"
import {
  getDictationFocusOwner,
  isLiveVoiceFocusActive,
  subscribeDictationFocus,
  subscribeLiveVoiceFocus,
  tryAcquireDictationFocus,
} from "@/lib/runtime/audio-focus"
import { useComposerSessionId } from "./composer-session-context"
import { Button } from "@/components/ui/button"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { usePlatform } from "@/hooks/use-platform"
import { openAppSettings } from "@/lib/capacitor/app-settings"
import { ensureMicrophonePermission } from "@/lib/capacitor/microphone"
import { speechSettingsView, useSpeechSettingsView } from "@/lib/speech/settings"
import { DictationSettingsFields } from "@/components/settings/speech/dictation-settings"
import { DictationCapture } from "./dictation-capture"
import { dictationErrorMessageKey } from "./dictation-errors"
import { SPEECH_LANGUAGES, resolveSttLanguage, type SpeechLanguageCode } from "@cognia/tts/speech"
import { cn } from "@/lib/utils"
import { LiveVoiceDialog } from "./live-voice-dialog"

interface VoiceControlsProps {
  onTranscription: (text: string) => void
  onDictationStart?: () => void
  onDictationEnd?: () => void
  onDictationCancel?: () => void
  onFormat?: () => void
  onUndo?: () => void
  formatting?: boolean
  onCancelFormat?: () => void
  dictationOnly?: boolean
  /**
   * One button, for a composer row with no room for more: the settings stay
   * where the app keeps them, and what the recognizer is doing shows in the
   * floating preview instead of beside the button.
   */
  compact?: boolean
  toggleSignal?: number
  disabled?: boolean
  /**
   * Told when dictation starts and stops listening. The welcome composer
   * keeps these controls in its More menu and holds that menu open while a
   * dictation runs, so closing it cannot cut the recording off.
   */
  onListeningChange?: (listening: boolean) => void
}

// Environment support never changes after load, so the subscribe is a no-op;
// the point of `useSyncExternalStore` is the SERVER snapshot — reporting
// "usable" there keeps the hydration render identical to the prerendered HTML,
// then the real capability lands on the first post-hydration pass.
const speechUsableSnapshot = () => detectSpeechInputMode() === "speech-recognition"
const usableOnServer = () => true

/**
 * How long a native-mobile start may take to reach the "listening" state
 * before the tap is reported as failed. Recognition normally starts well
 * under a second once the microphone is granted.
 */
export const VOICE_START_TIMEOUT_MS = 5000

export function VoiceControls({
  onTranscription,
  onDictationStart,
  onDictationEnd,
  onDictationCancel,
  onFormat,
  onUndo,
  formatting = false,
  onCancelFormat,
  dictationOnly,
  compact = false,
  toggleSignal,
  disabled,
  onListeningChange: reportListening,
}: VoiceControlsProps) {
  const t = useTranslations("chat.composer.voice")
  const composerSessionId = useComposerSessionId()
  const settings = useSpeechSettingsView((s) => s)
  const save = speechSettingsView.update
  const prefs = settings?.dictation
  const source = prefs?.source ?? "browser"
  const [interim, setInterim] = useState("")
  const [capturePhase, setCapturePhase] = useState<"loading" | "processing" | null>(null)
  // Unset follows the app language, so a zh-CN UI dictates in zh-CN.
  const language = resolveSttLanguage(settings?.sttLanguage, settings?.language)
  const selectedMicId = settings?.selectedMicId
  // Web Speech uses the default input. PCM capture can honor the device id.
  const liveVoiceEnabled = settings?.liveVoice?.enabled === true

  // Mirror persisted values into local state for snappy UI (save() awaits IO
  // before updating the store). When the persisted value changes externally
  // (load, sync from another window), reset the mirror — done via
  // store-prev-value comparison during render, the React-recommended pattern
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes).
  const [mic, setMic] = useState<string | undefined>(selectedMicId)
  const [lang, setLang] = useState<SpeechLanguageCode>(language)
  const [prevSelectedMicId, setPrevSelectedMicId] = useState<string | undefined>(selectedMicId)
  const [prevLanguage, setPrevLanguage] = useState<SpeechLanguageCode>(language)

  if (prevSelectedMicId !== selectedMicId) {
    setPrevSelectedMicId(selectedMicId)
    setMic(selectedMicId)
  }
  if (prevLanguage !== language) {
    setPrevLanguage(language)
    setLang(language)
  }

  const onMicChange = useCallback(
    (next: string | undefined) => {
      setMic(next)
      void save({ selectedMicId: next })
    },
    [save]
  )

  const onLangChange = useCallback(
    (next: string) => {
      const code = next as SpeechLanguageCode
      setLang(code)
      void save({ sttLanguage: code })
    },
    [save]
  )

  // Recording state surfaced by SpeechInput — drives the red button style,
  // the pulsing "listening" pill, and the aria labels.
  const [listening, setListening] = useState(false)
  const listeningChangeRef = useRef(reportListening)
  useEffect(() => {
    listeningChangeRef.current = reportListening
  }, [reportListening])
  useEffect(() => {
    listeningChangeRef.current?.(listening || formatting)
  }, [listening, formatting])
  // Unmounting mid-dictation ends it: say so, or a holder stays held.
  useEffect(() => () => listeningChangeRef.current?.(false), [])
  const nativeMobile = usePlatform() === "mobile"
  const triggerRef = useRef<HTMLSpanElement>(null)
  // Set once the native microphone permission is known to be granted (or the
  // plugin is absent and the WebView owns the prompt), so later taps go
  // straight to recognition.
  const micReadyRef = useRef(false)
  const startWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [recognizerVersion, setRecognizerVersion] = useState(0)
  const [owner] = useState(() => Symbol("dictation"))
  const releaseRef = useRef<ReturnType<typeof tryAcquireDictationFocus>>(null)
  const pendingStart = useRef(false)
  const focused = useSyncExternalStore(subscribeDictationFocus, getDictationFocusOwner, () => null)
  // Live Voice preempts any pending or active dictation (BV05). Other
  // composers and the desktop panel must wait for the current owner.
  const liveVoiceActive = useSyncExternalStore(
    subscribeLiveVoiceFocus,
    isLiveVoiceFocusActive,
    () => false
  )
  const dictationDisabled = Boolean(disabled || liveVoiceActive || (focused && focused !== owner))

  const clearStartWatchdog = useCallback(() => {
    if (startWatchdogRef.current) clearTimeout(startWatchdogRef.current)
    startWatchdogRef.current = null
  }, [])

  const releaseFocus = useCallback(() => {
    clearStartWatchdog()
    pendingStart.current = false
    releaseRef.current?.()
    releaseRef.current = null
  }, [clearStartWatchdog])

  // Permission requests can outlive the trigger even before a child has started.
  useEffect(() => releaseFocus, [releaseFocus, dictationDisabled, source, lang])

  const onListeningChange = useCallback(
    (next: boolean) => {
      setListening(next)
      if (next) {
        clearStartWatchdog()
        onDictationStart?.()
      } else {
        releaseFocus()
        setInterim("")
        setCapturePhase(null)
        onDictationCancel?.()
      }
    },
    [clearStartWatchdog, releaseFocus, onDictationStart, onDictationCancel]
  )

  const showPermissionDenied = useCallback(() => {
    toast.error(t("errors.permissionDenied"), {
      action: { label: t("openSettings"), onClick: () => void openAppSettings() },
    })
  }, [t])

  // Capture-phase gate in front of SpeechInput's own click handler.
  const onTriggerClickCapture = useCallback(
    (event: MouseEvent<HTMLSpanElement>) => {
      if (
        listening ||
        !(event.target instanceof Element) ||
        !event.target.closest("[data-voice-trigger]:enabled")
      )
        return
      if (
        source === "provider" &&
        (!prefs?.providerId || !prefs.modelId || prefs.allowUpload !== true)
      ) {
        event.preventDefault()
        event.stopPropagation()
        releaseFocus()
        toast.error(t("configureProvider"))
        return
      }
      // While ownership or native permission is pending, a second press is
      // cancellation. After replay, the recognizer owns its own stop click.
      if (pendingStart.current) {
        event.preventDefault()
        event.stopPropagation()
        releaseFocus()
        return
      }
      const held = releaseRef.current
      const release = held ?? tryAcquireDictationFocus(owner)
      if (!release) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      releaseRef.current = release
      const needPermission = nativeMobile && !micReadyRef.current
      if (held || (!release.ready && !needPermission)) {
        if (!nativeMobile || source !== "browser") return
        clearStartWatchdog()
        startWatchdogRef.current = setTimeout(() => {
          // Drop the dead recognizer so a late start cannot retake the mic.
          setRecognizerVersion((version) => version + 1)
          releaseFocus()
          toast.error(t("errors.notStarted"))
        }, VOICE_START_TIMEOUT_MS)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      pendingStart.current = true
      void (async () => {
        if (release.ready) {
          const granted = await release.ready
          if (releaseRef.current !== release) return
          if (!granted || isLiveVoiceFocusActive()) {
            releaseFocus()
            if (granted === false) toast.error(t("errors.busy"))
            if (granted === null) toast.error(t("errors.generic"))
            return
          }
        }
        if (needPermission) {
          const permission = await ensureMicrophonePermission()
          if (releaseRef.current !== release) return
          if (permission.kind === "ok" && permission.value === "denied") {
            releaseFocus()
            showPermissionDenied()
            return
          }
          if (permission.kind === "error") {
            releaseFocus()
            toast.error(t("errors.generic"))
            return
          }
          // Granted or no native plugin. The WebView may still prompt.
          micReadyRef.current = true
        }
        pendingStart.current = false
        const trigger = triggerRef.current?.querySelector<HTMLButtonElement>("[data-voice-trigger]")
        if (!trigger || trigger.disabled || isLiveVoiceFocusActive()) releaseFocus()
        else trigger.click()
      })().catch(() => {
        if (releaseRef.current !== release) return
        releaseFocus()
        toast.error(t("errors.generic"))
      })
    },
    [
      clearStartWatchdog,
      listening,
      nativeMobile,
      owner,
      releaseFocus,
      showPermissionDenied,
      source,
      prefs,
      t,
    ]
  )

  const onSpeechError = useCallback(
    (error: string) => {
      releaseFocus()
      const message = t(dictationErrorMessageKey(error))
      if (error === "no-speech") toast.info(message)
      else toast.error(message)
    },
    [releaseFocus, t]
  )

  const browserUsable = useSyncExternalStore(noopSubscribe, speechUsableSnapshot, usableOnServer)
  const speechUsable = source !== "browser" || browserUsable

  const speechLabel = !speechUsable
    ? t("errors.unsupported")
    : listening
      ? t("stopListening")
      : t("startListening")

  // Native hotkeys use the same permission and audio-focus checks as clicks.
  const handledSignal = useRef(0)
  useEffect(() => {
    if (!toggleSignal || handledSignal.current === toggleSignal || !settings) return
    const frame = requestAnimationFrame(() => {
      // The desktop panel is lazy. A press/release pair received before
      // mounting must not leave a microphone running.
      const changes = toggleSignal - handledSignal.current
      handledSignal.current = toggleSignal
      if (changes % 2 === 0) return
      const trigger = triggerRef.current?.querySelector<HTMLButtonElement>("[data-voice-trigger]")
      if (!speechUsable) {
        toast.error(t("errors.unsupported"))
        return
      }
      trigger?.click()
    })
    return () => cancelAnimationFrame(frame)
  }, [toggleSignal, speechUsable, settings, t])

  const triggerClass = cn(
    "touch-hit size-8! rounded-md! shadow-none! data-[disabled=true]:opacity-50",
    listening
      ? "bg-destructive! text-destructive-foreground! hover:bg-destructive/80! hover:text-destructive-foreground!"
      : "bg-transparent! text-muted-foreground! hover:bg-muted/60! hover:text-foreground!"
  )
  const phaseLabel =
    capturePhase === "loading"
      ? t("preparing")
      : capturePhase === "processing"
        ? t("transcribing")
        : t("listening")
  const speechInput = (
    <span ref={triggerRef} className="inline-flex" onClickCapture={onTriggerClickCapture}>
      {source === "browser" ? (
        <SpeechInput
          key={recognizerVersion}
          aria-label={speechLabel}
          data-voice-trigger=""
          className={triggerClass}
          disabled={dictationDisabled}
          lang={lang}
          onError={onSpeechError}
          onListeningChange={onListeningChange}
          onTranscriptionChange={onTranscription}
          onInterimChange={setInterim}
          onDictationEnd={onDictationEnd}
          size="icon-sm"
          type="button"
          variant="ghost"
        />
      ) : (
        <DictationCapture
          className={triggerClass}
          disabled={
            dictationDisabled || (source === "provider" && prefs?.allowUpload !== true && listening)
          }
          label={speechLabel}
          source={source}
          language={lang}
          deviceId={mic}
          providerId={prefs?.providerId}
          modelId={prefs?.modelId}
          onInterim={setInterim}
          onError={onSpeechError}
          onTranscription={onTranscription}
          onDictationEnd={onDictationEnd}
          onListeningChange={onListeningChange}
          onPhase={setCapturePhase}
        />
      )}
    </span>
  )

  return (
    <div className="flex items-center gap-1">
      {formatting && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onCancelFormat}
          aria-label={t("cancelFormat")}
        >
          <XIcon className="size-3.5" />
          {compact ? null : t("formatting")}
        </Button>
      )}
      {onUndo && !formatting && !listening && (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          onClick={onUndo}
          title={t("undo")}
          aria-label={t("undo")}
          disabled={disabled}
        >
          <Undo2Icon className="size-4" />
        </Button>
      )}
      {listening && (
        <span
          aria-live="polite"
          role="status"
          className={
            compact
              ? "sr-only"
              : "flex items-center gap-1.5 rounded-pill bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive"
          }
        >
          <span className="relative flex size-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive opacity-60" />
            <span className="relative inline-flex size-2 rounded-full bg-destructive" />
          </span>
          {phaseLabel}
        </span>
      )}

      <Popover open={listening && (compact || Boolean(interim))}>
        <PopoverAnchor asChild>
          <span className="inline-flex">
            <Tooltip>
              <TooltipTrigger asChild>
                {/* A disabled button swallows pointer events, which is exactly when
              the tooltip matters — it carries the "why" on browsers without
              Speech Recognition. */}
                {speechUsable ? (
                  speechInput
                ) : compact ? (
                  // No settings beside it and no tooltip on a phone, so a tap
                  // has to say why there is no dictation.
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={speechLabel}
                    className="touch-hit size-8 text-muted-foreground/60"
                    disabled={disabled}
                    onClick={() => toast.info(speechLabel)}
                  >
                    <MicOffIcon className="size-4" />
                  </Button>
                ) : (
                  <span className="inline-flex">{speechInput}</span>
                )}
              </TooltipTrigger>
              <TooltipContent>{speechLabel}</TooltipContent>
            </Tooltip>
          </span>
        </PopoverAnchor>
        <PopoverContent
          side="top"
          align="start"
          collisionPadding={12}
          className="pointer-events-none w-80 max-w-[85vw] p-3"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <p className="text-xs font-medium text-muted-foreground">
            {compact ? phaseLabel : t("interim")}
          </p>
          <p
            dir="auto"
            aria-live="off"
            className="mt-1 max-h-28 overflow-y-auto text-sm wrap-anywhere"
            ref={(el) => {
              if (el) el.scrollTop = el.scrollHeight
            }}
          >
            {interim}
          </p>
        </PopoverContent>
      </Popover>

      {!dictationOnly && (
        <LiveVoiceDialog
          disabled={disabled || listening}
          onUserTranscript={onTranscription}
          sessionId={composerSessionId}
        />
      )}

      {compact ? null : (
        <Popover>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  aria-label={t("voiceSettings")}
                  className="touch-hit size-8 shrink-0 text-muted-foreground hover:bg-muted/60 hover:text-foreground dark:hover:bg-muted/60"
                  disabled={disabled || listening}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <Settings2Icon className="size-4" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>{t("voiceSettings")}</TooltipContent>
          </Tooltip>

          <PopoverContent
            align="end"
            side="top"
            className="max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-80 max-w-[92vw] space-y-4 overflow-y-auto p-4"
          >
            {onFormat && (
              <Button
                type="button"
                className="w-full"
                size="sm"
                variant="outline"
                disabled={formatting || disabled}
                onClick={onFormat}
              >
                <WandSparklesIcon className="size-4" />
                {t("formatDraft")}
              </Button>
            )}
            <DictationSettingsFields />
            {liveVoiceEnabled || source !== "browser" ? (
              <div className="space-y-2" data-testid="voice-settings-microphone">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <AudioLinesIcon className="size-3.5" />
                  {t("microphoneLabel")}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {source === "browser" ? t("microphoneLiveOnly") : t("microphoneDictation")}
                </p>
                <MicrophoneSelector onValueChange={onMicChange} value={mic} />
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <LanguagesIcon className="size-3.5" />
                {t("languageLabel")}
              </div>
              <Select onValueChange={onLangChange} value={lang}>
                <SelectTrigger aria-label={t("languageLabel")} className="h-9 w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SPEECH_LANGUAGES.map((item) => (
                    <SelectItem key={item.code} value={item.code}>
                      <span className="mr-2">{item.flag}</span>
                      {item.name}
                      <span className="ml-2 text-muted-foreground">{item.code}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
