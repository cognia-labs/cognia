"use client"

/**
 * The review card a generated result lands in before the user puts it anywhere.
 * The text scrolls inside it; what can be done with it is always in view.
 */

import { useTranslations } from "next-intl"
import { CheckIcon, Loader2Icon, RotateCcwIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { ExternalSelectionCandidate } from "@/lib/tauri/selection-toolbar"
import { cn } from "@/lib/utils"
import { SelectionCard } from "./selection-card"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"

export type SelectionReplaceUnavailable =
  "ocr" | "clipboard" | "notEditable" | "stale" | "rolloutDisabled"

export interface SelectionResultPanelProps {
  geometry: SelectionToolbarGeometryHandles
  candidate: Pick<ExternalSelectionCandidate, "text" | "sourceApp" | "origin" | "truncated">
  variants: readonly string[]
  variantIndex: number
  onVariantChange: (index: number) => void
  attribution: string
  canReplace: boolean
  replaceUnavailable?: SelectionReplaceUnavailable
  undoAvailable?: boolean
  /** Something to say about the result, or about what the user just did with it. */
  notice?: { tone: "status" | "error"; message: string }
  copied?: boolean
  /** The result is on its way into the app. */
  opening?: boolean
  onCopy: () => void
  onOpen: () => void
  onReplace: () => void
  onCancel: () => void
  onUndo: () => void
}

export function SelectionResultPanel({
  geometry,
  candidate,
  variants,
  variantIndex,
  onVariantChange,
  attribution,
  canReplace,
  replaceUnavailable,
  undoAvailable = false,
  notice,
  copied = false,
  opening = false,
  onCopy,
  onOpen,
  onReplace,
  onCancel,
  onUndo,
}: SelectionResultPanelProps) {
  const t = useTranslations("selectionToolbar.result")

  return (
    <SelectionCard geometry={geometry} label={t("title")} className="w-[520px]">
      <header className="flex shrink-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">{t("title")}</p>
          {/* Two facts, each its own node; the separator is only for the eye. */}
          <p className="truncate text-[11px] text-muted-foreground">
            <span>{t("attribution", { name: attribution })}</span>
            <span aria-hidden> · </span>
            <span>{t("source", { name: candidate.sourceApp })}</span>
          </p>
        </div>
        {candidate.origin === "accessibility" ? null : (
          <span className="rounded-pill bg-warning/10 px-2 py-1 text-[10px] leading-tight text-warning-ink">
            {t(`sourceWarning.${candidate.origin}`)}
          </span>
        )}
      </header>

      {variants.length > 1 ? (
        <div className="flex shrink-0 flex-wrap gap-1" role="group" aria-label={t("variants")}>
          {variants.map((_, index) => (
            <Button
              key={index}
              type="button"
              size="sm"
              variant={variantIndex === index ? "secondary" : "ghost"}
              onClick={() => onVariantChange(index)}
              aria-pressed={variantIndex === index}
            >
              {variantIndex === index ? <CheckIcon className="size-3" /> : null}
              {t("variant", { index: index + 1 })}
            </Button>
          ))}
        </div>
      ) : null}

      {/* `minmax(0, 1fr)`: the row gives way to the card's limit, and the texts scroll. */}
      <div className="grid min-h-0 grid-cols-2 grid-rows-[minmax(0,1fr)] gap-2">
        <ComparisonBlock label={t("original")} text={candidate.text} muted />
        <ComparisonBlock label={t("result")} text={variants[variantIndex] ?? ""} />
      </div>

      <div className="shrink-0 space-y-1 text-[11px] text-muted-foreground empty:hidden">
        {candidate.truncated ? <p>{t("truncated")}</p> : null}
        {!canReplace && replaceUnavailable ? (
          <p>{t(`replaceUnavailable.${replaceUnavailable}`)}</p>
        ) : null}
        {notice ? (
          <p
            role={notice.tone === "error" ? "alert" : "status"}
            className={cn(notice.tone === "error" && "text-destructive")}
          >
            {notice.message}
          </p>
        ) : null}
      </div>

      {/*
        Ordered by weight, left to right, so the button that edits the user's
        document is never the one under a returning pointer.
      */}
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {undoAvailable ? (
          <Button type="button" size="sm" variant="outline" onClick={onUndo} className="mr-auto">
            <RotateCcwIcon className="size-3.5" />
            {t("undo")}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t(opening ? "cancel" : "close")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={opening}
          onClick={onCopy}
          data-card-focus=""
        >
          {copied ? <CheckIcon className="size-3.5" /> : null}
          {t(copied ? "copied" : "copyResult")}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={opening} onClick={onOpen}>
          {opening ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
          {t("openInCognia")}
        </Button>
        {canReplace ? (
          <Button type="button" size="sm" disabled={opening} onClick={onReplace}>
            {t("replace")}
          </Button>
        ) : null}
      </footer>
    </SelectionCard>
  )
}

function ComparisonBlock({
  label,
  text,
  muted = false,
}: {
  label: string
  text: string
  muted?: boolean
}) {
  return (
    <Surface layer="raised" className="flex min-h-0 min-w-0 flex-col rounded-panel border p-2">
      <p className="mb-1 shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <div
        // Scrollable, so it has to be reachable without a pointer.
        tabIndex={0}
        role="region"
        aria-label={label}
        className={cn(
          "selection-scroll min-h-0 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed",
          "select-text outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          muted && "text-muted-foreground"
        )}
      >
        {text}
      </div>
    </Surface>
  )
}
