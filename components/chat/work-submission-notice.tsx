"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloudOffIcon,
  PauseCircleIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  useWorkSubmissionStatus,
  type WorkSubmissionStatus,
} from "@/hooks/work-submission/use-work-submission-status"
import { useTopic } from "@/hooks/use-topic"
import { heldAsLeftOver } from "@/lib/runtime/boot-replay"
import { BootReplayPausedNotice } from "@/components/feature-shell/boot-replay-paused-notice"
import { interruptedTurnMayRepeatEffects } from "@/lib/chat/interrupted-turn"
import { BranchBeforeInterruptedTurn } from "./branch-before-interrupted-turn"

export interface WorkSubmissionNoticeProps {
  sessionId: string | undefined
  /**
   * Continue the parked turn from where it stopped. Offered only for a chat
   * turn; when the reason says it may already have had effects, the person
   * confirms first via the non-blocking inline confirmation bar.
   */
  onResume?: () => Promise<void> | void
  /**
   * Render flush inside `ComposerFusedWrapper` (single-line compact bar with
   * bottom hairline instead of a standalone card).
   */
  fused?: boolean
  /** Compact / mobile layout: tighter copy and 44px touch targets. */
  compact?: boolean
  /**
   * True when the composer's `▷` button is the single resume trigger (so this
   * bar omits a duplicate Resume button and shows a brief `▷` hint instead).
   */
  unifiedResume?: boolean
  /** Controlled inline confirmation state driven by `useUnifiedComposerResume`. */
  confirming?: boolean
  resuming?: boolean
  onConfirmResume?: () => Promise<void> | void
  onCancelConfirm?: () => void
  /**
   * Pre-subscribed status from `useUnifiedComposerResume` so `Composer` keeps a
   * single Dexie live query per chat pane instead of duplicating it here.
   */
  statusOverride?: WorkSubmissionStatus
  /**
   * Open the Trace inspector for this interrupted turn (via ConversationFocus).
   * When omitted (e.g. non-dock embedded hosts), the Review control toggles
   * an inline explanation drawer instead.
   */
  onInspect?: () => void
}

function recoveryBodyKey(errorCode: string | undefined) {
  switch (errorCode) {
    case "observed-tool-activity":
      return "recoveryRequired.reasons.toolActivity"
    case "unconfirmed-attempt":
      return "recoveryRequired.reasons.unconfirmedAttempt"
    case "ambiguous-side-effects":
      return "recoveryRequired.reasons.uncertainEffects"
    case "corrupt-canonical-log":
      return "recoveryRequired.reasons.corruptLog"
    case "unreadable-journal":
      return "recoveryRequired.reasons.unreadableJournal"
    case "no-candidates":
      return "recoveryRequired.reasons.missingHistory"
    case "forked-history":
      return "recoveryRequired.reasons.conflictingHistory"
    case "no-dominant":
      return "recoveryRequired.reasons.ambiguousHistory"
    case "missing_frozen_input":
      return "recoveryRequired.reasons.missingInput"
    case "missing_frozen_context":
    case "missing_frozen_send_options":
      return "recoveryRequired.reasons.incompleteContext"
    case "invalid_frozen_input":
      return "recoveryRequired.reasons.invalidInput"
    case "frozen_payload_unreadable":
      return "recoveryRequired.reasons.unreadablePayload"
    case "frozen_input_digest_mismatch":
    case "frozen_context_digest_mismatch":
      return "recoveryRequired.reasons.integrityMismatch"
    case "takeover_abort_failed":
      return "recoveryRequired.reasons.previousRuntime"
    case "frozen_transcript_host_unverified":
      return "recoveryRequired.reasons.unverifiedHost"
    case "transcript_authoritative_host_required":
      return "recoveryRequired.reasons.authoritativeHost"
    case "frozen_transcript_session_missing":
      return "recoveryRequired.reasons.missingSession"
    case "frozen_transcript_generation_mismatch":
      return "recoveryRequired.reasons.changedHistory"
    default:
      return "recoveryRequired.body"
  }
}

/**
 * Tells the user what happened to a turn the system accepted but has not
 * answered (ADR-0123).
 *
 * Mounts flush inside `ComposerFusedWrapper` (single-line calm warning/info
 * bar) for ordinary chat panes, or as a compact standalone card for read-only
 * `subagent` transcripts without a composer. Renders nothing while a turn is
 * streaming normally.
 */
