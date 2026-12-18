"use client"

// The pieces the overview gallery and the README share for one media item.
//
// A media reference is one of three things here:
//
//   - a file in the plugin package, read through the host's media reader
//     (`usePluginMedia`), which checks the bytes against an image / video /
//     audio allow list and hands back a `blob:` URL the desktop CSP accepts;
//   - an HTTPS URL, which is NOT fetched when the page opens. Opening a
//     plugin's page must not tell a third party (or its tracking pixel) that
//     you looked. The placeholder says where it points and offers to load it
//     once, through the host's proxy (no cookies, no referrer), or to open it
//     in the browser;
//   - something this host will not load, shown as an error tile of its own so
//     one bad entry never takes the gallery or the README down with it.

import { useTranslations } from "next-intl"
import { ExternalLinkIcon, ImageOffIcon, RotateCcwIcon, ShieldIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { openExternal } from "@/lib/tauri/opener"
import type { PluginMediaError, PluginMediaErrorCode } from "@/lib/plugin/bridge/plugin-media"

const ERROR_CODES: ReadonlySet<PluginMediaErrorCode> = new Set<PluginMediaErrorCode>([
  "invalid_argument",
  "read_failed",
  "too_large",
  "unsupported_media",
  "kind_mismatch",
  "svg_active_content",
  "destination_denied",
  "remote_failed",
  "timeout",
  "invalid_source",
  "unknown",
])

/** The host of an HTTPS URL, or the URL itself when it does not parse. */
export function mediaHost(src: string): string {
  try {
    return new URL(src).host
  } catch {
    return src
  }
}

export interface RemoteMediaPlaceholderProps {
  src: string
  /** Busy while the one-off load runs. */
  loading?: boolean
  onLoad: () => void
  /** `"tile"` fills a gallery tile; `"inline"` sits in README flow. */
  variant?: "tile" | "inline"
  className?: string
}

export function RemoteMediaPlaceholder({
  src,
  loading = false,
  onLoad,
  variant = "tile",
  className,
}: RemoteMediaPlaceholderProps) {
  const t = useTranslations("plugins.media.remote")
  const host = mediaHost(src)
  return (
    <div
      className={cn(
        "flex flex-col justify-center gap-2 rounded-md border border-dashed bg-muted/40 p-3 text-xs",
        variant === "tile" ? "h-full items-center text-center" : "items-start",
        className
      )}
      data-testid="plugin-media-remote"
    >
      <span className="flex items-center gap-1.5 font-medium">
        <ShieldIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
        {t("title")}
      </span>
      <span className="text-muted-foreground">{t("body", { host })}</span>
      <span className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          onClick={onLoad}
          disabled={loading}
          data-testid="plugin-media-load-once"
        >
          {loading ? t("loading") : t("loadOnce")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-xs"
          onClick={() => void openExternal(src)}
          data-testid="plugin-media-open-external"
        >
          <ExternalLinkIcon className="size-3" aria-hidden="true" />
          {t("openExternal")}
        </Button>
      </span>
    </div>
  )
}

export interface MediaErrorNoticeProps {
  error?: PluginMediaError
  onRetry?: () => void
  variant?: "tile" | "inline"
  className?: string
}

export function MediaErrorNotice({
  error,
  onRetry,
  variant = "tile",
  className,
}: MediaErrorNoticeProps) {
  const t = useTranslations("plugins.media.error")
  const code = error && ERROR_CODES.has(error.code) ? error.code : "unknown"
  return (
    <div
      role="status"
      className={cn(
        "flex flex-col justify-center gap-1.5 rounded-md border bg-muted/40 p-3 text-xs",
        variant === "tile" ? "h-full items-center text-center" : "items-start",
        className
      )}
      data-testid="plugin-media-error"
      data-error-code={code}
    >
      <span className="flex items-center gap-1.5 font-medium">
        <ImageOffIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
        {t("title")}
      </span>
      <span className="text-muted-foreground">{t(`codes.${code}` as never)}</span>
      {onRetry && code !== "invalid_source" && code !== "unsupported_media" ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-xs"
          onClick={onRetry}
          data-testid="plugin-media-retry"
        >
          <RotateCcwIcon className="size-3" aria-hidden="true" />
          {t("retry")}
        </Button>
      ) : null}
    </div>
  )
}
