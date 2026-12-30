"use client"

import { useRef } from "react"
import { KeyRoundIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import {
  GITHUB_APP_PROVIDER_ID,
  isUnverifiedGithubAccount,
} from "@/lib/integrations/github-account"
import { cn } from "@/lib/utils"

import { AccountAvatar } from "./account-avatar"
import { ConditionMark, useConditionText } from "./account-condition"
import { integrationEntryOf, type IntegrationEntry } from "./integration-labels"
import type { ShownAccount } from "./use-integration-accounts"

export interface AccountListProps {
  accounts: ShownAccount[]
  entries: readonly IntegrationEntry[]
  selectedId: string | undefined
  onSelect: (accountId: string) => void
  /** GitHub credentials no account uses; the row stays away at zero. */
  stranded: number
  onShowStranded: () => void
}

/** Every connected account, under the service it belongs to. */
export function AccountList({
  accounts,
  entries,
  selectedId,
  onSelect,
  stranded,
  onShowStranded,
}: AccountListProps) {
  const t = useTranslations("integrations")
  const conditionText = useConditionText()
  const list = useRef<HTMLDivElement>(null)
  const pill = useRef<HTMLSpanElement>(null)

  const services = new Map<string, { label: string; icon?: string; accounts: ShownAccount[] }>()
  for (const shown of accounts) {
    const { account } = shown.group
    const definition = integrationEntryOf(entries, account)?.definition
    const service = services.get(account.integrationId) ?? {
      label: definition?.label ?? account.integrationId,
      icon: definition?.icon,
      accounts: [],
    }
    service.accounts.push(shown)
    services.set(account.integrationId, service)
  }

  useIsomorphicLayoutEffect(() => {
    const row = list.current?.querySelector<HTMLElement>("[aria-current=true]")
    if (!pill.current) return
    pill.current.hidden = !row
    if (!row) return
    pill.current.style.transform = `translateY(${row.offsetTop}px)`
    pill.current.style.height = `${row.offsetHeight}px`
  })

  function about({ group, condition }: ShownAccount): string {
    if (condition.kind === "refused" || condition.kind === "no-token")
      return conditionText(condition, group)
    if (group.account.providerId === GITHUB_APP_PROVIDER_ID) return t("token.format.app")
    if (group.connection) return t("list.tokens", { count: group.connection.keys.length })
    if (isUnverifiedGithubAccount(group.account)) return t("list.unconfirmed")
    return conditionText(condition, group)
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto px-2.5 py-3.5">
      <nav ref={list} aria-label={t("list.label")} className="relative">
        <span
          ref={pill}
          aria-hidden
          hidden
          className="absolute inset-x-0 top-0 rounded-lg bg-accent transition-[transform,height] duration-(--duration-spring-drag) ease-spring-drag"
        />
        {[...services].map(([id, service]) => (
          <div key={id} role="group" aria-label={service.label} className="pb-2">
            <p aria-hidden className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
              {service.label}
            </p>
            {service.accounts.map((shown) => {
              const { group, condition } = shown
              const selected = group.id === selectedId
              const summary = about(shown)
              const state = conditionText(condition, group)
              const alarming = condition.kind === "refused" || condition.kind === "no-token"
              return (
                <button
                  key={group.id}
                  type="button"
                  aria-current={selected || undefined}
                  onClick={() => onSelect(group.id)}
                  className={cn(
                    "relative flex min-h-14 w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    !selected && "hover:bg-accent/55"
                  )}
                >
                  <AccountAvatar group={group} icon={service.icon} size={34} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {group.account.label}
                    </span>
                    <span
                      className={cn(
                        "block truncate text-xs text-muted-foreground",
                        alarming && "text-destructive"
                      )}
                    >
                      {summary}
                    </span>
                  </span>
                  <ConditionMark condition={condition} text="">
                    {/* Not twice for who hears the row instead of seeing it. */}
                    <span className="sr-only">{summary === state ? null : state}</span>
                  </ConditionMark>
                </button>
              )
            })}
          </div>
        ))}
      </nav>
      {stranded > 0 && (
        <button
          type="button"
          onClick={onShowStranded}
          className="mt-auto flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <KeyRoundIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          {t("list.stranded", { count: stranded })}
        </button>
      )}
    </div>
  )
}
