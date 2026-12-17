"use client"

// Predictions are presented by the composer that owns their draft and send path.
import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircleIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CornerDownLeftIcon,
  EyeOffIcon,
  InfoIcon,
  RotateCcwIcon,
  Settings2Icon,
  SparklesIcon,
  XIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { useUIStore, type FollowUpPresentation } from "@/stores/ui/ui-store"
import type { FollowUpSuggestionStatus } from "@/hooks/chat/use-follow-up-suggestions"

export interface FollowUpSuggestionsProps {
  suggestions: readonly string[]
  onAccept: (text: string) => void
  onDismiss: () => void
  directSend?: boolean
  status?: FollowUpSuggestionStatus
  onRetry?: () => void
  onConfigure?: () => void
  /** Compact / touch layout: renders the mobile M1 (1+N foldable single-line) form. */
  compact?: boolean
  /** Override the stored `followUpPresentation` preference (used by tests & stories). */
  presentation?: FollowUpPresentation
  /** Keyboard-highlighted suggestion index (synced with `Alt+]` / `Alt+[` & `Tab`). */
  selectedIndex?: number
  onSelectIndex?: (index: number) => void
  /**
   * When true, predictions were deferred (e.g. while `recoveryRequired` owns
   * the turn) so no LLM call is billed unless the user explicitly asks for them.
   */
  deferred?: boolean
  onRequestLoad?: () => void
}

const NOTICE_ACTION =
  "size-7 rounded-(--composer-notice-radius,0.5rem) pointer-coarse:min-h-11 pointer-coarse:min-w-11"

