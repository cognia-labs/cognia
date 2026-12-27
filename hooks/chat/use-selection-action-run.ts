"use client"

/**
 * One summarize / explain / translate run for the transcript selection capsule.
 *
 * Owns what the panel needs and nothing it draws: which run is current, the text
 * as it streams, per-part progress, and how the run ended. A new run aborts the
 * one before it and a late result from a superseded or stopped run is dropped, so
 * the panel can never show one action's title over another's answer.
 *
 * The client is the agent-backed ladder (utility model, then one headless turn)
 * so this works on a subscription install, where the renderer has no key.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useLocale } from "next-intl"

import { buildAgentBackedLlmClient } from "@/lib/ai/generation/agent-backed-client"
import { getSession } from "@/lib/db/sessions"
import type { FinishedPart } from "@/lib/ai/generation/summarize-material"
import type { SelectionPosition } from "@/lib/chat/selection/selection-context"
import {
  promptLanguageName,
  runSelectionAction,
  type SelectionAction,
  type SelectionActionOutcome,
  type SelectionActionProgress,
} from "@/lib/chat/selection/run-selection-action"
import { useSettingsStore } from "@/stores/settings"
import {
  finishToolExecutionRun,
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
} from "@/lib/execution/acting-authority"

/** What the runs console shows for the fallback turn, by action. */
export const SELECTION_ACTION_TURN_LABELS: Record<SelectionAction, string> = {
  summarize: "Selection summary",
  explain: "Selection explanation",
  translate: "Selection translation",
}

export interface SelectionRunRequest {
  action: SelectionAction
  /** The selected text. */
  quote: string
  /** The conversation the selection was made in — its model is inherited. */
  sessionId: string
  /** Every message the selection touches, in transcript order. */
  messageIds: readonly string[]
  /**
   * Explain only: where in its first message the selection starts, so the right
   * one of several identical passages is explained.
   */
  position?: SelectionPosition
  /** Translate only: the target language tag. */
  targetLocale?: string
  /**
   * Summarize only: the material already cut per message, when whole messages
   * were selected, so a long summary is split between them.
   */
  segments?: readonly string[]
}

type Unavailable = Extract<SelectionActionOutcome, { kind: "unavailable" }>["reason"]

export type SelectionRunState =
  | { status: "idle" }
  | {
      status: "running"
      request: SelectionRunRequest
      text: string
      progress: SelectionActionProgress | null
    }
  | {
      status: "done"
      request: SelectionRunRequest
      text: string
      parts: number
      /** The model reached its output limit, so the text may stop mid-sentence. */
      truncated?: true
    }
  /** Some parts came back empty. The finished ones are kept, under their numbers. */
  | {
      status: "incomplete"
      request: SelectionRunRequest
      text: string
      parts: number
      /** Counted from one. None when only a summary's final merge failed. */
      missing: number[]
    }
  /** Stopped by the user. What had streamed is kept — it may be all they needed. */
  | { status: "stopped"; request: SelectionRunRequest; text: string }
  | { status: "unavailable"; request: SelectionRunRequest; reason: Unavailable }
  | { status: "failed"; request: SelectionRunRequest; text: string; message: string }

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "aborted")
  )
}

