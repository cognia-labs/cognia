"use client"

/**
 * Save the workbench's current arrangement under a name, and manage the ones
 * already saved for this kind of resource (audit gap P3).
 *
 * Applying a saved layout lives in the workbench's layout menu, one click away;
 * this dialog is where a layout is named and where an unwanted one goes.
 */

import { useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"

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
import {
  NAMED_WORKBENCH_LAYOUT_NAME_MAX,
  type NamedWorkbenchLayout,
} from "@/stores/context-workbench/context-workbench-store"

export interface NamedLayoutsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The saved layouts for the resource kind this workbench shows. */
  layouts: readonly NamedWorkbenchLayout[]
  /** Save the current arrangement; resolves whether it was saved. */
  onSave: (name: string) => boolean
  onDelete: (layout: NamedWorkbenchLayout) => void
  /** One line saying what a layout arranges, in the user's panel names. */
  describe: (layout: NamedWorkbenchLayout) => string
}

export function NamedLayoutsDialog({
  open,
  onOpenChange,
  layouts,
  onSave,
  onDelete,
  describe,
}: NamedLayoutsDialogProps) {
  const t = useTranslations("contextWorkbench.namedLayouts")
  const inputId = useId()
  const [name, setName] = useState("")
  const trimmed = name.trim()
  const replaces = layouts.some(
    (layout) => layout.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase()
  )

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!trimmed) return
    if (onSave(trimmed)) setName("")
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setName("")
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid="context-workbench-named-layouts">
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
          <DialogDescription>{t("dialogDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-2">
          <Label htmlFor={inputId}>{t("nameLabel")}</Label>
          <div className="flex gap-2">
            <Input
              id={inputId}
              value={name}
              maxLength={NAMED_WORKBENCH_LAYOUT_NAME_MAX}
              placeholder={t("namePlaceholder")}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
            <Button type="submit" disabled={!trimmed}>
              {replaces ? t("replace") : t("save")}
            </Button>
          </div>
          {replaces ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t("replaceHint", { name: trimmed })}
            </p>
          ) : null}
        </form>
        {layouts.length > 0 ? (
          <ul className="flex flex-col divide-y rounded-md border" aria-label={t("savedList")}>
            {layouts.map((layout) => (
              <li key={layout.id} className="flex items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{layout.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{describe(layout)}</p>
                </div>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("delete", { name: layout.name })}
                  title={t("delete", { name: layout.name })}
                  onClick={() => onDelete(layout)}
                >
                  <Trash2Icon className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