export function FollowUpSuggestions({
  suggestions,
  onAccept,
  onDismiss,
  directSend = false,
  status,
  onRetry,
  onConfigure,
  compact = false,
  presentation,
  selectedIndex = 0,
  onSelectIndex,
  deferred = false,
  onRequestLoad,
}: FollowUpSuggestionsProps) {
  const t = useTranslations("chat.composer.followUps")
  const setupHintHidden = useUIStore((s) => s.predictionSetupHintHidden)
  const hideSetupHint = useUIStore((s) => s.hidePredictionSetupHint)
  const storedPresentation = useUIStore((s) => s.followUpPresentation)
  const mode: FollowUpPresentation = presentation ?? storedPresentation
  const [mobileExpanded, setMobileExpanded] = useState(false)

  if (deferred && suggestions.length === 0) {
    if (!onRequestLoad) return null
    return (
      <div
        className="px-[var(--composer-notice-inset,0.5rem)] pb-1"
        data-testid="follow-up-suggestions-deferred"
      >
        <button
          type="button"
          onClick={onRequestLoad}
          className="inline-flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-0.5 -ml-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground pointer-coarse:min-h-11"
        >
          <SparklesIcon className="size-3 shrink-0" aria-hidden />
          <span>{t("generateOnDemand")}</span>
        </button>
      </div>
    )
  }

  if (suggestions.length === 0) {
    if (status !== "unavailable" && status !== "error") return null
    if (status === "unavailable" && setupHintHidden) return null
    const actions = [
      {
        key: "configure",
        label: t("configure"),
        Icon: Settings2Icon,
        onClick: status === "unavailable" ? onConfigure : undefined,
      },
      { key: "retry", label: t("retry"), Icon: RotateCcwIcon, onClick: onRetry },
      {
        key: "dontShowAgain",
        label: t("dontShowAgain"),
        Icon: EyeOffIcon,
        onClick: status === "unavailable" ? hideSetupHint : undefined,
      },
    ].filter((action) => action.onClick)
    return (
      <div
        className="px-[var(--composer-notice-inset,0.5rem)] pt-1 pb-2"
        data-slot="composer-prediction-notice"
      >
        <div
          role="status"
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 text-xs text-muted-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            {status === "error" ? (
              <AlertCircleIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
            ) : (
              <InfoIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
            )}
            <span className="min-w-0 truncate leading-5" title={t(status)}>
              {t(status)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {actions.map(({ key, label, Icon, onClick }) => (
              <Tooltip key={key}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={onClick}
                    aria-label={label}
                    className={NOTICE_ACTION}
                  >
                    <Icon className="size-3.5" aria-hidden />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>
    )
  }

  const activeIdx = Math.max(0, Math.min(selectedIndex, suggestions.length - 1))
  const ActionIcon = directSend ? ArrowUpIcon : CornerDownLeftIcon
  const hintKey = directSend ? "sendHint" : "acceptHint"
  const itemAria = (text: string) => t(directSend ? "send" : "accept", { text })

  // Ghost presentation: active suggestion paints inside ComposerBox via
  // `followUpGhost`; above the box sits only a single-line candidate switcher.
  if (mode === "ghost") {
    const activeText = suggestions[activeIdx]!
    return (
      <div
        className="flex items-center justify-between gap-2 px-[var(--composer-notice-inset,0.5rem)] pb-1.5 text-xs text-muted-foreground"
        data-testid="follow-up-suggestions"
        data-presentation="ghost"
        aria-label={t("label")}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <SparklesIcon className="size-3 shrink-0" aria-hidden />
          <span className="shrink-0">{t("ghostLabel")}</span>
          {suggestions.length > 1 ? (
            <div className="flex items-center gap-1" role="group" aria-label={t("label")}>
              {suggestions.map((text, i) => (
                <button
                  key={`${i}-${text}`}
                  type="button"
                  title={text}
                  aria-label={t("selectCandidate", { index: i + 1 })}
                  aria-pressed={i === activeIdx}
                  onClick={() => onSelectIndex?.(i)}
                  className={cn(
                    "grid size-5 place-items-center rounded-md border font-mono text-[10px] transition-colors pointer-coarse:min-h-11 pointer-coarse:min-w-11",
                    i === activeIdx
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-muted-foreground hover:border-border/80 hover:text-foreground"
                  )}
                >
                  {i + 1}
                </button>
              ))}
            </div>
          ) : null}
          {!compact && suggestions.length > 1 ? (
            <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">
              {t("ghostCycleHint")}
            </span>
          ) : null}
          <span className="sr-only">{t(hintKey)}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={directSend ? "default" : "ghost"}
            size="xs"
            onClick={() => onAccept(activeText)}
            aria-label={itemAria(activeText)}
            className="h-6 px-2 text-xs pointer-coarse:min-h-11"
          >
            <ActionIcon className="size-3" aria-hidden />
            <span>{t(directSend ? "sendAction" : "fillAction")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onDismiss}
            aria-label={t("dismiss")}
            className={cn("text-muted-foreground hover:text-foreground", NOTICE_ACTION)}
          >
            <XIcon className="size-3" aria-hidden />
          </Button>
        </div>
      </div>
    )
  }

  // Mobile / compact M1: single foldable 1+N row (~44px touch target) so
  // multi-sentence suggestions never bloat narrow viewports.
  if (compact) {
    const primary = suggestions[0]!
    const rest = suggestions.slice(1)
    return (
      <div
        className="flex flex-col gap-1 px-0.5 pb-1.5"
        data-testid="follow-up-suggestions"
        data-presentation="mobile-m1"
        aria-label={t("label")}
      >
        <span className="sr-only">{t(hintKey)}</span>
        <div className="flex min-h-11 items-center gap-1 rounded-xl bg-muted/70 pl-2.5 pr-1">
          <button
            type="button"
            onClick={() => onAccept(primary)}
            aria-label={itemAria(primary)}
            title={primary}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left text-xs text-foreground"
          >
            <ActionIcon
              className={cn(
                "size-3.5 shrink-0",
                directSend ? "text-info-ink" : "text-muted-foreground"
              )}
              aria-hidden
            />
            <span className="min-w-0 flex-1 truncate">{primary}</span>
          </button>
          {rest.length > 0 ? (
            <button
              type="button"
              onClick={() => setMobileExpanded((v) => !v)}
              aria-expanded={mobileExpanded}
              aria-label={
                mobileExpanded ? t("collapseMore") : t("expandMore", { count: rest.length })
              }
              className="inline-flex min-h-11 shrink-0 items-center gap-0.5 rounded-pill border border-border bg-card px-2.5 text-[11px] font-medium text-foreground"
            >
              <span>
                {mobileExpanded ? t("collapseMore") : t("moreCount", { count: rest.length })}
              </span>
              {mobileExpanded ? (
                <ChevronUpIcon className="size-3" aria-hidden />
              ) : (
                <ChevronDownIcon className="size-3" aria-hidden />
              )}
            </button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onDismiss}
            aria-label={t("dismiss")}
            className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3.5" aria-hidden />
          </Button>
        </div>
        {mobileExpanded && rest.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            {rest.map((text, idx) => (
              <button
                key={`${idx}-${text}`}
                type="button"
                onClick={() => onAccept(text)}
                aria-label={itemAria(text)}
                title={text}
                className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-xs text-muted-foreground active:bg-muted active:text-foreground"
              >
                <ActionIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{text}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  // Desktop `cards`: compact horizontal cards with 2-line clamp.
  if (mode === "cards") {
    return (
      <div
        className="pb-1.5 pl-[calc(var(--composer-notice-inset,0.5rem)-0.25rem)] pr-[calc(var(--composer-notice-inset,0.5rem)-0.25rem)]"
        data-testid="follow-up-suggestions"
        data-presentation="cards"
        aria-label={t("label")}
      >
        <span className="sr-only">{t(hintKey)}</span>
        <div className="flex items-start gap-1.5">
          <div className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-1.5">
            {suggestions.map((text, i) => {
              const selected = i === activeIdx
              return (
                <button
                  key={`${i}-${text}`}
                  type="button"
                  onClick={() => onAccept(text)}
                  onMouseEnter={() => onSelectIndex?.(i)}
                  aria-label={itemAria(text)}
                  title={text}
                  className={cn(
                    "group flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border bg-card px-2.5 py-2 text-left transition-colors",
                    selected
                      ? "border-primary/35 shadow-xs"
                      : "border-border hover:border-primary/30"
                  )}
                >
                  <span className="line-clamp-2 text-xs leading-snug text-foreground">{text}</span>
                  <span className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>
                      {selected ? (
                        // i18n-exempt: keyboard key cap, locale-invariant
                        <Kbd className="h-4 text-2xs">Tab</Kbd>
                      ) : (
                        <span className="font-mono text-2xs">#{i + 1}</span>
                      )}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 transition-opacity",
                        selected ? "opacity-100" : "opacity-60 group-hover:opacity-100"
                      )}
                    >
                      <ActionIcon
                        className={cn("size-3", directSend && "text-info-ink")}
                        aria-hidden
                      />
                      <span>{t(directSend ? "sendAction" : "fillAction")}</span>
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onDismiss}
            aria-label={t("dismiss")}
            className="mt-0.5 size-6 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3" aria-hidden />
          </Button>
        </div>
      </div>
    )
  }

  // Default desktop F1: headerless quiet vertical rows aligned to
  // `--composer-notice-inset`, with inline `×` beside row 1. Under custom
  // wallpapers (`data-bg-enabled="true"`) a subtle translucent surface protects
  // WCAG AA legibility.
  return (
    <div
      className={cn(
        "flex flex-col gap-0.5 pb-1.5 pl-[calc(var(--composer-notice-inset,0.5rem)-0.5rem)] pr-[calc(var(--composer-notice-inset,0.5rem)-0.5rem)]",
        "[[data-bg-enabled='true']_&]:mb-1.5 [[data-bg-enabled='true']_&]:rounded-lg [[data-bg-enabled='true']_&]:bg-background/70 [[data-bg-enabled='true']_&]:px-1 [[data-bg-enabled='true']_&]:py-1 [[data-bg-enabled='true']_&]:backdrop-blur-sm"
      )}
      data-testid="follow-up-suggestions"
      data-presentation="list"
      aria-label={t("label")}
    >
      <span className="sr-only">{t(hintKey)}</span>
      {suggestions.map((text, i) => {
        const selected = i === activeIdx
        return (
          <div key={`${i}-${text}`} className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onAccept(text)}
              onMouseEnter={() => onSelectIndex?.(i)}
              aria-label={itemAria(text)}
              title={text}
              className={cn(
                "group flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                selected
                  ? "bg-muted/70 text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <ActionIcon
                className={cn(
                  "size-3.5 shrink-0 transition-colors",
                  directSend
                    ? "text-info-ink"
                    : selected
                      ? "text-foreground"
                      : "text-muted-foreground group-hover:text-foreground"
                )}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate">{text}</span>
              <span
                className={cn(
                  "flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground transition-opacity",
                  selected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                )}
              >
                {/* i18n-exempt: keyboard key cap, locale-invariant */}
                {selected ? <Kbd className="h-4 text-2xs">Tab</Kbd> : null}
                {directSend ? (
                  <span className="rounded bg-primary px-1.5 py-px text-[10px] font-medium text-primary-foreground">
                    {t("sendAction")}
                  </span>
                ) : (
                  <span>{t("fillAction")}</span>
                )}
              </span>
            </button>
            {i === 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={onDismiss}
                aria-label={t("dismiss")}
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              >
                <XIcon className="size-3" aria-hidden />
              </Button>
            ) : (
              <span aria-hidden className="size-6 shrink-0" />
            )}
          </div>
        )
      })}
    </div>
  )
}
