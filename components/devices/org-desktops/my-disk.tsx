"use client"

/**
 * The files a member left on their encrypted disk (ADR-0276), while they have
 * no desktop. They are the member's own, so nobody else is asked, and deleting
 * them cannot be undone.
 */

import { useTranslations } from "next-intl"
import { useState } from "react"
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
import { Button } from "@/components/ui/button"
import { deleteMyDisk, type OrgDesktopDisk } from "@/lib/remote-host/org-desktops"

import { useDesktopError } from "./org-desktop-text"

export function MyDisk({
  hostRef,
  disk,
  onChanged,
  remove = deleteMyDisk,
}: {
  hostRef: string
  disk: OrgDesktopDisk
  onChanged: () => Promise<void>
  remove?: typeof deleteMyDisk
}) {
  const t = useTranslations("devices.orgDesktops.mine.disk")
  const explain = useDesktopError()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  const destroy = async () => {
    setConfirming(false)
    setBusy(true)
    try {
      const deleted = await remove(hostRef, disk)
      toast.success(deleted ? t("deleted") : t("deleting"))
    } catch (cause) {
      toast.error(explain(cause))
    } finally {
      await onChanged()
      setBusy(false)
    }
  }

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm"
      data-testid="org-desktop-my-disk"
    >
      <p className="min-w-0 flex-1 text-muted-foreground">
        {disk.deleting ? t("deleting") : t("kept")}
      </p>
      {disk.deleting ? null : (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>
          {busy ? t("busy") : t("delete")}
        </Button>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("confirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void destroy()}>
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
