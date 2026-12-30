"use client"

/**
 * Help → Keyboard Shortcuts: the reference table of chords the desktop chrome
 * answers. Its rows are derived from the application menu
 * (`shortcutReferenceRows` in `lib/desktop/app-menu.ts`) and print through the
 * same resolver as the menus, so a rebound app shortcut reads the same in the
 * menu and here.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useAppMenuShortcutText } from "@/components/desktop/title-bar-app-menu"
import { shortcutReferenceRows } from "@/lib/desktop/app-menu"
import { nativeMenuIds } from "@/lib/desktop/menu-actions"

const ROWS = shortcutReferenceRows()

/**
 * What this build's native menu carries, asked once the reference opens. Empty
 * until it answers and outside the desktop app: a chord nothing is known to
 * answer is left out rather than promised.
 */
function useNativeMenuIds(open: boolean): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(NO_IDS)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void nativeMenuIds().then((next) => {
      if (!cancelled && next) setIds(new Set(next))
    })
    return () => {
      cancelled = true
    }
  }, [open])
  return ids
}

const NO_IDS: ReadonlySet<string> = new Set()

export function KeyboardShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const tMenu = useTranslations("desktop.menu")
  const shortcutText = useAppMenuShortcutText()
  const nativeIds = useNativeMenuIds(open)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="keyboard-shortcuts-dialog">
        <DialogHeader>
          <DialogTitle>{tMenu("help.keyboardShortcutsTitle")}</DialogTitle>
          <DialogDescription>{tMenu("help.keyboardShortcutsDescription")}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] overflow-y-auto pr-1">
          <ul className="divide-y text-sm">
            {ROWS.map((row) => {
              const chord = shortcutText(row.shortcut)
              if (!chord || (row.nativeItem && !nativeIds.has(row.nativeItem))) return null
              return (
                <li key={row.labelKey} className="flex items-center justify-between gap-4 py-1.5">
                  <span className="text-foreground">{tMenu(row.labelKey)}</span>
                  <Kbd className="pointer-events-auto h-auto min-w-0 select-text rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-[inherit] font-normal text-muted-foreground">
                    {chord}
                  </Kbd>
                </li>
              )
            })}
          </ul>
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="secondary">{tMenu("help.keyboardShortcutsClose")}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
