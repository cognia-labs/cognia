"use client"

/**
 * A voice call in the pet card (ADR-0273 §11). This window has the microphone
 * and the speaker, so the live voice controller runs here; the main window
 * prepares the session, decides tool calls and saves each turn as it is
 * finished (`lib/voice/live/call.ts`).
 *
 * The call belongs to the conversation it was started in: this hook's owner
 * unmounting (another pet, a cleared conversation, a closed card) hangs up.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useLiveVoiceInputLevel, useLiveVoiceState } from "@/hooks/voice/use-live-voice"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import { createPetCardCallLink, type PetCardCallLink } from "@/lib/pet/card/call-link"
import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { LiveVoiceCallError, type LiveVoiceCallFailure } from "@/lib/runtime/live-voice-call"
import type {
  LiveVoiceCallMissing,
  LiveVoiceCallTaskCount,
  LiveVoiceCallTranscript,
} from "@/lib/voice/live/call"
import type { ConnectLiveVoiceCallOptions } from "@/lib/voice/live/call-client"
import type { LiveVoiceController } from "@/lib/voice/live/controller"
import type { LiveVoiceState } from "@/lib/voice/live/reducer"
import type { PushToTalkAction } from "@/lib/voice/live/turn-control"

export interface PetCardCall {
  /** A call is being made or runs. */
  active: boolean
  state: LiveVoiceState
  /** Microphone loudness, 0..1. */
  inputLevel: number
  missing: LiveVoiceCallMissing | null
  /** The work this call is about, or none. */
  tasks: LiveVoiceCallTaskCount | null
  /** The window desktop tasks work in, or none yet. Null where they are not possible. */
  desktop: { window: string | null } | null
  start(): void
  hangUp(): void
  toggleMute(): void
  /** Quiet, and hands off the desktop. */
  stop(): void
  /** Hold to talk, where the person chose that. */
  pushToTalk(action: PushToTalkAction): void
  /** Try a lost connection again. */
  retry(): void
}

export interface PetCardCallOptions {
  request: PetCardSession["request"]
  subscribeCall: PetCardSession["subscribeCall"]
  conversationId: string
  onFailed(code: LiveVoiceCallFailure): void
  /** Part of the call could not be saved; `retry` tries again. */
  onUnsaved(retry: () => void): void
  /** Test seam: how a call is connected. */
  connect?: (options: ConnectLiveVoiceCallOptions) => Promise<{
    missing: LiveVoiceCallMissing
  }>
}

interface Running {
  link: PetCardCallLink
  abort: AbortController
  controller: LiveVoiceController | null
  stopListening(): void
}

const connectCall: NonNullable<PetCardCallOptions["connect"]> = async (options) =>
  (await import("@/lib/voice/live/call-client")).connectLiveVoiceCall(options)

function transcriptOf(controller: LiveVoiceController | null): LiveVoiceCallTranscript {
  return {
    turns: controller ? [...controller.getSnapshot().turns] : [],
    tools: controller ? [...controller.getToolRecords()] : [],
  }
}

