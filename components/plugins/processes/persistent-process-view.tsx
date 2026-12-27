"use client"

/**
 * One persistent process, drawn by the Host (ADR-0277): its state, ports and
 * reason, the page it declares, its output, restart and stop.
 *
 * The process panel and `<PersistentProcessView>` of `@cognia/plugin-ui` both
 * render this, so a plugin cannot leave out that a process is open to the
 * network, or show another address than the one the Host assigned.
 */

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { UnavailableNotice } from "@/components/platform/unavailable-notice"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  usePersistentProcess,
  useProcessLabel,
  useProcessReasonText,
} from "@/hooks/plugins/use-persistent-processes"
import { openProcessPage, processPageUrl } from "@/lib/plugin/persistent-processes/controls"
import type { PersistentProcessRecord } from "@/lib/plugin/persistent-processes/client"
import { cn } from "@/lib/utils"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

import { ProcessActions } from "./process-actions"
import { ProcessOutput } from "./process-output"
import { ProcessExposureBadge, ProcessStateBadge } from "./process-status"

/** A page out of sight keeps its connections and timers for this long. */
export const PAGE_KEPT_MS = 60_000
/** A page that refuses to be framed reports nothing. It only never loads. */
export const PAGE_LOAD_BUDGET_MS = 12_000

export interface PersistentProcessViewProps {
  instanceId: string
  /** The view is in sight. Out of sight it reads nothing and drops its page. */
  active?: boolean
  onRestart?: () => Promise<unknown>
  className?: string
}

export function PersistentProcessView({ instanceId, ...props }: PersistentProcessViewProps) {
  const t = useTranslations("plugins.persistentProcesses.view")
  const { record, loaded } = usePersistentProcess(instanceId)
  if (record) return <View key={instanceId} record={record} {...props} />
  return loaded ? (
    <p role="status" className="p-4 text-sm text-muted-foreground">
      {t("missing")}
    </p>
  ) : null
}

function View({
  record,
  active = true,
  onRestart,
  className,
}: Omit<PersistentProcessViewProps, "instanceId"> & { record: PersistentProcessRecord }) {
  const t = useTranslations("plugins.persistentProcesses")
  const describe = useProcessReasonText()
  const label = useProcessLabel(record.ownerId, record.declarationId, record.label)
  const manifest = usePluginStore((state) => state.plugins[record.ownerId]?.manifest)
  const hasPage = manifest?.persistentProcesses?.some(
    (def) => def.id === record.declarationId && def.preview
  )
  const page = processPageUrl(record, manifest)
  const [chosen, setChosen] = useState<"page" | "output">()
  const shown = hasPage ? (chosen ?? (page ? "page" : "output")) : "output"

  return (
    <section
      aria-label={label}
      data-testid="persistent-process-view"
      className={cn("flex h-full min-h-0 flex-col", className)}
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <ProcessStateBadge state={record.state} />
          <ProcessExposureBadge record={record} />
          {Object.entries(record.ports).map(([name, port]) => (
            <span key={name} className="font-mono text-xs text-muted-foreground">
              {t("list.port", { name, port: String(port) })}
            </span>
          ))}
        </div>
        {hasPage ? (
          <Tabs value={shown} onValueChange={(value) => setChosen(value as "page" | "output")}>
            <TabsList aria-label={t("view.views")} className="h-8">
              <TabsTrigger value="page">{t("view.preview")}</TabsTrigger>
              <TabsTrigger value="output">{t("view.output")}</TabsTrigger>
            </TabsList>
          </Tabs>
        ) : null}
        <ProcessActions record={record} label={label} onRestart={onRestart} />
      </div>
      {record.reason ? (
        <p
          role={record.state === "stopped" ? "status" : "alert"}
          className={cn(
            "border-b px-3 py-2 text-xs break-words",
            record.state === "stopped" ? "text-muted-foreground" : "text-destructive"
          )}
        >
          {describe.reason(record.reason)}
          {record.detail ? (
            <span className="block font-mono text-[11px] text-muted-foreground">
              {record.detail}
            </span>
          ) : null}
        </p>
      ) : null}
      {record.rules.stdin === "open" ? (
        <p className="border-b px-3 py-2 text-xs text-muted-foreground">{t("view.input")}</p>
      ) : null}
      {hasPage ? (
        // Hidden and not removed: a look at the output does not reload the page.
        <div className={cn("min-h-0 flex-1", shown !== "page" && "hidden")}>
          {page ? (
            <Page key={`${record.jobId}/${page}`} url={page} label={label} active={active} />
          ) : (
            <p role="status" className="p-4 text-sm text-muted-foreground">
              {t("frame.waiting")}
            </p>
          )}
        </div>
      ) : null}
      {shown === "output" ? (
        <ProcessOutput
          record={record}
          label={label}
          visible={active}
          className="min-h-0 flex-1 p-3"
        />
      ) : null}
    </section>
  )
}

/** True once the page has been out of sight for {@link PAGE_KEPT_MS}. */
function useParked(active: boolean): boolean {
  const [parked, setParked] = useState(false)
  if (active && parked) setParked(false)
  useEffect(() => {
    if (active) return
    const timer = setTimeout(() => setParked(true), PAGE_KEPT_MS)
    return () => clearTimeout(timer)
  }, [active])
  return parked
}

function Page({ url, label, active }: { url: string; label: string; active: boolean }) {
  const t = useTranslations("plugins.persistentProcesses")
  const parked = useParked(active)
  const [refused, setRefused] = useState(false)
  const loaded = useRef(false)

  useEffect(() => {
    if (parked) return
    loaded.current = false
    const timer = setTimeout(() => {
      if (!loaded.current) setRefused(true)
    }, PAGE_LOAD_BUDGET_MS)
    return () => clearTimeout(timer)
  }, [parked])

  if (parked) return null
  if (refused) {
    return (
      <UnavailableNotice
        reason={t("frame.refused")}
        cause="framing-refused"
        data-testid="process-page-refused"
        action={
          <Button size="sm" variant="outline" onClick={() => void openProcessPage(url)}>
            {t("actions.openPreview")}
          </Button>
        }
      />
    )
  }
  return (
    <iframe
      src={url}
      title={t("frame.title", { process: label })}
      data-testid="process-page"
      // Another origin than the app, so `allow-same-origin` gives the page its
      // own storage and nothing of the app's. No popups, no top navigation.
      sandbox="allow-scripts allow-same-origin allow-forms"
      referrerPolicy="no-referrer"
      onLoad={() => {
        loaded.current = true
      }}
      className="h-full w-full border-0 bg-background"
    />
  )
}
