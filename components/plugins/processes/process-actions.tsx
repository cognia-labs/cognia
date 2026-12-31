"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ExternalLinkIcon, RotateCwIcon, SquareIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useProcessReasonText } from "@/hooks/plugins/use-persistent-processes"
import {
  isUnconfirmedStop,
  mayStopProcess,
  processFailureReason,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import {
  mayRestartProcess,
  openProcessPage,
  processPageUrl,
  restartProcess,
  stopProcess,
} from "@/lib/plugin/persistent-processes/controls"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

type Action = "restart" | "stop" | "openPreview"

const FAILURES = { restart: "errors.restartFailed", stop: "errors.stopFailed" } as const

export interface ProcessActionsProps {
  record: PersistentProcessRecord
  label: string
  /** Restart in another way, for a start whose options only the plugin knows. */
  onRestart?: () => Promise<unknown>
}

/** Open the page, restart and stop. A button appears only when it can work. */
export function ProcessActions({ record, label, onRestart }: ProcessActionsProps) {
  const t = useTranslations("plugins.persistentProcesses")
  const describe = useProcessReasonText()
  const [busy, setBusy] = useState<Action>()
  // What is possible depends on whether the plugin is on.
  usePluginStore((state) => state.plugins[record.ownerId]?.status)
  const page = processPageUrl(record)
  const stopName = isUnconfirmedStop(record) ? "stopAgain" : "stop"
  const stopping = record.state === "stopping"

  const run = async (action: "restart" | "stop", work: () => Promise<unknown>) => {
    setBusy(action)
    try {
      await work()
    } catch (error) {
      // The user has just said no.
      if (processFailureReason(error) === "approval_declined") return
      toast.error(t(FAILURES[action], { process: label, error: describe.error(error) }))
    } finally {
      setBusy(undefined)
    }
  }
  const icon = (action: Action, Icon: typeof SquareIcon) =>
    busy === action ? <Spinner className="size-3.5" /> : <Icon aria-hidden className="size-3.5" />
  const names = (action: Action, name: Action | "stopAgain" = action) => ({
    "aria-label": `${t(`actions.${name}`)}: ${label}`,
    title: t(`actions.${name}`),
    "data-testid": `process-${action}`,
  })

  return (
    <div className="flex shrink-0 items-center gap-1">
      {page ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          {...names("openPreview")}
          onClick={() => void openProcessPage(page)}
        >
          {icon("openPreview", ExternalLinkIcon)}
        </Button>
      ) : null}
      {onRestart || mayRestartProcess(record) ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy !== undefined || stopping}
          {...names("restart")}
          onClick={() => void run("restart", onRestart ?? (() => restartProcess(record)))}
        >
          {icon("restart", RotateCwIcon)}
        </Button>
      ) : null}
      {mayStopProcess(record) ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy !== undefined || stopping}
          {...names("stop", stopName)}
          onClick={() => void run("stop", () => stopProcess(record))}
        >
          {icon("stop", SquareIcon)}
        </Button>
      ) : null}
    </div>
  )
}
