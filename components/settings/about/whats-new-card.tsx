"use client"

import type { MouseEvent } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ExternalLinkIcon, SparklesIcon } from "lucide-react"
import { toast } from "sonner"

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion"
import { Badge } from "@/components/ui/badge"
import { APP_VERSION } from "@/lib/app-version"
import {
  RELEASES_URL,
  releaseChangelogUrl,
  websiteChangelogUrl,
} from "@/lib/constants/external-urls"
import {
  RELEASES,
  formatReleaseDate,
  pickLocalizedText,
  type ReleaseNote,
} from "@/lib/constants/release-notes"
import { openExternal } from "@/lib/tauri/opener"

import { AboutCard } from "./about-card"

/**
 * "What's new" feed — an accordion over the curated, offline release notes
 * synced from `releases/notes/*.json` into `lib/constants/release-notes.ts`
 * (A01, A02, A03).
 */
export function WhatsNewCard() {
  const t = useTranslations("settings.about")
  const locale = useLocale()
  const normalizedAppVersion = APP_VERSION.trim().replace(/^v/i, "")
  const matchingInstalled = RELEASES.find(
    (release) => release.version.trim().replace(/^v/i, "") === normalizedAppVersion
  )
  const defaultOpen = matchingInstalled?.version ?? RELEASES[0]?.version
  const fullChangelogHref = websiteChangelogUrl(locale)

  const openHref = (url: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    void openExternal(url).catch((error: unknown) => {
      toast.error(
        t("whatsNew.openFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    })
  }

  const renderHighlights = (release: ReleaseNote) => {
    if (release.highlights && release.highlights.length > 0) {
      return release.highlights.map((item) => (
        <li key={item.id} className="flex gap-2">
          <span aria-hidden className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
          <span className="min-w-0 text-pretty">{pickLocalizedText(item.title, locale)}</span>
        </li>
      ))
    }
    return release.highlightKeys.map((key) => (
      <li key={key} className="flex gap-2">
        <span aria-hidden className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
        <span className="min-w-0 text-pretty">{t(`whatsNew.highlights.${key}`)}</span>
      </li>
    ))
  }

  return (
    <AboutCard icon={SparklesIcon} title={t("whatsNew.title")} testid="about-whatsnew-card">
      <Accordion type="single" collapsible defaultValue={defaultOpen}>
        {RELEASES.map((release) => {
          const isInstalled = release.version.trim().replace(/^v/i, "") === normalizedAppVersion
          const versionLink = release.changelogUrl || releaseChangelogUrl(release.version, locale)
          return (
            <AccordionItem key={release.version} value={release.version}>
              <AccordionTrigger data-testid={`whatsnew-trigger-${release.version}`}>
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="rounded-md border border-transparent bg-muted/70 px-1.5 py-0.5 font-mono text-xs">
                    {release.version}
                  </span>
                  {isInstalled && (
                    <Badge variant="secondary" className="text-[10px]">
                      {t("whatsNew.currentBadge")}
                    </Badge>
                  )}
                  <span className="text-xs font-normal text-muted-foreground">
                    {formatReleaseDate(release.date, locale)}
                  </span>
                </span>
              </AccordionTrigger>
              <AccordionContent className="space-y-2">
                {release.summary && (
                  <p className="text-xs text-foreground">
                    {pickLocalizedText(release.summary, locale)}
                  </p>
                )}
                <ul className="space-y-1.5 text-xs text-muted-foreground">
                  {renderHighlights(release)}
                </ul>
                <a
                  href={versionLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={openHref(versionLink)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline"
                  data-testid={`whatsnew-release-link-${release.version}`}
                >
                  {t("whatsNew.releasePage")}
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </a>
              </AccordionContent>
            </AccordionItem>
          )
        })}
      </Accordion>

      <div className="mt-2 flex flex-wrap items-center gap-4">
        <a
          href={fullChangelogHref}
          target="_blank"
          rel="noopener noreferrer"
          onClick={openHref(fullChangelogHref)}
          className="inline-flex h-8 items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline"
          data-testid="whatsnew-full-changelog"
        >
          {t("whatsNew.fullChangelog")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </a>
        <a
          href={RELEASES_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={openHref(RELEASES_URL)}
          className="inline-flex h-8 items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          data-testid="whatsnew-view-all"
        >
          {t("whatsNew.viewAll")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </a>
      </div>
    </AboutCard>
  )
}
