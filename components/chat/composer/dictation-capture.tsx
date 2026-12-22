"use client"

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { MicIcon, SquareIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { loadPort } from "@/lib/modules/ports"
import type {
  SpeechDictationRequest,
  SpeechDictationSession,
  SpeechPort,
} from "@/types/modules/ports/speech"

interface Props extends Omit<SpeechDictationRequest, "signal" | "onError"> {
  label: string
  className: string
  disabled: boolean
  onPhase?: (phase: "loading" | "processing" | null) => void
  onListeningChange: (value: boolean) => void
  onTranscription: (value: string) => void
  onDictationEnd?: () => void
  onError: (code: string) => void
  /** Where recognition runs when it is not this window's speech port (the pet card). */
  start?: SpeechPort["dictation"]["start"]
}

type Capture = {
  controller: AbortController
  session?: SpeechDictationSession
  timer?: ReturnType<typeof setTimeout>
}

function dispose(run: Capture) {
  clearTimeout(run.timer)
  run.controller.abort()
  run.session?.abort()
}

function errorCode(error: unknown) {
  if (
    error instanceof Error &&
    (error.name === "NotAllowedError" || error.name === "SecurityError")
  )
    return "not-allowed"
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string")
    return error.code
  return "audio-capture"
}

/** The speech port handles both PCM backends. A second press can cancel a
 * slow model download or discard a recording still being transcribed. */
export function DictationCapture({
  label,
  className,
  disabled,
  onPhase,
  onListeningChange,
  onTranscription,
  onDictationEnd,
  onError,
  onInterim,
  start,
  ...options
}: Props) {
  const t = useTranslations("chat.composer.voice")
  const active = useRef<Capture | null>(null)
  const [phase, setPhase] = useState<"idle" | "loading" | "recording" | "processing">("idle")
  const callbacks = useRef({ onListeningChange, onInterim })
  useIsomorphicLayoutEffect(() => {
    callbacks.current = { onListeningChange, onInterim }
  })
  useIsomorphicLayoutEffect(() => {
    return () => {
      const run = active.current
      if (!run) return
      active.current = null
      dispose(run)
      callbacks.current.onInterim("")
      callbacks.current.onListeningChange(false)
      setPhase("idle")
    }
  }, [
    disabled,
    options.source,
    options.language,
    options.providerId,
    options.modelId,
    options.deviceId,
  ])

  function finish(run: Capture) {
    if (active.current !== run) return
    active.current = null
    dispose(run)
    setPhase("idle")
    onInterim("")
    onListeningChange(false)
  }

  async function stop(run: Capture) {
    if (active.current !== run || !run.session) return
    clearTimeout(run.timer)
    setPhase("processing")
    onPhase?.("processing")
    try {
      const text = await run.session.stop()
      if (active.current !== run) return
      if (text.trim()) {
        onTranscription(text)
        onDictationEnd?.()
      } else onError("no-speech")
    } catch (error) {
      if (active.current === run) onError(errorCode(error))
    } finally {
      finish(run)
    }
  }

  async function toggle() {
    if (active.current) {
      if (phase === "recording") await stop(active.current)
      else finish(active.current)
      return
    }
    const run: Capture = { controller: new AbortController() }
    active.current = run
    onListeningChange(true)
    setPhase("loading")
    onPhase?.("loading")
    const fail = (error: unknown) => {
      if (active.current !== run) return
      onError(errorCode(error))
      finish(run)
    }
    try {
      const begin = start ?? (await loadPort("speech"))?.dictation.start
      if (run.controller.signal.aborted) return
      if (!begin) {
        onError("unsupported")
        finish(run)
        return
      }
      const session = await begin({
        ...options,
        signal: run.controller.signal,
        onError: fail,
        onInterim: (text) => {
          if (active.current === run) onInterim(text)
        },
      })
      if (active.current !== run) {
        session.abort()
        return
      }
      run.session = session
      setPhase("recording")
      onPhase?.(null)
      // Finalise before the port's five-minute memory ceiling.
      run.timer = setTimeout(() => void stop(run), 290_000)
    } catch (error) {
      fail(error)
    }
  }
  const busy = phase === "loading" || phase === "processing"
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className={className}
      disabled={disabled}
      aria-label={busy ? t("cancelRecognition") : label}
      data-voice-trigger=""
      data-listening={phase === "recording" || undefined}
      onClick={() => void toggle()}
    >
      {busy ? (
        <>
          <Spinner />
          <span className="sr-only">
            {phase === "loading" ? t("preparing") : t("transcribing")}
          </span>
        </>
      ) : phase === "recording" ? (
        <SquareIcon className="size-4" />
      ) : (
        <MicIcon className="size-4" />
      )}
    </Button>
  )
}
