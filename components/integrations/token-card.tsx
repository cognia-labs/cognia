"use client"

import { useEffect, useId, useRef, useState } from "react"
import {
  ArchiveIcon,
  BotMessageSquareIcon,
  ChevronDownIcon,
  CircleDotIcon,
  InboxIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  PuzzleIcon,
  RefreshCwIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react"
import Link from "next/link"
import { useTranslations } from "next-intl"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { AuthKeyReach } from "@/lib/db/auth-connections"
import type { IntegrationAccountUse } from "@/lib/integrations/account-consumers"
import type {
  IntegrationAccountGroup,
  IntegrationAccountLane,
} from "@/lib/integrations/account-groups"
import { GITHUB_APP_PROVIDER_ID, githubAppIdOf } from "@/lib/integrations/github-account"
import { cn } from "@/lib/utils"

import { GithubIdenticon } from "./account-avatar"
import styles from "./account-board.module.css"
import { reachOfOwner, SELF_OWNER, TokenOwnerField } from "./token-owner-field"
import { useTokenText, type TokenText } from "./token-text"

export interface TokenCardActions {
  check: () => void
  replace: () => void
  remove: () => Promise<void>
  stateOwner: (reach: AuthKeyReach) => Promise<void>
}

export interface TokenCardProps {
  group: IntegrationAccountGroup
  lane: IntegrationAccountLane
  open: boolean
  onOpenChange: (open: boolean) => void
  /** GitHub is being asked about this token right now. */
  asking: boolean
  /** Absent where tokens cannot be changed, such as a browser. */
  actions?: TokenCardActions
  arriving: boolean
}

/** One credential: what it covers, how it is doing, and what a person can do with it. */
export function TokenCard({
  group,
  lane,
  open,
  onOpenChange,
  asking,
  actions,
  arriving,
}: TokenCardProps) {
  const t = useTranslations("integrations")
  const text = useTokenText()
  const body = useId()
  const { key, state } = lane
  const only = key ? undefined : text.onlyCredential(group)
  const name = key ? text.tokenName(key, group.connection!.accountLabel) : only!.name
  const tag =
    key && key.format !== "app-key" && key.reach.kind !== "unknown"
      ? t(`token.tag.${key.reach.kind}`)
      : undefined
  const expiry = key && text.expiry(key)
  const status = asking
    ? t("token.checking")
    : state === "refused"
      ? key
        ? t("token.refusedAt", { time: text.ago(key.checkedAt) })
        : t(
            group.account.providerId === GITHUB_APP_PROVIDER_ID
              ? "token.keyMissing"
              : "token.refused"
          )
      : state === "checking"
        ? t("token.waitingForCheck")
        : state === "ok"
          ? undefined
          : t("token.held")

  return (
    <Surface
      data-token={lane.id}
      radius="stage"
      className={cn("relative border", arriving && styles.arrive)}
    >
      <span aria-hidden className={cn(styles.socket, styles.inlet)} />
      {lane.uses.length > 0 && <span aria-hidden className={cn(styles.socket, styles.outlet)} />}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={body}
        onClick={() => onOpenChange(!open)}
        className="flex min-h-[3.875rem] w-full items-center gap-2.5 rounded-stage px-3.5 py-3 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <TokenMark lane={lane} group={group} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-medium">
            <span className="[overflow-wrap:anywhere]">{name}</span>
            {tag && (
              <span className="shrink-0 text-xs font-normal text-muted-foreground">{tag}</span>
            )}
          </span>
          <span
            className={cn(
              "block text-xs leading-relaxed text-muted-foreground",
              state === "refused" && !asking && "text-destructive"
            )}
          >
            {status ?? (
              <>
                {key ? text.tokenFormat(key.format) : only!.about}
                {expiry && (
                  <>
                    {" · "}
                    <span className={expiry.soon ? "text-warning-ink" : undefined}>
                      {expiry.text}
                    </span>
                  </>
                )}
              </>
            )}
          </span>
        </span>
        {asking ? (
          <LoaderCircleIcon aria-hidden className="size-4 animate-spin text-muted-foreground" />
        ) : (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
              open && "rotate-180"
            )}
          />
        )}
      </button>
      <div id={body} className={styles.fold} data-open={open} inert={!open}>
        <div>
          <div className="px-3.5 pb-3.5 text-[13px]">
            <TokenBody
              // Closing the card takes back a half-made decision.
              key={String(open)}
              group={group}
              lane={lane}
              text={text}
              asking={asking}
              actions={actions}
            />
          </div>
        </div>
      </div>
    </Surface>
  )
}

