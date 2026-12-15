"use client"

/** Shared AI-provider brand icon with runtime plugin assets and monogram fallback. */
import { useSyncExternalStore } from "react"
import { BrandIcon } from "@/components/icons/brand-icon"
import {
  getSubscriptionProvider,
  getSubscriptionProvidersVersion,
  listSubscriptionProviders,
  subscribeSubscriptionProviders,
} from "@/lib/subscription/core/provider-registry"

interface ProviderIconProps {
  providerId: string
  className?: string
  decorative?: boolean
  label?: string
  /** Optional pixel size override; defaults to 24px (`size-6`). */
  size?: number
}

export function ProviderIcon({
  providerId,
  className,
  decorative = true,
  label,
  size = 24,
}: ProviderIconProps) {
  const providersVersion = useSyncExternalStore(
    subscribeSubscriptionProviders,
    getSubscriptionProvidersVersion,
    () => 0
  )
  void providersVersion
  const subscription =
    getSubscriptionProvider(providerId) ??
    listSubscriptionProviders().find((entry) => entry.groupId === providerId)

  return (
    <BrandIcon
      id={providerId}
      fallbackId={subscription?.brandId}
      className={className}
      decorative={decorative}
      label={label}
      size={size}
    />
  )
}

export default ProviderIcon
