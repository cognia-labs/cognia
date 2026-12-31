"use client"

import { lazy, Suspense, useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  useProcessLabel,
  useProcessReasonText,
} from "@/hooks/plugins/use-persistent-processes"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import {
  mayStopProcess,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import { cn } from "@/lib/utils"

import { ProcessActions } from "./process-actions"
import { ProcessExposureBadge, ProcessStateBadge } from "./process-status"

const ProcessOutput = lazy(() =>
  import("./process-output").then((module) => ({ default: module.ProcessOutput }))
)

/** The persistent processes of this computer, for the Job Center. */
export function PersistentProcessList({
  records,
  now,
}: {
  records: readonly PersistentProcessRecord[]
  now: number
}) {
  const t = useTranslations("plugins.persistentProcesses.list")
  if (records.length === 0) return null
  return (
    <section className="space-y-2" aria-label={t("title")} data-testid="persistent-process-list">
      <h3 className="text-sm font-semibold">{t("title")}</h3>
      {records.map((record) => (
        <Row key={record.instanceId} record={record} now={now} />
      ))}
    </section>
  )
}

function Row({ record, now }: { record: PersistentProcessRecord; now: number }) {
  const t = useTranslations("plugins.persistentProcesses")
  const format = useFormatter()
  const describe = useProcessReasonText()
  const label = useProcessLabel(record.ownerId, record.declarationId, record.label)
  const plugin = usePluginDisplayName(record.ownerId)
  const [open, setOpen] = useState(false)
  const outputId = useId()
  // An unconfirmed stop is no end yet.
  const live = mayStopProcess(record)
  // The clock of the list ticks, and an event can be newer than its last tick.
  const ago = (at: number) => format.relativeTime(Math.min(at, now), now)

  return (
    <Surface
      as="article"
      radius="control"
      className="space-y-2 border p-3"
      aria-label={label}
      data-testid="persistent-process-row"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 truncate text-sm font-medium" title={record.command}>
              {label}
            </span>
            <ProcessStateBadge state={record.state} />
            <ProcessExposureBadge record={record} />
            <Badge variant="outline" className="max-w-full">
              <span className="truncate">{plugin}</span>
            </Badge>
            {record.key ? (
              <Badge variant="outline" className="max-w-full font-mono">
                <span className="truncate">{record.key}</span>
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground" title={record.cwd}>
            {record.scope === "app" ? t("list.ofApp") : record.root}
          </p>
          <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            <span>
              {live
                ? t("list.age", { when: ago(record.startedAt) })
                : t("list.ended", { when: ago(record.endedAt ?? record.startedAt) })}
            </span>
            {Object.entries(record.ports).map(([name, port]) => (
              <span key={name} className="font-mono">
                {t("list.port", { name, port: String(port) })}
              </span>
            ))}
            {record.exitCode !== undefined ? (
              <span>{t("list.exitCode", { code: String(record.exitCode) })}</span>
            ) : null}
            {live && record.releasedUntil !== undefined ? <span>{t("list.waiting")}</span> : null}
          </p>
          {record.reason ? (
            <p
              className={cn(
                "text-xs break-words",
                record.state === "stopped" ? "text-muted-foreground" : "text-destructive"
              )}
              title={record.detail}
            >
              {describe.reason(record.reason)}
            </p>
          ) : null}
          {record.unsaved ? (
            <p className="text-xs break-words text-destructive" data-testid="process-unsaved">
              {t("list.unsaved")}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ProcessActions record={record} label={label} />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-expanded={open}
            aria-controls={outputId}
            aria-label={t("output.label", { process: label })}
            title={t("view.output")}
            onClick={() => setOpen(!open)}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", open && "rotate-180")}
            />
          </Button>
        </div>
      </div>
      <div id={outputId} hidden={!open}>
        {open ? (
          <Suspense fallback={null}>
            <ProcessOutput record={record} label={label} className="h-56" />
          </Suspense>
        ) : null}
      </div>
    </Surface>
  )
}
