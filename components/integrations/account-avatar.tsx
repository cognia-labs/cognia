"use client"

import { BrandIcon, hasBrandIcon } from "@/components/icons/brand-icon"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { cn } from "@/lib/utils"

const GITHUB_PROVIDERS = ["github-pat", "github-app"]

/** The brand mark of an integration: its declared icon, or the service in its id. */
export function integrationBrand(integrationId: string, icon?: string): string {
  const candidates = [icon, integrationId, integrationId.split(/[-_.]/)[0]]
  return candidates.find((id): id is string => !!id && hasBrandIcon(id)) ?? integrationId
}

/**
 * The five-by-five pattern GitHub gives an account without a picture. The real
 * picture would be a request to another host for every account shown.
 */
function identicon(seed: string): { hue: number; cells: [number, number][] } {
  let hash = 2166136261
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0
  const hue = [...seed].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 7)
  const cells: [number, number][] = []
  for (let x = 0; x < 3; x++)
    for (let y = 0; y < 5; y++) {
      hash = Math.imul(hash ^ (hash >>> 13), 1540483477) >>> 0
      if (hash % 100 < 54) for (const column of x === 2 ? [2] : [x, 4 - x]) cells.push([column, y])
    }
  return { hue, cells }
}

/** Decorative: the name always stands beside it. */
export function GithubIdenticon({
  login,
  square = false,
  className,
}: {
  login: string
  /** Organizations and Apps are square, people are round. */
  square?: boolean
  className?: string
}) {
  const { hue, cells } = identicon(login.toLowerCase())
  return (
    <svg
      viewBox="0 0 8 8"
      aria-hidden
      fill={`oklch(0.62 0.11 ${hue})`}
      className={cn("block", className)}
    >
      <rect width={8} height={8} rx={square ? 1.9 : 4} className="fill-foreground/7" />
      {cells.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={x + 1.5} y={y + 1.5} width={1.04} height={1.04} />
      ))}
    </svg>
  )
}

export function AccountAvatar({
  group: { account },
  icon,
  size,
  badge = false,
}: {
  group: Pick<IntegrationAccountGroup, "account">
  /** The integration's declared icon. */
  icon?: string
  size: number
  /** Adds the service's mark in the corner, where nothing else names the service. */
  badge?: boolean
}) {
  const style = { width: size, height: size }
  if (!GITHUB_PROVIDERS.includes(account.providerId))
    return (
      <BrandIcon
        id={integrationBrand(account.integrationId, icon)}
        fallback={account.label}
        size={size}
        className={size < 40 ? "rounded-control" : "rounded-stage"}
      />
    )
  return (
    <span aria-hidden className="relative block shrink-0" style={style}>
      <GithubIdenticon
        login={account.label}
        square={account.providerId === "github-app"}
        className="size-full"
      />
      {badge && (
        <span className="absolute -right-1 -bottom-1 rounded-full bg-background p-0.5">
          <BrandIcon id="github" size={Math.round(size * 0.34)} className="rounded-full" />
        </span>
      )}
    </span>
  )
}
