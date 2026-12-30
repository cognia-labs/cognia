"use client"

import { useId, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import {
  ChevronDownIcon,
  CircleCheckIcon,
  EyeIcon,
  PencilIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import {
  authorizeIntegrationConnection,
  readConnectionAccess,
} from "@/lib/integrations/connect-account"
import {
  readGithubAccess,
  setGithubAccess,
  type GithubAccess,
} from "@/lib/integrations/github-access"
import { pluginDisplayName } from "@/lib/selection/plugin-catalog"
import { cn } from "@/lib/utils"

import { GithubAccessDialog } from "./github-access-dialog"
import {
  integrationEntryOf,
  useIntegrationLabels,
  type IntegrationEntry,
} from "./integration-labels"

type Risk = "read" | "write" | "destructive"
const RISKS = ["read", "write", "destructive"] as const
const ICON: Record<Risk, LucideIcon> = {
  read: EyeIcon,
  write: PencilIcon,
  destructive: TriangleAlertIcon,
}
/** Each level holds the ones before it. */
const LEVELS = [undefined, "read", "write", "full"] as const
const LEVEL_OF: Record<Risk, GithubAccess> = { read: "read", write: "write", destructive: "full" }
const BELOW = { read: undefined, write: "read", destructive: "write" } as const

export interface AccountPermissionsProps {
  group: IntegrationAccountGroup
  entries: readonly IntegrationEntry[]
  /** Whether permissions can be changed on this device. */
  canChange: boolean
}

/** What each plugin behind the account may do with it. */
export function AccountPermissions({ group, entries, canChange }: AccountPermissionsProps) {
  const owners = new Map<string, IntegrationAccountRow[]>()
  for (const row of group.rows) {
    const key = `${row.pluginId}:${row.integrationId}`
    owners.set(key, [...(owners.get(key) ?? []), row])
  }
  return [...owners].map(([key, rows]) => (
    <PluginPermissions
      key={key}
      rows={rows}
      account={group.account.label}
      isPerson={!!group.connection}
      entry={integrationEntryOf(entries, rows[0])}
      named={owners.size > 1}
      canChange={canChange}
    />
  ))
}

function PluginPermissions({
  rows,
  account,
  isPerson,
  entry,
  named,
  canChange,
}: {
  rows: IntegrationAccountRow[]
  account: string
  /** The account is a GitHub person, whose access is decided here. */
  isPerson: boolean
  entry: IntegrationEntry | undefined
  named: boolean
  canChange: boolean
}) {
  const t = useTranslations("integrations.access")
  const labels = useIntegrationLabels()
  const heading = useId()
  const [asked, setAsked] = useState<"write" | "full">()
  const [busy, setBusy] = useState(false)
  // The rows are the same person's, so the widest decision is what may happen.
  const access = useLiveQuery(async () => {
    if (!isPerson) return undefined
    const levels = await Promise.all(rows.map((row) => readGithubAccess(row)))
    return levels.reduce<GithubAccess | undefined>(
      (widest, level) => (LEVELS.indexOf(level) > LEVELS.indexOf(widest) ? level : widest),
      undefined
    )
  }, [rows, isPerson])
  const plugin = pluginDisplayName(rows[0].pluginId)
  const definition = entry?.definition
  const connects = definition?.authStrategies.find(({ type }) => type === "connection")
  const connectionAccess = useLiveQuery(async () => {
    if (!connects || !definition) return undefined
    const decided = await Promise.all(rows.map((row) => readConnectionAccess(row, definition)))
    return {
      read: decided.every(({ read }) => read),
      write: decided.every(({ write }) => write),
    }
  }, [rows, connects, definition])
  if (!definition)
    return isPerson ? (
      <Section id={heading} title={t("title")}>
        <p className="text-[13px] text-muted-foreground">{t("unavailable", { plugin })}</p>
      </Section>
    ) : null

  const names = (risk: Risk) =>
    definition.actions
      .filter((action) => action.risk === risk)
      .map((action) => labels.action(action, action.id))

  async function decide(level: GithubAccess, done: string) {
    setBusy(true)
    try {
      for (const row of rows) await setGithubAccess(row, level)
      toast.success(done)
      setAsked(undefined)
    } catch {
      toast.error(t("result.failed"))
    } finally {
      setBusy(false)
    }
  }

  async function authorize(wanted: "read" | "write") {
    setBusy(true)
    try {
      for (const row of rows)
        await authorizeIntegrationConnection({
          pluginId: row.pluginId,
          definition: definition!,
          access: wanted,
          expectedRef: row.connectionId,
        })
      toast.success(t(wanted === "write" ? "result.allowed" : "result.reading"))
    } catch {
      toast.error(t("result.failed"))
    } finally {
      setBusy(false)
    }
  }

  const has = (risk: Risk) => LEVELS.indexOf(access) >= LEVELS.indexOf(LEVEL_OF[risk])

  function control(risk: Risk): React.ReactNode {
    if (isPerson) {
      const on = has(risk)
      const below = BELOW[risk]
      return (
        <>
          <Granted
            on={on}
            text={t(risk === "read" ? (on ? "on" : "off") : on ? "granted" : "off")}
          />
          {canChange &&
            (on ? (
              below && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t("withdrawTarget", { access: t(risk) })}
                  onClick={() => void decide(below, t("result.withdrawn"))}
                >
                  {t("withdraw")}
                </Button>
              )
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={t("allowTarget", { access: t(risk) })}
                onClick={() =>
                  risk === "read"
                    ? void decide("read", t("result.reading"))
                    : setAsked(risk === "write" ? "write" : "full")
                }
              >
                {t(risk === "read" ? "allowRead" : risk === "write" ? "allowWrite" : "allow")}
              </Button>
            ))}
        </>
      )
    }
    if (!connects || risk === "destructive" || !connectionAccess) return null
    const on = connectionAccess[risk]
    return (
      <>
        <Granted on={on} text={t(on ? (risk === "read" ? "on" : "granted") : "off")} />
        {!on && canChange && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-label={t("allowTarget", { access: t(risk) })}
            onClick={() => void authorize(risk)}
          >
            {t(risk === "read" ? "allowRead" : "allowWrite")}
          </Button>
        )}
      </>
    )
  }

  return (
    <Section id={heading} title={named ? t("titleFor", { plugin }) : t("title")}>
      <ul className="divide-y divide-foreground/6">
        {RISKS.map((risk) => {
          const actions = names(risk)
          return actions.length > 0 || (risk !== "destructive" && connects) ? (
            <PermissionRow key={risk} risk={risk} actions={actions}>
              {control(risk)}
            </PermissionRow>
          ) : null
        })}
      </ul>
      {!!definition.limitations?.length && (
        <ul className="grid gap-1 pt-2 text-xs leading-relaxed text-pretty text-muted-foreground">
          {definition.limitations.map((limitation) => (
            <Limitation key={limitation} limitation={limitation} />
          ))}
        </ul>
      )}
      {asked && (
        <GithubAccessDialog
          plugin={plugin}
          account={account}
          access={access}
          asked={asked}
          writes={names("write")}
          destructive={names("destructive")}
          onClose={() => setAsked(undefined)}
          onAllow={(level) => decide(level, t("result.allowed"))}
        />
      )}
    </Section>
  )
}