export function usePetCardCall(options: PetCardCallOptions): PetCardCall {
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  })
  const runningRef = useRef<Running | null>(null)
  const [active, setActive] = useState(false)
  const [controller, setController] = useState<LiveVoiceController | null>(null)
  const [missing, setMissing] = useState<LiveVoiceCallMissing | null>(null)
  const [tasks, setTasks] = useState<LiveVoiceCallTaskCount | null>(null)
  const [desktop, setDesktop] = useState<PetCardCall["desktop"]>(null)
  const state = useLiveVoiceState(controller)
  const inputLevel = useLiveVoiceInputLevel(controller)

  /** Let go of the call here. The main window is told only when it still runs one. */
  const finish = useCallback((running: Running, tellMain: boolean) => {
    if (runningRef.current !== running) return
    runningRef.current = null
    running.stopListening()
    const live = running.controller
    live?.settleTurns()
    const { turns } = transcriptOf(live)
    // Stopping before the tools are read: one that is cut off is recorded as cancelled.
    void live?.stop()
    running.abort.abort(new DOMException("The call ended", "AbortError"))
    setActive(false)
    setController(null)
    setMissing(null)
    setTasks(null)
    setDesktop(null)
    if (!tellMain) return
    const transcript = { ...transcriptOf(live), turns }
    const save = () =>
      void running.link.end(transcript).catch(() => {
        if (transcript.turns.length > 0) optionsRef.current.onUnsaved(save)
      })
    save()
  }, [])

  const start = useCallback(() => {
    if (runningRef.current) return
    const { request, subscribeCall, conversationId, connect = connectCall } = optionsRef.current
    const link = createPetCardCallLink({
      request,
      subscribe: subscribeCall,
      conversationId,
      callId: crypto.randomUUID(),
    })
    const running: Running = {
      link,
      abort: new AbortController(),
      controller: null,
      stopListening: () => {},
    }
    // The card's own dictation gives way too.
    const releaseFocus = acquireLiveVoiceFocus("pet-card-call")
    const stopEnded = link.onEnded(({ code }) => {
      finish(running, false)
      optionsRef.current.onFailed(code)
    })
    const stopTasks = link.onTasks((next) => setTasks(next.total > 0 ? next : null))
    const stopDesktop = link.onDesktop((window) => setDesktop({ window }))
    running.stopListening = () => {
      stopEnded()
      stopTasks()
      stopDesktop()
      releaseFocus()
    }
    runningRef.current = running
    setActive(true)
    const save = () =>
      void link.save(transcriptOf(running.controller)).catch(() => {
        // Hanging up sends the whole call again, and says when that fails.
      })
    void connect({
      link,
      sessionId: conversationId,
      signal: running.abort.signal,
      onController(next) {
        if (runningRef.current !== running) return
        running.controller = next
        setController(next)
      },
      onToolRecord: save,
    }).then(
      (connected) => {
        if (runningRef.current === running) setMissing(connected.missing)
      },
      (error: unknown) => {
        if (runningRef.current !== running) return
        finish(running, true)
        optionsRef.current.onFailed(
          error instanceof LiveVoiceCallError ? error.code : "provider-error"
        )
      }
    )
  }, [finish])

  const hangUp = useCallback(() => {
    if (runningRef.current) finish(runningRef.current, true)
  }, [finish])

  // Each finished turn joins the conversation as it is said.
  const { turns, phase } = state
  useEffect(() => {
    if (!controller || turns.length === 0) return
    void runningRef.current?.link.save(transcriptOf(controller)).catch(() => {})
  }, [controller, turns])

  // The figure listens and speaks along.
  useEffect(() => {
    if (controller) runningRef.current?.link.report({ kind: "phase", phase })
  }, [controller, phase])

  useEffect(() => {
    if (typeof window === "undefined") return
    window.addEventListener("pagehide", hangUp)
    return () => {
      window.removeEventListener("pagehide", hangUp)
      hangUp()
    }
  }, [hangUp])

  const toggleMute = useCallback(() => {
    const live = runningRef.current?.controller
    live?.setMuted(!live.getSnapshot().muted)
  }, [])
  const pushToTalk = useCallback(
    (action: PushToTalkAction) => runningRef.current?.controller?.[`${action}PushToTalk`](),
    []
  )
  const stop = useCallback(() => {
    // The voice ends here, also when the main window does not answer.
    runningRef.current?.controller?.silence()
    runningRef.current?.link.report({ kind: "stop" })
  }, [])
  const retry = useCallback(() => void runningRef.current?.controller?.retry(), [])

  return {
    active,
    state,
    inputLevel,
    missing,
    tasks,
    desktop,
    start,
    hangUp,
    toggleMute,
    stop,
    pushToTalk,
    retry,
  }
}
