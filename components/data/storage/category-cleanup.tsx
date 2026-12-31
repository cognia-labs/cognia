"use client"

/**
 * Clearing one storage category: preview, confirm, then delete exactly the
 * rows that were previewed. The Settings overview and the mobile storage page
 * share it, so both ask the same question and report the same outcome.
 */

import { useCallback, useRef, useState } from "react"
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
import { useStorageCleanup } from "@/hooks/storage/use-storage-cleanup"
import { StorageManager, getCleanupCategoryAvailability, getCleanupTargetKey } from "@/lib/storage"
import type { CleanupPlan, CleanupSkippedSession, StorageCategory } from "@/lib/storage"
import { createLogger } from "@cognia/logging"

const log = createLogger("data-cleanup")

/** Categories whose rows this device may delete at all. */
export function canCleanCategory(category: StorageCategory, sources?: readonly string[]): boolean {
  const availability = getCleanupCategoryAvailability(category, sources)
  return availability === "cleanable" || availability === "local-only"
}

interface PendingCleanup {
  category: StorageCategory
  deletedItems: number
  freedSpace: number
  plan: CleanupPlan
}

interface SkippedReport {
  sessions: readonly CleanupSkippedSession[]
  targetKey: string
}

export interface CategoryCleanup {
  /** Counts what clearing `category` would delete, then asks. */
  request: (category: StorageCategory) => Promise<void>
  confirm: () => Promise<void>
  cancel: () => void
  pending: PendingCleanup | null
  /** Conversations the last cleanup kept, until the user closes the list. */
  skipped: readonly CleanupSkippedSession[] | null
  dismissSkipped: () => void
  isRunning: boolean
}

export function useCategoryCleanup(onCleaned: () => void | Promise<void>): CategoryCleanup {
  const t = useTranslations("settings.data")
  const { preview, cleanup, targetKey, isRunning } = useStorageCleanup()
  const [pending, setPending] = useState<PendingCleanup | null>(null)
  const [skipped, setSkipped] = useState<SkippedReport | null>(null)
  const latest = useRef(0)

  const request = useCallback(
    async (category: StorageCategory) => {
      if (!canCleanCategory(category)) return
      const id = ++latest.current
      const target = getCleanupTargetKey()
      if (!target) {
        toast.error(t("cleanup.targetChanged"))
        return
      }
      try {
        const result = await preview({ categories: [category], targetKey: target })
        if (id !== latest.current || getCleanupTargetKey() !== target) return
        if (!result.plan) toast.error(t("cleanup.failed"))
        else if (result.deletedItems === 0) toast.info(t("cleanup.nothingToClean"))
        else
          setPending({
            category,
            deletedItems: result.deletedItems,
            freedSpace: result.freedSpace,
            plan: result.plan,
          })
      } catch (error) {
        log.error("clear_category_preview_failed", error, { category })
        toast.error(t("cleanup.failed"))
      }
    },
    [preview, t]
  )

  const confirm = useCallback(async () => {
    if (!pending) return
    setPending(null)
    if (pending.plan.targetKey !== getCleanupTargetKey()) {
      toast.error(t("cleanup.targetChanged"))
      return
    }
    try {
      const { deletedItems, errors, skippedSessions } = await cleanup({ plan: pending.plan })
      if (skippedSessions)
        setSkipped({ sessions: skippedSessions, targetKey: pending.plan.targetKey })
      if (errors.length === 0) {
        // Everything was kept: the list says so, a success message would not.
        if (deletedItems > 0 || !skippedSessions)
          toast.success(t("breakdown.cleared", { count: deletedItems }))
      } else if (deletedItems > 0) toast.warning(t("cleanup.partial", { count: deletedItems }))
      else toast.error(t("cleanup.failed"))
      await onCleaned()
    } catch (error) {
      log.error("clear_category_failed", error, { category: pending.category })
      toast.error(t("cleanup.failed"))
    }
  }, [cleanup, onCleaned, pending, t])

  return {
    request,
    confirm,
    cancel: useCallback(() => setPending(null), []),
    // Nothing about another target may stay on screen as if it were this one's.
    pending: pending?.plan.targetKey === targetKey ? pending : null,
    skipped: skipped?.targetKey === targetKey ? skipped.sessions : null,
    dismissSkipped: useCallback(() => setSkipped(null), []),
    isRunning,
  }
}

/** The conversations a cleanup kept because they changed after the preview. */
export function SkippedSessionList({ sessions }: { sessions: readonly CleanupSkippedSession[] }) {
  const t = useTranslations("settings.data.cleanup.skipped")
  return (
    <ul
      aria-label={t("title", { count: sessions.length })}
      className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2 text-sm"
    >
      {sessions.map(({ id, title }) => (
        <li key={id} className="break-words">
          {title?.trim() || t("untitled")}
        </li>
      ))}
    </ul>
  )
}

export function CategoryCleanupDialog({ cleanup }: { cleanup: CategoryCleanup }) {
  const t = useTranslations("settings.data")
  const { pending, skipped } = cleanup
  if (skipped)
    return (
      <AlertDialog open onOpenChange={(open) => !open && cleanup.dismissSkipped()}>
        <AlertDialogContent data-testid="category-cleanup-skipped">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("cleanup.skipped.title", { count: skipped.length })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("cleanup.skipped.desc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <SkippedSessionList sessions={skipped} />
          <AlertDialogFooter>
            <AlertDialogAction onClick={cleanup.dismissSkipped}>
              {t("cleanup.done")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  return (
    <AlertDialog open={pending !== null} onOpenChange={(open) => !open && cleanup.cancel()}>
      <AlertDialogContent>
        {pending && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("breakdown.confirmTitle", {
                  category: t(`breakdown.categories.${pending.category}`),
                })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(`cleanup.consequences.${pending.category}` as never)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <p className="text-sm">
              {t("breakdown.confirmCount", {
                count: pending.deletedItems,
                size: StorageManager.formatBytes(pending.freedSpace),
              })}
            </p>
          </>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => void cleanup.confirm()}
            data-testid="category-cleanup-confirm"
          >
            {t("cleanup.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
