"use client"

/**
 * Live identity header card for the mobile `/me` hub.
 *
 * Separates two distinct identities that used to be conflated (G1 / G9):
 * 1. **Cognia cloud account** (primary header, links to `/me/cloud-account`) —
 *    reads real cloud identity via `loadOrgSwitchSnapshot` for the active local
 *    profile so a signed-in Cognia user or unpaired local profile is never
 *    mislabelled as "No Anthropic account active".
 * 2. **Model subscription** (optional secondary strip, links to
 *    `/me/subscription`) — shown only when an active Anthropic subscription
 *    credential exists, explicitly labelled as a model subscription with its
 *    plan and 5h/7d quota bars.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ChevronRightIcon, SparklesIcon, UserRoundIcon } from "lucide-react"

import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { subscribeDeploymentSource } from "@/lib/identity/deployment-source"
import { loadOrgSwitchSnapshot, type OrgSwitchSnapshot } from "@/lib/identity/org-switch"
import { useUserProfile } from "@/lib/profile/use-user-profile"
import { useActiveAnthropicCredential, useAnthropicUsage } from "@/lib/subscription/anthropic/hooks"
import { deterministicColor, initials } from "@/lib/ui/avatar"
import { cn } from "@/lib/utils"
import { selectActiveAccount, useAccountStore } from "@/stores/account/account-store"

export interface AccountCardDeps {
  loadSnapshot?: (localAccountId: string) => Promise<OrgSwitchSnapshot>
}

export interface AccountCardProps {
  className?: string
  /** Optional seam for Storybook and unit tests. Production omits this. */
  deps?: AccountCardDeps
}

function formatResetAt(resetAt: number | undefined, now: number): string | null {
  if (!resetAt || now === 0) return null
  const delta = resetAt - now
  if (delta <= 0) return null
  const hours = Math.floor(delta / 3_600_000)
  const minutes = Math.floor((delta % 3_600_000) / 60_000)
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    return `${days}d`
  }
  if (hours >= 1) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

function UsageRow({
  label,
  utilization,
  resetAt,
  resetLabel,
  now,
}: {
  label: string
  utilization: number | null
  resetAt: number | undefined
  resetLabel: string
  now: number
}) {
  if (utilization === null) return null
  const pct = Math.round(Math.max(0, Math.min(1, utilization)) * 100)
  const reset = formatResetAt(resetAt, now)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground">
          {pct}%{reset ? ` · ${resetLabel.replace("{remaining}", reset)}` : ""}
        </span>
      </div>
      <Progress value={pct} className="h-1.5" aria-label={label} />
    </div>
  )
}

