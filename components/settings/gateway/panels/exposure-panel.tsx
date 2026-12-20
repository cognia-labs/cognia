"use client"

/**
 * Settings → Gateway → Exposure, privacy & extensions.
 *
 * Consolidates what external callers can see and what transformations run on
 * gateway traffic:
 * - Model exposure with a live `GET /v1/models` preview
 * - Text privacy masking (moved from Overview) with a round-trip preview
 * - Gateway extensions & Search/Vision model bridges (moved from Overview)
 */

import { useTranslations } from "next-intl"
import { EyeIcon, PuzzleIcon, ShieldCheckIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"

import type { GatewayPanelContext } from "../gateway-section"
import { ChipInput } from "../shared/chip-input"
import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"

export interface GatewayExposurePanelProps {
  ctx: GatewayPanelContext
}

export function GatewayExposurePanel({ ctx }: GatewayExposurePanelProps) {
  const t = useTranslations("settings.gateway")
  const { config, status, persist } = ctx
  const aliases = status?.modelAliases ?? []
  const advertisedAliases =
    config.exposedModels.length === 0
      ? aliases
      : aliases.filter((alias) => config.exposedModels.includes(alias))
  // Rust `listable_models` hides raw provider model IDs when `hideRawProviderModels` is true.
  const extraRawAllowed =
    config.hideRawProviderModels || config.exposedModels.length === 0
      ? []
      : config.exposedModels.filter((entry) => !aliases.includes(entry))
  const previewIds = [...advertisedAliases, ...extraRawAllowed]

  return (
    <GatewayPanelStack>
      <GatewayPanelSection
        icon={<EyeIcon className="size-4" />}
        title={t("exposureHeading")}
        description={t("exposureHelp")}
        badge={t("liveBadge")}
        badgeVariant="secondary"
      >
        {previewIds.length > 0 || !config.hideRawProviderModels ? (
          <div
            className="flex flex-col gap-2 rounded-md border bg-card p-3"
            data-testid="gateway-models-preview"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium">{t("modelsPreviewTitle")}</span>
              <Badge variant="outline" className="font-mono text-[10px] font-normal">
                {/* i18n-exempt: literal HTTP route of the gateway API, identical in every locale */}
                GET /v1/models · {t("modelsPreviewCount", { count: advertisedAliases.length })}
              </Badge>
            </div>
            {previewIds.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {previewIds.map((id) => {
                  const isAlias = aliases.includes(id)
                  return (
                    <Badge
                      key={id}
                      variant={isAlias ? "secondary" : "outline"}
                      className="gap-1.5 font-mono text-[11px] font-normal"
                    >
                      <span>{id}</span>
                      {isAlias ? (
                        <span className="font-sans text-[10px] text-muted-foreground">
                          {t("modelsPreviewAliasTag")}
                        </span>
                      ) : null}
                    </Badge>
                  )
                })}
              </div>
            ) : null}
            {!config.hideRawProviderModels ? (
              <p className="text-[11px] text-muted-foreground">{t("modelsPreviewRawNote")}</p>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-2">
          <Label>{t("exposedModels")}</Label>
          <ChipInput
            values={config.exposedModels}
            onCommit={(next) => void persist({ exposedModels: next })}
            placeholder={t("exposedModelsPlaceholder")}
            ariaLabel={t("exposedModels")}
            addLabel={t("add")}
            removeLabel={t("remove")}
          />
          <p className="text-xs text-muted-foreground">
            {config.exposedModels.length === 0 ? t("exposedModelsAll") : t("exposedModelsHelp")}
          </p>
        </div>

        <Field orientation="responsive">
          <FieldContent>
            <FieldLabel htmlFor="gw-hide-raw">{t("hideRawModels")}</FieldLabel>
            <FieldDescription>{t("hideRawModelsHelp")}</FieldDescription>
          </FieldContent>
          <Switch
            id="gw-hide-raw"
            checked={config.hideRawProviderModels}
            onCheckedChange={(value) => void persist({ hideRawProviderModels: value })}
          />
        </Field>
      </GatewayPanelSection>

      <GatewayPanelSection
        icon={<ShieldCheckIcon className="size-4" />}
        title={t("privacyHeading")}
        description={t("privacyMaskTextHelp")}
        badge={t("liveBadge")}
        badgeVariant="secondary"
      >
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="gw-privacy-mask" className="text-sm">
            {t("privacyMaskText")}
          </Label>
          <Switch
            id="gw-privacy-mask"
            aria-label={t("privacyMaskText")}
            checked={config.privacyMode === "mask"}
            onCheckedChange={(next) => void persist({ privacyMode: next ? "mask" : "off" })}
          />
        </div>

        {config.privacyMode === "mask" ? (
          <div
            className="flex flex-col gap-2 rounded-md border bg-muted/35 p-3"
            data-testid="gateway-privacy-preview"
          >
            <p className="text-xs font-medium">{t("privacyPreviewTitle")}</p>
            <div className="grid grid-cols-1 gap-2 @lg/gateway-pane:grid-cols-3">
              <div className="space-y-1 rounded border bg-background p-2 text-[11px]">
                <p className="text-muted-foreground">{t("privacyPreviewIn")}</p>
                <p className="font-mono">{t("privacyPreviewSampleIn")}</p>
              </div>
              <div className="space-y-1 rounded border bg-background p-2 text-[11px]">
                <p className="text-muted-foreground">{t("privacyPreviewUp")}</p>
                <p className="font-mono text-warning-ink">{t("privacyPreviewSampleUp")}</p>
              </div>
              <div className="space-y-1 rounded border bg-background p-2 text-[11px]">
                <p className="text-muted-foreground">{t("privacyPreviewOut")}</p>
                <p className="font-mono">{t("privacyPreviewSampleOut")}</p>
              </div>
            </div>
          </div>
        ) : null}
      </GatewayPanelSection>

      <GatewayPanelSection
        icon={<PuzzleIcon className="size-4" />}
        title={t("gatewayExtensionsHeading")}
        description={t("gatewayExtensionsHelp")}
        badge={t("liveBadge")}
        badgeVariant="secondary"
      >
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="gw-extensions" className="text-sm">
            {t("gatewayExtensionsEnabled")}
          </Label>
          <Switch
            id="gw-extensions"
            aria-label={t("gatewayExtensionsEnabled")}
            checked={config.middlewareEnabled === true}
            onCheckedChange={(next) => void persist({ middlewareEnabled: next })}
          />
        </div>
        <p className="text-xs text-muted-foreground">{t("gatewayBridgeHelp")}</p>
        <div className="grid grid-cols-1 gap-3 @lg/gateway-pane:grid-cols-2">
          {(["search", "vision"] as const).map((kind) => {
            const configured = config.bridgeModels?.[kind]
            const unavailable = Boolean(configured && !aliases.includes(configured))
            return (
              <div key={kind} className="space-y-1.5">
                <Label htmlFor={`gw-bridge-${kind}`}>
                  {t(kind === "search" ? "gatewayBridgeSearch" : "gatewayBridgeVision")}
                </Label>
                <Select
                  value={configured ? `alias:${configured}` : "off"}
                  onValueChange={(value) =>
                    void persist({
                      bridgeModels: {
                        ...config.bridgeModels,
                        [kind]: value === "off" ? undefined : value.slice("alias:".length),
                      },
                    })
                  }
                >
                  <SelectTrigger
                    id={`gw-bridge-${kind}`}
                    aria-label={t(
                      kind === "search" ? "gatewayBridgeSearch" : "gatewayBridgeVision"
                    )}
                    className="w-full min-w-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">{t("gatewayBridgeDisabled")}</SelectItem>
                    {unavailable && configured ? (
                      <SelectItem value={`alias:${configured}`} disabled>
                        {configured}
                      </SelectItem>
                    ) : null}
                    {aliases.map((alias) => (
                      <SelectItem key={alias} value={`alias:${alias}`}>
                        {alias}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {unavailable ? (
                  <p className="text-xs text-destructive">{t("gatewayBridgeAliasUnavailable")}</p>
                ) : null}
              </div>
            )
          })}
        </div>
      </GatewayPanelSection>
    </GatewayPanelStack>
  )
}
