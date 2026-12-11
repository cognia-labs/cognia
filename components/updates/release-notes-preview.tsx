"use client"

/**
 * Structured release notes preview shared by About (`update-card.tsx`) and
 * Update Center (`update-row.tsx`) (A03, A07).
 *
 * Replaces raw unstructured walls of text and cramped 96px scroll boxes with:
 *   - UTC locale-formatted publication date
 *   - Localized section selection when bilingual notes are shipped
 *   - Expandable disclosure for long notes
 *   - Explicit empty-notes notice instead of silent omission
 *   - Native external deep link to the full version changelog
 */

import { useState, type MouseEvent } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ChevronDownIcon, ChevronUpIcon, ExternalLinkIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { releaseChangelogUrl } from "@/lib/constants/external-urls"
import { formatReleaseDate, selectLocalizedReleaseText } from "@/lib/constants/release-notes"
import { openExternal } from "@/lib/tauri/opener"

export interface ReleaseNotesPreviewProps {
  version: string
  notes?: string | null
  releasedAt?: string | null
  detailsUrl?: string
  testIdPrefix?: string
}

const PREVIEW_CHAR_LIMIT = 220
const PREVIEW_LINE_LIMIT = 4

export function ReleaseNotesPreview({
  version,
  notes,
  releasedAt,
  detailsUrl,
  testIdPrefix = "release-notes",
}: ReleaseNotesPreviewProps) {
  const t = useTranslations("updates.releaseNotes")
  const locale = useLocale()
  const [expanded, setExpanded] = useState(false)

  const localized = selectLocalizedReleaseText(notes, locale)
  const formattedDate = formatReleaseDate(releasedAt, locale)
  const targetUrl = detailsUrl || releaseChangelogUrl(version, locale)

  const lines = localized ? localized.split(/\r?\n/) : []
  const isLong =
    Boolean(localized) &&
    ((localized?.length ?? 0) > PREVIEW_CHAR_LIMIT || lines.length > PREVIEW_LINE_LIMIT)

  const previewText =
    !localized || expanded || !isLong
      ? localized
      : lines.length > PREVIEW_LINE_LIMIT
        ? `${lines.slice(0, PREVIEW_LINE_LIMIT).join("\n").trimEnd()}…`
        : `${localized.slice(0, PREVIEW_CHAR_LIMIT).trimEnd()}…`

  const handleOpenDetails = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    void openExternal(targetUrl).catch((error: unknown) => {
      toast.error(
        t("openFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    })
  }

  return (
    <div className="space-y-1.5 text-xs" data-testid={`${testIdPrefix}-preview`}>
      {formattedDate && (
        <p className="text-[11px] text-muted-foreground" data-testid={`${testIdPrefix}-date`}>
          {t("publishedOn", { date: formattedDate })}
        </p>
      )}

      {previewText ? (
        <p
          className="whitespace-pre-wrap break-words text-muted-foreground"
          data-testid={`${testIdPrefix}-body`}
        >
          {previewText}
        </p>
      ) : (
        <p className="italic text-muted-foreground/80" data-testid={`${testIdPrefix}-empty`}>
          {t("empty")}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3 pt-0.5">
        {isLong && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid={`${testIdPrefix}-toggle`}
          >
            {expanded ? (
              <>
                <ChevronUpIcon className="me-1 size-3.5" />
                {t("collapse")}
              </>
            ) : (
              <>
                <ChevronDownIcon className="me-1 size-3.5" />
                {t("expand")}
              </>
            )}
          </Button>
        )}

        <a
          href={targetUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleOpenDetails}
          className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline"
          data-testid={`${testIdPrefix}-details-link`}
        >
          {t("viewDetails")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </a>
      </div>
    </div>
  )
}
