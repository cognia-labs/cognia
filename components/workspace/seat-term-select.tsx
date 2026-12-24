"use client"

/** How long a seat lasts from now: one choice for every place that sets it. */

import { useTranslations } from "next-intl"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

const DAY_MS = 86_400_000

/** The terms on offer; the server allows a seat up to 366 days ahead. */
export const SEAT_END_TERMS = [30, 90, 180, 365] as const

export type SeatTerm = "none" | `${(typeof SEAT_END_TERMS)[number]}`

/** When a seat given `term` ends, or `null` for one that lasts. */
export function seatEndAt(term: Exclude<SeatTerm, "none">, now: number): number
export function seatEndAt(term: SeatTerm, now: number): number | null
export function seatEndAt(term: SeatTerm, now: number): number | null {
  return term === "none" ? null : now + Number(term) * DAY_MS
}

export interface SeatTermSelectProps {
  value: SeatTerm
  onChange: (term: SeatTerm) => void
  /** The seat is to be given an end, so "no end" is not offered. */
  mustEnd?: boolean
  id?: string
  disabled?: boolean
  "aria-label"?: string
  "data-testid"?: string
}

export function SeatTermSelect({
  value,
  onChange,
  mustEnd = false,
  disabled,
  ...trigger
}: SeatTermSelectProps) {
  const t = useTranslations("workspace.members.renew")
  return (
    <Select value={value} onValueChange={(term) => onChange(term as SeatTerm)} disabled={disabled}>
      <SelectTrigger className="w-48" {...trigger}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {SEAT_END_TERMS.map((days) => (
          <SelectItem key={days} value={String(days)}>
            {t("termDays", { days })}
          </SelectItem>
        ))}
        {mustEnd ? null : <SelectItem value="none">{t("termNone")}</SelectItem>}
      </SelectContent>
    </Select>
  )
}
