"use client"

import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import type { PluginInstallOrigin } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

/** Where a cogpack member's bytes come from, or where an installed plugin came from. */
export type CogpackSourceLabelSource = PluginInstallOrigin | { kind: "embedded" }

/** A short badge naming a member's source or an installed plugin's origin (ADR-0209). */
export function CogpackSourceLabel({ source }: { source: CogpackSourceLabelSource }) {
  const t = useTranslations("plugins.cogpacks.export")
  switch (source.kind) {
    case "embedded":
      return <Badge variant="secondary">{t("embedded")}</Badge>
    case "local":
      return <Badge variant="secondary">{t("source.local")}</Badge>
    case "github":
    case "git":
      return (
        <Badge variant="outline">
          {t(`source.${source.kind}`, { commit: source.commit.slice(0, 7) })}
        </Badge>
      )
    case "registry":
      return <Badge variant="outline">{t("source.registry", { version: source.version })}</Badge>
    case "openvsx":
      return (
        <Badge variant="outline">
          {source.targetPlatform
            ? t("source.openvsxPlatform", {
                version: source.version,
                platform: source.targetPlatform,
              })
            : t("source.openvsx", { version: source.version })}
        </Badge>
      )
    default:
      return <Badge variant="outline">{t(`source.${source.kind}`)}</Badge>
  }
}
