"use client"

import { useTranslations } from "next-intl"
import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Copy,
  FileWarning,
  FolderOpen,
  MinusCircle,
  RefreshCw,
  ShieldOff,
  XCircle,
} from "lucide-react"

import {
  RECOVERY_ORDER,
  recoverySuspect,
  type RecoveryStateV1,
  type RecoverySubsystem,
} from "@cognia/logging"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { GuideWindowBar } from "@/components/guide/guide-window-bar"
import { openCrashReportDir } from "@/lib/native/crash-reports"
import { openNativeLogDirectory } from "@/lib/native/native-logging"
import { KEEP_OFF_EFFECT } from "@/lib/recovery/keep-off"
import { formatRecoverySummary, parseRecoveryReasonCode } from "@/lib/recovery/probes"
import type { RecoveryRetryAction } from "@/lib/tauri/recovery"

/**
 * The diagnostics shell (ADR-0102 §4, ADR-0260 §4).
 *
 * Deliberately self-contained: it renders solely from `RecoveryStateV1` and the
 * startup policy, and it embeds no other page. The gate renders it for every
 * route while the app is held, so navigation links cannot leave it; it offers
 * local diagnostic folders, a PII-free summary copy action, startup policy
 * choices, and per-subsystem health checks. No plugin surface, no connector,
 * no workflow.
 *
 * Responsive layout:
 * - Standard & wide desktop (`lg+`, height ≥ 660px): full-viewport two-column
 *   split (`GuideWindowBar` + tinted left recovery rail with pinned bottom
 *   tools + right independently scrollable workspace).
 * - Short landscape desktop (`lg+`, height < 660px): preserves the two-column
 *   split while scrolling naturally as one page so neither pane gets squeezed.
 * - Tablet & mobile (`< lg`, down to 320px): natural single-column flow
 *   (header & recovery CTA → notices & health pipeline → local tools) via CSS
 *   Grid placement so every interactive control renders once in the DOM.
 */

const STATUS_ICON = {
  passed: CheckCircle2,
  failed: XCircle,
  skipped: MinusCircle,
  pending: CircleDashed,
} as const

const STATUS_TONE = {
  passed: "text-emerald-600 dark:text-emerald-400",
  failed: "text-destructive",
  skipped: "text-muted-foreground",
  pending: "text-muted-foreground",
} as const

/**
 * Surface classes that hold clear visual separation even on flat dark themes
 * where `--card` matches `--background` (e.g. legacy mirrored VS Code palettes)
 * and dark mode drops `--card-shadow`.
 */
const PANEL_SURFACE =
  "rounded-stage border border-foreground/10 bg-card text-card-foreground shadow-(--card-shadow) dark:bg-[color-mix(in_oklab,var(--foreground)_4%,var(--card))]"

const SUBTLE_BORDER = "border-foreground/10"
const RAIL_BG = "bg-foreground/[0.025]"

export interface SafeModeShellProps {
  state: RecoveryStateV1 | null
  probing: boolean
  onRetry: (subsystem: RecoverySubsystem, action?: RecoveryRetryAction) => void
  /**
   * The secure-storage unlock notice, owned by the recovery gate. Shown above
   * the checkpoints so a locked keychain always has a Retry in diagnostics
   * mode, whichever subsystem put the app here.
   */
  secretStoreNotice?: ReactNode
  /** How the next start loads (ADR-0260 §4), owned by the recovery gate. */
  startupCard?: ReactNode
  /**
   * The gate waits for the person to choose how to start. The startup card
   * offers that choice, so no checkpoint offers a pending continuation.
   */
  awaitingChoice?: boolean
}

