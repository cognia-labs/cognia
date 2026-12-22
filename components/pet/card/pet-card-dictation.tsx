"use client"

// The pet card's microphone (ADR-0273 §7, plan P2). It dictates with the
// engine the person chose in Settings → Speech: the browser's own recogniser
// runs here, the others in the main window over this window's recording. Only
// one place dictates at a time across Cognia's windows, and live voice comes
// before any of them, as in the main composer.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { detectSpeechInputMode, SpeechInput } from "@/components/ai-elements/speech-input"
import { DictationCapture } from "@/components/chat/composer/dictation-capture"
import { dictationErrorMessageKey } from "@/components/chat/composer/dictation-errors"
import { NOOP_SUBSCRIBE } from "@/hooks/ui/use-is-client"
import type { PetCardDictationPrefs } from "@/lib/pet/card/protocol"
import {
  getDictationFocusOwner,
  isLiveVoiceFocusActive,
  subscribeDictationFocus,
  subscribeLiveVoiceFocus,
  tryAcquireDictationFocus,
} from "@/lib/runtime/audio-focus"
import { cn } from "@/lib/utils"
import type { SpeechPort } from "@/types/modules/ports/speech"

export interface PetCardDictationProps {
  prefs: PetCardDictationPrefs
  /** Record here, recognise in the main window. */
  start: SpeechPort["dictation"]["start"]
  onListeningChange: (listening: boolean) => void
  onInterim: (text: string) => void
  onTranscription: (text: string) => void
  /** The person ended it and the whole transcript is in. */
  onEnd: () => void
  disabled?: boolean
}

export function PetCardDictation({
  prefs,
  start,
  onListeningChange,
  onInterim,
  onTranscription,
  onEnd,
  disabled,
}: PetCardDictationProps) {
  const t = useTranslations("chat.composer.voice")
  const [listening, setListening] = useState(false)
  const [owner] = useState(() => Symbol("pet-card-dictation"))
  const triggerRef = useRef<HTMLSpanElement | null>(null)
  const releaseRef = useRef<ReturnType<typeof tryAcquireDictationFocus>>(null)
  const focused = useSyncExternalStore(subscribeDictationFocus, getDictationFocusOwner, () => null)
  const live = useSyncExternalStore(subscribeLiveVoiceFocus, isLiveVoiceFocusActive, () => false)
  const recognises = useSyncExternalStore(
    NOOP_SUBSCRIBE,
    () => detectSpeechInputMode() === "speech-recognition",
    () => true
  )
  const usable = prefs.source !== "browser" || recognises
  const blocked = Boolean(disabled || !usable || live || (focused && focused !== owner))

  const release = useCallback(() => {
    releaseRef.current?.()
    releaseRef.current = null
  }, [])
  useEffect(() => release, [release, blocked, prefs.source, prefs.language])

  const onListening = (next: boolean) => {
    setListening(next)
    if (!next) {
      release()
      onInterim("")
    }
    onListeningChange(next)
  }

  const onError = (code: string) => {
    release()
    const message = t(dictationErrorMessageKey(code))
    if (code === "no-speech") toast.info(message)
    else toast.error(message)
  }

  /** Take the microphone before the button's own click starts recording. */
  const onClickCapture = (event: MouseEvent<HTMLSpanElement>) => {
    if (listening) return
    const button = (event.target as Element).closest<HTMLButtonElement>(
      "[data-voice-trigger]:enabled"
    )
    if (!button) return
    const hold = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    if (!prefs.ready) {
      hold()
      toast.error(t("configureProvider"))
      return
    }
    // Held already: this is the click made below once the microphone was ours.
    if (releaseRef.current) return
    const taken = tryAcquireDictationFocus(owner)
    if (!taken) {
      hold()
      toast.error(t("errors.busy"))
      return
    }
    releaseRef.current = taken
    if (!taken.ready) return
    hold()
    void taken.ready.then((granted) => {
      if (releaseRef.current !== taken) return
      const trigger = triggerRef.current?.querySelector<HTMLButtonElement>("[data-voice-trigger]")
      if (granted && trigger && !trigger.disabled) {
        trigger.click()
        return
      }
      release()
      toast.error(t(granted === false ? "errors.busy" : "errors.generic"))
    })
  }

  const label = !usable
    ? t("errors.unsupported")
    : listening
      ? t("stopListening")
      : t("startListening")
  const className = cn(
    "size-9! rounded-md! shadow-none!",
    listening
      ? "bg-destructive! text-destructive-foreground! hover:bg-destructive/80!"
      : "bg-transparent! text-foreground! hover:bg-accent!"
  )

  return (
    <span
      ref={triggerRef}
      className="inline-flex"
      onClickCapture={onClickCapture}
      title={label}
      data-testid="pet-card-dictation"
    >
      {prefs.source === "browser" ? (
        <SpeechInput
          aria-label={label}
          data-voice-trigger=""
          className={className}
          disabled={blocked}
          lang={prefs.language}
          onError={onError}
          onListeningChange={onListening}
          onTranscriptionChange={onTranscription}
          onInterimChange={onInterim}
          onDictationEnd={onEnd}
          size="icon"
          type="button"
          variant="ghost"
        />
      ) : (
        <DictationCapture
          className={className}
          disabled={blocked}
          label={label}
          source={prefs.source}
          language={prefs.language}
          start={start}
          onInterim={onInterim}
          onError={onError}
          onTranscription={onTranscription}
          onDictationEnd={onEnd}
          onListeningChange={onListening}
        />
      )}
    </span>
  )
}
