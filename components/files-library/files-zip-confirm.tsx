"use client"

/**
 * The question a zip export asks when some of the selection cannot be
 * included (ADR-0262 S2, audit F01): which items, and why, before anything is
 * downloaded. A no downloads nothing.
 *
 *   const { confirmPartial, dialog } = useFilesZipConfirm()
 *   actions.exportZip(selected, folders, confirmPartial)
 *   return <>{…}{dialog}</>
 */

import { useCallback, type ReactNode } from "react"
import { useTranslations } from "next-intl"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { displayTitle, type FilesZipConfirm } from "@/hooks/files-library/use-files-actions"
import type { FilesZipSkipped } from "@/lib/files-library/export-zip"

/** How many skipped items the question names before "and N more". */
export const FILES_ZIP_CONFIRM_NAMED_LIMIT = 8

export function useFilesZipConfirm(): { confirmPartial: FilesZipConfirm; dialog: ReactNode } {
  const t = useTranslations("files")
  const { confirm, dialog } = useConfirmDialog()

  const reasonOf = useCallback(
    (item: FilesZipSkipped): string => {
      if (item.reason === "too_large") return t("zipConfirm.reasonTooLarge")
      if (item.reason === "missing") return t("zipConfirm.reasonMissing")
      const key = item.code ? `errors.${item.code}` : null
      return key && t.has(key) ? t(key) : t("zipConfirm.reasonUnreadable")
    },
    [t]
  )

  const confirmPartial = useCallback<FilesZipConfirm>(
    (skipped, written) => {
      const named = skipped.slice(0, FILES_ZIP_CONFIRM_NAMED_LIMIT)
      const hidden = skipped.length - named.length
      return confirm({
        title: t("zipConfirm.title", { count: skipped.length }),
        description: t("zipConfirm.description", { count: written }),
        details: (
          <ul
            className="text-muted-foreground max-h-48 space-y-1 overflow-y-auto text-sm [overflow-wrap:anywhere]"
            data-testid="files-zip-confirm-skipped"
          >
            {named.map((item) => (
              <li key={item.entry.key}>
                {t("zipConfirm.item", {
                  name: displayTitle(item.entry, t),
                  reason: reasonOf(item),
                })}
              </li>
            ))}
            {hidden > 0 ? <li>{t("zipConfirm.more", { count: hidden })}</li> : null}
          </ul>
        ),
        confirmLabel: t("zipConfirm.confirm", { count: written }),
        cancelLabel: t("zipConfirm.cancel"),
        testid: "files-zip-confirm",
      })
    },
    [confirm, reasonOf, t]
  )

  return { confirmPartial, dialog }
}
