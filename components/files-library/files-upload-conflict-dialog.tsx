"use client"

/**
 * Unified same-name upload conflict confirmation dialog: pauses regular
 * uploads or drag-and-drop when a team file already exists at the target path,
 * offering "Upload as new version", "Keep both", or "Skip" — with an optional
 * "Apply to all remaining conflicts" checkbox for multi-file batches.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { useFilesUploadConflictStore } from "@/stores/files-library/files-upload-conflict-store"
import { useFilesHeldBackHint } from "./files-held-back"

export function FilesUploadConflictDialog() {
  const t = useTranslations("files")
  const pending = useFilesUploadConflictStore((s) => s.pending)
  const decide = useFilesUploadConflictStore((s) => s.decide)
  const cancel = useFilesUploadConflictStore((s) => s.cancel)
  const [applyToAll, setApplyToAll] = useState(false)
  const hint = useFilesHeldBackHint()
  const keepBothHeldBack = pending?.conflict.keepBothHeldBack

  const handleDecide = (action: "new-version" | "keep-both" | "skip") => {
    const apply = applyToAll
    setApplyToAll(false)
    decide(action, apply)
  }

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) {
          setApplyToAll(false)
          cancel()
        }
      }}
    >
      <DialogContent data-testid="files-upload-conflict-dialog">
        <DialogHeader>
          <DialogTitle>
            {pending ? t("uploadConflict.title", { name: pending.conflict.name }) : null}
          </DialogTitle>
          <DialogDescription>
            {pending ? t("uploadConflict.description", { path: pending.conflict.path }) : null}
          </DialogDescription>
        </DialogHeader>

        {pending && pending.remainingCount > 0 ? (
          <div className="flex items-center gap-2 py-1">
            <Checkbox
              id="files-upload-conflict-apply-all"
              checked={applyToAll}
              onCheckedChange={(checked) => setApplyToAll(checked === true)}
              data-testid="files-upload-conflict-apply-all"
            />
            <Label htmlFor="files-upload-conflict-apply-all" className="text-sm font-normal">
              {t("uploadConflict.applyToAll", { count: pending.remainingCount })}
            </Label>
          </div>
        ) : null}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button
            variant="ghost"
            onClick={() => handleDecide("skip")}
            data-testid="files-upload-conflict-skip"
          >
            {t("uploadConflict.skip")}
          </Button>
          <Button
            variant="outline"
            onClick={() => handleDecide("keep-both")}
            disabled={keepBothHeldBack !== undefined}
            title={keepBothHeldBack ? hint(keepBothHeldBack) : undefined}
            data-testid="files-upload-conflict-keep-both"
          >
            {t("uploadConflict.keepBoth")}
          </Button>
          <Button
            onClick={() => handleDecide("new-version")}
            data-testid="files-upload-conflict-new-version"
          >
            {t("uploadConflict.newVersion")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
