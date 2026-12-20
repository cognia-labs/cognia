"use client"

import { useLocale, useTranslations } from "next-intl"
import { ExternalLinkIcon, SparklesIcon } from "lucide-react"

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
  type ReleaseHighlight,
  type ReleaseNote,
} from "@/lib/updates/release-notes"

import { AboutCard } from "./about-card"
import { AboutExternalLink } from "./about-external-link"

const CATEGORY_VARIANT: Record<
  ReleaseHighlight["category"],
  "secondary" | "warning" | "destructive" | "outline"
> = {
  added: "secondary",
  fixed: "outline",
  changed: "outline",
  security: "warning",
  breaking: "destructive",
  deprecated: "warning",
  removed: "destructive",
}

/**
 * "What's new" accordion over the curated offline release notes synced from
 * `releases/notes/*.json` into `lib/updates/release-notes.ts`.
 * Renders localized category badges and highlight descriptions (G17).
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

  const renderHighlights = (release: ReleaseNote) => {
    if (release.highlights && release.highlights.length > 0) {
      return release.highlights.map((item) => {
        const description = item.description ? pickLocalizedText(item.description, locale) : ""
        return (
          <li key={item.id} className="flex items-start gap-2">
            <Badge
              variant={CATEGORY_VARIANT[item.category] ?? "secondary"}
              className="mt-0.5 shrink-0 px-1.5 py-0 text-[10px]"
              data-testid={`whatsnew-category-${item.id}`}
            >
              {t(`whatsNew.categories.${item.category}`)}
            </Badge>
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="font-medium text-pretty text-foreground">
                {pickLocalizedText(item.title, locale)}
              </p>
              {description && (
                <p className="text-[11px] text-pretty text-muted-foreground">{description}</p>
              )}
            </div>
          </li>
        )
      })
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
              <AccordionContent className="space-y-2.5">
                {release.summary && (
                  <p className="text-xs text-foreground">
                    {pickLocalizedText(release.summary, locale)}
                  </p>
                )}
                <ul className="space-y-2 text-xs text-muted-foreground">
                  {renderHighlights(release)}
                </ul>
                <AboutExternalLink
                  href={versionLink}
                  className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`whatsnew-release-link-${release.version}`}
                >
                  {t("whatsNew.releasePage")}
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </AboutExternalLink>
              </AccordionContent>
            </AccordionItem>
          )
        })}
      </Accordion>

      <div className="mt-2 flex flex-wrap items-center gap-4">
        <AboutExternalLink
          href={fullChangelogHref}
          className="inline-flex h-8 items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="whatsnew-full-changelog"
        >
          {t("whatsNew.fullChangelog")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </AboutExternalLink>
        <AboutExternalLink
          href={RELEASES_URL}
          className="inline-flex h-8 items-center gap-1 rounded-sm text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="whatsnew-view-all"
        >
          {t("whatsNew.viewAll")}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </AboutExternalLink>
      </div>
    </AboutCard>
  )
}
