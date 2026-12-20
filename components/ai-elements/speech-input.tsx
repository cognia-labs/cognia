"use client"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { MicIcon, SquareIcon } from "lucide-react"
import type { ComponentProps } from "react"
import { useCallback, useEffect, useRef, useState } from "react"

interface SpeechRecognition extends EventTarget {
  continuous: boolean
  interimResults: boolean
  lang: string
  start(): void
  stop(): void
  /** Stop without delivering pending results; still fires `end`. */
  abort(): void
  onstart: ((this: SpeechRecognition, ev: Event) => void) | null
  onend: ((this: SpeechRecognition, ev: Event) => void) | null
  onresult: ((this: SpeechRecognition, ev: SpeechRecognitionEvent) => void) | null
  onerror: ((this: SpeechRecognition, ev: SpeechRecognitionErrorEvent) => void) | null
}

interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList
  resultIndex: number
}

interface SpeechRecognitionResultList {
  readonly length: number
  item(index: number): SpeechRecognitionResult
  [index: number]: SpeechRecognitionResult
}

interface SpeechRecognitionResult {
  readonly length: number
  item(index: number): SpeechRecognitionAlternative
  [index: number]: SpeechRecognitionAlternative
  isFinal: boolean
}

interface SpeechRecognitionAlternative {
  transcript: string
  confidence: number
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string
}

declare global {
  interface Window {
    SpeechRecognition: new () => SpeechRecognition
    webkitSpeechRecognition: new () => SpeechRecognition
  }
}

export type SpeechInputMode = "speech-recognition" | "media-recorder" | "none"

export type SpeechInputProps = Omit<ComponentProps<typeof Button>, "onError"> & {
  onTranscriptionChange?: (text: string) => void
  /** Replaces the entire unstable suffix, including when the engine retracts it. */
  onInterimChange?: (text: string) => void
  /** Clean recognition end only, after all final results. */
  onDictationEnd?: () => void
  /**
   * Callback for when audio is recorded using MediaRecorder fallback.
   * This is called in browsers that don't support the Web Speech API (Firefox, Safari).
   * The callback receives an audio Blob that should be sent to a transcription service.
   * Return the transcribed text, which will be passed to onTranscriptionChange.
   */
  onAudioRecorded?: (audioBlob: Blob) => Promise<string>
  /** Also reports false when a pending start ends, so callers can release focus. */
  onListeningChange?: (listening: boolean) => void
  /**
   * Fires with the SpeechRecognition error code ("not-allowed", "no-speech",
   * "audio-capture", …) or the getUserMedia DOMException name, so consumers
   * can show a localized message.
   */
  onError?: (error: string) => void
  lang?: string
}

export const detectSpeechInputMode = (): SpeechInputMode => {
  if (typeof window === "undefined") {
    return "none"
  }

  if ("SpeechRecognition" in window || "webkitSpeechRecognition" in window) {
    return "speech-recognition"
  }

  if ("MediaRecorder" in window && "mediaDevices" in navigator) {
    return "media-recorder"
  }

  return "none"
}

