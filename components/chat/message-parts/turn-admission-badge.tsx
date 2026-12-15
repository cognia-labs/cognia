"use client"

/**
 * Whether the user's turn actually ran, rendered under the user's own bubble.
 *
 * Sibling of `SteerStatusBadge`, for the turn itself rather than a follow-up:
 *
 *  - **queued** — the execution broker is holding the turn until whatever owns
 *    its working tree lets go. Names that holder, and offers to withdraw the
 *    message (it goes back to the composer, like a failed steer's "put back").
 *  - **interrupted** — the row was persisted as queued but the wait did not
 *    survive (the app was closed or reloaded). The turn never ran.
 *  - **failed** — the turn was refused or died before producing anything (Pi
 *    exiting during startup, a working copy or agent process held elsewhere).
 *    Shows the diagnostic's localized label, its hint on hover, and Retry.
 *
 * Nothing renders for a message without `metadata.turnAdmission`, which is
 * every turn that ran normally.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import type { UIMessage } from "ai"
import { ClockIcon, RefreshCwIcon, RotateCcwIcon, TriangleAlertIcon, Undo2Icon } from "lucide-react"

import { cn } from "@/lib/utils"
import {
  markTurnAdmission,
  resolveTurnAdmissionDisplay,
  turnAdmissionMetaOf,
  type TurnAdmissionWait,
} from "@/lib/chat/turn-admission"
import { cancelQueuedChatTurn, isChatTurnQueued } from "@/lib/execution/chat-lease"
import { retryChatTurn } from "@/hooks/chat/chat-send-bridge"
import { dispatchComposerAppend } from "@/components/chat/composer"
import { useChatStore, useSessionStatus } from "@/stores/chat"
import { commitMessageDelta } from "@/lib/db/messages"
import { extractPlainText } from "@/lib/inbox/extract-plain-text"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"
import { refusedHostMessageOf } from "@/lib/chat/refused-host-message"
import { diagnoseCommandError } from "@/lib/diagnostics/adapters/from-command-error"

/** Leg kinds with a noun of their own; anything else reads as "other work". */
const HOLDER_KINDS = new Set([
  "chat",
  "workflow-step",
  "scheduled",
  "connector",
  "subagent",
  "goal",
  "team",
])

