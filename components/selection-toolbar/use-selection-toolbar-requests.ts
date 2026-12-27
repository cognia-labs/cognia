"use client"

/**
 * What the toolbar has asked for and what it says about it.
 *
 * One request runs at a time. Each has an id, and whatever comes back (an
 * answer, a failure, a timer) only counts for the request that carries it, so
 * nothing late can end or repaint the one that replaced it. Playback is the
 * exception: it goes on after its request is answered, until it ends, the user
 * stops it, or another action takes over.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import {
  copySelectionActionResult,
  finishSelectionToolbar,
  selectionActionResult,
  sendSelectionControl,
  SELECTION_ACTION_CANCEL_EVENT,
  SELECTION_CONSENT_RESPONSE_EVENT,
  SELECTION_DELIVERY_TIMEOUT_MS,
  SELECTION_OPEN_RESULT_EVENT,
  SELECTION_REPLY_GRACE_MS,
  SELECTION_REQUEST_TIMEOUT_MS,
  SELECTION_SPEECH_HEARTBEAT_MS,
  SELECTION_SPEECH_STOP_EVENT,
  type ExternalSelectionCandidate,
  type SelectionAcceptedPayload,
  type SelectionActionExecutionPayload,
  type SelectionConsentPayload,
  type SelectionOpenResultPayload,
  type SelectionResultPayload,
  type SelectionSpeechPayload,
} from "@/lib/tauri/selection-toolbar"

/** How long a ✓ stays up. */
const DONE_DWELL_MS = 420
/** How long an outcome worth reading stays up. */
const STATUS_DWELL_MS = 3_000
/** Longer for a problem: the user has to read it and decide. */
const ERROR_DWELL_MS = 6_000
/** An action quicker than this never shows that it was waiting. */
const WAITING_AFTER_MS = 300
/** When something that can no longer be undone is taking long enough to say so. */
const SLOW_COMMIT_MS = 8_000
/** Past this the user may have copied something else, so a result is not copied unasked. */
const AUTO_COPY_WITHIN_MS = 3_000
const SPEECH_LOST_AFTER_MS = 3 * SELECTION_SPEECH_HEARTBEAT_MS

/** Stand-ins for an action id where the user acts on a result, not on the selection. */
export const COPY_RESULT_ACTION_ID = "result:copy"
export const OPEN_RESULT_ACTION_ID = "result:open"

export type SelectionToolbarPhase =
  | { kind: "idle" }
  | {
      kind: "pending"
      action: string
      /** It has taken long enough to say what is happening. */
      waiting: boolean
      /** Past the point of no return: it can be waited for, not cancelled. */
      committed: boolean
      /** Committed a while ago and still not done. */
      slow: boolean
    }
  | { kind: "ok"; action: string }
  | {
      kind: "status"
      action: string
      message: string
      /** Remember finished, so there is an entry to look at. */
      memory?: boolean
    }
  | { kind: "error"; action: string; reason: string; retry: boolean }
  | { kind: "speaking"; progress?: number }

const IDLE: SelectionToolbarPhase = { kind: "idle" }

export interface GeneratedSelectionResult extends SelectionActionExecutionPayload {
  result: NonNullable<Exclude<SelectionActionExecutionPayload["result"], { kind: "status" }>>
  /** The action copies its result, but took too long to do that unasked. */
  copyHeldBack: boolean
}

interface ActiveRequest {
  id: string
  action: string
  candidateId: string
  /** When the user last did something for it. */
  since: number
  committed: boolean
}

type Timer = ReturnType<typeof setTimeout>

const EXECUTION_ERRORS = {
  stale: "errors.stale",
  permissionDenied: "errors.permissionDenied",
  invalidResult: "errors.invalidResult",
  piiBlocked: "errors.rewritePiiBlocked",
  noModel: "errors.noModel",
  noOutput: "errors.noOutput",
  tooLong: "errors.tooLong",
  timeout: "errors.timeout",
  unavailable: "errors.unavailable",
  failed: "errors.generic",
} as const

const RESULT_ERRORS: Record<string, string> = {
  pii_blocked: "errors.piiBlocked",
  disabled: "errors.memoryDisabled",
  temporary: "errors.memoryTemporary",
  policy_denied: "errors.memoryDenied",
  scope_denied: "errors.memoryDenied",
  unauthorized_namespace: "errors.memoryDenied",
  windowUnavailable: "errors.windowUnavailable",
  destinationUnavailable: "errors.destinationUnavailable",
  stale: "errors.stale",
  timeout: "errors.timeout",
}

