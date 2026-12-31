"use client"

/**
 * What the assistant does without being asked: which machine runs it, what is
 * planned next, what it can really read, which chats it answers and what the
 * pet says. It shows how each part stands and links to where that part is
 * set up. It has no setting of its own, so nothing is switched on from here.
 */

import { useState, type ReactNode } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { ListChecksIcon, Loader2Icon } from "lucide-react"

import { PetPushesSummary } from "@/components/pet/pet-pushes-summary"
import { RadarNewsPreview } from "@/components/radar/radar-news-preview"
import { RadarScheduleStatus } from "@/components/radar/radar-schedule-status"
import { SourceLastRead } from "@/components/radar/source-last-read"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { usePairedHostName } from "@/hooks/companion/use-paired-host-name"
import { useAdapterHealth } from "@/hooks/connectors/use-adapter-health"
import { useImEffectiveConfig } from "@/hooks/connectors/use-im-effective-config"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { useInboxAdapters } from "@/hooks/inbox/use-inbox-adapters"
import { imModePresetFor } from "@/lib/connectors/composition/im-mode-presets"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { getSettings } from "@/lib/db/settings"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  probeAllPersonalDataSources,
  type PersonalDataSourceHealth,
} from "@/lib/integrations/personal-sources/health-probe"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  type PersonalDataSourceId,
} from "@/lib/integrations/personal-sources/presets"
import { petSettingsHref } from "@/lib/pet/settings-panes"
import { lastSourceReads } from "@/lib/radar/source-reads"
import { isSilentMaintenanceType } from "@/lib/scheduler/maintenance-tasks"
import { pairedSchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { showScheduleOf } from "@/lib/scheduler/scheduler-host-target"
import { connectionsHref, settingsHref } from "@/lib/settings/deep-link"
import { isTauri } from "@/lib/tauri"
import {
  DEFAULT_RADAR_SETTINGS,
  RADAR_REPORT_TASK_ID,
} from "@cognia/plugin-contract/types/radar/index"
import { decideBadge } from "./adapter-health-decision"
import { AdapterHealthBadge } from "./adapter-health-badge"
import { PlatformBadge } from "./platform-badge"

/** How many planned runs are listed, out of this many read with the upkeep among them. */
const NEXT_SHOWN = 3
const NEXT_READ = 30

/** `remote`: the assistant runs on a paired Host, not on this device. */
export function AssistantReadinessSheet({ remote }: { remote: boolean }) {
  const t = useTranslations("inbox.readiness")
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs">
          <ListChecksIcon className="size-3.5" aria-hidden />
          {t("open")}
        </Button>
      </SheetTrigger>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <AssistantReadiness remote={remote} />
      </SheetContent>
    </Sheet>
  )
}

export function AssistantReadiness({ remote }: { remote: boolean }) {
  const t = useTranslations("inbox.readiness")
  const epoch = useActiveDatabaseEpoch()
  const host = usePairedHostName()
  return (
    <div className="divide-y px-4 pb-4">
      <Part title={t("runs.title")}>
        {remote ? (
          <>
            <p className="text-foreground">{host ?? t("runs.pairedHost")}</p>
            <p>{t("runs.remote")}</p>
          </>
        ) : (
          <>
            <p className="text-foreground">{t("runs.here")}</p>
            <p>{t("runs.whileRunning")}</p>
          </>
        )}
      </Part>
      <NextRuns remote={remote} epoch={epoch} />
      <Briefing remote={remote} epoch={epoch} />
      {remote ? null : <Sources epoch={epoch} />}
      <Chats />
      {!remote && isTauri() ? (
        <Part title={t("pet.title")} href={petSettingsHref("pushes")}>
          <PetPushesSummary />
        </Part>
      ) : null}
    </div>
  )
}

