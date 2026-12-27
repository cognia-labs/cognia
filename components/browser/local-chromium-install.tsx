"use client"

/**
 * Download Cognia's own copy of Chromium, with live progress from
 * `browser-local://install`.
 *
 * It stands wherever Chromium is missing, and in Settings also beside a shared
 * build another tool downloaded, for a user who would rather not depend on that
 * tool keeping it.
 */

import { DownloadIcon, Loader2Icon, RefreshCwIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import type { LocalBrowserState } from "@/hooks/browser/use-local-browser"
import { SHARED_CHROMIUM_NAMES } from "@/lib/browser/local-client"
import { formatBytes } from "@/lib/storage/usage"

export function LocalChromiumInstall({ local }: { local: LocalBrowserState }) {
  const t = useTranslations("browserLocal.backend")
  const { progress, status } = local
  if (status && !status.runtimeStaged) {
    return <p className="text-xs text-muted-foreground">{t("runtimeMissing")}</p>
  }
  const source = status?.chromiumSource
  const shared = source && source !== "cognia" ? SHARED_CHROMIUM_NAMES[source] : null
  const extracting = progress?.phase === "extracting"
  const installing =
    local.busy || status?.installing || progress?.phase === "downloading" || extracting
  const percent =
    progress?.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round(((progress.receivedBytes ?? 0) / progress.totalBytes) * 100))
      : null
  return (
    <div className="flex flex-col gap-2.5 text-xs" data-testid="browser-chromium-install">
      <p className="text-pretty text-muted-foreground">
        {shared ? t("sharedHint", { source: shared }) : t("chromiumHint")}
      </p>
      {installing ? (
        <div className="space-y-1.5" role="status" aria-live="polite">
          <p className="flex items-center gap-1.5 font-medium">
            <Loader2Icon className="size-3 animate-spin" aria-hidden />
            {extracting
              ? t("installExtracting")
              : progress?.totalBytes
                ? t("installProgress", {
                    received: formatBytes(progress.receivedBytes ?? 0),
                    total: formatBytes(progress.totalBytes),
                  })
                : t("installProgressUnknown", {
                    received: formatBytes(progress?.receivedBytes ?? 0),
                  })}
          </p>
          {percent !== null && (
            <Progress value={percent} className="h-1" aria-label={t("install")} />
          )}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="sm"
            variant={shared ? "outline" : "default"}
            className="h-7 text-xs"
            onClick={() => void local.install()}
          >
            <DownloadIcon className="size-3" />
            {shared ? t("installOwn") : t("install")}
          </Button>
          {shared ? null : (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              onClick={() => void local.refresh()}
            >
              <RefreshCwIcon className="size-3" />
              {t("recheck")}
            </Button>
          )}
        </div>
      )}
      {(progress?.phase === "failed" || local.error) && (
        <p className="text-destructive" role="alert">
          {t("installFailed", { message: progress?.message ?? local.error ?? "" })}
        </p>
      )}
    </div>
  )
}
