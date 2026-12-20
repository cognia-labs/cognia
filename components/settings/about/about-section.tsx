"use client"

import { useTranslations } from "next-intl"
import { InfoIcon } from "lucide-react"

import { Label } from "@/components/ui/label"

import { AboutHero } from "./about-hero"
import { InstallAppCard } from "./install-app-card"
import { LegalCreditsCard } from "./legal-credits-card"
import { PostUpgradeWhatsNew } from "./post-upgrade-whats-new"
import { ResourcesCard } from "./resources-card"
import { SystemDiagnosticsCard } from "./system-diagnostics-card"
import { UpdateCard } from "./update-card"
import { VersionBuildCard } from "./version-build-card"
import { WhatsNewCard } from "./whats-new-card"

/**
 * The About page — a branded hero followed by organized Bento cards covering
 * version/build, system diagnostics, platform-native updates (Desktop/Mobile
 * `UpdateCard` or Web PWA `InstallAppCard`), what's new, resources, and
 * legal/credits. Shared by `/settings?section=about` and `/me/about`.
 */
export function AboutSection() {
  const t = useTranslations("settings.about")

  return (
    <div className="space-y-6" data-testid="about-section">
      <div className="space-y-1">
        <Label className="flex items-center gap-2">
          <InfoIcon className="size-4" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      <AboutHero />

      <PostUpgradeWhatsNew />

      {/*
       * Symmetric Bento grid (G13): `UpdateCard` (Desktop/Mobile) and
       * `InstallAppCard` (Web PWA) share the full-width update track so every
       * shell renders balanced 2-column rows from xl up with zero orphan holes.
       */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <VersionBuildCard />
        <SystemDiagnosticsCard />
        <div className="xl:col-span-2">
          <UpdateCard />
          <InstallAppCard />
        </div>
        <WhatsNewCard />
        <ResourcesCard />
        <div className="xl:col-span-2">
          <LegalCreditsCard />
        </div>
      </div>
    </div>
  )
}
