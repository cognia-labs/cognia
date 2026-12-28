"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { EmbeddedEngine, type BrowserEngine } from "@/lib/browser/agent-engine"
import { BROWSER_EVENTS, type BrowserLoaded, type BrowserNavigated } from "@/lib/browser/protocol"
import { FlowRecorder, type RecordingDriver } from "@/lib/browser/recording/recorder"
import {
  requiredSecrets,
  type RecordedFlow,
  type RecordedStep,
} from "@/lib/browser/recording/protocol"
import { replayFlow, type ReplayResult } from "@/lib/browser/recording/replayer"
import { isTauri } from "@/lib/tauri"
import { onTauriEvent } from "@/lib/tauri/events"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"

export interface UseFlowRecorder {
  recording: boolean
  steps: RecordedStep[]
  /** Why the last take ended on its own; it has no flow. Null once another starts. */
  failure: Error | null
  replaying: boolean
  start: (baseUrl: string) => Promise<void>
  /** Stop and return the finished flow (null when nothing was recording). */
  stop: () => Promise<RecordedFlow | null>
  addAssertion: (text: string) => void
  removeStep: (index: number) => void
  replay: (flow: RecordedFlow, secrets?: Record<string, string>) => Promise<ReplayResult>
  stopReplay: () => void
  /** Secret keys the given flow needs before it can replay. */
  secretsFor: (flow: RecordedFlow) => string[]
}

export interface UseFlowRecorderOptions {
  /** Injected clock — `Date.now` is lint-banned and this keeps tests assertable. */
  now?: () => number
  engine?: BrowserEngine
  /** Reaches the page that is shown. A take follows it to another page. */
  driver?: RecordingDriver
  /** The address of the page `driver` reaches. */
  pageUrl?: string | null
  listenToPaneEvents?: boolean
}

/**
 * React binding for {@link FlowRecorder} + {@link replayFlow}. See ADR-0072.
 *
 * It owns the two pane events the page cannot see for itself: `navigated`
 * becomes a step, and `loaded` drains-then-re-arms the page (a navigation
 * destroys the page's JS context). Teardown uses {@link safeUnlisten} for the
 * StrictMode mount→unmount→mount race.
 */
export function useFlowRecorder(options: UseFlowRecorderOptions = {}): UseFlowRecorder {
  const { now, driver, pageUrl = null, engine: injectedEngine, listenToPaneEvents = true } = options
  const [recording, setRecording] = useState(false)
  const [steps, setSteps] = useState<RecordedStep[]>([])
  const [failure, setFailure] = useState<Error | null>(null)
  const [replaying, setReplaying] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const embeddedEngine = useMemo(() => new EmbeddedEngine(), [])
  const engine = injectedEngine ?? embeddedEngine

  const recorder = useMemo(
    () =>
      new FlowRecorder({
        now: now ?? (() => Date.now()),
        onChange: setSteps,
        onFailure: setFailure,
      }),
    [now]
  )

  useEffect(() => {
    if (driver) recorder.follow(driver, pageUrl)
  }, [driver, pageUrl, recorder])

  // A take that cannot go on is over: nothing is being recorded any more.
  useEffect(() => {
    if (!failure || !recorder.recording) return
    void recorder
      .stop()
      .catch(() => undefined)
      .finally(() => setRecording(false))
  }, [failure, recorder])

  // The page buffers element interactions but cannot report its own
  // navigations, and it loses its buffer whenever a document is replaced.
  useEffect(() => {
    if (!listenToPaneEvents || !isTauri()) return
    let cancelled = false
    const subs: Array<() => void> = []
    const add = async <T>(event: string, handler: (p: T) => void) => {
      const unlisten = await onTauriEvent<T>(event, handler)
      if (cancelled) unlisten()
      else subs.push(unlisten)
    }
    void add<BrowserNavigated>(BROWSER_EVENTS.navigated, (p) => recorder.noteNavigation(p.url))
    void add<BrowserLoaded>(BROWSER_EVENTS.loaded, () => void recorder.noteLoaded())
    return () => {
      cancelled = true
      for (const unlisten of subs) safeUnlisten(unlisten)
    }
  }, [listenToPaneEvents, recorder])

  // Neither a take nor a replay outlives the pane: the page would stay armed
  // with nobody draining it, or go on being clicked with nobody watching.
  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      if (recorder.recording) void recorder.cancel()
    }
  }, [recorder])

  const start = useCallback(
    async (baseUrl: string) => {
      setFailure(null)
      await recorder.start(baseUrl)
      setRecording(true)
    },
    [recorder]
  )

  const stop = useCallback(async () => {
    try {
      return await recorder.stop()
    } finally {
      setRecording(false)
    }
  }, [recorder])

  const addAssertion = useCallback((text: string) => void recorder.addAssertion(text), [recorder])
  const removeStep = useCallback((index: number) => recorder.removeStep(index), [recorder])

  const replay = useCallback(
    async (flow: RecordedFlow, secrets?: Record<string, string>) => {
      const controller = new AbortController()
      abortRef.current = controller
      setReplaying(true)
      try {
        return await replayFlow(flow, engine, { secrets, signal: controller.signal })
      } finally {
        setReplaying(false)
        abortRef.current = null
      }
    },
    [engine]
  )

  const stopReplay = useCallback(() => abortRef.current?.abort(), [])

  const secretsFor = useCallback((flow: RecordedFlow) => requiredSecrets(flow), [])

  return {
    recording,
    steps,
    failure,
    replaying,
    start,
    stop,
    addAssertion,
    removeStep,
    replay,
    stopReplay,
    secretsFor,
  }
}
