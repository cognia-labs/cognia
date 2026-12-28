"use client"

/**
 * The recordings nobody finished: cut off by a crash, or put away half done.
 *
 * All of them, because a launch that finds two must not choose one, and nothing
 * is opened or deleted before the user says so.
 */

import { useCallback, useEffect, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import {
  discardRecording,
  listUnfinishedRecordings,
  openRecording,
} from "@/lib/skills/recording/controller"
import type { UnfinishedRecording } from "@/lib/skills/recording/recovery"

/** Nothing can be opened while the panel is about to record. */
export function UnfinishedRecordings({ disabled }: { disabled: boolean }) {
  const t = useTranslations("skills.recorder")
  const format = useFormatter()
  const { confirm, dialog } = useConfirmDialog()
  const [recordings, setRecordings] = useState<UnfinishedRecording[]>([])

  const reload = useCallback(
    () => listUnfinishedRecordings().then(setRecordings, () => undefined),
    []
  )
  useEffect(() => {
    void reload()
  }, [reload])

  const review = async (id: string) => {
    if (!(await openRecording(id).catch(() => false))) toast.error(t("recovery.openFailed"))
  }

  const remove = async (id: string) => {
    const agreed = await confirm({
      title: t("recovery.confirmTitle"),
      description: t("recovery.confirmBody"),
      confirmLabel: t("recovery.discard"),
      destructive: true,
    })
    if (!agreed) return
    await discardRecording(id).catch(() => toast.error(t("recovery.deleteFailed")))
    await reload()
  }

  if (recordings.length === 0) return null

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{t("recovery.foundTitle")}</h3>
      <ul className="max-h-48 divide-y overflow-y-auto border-y">
        {recordings.map((recording) => (
          <li key={recording.id} className="flex items-center gap-2 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">
                {format.dateTime(new Date(recording.startedAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
                {recording.scopeSummary ? ` · ${recording.scopeSummary}` : null}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {[
                  t("recovery.foundBody", { count: recording.stepCount }),
                  recording.hasDraft ? t("recovery.hasDraft") : null,
                  recording.interruptReason
                    ? t(`interrupt.reason.${recording.interruptReason}`)
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void review(recording.id)}
            >
              {t("recovery.resume")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={disabled}
              onClick={() => void remove(recording.id)}
            >
              {t("recovery.discard")}
            </Button>
          </li>
        ))}
      </ul>
      {dialog}
    </section>
  )
}
