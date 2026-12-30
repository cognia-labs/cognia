"use client"

import { useFormatter, useNow, useTranslations } from "next-intl"

import type { AuthConnectionKey } from "@/lib/db/auth-connections"
import type { IntegrationAccountLane } from "@/lib/integrations/account-groups"
import type { IntegrationAccountUse } from "@/lib/integrations/account-consumers"
import {
  GITHUB_APP_PROVIDER_ID,
  isUnverifiedGithubAccount,
} from "@/lib/integrations/github-account"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { pluginDisplayName } from "@/lib/selection/plugin-catalog"

const DAY = 86_400_000
const MINUTE = 60_000
const SOON_DAYS = 7

/** What a token, or another credential, and its consumers are called on this page. */
export function useTokenText() {
  const t = useTranslations("integrations")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })

  /** Whose repositories the token covers: the name the person knows it by. */
  function tokenName(key: AuthConnectionKey, login: string): string {
    if (key.format === "app-key") return t("token.format.app")
    switch (key.reach.kind) {
      case "self":
        return login
      case "owner":
        return key.reach.owner
      case "all":
        return t("token.everything")
      case "unknown":
        return t("token.unstated")
    }
  }

  function tokenFormat(format: string | undefined): string {
    return format === "fine-grained"
      ? t("token.format.fineGrained")
      : format === "classic"
        ? t("token.format.classic")
        : format === "app-key"
          ? t("token.format.appSummary")
          : t("token.format.stored")
  }

  const day = (at: Date) => format.dateTime(at, { dateStyle: "medium" })
  const ago = (at: number) =>
    now.getTime() - at < MINUTE ? t("justNow") : format.relativeTime(new Date(at), now)

  function expiry(key: AuthConnectionKey): { text: string; soon: boolean } | undefined {
    if (!key.expiresAt)
      return key.format === "classic" ? { text: t("token.noExpiry"), soon: false } : undefined
    const at = new Date(key.expiresAt)
    const left = at.getTime() - now.getTime()
    if (left <= 0) return { text: t("token.expired", { date: day(at) }), soon: true }
    const midnight = (date: Date) => new Date(date).setHours(0, 0, 0, 0)
    const days = Math.round((midnight(at) - midnight(now)) / DAY)
    return days <= SOON_DAYS
      ? { text: t("token.expiresSoon", { days }), soon: true }
      : { text: t("token.expires", { date: day(at) }), soon: false }
  }

  /** The credential of an account that holds just one. */
  function onlyCredential({ account }: IntegrationAccountGroup): { name: string; about?: string } {
    if (account.providerId === GITHUB_APP_PROVIDER_ID) return { name: t("token.format.app") }
    if (isUnverifiedGithubAccount(account)) return { name: t("token.format.stored") }
    if (account.connectionId)
      return { name: t("token.format.connection"), about: t("token.format.connectionSummary") }
    return { name: t("token.format.credential") }
  }

  const consumerName = (use: IntegrationAccountUse): string =>
    use.kind === "plugin" ? pluginDisplayName(use.id) : (use.name ?? t(`uses.kind.${use.kind}`))

  function consumerDetail(
    use: IntegrationAccountUse,
    state: IntegrationAccountLane["state"]
  ): string {
    if (state === "refused") return t("uses.stopped")
    if (state !== "ok") return t("uses.held")
    const [first, ...rest] = use.repositories
    if (first)
      return rest.length
        ? t("uses.repositories", { first, count: rest.length + 1, rest: rest.length })
        : first
    return use.kind === "inbox" ? t("uses.anyRepository") : t(`uses.kind.${use.kind}`)
  }

  const listed = (names: string[]) => format.list([...new Set(names)], { type: "conjunction" })

  return {
    tokenName,
    tokenFormat,
    expiry,
    onlyCredential,
    consumerName,
    consumerDetail,
    listed,
    ago,
    day,
    now,
  }
}

export type TokenText = ReturnType<typeof useTokenText>
