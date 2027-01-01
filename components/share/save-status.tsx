"use client"

/**
 * What came of saving a file that had already reached this page.
 *
 * A file that opened here is not yet a file on the device: the disk can be
 * full, the save dialog or share sheet can be dismissed, and a browser download
 * does not say how it ended. Each of those reads differently, and saving again
 * never reads the share again.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { saveHeldFile, type SaveOutcome } from "@/lib/share/save-file"
import { cn } from "@/lib/utils"

export type SaveResult = SaveOutcome["kind"]

export function SaveStatus({
  result,
  onRetry,
  disabled,
  className,
}: {
  result: SaveResult
  onRetry: () => void
  disabled?: boolean
  className?: string
}) {
  const t = useTranslations("share.view.save")
  const failed = result === "error"
  return (
    <p
      role={failed ? "alert" : "status"}
      className={cn("text-xs", failed ? "text-destructive" : "text-muted-foreground", className)}
    >
      {t(result)}
      {failed || result === "cancelled" ? (
        <Button
          type="button"
          variant="link"
          size="xs"
          className="h-auto px-1.5 py-0"
          disabled={disabled}
          onClick={onRetry}
        >
          {t("again")}
        </Button>
      ) : null}
    </p>
  )
}

/** Save a file the page holds, and keep its result for `SaveStatus`. */
export function useSaveHeldFile() {
  const [result, setResult] = useState<SaveResult | null>(null)
  const save = async (blob: Blob, filename: string) => {
    setResult(null)
    setResult((await saveHeldFile(blob, filename)).kind)
  }
  return { result, save }
}
