"use client"

import { createElement, useSyncExternalStore } from "react"
import Image from "next/image"
import { useTheme } from "next-themes"
import { brandIconAsset, hasBrandIcon as hasStaticBrandIcon } from "@cognia/brand-assets"

import { usePluginIconSrc } from "@/hooks/plugins/use-plugin-icon-src"
import { resolveIcon } from "@/lib/icons/resolve-icon"
import {
  getRuntimeBrand,
  getRuntimeBrandsVersion,
  hasRuntimeBrand,
  subscribeRuntimeBrands,
} from "@/lib/icons/runtime-brand-registry"
import { cn } from "@/lib/utils"

export { brandIconAsset } from "@cognia/brand-assets"

export function hasBrandIcon(id: string): boolean {
  return hasRuntimeBrand(id) || hasStaticBrandIcon(id)
}

export interface BrandIconProps {
  id: string
  /** Optional secondary brand id used when `id` has no resolved runtime or static asset. */
  fallbackId?: string
  className?: string
  decorative?: boolean
  fallback?: string
  label?: string
  size?: number
}

function fallbackLetter(value: string): string {
  return value.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?"
}

export function BrandIcon({
  id,
  fallbackId,
  className,
  decorative = true,
  fallback,
  label,
  size = 24,
}: BrandIconProps) {
  const runtimeVersion = useSyncExternalStore(
    subscribeRuntimeBrands,
    getRuntimeBrandsVersion,
    () => 0
  )
  void runtimeVersion
  const { resolvedTheme } = useTheme()
  const runtimeBrand = getRuntimeBrand(id) ?? (fallbackId ? getRuntimeBrand(fallbackId) : undefined)
  const runtimeResolvedIcon =
    resolvedTheme === "dark" && runtimeBrand?.iconDark
      ? runtimeBrand.iconDark
      : (runtimeBrand?.icon ?? runtimeBrand?.iconDark)
  const runtimeRender = usePluginIconSrc(runtimeResolvedIcon)

  const accessibleLabel = label ?? id
  const style = { height: size, width: size }

  if (runtimeRender?.kind === "image") {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- plugin data:/public URL icon, next/image cannot optimize arbitrary runtime data URLs in static export
      <img
        src={runtimeRender.src}
        alt={decorative ? "" : accessibleLabel}
        aria-hidden={decorative || undefined}
        height={size}
        width={size}
        className={cn(
          "inline-block shrink-0 rounded-sm bg-white object-contain p-[0.12em] ring-1 ring-black/10",
          className
        )}
        style={style}
      />
    )
  }

  if (runtimeRender?.kind === "lucide") {
    const Lucide = resolveIcon(runtimeRender.name)
    if (Lucide) {
      return (
        <span
          role={decorative ? undefined : "img"}
          aria-hidden={decorative || undefined}
          aria-label={decorative ? undefined : accessibleLabel}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-sm bg-muted text-foreground ring-1 ring-border/70",
            className
          )}
          style={style}
        >
          {createElement(Lucide, { className: "size-[65%]" })}
        </span>
      )
    }
  }

  const asset = brandIconAsset(id) ?? (fallbackId ? brandIconAsset(fallbackId) : null)

  if (!asset) {
    return (
      <span
        role={decorative ? undefined : "img"}
        aria-hidden={decorative || undefined}
        aria-label={decorative ? undefined : accessibleLabel}
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-sm bg-muted text-[0.52em] font-semibold uppercase leading-none text-muted-foreground ring-1 ring-border/70",
          className
        )}
        style={style}
      >
        {fallbackLetter(fallback ?? accessibleLabel)}
      </span>
    )
  }

  return (
    // A white tile keeps monochrome brand marks legible in both themes while
    // preserving the vendor-provided colors for multicolor marks.
    <Image
      src={asset.src}
      alt={decorative ? "" : accessibleLabel}
      aria-hidden={decorative || undefined}
      height={size}
      width={size}
      className={cn(
        "inline-block shrink-0 rounded-sm bg-white object-contain p-[0.12em] ring-1 ring-black/10",
        className
      )}
      style={style}
    />
  )
}
