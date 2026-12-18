"use client"

// The declared-permission count a plugin row or card shows beside its name.
//
// A key, not a shield: the shield already says "publisher signature verified"
// (`PluginSignatureBadge`), and the two side by side read as one claim. The
// key turns amber when any declared permission is sensitive (it needs per-call
// consent by default, see `DANGEROUS_PERMISSIONS`), so a row with "4 keys, one
// of them shell" looks different from one with four harmless reads.

import { useTranslations } from "next-intl"
import { KeyRoundIcon } from "lucide-react"

import { DANGEROUS_PERMISSIONS } from "@/lib/plugin/security/permission-guard"
import { cn } from "@/lib/utils"

const SENSITIVE = new Set<string>(DANGEROUS_PERMISSIONS)

/** How many of `permissions` need per-call consent by default. */
export function countSensitivePermissions(permissions: readonly string[]): number {
  return permissions.reduce((count, permission) => count + (SENSITIVE.has(permission) ? 1 : 0), 0)
}

export interface PluginPermissionCountProps {
  permissions: readonly string[]
  /** `"compact"`: icon and number. `"label"`: icon and "N permissions". */
  variant?: "compact" | "label"
  className?: string
}

export function PluginPermissionCount({
  permissions,
  variant = "compact",
  className,
}: PluginPermissionCountProps) {
  const t = useTranslations("plugins.shared.permissionCount")
  const total = permissions.length
  if (total === 0) return null
  const sensitive = countSensitivePermissions(permissions)
  const label =
    sensitive > 0 ? t("ariaSensitive", { count: total, sensitive }) : t("aria", { count: total })

  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap text-xs tabular-nums",
        sensitive > 0 ? "text-warning-ink" : "text-muted-foreground",
        className
      )}
      data-testid="plugin-permission-count"
      data-sensitive={sensitive > 0 ? "true" : "false"}
    >
      <KeyRoundIcon className="size-3 shrink-0" aria-hidden="true" />
      <span aria-hidden="true">{variant === "label" ? t("label", { count: total }) : total}</span>
    </span>
  )
}
