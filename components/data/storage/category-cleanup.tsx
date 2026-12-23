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
import type { CleanupPlan, StorageCategory } from "@/lib/storage"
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

export interface CategoryCleanup {
  /** Counts what clearing `category` would delete, then asks. */
  request: (category: StorageCategory) => Promise<void>
  confirm: () => Promise<void>
  cancel: () => void
  pending: PendingCleanup | null
  isRunning: boolean
}

export function useCategoryCleanup(onCleaned: () => void | Promise<void>): CategoryCleanup {
  const t = useTranslations("settings.data")
  const { preview, cleanup, targetKey, isRunning } = useStorageCleanup()
  const [pending, setPending] = useState<PendingCleanup | null>(null)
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
      const { deletedItems, errors } = await cleanup({ plan: pending.plan })
      if (errors.length === 0) toast.success(t("breakdown.cleared", { count: deletedItems }))
      else if (deletedItems > 0) toast.warning(t("cleanup.partial", { count: deletedItems }))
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
    // A preview of another target must not stay on screen as if it were this one's.
    pending: pending?.plan.targetKey === targetKey ? pending : null,
    isRunning,
  }
}

export function CategoryCleanupDialog({ cleanup }: { cleanup: CategoryCleanup }) {
  const t = useTranslations("settings.data")
  const { pending } = cleanup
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