const SPEECH_ERRORS = {
  disabled: "errors.speechDisabled",
  piiBlocked: "errors.speechPiiBlocked",
  noKey: "errors.speechNoKey",
  failed: "errors.speechFailed",
} as const

/** Trying these again changes nothing until the user changes something first. */
const FINAL_REASONS: ReadonlySet<string> = new Set([
  "errors.stale",
  "errors.permissionDenied",
  "errors.piiBlocked",
  "errors.rewritePiiBlocked",
  "errors.speechPiiBlocked",
  "errors.tooLong",
  "errors.unavailable",
  "errors.memoryDisabled",
  "errors.memoryTemporary",
  "errors.memoryDenied",
  "errors.speechDisabled",
])

export function useSelectionToolbarRequests(candidate: ExternalSelectionCandidate | null) {
  const t = useTranslations("selectionToolbar")
  const [phase, setPhase] = useState<SelectionToolbarPhase>(IDLE)
  const [consent, setConsent] = useState<SelectionConsentPayload | null>(null)
  const [generated, setGenerated] = useState<GeneratedSelectionResult | null>(null)

  const active = useRef<ActiveRequest | null>(null)
  const speech = useRef<{ id: string; candidateId: string; lost: Timer } | null>(null)
  /** Ends the wait for the active request. */
  const deadline = useRef<Timer | undefined>(undefined)
  const waiting = useRef<Timer | undefined>(undefined)
  /** Takes a finished message down, unless the pointer is on it. */
  const dwell = useRef<{ ms: number; then: () => void; timer: Timer | undefined } | null>(null)
  const engaged = useRef(false)

  const text = (key: string) => t(key as Parameters<typeof t>[0])

  const startDwell = useCallback(() => {
    const current = dwell.current
    if (!current || engaged.current) return
    clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      dwell.current = null
      current.then()
    }, current.ms)
  }, [])

  const stopDwell = useCallback(() => {
    clearTimeout(dwell.current?.timer)
    dwell.current = null
  }, [])

  const setEngaged = useCallback(
    (next: boolean) => {
      engaged.current = next
      if (next) clearTimeout(dwell.current?.timer)
      else startDwell()
    },
    [startDwell]
  )

  const goIdle = useCallback(() => setPhase(IDLE), [])
  const finish = useCallback((candidateId: string) => {
    void finishSelectionToolbar(candidateId).catch(() => {})
  }, [])

  /** Show how something ended, then go back to the buttons or leave. */
  const show = useCallback(
    (next: SelectionToolbarPhase, ms: number, then: () => void) => {
      stopDwell()
      setPhase(next)
      dwell.current = { ms, then, timer: undefined }
      startDwell()
    },
    [startDwell, stopDwell]
  )

  const showError = useStableCallback((action: string, key: string) =>
    show(
      { kind: "error", action, reason: text(key), retry: !FINAL_REASONS.has(key) },
      ERROR_DWELL_MS,
      goIdle
    )
  )

  /** Say something about `action` without having run it. */
  const showNotice = useStableCallback((action: string, key: string) =>
    show({ kind: "status", action, message: text(key) }, STATUS_DWELL_MS, goIdle)
  )

  /** Take the active request off the table, if `id` still is the active one. */
  const settle = useCallback((id: string): ActiveRequest | null => {
    const request = active.current
    if (request?.id !== id) return null
    active.current = null
    clearTimeout(deadline.current)
    clearTimeout(waiting.current)
    setConsent(null)
    return request
  }, [])

  const tellCancelled = useCallback((requestId: string) => {
    void sendSelectionControl(SELECTION_ACTION_CANCEL_EVENT, { requestId }).catch(() => {})
  }, [])

  const fail = useStableCallback((id: string, key: string, options?: { cancel: boolean }) => {
    const request = settle(id)
    if (!request) return
    if (options?.cancel) tellCancelled(id)
    showError(request.action, key)
  })

  const wait = useCallback((ms: number, then: () => void) => {
    clearTimeout(deadline.current)
    deadline.current = setTimeout(then, ms)
  }, [])

  /** Stop playback here at once, whether or not the main window can be reached. */
  const stopSpeech = useCallback(() => {
    const current = speech.current
    if (!current) return
    clearTimeout(current.lost)
    speech.current = null
    void sendSelectionControl(SELECTION_SPEECH_STOP_EVENT, {
      candidateId: current.candidateId,
      requestId: current.id,
    }).catch(() => {})
  }, [])

  /** Run `send` as the active request. */
  const start = useStableCallback(
    (
      action: string,
      send: (requestId: string) => Promise<unknown>,
      options: {
        /** For an action that is over once the host has taken it. */
        onSent?: () => void
        /** The message for a refusal, as a key in this window's namespace. */
        explain?: (error: unknown) => string
      } = {}
    ) => {
      if (!candidate || active.current) return
      stopSpeech()
      stopDwell()
      const id = crypto.randomUUID()
      active.current = {
        id,
        action,
        candidateId: candidate.id,
        since: Date.now(),
        committed: false,
      }
      setPhase({ kind: "pending", action, waiting: false, committed: false, slow: false })
      clearTimeout(waiting.current)
      waiting.current = setTimeout(
        () => setPhase((now) => (now.kind === "pending" ? { ...now, waiting: true } : now)),
        WAITING_AFTER_MS
      )
      wait(SELECTION_DELIVERY_TIMEOUT_MS, () => fail(id, "errors.undelivered", { cancel: true }))
      send(id).then(
        () => {
          if (options.onSent && settle(id)) options.onSent()
        },
        (error: unknown) => fail(id, options.explain?.(error) ?? "errors.generic")
      )
    }
  )

  /** Show that an action the host ran itself is done, then leave. */
  const finishLocal = useStableCallback((action: string) => {
    if (!candidate) return
    const leave = () => finish(candidate.id)
    if (action === "copy" && candidate.truncated) {
      const message = t("partial", { message: t("copied") })
      return show({ kind: "status", action, message }, STATUS_DWELL_MS, leave)
    }
    show({ kind: "ok", action }, DONE_DWELL_MS, leave)
  })

  /** Give up on the active request. False when there is none, or it can no longer be stopped. */
  const cancel = useCallback((): boolean => {
    const request = active.current
    if (!request || request.committed) return false
    settle(request.id)
    tellCancelled(request.id)
    setPhase(IDLE)
    return true
  }, [settle, tellCancelled])

  const closeResult = useCallback(() => {
    cancel()
    stopDwell()
    setPhase(IDLE)
    setGenerated(null)
  }, [cancel, stopDwell])

  /** The selection is gone. Whatever can still be stopped stops with it. */
  const reset = useCallback(() => {
    cancel()
    if (active.current) settle(active.current.id)
    stopSpeech()
    stopDwell()
    engaged.current = false
    setPhase(IDLE)
    setGenerated(null)
    setConsent(null)
  }, [cancel, settle, stopDwell, stopSpeech])

  const leaveSpeech = useStableCallback(() => {
    const candidateId = speech.current?.candidateId
    stopSpeech()
    setPhase(IDLE)
    if (candidateId) finish(candidateId)
  })

  const answerConsent = useStableCallback((allow: boolean, persist: boolean) => {
    if (!consent) return
    setConsent(null)
    if (active.current?.id === consent.actionRequestId) active.current.since = Date.now()
    void sendSelectionControl(SELECTION_CONSENT_RESPONSE_EVENT, {
      actionRequestId: consent.actionRequestId,
      promptId: consent.promptId,
      allow,
      persist,
    }).catch(() => fail(consent.actionRequestId, "errors.generic", { cancel: true }))
  })

  const copyResult = useStableCallback((value: string) => {
    if (!candidate || active.current) return
    copySelectionActionResult(candidate.id, value).then(
      () => show({ kind: "ok", action: COPY_RESULT_ACTION_ID }, STATUS_DWELL_MS, goIdle),
      () => showError(COPY_RESULT_ACTION_ID, "errors.generic")
    )
  })

  const openResult = useStableCallback((variantIndex: number) => {
    if (!candidate || !generated) return
    start(OPEN_RESULT_ACTION_ID, (requestId) =>
      sendSelectionControl(SELECTION_OPEN_RESULT_EVENT, {
        requestId,
        candidateId: candidate.id,
        resultRequestId: generated.requestId,
        variantIndex,
      } satisfies SelectionOpenResultPayload)
    )
  })

  const onAccepted = useCallback(
    ({ requestId, phase: reached }: SelectionAcceptedPayload) => {
      const request = active.current
      if (request?.id !== requestId) return
      if (reached === "received") {
        // The main window gives up on its own first and says so.
        wait(SELECTION_REQUEST_TIMEOUT_MS + SELECTION_REPLY_GRACE_MS, () =>
          fail(requestId, "errors.timeout", { cancel: true })
        )
        return
      }
      request.committed = true
      setPhase((now) => (now.kind === "pending" ? { ...now, committed: true } : now))
      wait(SLOW_COMMIT_MS, () =>
        setPhase((now) => (now.kind === "pending" ? { ...now, waiting: true, slow: true } : now))
      )
    },
    [fail, wait]
  )

  const onConsent = useCallback((payload: SelectionConsentPayload) => {
    if (active.current?.id === payload.actionRequestId) setConsent(payload)
  }, [])

  const onResult = useStableCallback((payload: SelectionResultPayload) => {
    if (!payload.ok)
      return fail(payload.requestId, RESULT_ERRORS[payload.reason ?? ""] ?? "errors.generic")
    const request = settle(payload.requestId)
    if (!request) return
    const leave = () => finish(request.candidateId)
    if (!payload.outcome) return leave()
    const message = t(`rememberStatus.${payload.outcome}`)
    show(
      {
        kind: "status",
        action: request.action,
        message: candidate?.truncated ? t("partial", { message }) : message,
        memory: true,
      },
      STATUS_DWELL_MS,
      leave
    )
  })

  const onExecution = useStableCallback(
    async (payload: SelectionActionExecutionPayload & { stored?: boolean }) => {
      const request = active.current
      if (request?.id !== payload.requestId) return
      const answer = payload.stored
        ? await selectionActionResult(payload.candidateId, payload.requestId).catch(() => null)
        : payload
      if (active.current !== request) return
      if (!answer) return fail(request.id, "errors.generic")
      if (!answer.ok) return fail(request.id, EXECUTION_ERRORS[answer.error ?? "failed"])
      const { result } = answer
      const copies = answer.output === "copy" && result?.kind === "text"
      const prompt = Date.now() - request.since <= AUTO_COPY_WITHIN_MS
      if (copies && prompt) {
        try {
          await copySelectionActionResult(request.candidateId, result.text)
        } catch {
          return fail(request.id, "errors.generic")
        }
      }
      if (!settle(request.id)) return
      if (result && result.kind !== "status" && !(copies && prompt)) {
        stopDwell()
        setPhase(IDLE)
        setGenerated({ ...answer, result, copyHeldBack: copies })
      } else if (copies) {
        show(
          { kind: "status", action: request.action, message: t("copied") },
          STATUS_DWELL_MS,
          goIdle
        )
      } else if (result?.kind === "status" && result.message) {
        show(
          { kind: "status", action: request.action, message: result.message },
          ERROR_DWELL_MS,
          goIdle
        )
      } else {
        show({ kind: "ok", action: request.action }, DONE_DWELL_MS, goIdle)
      }
    }
  )

  const onOpened = useStableCallback((payload: SelectionResultPayload) => {
    if (!payload.ok)
      return fail(payload.requestId, RESULT_ERRORS[payload.reason ?? ""] ?? "errors.generic")
    const request = settle(payload.requestId)
    if (request) finish(request.candidateId)
  })

  const onSpeech = useStableCallback((payload: SelectionSpeechPayload) => {
    const { requestId, candidateId } = payload
    if (payload.playing) {
      // The first sound answers the request. From then on this is playback.
      if (!settle(requestId) && speech.current?.id !== requestId) return
      clearTimeout(speech.current?.lost)
      speech.current = {
        id: requestId,
        candidateId,
        lost: setTimeout(() => {
          stopSpeech()
          showError("speak", "errors.speechFailed")
        }, SPEECH_LOST_AFTER_MS),
      }
      stopDwell()
      setPhase({ kind: "speaking", progress: payload.progress })
      return
    }
    const played = speech.current?.id === requestId
    if (played) {
      clearTimeout(speech.current?.lost)
      speech.current = null
    } else if (!settle(requestId)) return
    if (payload.errorCode) showError("speak", SPEECH_ERRORS[payload.errorCode])
    else {
      setPhase(IDLE)
      finish(candidateId)
    }
  })

  useEffect(
    () => () => {
      if (active.current && !active.current.committed) tellCancelled(active.current.id)
      active.current = null
      stopSpeech()
      clearTimeout(deadline.current)
      clearTimeout(waiting.current)
      clearTimeout(dwell.current?.timer)
    },
    [stopSpeech, tellCancelled]
  )

  return {
    phase,
    consent,
    generated,
    start,
    finishLocal,
    finish,
    cancel,
    reset,
    stopSpeech: leaveSpeech,
    answerConsent,
    copyResult,
    openResult,
    closeResult,
    showError,
    showNotice,
    setEngaged,
    handlers: { onAccepted, onConsent, onResult, onExecution, onOpened, onSpeech },
  }
}
