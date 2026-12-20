"use client"

import { useLocale, useTranslations } from "next-intl"
import { ExternalLinkIcon, ScaleIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { COPYRIGHT_HOLDER, COPYRIGHT_START_YEAR, LICENSE_NAME } from "@/lib/app-metadata"
import { LICENSE_URL, privacyUrl, termsUrl } from "@/lib/constants/external-urls"

import { AboutCard } from "./about-card"
import { AboutExternalLink } from "./about-external-link"
import { InfoRow } from "./info-row"
import { TechStack } from "./tech-stack"

const LINK_CLASS =
  "inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

/**
 * Legal + credits: copyright line, AGPL-3.0 licence badge & link, locale-aware
 * privacy policy and terms of service, and searchable open-source credits.
 */
export function LegalCreditsCard({ currentYear }: { currentYear?: number } = {}) {
  const t = useTranslations("settings.about")
  const locale = useLocale()
  const year = currentYear ?? new Date().getFullYear()
  const copyrightRange =
    year > COPYRIGHT_START_YEAR ? `${COPYRIGHT_START_YEAR}–${year}` : `${COPYRIGHT_START_YEAR}`
  const localizedPrivacyUrl = privacyUrl(locale)
  const localizedTermsUrl = termsUrl(locale)

  return (
    <AboutCard icon={ScaleIcon} title={t("legal.title")} testid="about-legal-card">
      <p
        className="rounded-lg border border-dashed bg-muted/30 px-3 py-2 text-xs text-pretty text-muted-foreground"
        data-testid="copyright-line"
      >
        {t("legal.copyright", { year: copyrightRange, holder: COPYRIGHT_HOLDER })}
      </p>

      <div className="mt-2">
        <InfoRow
          label={t("legal.license")}
          value={
            <span className="inline-flex items-center gap-2">
              {LICENSE_NAME && (
                <Badge
                  variant="secondary"
                  className="font-mono text-[11px]"
                  data-testid="license-badge"
                >
                  {LICENSE_NAME}
                </Badge>
              )}
              <AboutExternalLink
                href={LICENSE_URL}
                className={LINK_CLASS}
                data-testid="view-license"
              >
                {t("legal.viewLicense")}
                <ExternalLinkIcon className="size-3" aria-hidden />
              </AboutExternalLink>
            </span>
          }
          testid="row-license"
        />
        <InfoRow
          label={t("legal.privacy")}
          value={
            <AboutExternalLink
              href={localizedPrivacyUrl}
              className={LINK_CLASS}
              data-testid="view-privacy"
            >
              {t("legal.viewPrivacy")}
              <ExternalLinkIcon className="size-3" aria-hidden />
            </AboutExternalLink>
          }
          testid="row-privacy"
        />
        <InfoRow
          label={t("legal.terms")}
          value={
            <AboutExternalLink
              href={localizedTermsUrl}
              className={LINK_CLASS}
              data-testid="view-terms"
            >
              {t("legal.viewTerms")}
              <ExternalLinkIcon className="size-3" aria-hidden />
            </AboutExternalLink>
          }
          testid="row-terms"
        />
      </div>

      <p className="mt-4 mb-2 text-xs font-medium text-muted-foreground">
        {t("legal.acknowledgements")}
      </p>
      <TechStack />
    </AboutCard>
  )
}