export function AccountCard({ className, deps = {} }: AccountCardProps) {
  const t = useTranslations("mobile.me.account")
  const tProfile = useTranslations("mobile.me.profile")
  const { activeAccountId, credential } = useActiveAnthropicCredential()
  const { resolvedDisplayName, resolvedAvatarUrl } = useUserProfile()
  const { latest } = useAnthropicUsage(activeAccountId, 1)
  const activeAccount = useAccountStore(selectActiveAccount)
  const servedAccountId = useAccountStore(
    (state) => state.unlockedAccountId ?? state.activeAccountId
  )

  const [snapshotState, setSnapshotState] = useState<{
    accountId: string
    snapshot: OrgSwitchSnapshot
  } | null>(null)
  const [cloudLoading, setCloudLoading] = useState(Boolean(servedAccountId))
  const [now, setNow] = useState(0)
  const requestRef = useRef(0)
  const depsRef = useRef(deps)
  useEffect(() => {
    depsRef.current = deps
  })

  useEffect(() => {
    const update = () => setNow(Date.now())
    const initial = setTimeout(update, 0)
    const interval = setInterval(update, 60_000)
    return () => {
      clearTimeout(initial)
      clearInterval(interval)
    }
  }, [])

  const loadCloud = useCallback(async () => {
    if (!servedAccountId) {
      setCloudLoading(false)
      return
    }
    const accountId = servedAccountId
    const req = ++requestRef.current
    try {
      const snapshot = await (depsRef.current.loadSnapshot ?? loadOrgSwitchSnapshot)(accountId)
      if (req !== requestRef.current) return
      setSnapshotState({ accountId, snapshot })
    } catch {
      if (req !== requestRef.current) return
      setSnapshotState(null)
    } finally {
      if (req === requestRef.current) setCloudLoading(false)
    }
  }, [servedAccountId])

  useEffect(() => {
    queueMicrotask(() => void loadCloud())
    const reload = () => void loadCloud()
    const offScope = subscribeAccountScopeChanged(reload)
    const offDeployment = subscribeDeploymentSource(reload)
    return () => {
      offScope()
      offDeployment()
      requestRef.current += 1
    }
  }, [loadCloud])

  const snapshot =
    snapshotState && snapshotState.accountId === servedAccountId ? snapshotState.snapshot : null
  const cloudState = snapshot?.state ?? null
  const cloudActive = cloudState?.status === "active"
  const cloudOfficial = snapshot?.discovery.status === "official"
  const cloudOrgName =
    cloudActive && cloudState.identity.orgId
      ? (snapshot?.memberships?.find((m) => m.orgId === cloudState.identity.orgId)?.orgName ?? null)
      : null

  const cloudDisplayName = cloudActive
    ? (cloudState.identity.displayName ?? cloudState.identity.email ?? null)
    : null
  const cloudEmail = cloudActive ? (cloudState.identity.email ?? null) : null
  const resolvedName =
    resolvedDisplayName ?? cloudDisplayName ?? activeAccount?.displayName ?? null
  const displayName = resolvedName ?? tProfile("fallbackName")

  const cloudBadge = (() => {
    if (cloudActive) {
      return {
        label: cloudOfficial ? t("cloudBadgeOfficial") : t("cloudBadgeSelfHosted"),
        tone: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
        dot: "bg-emerald-500",
      }
    }
    if (cloudState?.status === "reauth-required" || cloudState?.status === "error") {
      return {
        label: t("cloudBadgeReauth"),
        tone: "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
        dot: "bg-amber-500",
      }
    }
    if (cloudState?.status === "offline") {
      return {
        label: t("cloudBadgeOffline"),
        tone: "border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300",
        dot: "bg-sky-500",
      }
    }
    return {
      label: t("cloudBadgeLocal"),
      tone: "border-border/80 bg-muted/40 text-muted-foreground",
      dot: "bg-muted-foreground/50",
    }
  })()

  const cloudSubtitle = cloudActive
    ? [cloudEmail, cloudOrgName].filter(Boolean).join(" · ") || cloudBadge.label
    : cloudState?.status === "reauth-required" || cloudState?.status === "error"
      ? t("cloudReauthHint")
      : cloudState?.status === "offline"
        ? t("cloudOfflineHint")
        : t("cloudSignedOutHint")

  const planLabel = credential?.plan ? credential.plan.toUpperCase() : null
  const fiveHour = latest?.fiveHour ?? null
  const sevenDay = latest?.sevenDay ?? null

  return (
    <Card className={cn("overflow-hidden p-0", className)} data-testid="account-card">
      <CardContent className="flex flex-col p-0">
        {/* Primary Cognia Cloud & Local Profile Identity Header */}
        <Link
          href="/me/cloud-account"
          aria-label={t("cloudManageAria")}
          data-testid="account-card-cloud-link"
          className="flex items-center gap-3 px-3.5 py-3.5 transition-colors active:bg-muted/50"
        >
          <Avatar className="size-12 shrink-0">
            {resolvedAvatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- avatar is a small data: URL, not an optimizable remote asset
              <img
                src={resolvedAvatarUrl}
                alt=""
                className="size-full object-cover"
                data-testid="account-card-avatar-img"
              />
            ) : resolvedName ? (
              <AvatarFallback
                style={{ backgroundColor: deterministicColor(displayName) }}
                className="text-base text-white"
              >
                {initials(displayName)}
              </AvatarFallback>
            ) : (
              // No name yet: a person glyph, not initials of localized fallback text.
              <AvatarFallback
                className="bg-muted text-muted-foreground"
                data-testid="account-card-avatar-placeholder"
              >
                <UserRoundIcon className="size-6" aria-hidden />
              </AvatarFallback>
            )}
          </Avatar>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold" data-testid="account-card-name">
                {displayName}
              </span>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium",
                  cloudBadge.tone
                )}
                data-testid="account-card-cloud-status"
              >
                <span className={cn("size-1.5 rounded-full", cloudBadge.dot)} aria-hidden="true" />
                {cloudBadge.label}
              </span>
            </div>
            {cloudLoading ? (
              <Skeleton className="mt-1.5 h-3 w-36" />
            ) : (
              <p
                className="mt-0.5 truncate text-xs text-muted-foreground"
                data-testid={cloudEmail ? "account-card-email" : "account-card-cloud-hint"}
              >
                {cloudSubtitle}
              </p>
            )}
          </div>

          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground/70" aria-hidden />
        </Link>

        {/* Secondary Separated Model Subscription Strip (only when active) */}
        {credential ? (
          <Link
            href="/me/subscription"
            aria-label={t("modelSubscriptionAria")}
            data-testid="account-card-subscription"
            className="flex flex-col gap-2 border-t border-border/70 bg-muted/20 px-3.5 py-2.5 transition-colors active:bg-muted/50"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs">
                <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="font-medium text-foreground">{t("modelSubscriptionLabel")}</span>
                {planLabel ? (
                  <Badge variant="outline" className="text-[10px]" data-testid="account-card-plan">
                    {planLabel}
                  </Badge>
                ) : null}
              </div>
              {credential.email ? (
                <span
                  className="max-w-[160px] truncate text-[11px] text-muted-foreground"
                  data-testid="account-card-subscription-email"
                >
                  {credential.email}
                </span>
              ) : null}
            </div>
            {fiveHour || sevenDay ? (
              <div className="flex flex-col gap-2">
                <UsageRow
                  label={t("fiveHourLabel")}
                  utilization={fiveHour?.utilization ?? null}
                  resetAt={fiveHour?.resetAt}
                  resetLabel={t("resetIn")}
                  now={now}
                />
                <UsageRow
                  label={t("sevenDayLabel")}
                  utilization={sevenDay?.utilization ?? null}
                  resetAt={sevenDay?.resetAt}
                  resetLabel={t("resetIn")}
                  now={now}
                />
              </div>
            ) : null}
          </Link>
        ) : null}
      </CardContent>
    </Card>
  )
}