export function useSelectionActionRun() {
  const locale = useLocale()
  const [state, setState] = useState<SelectionRunState>({ status: "idle" })
  const controllerRef = useRef<AbortController | null>(null)
  const runIdRef = useRef(0)
  // The latest streamed text, flushed at most once a frame: a fast model emits
  // far more deltas than a panel can usefully repaint.
  const pendingTextRef = useRef<string | null>(null)
  const frameRef = useRef<number | null>(null)
  /** The current run's text as last received, ahead of what a frame has shown. */
  const latestTextRef = useRef("")
  /** What the current request's runs have finished, for a retry to pick up. */
  const finishedRef = useRef<{ request: SelectionRunRequest; parts: FinishedPart[] } | null>(null)

  const cancelFrame = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    pendingTextRef.current = null
  }, [])

  /**
   * Run a request. Passing the very request that is showing retries it: the
   * parts it already finished are kept, and only the rest is asked for again.
   */
  const run = useCallback(
    async (request: SelectionRunRequest) => {
      controllerRef.current?.abort()
      cancelFrame()
      const controller = new AbortController()
      controllerRef.current = controller
      const runId = ++runIdRef.current
      const current = () => runIdRef.current === runId
      setState({ status: "running", request, text: "", progress: null })
      latestTextRef.current = ""
      if (finishedRef.current?.request !== request) finishedRef.current = { request, parts: [] }
      const finished = finishedRef.current

      let executionRunId: string | undefined
      let failed = true
      try {
        const execution = await startToolExecutionRun(undefined, {
          localAuthorization: LOCAL_PERSON_RUN,
          title: SELECTION_ACTION_TURN_LABELS[request.action],
        })
        executionRunId = execution.id
        const session = await getSession(request.sessionId).catch(() => undefined)
        const client = await buildAgentBackedLlmClient({
          session: session ?? null,
          appSettings: useSettingsStore.getState().settings,
          featureId: "chat-selection-actions",
          label: SELECTION_ACTION_TURN_LABELS[request.action],
        })
        if (!current()) return
        const outcome = await runSelectionAction({
          action: request.action,
          text: request.quote,
          ...(request.segments ? { segments: request.segments } : {}),
          ...(request.position ? { position: request.position } : {}),
          language: promptLanguageName(
            request.action === "translate" ? (request.targetLocale ?? locale) : locale
          ),
          locale,
          client,
          source: { sessionId: request.sessionId, messageIds: request.messageIds, executionRunId },
          promptContext: {
            sessionId: request.sessionId,
            ...(session?.projectId ? { workspaceId: session.projectId } : {}),
          },
          signal: controller.signal,
          finished: [...finished.parts],
          onPart: (part) => {
            finished.parts = [...finished.parts.filter((kept) => kept.index !== part.index), part]
          },
          onProgress: (progress) => {
            if (!current()) return
            setState((prev) => (prev.status === "running" ? { ...prev, progress } : prev))
          },
          onPartial: (text) => {
            if (!current()) return
            latestTextRef.current = text
            pendingTextRef.current = text
            if (frameRef.current !== null) return
            frameRef.current = requestAnimationFrame(() => {
              frameRef.current = null
              const next = pendingTextRef.current
              pendingTextRef.current = null
              if (next === null || !current()) return
              setState((prev) => (prev.status === "running" ? { ...prev, text: next } : prev))
            })
          },
        })
        failed = false
        if (!current()) return
        cancelFrame()
        if (outcome.kind === "result") {
          setState({
            status: "done",
            request,
            text: outcome.text,
            parts: outcome.parts,
            ...(outcome.truncated ? { truncated: true as const } : {}),
          })
        } else if (outcome.kind === "incomplete") {
          setState({
            status: "incomplete",
            request,
            text: outcome.text,
            parts: outcome.parts,
            missing: outcome.missing,
          })
        } else {
          setState({ status: "unavailable", request, reason: outcome.reason })
        }
      } catch (error) {
        if (!current()) return
        cancelFrame()
        if (isAbort(error, controller.signal)) {
          setState({ status: "stopped", request, text: latestTextRef.current })
          return
        }
        setState({
          status: "failed",
          request,
          text: latestTextRef.current,
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        try {
          if (executionRunId) await finishToolExecutionRun(executionRunId, failed)
        } finally {
          if (controllerRef.current === controller) controllerRef.current = null
        }
      }
    },
    [cancelFrame, locale]
  )

  /**
   * Stop the current run, keeping what it produced. Settled here and not when
   * the call returns: a client may ignore the abort, or answer just after it,
   * and "Stop" must not turn into a finished answer.
   */
  const stop = useCallback(() => {
    if (!controllerRef.current) return
    controllerRef.current.abort()
    controllerRef.current = null
    runIdRef.current += 1
    cancelFrame()
    const text = latestTextRef.current
    setState((prev) =>
      prev.status === "running" ? { status: "stopped", request: prev.request, text } : prev
    )
  }, [cancelFrame])

  /** Stop and forget the run; the panel closes. */
  const close = useCallback(() => {
    runIdRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    finishedRef.current = null
    cancelFrame()
    setState({ status: "idle" })
  }, [cancelFrame])

  // A run outlives nothing: leaving the conversation aborts it.
  useEffect(
    () => () => {
      runIdRef.current += 1
      controllerRef.current?.abort()
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    },
    []
  )

  return { state, run, stop, close }
}