export const SpeechInput = ({
  className,
  disabled,
  onTranscriptionChange,
  onInterimChange,
  onDictationEnd,
  onAudioRecorded,
  onListeningChange,
  onError,
  lang = "en-US",
  ...props
}: SpeechInputProps) => {
  const [isListening, setIsListeningState] = useState(false)
  const [isProcessing, setIsProcessing] = useState(false)
  const [mode] = useState<SpeechInputMode>(detectSpeechInputMode)
  const [isRecognitionReady, setIsRecognitionReady] = useState(false)
  const recognitionRef = useRef<SpeechRecognition | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioChunksRef = useRef<Blob[]>([])
  const onTranscriptionChangeRef =
    useRef<SpeechInputProps["onTranscriptionChange"]>(onTranscriptionChange)
  const interimRef = useRef(onInterimChange)
  const endRef = useRef(onDictationEnd)
  const onAudioRecordedRef = useRef<SpeechInputProps["onAudioRecorded"]>(onAudioRecorded)
  const onListeningChangeRef = useRef<SpeechInputProps["onListeningChange"]>(onListeningChange)
  const onErrorRef = useRef<SpeechInputProps["onError"]>(onError)
  const isListeningRef = useRef(false)
  const isStartingRef = useRef(false)
  const mountedRef = useRef(true)
  const detachRecorder = useRef<(() => void) | null>(null)
  /**
   * Whether the caller has disabled the control. Read by the result paths so
   * a recognizer or recording that outlives the disable cannot write into a
   * draft the user can no longer stop.
   */
  const disabledRef = useRef(disabled === true)

  // Keep refs in sync
  onTranscriptionChangeRef.current = onTranscriptionChange
  interimRef.current = onInterimChange
  endRef.current = onDictationEnd
  onAudioRecordedRef.current = onAudioRecorded
  onListeningChangeRef.current = onListeningChange
  onErrorRef.current = onError
  disabledRef.current = disabled === true

  const setIsListening = useCallback((next: boolean) => {
    const starting = isStartingRef.current
    isStartingRef.current = false
    setIsListeningState(next)
    if (isListeningRef.current !== next || starting) {
      isListeningRef.current = next
      if (!next) interimRef.current?.("")
      onListeningChangeRef.current?.(next)
    }
  }, [])

  // Initialize Speech Recognition when mode is speech-recognition
  useEffect(() => {
    if (mode !== "speech-recognition") {
      return
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition
    const speechRecognition = new SpeechRecognition()

    speechRecognition.continuous = true
    speechRecognition.interimResults = true
    speechRecognition.lang = lang

    let committed = 0
    const handleStart = () => {
      committed = 0
      const requested = isStartingRef.current
      // A late `start` event after the control became disabled (AV25) must
      // abort the recognizer immediately rather than leaving the mic live.
      if (disabledRef.current || !requested) {
        speechRecognition.abort()
        setIsListening(false)
        return
      }
      setIsListening(true)
    }

    const handleEnd = () => {
      if (isListeningRef.current && !disabledRef.current) endRef.current?.()
      setIsListening(false)
    }

    const handleResult = (event: Event) => {
      if (disabledRef.current || !isListeningRef.current) return
      const { results } = event as SpeechRecognitionEvent
      // Each event is a snapshot. Its final prefix is immutable, while the
      // engine may revise, shorten or remove any part of the interim suffix.
      let interim = ""
      let finalTranscript = ""
      for (let i = committed; i < results.length; i++) {
        const result = results[i]
        const text = result[0]?.transcript ?? ""
        if (result.isFinal) {
          finalTranscript += text
          committed = i + 1
        } else interim += text
      }
      interimRef.current?.(interim)
      if (finalTranscript) {
        onTranscriptionChangeRef.current?.(finalTranscript)
      }
    }

    const handleError = (event: Event) => {
      setIsListening(false)
      const errorCode = (event as SpeechRecognitionErrorEvent).error
      // "aborted" is the normal outcome of stop()/unmount — not an error.
      if (errorCode && errorCode !== "aborted") {
        onErrorRef.current?.(errorCode)
      }
    }

    speechRecognition.addEventListener("start", handleStart)
    speechRecognition.addEventListener("end", handleEnd)
    speechRecognition.addEventListener("result", handleResult)
    speechRecognition.addEventListener("error", handleError)

    recognitionRef.current = speechRecognition
    setIsRecognitionReady(true)

    return () => {
      speechRecognition.removeEventListener("start", handleStart)
      speechRecognition.removeEventListener("end", handleEnd)
      speechRecognition.removeEventListener("result", handleResult)
      speechRecognition.removeEventListener("error", handleError)
      // The listeners are gone, so this recognizer's `end` can no longer reset
      // the listening state. Abort it (a language switch must not deliver a
      // result recognised under the old language) and reset here, or the
      // button stays "listening" over a fresh recognizer that never started
      // and the next click calls stop() instead of start().
      speechRecognition.abort()
      recognitionRef.current = null
      setIsRecognitionReady(false)
      setIsListening(false)
    }
  }, [mode, lang, setIsListening])

  // Disabling the control while it records (or is starting to record, AV25)
  // must stop the microphone immediately so a session left running cannot stay
  // active without a stop control or race with Live Voice (BV05).
  useEffect(() => {
    if (disabled !== true || (!isListeningRef.current && !isStartingRef.current)) return
    if (mode === "speech-recognition") {
      recognitionRef.current?.abort()
      setIsListening(false)
    } else if (mode === "media-recorder") {
      if (mediaRecorderRef.current?.state === "recording") {
        mediaRecorderRef.current.stop()
      }
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop()
        }
        streamRef.current = null
      }
      setIsListening(false)
    }
  }, [disabled, mode, setIsListening])

  // Cleanup MediaRecorder and stream on unmount
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      detachRecorder.current?.()
      isStartingRef.current = false
      if (mediaRecorderRef.current?.state === "recording") {
        mediaRecorderRef.current.stop()
      }
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop()
        }
      }
    }
  }, [])

  // Start MediaRecorder recording
  const startMediaRecorder = useCallback(async () => {
    if (!onAudioRecordedRef.current || disabledRef.current) {
      return
    }

    isStartingRef.current = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      isStartingRef.current = false
      if (disabledRef.current || !mountedRef.current) {
        for (const track of stream.getTracks()) {
          track.stop()
        }
        if (mountedRef.current) setIsListening(false)
        return
      }
      streamRef.current = stream
      const mediaRecorder = new MediaRecorder(stream)
      audioChunksRef.current = []

      const handleDataAvailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data)
        }
      }

      const detach = () => {
        mediaRecorder.removeEventListener("dataavailable", handleDataAvailable)
        mediaRecorder.removeEventListener("stop", handleStop)
        mediaRecorder.removeEventListener("error", handleError)
        if (detachRecorder.current === detach) detachRecorder.current = null
      }
      const handleStop = async () => {
        detach()
        if (!mountedRef.current || mediaRecorderRef.current !== mediaRecorder) return
        for (const track of stream.getTracks()) {
          track.stop()
        }
        streamRef.current = null
        setIsListening(false)
        // Stopped because the control was disabled: the recording is
        // discarded rather than transcribed into a draft the user left.
        if (disabledRef.current) return

        const audioBlob = new Blob(audioChunksRef.current, {
          type: "audio/webm",
        })

        if (audioBlob.size > 0 && onAudioRecordedRef.current) {
          setIsProcessing(true)
          try {
            const transcript = await onAudioRecordedRef.current(audioBlob)
            if (transcript && mountedRef.current && !disabledRef.current) {
              onTranscriptionChangeRef.current?.(transcript)
            }
          } catch {
            // Error handling delegated to the onAudioRecorded caller
          } finally {
            if (mountedRef.current) setIsProcessing(false)
          }
        }
      }

      const handleError = () => {
        detach()
        if (!mountedRef.current || mediaRecorderRef.current !== mediaRecorder) return
        setIsListening(false)
        for (const track of stream.getTracks()) {
          track.stop()
        }
        streamRef.current = null
        onErrorRef.current?.("audio-capture")
      }

      mediaRecorder.addEventListener("dataavailable", handleDataAvailable)
      mediaRecorder.addEventListener("stop", handleStop)
      mediaRecorder.addEventListener("error", handleError)

      detachRecorder.current = detach
      mediaRecorderRef.current = mediaRecorder
      mediaRecorder.start()
      setIsListening(true)
    } catch (caughtError) {
      if (!mountedRef.current) return
      detachRecorder.current?.()
      for (const track of streamRef.current?.getTracks() ?? []) track.stop()
      streamRef.current = null
      isStartingRef.current = false
      setIsListening(false)
      const name = caughtError instanceof Error ? caughtError.name : ""
      onErrorRef.current?.(
        name === "NotAllowedError" || name === "SecurityError" ? "not-allowed" : "audio-capture"
      )
    }
  }, [setIsListening])

  // Stop MediaRecorder recording
  const stopMediaRecorder = useCallback(() => {
    isStartingRef.current = false
    if (mediaRecorderRef.current?.state === "recording") {
      mediaRecorderRef.current.stop()
    }
    setIsListening(false)
  }, [setIsListening])

  const toggleListening = useCallback(() => {
    if (disabledRef.current) return
    if (mode === "speech-recognition" && recognitionRef.current) {
      if (isListening) {
        isStartingRef.current = false
        recognitionRef.current.stop()
      } else if (isStartingRef.current) {
        // A second press before the browser grants access cancels startup.
        setIsListening(false)
        recognitionRef.current.abort()
      } else {
        isStartingRef.current = true
        try {
          recognitionRef.current.start()
        } catch (error) {
          setIsListening(false)
          onErrorRef.current?.(
            error instanceof Error && error.name === "NotAllowedError"
              ? "not-allowed"
              : "audio-capture"
          )
        }
      }
    } else if (mode === "media-recorder") {
      if (isListening) {
        stopMediaRecorder()
      } else {
        startMediaRecorder()
      }
    }
  }, [mode, isListening, setIsListening, startMediaRecorder, stopMediaRecorder])

  // Determine if button should be disabled. The caller's own `disabled` is
  // destructured out of `props` and OR-ed in here — spreading it over
  // `disabled={isDisabled}` would let a `disabled={undefined}` wipe out the
  // computed flag and leave an enabled-but-dead button on unsupported
  // browsers (media-recorder mode without an `onAudioRecorded` backend).
  const isDisabled =
    disabled === true ||
    mode === "none" ||
    (mode === "speech-recognition" && !isRecognitionReady) ||
    (mode === "media-recorder" && !onAudioRecorded) ||
    isProcessing

  return (
    <div className="relative inline-flex items-center justify-center">
      {/* Animated pulse rings */}
      {isListening &&
        [0, 1, 2].map((index) => (
          <div
            className="absolute inset-0 animate-ping rounded-full border-2 border-red-400/30"
            key={index}
            style={{
              animationDelay: `${index * 0.3}s`,
              animationDuration: "2s",
            }}
          />
        ))}

      {/* Main record button */}
      <Button
        className={cn(
          "relative z-10 rounded-full transition-all duration-300",
          isListening
            ? "bg-destructive text-white hover:bg-destructive/80 hover:text-white"
            : "bg-primary text-primary-foreground hover:bg-primary/80 hover:text-primary-foreground",
          className
        )}
        data-listening={isListening || undefined}
        disabled={isDisabled}
        onClick={toggleListening}
        {...props}
      >
        {isProcessing && <Spinner />}
        {!isProcessing && isListening && <SquareIcon className="size-4" />}
        {!(isProcessing || isListening) && <MicIcon className="size-4" />}
      </Button>
    </div>
  )
}
