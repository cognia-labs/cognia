"use client"

/**
 * Give a workspace seat an end, renew it, or make it last (F06).
 *
 * A seat's end is a different date from its invitation link's: the link only
 * lets somebody in, the seat is what they keep. The server removes a seat
 * once its end has passed (within a minute), so renewing is how a guest
 * stays. Judged by the server like any change to that seat.
 */

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"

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
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

const DAY_MS = 86_400_000

/** How far from now a renewal reaches; the server allows up to 366 days. */
export const RENEW_TERM_DAYS = [30, 90, 180, 365] as const

export interface RenewSeatTarget {
  userId: string
  name: string
  expiresAt?: number
}

export interface RenewSeatDialogProps {
  target: RenewSeatTarget | null
  busy: boolean
  onCancel: () => void
  /** `null` makes the seat last until it is removed. */
  onConfirm: (expiresAt: number | null) => void
  /** Test seam. */
  now?: () => number
}

export function RenewSeatDialog({
  target,
  busy,
  onCancel,
  onConfirm,
  now = Date.now,
}: RenewSeatDialogProps) {
  const t = useTranslations("workspace.members.renew")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const [term, setTerm] = useState<string>(String(RENEW_TERM_DAYS[0]))

  return (
    <AlertDialog open={target !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-testid="workspace-renew-seat">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title", { name: target?.name ?? "" })}</AlertDialogTitle>
          <AlertDialogDescription>
            {target?.expiresAt
              ? t("currentEnd", {
                  date: format.dateTime(new Date(target.expiresAt), { dateStyle: "medium" }),
                })
              : t("noEnd")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="workspace-renew-seat-term">{t("termLabel")}</Label>
          <Select value={term} onValueChange={setTerm}>
            <SelectTrigger
              id="workspace-renew-seat-term"
              className="w-48"
              data-testid="workspace-renew-seat-term"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RENEW_TERM_DAYS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {t("termDays", { days })}
                </SelectItem>
              ))}
              <SelectItem value="none">{t("termNone")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || !target}
            data-testid="workspace-renew-seat-confirm"
            onClick={(event) => {
              event.preventDefault()
              onConfirm(term === "none" ? null : now() + Number(term) * DAY_MS)
            }}
          >
            {t("confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
