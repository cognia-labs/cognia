"use client"

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { getAllProviders } from "@cognia/provider-types/provider"
import { ProviderIcon } from "@/components/providers/ai/provider-icon"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useAccounts } from "@/lib/subscription/core/hooks"
import {
  resolveSubscriptionPluginText,
  resolveSubscriptionProviderDescription,
  resolveSubscriptionProviderName,
  useSubscriptionDisplayLocale,
} from "@/lib/subscription/core/provider-i18n"
import type { SubscriptionProviderDefinition } from "@/lib/subscription/core/provider-registry"
import {
  isDescriptorUsageDefinition,
  isVolcengineUsageDefinition,
  volcengineUsageDestination,
} from "@cognia/plugin-contract/types/subscription/provider-definition"
import { providerSettingsHref } from "@/lib/settings/deep-link"
import { isTauri } from "@/lib/tauri"
import { ManagedKeyAccountDialog } from "../add-account-dialog/managed-key"
import { PresetPicker } from "../preset-picker"
import { ProviderQuotaPanel } from "../provider-quota-panel"

/** Registered providers share one account, quota, and connection management surface. */
export function ManagedProviderPanel({
  provider,
  variants,
  initialVariantId,
  onManageAccounts,
}: {
  provider: SubscriptionProviderDefinition
  variants?: readonly SubscriptionProviderDefinition[]
  initialVariantId?: string
  onManageAccounts: () => void
}) {
  const t = useTranslations("subscription.managedProvider")
  const locale = useSubscriptionDisplayLocale()
  const [selectedVariantId, setSelectedVariantId] = useState(initialVariantId ?? provider.id)
  const [prevInitialVariantId, setPrevInitialVariantId] = useState(initialVariantId)
  if (initialVariantId !== prevInitialVariantId) {
    setPrevInitialVariantId(initialVariantId)
    if (initialVariantId) setSelectedVariantId(initialVariantId)
  }
  const activeProvider =
    variants?.find((entry) => entry.id === selectedVariantId) ?? variants?.[0] ?? provider
  const providerName = resolveSubscriptionProviderName(activeProvider, locale)
  const providerDescription = resolveSubscriptionProviderDescription(activeProvider, locale)
  const { accounts, activeAccountId, loading, error, reload } = useAccounts(activeProvider.id)
  const [adding, setAdding] = useState(false)
  const subscription = activeProvider.billingMode === "subscription"
  const active = accounts.find((account) => account.id === activeAccountId)
  const catalog = getAllProviders()
  const canManage = isTauri() && activeProvider.available !== false
  const descriptorUsage = isDescriptorUsageDefinition(activeProvider.usage)
    ? activeProvider.usage
    : null
  const volcengineUsage = isVolcengineUsageDefinition(activeProvider.usage)
    ? activeProvider.usage
    : null
  const usageBase = descriptorUsage?.baseUrl ?? activeProvider.baseUrl
  const usageDestination =
    descriptorUsage && usageBase
      ? `${descriptorUsage.request.useBaseUrlOrigin ? new URL(usageBase).origin : usageBase.replace(/\/$/, "")}${descriptorUsage.request.path}`
      : volcengineUsage
        ? volcengineUsageDestination(activeProvider.baseUrl)
        : null
  const usageHintText =
    resolveSubscriptionPluginText(
      activeProvider.pluginId,
      activeProvider.credentials?.hintKey,
      activeProvider.credentials?.hint,
      locale
    ) ?? (volcengineUsage ? t("volcengineUsageHint") : undefined)
  const missingCredentialsHintText =
    resolveSubscriptionPluginText(
      activeProvider.pluginId,
      activeProvider.credentials?.missingHintKey,
      activeProvider.credentials?.missingHint,
      locale
    ) ?? (volcengineUsage ? t("volcengineMissingCredentials") : undefined)
  const expectsUsageSecrets = Boolean(
    activeProvider.credentials?.extra?.some((field) => field.kind === "secret") || volcengineUsage
  )

  return (
    <div className="space-y-5">
      {variants && variants.length > 1 && (
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={t("variantLabel")}
          data-testid="managed-provider-variants"
        >
          {variants.map((entry) => {
            const label = resolveSubscriptionProviderName(entry, locale)
            const selected = entry.id === activeProvider.id
            return (
              <Button
                key={entry.id}
                type="button"
                size="sm"
                variant={selected ? "secondary" : "outline"}
                aria-pressed={selected}
                data-testid={`managed-provider-variant-${entry.id}`}
                onClick={() => setSelectedVariantId(entry.id)}
              >
                {label}
              </Button>
            )
          })}
        </div>
      )}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <ProviderIcon providerId={activeProvider.id} label={providerName} size={24} />
          <h3 className="text-sm font-semibold">{providerName}</h3>
          {activeProvider.billingMode && (
            <Badge variant="secondary">{t(subscription ? "subscriptionBadge" : "paygBadge")}</Badge>
          )}
        </div>
        {providerDescription && (
          <p className="text-xs text-muted-foreground">{providerDescription}</p>
        )}
        {activeProvider.billingMode && (
          <p className="text-xs text-muted-foreground">
            {t(subscription ? "subscriptionDescription" : "paygDescription")}
          </p>
        )}
      </div>
      <div className="space-y-3 rounded-md border p-3">
        <h4 className="text-sm font-medium">{t("accountsTitle")}</h4>
        <p className="text-xs text-muted-foreground">
          {loading
            ? t("loadingAccounts")
            : error
              ? t("accountsUnavailable")
              : active
                ? t("activeAccount", {
                    account: active.label || active.email || t("unnamedAccount"),
                  })
                : t("noActiveAccount")}
        </p>
        {!loading && !error && (
          <p className="text-xs text-muted-foreground">
            {t("accountCount", { count: accounts.length })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={onManageAccounts}>
            {t("manageAccounts")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setAdding(true)} disabled={!canManage}>
            {t("addAccount")}
          </Button>
        </div>
        {!isTauri() && <p className="text-xs text-muted-foreground">{t("desktopRequired")}</p>}
      </div>
      <dl className="space-y-2 text-xs">
        {activeProvider.baseUrl && (
          <div>
            <dt className="text-muted-foreground">{t("inferenceDestination")}</dt>
            <dd className="break-all font-mono">{activeProvider.baseUrl}</dd>
          </div>
        )}
        {usageDestination && (
          <div>
            <dt className="text-muted-foreground">{t("usageDestination")}</dt>
            <dd className="break-all font-mono">{usageDestination}</dd>
            {usageHintText && <p className="mt-1 text-muted-foreground">{usageHintText}</p>}
          </div>
        )}
      </dl>
      <div className="flex flex-wrap gap-3 text-xs text-primary">
        <Link
          href={providerSettingsHref({ provider: activeProvider.id })}
          scroll={false}
          className="underline-offset-4 hover:underline"
        >
          {t("openProvider")}
        </Link>
        {subscription &&
          activeProvider.relatedProviderIds
            ?.filter((id) => catalog[id])
            .map((id) => (
              <Link
                key={id}
                href={providerSettingsHref({ provider: id })}
                scroll={false}
                className="underline-offset-4 hover:underline"
              >
                {t("openPaygProvider", { name: catalog[id].name })}
              </Link>
            ))}
        {(
          [
            ["getKey", activeProvider.apiKeyUrl],
            ["usageConsole", activeProvider.usageUrl],
            ["docs", activeProvider.docsUrl],
          ] as const
        ).map(
          ([label, url]) =>
            url && (
              <a
                key={label}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="underline-offset-4 hover:underline"
              >
                {t(label)}
              </a>
            )
        )}
      </div>
      {expectsUsageSecrets &&
        active &&
        !active.hasUsageCredentials &&
        missingCredentialsHintText && (
          <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            {missingCredentialsHintText}
          </p>
        )}
      {activeProvider.usage ? (
        <ProviderQuotaPanel provider={activeProvider.id} />
      ) : (
        <p className="text-xs text-muted-foreground">{t("quotaUnavailable")}</p>
      )}
      {!subscription && <PresetPicker provider={activeProvider.id} />}
      {adding && canManage && (
        <ManagedKeyAccountDialog
          definition={activeProvider}
          open
          onOpenChange={setAdding}
          onAdded={() => {
            void reload().catch(() => undefined)
          }}
        />
      )}
    </div>
  )
}