export function WorkSubmissionNotice({
  sessionId,
  onResume,
  fused = false,
  compact = false,
  unifiedResume = false,
  confirming: controlledConfirming,
  resuming: controlledResuming,
  onConfirmResume,
  onCancelConfirm,
  statusOverride,
  onInspect,
}: WorkSubmissionNoticeProps) {
  const t = useTranslations("chat.workSubmission")
  const liveStatus = useWorkSubmissionStatus(statusOverride ? undefined : sessionId)
  const { state, submission } = statusOverride ?? liveStatus
  // Re-render when boot replays are held or released (ADR-0260 §4).
  const bootGate = useTopic("recovery.boot")
  const [localConfirming, setLocalConfirming] = useState(false)
  const [localResuming, setLocalResuming] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  const isControlled = controlledConfirming !== undefined
  const confirming = isControlled ? controlledConfirming : localConfirming
  const resuming = controlledResuming ?? localResuming

  // Move focus explicitly to Cancel whenever the inline safety confirmation
  // opens so bare Enter repeats never accidentally confirm side effects.
  useEffect(() => {
    if (confirming) {
      cancelBtnRef.current?.focus()
    }
  }, [confirming])

  if (state === "idle") return null

  if (state === "recoveryRequired") {
    const resumable = onResume !== undefined && submission?.sourceKind === "chat"
    const mayRepeat = interruptedTurnMayRepeatEffects(submission?.errorCode)
    const tone = mayRepeat ? "warning" : "danger"
    const reasonText = t(recoveryBodyKey(submission?.errorCode))

    const runResume = async () => {
      if (isControlled && onConfirmResume) {
        await onConfirmResume()
        return
      }
      setLocalConfirming(false)
      setLocalResuming(true)
      try {
        await onResume?.()
      } finally {
        setLocalResuming(false)
      }
    }

    const cancel = () => {
      if (isControlled) onCancelConfirm?.()
      else setLocalConfirming(false)
    }

    const shellClass = fused
      ? cn("text-xs", mayRepeat ? "bg-warning/[0.08]" : "bg-destructive/[0.06]")
      : cn(
          "rounded-lg border px-3 py-2 text-xs",
          mayRepeat
            ? "border-warning/35 bg-warning/[0.07]"
            : "border-destructive/30 bg-destructive/[0.06]"
        )

    if (confirming) {
      return (
        <div
          role="alert"
          aria-live="assertive"
          data-slot="alert"
          data-testid="work-submission-recovery"
          data-tone={tone}
          data-confirming="true"
          className={shellClass}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault()
              cancel()
            }
          }}
        >
          <div
            className={cn(
              "flex items-center gap-2",
              fused ? "min-h-10 px-3 py-1.5" : "py-0.5",
              compact && "flex-wrap gap-y-2"
            )}
          >
            <span className="grid size-5 shrink-0 place-items-center rounded-md bg-warning/20 text-warning-ink">
              <AlertCircleIcon className="size-3.5" aria-hidden />
            </span>
            <p className="min-w-[11rem] flex-1 leading-snug text-foreground">
              {t("recoveryRequired.inlineConfirm")}
            </p>
            <div
              className={cn("flex shrink-0 items-center gap-1.5", compact && "w-full justify-end")}
            >
              <Button
                ref={cancelBtnRef}
                type="button"
                size="xs"
                variant="ghost"
                onClick={cancel}
                className="pointer-coarse:min-h-11"
              >
                {t("recoveryRequired.resumeConfirm.cancel")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={resuming}
                onClick={() => void runResume()}
                className="pointer-coarse:min-h-11"
              >
                {resuming
                  ? t("recoveryRequired.resuming")
                  : t("recoveryRequired.resumeConfirm.confirm")}
              </Button>
            </div>
          </div>
        </div>
      )
    }

    const ToneIcon = mayRepeat ? PauseCircleIcon : AlertCircleIcon
    const compactTitle = mayRepeat
      ? compact
        ? t("recoveryRequired.compactToolPauseMobile")
        : t("recoveryRequired.compactToolPause")
      : t("recoveryRequired.title")

    // Compact fused single-line bar inside ComposerFusedWrapper.
    if (fused) {
      return (
        <div
          role="alert"
          data-slot="alert"
          data-testid="work-submission-recovery"
          data-tone={tone}
          className={shellClass}
        >
          <div className="flex min-h-10 items-center gap-2 px-3 py-1.5 pointer-coarse:min-h-11">
            <span
              className={cn(
                "grid size-5 shrink-0 place-items-center rounded-md",
                mayRepeat ? "bg-warning/20 text-warning-ink" : "bg-destructive/15 text-destructive"
              )}
            >
              <ToneIcon className="size-3.5" aria-hidden />
            </span>

            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{compactTitle}</span>
              {unifiedResume && resumable && !compact ? (
                <span className="shrink-0 text-muted-foreground">
                  · {t("recoveryRequired.compactResumeHint")}
                </span>
              ) : null}
              {!detailsOpen ? <span className="sr-only">{reasonText}</span> : null}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {onInspect ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={onInspect}
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
                  data-testid="work-submission-inspect"
                >
                  <span>
                    {mayRepeat
                      ? t("recoveryRequired.inspect")
                      : t("recoveryRequired.inspectDetails")}
                  </span>
                  <ArrowUpRightIcon className="size-3" aria-hidden />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
                  data-testid="work-submission-details-toggle"
                >
                  <span>
                    {mayRepeat
                      ? t("recoveryRequired.inspect")
                      : t("recoveryRequired.inspectDetails")}
                  </span>
                  {detailsOpen ? (
                    <ChevronUpIcon className="size-3" aria-hidden />
                  ) : (
                    <ChevronDownIcon className="size-3" aria-hidden />
                  )}
                </Button>
              )}

              {sessionId && submission?.sourceKind === "chat" ? (
                <BranchBeforeInterruptedTurn sessionId={sessionId} compact={compact} />
              ) : null}

              {resumable && !unifiedResume ? (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={resuming}
                  onClick={() => (mayRepeat ? setLocalConfirming(true) : void runResume())}
                  className="h-6 px-2.5 text-xs pointer-coarse:min-h-11"
                >
                  {resuming ? t("recoveryRequired.resuming") : t("recoveryRequired.resume")}
                </Button>
              ) : null}
            </div>
          </div>

          {detailsOpen && !onInspect ? (
            <div className="border-t border-border/50 px-3 py-2 pl-10 text-xs leading-relaxed text-muted-foreground">
              <p>{reasonText}</p>
            </div>
          ) : null}
        </div>
      )
    }

    // Standalone compact card (e.g. read-only subagent view without a composer).
    return (
      <div
        role="alert"
        data-slot="alert"
        data-testid="work-submission-recovery"
        data-tone={tone}
        className={shellClass}
      >
        <div className="flex items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 grid size-5 shrink-0 place-items-center rounded-md",
              mayRepeat ? "bg-warning/20 text-warning-ink" : "bg-destructive/15 text-destructive"
            )}
          >
            <ToneIcon className="size-3.5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <p
              className={cn(
                "text-sm font-medium leading-snug",
                mayRepeat ? "text-warning-ink" : "text-destructive"
              )}
            >
              {t("recoveryRequired.title")}
            </p>
            <p className="text-xs leading-relaxed text-foreground/80">{reasonText}</p>
            {resumable ? (
              <div className="pt-0.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={resuming}
                  className="pointer-coarse:min-h-11"
                  onClick={() => (mayRepeat ? setLocalConfirming(true) : void runResume())}
                >
                  {resuming ? t("recoveryRequired.resuming") : t("recoveryRequired.resume")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  if (state === "blocked") {
    return (
      <div
        role="status"
        data-slot="alert"
        data-testid="work-submission-blocked"
        data-tone="info"
        className={cn(
          "flex items-center gap-2 text-xs text-foreground",
          fused
            ? "min-h-9 bg-info/[0.07] px-3 py-1.5"
            : "rounded-lg border border-info/30 bg-info/[0.07] px-3 py-2"
        )}
      >
        <CloudOffIcon className="size-3.5 shrink-0 text-info-ink" aria-hidden />
        <span className="font-medium">{t("blocked.title")}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={t("blocked.body")}>
          · {t("blocked.body")}
        </span>
      </div>
    )
  }

  // Accepted before this start and held with the other boot replays: the
  // queue is not stuck, it waits for automatic tasks to resume.
  if (submission && bootGate && !bootGate.allowed && heldAsLeftOver(submission.createdAt)) {
    return <BootReplayPausedNotice entries={["work-submission-outbox"]} />
  }

  return (
    <div
      role="status"
      data-slot="alert"
      data-testid="work-submission-queued"
      data-tone="info"
      className={cn(
        "flex items-center gap-2 text-xs text-foreground",
        fused
          ? "min-h-9 bg-muted/50 px-3 py-1.5"
          : "rounded-lg border border-border bg-muted/50 px-3 py-2"
      )}
    >
      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="font-medium">{t("queued.title")}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={t("queued.body")}>
        · {t("queued.body")}
      </span>
    </div>
  )
}
