"use client"

/**
 * Turning a connection on and off, for every place that has the switch.
 *
 * A connection that was off may still have messages nobody answered and
 * replies that never went out. Turning it on again asks what becomes of them;
 * a connection something else turned on asks the same question later.
 */

import { useState, type ReactNode } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { connectorCommandsNeedTransport } from "@/lib/connectors/device-plane"
import { offPeriodUndecided, readConnectionBacklog } from "@/lib/connectors/off-period"
import {
  turnOnAdapterInstance,
  updateAdapterInstance,
  type OffPeriodChoice,
} from "@/lib/db/adapter-instances"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"

export interface AdapterSwitch {
  /** Turn the connection on or off; asks first when there is something to decide. */
  toggle: () => void
  /** Ask about a time off nobody decided about. Undefined when there is none. */
  decide: (() => void) | undefined
  /** Render this once next to the switch. */
  dialog: ReactNode
}

export function useAdapterSwitch(row: AdapterInstanceRow | undefined): AdapterSwitch {
  const t = useTranslations("settings.connections.adapters.offPeriod")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  // A paired device holds neither the Host's inbound jobs nor its outbox.
  const backlog = useLiveQuery(
    async () =>
      row && open && !connectorCommandsNeedTransport() ? readConnectionBacklog(row) : undefined,
    [row?.id, row?.offPeriod, open]
  )

  const attempt = async (write: () => Promise<void>) => {
    setSaving(true)
    try {
      await write()
      setOpen(false)
    } catch (err) {
      toast.error(t("failed"), { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }
  const choose = (choice: OffPeriodChoice) => {
    if (row) void attempt(() => turnOnAdapterInstance(row.id, choice))
  }

  return {
    toggle: () => {
      if (!row) return
      if (!row.enabled && row.offPeriod) setOpen(true)
      else void attempt(() => updateAdapterInstance(row.id, { enabled: !row.enabled }))
    },
    decide: row && offPeriodUndecided(row) ? () => setOpen(true) : undefined,
    dialog: row ? (
      <AlertDialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
        <AlertDialogContent
          data-testid="off-period-dialog"
          onClick={(event) => event.stopPropagation()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {row.enabled ? t("decideTitle") : t("turnOnTitle", { name: row.displayName })}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>{backlog ? t("waiting", { ...backlog }) : t("waitingUnknown")}</p>
                <p>{t("continueHint")}</p>
                <p>{t("recordHint")}</p>
                <p>{t("lateHint")}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>{t("cancel")}</AlertDialogCancel>
            <Button variant="outline" disabled={saving} onClick={() => choose("record")}>
              {t("record")}
            </Button>
            <AlertDialogAction
              disabled={saving}
              onClick={(event) => {
                event.preventDefault()
                choose("continue")
              }}
            >
              {t("continue")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ) : null,
  }
}
