"use client"

/**
 * Give a workspace seat an end, renew it, or make it last.
 *
 * A seat's end is a different date from its invitation link's: the link only
 * lets somebody in, the seat is what they keep. The server removes a seat
 * once its end has passed (within a minute), so renewing is how a guest
 * stays. Judged by the server like any change to that seat.
 *
 * With `mustEnd` it only gives an end: an access review keeps a seat without
 * one by confirming it, not by "changing" it to what it already is.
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

import { seatEndAt, SeatTermSelect, type SeatTerm } from "./seat-term-select"

export interface RenewSeatTarget {
  userId: string
  name: string
  /** The end this dialog shows, which is the one the change is made against. */
  expiresAt?: number
  /** Somebody else changed the end while this dialog was open. */
  changedMeanwhile?: boolean
}

interface RenewSeatDialogBase {
  target: RenewSeatTarget | null
  busy: boolean
  onCancel: () => void
  /** Test seam. */
  now?: () => number
}

export type RenewSeatDialogProps = RenewSeatDialogBase &
  (
    | { mustEnd: true; onConfirm: (expiresAt: number) => void }
    | {
        mustEnd?: false
        /** `null` makes the seat last until it is removed. */
        onConfirm: (expiresAt: number | null) => void
      }
  )

export function RenewSeatDialog(props: RenewSeatDialogProps) {
  const { target, busy, onCancel, now = Date.now } = props
  return (
    <AlertDialog open={target !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-testid="workspace-renew-seat">
        {/* Mounted per opening and person, so no choice carries over to the next. */}
        {target ? (
          <RenewSeatForm
            key={target.userId}
            target={target}
            busy={busy}
            mustEnd={props.mustEnd === true}
            onConfirm={(term) => {
              if (!props.mustEnd) props.onConfirm(seatEndAt(term, now()))
              else if (term !== "none") props.onConfirm(seatEndAt(term, now()))
            }}
          />
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  )
}

function RenewSeatForm({
  target,
  busy,
  mustEnd,
  onConfirm,
}: {
  target: RenewSeatTarget
  busy: boolean
  mustEnd: boolean
  onConfirm: (term: SeatTerm) => void
}) {
  const t = useTranslations("workspace.members.renew")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const [term, setTerm] = useState<SeatTerm>("30")

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {t(mustEnd ? "titleLimit" : "title", { name: target.name })}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {target.expiresAt
            ? t("currentEnd", {
                date: format.dateTime(new Date(target.expiresAt), { dateStyle: "medium" }),
              })
            : t("noEnd")}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {target.changedMeanwhile ? (
        <p role="alert" className="text-sm text-destructive" data-testid="workspace-renew-changed">
          {t("changedMeanwhile")}
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="workspace-renew-seat-term">{t("termLabel")}</Label>
        <SeatTermSelect
          id="workspace-renew-seat-term"
          data-testid="workspace-renew-seat-term"
          value={term}
          onChange={setTerm}
          mustEnd={mustEnd}
        />
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
        <AlertDialogAction
          disabled={busy}
          data-testid="workspace-renew-seat-confirm"
          onClick={(event) => {
            event.preventDefault()
            onConfirm(term)
          }}
        >
          {t("confirm")}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}
