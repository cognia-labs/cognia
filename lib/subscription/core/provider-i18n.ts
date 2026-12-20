"use client"

/**
 * Live localization helpers for plugin-contributed subscription providers and
 * usage meters.
 *
 * Reads from the host's `plugin-i18n-registry` (populated from each plugin's
 * `manifest.i18n.locales`) and re-renders whenever the active locale or a
 * plugin translation bundle changes, without mutating or cloning the registered
 * `SubscriptionProviderDefinition` object identities required by host guards
 * such as `model-discovery.ts`.
 */

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import {
  getPluginI18nSnapshot,
  lookupPluginMessage,
  subscribeToPluginI18n,
} from "@/lib/i18n/plugin-i18n-registry"
import { useSettingsLanguage } from "@/stores/settings/view"
import type { LimitsMeter } from "@cognia/plugin-contract/types/subscription/index"
import type { SubscriptionProviderDefinition } from "@cognia/plugin-contract/types/subscription/provider-definition"

export interface HostMessageTranslator {
  (key: string): string
  has?: (key: string) => boolean
}

function prefixPluginMessageKey(pluginId: string, key: string): string {
  return key.startsWith(`plugin.${pluginId}.`) ? key : `plugin.${pluginId}.${key}`
}

function lookupLocalizedPluginText(
  pluginId: string | undefined,
  key: string | undefined,
  locale: string
): string | undefined {
  if (!key) return undefined
  if (key.startsWith("plugin.")) {
    const value = lookupPluginMessage(locale, key) ?? lookupPluginMessage("en", key)
    return value?.trim() ? value : undefined
  }
  if (!pluginId) return undefined
  const fullKey = prefixPluginMessageKey(pluginId, key)
  const value = lookupPluginMessage(locale, fullKey) ?? lookupPluginMessage("en", fullKey)
  return value?.trim() ? value : undefined
}

/** Resolve an arbitrary plugin-owned localization key (e.g. credential form copy) with fallback. */
export function resolveSubscriptionPluginText(
  pluginId: string | undefined,
  key: string | undefined,
  fallback: string | undefined,
  locale: string
): string | undefined {
  return lookupLocalizedPluginText(pluginId, key, locale) ?? fallback
}

/** Resolve a subscription provider's display name for `locale`. */
export function resolveSubscriptionProviderName(
  definition: Pick<SubscriptionProviderDefinition, "name" | "nameKey" | "pluginId">,
  locale: string
): string {
  return (
    lookupLocalizedPluginText(definition.pluginId, definition.nameKey, locale) ?? definition.name
  )
}

/** Resolve a grouped subscription family's display name for `locale`. */
export function resolveSubscriptionGroupName(
  definition: Pick<
    SubscriptionProviderDefinition,
    "name" | "nameKey" | "groupName" | "groupNameKey" | "pluginId"
  >,
  locale: string
): string {
  return (
    lookupLocalizedPluginText(definition.pluginId, definition.groupNameKey, locale) ??
    definition.groupName ??
    resolveSubscriptionProviderName(definition, locale)
  )
}

/** Resolve a grouped subscription family's description for `locale`. */
export function resolveSubscriptionGroupDescription(
  definition: Pick<
    SubscriptionProviderDefinition,
    "description" | "descriptionKey" | "groupDescription" | "groupDescriptionKey" | "pluginId"
  >,
  locale: string
): string | undefined {
  return (
    lookupLocalizedPluginText(definition.pluginId, definition.groupDescriptionKey, locale) ??
    definition.groupDescription ??
    resolveSubscriptionProviderDescription(definition, locale)
  )
}

/** Resolve a subscription provider's description for `locale`. */
export function resolveSubscriptionProviderDescription(
  definition: Pick<SubscriptionProviderDefinition, "description" | "descriptionKey" | "pluginId">,
  locale: string
): string | undefined {
  return (
    lookupLocalizedPluginText(definition.pluginId, definition.descriptionKey, locale) ??
    definition.description
  )
}

/**
 * Resolve a `LimitsMeter` display label across:
 *   1. host `next-intl` messages (e.g. `subscription.limits.meter.session`),
 *   2. plugin i18n bundles (`plugin.<pluginId>.<key>` or unprefixed key when `pluginId` is given),
 *   3. literal `meter.label`,
 *   4. raw `meter.id`.
 */
export function resolveSubscriptionMeterLabel(
  meter: Pick<LimitsMeter, "id" | "labelKey" | "label">,
  locale: string,
  hostTranslator?: HostMessageTranslator,
  pluginId?: string
): string {
  if (meter.labelKey) {
    if (hostTranslator?.has?.(meter.labelKey)) {
      return hostTranslator(meter.labelKey)
    }
    const pluginText = lookupLocalizedPluginText(pluginId, meter.labelKey, locale)
    if (pluginText) return pluginText
  }
  return meter.label ?? meter.id
}

/** Reactive locale + plugin-bundle snapshot hook for subscription display components. */
export function useSubscriptionDisplayLocale(): string {
  const locale = useSettingsLanguage()
  const bundlesVersion = useSyncExternalStore(subscribeToPluginI18n, getPluginI18nSnapshot, () => 0)
  void bundlesVersion
  return locale
}

/** Reactively resolve a `LimitsMeter` label across host + plugin i18n bundles. */
export function useSubscriptionMeterLabel(
  meter: Pick<LimitsMeter, "id" | "labelKey" | "label">,
  pluginId?: string
): string {
  const tr = useTranslations()
  const locale = useSubscriptionDisplayLocale()
  return resolveSubscriptionMeterLabel(meter, locale, tr, pluginId)
}
