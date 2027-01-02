"use client"

// The VS Code theme importer, opened from the palette page's Import menu.

import { useTranslations } from "next-intl"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { ThemeSlot } from "@/lib/appearance/theme-pointers"
import { VscodeImportForm } from "./vscode-import-form"

export interface VscodeImportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Which modes the imported theme is put on. */
  target?: ThemeSlot
}

export function VscodeImportDialog({ open, onOpenChange, target }: VscodeImportDialogProps) {
  const t = useTranslations("settings.appearance.vscode")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <VscodeImportForm target={target} onComplete={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}