export function TurnAdmissionBadge({
  message,
  sessionId,
}: {
  message: UIMessage
  sessionId: string | null
}) {
  const t = useTranslations("chat.turnAdmission")
  const tDiagnostics = useTranslations("diagnostics")
  const status = useSessionStatus(sessionId)
  // Retry re-issues the session's LAST user turn, so it is only offered on
  // that row — on an older one it would regenerate a different message.
  const isLastUserTurn = useChatStore((state) => {
    const messages = sessionId ? state.sessions[sessionId]?.messages : undefined
    if (!messages) return false
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "user") return messages[index].id === message.id
    }
    return false
  })
  const [checkingStatus, setCheckingStatus] = useState(false)
  const [probeState, setProbeState] = useState<{
    key: string
    outcome: "idle" | "running" | "unknown" | "check_failed" | "interrupted" | "too_large"
  }>({ key: "", outcome: "idle" })

  const refusal = refusedHostMessageOf(message)
  const meta = refusal
    ? {
        state: "failed" as const,
        code: diagnoseCommandError({
          code: refusal.code,
          message: refusal.code,
          retryable: false,
          structured: true,
        }).code,
        at: refusal.at,
      }
    : turnAdmissionMetaOf(message.metadata)
  if (!meta || !sessionId || message.role !== "user") return null

  const probeKey = `${message.id}:${meta.state === "outcome_unknown" ? meta.runId : ""}`
  const storedOutcome =
    meta.state === "outcome_unknown" && meta.detail === "external_agent_response_too_large"
      ? "too_large"
      : meta.state === "outcome_unknown" && meta.detail === "external_agent_run_interrupted"
        ? "interrupted"
        : "idle"
  const outcomeProbe =
    probeState.key === probeKey && probeState.outcome !== "idle"
      ? probeState.outcome
      : storedOutcome
  const setOutcomeProbe = (
    outcome: "idle" | "running" | "unknown" | "check_failed" | "interrupted" | "too_large"
  ) => setProbeState({ key: probeKey, outcome })

  const display = resolveTurnAdmissionDisplay(meta, { stillQueued: isChatTurnQueued(sessionId) })
  const idle = status === "idle" || status === "error"
  // F9: never offer a blind Retry while Host execution outcome is unknown.
  const canRetry =
    !refusal && display !== "queued" && display !== "outcome_unknown" && idle && isLastUserTurn
  const canCheckOutcome =
    meta.state === "outcome_unknown" &&
    idle &&
    Boolean(meta.configId && meta.revision && meta.lifecycleGeneration !== undefined)

  const allowExplicitRetry = async () => {
    const row = useChatStore
      .getState()
      .sessions[sessionId]?.messages.findLast((m) => m.role === "user")
    const current = turnAdmissionMetaOf(row?.metadata)
    if (
      !row ||
      row.id !== message.id ||
      current?.state !== "outcome_unknown" ||
      meta.state !== "outcome_unknown" ||
      current.runId !== meta.runId
    )
      return false
    await commitMessageDelta(sessionId, {
      upserts: markTurnAdmission([row], row.id, null),
      requireSession: true,
      replyToUserId: row.id,
      updateOnlyIds: [row.id],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages
    if (!messages || messages.findLast((m) => m.role === "user") !== row) return false
    useChatStore
      .getState()
      .replaceSessionMessages(sessionId, markTurnAdmission(messages, row.id, null))
    return true
  }

  const handleCheckOutcome = async () => {
    if (
      meta.state !== "outcome_unknown" ||
      !meta.configId ||
      !meta.revision ||
      meta.lifecycleGeneration === undefined ||
      checkingStatus
    ) {
      return
    }
    setCheckingStatus(true)
    try {
      const {
        applyRecoveredRemoteRunOutcome,
        clearPendingRemoteRun,
        queryRemoteExternalRunStatus,
        rehydrateRemotePendingDecisions,
      } = await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
      const { captureDatabaseScope } = await import("@/lib/db/schema")
      const scope = captureDatabaseScope()
      const inspection = await queryRemoteExternalRunStatus({
        chatSessionId: sessionId,
        runId: meta.runId,
        origin: meta.origin,
        stamp: {
          configId: meta.configId,
          revision: meta.revision,
          lifecycleGeneration: meta.lifecycleGeneration,
        },
      })
      if (!scope.isActive() || (inspection.run && inspection.run.runId !== meta.runId)) return
      await rehydrateRemotePendingDecisions({
        chatSessionId: sessionId,
        agentId: meta.configId,
        isCurrent: scope.isActive,
        inspection,
      })
      if (!scope.isActive()) return
      const state = inspection.run?.state ?? "unknown"
      if (state === "running") {
        setOutcomeProbe("running")
      } else if (
        state === "unknown" &&
        inspection.run?.error !== "external_agent_run_interrupted"
      ) {
        setOutcomeProbe("unknown")
      } else if (await applyRecoveredRemoteRunOutcome(sessionId, inspection.run)) {
        if (!scope.isActive()) return
        if (state === "unknown") setOutcomeProbe("interrupted")
        else {
          clearPendingRemoteRun(sessionId, meta.runId)
          if (inspection.run?.finalResponseTruncated) setOutcomeProbe("too_large")
        }
      } else {
        setOutcomeProbe("check_failed")
      }
    } catch {
      setOutcomeProbe("check_failed")
    } finally {
      setCheckingStatus(false)
    }
  }

  const describeWait = (wait: TurnAdmissionWait): string => {
    if (wait.reason === "capacity") return t("waiting.capacity")
    if (wait.reason === "provider") return t("waiting.provider")
    const kind = wait.holderKind && HOLDER_KINDS.has(wait.holderKind) ? wait.holderKind : "other"
    const holder = t(`holderKind.${kind}`)
    return wait.holderLabel
      ? t("waiting.slotNamed", { holder, label: wait.holderLabel })
      : t("waiting.slot", { holder })
  }

  const failureLabel = (code: string): string => {
    const key = `code.${code}.label`
    return tDiagnostics.has(key) ? tDiagnostics(key) : t("failedGeneric")
  }
  const failureHint = (code: string): string | undefined => {
    const key = `code.${code}.hint`
    return tDiagnostics.has(key) ? tDiagnostics(key) : undefined
  }

  let text: string
  let title: string | undefined
  if (meta.state === "queued" && display === "queued") {
    text = t("queued", { reason: describeWait(meta.waitingFor) })
    title = t("queuedHint")
  } else if (display === "interrupted") {
    text = t("interrupted")
    title = t("interruptedHint")
  } else if (meta.state === "outcome_unknown") {
    text =
      outcomeProbe === "too_large"
        ? t("outcomeTooLarge")
        : outcomeProbe === "interrupted"
          ? t("outcomeInterrupted")
          : outcomeProbe === "running"
            ? t("outcomeStillRunning")
            : outcomeProbe === "unknown"
              ? t("outcomeNotFoundOnHost")
              : outcomeProbe === "check_failed"
                ? t("outcomeCheckFailed")
                : t("outcomeUnknown")
    title = [t("outcomeUnknownHint"), meta.detail ? t("detail", { detail: meta.detail }) : null]
      .filter(Boolean)
      .join("\n")
  } else if (meta.state === "failed") {
    text = t("failed", { reason: failureLabel(meta.code) })
    title = [failureHint(meta.code), meta.detail ? t("detail", { detail: meta.detail }) : null]
      .filter(Boolean)
      .join("\n")
  } else {
    return null
  }

  const failedTone = display !== "queued"
  const Icon = failedTone ? TriangleAlertIcon : ClockIcon

  return (
    <div
      className={cn(
        "mt-1 flex flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-[11px]",
        failedTone ? "text-destructive" : "text-muted-foreground"
      )}
      role="status"
      data-testid="turn-admission-badge"
      data-state={display}
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      <span title={title} data-testid="turn-admission-text">
        {text}
      </span>
      {display === "queued" && (
        <button
          type="button"
          onClick={() => {
            // Back into the composer first: withdrawing must never lose what
            // the user typed.
            dispatchComposerAppend({
              text: extractPlainText(stripPromptPreambleFromParts(message.parts)),
              sessionId,
            })
            cancelQueuedChatTurn(sessionId)
          }}
          aria-label={t("ariaCancel")}
          className="flex items-center gap-0.5 underline-offset-2 hover:text-foreground hover:underline"
          data-testid="turn-admission-cancel"
        >
          <Undo2Icon className="size-3" aria-hidden />
          {t("cancel")}
        </button>
      )}
      {canCheckOutcome && (
        <button
          type="button"
          disabled={checkingStatus}
          onClick={() => void handleCheckOutcome()}
          aria-label={t("ariaCheckStatus")}
          className="flex items-center gap-0.5 underline-offset-2 hover:underline disabled:opacity-50"
          data-testid="turn-admission-check-status"
        >
          <RefreshCwIcon className={cn("size-3", checkingStatus && "animate-spin")} aria-hidden />
          {t("checkStatus")}
        </button>
      )}
      {meta.state === "outcome_unknown" &&
        (outcomeProbe === "unknown" ||
          outcomeProbe === "check_failed" ||
          outcomeProbe === "interrupted") &&
        idle &&
        isLastUserTurn && (
          <button
            type="button"
            onClick={async () => {
              const { clearPendingRemoteRun } =
                await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
              try {
                if (!(await allowExplicitRetry())) return
                clearPendingRemoteRun(sessionId, meta.runId)
                retryChatTurn(sessionId)
              } catch {
                setOutcomeProbe("check_failed")
              }
            }}
            aria-label={t("ariaRetryAnyway")}
            className="flex items-center gap-0.5 underline-offset-2 hover:underline"
            data-testid="turn-admission-retry-anyway"
          >
            <RotateCcwIcon className="size-3" aria-hidden />
            {t("retryAnyway")}
          </button>
        )}
      {canRetry && (
        <button
          type="button"
          onClick={() => retryChatTurn(sessionId)}
          aria-label={t("ariaRetry")}
          className="flex items-center gap-0.5 underline-offset-2 hover:underline"
          data-testid="turn-admission-retry"
        >
          <RotateCcwIcon className="size-3" aria-hidden />
          {t("retry")}
        </button>
      )}
    </div>
  )
}
