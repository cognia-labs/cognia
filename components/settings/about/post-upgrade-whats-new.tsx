"use client"

/**
 * Post-upgrade "What's new" banner (A08).
 *
 * Shown once after the running app version advances past the last acknowledged
 * version: surfaces changes landed since the previous version, migration and
 * rollback guidance when present, and a one-click dismiss action.
 */

import { useState, type MouseEvent } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ExternalLinkIcon, SparklesIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { APP_VERSION } from "@/lib/app-version"
import { releaseChangelogUrl } from "@/lib/constants/external-urls"
import {
  pickLocalizedList,
  pickLocalizedText,
  type ReleaseNote,
} from "@/lib/constants/release-notes"
import { openExternal } from "@/lib/tauri/opener"
import {
  acknowledgeCurrentVersion,
  readPostUpgradeWhatsNew,
  type PostUpgradeSummary,
  type VersionStorage,
} from "@/lib/updates/whats-new-tracker"

export interface PostUpgradeWhatsNewProps {
  currentVersion?: string
  storage?: VersionStorage | null
  releases?: readonly ReleaseNote[]
}

export function PostUpgradeWhatsNew({
  currentVersion = APP_VERSION,
  storage,
  releases,
}: PostUpgradeWhatsNewProps) {
  const t = useTranslations("settings.about.whatsNew")
  const locale = useLocale()
  const [summary, setSummary] = useState<PostUpgradeSummary | null>(() =>
    readPostUpgradeWhatsNew(currentVersion, { storage, releases })
  )

  if (!summary) return null

  const targetUrl = releaseChangelogUrl(summary.currentVersion, locale)

  const handleDismiss = () => {
    acknowledgeCurrentVersion(summary.currentVersion, storage)
    setSummary(null)
  }

  const handleOpenLink = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    void openExternal(targetUrl).catch((error: unknown) => {
      toast.error(
        t("openFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    })
  }

  const migrationSteps = summary.releases.flatMap((release) =>
    release.migrationSteps ? pickLocalizedList(release.migrationSteps, locale) : []
  )
  const rollbackGuide = summary.releases
    .map((release) =>
      release.rollbackGuide ? pickLocalizedText(release.rollbackGuide, locale) : null
    )
    .find((guide): guide is string => Boolean(guide))

  return (
    <Alert data-testid="post-upgrade-whats-new" className="relative">
      <SparklesIcon className="size-4" />
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <AlertTitle className="text-sm">
            {t("postUpgradeTitle", { version: summary.currentVersion })}
          </AlertTitle>
          <p className="text-xs text-muted-foreground">
            {t("postUpgradeSummary", {
              from: summary.previousVersion,
              to: summary.currentVersion,
            })}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleDismiss}
          aria-label={t("dismiss")}
          data-testid="post-upgrade-dismiss"
        >
          <XIcon className="me-1 size-3.5" />
          {t("dismiss")}
        </Button>
      </div>

      <AlertDescription className="mt-2 space-y-2 text-xs">
        {summary.releases.map((release) => (
          <div key={release.version} className="space-y-1">
            {release.summary && (
              <p className="text-foreground">{pickLocalizedText(release.summary, locale)}</p>
            )}
            {release.highlights && release.highlights.length > 0 && (
              <ul className="space-y-1 text-muted-foreground">
                {release.highlights.slice(0, 4).map((item) => (
                  <li key={item.id} className="flex gap-2">
                    <span aria-hidden className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
                    <span>{pickLocalizedText(item.title, locale)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}

        {migrationSteps.length > 0 && (
          <div className="rounded-md bg-muted/60 p-2">
            <p className="font-medium text-foreground">{t("migrationHeading")}</p>
            <ul className="mt-1 list-disc space-y-0.5 ps-4 text-muted-foreground">
              {migrationSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          </div>
        )}

        {rollbackGuide && (
          <p className="text-muted-foreground">
            <span className="font-medium text-foreground">{t("rollbackHeading")}: </span>
            {rollbackGuide}
          </p>
        )}

        <a
          href={targetUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleOpenLink}
          className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
          data-testid="post-upgrade-details-link"
        >
          {t("releasePage")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </a>
      </AlertDescription>
    </Alert>
  )
}
