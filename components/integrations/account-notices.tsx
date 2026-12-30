"use client"

import {
  CircleAlertIcon,
  CirclePauseIcon,
  FingerprintIcon,
  HourglassIcon,
  LoaderCircleIcon,
  UnplugIcon,
  type LucideIcon,
} from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type {
  IntegrationAccountGroup,
  IntegrationAccountLane,
} from "@/lib/integrations/account-groups"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_PLUGIN_ID,
  isUnverifiedGithubAccount,
} from "@/lib/integrations/github-account"
import { missingGithubPermissions } from "@/lib/integrations/github-app-permissions"
import { cn } from "@/lib/utils"

import type { ShownCondition } from "./account-condition"
import { useTokenText } from "./token-text"

const GITHUB_REASONS = {
  installation_revoked: "installationRevoked",
  installation_suspended: "installationSuspended",
  permissions_missing: "permissionsMissing",
} as const
const CONNECTION_REASONS = {
  "consumer-grant-required": "grantRequired",
  "connection-revision-changed": "revisionChanged",
  "connection-unavailable": "unavailable",
} as const

const TONE = {
  bad: "bg-destructive/8 [--tone:var(--destructive)]",
  wait: "bg-warning/12 [--tone:var(--warning-ink)]",
  info: "bg-info/10 [--tone:var(--info-ink)]",
  quiet: "bg-foreground/5 [--tone:var(--muted-foreground)]",
} as const

export interface AccountNoticesProps {
  group: IntegrationAccountGroup
  condition: ShownCondition
  lanes: IntegrationAccountLane[]
  /** Each is absent where a person cannot do it from here. */
  onReplaceToken?: (keyId: string) => void
  onAddToken?: () => void
  onSignIn?: () => void
  onCheck?: () => void
  onResume?: () => void
  asking: boolean
}