export function SafeModeShell({
  state,
  probing,
  onRetry,
  secretStoreNotice,
  startupCard,
  awaitingChoice = false,
}: SafeModeShellProps) {
  const t = useTranslations("safeMode")
  const [openFailed, setOpenFailed] = useState(false)
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle")
  const [expandedSubsystem, setExpandedSubsystem] = useState<RecoverySubsystem | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const openFolder = async (open: () => Promise<boolean>) => {
    setOpenFailed(!(await open()))
  }

  const copySummary = async () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setCopyStatus("failed")
        return
      }
      await navigator.clipboard.writeText(formatRecoverySummary(state))
      setCopyStatus("copied")
      copyTimerRef.current = setTimeout(() => setCopyStatus("idle"), 2000)
    } catch {
      setCopyStatus("failed")
    }
  }

  const suspect = state ? recoverySuspect(state) : undefined
  const parsedSuspectReason = parseRecoveryReasonCode(suspect?.reasonCode)
  const checkpoints = state?.checkpoints?.length ? state.checkpoints : null
  const failedCheckpoint = checkpoints?.find((checkpoint) => checkpoint.status === "failed")
  const activeProbingSubsystem = probing
    ? checkpoints?.find(
        (checkpoint) =>
          checkpoint.status === "pending" &&
          !(state?.disabledSubsystems.includes(checkpoint.subsystem) ?? false)
      )?.subsystem
    : undefined
  const passedCount =
    checkpoints?.filter((checkpoint) => checkpoint.status === "passed").length ?? 0
  const totalCount = checkpoints?.length ?? 0
  const allCleared =
    Boolean(checkpoints) &&
    !probing &&
    !awaitingChoice &&
    !failedCheckpoint &&
    checkpoints!.every(
      (checkpoint) =>
        checkpoint.status === "passed" ||
        (state?.disabledSubsystems.includes(checkpoint.subsystem) ?? false)
    )

  // Cold boot resets checkpoints to pending while preserving the suspect.
  // Retry still re-runs the ordered sequence; pending never offers keep-off.
  const pendingRetry = awaitingChoice
    ? undefined
    : (checkpoints?.find(
        (checkpoint) =>
          checkpoint.status === "pending" && checkpoint.subsystem === suspect?.subsystem
      )?.subsystem ??
      (checkpoints?.some(
        (checkpoint) =>
          checkpoint.status === "failed" || state?.disabledSubsystems.includes(checkpoint.subsystem)
      )
        ? undefined
        : RECOVERY_ORDER.find((subsystem) =>
            checkpoints?.some(
              (checkpoint) => checkpoint.subsystem === subsystem && checkpoint.status === "pending"
            )
          )))

  const unhealthyCount = state?.unhealthyStarts?.length ?? 0
  const statusTone: "danger" | "warn" | "ok" = allCleared
    ? "ok"
    : failedCheckpoint || suspect?.subsystem
      ? "danger"
      : "warn"

  const statusPillLabel = probing
    ? t("statusPill.probing")
    : allCleared
      ? t("statusPill.ready")
      : awaitingChoice
        ? t("statusPill.awaitingChoice")
        : unhealthyCount > 0
          ? t("statusPill.unhealthy", { count: unhealthyCount })
          : t("statusPill.safeMode")

  const railAmbientWash =
    statusTone === "ok"
      ? "radial-gradient(280px 180px at 0% 0%, color-mix(in oklab, var(--success) 10%, transparent), transparent 72%)"
      : statusTone === "danger"
        ? "radial-gradient(280px 180px at 0% 0%, color-mix(in oklab, var(--warning) 10%, transparent), transparent 72%), radial-gradient(240px 160px at 100% 0%, color-mix(in oklab, var(--destructive) 8%, transparent), transparent 70%)"
        : "radial-gradient(280px 180px at 0% 0%, color-mix(in oklab, var(--warning) 11%, transparent), transparent 72%)"

  const countBlockedBy = (subsystem: RecoverySubsystem): number => {
    if (!checkpoints) return 0
    return checkpoints.filter((candidate) => {
      const parsed = parseRecoveryReasonCode(candidate.reasonCode)
      return parsed?.kind === "blocked" && parsed.blockedBy === subsystem
    }).length
  }

  const suspectIsDestructive = Boolean(suspect?.subsystem)

  return (
    <div
      data-testid="safe-mode-shell"
      className="flex min-h-dvh w-full min-w-0 flex-col bg-background text-foreground safe-area-pt [@media(min-width:1024px)_and_(min-height:660px)]:h-dvh [@media(min-width:1024px)_and_(min-height:660px)]:overflow-hidden"
    >
      <div
        className={cn(
          "sticky top-0 z-40 shrink-0 border-b bg-background/95 backdrop-blur-sm",
          SUBTLE_BORDER
        )}
      >
        <GuideWindowBar wordmark={t("windowLabel")} testIdPrefix="safe-mode" />
      </div>

      {/*
        CSS Grid on lg+ splits into a full-height left recovery rail (header +
        startup card in row 1, local tools pinned to row 2) and a right
        diagnostic workspace spanning both rows. Below lg it stacks naturally in
        DOM order: header & startup → notices & checkpoints → local tools.
      */}
      <div className="flex min-h-0 flex-1 flex-col lg:grid lg:grid-cols-[23.5rem_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)_auto] xl:grid-cols-[26rem_minmax(0,1fr)] 2xl:grid-cols-[29rem_minmax(0,1fr)]">
        <aside
          aria-label={t("railRegion")}
          className={cn(
            "min-w-0 border-b lg:col-start-1 lg:row-start-1 lg:min-h-0 lg:border-r lg:border-b-0 [@media(min-width:1024px)_and_(min-height:660px)]:overflow-y-auto",
            SUBTLE_BORDER,
            RAIL_BG
          )}
          style={{ backgroundImage: railAmbientWash }}
        >
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-3.5 py-5 sm:px-6 sm:py-6 lg:max-w-none lg:px-6 lg:py-6 xl:gap-5 xl:px-7 xl:py-7">
            <header className="space-y-2.5">
              <div
                className={cn(
                  "inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                  statusTone === "ok" && "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
                  statusTone === "danger" && "bg-destructive/12 text-destructive",
                  statusTone === "warn" && "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                )}
              >
                {statusTone === "ok" ? (
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                ) : probing ? (
                  <RefreshCw className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
                ) : (
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                )}
                <span>{statusPillLabel}</span>
              </div>

              <div className="space-y-1">
                <h1 className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">
                  {t("title")}
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">{t("description")}</p>
              </div>
            </header>

            {startupCard}
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col lg:col-start-2 lg:row-span-2 lg:row-start-1 [@media(min-width:1024px)_and_(min-height:660px)]:overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-3.5 py-5 sm:px-6 sm:py-6 lg:max-w-3xl lg:justify-center-safe lg:px-8 lg:py-7 xl:max-w-[54rem] xl:px-12 xl:py-9">
            {secretStoreNotice}

            {suspect ? (
              <section
                aria-labelledby="safe-mode-suspect-title"
                className={cn(
                  "rounded-stage border px-4 py-3.5 text-card-foreground shadow-(--card-shadow) sm:px-5",
                  suspectIsDestructive
                    ? "border-destructive/25 bg-destructive/[0.07] dark:bg-destructive/[0.11]"
                    : "border-amber-500/25 bg-amber-500/[0.07] dark:bg-amber-500/[0.11]"
                )}
              >
                <div className="flex items-start gap-3">
                  <div
                    className={cn(
                      "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border",
                      suspectIsDestructive
                        ? "border-destructive/25 bg-destructive/10 text-destructive"
                        : "border-amber-500/25 bg-amber-500/12 text-amber-600 dark:text-amber-400"
                    )}
                  >
                    <AlertTriangle className="size-4" aria-hidden />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h2 id="safe-mode-suspect-title" className="text-sm font-semibold">
                        {t("suspect.title")}
                      </h2>
                      {parsedSuspectReason?.kind === "known" ? (
                        <span
                          className={cn(
                            "text-xs font-medium",
                            suspectIsDestructive
                              ? "text-destructive"
                              : "text-amber-700 dark:text-amber-300"
                          )}
                        >
                          {t(`reasons.${parsedSuspectReason.key}.title`)}
                        </span>
                      ) : null}
                      {suspect.reasonCode ? (
                        <Badge
                          variant="outline"
                          className="max-w-full border-foreground/15 font-mono text-[11px] break-all whitespace-normal"
                        >
                          {suspect.reasonCode}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-sm text-foreground/90">
                      {suspect.subsystem
                        ? t("suspect.subsystem", { subsystem: t(`subsystem.${suspect.subsystem}`) })
                        : t("suspect.unknownSubsystem")}
                    </p>
                    {parsedSuspectReason?.kind === "known" ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t(`reasons.${parsedSuspectReason.key}.hint`)}
                      </p>
                    ) : null}
                  </div>
                </div>
              </section>
            ) : null}

            <Surface
              as="section"
              aria-labelledby="safe-mode-checkpoints-title"
              className={cn("overflow-hidden", PANEL_SURFACE)}
            >
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b px-4 py-3.5 sm:px-5",
                  SUBTLE_BORDER
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h2
                    id="safe-mode-checkpoints-title"
                    className="flex items-center gap-2 text-sm font-semibold"
                  >
                    {t("checkpoints.title")}
                    {probing ? (
                      <Spinner
                        className="size-3.5 text-muted-foreground"
                        label={t("checkpoints.running")}
                      />
                    ) : null}
                  </h2>
                  {checkpoints ? (
                    <Badge
                      variant="secondary"
                      className={cn(
                        "text-[11px] tabular-nums",
                        failedCheckpoint && "bg-destructive/12 text-destructive",
                        allCleared && "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      )}
                    >
                      {t("checkpoints.passedCount", { passed: passedCount, total: totalCount })}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">{t("checkpoints.description")}</p>
              </div>

              {checkpoints ? (
                <>
                  <div
                    className="grid gap-1.5 px-4 pt-3 pb-1.5 sm:px-5"
                    style={{ gridTemplateColumns: `repeat(${checkpoints.length}, minmax(0, 1fr))` }}
                    aria-hidden="true"
                  >
                    {checkpoints.map((checkpoint) => {
                      const disabled =
                        state?.disabledSubsystems.includes(checkpoint.subsystem) ?? false
                      const isActive = activeProbingSubsystem === checkpoint.subsystem
                      return (
                        <div
                          key={checkpoint.subsystem}
                          className={cn(
                            "h-1 rounded-full transition-colors",
                            disabled
                              ? "bg-amber-500/80"
                              : checkpoint.status === "passed"
                                ? "bg-emerald-500"
                                : checkpoint.status === "failed"
                                  ? "bg-destructive"
                                  : isActive
                                    ? "bg-amber-500/70 motion-safe:animate-pulse"
                                    : "bg-foreground/12"
                          )}
                        />
                      )
                    })}
                  </div>

                  <ul
                    className="divide-y divide-foreground/[0.07] py-1"
                    data-testid="safe-mode-checkpoints"
                  >
                    {checkpoints.map((checkpoint, index) => {
                      const disabled =
                        state?.disabledSubsystems.includes(checkpoint.subsystem) ?? false
                      const isActive = activeProbingSubsystem === checkpoint.subsystem
                      const Icon = disabled
                        ? ShieldOff
                        : isActive
                          ? RefreshCw
                          : STATUS_ICON[checkpoint.status]
                      const iconTone = disabled
                        ? "text-amber-600 dark:text-amber-400"
                        : isActive
                          ? "text-amber-600 dark:text-amber-400 motion-safe:animate-spin"
                          : STATUS_TONE[checkpoint.status]
                      // Only some subsystems stay off when kept off; the rest only
                      // skip their check (lib/recovery/keep-off.ts).
                      const keepOff = KEEP_OFF_EFFECT[checkpoint.subsystem]
                      const parsedReason = parseRecoveryReasonCode(checkpoint.reasonCode)
                      const blockedDownstream =
                        checkpoint.status === "failed" ? countBlockedBy(checkpoint.subsystem) : 0
                      const isExpanded =
                        checkpoint.status === "failed" && expandedSubsystem === checkpoint.subsystem
                      const showActions =
                        checkpoint.status === "failed" ||
                        disabled ||
                        checkpoint.subsystem === pendingRetry

                      const statusLabel = disabled
                        ? null
                        : isActive
                          ? t("checkpoints.checking")
                          : parsedReason?.kind === "blocked" && checkpoint.status === "skipped"
                            ? t("reasons.blockedBy", {
                                subsystem: t(`subsystem.${parsedReason.blockedBy}`),
                              })
                            : parsedReason?.kind === "known" && checkpoint.status === "failed"
                              ? t(`reasons.${parsedReason.key}.title`)
                              : t(`status.${checkpoint.status}`)

                      const showRawCodeBadge =
                        Boolean(checkpoint.reasonCode) && parsedReason?.kind !== "blocked"

                      // Avoid repeating the exact same root-cause paragraph already
                      // shown in the suspect banner right above.
                      const suspectDuplicatesHint =
                        Boolean(suspect) &&
                        suspect?.subsystem === checkpoint.subsystem &&
                        suspect?.reasonCode === checkpoint.reasonCode

                      const actionGuideKey =
                        keepOff === "held"
                          ? "checkpoints.actionGuideHeld"
                          : keepOff === "checkSkipped"
                            ? "checkpoints.actionGuideSkipCheck"
                            : "checkpoints.actionGuideDatabase"

                      const prev = index > 0 ? checkpoints[index - 1] : null
                      const hasNext = index < checkpoints.length - 1
                      const topConnectorPassed = prev?.status === "passed"
                      const bottomConnectorPassed = checkpoint.status === "passed"

                      return (
                        <li
                          key={checkpoint.subsystem}
                          className={cn(
                            "relative px-4 py-3 transition-colors sm:px-5",
                            checkpoint.status === "failed" && "bg-destructive/[0.07]",
                            checkpoint.status === "skipped" && !disabled && "opacity-75"
                          )}
                        >
                          {prev ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "pointer-events-none absolute top-0 left-7 h-3 w-px -translate-x-1/2 sm:left-8",
                                topConnectorPassed ? "bg-emerald-500/45" : "bg-foreground/12"
                              )}
                            />
                          ) : null}
                          {hasNext ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "pointer-events-none absolute top-9 bottom-0 left-7 w-px -translate-x-1/2 sm:left-8",
                                bottomConnectorPassed ? "bg-emerald-500/45" : "bg-foreground/12"
                              )}
                            />
                          ) : null}
                          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:gap-3">
                            <div className="flex min-w-0 flex-1 items-start gap-3">
                              {/* Connected dependency pipeline node (anchored at top=12px to align with li rail) */}
                              <div className="relative flex size-6 shrink-0 items-center justify-center">
                                <span
                                  className={cn(
                                    "relative z-10 flex size-6 items-center justify-center rounded-full border",
                                    disabled
                                      ? "border-amber-500/30 bg-amber-500/10"
                                      : checkpoint.status === "passed"
                                        ? "border-emerald-500/30 bg-emerald-500/10"
                                        : checkpoint.status === "failed"
                                          ? "border-destructive/30 bg-destructive/12"
                                          : isActive
                                            ? "border-amber-500/30 bg-amber-500/10"
                                            : "border-foreground/12 bg-foreground/[0.03]"
                                  )}
                                >
                                  <Icon className={cn("size-3.5 shrink-0", iconTone)} aria-hidden />
                                </span>
                              </div>

                              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
                                <span className="text-sm font-medium">
                                  {t(`subsystem.${checkpoint.subsystem}`)}
                                </span>
                                {statusLabel ? (
                                  <span
                                    className={cn(
                                      "text-xs",
                                      checkpoint.status === "failed"
                                        ? "font-medium text-destructive"
                                        : isActive
                                          ? "font-medium text-amber-700 dark:text-amber-300"
                                          : "text-muted-foreground"
                                    )}
                                  >
                                    {statusLabel}
                                  </span>
                                ) : null}
                                {showRawCodeBadge ? (
                                  <Badge
                                    variant="outline"
                                    className="max-w-full border-foreground/15 font-mono text-[10px] break-all whitespace-normal"
                                  >
                                    {checkpoint.reasonCode}
                                  </Badge>
                                ) : null}
                                {disabled ? (
                                  <Badge variant="secondary" className="text-[10px]">
                                    {keepOff === "held"
                                      ? t("status.disabled")
                                      : t("status.checkSkipped")}
                                  </Badge>
                                ) : null}
                              </div>
                            </div>

                            {showActions ? (
                              <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-9 sm:ms-auto sm:pl-0">
                                {checkpoint.status === "failed" ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-expanded={isExpanded}
                                    onClick={() =>
                                      setExpandedSubsystem(isExpanded ? null : checkpoint.subsystem)
                                    }
                                    className="h-8 px-2 text-xs text-muted-foreground sm:h-7"
                                  >
                                    {isExpanded ? (
                                      <ChevronDown className="size-3.5" aria-hidden />
                                    ) : (
                                      <ChevronRight className="size-3.5" aria-hidden />
                                    )}
                                    {isExpanded
                                      ? t("checkpoints.hideDetails")
                                      : t("checkpoints.details")}
                                  </Button>
                                ) : null}
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={probing}
                                  onClick={() => onRetry(checkpoint.subsystem, "retry")}
                                  className="h-8 border-foreground/15 px-2.5 text-xs sm:h-7"
                                >
                                  {t("actions.retry")}
                                </Button>
                                {disabled ||
                                checkpoint.status !== "failed" ||
                                keepOff === "unavailable" ? null : (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={probing}
                                    onClick={() => onRetry(checkpoint.subsystem, "keep-disabled")}
                                    className="h-8 px-2.5 text-xs text-muted-foreground sm:h-7"
                                  >
                                    {keepOff === "held"
                                      ? t("actions.keepDisabled")
                                      : t("actions.skipCheck")}
                                  </Button>
                                )}
                              </div>
                            ) : null}
                          </div>

                          {isExpanded ? (
                            <Surface
                              className={cn(
                                "mt-2.5 ml-9 space-y-1.5 rounded-lg border bg-background/75 px-3 py-2.5 text-xs text-muted-foreground",
                                SUBTLE_BORDER
                              )}
                            >
                              {parsedReason?.kind === "known" && !suspectDuplicatesHint ? (
                                <p className="leading-relaxed text-foreground/85">
                                  {t(`reasons.${parsedReason.key}.hint`)}
                                </p>
                              ) : null}
                              <p className="leading-relaxed">{t(actionGuideKey)}</p>
                              {blockedDownstream > 0 ? (
                                <p className="text-[11px] text-muted-foreground/85">
                                  {t("checkpoints.blockedDownstream", {
                                    count: blockedDownstream,
                                    subsystem: t(`subsystem.${checkpoint.subsystem}`),
                                  })}
                                </p>
                              ) : null}
                            </Surface>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                </>
              ) : (
                <div className="flex items-center gap-2.5 px-4 py-6 text-sm text-muted-foreground sm:px-5">
                  <CircleDashed className="size-4 shrink-0" aria-hidden />
                  <p>{t("checkpoints.empty")}</p>
                </div>
              )}
            </Surface>
          </div>
        </main>

        <footer
          className={cn(
            "relative z-10 min-w-0 border-t safe-area-pb lg:col-start-1 lg:row-start-2 lg:border-r lg:shadow-[0_-10px_18px_-12px_color-mix(in_oklab,var(--foreground)_16%,transparent)]",
            SUBTLE_BORDER,
            RAIL_BG
          )}
        >
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-2.5 px-3.5 py-3.5 sm:px-6 sm:py-4 lg:max-w-none lg:px-6 lg:py-3.5 xl:px-7">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-medium tracking-wide text-muted-foreground">
                  {t("available.toolsLabel")}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void copySummary()}
                  className="-me-1.5 h-7 px-2 text-xs text-muted-foreground"
                >
                  {copyStatus === "copied" ? (
                    <Check
                      className="size-3.5 text-emerald-600 dark:text-emerald-400"
                      aria-hidden
                    />
                  ) : (
                    <Copy className="size-3.5" aria-hidden />
                  )}
                  {copyStatus === "copied"
                    ? t("available.copiedSummary")
                    : t("available.copySummary")}
                </Button>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void openFolder(openNativeLogDirectory)}
                  className="h-8 border-foreground/15 px-2.5 text-xs"
                >
                  <FolderOpen className="size-3.5" aria-hidden />
                  {t("available.logsFolder")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void openFolder(openCrashReportDir)}
                  className="h-8 border-foreground/15 px-2.5 text-xs"
                >
                  <FileWarning className="size-3.5" aria-hidden />
                  {t("available.crashFolder")}
                </Button>
              </div>
            </div>

            <span className="sr-only" role="status" aria-live="polite">
              {copyStatus === "copied" ? t("available.copiedSummary") : ""}
            </span>

            {openFailed ? (
              <p role="alert" className="text-xs text-destructive">
                {t("available.openFailed")}
              </p>
            ) : null}
            {copyStatus === "failed" ? (
              <p role="alert" className="text-xs text-destructive">
                {t("available.copyFailed")}
              </p>
            ) : null}

            <div className="space-y-1">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("available.afterStart")}
              </p>
              {state ? (
                <p className="font-mono text-[11px] text-muted-foreground/80">
                  {t("buildFooter", { buildId: state.buildId })}
                </p>
              ) : null}
            </div>
          </div>
        </footer>
      </div>
    </div>
  )
}

/** The six groups, in recovery order — exported so tests can assert coverage. */
export const SAFE_MODE_SUBSYSTEMS: readonly RecoverySubsystem[] = RECOVERY_ORDER