function TokenMark({ lane: { key }, group }: Pick<TokenCardProps, "lane" | "group">) {
  if (key?.reach.kind === "self" || key?.reach.kind === "owner")
    return (
      <GithubIdenticon
        login={key.reach.kind === "owner" ? key.reach.owner : group.connection!.accountLabel}
        square={key.reach.kind === "owner"}
        className="size-7 shrink-0"
      />
    )
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground/7">
      <KeyRoundIcon aria-hidden className="size-3.5" />
    </span>
  )
}

function TokenBody({
  group,
  lane,
  text,
  asking,
  actions,
}: Pick<TokenCardProps, "group" | "lane" | "asking" | "actions"> & { text: TokenText }) {
  const t = useTranslations("integrations.token")
  const [removal, setRemoval] = useState<"asked" | "declined">()
  const [busy, setBusy] = useState(false)
  const { account, connection } = group
  const { key, state } = lane
  const refused = state === "refused"
  const isApp = account.providerId === GITHUB_APP_PROVIDER_ID

  if (removal === "asked" && actions)
    return (
      <RemovalQuestion
        uses={text.listed(lane.uses.map(text.consumerName))}
        busy={busy}
        onKeep={() => setRemoval("declined")}
        onRemove={() => {
          setBusy(true)
          void actions.remove().finally(() => setBusy(false))
        }}
      />
    )

  const facts: [string, string][] =
    key && !isApp
      ? [
          [t("facts.checked"), text.ago(key.checkedAt)],
          [
            t("facts.writes"),
            key.reach.kind === "all"
              ? t("facts.writesAll")
              : key.reach.kind === "unknown"
                ? t("facts.writesUnstated")
                : t("facts.writesOwner", { owner: text.tokenName(key, connection!.accountLabel) }),
          ],
        ]
      : [
          ...(account.status?.checkedAt
            ? [
                [t("facts.checked"), text.ago(Date.parse(account.status.checkedAt))] as [
                  string,
                  string,
                ],
              ]
            : []),
          ...(account.status?.lastSyncAt
            ? [
                [t("facts.lastSync"), text.ago(Date.parse(account.status.lastSyncAt))] as [
                  string,
                  string,
                ],
              ]
            : []),
          ...(connection && isApp
            ? [[t("facts.appId"), String(githubAppIdOf(connection))] as [string, string]]
            : []),
          ...(isApp ? [[t("facts.scope"), t("facts.installation")] as [string, string]] : []),
        ]

  return (
    <div className="grid gap-3 border-t pt-2.5">
      {facts.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1">
          {facts.map(([term, fact]) => (
            <div key={term} className="contents">
              <dt className="text-muted-foreground">{term}</dt>
              <dd className="[overflow-wrap:anywhere]">{fact}</dd>
            </div>
          ))}
        </dl>
      )}
      {isApp && <p className="text-xs text-muted-foreground">{t("facts.keyStaysHere")}</p>}
      {actions && key?.reach.kind === "unknown" && !refused && (
        <OwnerQuestion onSave={actions.stateOwner} />
      )}
      {actions && key && (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant={refused ? "default" : "outline"} onClick={actions.replace}>
            {t(isApp ? "replaceKey" : "replace")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={state === "waiting"}
            aria-disabled={asking || undefined}
            onClick={() => !asking && actions.check()}
          >
            <RefreshCwIcon aria-hidden />
            {t("check")}
          </Button>
          {/* An App has one key, so without it there is no account either. */}
          {!isApp && (
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              // Back from the question, on the button that asked it.
              autoFocus={removal === "declined"}
              onClick={() => setRemoval("asked")}
            >
              {t("remove")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function RemovalQuestion({
  uses,
  busy,
  onKeep,
  onRemove,
}: {
  uses: string
  busy: boolean
  onKeep: () => void
  onRemove: () => void
}) {
  const t = useTranslations("integrations.token")
  const keep = useRef<HTMLButtonElement>(null)
  // The button that asked is gone, and the harmless answer is the one to land on.
  useEffect(() => keep.current?.focus(), [])
  return (
    <div className="grid gap-2.5 border-t pt-2.5">
      <p className="text-pretty">{uses ? t("removal.stops", { uses }) : t("removal.idle")}</p>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="destructive" disabled={busy} onClick={onRemove}>
          {t("removal.confirm")}
        </Button>
        <Button ref={keep} size="sm" variant="ghost" disabled={busy} onClick={onKeep}>
          {t("removal.keep")}
        </Button>
      </div>
    </div>
  )
}

/** For a token of an earlier version, which was stored without asking whose it is. */
function OwnerQuestion({ onSave }: { onSave: TokenCardActions["stateOwner"] }) {
  const t = useTranslations("integrations.token.owner")
  const [owner, setOwner] = useState(SELF_OWNER)
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="grid gap-2.5 rounded-lg bg-muted/60 p-3"
      onSubmit={(event) => {
        event.preventDefault()
        const reach = reachOfOwner(owner)
        setMissing(!reach)
        if (!reach) return
        setBusy(true)
        void onSave(reach).finally(() => setBusy(false))
      }}
    >
      <TokenOwnerField
        value={owner}
        onChange={(next) => {
          setOwner(next)
          setMissing(false)
        }}
        legend={t("title")}
        hint={t("hint")}
        missing={missing}
        disabled={busy}
      />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        className="justify-self-start"
        disabled={busy}
      >
        {t("save")}
      </Button>
    </form>
  )
}

const USE_ICON: Record<IntegrationAccountUse["kind"], LucideIcon> = {
  plugin: PuzzleIcon,
  bot: BotMessageSquareIcon,
  workflow: WorkflowIcon,
  inbox: InboxIcon,
  issues: CircleDotIcon,
  backup: ArchiveIcon,
}

function hrefOf({ kind, id }: IntegrationAccountUse): string {
  switch (kind) {
    case "plugin":
      return "/plugins?section=library"
    case "bot":
      return `/bots?bot=${encodeURIComponent(id)}`
    case "workflow":
      return `/workflows/editor?id=${encodeURIComponent(id)}`
    case "inbox":
      return "/inbox"
    case "issues":
      return "/issues"
    case "backup":
      return "/settings?section=data&dataTab=backup"
  }
}

/** What one credential feeds. Each row leads to where the consumer is set up. */
export function TokenConsumers({ lane }: { lane: IntegrationAccountLane }) {
  const t = useTranslations("integrations.uses")
  const text = useTokenText()
  if (!lane.uses.length)
    return (
      <p className={cn(styles.unused, "pl-4 text-[13px] text-pretty text-muted-foreground")}>
        {t("none")}
      </p>
    )
  return (
    <ul aria-label={t("label")} className={cn(styles.uses, "flex min-w-0 flex-col gap-1")}>
      {lane.uses.map((use) => {
        const Icon = USE_ICON[use.kind]
        return (
          <li key={`${use.kind} ${use.id}`} data-use={`${use.kind} ${use.id}`} className="relative">
            <span aria-hidden className={cn(styles.socket, styles.consumerSocket)} />
            <Link
              href={hrefOf(use)}
              className="flex min-h-[2.875rem] min-w-0 items-center gap-2.5 rounded-lg py-1.5 pr-2 pl-4 transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    "block truncate text-[13px] font-medium",
                    lane.state !== "ok" && "text-muted-foreground"
                  )}
                >
                  {text.consumerName(use)}
                </span>
                <span className="block text-xs leading-normal [overflow-wrap:anywhere] text-muted-foreground">
                  {text.consumerDetail(use, lane.state)}
                </span>
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
