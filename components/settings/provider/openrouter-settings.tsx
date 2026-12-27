"use client"

/**
 * OpenRouter Settings Component
 * Credits, the providers behind OpenRouter that may answer, and app attribution.
 * https://openrouter.ai/docs
 */

import { useState, useEffect, useCallback, useMemo } from "react"
import { useTranslations } from "next-intl"
import {
  RefreshCw,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  Loader2,
  DollarSign,
  Settings2,
  Shield,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useSettingsStore } from "@/stores"
import type { OpenRouterProviderSettings, UserProviderSettings } from "@cognia/provider-types"
import { isHeaderText } from "@cognia/provider-types/openrouter-request"
import { getActiveCredential, hasAnyCredential } from "@cognia/provider-core/providers/completeness"
import {
  getCredits,
  formatCredits,
  OpenRouterError,
} from "@cognia/provider-core/providers/openrouter"
import { useDraftField } from "@/hooks/settings/use-draft-field"
import { isVendorEndpoint } from "@cognia/provider-core/providers/endpoint-origin"
import { DraftInput } from "./draft-input"

interface OpenRouterSettingsProps {
  className?: string
}

export function OpenRouterSettings({ className }: OpenRouterSettingsProps) {
  const t = useTranslations("providers")
  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const updateProviderSettings = useSettingsStore((state) => state.updateProviderSettings)

  const settings = providerSettings.openrouter
  // With another address in the settings the key belongs to that one, and
  // nothing set here is sent there.
  const atOpenRouter = isVendorEndpoint("openrouter", settings?.baseURL)
  const canAskCredits = hasAnyCredential(settings) && atOpenRouter
  const openRouterSettings = useMemo(
    () => settings?.openRouterSettings || {},
    [settings?.openRouterSettings]
  )
  const { creditsLastFetched, siteUrl = "", siteName = "" } = openRouterSettings

  const [isCreditsLoading, setIsCreditsLoading] = useState(false)
  const [creditsError, setCreditsError] = useState<string | null>(null)
  const [isProviderOrderOpen, setIsProviderOrderOpen] = useState(false)

  /** Change the block as it is when the write runs; null leaves it alone. */
  const updateOpenRouterSettings = useCallback(
    (
      change: (
        current: OpenRouterProviderSettings,
        row: UserProviderSettings | undefined
      ) => Partial<OpenRouterProviderSettings> | null
    ) =>
      updateProviderSettings("openrouter", (row) => {
        const fields = change(row?.openRouterSettings ?? {}, row)
        return fields && { openRouterSettings: { ...row?.openRouterSettings, ...fields } }
      }),
    [updateProviderSettings]
  )
  const updateProviderOrdering = (
    change: Partial<NonNullable<OpenRouterProviderSettings["providerOrdering"]>>
  ) =>
    void updateOpenRouterSettings(({ providerOrdering }) => ({
      providerOrdering: {
        enabled: false,
        allowFallbacks: true,
        order: [],
        ...providerOrdering,
        ...change,
      },
    }))

  const fetchCredits = useCallback(async () => {
    const apiKey = getActiveCredential(settings)
    if (!apiKey) return

    setIsCreditsLoading(true)
    setCreditsError(null)

    try {
      const creditsData = await getCredits(apiKey)
      await updateOpenRouterSettings((_current, row) =>
        // The balance belongs to the key that asked for it.
        row?.apiKey?.trim() === apiKey || row?.apiKeys?.includes(apiKey)
          ? {
              credits: creditsData.credits,
              creditsUsed: creditsData.credits_used,
              creditsRemaining: creditsData.credits_remaining,
              creditsLastFetched: Date.now(),
            }
          : null
      )
    } catch (error) {
      if (error instanceof OpenRouterError) {
        setCreditsError(error.message)
      } else {
        setCreditsError(t("openrouterSettings.errors.fetchCreditsFailed"))
      }
    } finally {
      setIsCreditsLoading(false)
    }
  }, [settings, updateOpenRouterSettings, t])

  // Fetch credits on mount if there is a key
  useEffect(() => {
    if (!canAskCredits || creditsLastFetched) return
    const timer = setTimeout(() => {
      fetchCredits()
    }, 0)
    return () => clearTimeout(timer)
  }, [canAskCredits, creditsLastFetched, fetchCredits])

  const orderField = useDraftField(
    openRouterSettings.providerOrdering?.order?.join(", ") ?? "",
    (text) =>
      updateProviderOrdering({
        order: text
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      }),
    { identity: "openrouter" }
  )

  if (!settings?.enabled || !atOpenRouter) {
    return null
  }

  return (
    <div className={className}>
      {/* Credits Display */}
      {canAskCredits && (
        <Card className="mb-2.5 gap-0 py-0">
          <CardHeader className="space-y-0 py-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <DollarSign className="h-4 w-4 text-green-500" />
                <CardTitle className="text-sm">{t("openrouterSettings.credits")}</CardTitle>
              </div>
              <Button variant="ghost" size="sm" onClick={fetchCredits} disabled={isCreditsLoading}>
                {isCreditsLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="pt-0 pb-2.5">
            {creditsError ? (
              <div className="flex items-center gap-2 text-sm text-destructive">
                <AlertCircle className="h-4 w-4" />
                {creditsError}
              </div>
            ) : openRouterSettings.credits !== undefined ? (
              <div className="grid grid-cols-3 gap-2.5 text-sm">
                <div>
                  <p className="text-xs text-muted-foreground">{t("openrouterSettings.total")}</p>
                  <p className="font-medium">{formatCredits(openRouterSettings.credits || 0)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">{t("openrouterSettings.used")}</p>
                  <p className="font-medium">
                    {formatCredits(openRouterSettings.creditsUsed || 0)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {t("openrouterSettings.remaining")}
                  </p>
                  <p className="font-medium text-green-600">
                    {formatCredits(openRouterSettings.creditsRemaining || 0)}
                  </p>
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("openrouterSettings.clickRefreshToLoadCredits")}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* Provider Ordering Section */}
      <Collapsible open={isProviderOrderOpen} onOpenChange={setIsProviderOrderOpen}>
        <Card className="gap-0 py-0">
          <CollapsibleTrigger asChild>
            <CardHeader className="cursor-pointer space-y-0.5 hover:bg-muted/50 transition-colors py-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Settings2 className="h-4 w-4" />
                  <CardTitle className="text-sm">
                    {t("openrouterSettings.providerOrdering")}
                  </CardTitle>
                </div>
                {isProviderOrderOpen ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </div>
              <CardDescription className="text-[11px] leading-tight">
                {t("openrouterSettings.providerOrderingDescription")}
              </CardDescription>
            </CardHeader>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CardContent className="pt-0 pb-2.5">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="provider-ordering-enabled" className="text-sm">
                    {t("openrouterSettings.enableProviderOrdering")}
                  </Label>
                  <Switch
                    id="provider-ordering-enabled"
                    checked={openRouterSettings.providerOrdering?.enabled || false}
                    onCheckedChange={(checked) => updateProviderOrdering({ enabled: checked })}
                  />
                </div>

                {openRouterSettings.providerOrdering?.enabled && (
                  <>
                    <div className="flex items-center justify-between">
                      <div>
                        <Label htmlFor="allow-fallbacks" className="text-sm">
                          {t("openrouterSettings.allowFallbacks")}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {t("openrouterSettings.allowFallbacksDesc")}
                        </p>
                      </div>
                      <Switch
                        id="allow-fallbacks"
                        checked={openRouterSettings.providerOrdering?.allowFallbacks ?? true}
                        onCheckedChange={(checked) =>
                          updateProviderOrdering({ allowFallbacks: checked })
                        }
                      />
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="provider-order" className="text-sm">
                        {t("openrouterSettings.providerOrder")}
                      </Label>
                      <Textarea
                        id="provider-order"
                        placeholder={t("openrouterSettings.providerOrderPlaceholder")}
                        value={orderField.value}
                        onChange={(e) => orderField.onChange(e.target.value)}
                        onBlur={orderField.onBlur}
                        rows={2}
                      />
                      <p className="text-xs text-muted-foreground">
                        {t("openrouterSettings.providerOrderHint")}
                      </p>
                    </div>
                  </>
                )}
              </div>
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      {/* Site Attribution */}
      <Card className="mt-2.5 gap-0 py-0">
        <CardHeader className="space-y-0.5 py-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4" />
            <CardTitle className="text-sm">{t("openrouterSettings.appAttribution")}</CardTitle>
          </div>
          <CardDescription className="text-[11px] leading-tight">
            {t("openrouterSettings.appAttributionDesc")}
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0 pb-2.5">
          <div className="grid gap-2.5 md:grid-cols-2">
            <div>
              <Label htmlFor="site-url" className="text-xs">
                {t("openrouterSettings.siteUrl")}
              </Label>
              <DraftInput
                id="site-url"
                identity="site-url"
                placeholder="https://your-app.com"
                value={siteUrl}
                aria-invalid={!isHeaderText(siteUrl)}
                aria-describedby="site-not-sent"
                onCommit={(value) => void updateOpenRouterSettings(() => ({ siteUrl: value }))}
              />
            </div>
            <div>
              <Label htmlFor="site-name" className="text-xs">
                {t("openrouterSettings.siteName")}
              </Label>
              <DraftInput
                id="site-name"
                identity="site-name"
                placeholder={t("openrouterSettings.siteNamePlaceholder")}
                value={siteName}
                aria-invalid={!isHeaderText(siteName)}
                aria-describedby="site-not-sent"
                onCommit={(value) => void updateOpenRouterSettings(() => ({ siteName: value }))}
              />
            </div>
          </div>
          {!(isHeaderText(siteUrl) && isHeaderText(siteName)) && (
            <p id="site-not-sent" className="mt-1.5 text-xs text-destructive">
              {t("openrouterSettings.siteNotSent")}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
