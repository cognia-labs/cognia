"use client"

/**
 * The encrypted disks of people who left or were paused (ADR-0276). They are
 * kept for 30 days, and then stay until an owner or admin confirms each one
 * (ADR-0272 Q2): nothing here deletes by itself, and nothing can be deleted
 * early.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"
import { useState } from "react"
import { toast } from "sonner"

import { Alert, AlertDescription } from "@/components/ui/alert"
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
import { deleteSealedDisk, type SealedDesktopDisk } from "@/lib/remote-host/org-desktops"

import { useDesktopError } from "./org-desktop-text"

export function SealedDisks({
  hostRef,
  disks,
  names,
  onChanged,
  remove = deleteSealedDisk,
}: {
  hostRef: string
  /** `null` while the Host cannot tell whose disks are sealed. */
  disks: SealedDesktopDisk[] | null
  names: ReadonlyMap<string, string>
  onChanged: () => Promise<void>
  remove?: typeof deleteSealedDisk
}) {
  const t = useTranslations("devices.orgDesktops.admin.disks")
  const format = useFormatter()
  const explain = useDesktopError()
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const [confirming, setConfirming] = useState<SealedDesktopDisk | null>(null)
  const [busy, setBusy] = useState(false)

  if (disks?.length === 0) return null

  const nameOf = (disk: SealedDesktopDisk) =>
    disk.ownerName || names.get(disk.ownerId) || disk.ownerId
  const isDue = (disk: SealedDesktopDisk) => !disk.deleting && disk.keptUntilMs <= now
  const day = (at: number) => format.dateTime(at, { dateStyle: "medium" })
  const due = disks?.filter(isDue).length ?? 0

  const destroy = async (disk: SealedDesktopDisk) => {
    const name = nameOf(disk)
    setConfirming(null)
    setBusy(true)
    try {
      const after = await remove(hostRef, disk)
      const left = after.disks?.some(
        ({ ownerId, generation }) => ownerId === disk.ownerId && generation === disk.generation
      )
      toast.success(left ? t("deletingSoon", { name }) : t("deleted", { name }))
    } catch (cause) {
      toast.error(explain(cause))
    } finally {
      await onChanged()
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5" data-testid="org-desktops-sealed-disks">
      <h3 className="text-xs font-medium text-muted-foreground uppercase">{t("title")}</h3>
      <p className="text-xs text-muted-foreground">{t("hint")}</p>
      {disks === null ? (
        <p className="text-sm text-muted-foreground">{t("unknown")}</p>
      ) : (
        <>
          {due > 0 ? (
            <Alert role="status">
              <AlertDescription>{t("due", { count: due })}</AlertDescription>
            </Alert>
          ) : null}
          <ul className="space-y-1.5">
            {disks.map((disk) => {
              const name = nameOf(disk)
              return (
                <li
                  key={`${disk.ownerId}:${disk.generation}`}
                  className="flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-2 text-sm"
                  data-testid={`sealed-disk-${disk.ownerId}-${disk.generation}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="font-medium break-all">{name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {disk.deleting
                        ? t("deleting")
                        : isDue(disk)
                          ? t("since", { date: day(disk.keptUntilMs) })
                          : t("keptUntil", { date: day(disk.keptUntilMs) })}
                    </span>
                  </span>
                  {isDue(disk) ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t("deleteAria", { name })}
                      onClick={() => setConfirming(disk)}
                    >
                      {t("delete")}
                    </Button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </>
      )}

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("confirmTitle", { name: confirming ? nameOf(confirming) : "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("confirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => confirming && void destroy(confirming)}
            >
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
