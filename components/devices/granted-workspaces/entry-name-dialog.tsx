"use client"

import { useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

/**
 * A single path segment the Host will take as an entry name: not empty, not
 * `.` or `..`, and no separator, since an entry is created or renamed inside
 * the folder being browsed.
 */
export function isValidEntryName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed !== "." && trimmed !== ".." && !/[\\/]/.test(trimmed)
}

export interface EntryNameDialogProps {
  open: boolean
  title: string
  submitLabel: string
  initialName?: string
  onOpenChange: (open: boolean) => void
  /** Resolves when the entry exists under the new name; rejects to stay open. */
  onSubmit: (name: string) => Promise<void>
}

/** Ask for one entry name: a new file or folder, or a rename. */
export function EntryNameDialog({
  open,
  title,
  submitLabel,
  initialName = "",
  onOpenChange,
  onSubmit,
}: EntryNameDialogProps) {
  const t = useTranslations("devices.grantedWorkspaces.nameDialog")
  const [name, setName] = useState(initialName)
  const [submitting, setSubmitting] = useState(false)
  const [touched, setTouched] = useState(false)
  const valid = isValidEntryName(name)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setTouched(true)
    if (!valid || submitting) return
    setSubmitting(true)
    try {
      await onSubmit(name.trim())
      onOpenChange(false)
    } catch {
      // The caller reports the failure; the dialog stays open to try again.
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="sm:max-w-sm" data-testid="granted-entry-name-dialog">
        <form onSubmit={(event) => void submit(event)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="granted-entry-name">{t("nameLabel")}</Label>
            <Input
              id="granted-entry-name"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => setTouched(true)}
              aria-invalid={touched && !valid}
              data-testid="granted-entry-name-input"
            />
            {touched && !valid ? (
              <p className="text-xs text-destructive" data-testid="granted-entry-name-invalid">
                {t("invalidName")}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              disabled={submitting || !valid}
              data-testid="granted-entry-name-submit"
            >
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