/** What keeps the account from working, what stopped, and the way out. */
export function AccountNotices({
  group,
  condition,
  lanes,
  onReplaceToken,
  onAddToken,
  onSignIn,
  onCheck,
  onResume,
  asking,
}: AccountNoticesProps) {
  const t = useTranslations("integrations")
  const text = useTokenText()
  const format = useFormatter()
  const { account, connection } = group
  const isApp = account.providerId === GITHUB_APP_PROVIDER_ID

  switch (condition.kind) {
    case "removing":
      return (
        <Notice tone="quiet" icon={LoaderCircleIcon} spin title={t("condition.removing")}>
          {t("accounts.removal.continuing")}
        </Notice>
      )
    case "paused":
      return (
        <Notice
          tone="quiet"
          icon={CirclePauseIcon}
          title={t("notice.paused.title")}
          action={onResume && { label: t("board.resume"), onClick: onResume }}
        >
          {t("notice.paused.body")}
        </Notice>
      )
    case "checking":
      return (
        <Notice
          tone="info"
          icon={FingerprintIcon}
          title={t(isApp ? "notice.moving.title" : "notice.checking.title")}
        >
          {t(isApp ? "notice.moving.body" : "notice.checking.body")}
        </Notice>
      )
    case "unclear":
      return (
        <Notice
          tone="wait"
          icon={CircleAlertIcon}
          title={t("notice.unclear.title")}
          action={
            onCheck && { label: t("notice.unclear.action"), onClick: onCheck, disabled: asking }
          }
        >
          {t("notice.unclear.body")}
        </Notice>
      )
    case "no-token":
      return (
        <Notice
          tone="bad"
          icon={UnplugIcon}
          title={t("notice.noToken.title")}
          action={onAddToken && { label: t("board.addFirstToken"), onClick: onAddToken }}
        >
          {t("notice.noToken.body")}
        </Notice>
      )
    case "waiting":
      return (
        <Notice
          tone="wait"
          icon={HourglassIcon}
          title={t("notice.waiting.title", {
            time: format.dateTime(new Date(condition.until), { timeStyle: "short" }),
          })}
        >
          {t(isApp ? "notice.waiting.bodyApp" : "notice.waiting.body")}
        </Notice>
      )
    case "refused":
      if (connection)
        return lanes
          .filter((lane) => lane.state === "refused")
          .map((lane) => {
            const key = lane.key!
            const stopped = text.listed(lane.uses.map(text.consumerName))
            return (
              <Notice
                key={lane.id}
                tone="bad"
                icon={UnplugIcon}
                title={
                  isApp
                    ? t("notice.keyRefused.title")
                    : key.reach.kind === "all"
                      ? t("notice.tokenRefused.titleAll")
                      : t("notice.tokenRefused.title", {
                          token: text.tokenName(key, connection.accountLabel),
                        })
                }
                action={
                  onReplaceToken && {
                    label: t(isApp ? "token.replaceKey" : "token.replace"),
                    onClick: () => onReplaceToken(lane.id),
                  }
                }
              >
                {isApp
                  ? stopped
                    ? t("notice.keyRefused.stopped", { uses: stopped })
                    : t("notice.keyRefused.idle")
                  : stopped
                    ? t("notice.tokenRefused.stopped", { uses: stopped })
                    : t("notice.tokenRefused.idle")}
              </Notice>
            )
          })
      if (isUnverifiedGithubAccount(account))
        return (
          <Notice
            tone="bad"
            icon={UnplugIcon}
            title={t("notice.signInAgain.title", { account: account.label })}
            action={onSignIn && { label: t("notice.signInAgain.action"), onClick: onSignIn }}
          >
            {t(isApp ? "notice.signInAgain.bodyApp" : "notice.signInAgain.body")}
          </Notice>
        )
      return (
        <Notice tone="bad" icon={UnplugIcon} title={t("notice.reconnect.title")}>
          {reason() ?? t("notice.reconnect.body")}
        </Notice>
      )
    case "attention":
      return (
        <Notice
          tone="wait"
          icon={CircleAlertIcon}
          title={t("notice.attention.title")}
          action={onCheck && { label: t("token.check"), onClick: onCheck, disabled: asking }}
        >
          {reason() ?? t("notice.attention.body")}
          {missingPermissions()}
        </Notice>
      )
    default:
      return null
  }

  /** What the service said, in the words this page has for it, or in its own. */
  function reason(): string | undefined {
    const code = account.installation
      ? (`installation_${account.installation}` as const)
      : account.status?.code
    if (!code) return account.status?.message
    const github = GITHUB_REASONS[code as keyof typeof GITHUB_REASONS]
    if (account.pluginId === GITHUB_PLUGIN_ID && github)
      return t(`accounts.statusMessages.${github}`)
    const connected = CONNECTION_REASONS[code as keyof typeof CONNECTION_REASONS]
    return connected ? t(`accounts.connectionReasons.${connected}`) : account.status?.message
  }

  function missingPermissions(): React.ReactNode {
    const { requiredPermissions = [], grantedPermissions = [] } = account.status ?? {}
    const missing = isApp
      ? missingGithubPermissions(requiredPermissions, grantedPermissions)
      : requiredPermissions.filter((name) => !grantedPermissions.includes(name))
    if (!missing.length) return null
    return (
      <span className="block [overflow-wrap:anywhere]">
        {t("notice.missingPermissions", { permissions: missing.join(", ") })}
      </span>
    )
  }
}

function Notice({
  tone,
  icon: Icon,
  spin,
  title,
  action,
  children,
}: {
  tone: keyof typeof TONE
  icon: LucideIcon
  spin?: boolean
  title: string
  action?: { label: string; onClick: () => void; disabled?: boolean }
  children: React.ReactNode
}) {
  return (
    <div
      role={tone === "bad" ? "alert" : "status"}
      className={cn(
        "flex animate-in flex-wrap items-start gap-x-3 gap-y-2.5 rounded-xl px-3.5 py-3 duration-300 fade-in slide-in-from-top-1.5",
        TONE[tone]
      )}
    >
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-[1.125rem] shrink-0 text-(--tone)", spin && "animate-spin")}
      />
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-sm font-semibold">{title}</p>
        <p className="mt-0.5 text-[13px] leading-relaxed text-pretty text-foreground/75">
          {children}
        </p>
      </div>
      {action && (
        <Button size="sm" disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}