/** One part, with the link to where it is set up. */
function Part({
  title,
  href,
  onOpen,
  action,
  children,
}: {
  title: string
  href?: string
  onOpen?: () => void
  action?: string
  children: ReactNode
}) {
  const t = useTranslations("inbox.readiness")
  return (
    <section className="space-y-1.5 py-4 text-xs text-muted-foreground" aria-label={title}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        {href ? (
          <Link
            href={href}
            onClick={onOpen}
            className="shrink-0 underline"
            aria-label={t("changeAria", { part: title })}
          >
            {action ?? t("change")}
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function NextRuns({ remote, epoch }: { remote: boolean; epoch: number }) {
  const t = useTranslations("inbox.readiness")
  const locale = useLocale()
  const [reads, setReads] = useState(0)
  const next = useLiveQuery(async () => {
    try {
      const tasks = await (remote ? pairedSchedulerDataSource : schedulerDb).getUpcomingTasks(
        NEXT_READ
      )
      return tasks.filter((task) => !isSilentMaintenanceType(task.type)).slice(0, NEXT_SHOWN)
    } catch {
      return "unread"
    }
  }, [remote, epoch, reads])
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })
  return (
    <Part
      title={t("next.title")}
      href="/scheduler"
      onOpen={() => showScheduleOf(remote ? "paired" : "local")}
      action={t("next.all")}
    >
      {next === undefined ? (
        <Loader2Icon className="size-3.5 animate-spin" aria-label={t("loading")} />
      ) : next === "unread" ? (
        <div className="flex items-center gap-2">
          <p>{t("next.unread")}</p>
          <Button size="xs" variant="outline" onClick={() => setReads((n) => n + 1)}>
            {t("next.retry")}
          </Button>
        </div>
      ) : next.length === 0 ? (
        <p>{t("next.none")}</p>
      ) : (
        <ul className="space-y-1">
          {next.map((task) => (
            <li key={task.id} className="flex justify-between gap-3">
              <span className="min-w-0 truncate text-foreground">
                {task.id === RADAR_REPORT_TASK_ID ? t("briefing.title") : task.name}
              </span>
              <span className="shrink-0">{task.nextRunAt && format.format(task.nextRunAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Part>
  )
}

function useRadarSettings(epoch: number) {
  return useLiveQuery(
    async () => (await getSettings())?.attentionRadar ?? DEFAULT_RADAR_SETTINGS,
    [epoch]
  )
}

function Briefing({ remote, epoch }: { remote: boolean; epoch: number }) {
  const t = useTranslations("inbox.readiness")
  const radar = useRadarSettings(epoch)
  return (
    <Part title={t("briefing.title")} href={remote ? undefined : settingsHref("radar")}>
      <RadarScheduleStatus epoch={epoch} remote={remote} />
      {remote || !radar ? null : (
        <>
          <p>{t("briefing.scope", { days: radar.windowDays })}</p>
          <RadarNewsPreview key={epoch} settings={radar} />
        </>
      )}
    </Part>
  )
}

/** Every source that can be read, with what a briefing last got from it. */
function Sources({ epoch }: { epoch: number }) {
  const t = useTranslations("inbox.readiness")
  const tSource = useTranslations("settings.connections.personalSources")
  const radar = useRadarSettings(epoch)
  const reads = useLiveQuery(() => lastSourceReads(), [epoch])
  const [checking, setChecking] = useState(false)
  const [found, setFound] = useState<{
    epoch: number
    health: Record<PersonalDataSourceId, PersonalDataSourceHealth>
  } | null>(null)
  const health = found?.epoch === epoch ? found.health : null

  const check = async () => {
    setChecking(true)
    try {
      const health = await probeAllPersonalDataSources({
        hostAvailable: isTauri(),
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      setFound({ epoch, health })
    } finally {
      setChecking(false)
    }
  }

  return (
    <Part title={t("sources.title")} href={connectionsHref({ tab: "sources" })}>
      <ul className="space-y-2">
        {PERSONAL_DATA_SOURCE_PRESETS.map(({ id }) => {
          const included = radar?.externalSources?.[id] === true
          const status = health?.[id].status
          return (
            <li key={id} className="space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground">{tSource(`sources.${id}.title`)}</span>
                {status ? (
                  <Badge variant={status === "ready" ? "secondary" : "outline"}>
                    {tSource(`status.${status}`)}
                  </Badge>
                ) : null}
              </div>
              {included ? (
                <SourceLastRead id={id} read={reads?.[id]} />
              ) : (
                <p>{t("sources.notIncluded")}</p>
              )}
            </li>
          )
        })}
      </ul>
      <Button size="sm" variant="outline" disabled={checking} onClick={() => void check()}>
        {checking ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
        {t("sources.check")}
      </Button>
    </Part>
  )
}

function Chats() {
  const t = useTranslations("inbox.readiness")
  const { adapters, error, retry } = useInboxAdapters()
  return (
    <Part title={t("chats.title")} href={connectionsHref({ tab: "adapters" })}>
      {error ? (
        <div className="flex items-center gap-2">
          <p>{t("chats.unread")}</p>
          <Button size="xs" variant="outline" onClick={retry}>
            {t("next.retry")}
          </Button>
        </div>
      ) : adapters?.length === 0 ? (
        <p>{t("chats.none")}</p>
      ) : (
        <ul className="space-y-2">
          {adapters?.map((adapter) => (
            <ChatAccount key={adapter.id} adapter={adapter} />
          ))}
        </ul>
      )}
    </Part>
  )
}

/** A chat account: whether it is connected, and what it does with a message unless a chat says otherwise. */
function ChatAccount({ adapter }: { adapter: AdapterInstanceRow }) {
  const t = useTranslations("inbox.readiness")
  const tPreset = useTranslations("inbox.modeSwitcher")
  const health = useAdapterHealth(adapter.id)
  const config = useImEffectiveConfig({ adapterId: adapter.id, override: null })
  const preset =
    config &&
    imModePresetFor({
      autonomy: config.autonomy.effective,
      engagement: config.engagement.effective,
    })
  return (
    <li className="space-y-0.5">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-foreground">
          <PlatformBadge platform={adapter.type} iconOnly />
          <span className="truncate">{adapter.displayName}</span>
        </span>
        {decideBadge(health) ? (
          <AdapterHealthBadge adapterId={adapter.id} />
        ) : (
          <span className="shrink-0">
            {health.current.state === "running" ? t("chats.connected") : t("chats.unconfirmed")}
          </span>
        )}
      </div>
      {preset ? <p>{t("chats.behaviour", { preset: tPreset(`presets.${preset}`) })}</p> : null}
    </li>
  )
}
