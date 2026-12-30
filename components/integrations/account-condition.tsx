"use client"

import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  HourglassIcon,
  LoaderCircleIcon,
  UnplugIcon,
  type LucideIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"

import type {
  IntegrationAccountCondition,
  IntegrationAccountGroup,
} from "@/lib/integrations/account-groups"
import { GITHUB_APP_PROVIDER_ID } from "@/lib/integrations/github-account"
import { cn } from "@/lib/utils"

export type ShownCondition = IntegrationAccountCondition | { kind: "removing" }

const LOOK: Record<ShownCondition["kind"], { icon: LucideIcon; tone: string; spin?: true }> = {
  ok: { icon: CircleCheckIcon, tone: "text-success-ink" },
  refused: { icon: UnplugIcon, tone: "text-destructive" },
  "no-token": { icon: UnplugIcon, tone: "text-destructive" },
  waiting: { icon: HourglassIcon, tone: "text-warning-ink" },
  attention: { icon: CircleAlertIcon, tone: "text-warning-ink" },
  unclear: { icon: CircleAlertIcon, tone: "text-warning-ink" },
  checking: { icon: LoaderCircleIcon, tone: "text-muted-foreground", spin: true },
  removing: { icon: LoaderCircleIcon, tone: "text-muted-foreground", spin: true },
  paused: { icon: CirclePauseIcon, tone: "text-muted-foreground" },
  unknown: { icon: CircleDashedIcon, tone: "text-muted-foreground" },
}

const NAME = {
  ok: "ok",
  "no-token": "noToken",
  waiting: "waiting",
  attention: "attention",
  unclear: "unclear",
  checking: "checking",
  removing: "removing",
  paused: "paused",
  unknown: "unknown",
} as const

export function useConditionText() {
  const t = useTranslations("integrations.condition")
  return (
    condition: ShownCondition,
    { connection }: Pick<IntegrationAccountGroup, "connection">
  ) =>
    condition.kind === "refused"
      ? !connection
        ? t("signedOut")
        : connection.providerId === GITHUB_APP_PROVIDER_ID
          ? t("keyRefused")
          : t("tokensRefused", { count: condition.count })
      : t(NAME[condition.kind])
}

/** The account's state as a mark, with its words beside it or for assistive tech only. */
export function ConditionMark({
  condition,
  text,
  className,
  children,
}: {
  condition: ShownCondition
  text: string
  className?: string
  /** Replaces the words on screen, such as a countdown. */
  children?: React.ReactNode
}) {
  const { icon: Icon, tone, spin } = LOOK[condition.kind]
  const alarming = condition.kind === "refused" || condition.kind === "no-token"
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", className)}>
      <Icon aria-hidden className={cn("size-4 shrink-0", tone, spin && "animate-spin")} />
      {children ?? <span className={alarming ? "text-destructive" : undefined}>{text}</span>}
    </span>
  )
}
