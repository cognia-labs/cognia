"use client"

/** Name a change list: a new one, with the files it is made for, or an old one. */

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
import type { UseChangeListsResult } from "@/hooks/git/use-change-lists"
import { CHANGE_LIST_BOUNDS, usableListName } from "@/lib/git/change-lists"
import { cn } from "@/lib/utils"

export type ChangeListDialogTarget =
  { kind: "create"; paths: readonly string[] } | { kind: "rename"; listId: string }

interface ChangeListDialogProps {
  /** `null` keeps it closed. */
  target: ChangeListDialogTarget | null
  lists: UseChangeListsResult
  density?: "compact" | "touch"
  onClose: () => void
}

export function ChangeListDialog({ target, onClose, ...rest }: ChangeListDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      {target ? <ChangeListForm target={target} onClose={onClose} {...rest} /> : null}
    </Dialog>
  )
}

function ChangeListForm({
  target,
  lists,
  density = "compact",
  onClose,
}: ChangeListDialogProps & { target: ChangeListDialogTarget }) {
  const t = useTranslations("sourceControl.lists")
  const listId = target.kind === "rename" ? target.listId : undefined
  const [name, setName] = useState(() => lists.lists.find((list) => list.id === listId)?.name ?? "")
  const usable = usableListName(lists.lists, name, listId)
  const taken = name.trim() !== "" && usable === null
  const full = target.kind === "create" && lists.lists.length >= CHANGE_LIST_BOUNDS.listMax
  const problem = full
    ? t("full", { count: CHANGE_LIST_BOUNDS.listMax })
    : taken
      ? t("taken")
      : null
  const touch = density === "touch"

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!usable || full) return
    if (target.kind === "create") lists.create(usable, target.paths)
    else lists.rename(target.listId, usable)
    onClose()
  }

  return (
    <DialogContent className="sm:max-w-sm" data-testid="change-list-dialog">
      <form onSubmit={submit} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{t(`${target.kind}.title`)}</DialogTitle>
          <DialogDescription>
            {target.kind === "create"
              ? t("create.description", { count: target.paths.length })
              : t("rename.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Input
            autoFocus
            value={name}
            maxLength={CHANGE_LIST_BOUNDS.nameMax}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            aria-label={t("nameLabel")}
            aria-invalid={problem !== null}
            aria-describedby={problem ? "change-list-problem" : undefined}
            placeholder={t("namePlaceholder")}
            className={cn(touch && "h-11 text-base")}
            data-testid="change-list-name"
          />
          {problem ? (
            <p
              id="change-list-problem"
              role="alert"
              className="text-xs text-destructive"
              data-testid="change-list-problem"
            >
              {problem}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" className={cn(touch && "h-11")} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            type="submit"
            className={cn(touch && "h-11")}
            disabled={!usable || full}
            data-testid="change-list-confirm"
          >
            {t(`${target.kind}.confirm`)}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
