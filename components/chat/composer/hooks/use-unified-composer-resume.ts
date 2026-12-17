"use client"

import { useCallback, useState } from "react"
import type { ChatSession, SendContent } from "@cognia/agent-config-types"

import {
  useWorkSubmissionStatus,
  type WorkSubmissionStatus,
} from "@/hooks/work-submission/use-work-submission-status"
import { interruptedTurnMayRepeatEffects } from "@/lib/chat/interrupted-turn"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import type { ComposerTurnMetadata } from "@/lib/chat/turn-metadata"
import type { ChatStatus } from "@/stores/chat/chat-store"

import { useComposerResume } from "./use-composer-resume"

export type UnifiedComposerResumeKind = "work-recovery" | "chat-continuation" | null

export interface UnifiedComposerResumeInput {
  session: ChatSession | null | undefined
  paneStatus: ChatStatus | undefined
  onSend: (
    content: SendContent,
    manifest?: readonly AttachmentManifestEntry[] | undefined,
    templateRun?: ChatTemplateRun | null | undefined,
    turnMetadata?: ComposerTurnMetadata | undefined
  ) => boolean | void | Promise<boolean | void>
  /** Host handler that silently continues a parked `recovery_required` chat turn (`runResumeInterrupted`). */
  onResumeInterrupted?: () => Promise<void> | void
  disabled: boolean | undefined
}

export interface UnifiedComposerResumeResult {
  /** Which resume authority owns the composer's `▷` button right now. */
  kind: UnifiedComposerResumeKind
  /** Live work-submission status reused by `WorkSubmissionNotice` (single Dexie subscription per pane). */
  workStatus: WorkSubmissionStatus
  /** True whenever `▷` should appear on an empty composer. Yields while inline confirm is open. */
  canResume: boolean
  /** True when the newest durable work submission is parked in `recoveryRequired`. */
  hasWorkRecovery: boolean
  /** True when resuming may repeat side-effecting tool calls and requires explicit confirmation. */
  mayRepeat: boolean
  /** True while the inline safety confirmation row is waiting for the user's decision. */
  confirming: boolean
  /** True while `onResumeInterrupted` is in flight. */
  resuming: boolean
  /** Error code of the parked submission, when `hasWorkRecovery` is true. */
  errorCode: string | undefined
  /** Invoked by `▷` or empty-box submit: opens confirmation when `mayRepeat`, otherwise resumes immediately. */
  requestResume: () => Promise<void>
  /** Invoked strictly by the explicit "Continue" button inside the inline confirmation row. */
  confirmResume: () => Promise<void>
  /** Dismisses the inline confirmation row without resuming. */
  cancelConfirm: () => void
}

/**
 * Single authority for the composer's `▷` resume action.
 *
 * Reconciles two previously independent paths that used to render duplicate
 * buttons on screen at the same time:
 *
 *  1. `work-recovery` — a durably parked `recovery_required` chat submission
 *     (highest priority; enforces `mayRepeat` inline confirmation and executes
 *     the host's silent `onResumeInterrupted` which also closes the parked
 *     `ExecutionRun`).
 *  2. `chat-continuation` — ordinary user-stopped or retryable-error turns via
 *     `useComposerResume` (1-click resume when no work-recovery gate is active).
 */
export function useUnifiedComposerResume(
  input: UnifiedComposerResumeInput
): UnifiedComposerResumeResult {
  const { session, paneStatus, onSend, onResumeInterrupted, disabled } = input
  const sessionId = session?.id
  const workStatus = useWorkSubmissionStatus(sessionId)
  const chatResume = useComposerResume({ session, paneStatus, onSend, disabled })

  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const [resuming, setResuming] = useState(false)

  const hasWorkRecovery = workStatus.state === "recoveryRequired"
  const workResumable =
    hasWorkRecovery &&
    workStatus.submission?.sourceKind === "chat" &&
    onResumeInterrupted !== undefined
  const mayRepeat =
    workResumable && interruptedTurnMayRepeatEffects(workStatus.submission?.errorCode)

  const kind: UnifiedComposerResumeKind = workResumable
    ? "work-recovery"
    : !hasWorkRecovery && chatResume.canResume
      ? "chat-continuation"
      : null

  // Key confirmation to the exact session + submission so switching chats or
  // clearing recovery automatically invalidates it without a cascading effect.
  const recoveryKey = `${sessionId ?? ""}:${workStatus.state}:${workStatus.submission?.id ?? ""}`
  const confirming = kind === "work-recovery" && confirmingKey === recoveryKey

  const runWorkRecovery = useCallback(async () => {
    if (!onResumeInterrupted || disabled || resuming) return
    setConfirmingKey(null)
    setResuming(true)
    try {
      await onResumeInterrupted()
    } finally {
      setResuming(false)
    }
  }, [disabled, onResumeInterrupted, resuming])

  const requestResume = useCallback(async () => {
    if (disabled || resuming) return
    if (kind === "work-recovery") {
      if (mayRepeat) {
        // Never double-confirm on repeated ▷ or bare textarea Enter: keep
        // confirming open until the user explicitly activates "Confirm".
        setConfirmingKey(recoveryKey)
        return
      }
      await runWorkRecovery()
      return
    }
    if (kind === "chat-continuation") {
      await chatResume.handleResume()
    }
  }, [chatResume, disabled, kind, mayRepeat, recoveryKey, resuming, runWorkRecovery])

  const confirmResume = useCallback(async () => {
    if (kind !== "work-recovery") return
    await runWorkRecovery()
  }, [kind, runWorkRecovery])

  const cancelConfirm = useCallback(() => {
    setConfirmingKey(null)
  }, [])

  return {
    kind,
    workStatus,
    canResume: kind !== null && !resuming && !confirming,
    hasWorkRecovery,
    mayRepeat,
    confirming,
    resuming,
    errorCode: workStatus.submission?.errorCode,
    requestResume,
    confirmResume,
    cancelConfirm,
  }
}