const LIMITATIONS = [
  "audioReceive",
  "audioSend",
  "nativePushNotifications",
  "recurrenceExceptionEditing",
] as const

/** What the plugin says it leaves out. One this version has no words for keeps its own. */
function Limitation({ limitation }: { limitation: string }) {
  const t = useTranslations("integrations.limitations")
  const known = LIMITATIONS.find((name) => name === limitation)
  return <li>{known ? t(known) : limitation}</li>
}

function Granted({ on, text }: { on: boolean; text: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[13px] whitespace-nowrap text-muted-foreground">
      {on && (
        <CircleCheckIcon
          aria-hidden
          className="size-4 animate-in text-success-ink zoom-in-50 fade-in duration-300"
        />
      )}
      {text}
    </span>
  )
}

/** One kind of action: a few names, and all of them on request. */
function PermissionRow({
  risk,
  actions,
  children,
}: {
  risk: Risk
  actions: string[]
  children: React.ReactNode
}) {
  const t = useTranslations("integrations.access")
  const format = useFormatter()
  const list = useId()
  const [open, setOpen] = useState(false)
  const Icon = ICON[risk]
  const shown = actions.slice(0, 3)
  const summary =
    actions.length > shown.length
      ? t("items", {
          first: shown.join(t("separator")),
          count: actions.length,
          rest: actions.length - shown.length,
        })
      : format.list(shown, { type: "conjunction" })
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Icon
          aria-hidden
          className={cn(
            "size-[1.125rem] shrink-0 text-muted-foreground",
            risk === "destructive" && "text-destructive"
          )}
        />
        <div className="min-w-0 flex-1 basis-52">
          <p className="text-sm font-medium">{t(risk)}</p>
          {actions.length > 0 && (
            <p className="text-[13px] text-pretty [overflow-wrap:anywhere] text-muted-foreground">
              {risk === "read" ? summary : t("approved", { items: summary })}
            </p>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {children}
          {actions.length > shown.length && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("showAll")}
              aria-expanded={open}
              aria-controls={list}
              onClick={() => setOpen(!open)}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("transition-transform duration-200", open && "rotate-180")}
              />
            </Button>
          )}
        </div>
      </div>
      {open && (
        <ul
          id={list}
          className="mt-2 grid gap-x-4 gap-y-1 pl-[1.875rem] text-[13px] text-muted-foreground sm:grid-cols-2"
        >
          {actions.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
      )}
    </li>
  )
}

/** The rows under the board share one quiet heading style. */
export function Section({
  id,
  title,
  children,
}: {
  id: string
  title: string
  children: React.ReactNode
}) {
  return (
    <section aria-labelledby={id} className="pt-6">
      <h3 id={id} className="mb-1 text-sm font-semibold">
        {title}
      </h3>
      {children}
    </section>
  )
}
