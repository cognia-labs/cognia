"use client"

/**
 * SchedulerBulkToolbar — sticky strip above the sidebar that appears when
 * one or more unified items are selected via their hover-revealed
 * checkboxes. Iterates the selection and dispatches Pause / Resume /
 * Delete actions through the per-kind source from
 * `SchedulerSourceRegistry`, mirroring the `dispatchUnified` pattern in
 * `app/(app)/scheduler/page.tsx`.
 */

import { useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { Pause, Play, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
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
import { getSchedulerSourceRegistry } from "@/lib/scheduler/sources/registry"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { sourceArgs } from "@/lib/scheduler/sources/types"
import { sameActionTarget } from "@/lib/scheduler/task-revision"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"

export interface SchedulerBulkToolbarProps {
  /** Items currently selected. The toolbar hides itself when this is empty. */
  selectedItems: UnifiedScheduledItem[]
  hiddenItems?: UnifiedScheduledItem[]
  host?: "local" | "paired"
  onClearSelection: () => void
  /** Optional override of the source registry (tests inject a stub). */
  registry?: ReturnType<typeof getSchedulerSourceRegistry>
}

function itemHost(item: UnifiedScheduledItem, host: "local" | "paired") {
  return host === "paired" && (item.kind === "app" || item.kind === "plugin") ? "remote" : "local"
}

export function bulkSelectionKey(item: UnifiedScheduledItem, host: "local" | "paired") {
  const key = [itemHost(item, host), item.kind, item.projectId, item.sourceId]
  if (item.systemTarget) key.push(item.systemTarget)
  const target = item.actionTarget
  return JSON.stringify(
    target ? [...key, target.expectedCreatedAt, target.expectedDefinitionRevision] : key
  )
}

export function SchedulerBulkToolbar({
  selectedItems,
  hiddenItems = [],
  host = "local",
  onClearSelection,
  registry,
}: SchedulerBulkToolbarProps) {
  const t = useTranslations("scheduler")
  const locale = useLocale()
  const [confirmation, setConfirmation] = useState<{
    items: UnifiedScheduledItem[]
    hidden: UnifiedScheduledItem[]
    host: "local" | "paired"
    revision: number
  }>()
  const revision = useSchedulerStore((state) => state.hostRevision)
  const [working, setWorking] = useState(false)

  const deletable = selectedItems.filter((i) => i.capabilities.delete)
  const eligible = new Map(deletable.map((item) => [bulkSelectionKey(item, host), item]))
  const confirmVisible =
    confirmation?.revision === revision &&
    confirmation.items.every((item) => {
      const current = eligible.get(bulkSelectionKey(item, confirmation.host))
      return current && sameActionTarget(item.actionTarget, current.actionTarget)
    })
  if (confirmation && !confirmVisible) setConfirmation(undefined)

  if (!selectedItems.length && !hiddenItems.length) return null

  const resolveRegistry = () => registry ?? getSchedulerSourceRegistry()

  async function dispatchAll(
    action: "pause" | "resume" | "delete",
    items = selectedItems
  ): Promise<void> {
    setWorking(true)
    try {
      const reg = resolveRegistry()
      const failed: string[] = []
      let done = 0
      // Iterate sequentially; per-source operations may hit IndexedDB or
      // sidecars and parallelizing them risks lock contention.
      for (const item of items) {
        if (useSchedulerStore.getState().hostRevision !== revision) return
        // Only items the action changes: pausing a paused task is not a
        // success to count, and resuming an active one is not either.
        if (action === "pause" && !(item.capabilities.pause && item.status === "active")) continue
        if (action === "resume" && !(item.capabilities.pause && item.status === "paused")) continue
        if (action === "delete" && !item.capabilities.delete) continue
        const source = reg.getSource(item.kind)
        if (!source) {
          failed.push(item.name)
          continue
        }
        try {
          await source[action](...sourceArgs(item))
          done += 1
        } catch (error) {
          if (error instanceof SchedulerApprovalCancelledError) break
          // A bulk run keeps going past one bad item, but it must not pretend
          // the item succeeded: the loop used to swallow this entirely and
          // clear the selection, so a failed pause read as a done pause.
          failed.push(item.name)
        }
      }
      if (useSchedulerStore.getState().hostRevision !== revision) return
      if (failed.length > 0) {
        // `Intl.ListFormat`, the same way the sidebar's source-error line does
        // it: "、" is right for zh-CN and wrong for English, and this is a
        // user-facing string like any other.
        const names = failed.slice(0, 5)
        let joined: string
        try {
          joined = new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(names)
        } catch {
          joined = names.join(", ")
        }
        // The title counts every failure; the body can only name five without
        // becoming a wall of text. Say so, or the two disagree and the rows the
        // list left out are unrecoverable — `onClearSelection()` below drops the
        // selection that was the only other way back to them.
        const hidden = failed.length - names.length
        toast.error(t("bulkPartialFailure", { count: failed.length }), {
          description: hidden > 0 ? `${joined} ${t("bulkPartialFailureMore", { hidden })}` : joined,
        })
      }
      if (done > 0) toast.success(t(`bulkDone.${action}`, { count: done }))
      onClearSelection()
    } finally {
      setWorking(false)
    }
  }

  const pausableCount = selectedItems.filter(
    (i) => i.capabilities.pause && i.status === "active"
  ).length
  const resumableCount = selectedItems.filter(
    (i) => i.capabilities.pause && i.status === "paused"
  ).length
  const describeItem = (item: UnifiedScheduledItem) => {
    const paired = itemHost(item, host) === "remote"
    return (
      <li key={item.unifiedId} className="break-all">
        {item.name} · {t(paired ? "host.remote" : "host.local")} ·{" "}
        {item.projectId && `${item.projectId} · `}
        {item.unifiedId}
      </li>
    )
  }

  return (
    <>
      <div
        data-testid="scheduler-bulk-toolbar"
        className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b bg-background/95 px-3 py-2 backdrop-blur"
      >
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="bulk-clear"
            onClick={onClearSelection}
            aria-label={t("clearSelection")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
          <span className="text-xs font-medium" data-testid="bulk-count">
            <span data-testid="bulk-count-value">{selectedItems.length}</span> {t("selected")}
          </span>
        </div>
        {hiddenItems.length > 0 && !confirmation && (
          <details className="w-full text-xs">
            <summary>{t("bulkHidden", { n: hiddenItems.length })}</summary>
            <ul className="max-h-32 overflow-auto">{hiddenItems.map(describeItem)}</ul>
          </details>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            data-testid="bulk-pause"
            disabled={working || pausableCount === 0}
            onClick={() => void dispatchAll("pause")}
          >
            <Pause className="mr-1.5 h-3.5 w-3.5" />
            {t("pause")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="bulk-resume"
            disabled={working || resumableCount === 0}
            onClick={() => void dispatchAll("resume")}
          >
            <Play className="mr-1.5 h-3.5 w-3.5" />
            {t("resume")}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            data-testid="bulk-delete"
            disabled={working || deletable.length === 0}
            onClick={() =>
              setConfirmation({ items: deletable, hidden: hiddenItems, host, revision })
            }
          >
            <Trash2 className="mr-1.5 h-3.5 w-3.5" />
            {t("delete")}
          </Button>
        </div>
      </div>

      <AlertDialog
        open={confirmVisible}
        onOpenChange={(open) => {
          if (!open) setConfirmation(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("bulkDeleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("bulkDeleteDescription", { n: confirmation?.items.length ?? deletable.length })}
            </AlertDialogDescription>
            <ul className="max-h-40 overflow-auto text-sm">
              {confirmation?.items.map(describeItem)}
            </ul>
            {!!confirmation?.hidden.length && (
              <div className="text-xs text-muted-foreground">
                <p>{t("bulkHidden", { n: confirmation.hidden.length })}</p>
                <ul className="max-h-32 overflow-auto">{confirmation.hidden.map(describeItem)}</ul>
              </div>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="bulk-delete-confirm"
              onClick={() => {
                if (!confirmVisible) return
                setConfirmation(undefined)
                void dispatchAll("delete", confirmation.items)
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
